/**
 * pr-scenarios: from a PR to scenarios that show its effect, each confirmed on base and PR builds before a test is
 * written for it.
 *
 *   pr-scenarios context <pr> --work W [--suite <states checkout>]   the PR's diff, the changed exports and their
 *                                                                     callers, the tests near them, candidate states:
 *                                                                     WORK/scenarios/context.md
 *   pr-scenarios check --work W [--suite …]                          scenarios.json valid, its states known;
 *                                                                     writes scenarios.md
 *   pr-scenarios explore <id> --work W --side base|pr --target web|desktop [--suite …]
 *                                                                     the scenario's state applied on that side, an
 *                                                                     observer started, mark `start`
 *   pr-scenarios record <id> --work W --side … --target …             mark `end`, the observed counts saved, the app quit
 *   pr-scenarios compare <id> --work W --target …                     base against PR: what differs, kept in
 *                                                                     scenarios.json as `confirmed`
 *
 * WORK/scenarios/scenarios.json (written by the agent, the shape is SCENARIO_SHAPE below):
 *   { "v": 1, "pr": 36028, "scenarios": [ { "id", "title", "covers", "state", "mode", "targets", "steps",
 *     "observe": { "actions": [prefix…], "mock": [method…], "state": [path…], "text": [@test-id or selector…] },
 *     "expect": { "base", "pr" },
 *     "existingTests": [file…] } ] }
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type Target, TargetSchema, prRevisions } from './builds.ts';
import { errorMessage } from './errors.ts';
import {
    type Summary,
    SummarySchema,
    main as observeMain,
    readMockCalls,
    readObservedLines,
    summarize,
} from './observe.ts';
import { KebabIdSchema, formatZodError, parseJson, readJsonFile } from './parse.ts';
import { type SuiteState, apply, loadStates, statesCheckout } from './states.ts';
import { checkWork, quit, readWork } from './suite-env.ts';
import { PrepError, git } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);

// ------------------------------------------------------------------ the scenarios file
export const ConfirmationSchema = z.object({
    at: z.string(),
    differs: z.boolean(),
    /** whether that is what the scenario expects */
    asExpected: z.boolean(),
    /** key → [base, pr] for every observed count that differs */
    diff: z.record(z.string(), z.tuple([z.number(), z.number()])),
    /** selector → [base, pr] for every watched text that differs */
    text: z.exactOptional(z.record(z.string(), z.tuple([z.string(), z.string()]))),
});
export type Confirmation = z.infer<typeof ConfirmationSchema>;

const OBSERVED = ['actions', 'mock', 'state', 'text'] as const;

export const ScenarioObserveSchema = z
    .object({
        actions: z.exactOptional(z.array(z.string())),
        mock: z.exactOptional(z.array(z.string())),
        state: z.exactOptional(z.array(z.string())),
        text: z.exactOptional(z.array(z.string())),
    })
    .refine(o => OBSERVED.some(k => (o[k]?.length ?? 0) > 0), {
        message: `at least one of ${OBSERVED.join(', ')}`,
    });

export const ScenarioSchema = z.object({
    id: KebabIdSchema,
    title: z.string().refine(s => s.trim().length > 0, 'non-empty'),
    /** the changed files or functions it exercises */
    covers: z.array(z.string()).min(1, 'what of the diff it exercises'),
    state: z.string(),
    mode: z.enum(['seed', 'device']),
    targets: z.array(TargetSchema).min(1, 'web and/or desktop'),
    /** what to do once the state is applied, in words: the agent drives it */
    steps: z.array(z.string()).min(1),
    /** text: the visible text of these elements (`@test-id` or a CSS selector) when the steps are done */
    observe: ScenarioObserveSchema,
    expect: z.object({ base: z.string(), pr: z.string() }),
    /** false for a control: a flow the PR must leave as it was (default true) */
    expectDifference: z.exactOptional(z.boolean()),
    existingTests: z.exactOptional(z.array(z.string())),
    confirmed: z.exactOptional(z.partialRecord(TargetSchema, ConfirmationSchema)),
});
export type Scenario = z.infer<typeof ScenarioSchema>;

export const ScenariosFileSchema = z
    .object({
        v: z.literal(1),
        pr: z.int(),
        scenarios: z.array(ScenarioSchema),
    })
    .superRefine((f, ctx) => {
        const seen = new Set<string>();
        for (const s of f.scenarios) {
            if (seen.has(s.id)) {
                ctx.addIssue({ code: 'custom', message: `id ${s.id} twice` });
                break;
            }
            seen.add(s.id);
        }
    });
export type ScenariosFile = z.infer<typeof ScenariosFileSchema>;

const GhPrContextSchema = z.object({
    title: z.exactOptional(z.string()),
    body: z.exactOptional(z.string()),
});
const SummaryFileSchema = z.object({ summary: SummarySchema });

export const SCENARIO_SHAPE = `{ "v": 1, "pr": <number>, "scenarios": [{
  "id": "kebab-case", "title": "what the user does and sees", "covers": ["changed file or function"],
  "state": "<suite-states name>", "mode": "seed" | "device", "targets": ["web", "desktop"],
  "steps": ["one action per entry, as an agent does it"],
  "observe": { "actions": ["action type prefix"], "mock": ["backend method"], "state": ["state.path"],
               "text": ["@test-id or CSS selector of a label whose text differs"] },
  "expect": { "base": "what base does", "pr": "what the PR does" }, "expectDifference": true (false for a control),
  "existingTests": ["suite/e2e/... or unit test files that cover it already"] }] }`;

/** Why a scenario is not one this skill can run, or null. */
export const scenarioProblem = (v: unknown, i: number): string | null => {
    const r = ScenarioSchema.safeParse(v);

    return r.success ? null : `scenarios[${i}]: ${formatZodError(r.error)}`;
};

const scenariosDir = (work: string): string => path.join(work, 'scenarios');
const scenariosFile = (work: string): string => path.join(scenariosDir(work), 'scenarios.json');

export const parseScenarios = (text: string, file: string): ScenariosFile => {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (e) {
        throw new PrepError(`${file} is not JSON: ${errorMessage(e)}`, 1);
    }
    const r = ScenariosFileSchema.safeParse(v);
    if (!r.success) throw new PrepError(`${file}:\n  ${formatZodError(r.error)}\nThe shape:\n${SCENARIO_SHAPE}`, 1);

    return r.data;
};
export const readScenarios = (work: string): ScenariosFile => {
    const f = scenariosFile(work);
    if (!exists(f)) throw new PrepError(`no ${f}: write it (pr-scenarios context first)`, 2);

    return parseScenarios(fs.readFileSync(f, 'utf8'), f);
};
const writeScenarios = (work: string, s: ScenariosFile): void =>
    fs.writeFileSync(scenariosFile(work), `${JSON.stringify(s, null, 2)}\n`);
const scenarioOf = (work: string, id: string): { file: ScenariosFile; scenario: Scenario } => {
    const file = readScenarios(work);
    const scenario = file.scenarios.find(s => s.id === id);
    if (!scenario) throw new PrepError(`no scenario ${id}; there are ${file.scenarios.map(s => s.id).join(', ')}`, 2);

    return { file, scenario };
};

/** The words two texts differ in, with up to `context` equal words around them and … where words were cut. */
export const textDelta = (base: string, pr: string, context = 2): [string, string] => {
    const b = base.split(' ');
    const p = pr.split(' ');
    let head = 0;
    while (head < b.length && head < p.length && b[head] === p[head]) head++;
    let tail = 0;
    while (tail < b.length - head && tail < p.length - head && b[b.length - 1 - tail] === p[p.length - 1 - tail])
        tail++;
    const from = Math.max(0, head - context);
    const cut = (words: string[]): string => {
        const to = Math.min(words.length, words.length - tail + context);

        return `${from > 0 ? '… ' : ''}${words.slice(from, to).join(' ')}${to < words.length ? ' …' : ''}`;
    };

    return [cut(b), cut(p)];
};

/** One `key base → pr` per difference a confirmation found: counts, then texts (the words that differ). */
const diffRows = (c: Confirmation): string[] => [
    ...Object.entries(c.diff).map(([k, [b, p]]) => `${k} ${b} → ${p}`),
    ...Object.entries(c.text ?? {}).map(([k, t]) => {
        const [b, p] = textDelta(...t);

        return `text ${k} "${b}" → "${p}"`;
    }),
];

export const renderScenarios = (s: ScenariosFile): string => {
    const out = [`# Scenarios for PR ${s.pr}`, ''];
    for (const c of s.scenarios) {
        out.push(`## ${c.title} (\`${c.id}\`)`, '');
        out.push(`- State: \`${c.state}\` (${c.mode}) on ${c.targets.join(' and ')}`);
        out.push(`- Covers: ${c.covers.map(x => `\`${x}\``).join(', ')}`);
        out.push(`- Base: ${c.expect.base}`, `- PR: ${c.expect.pr}`);
        if (c.existingTests?.length)
            out.push(`- Covered already by: ${c.existingTests.map(x => `\`${x}\``).join(', ')}`);
        for (const [t, conf] of Object.entries(c.confirmed ?? {}))
            out.push(
                `- Confirmed on ${t} (${conf.at.slice(0, 16)}, ${conf.asExpected ? 'as expected' : 'NOT as expected'}): ${
                    conf.differs ? diffRows(conf).join(', ') : 'no difference observed'
                }`,
            );
        out.push('', 'Steps:', '', ...c.steps.map((x, i) => `${i + 1}. ${x}`), '');
    }

    return out.join('\n');
};

// ------------------------------------------------------------------ context
interface ChangedFile {
    file: string;
    added: number;
    removed: number;
}
const sh = (repo: string, args: string[]): string => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
    });

    return r.status === 0 ? r.stdout : '';
};
const isTest = (f: string): boolean => /\.test\.tsx?$|\/__tests__\/|^suite\/e2e\//.test(f);
const isSource = (f: string): boolean => /\.(ts|tsx)$/.test(f) && !isTest(f) && !f.endsWith('.d.ts');
/** A networkType, as the diff names it, and the network symbol the states use for it. */
const NETWORK_TYPES: Record<string, string> = {
    bitcoin: 'btc',
    ethereum: 'evm',
    solana: 'sol',
    cardano: 'ada',
    ripple: 'xrp',
    tron: 'trx',
    stellar: 'xlm',
};
/** A name with more callers than this is used everywhere (messages, a store): it names no flow. */
const FLOW_CALLERS_MAX = 10;

export interface WideFanout {
    name: string;
    file: string;
    callers: number;
}
export interface BlastRadius {
    wide: boolean;
    crossCuttingFiles: string[];
    wideFanout: WideFanout[];
}

const CROSS_CUTTING_FILE =
    /(?:^|[/._-])(?:webpack|babel|swc|vite|rolldown|esbuild|metro|reactCompiler|react[-_]?compiler|csp|security[-_]?headers)(?=[A-Z._/-]|\b)[^/]*\.(?:[cm]?[jt]sx?|json)$|(?:^|\/)webpack\/|^(?:package\.json|yarn\.lock|\.yarnrc\.yml|tsconfig(?:\.[^/]+)?\.json)$|^packages\/(?:components|product-components|react-utils|lazy-loading|dependency-injection|styles-common)\/src\/|^packages\/suite\/src\/support\/|^suite-app\/(?:app|web-app|desktop-app-renderer)\/src\/(?:Main|Router|App)/;

/**
 * Signals that a diff's runtime blast radius reaches untouched files beyond `git diff`: build/compiler/bundler/CSP
 * configs, root manifests, shared UI/provider layers, or touched symbols with more than FLOW_CALLERS_MAX callers.
 */
export const blastRadiusSignals = (files: readonly string[], wideFanout: readonly WideFanout[] = []): BlastRadius => {
    const crossCuttingFiles = files.filter(f => !isTest(f) && CROSS_CUTTING_FILE.test(f));
    const sortedFanout = [...wideFanout].sort((a, b) => b.callers - a.callers || a.name.localeCompare(b.name));

    return {
        wide: crossCuttingFiles.length > 0 || sortedFanout.length > 0,
        crossCuttingFiles,
        wideFanout: sortedFanout,
    };
};

/** Parts of file names too common to name a user flow. */
const GENERIC_WORDS = new Set(
    (
        'action actions thunk thunks middleware middlewares util utils index type types constant constants hook hooks ' +
        'selector selectors reducer reducers slice fixture fixtures helper helpers config wallet suite common core ' +
        'page pages view views component components modal modals provider context state store service services form ' +
        'forms message messages desktop list item items select'
    ).split(' '),
);
/** A word's stem, so `stake` finds `staking` and `sends` finds `send`. */
const stem = (w: string): string => w.replace(/(ing|ed|es|s|e)$/, '');
/** The flow words of files: the camelCase, kebab and snake parts of their names, generic ones left out. */
export const flowWords = (files: string[]): string[] => [
    ...new Set(
        files.flatMap(f =>
            path
                .basename(f)
                .replace(/\.(test\.)?[cm]?[jt]sx?$/, '')
                .split(/[-_.]|(?=[A-Z])/)
                .map(w => w.toLowerCase())
                .filter(w => w.length >= 4 && !GENERIC_WORDS.has(w)),
        ),
    ),
];
/** Test dirs that regular runs skip: by-hand checks, and live trading with real funds. */
const NOT_REGULAR = /^suite\/e2e\/tests\/(manual|trading-live)\//;
/** The regularly run e2e tests (paths under suite/e2e/tests) whose path names one of the words' stems. */
export const e2eTestsOf = (tests: string[], words: string[]): string[] => {
    const stems = words.map(stem).filter(x => x.length >= 4);

    return tests.filter(
        t => !NOT_REGULAR.test(t) && stems.some(x => t.slice('suite/e2e/tests/'.length).toLowerCase().includes(x)),
    );
};

/** The exported names a diff adds, removes or changes, and the functions its hunks are in. */
export const touchedNames = (patch: string): string[] => {
    const names = new Set<string>();
    for (const line of patch.split('\n')) {
        const exported = line.match(
            /^[+-]\s*export\s+(?:default\s+)?(?:async\s+)?(?:const|let|function|class|type|interface|enum)\s+(\w+)/,
        );
        if (exported?.[1]) names.add(exported[1]);
        const hunk = line.match(/^@@[^@]+@@.*?\b(?:const|function|class)\s+(\w+)/);
        if (hunk?.[1]) names.add(hunk[1]);
    }

    return [...names];
};
/** The files at `rev` that use each name as a word: one git grep for all of them. */
export const usages = (repo: string, rev: string, names: string[]): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>();
    if (!names.length) return out;
    const lines = sh(repo, ['grep', '-o', '-w', ...names.flatMap(n => ['-e', n]), rev, '--', '*.ts', '*.tsx']);
    for (const line of lines.split('\n')) {
        // <rev>:<file>:<name>
        const rest = line.slice(rev.length + 1);
        const at = rest.lastIndexOf(':');
        if (at < 0) continue;
        const name = rest.slice(at + 1);
        const set = out.get(name) ?? new Set<string>();
        set.add(rest.slice(0, at));
        out.set(name, set);
    }

    return out;
};
const packageOf = (repo: string, rev: string, file: string): string => {
    for (let dir = path.dirname(file); dir && dir !== '.'; dir = path.dirname(dir)) {
        const text = sh(repo, ['show', `${rev}:${dir}/package.json`]);
        const m = text.match(/"name"\s*:\s*"([^"]+)"/);
        if (m?.[1]) return m[1];
    }

    return '(root)';
};

export const context = async (o: { work: string; pr: number; suite?: string; log?: Log }): Promise<string> => {
    const log = o.log ?? say;
    const w = readWork(o.work);
    if (!w) throw new PrepError(`nothing in ${o.work}: suite-env variant ${o.pr} first`, 2);
    const repo = w.repo;
    const pr = w.pr?.pr === o.pr ? w.pr : await prRevisions(repo, o.pr, { log });
    const view = spawnSync('gh', ['pr', 'view', String(o.pr), '--json', 'title,body,url'], {
        cwd: repo,
        encoding: 'utf8',
    });
    const info =
        view.status === 0
            ? (() => {
                  try {
                      return parseJson(GhPrContextSchema, view.stdout, `gh pr view ${o.pr}`);
                  } catch {
                      return {};
                  }
              })()
            : {};
    const title = info.title ?? '';
    // the template's part: CI bots append their own sections after a `<!-- …:START -->` marker
    const body = (info.body ?? '').split(/<!--[^>]*:(?:DETAILS:)?START\s*-->/)[0] ?? '';
    const range = `${pr.base}..${pr.head}`;
    const files: ChangedFile[] = sh(repo, ['diff', '--numstat', range])
        .split('\n')
        .filter(Boolean)
        .map(l => {
            const [a, r, f] = l.split('\t');

            return { file: f ?? '', added: Number(a) || 0, removed: Number(r) || 0 };
        });
    const out: string[] = [
        `# PR ${o.pr}: ${title}`,
        '',
        `${range} (${pr.baseRef} is ${pr.behind} commits ahead of base)`,
        '',
    ];
    if (body.trim()) out.push('## Description', '', body.trim().slice(0, 3000), '');
    out.push('## Changed files', '');
    for (const f of files) out.push(`- \`${f.file}\` +${f.added} −${f.removed}${isTest(f.file) ? ' (test)' : ''}`);
    out.push('', '## Changed code, its callers and the tests near it', '');
    const sources = files.filter(x => isSource(x.file));
    const touched = new Map(sources.map(f => [f.file, touchedNames(sh(repo, ['diff', '-U0', range, '--', f.file]))]));
    const allNames = new Set([...touched.values()].flat());
    const usedIn = usages(repo, pr.head, [...allNames]);
    const wideFanout: WideFanout[] = [];
    for (const f of sources) {
        const names = touched.get(f.file) ?? [];
        out.push(`### \`${f.file}\` (${packageOf(repo, pr.head, f.file)})`, '');
        if (names.length) out.push(`Touched: ${names.map(n => `\`${n}\``).join(', ')}`, '');
        for (const n of names) {
            const callers = [...(usedIn.get(n) ?? [])].filter(c => c !== f.file).sort();
            const list = (xs: string[]): string =>
                `${xs
                    .slice(0, 10)
                    .map(c => `\`${c}\``)
                    .join(', ')}${xs.length > 10 ? `, +${xs.length - 10}` : ''}`;
            const code = callers.filter(c => !isTest(c));
            const tests = callers.filter(isTest);
            if (code.length > FLOW_CALLERS_MAX) wideFanout.push({ name: n, file: f.file, callers: code.length });
            if (code.length) out.push(`- \`${n}\` is used in ${list(code)}`);
            if (tests.length) out.push(`- \`${n}\` is tested in ${list(tests)}`);
        }
        out.push('');
    }
    const blast = blastRadiusSignals(
        files.map(x => x.file),
        wideFanout,
    );
    if (blast.wide) {
        out.push(
            '## Scope & blast-radius check',
            '',
            'This diff touches cross-cutting config, shared primitives, or wide fan-out symbols whose runtime effect reaches **untouched** files beyond `git diff`:',
            '',
        );
        if (blast.crossCuttingFiles.length)
            out.push(
                `- Cross-cutting / config / shared-layer files: ${blast.crossCuttingFiles
                    .slice(0, 20)
                    .map(f => `\`${f}\``)
                    .join(
                        ', ',
                    )}${blast.crossCuttingFiles.length > 20 ? `, +${blast.crossCuttingFiles.length - 20}` : ''}`,
            );
        if (blast.wideFanout.length)
            out.push(
                `- Wide fan-out symbols (>${FLOW_CALLERS_MAX} callers, omitted from flow-word matching below): ${blast.wideFanout
                    .slice(0, 15)
                    .map(w => `\`${w.name}\` (${w.callers} callers)`)
                    .join(', ')}${blast.wideFanout.length > 15 ? `, +${blast.wideFanout.length - 15}` : ''}`,
            );
        out.push(
            '',
            'The diff-stem `E2e tests of the same flows` list below only catches directly named flows and **misses untouched newly affected areas**. Map the full affected runtime surface (base vs PR; see `references/shared/testing-scope.md`), and if testing scope is unclear or broad, **ask the user up front** whether to test the full affected surface or a chosen subset.',
            '',
        );
    }
    // the flows the change serves, by name: the e2e tests of those flows are the regression candidates
    const desktopCode = [
        ...sources.map(x => x.file),
        ...[...allNames].flatMap(n => {
            const callers = [...(usedIn.get(n) ?? [])].filter(c => !isTest(c));

            return callers.length > FLOW_CALLERS_MAX ? [] : callers;
        }),
    ].filter(f => !f.startsWith('suite-native'));
    const words = flowWords(desktopCode);
    const e2eTests = sh(repo, ['ls-tree', '-r', '--name-only', pr.head, 'suite/e2e/tests'])
        .split('\n')
        .filter(f => f.endsWith('.test.ts'));
    const related = e2eTestsOf(e2eTests, words).filter(t => !files.some(x => x.file === t));
    out.push('## E2e tests of the same flows', '');
    out.push(
        related.length
            ? `By the words of the changed files and their callers (${words.join(', ')}). The ones a user flow of the change runs through go into a scenario's existingTests: suite-ab-verify runs them on base and PR as regression checks.`
            : `No e2e test path names the changed flows (${words.join(', ') || 'no words'}).`,
        '',
        ...related.slice(0, 30).map(t => `- \`${t}\``),
        ...(related.length > 30 ? [`- +${related.length - 30} more`] : []),
        '',
    );
    const networks = new Set<string>();
    // source changes only: test mocks and fixtures name every network they serve
    const diffText = sh(repo, ['diff', range, '--', ...files.filter(f => isSource(f.file)).map(f => f.file)]);
    for (const sym of [
        'btc',
        'eth',
        'pol',
        'bsc',
        'base',
        'op',
        'arb',
        'sol',
        'ada',
        'xrp',
        'trx',
        'doge',
        'ltc',
        'regtest',
        'evm',
    ])
        if (new RegExp(`\\b${sym}\\b`, 'i').test(diffText)) networks.add(sym);
    // network types, as code that switches on networkType names them
    for (const [type, sym] of Object.entries(NETWORK_TYPES))
        if (new RegExp(`['"]${type}['"]`).test(diffText)) networks.add(sym);
    out.push('## States', '', `Networks the diff mentions: ${[...networks].join(', ') || 'none'}`, '');
    try {
        const states: SuiteState[] = await loadStates(
            statesCheckout({ ...(o.suite !== undefined ? { suite: o.suite } : {}), work: o.work, repo }),
        );
        for (const s of states)
            out.push(
                `- \`${s.name}\` ${s.networks.some(n => networks.has(n)) || (networks.has('evm') && s.networks.some(n => ['eth', 'pol'].includes(n))) ? '(matches) ' : ''}· ${s.networks.join(',')} · ${s.backend.kind} · ${s.description}`,
            );
    } catch (e) {
        out.push(`(states not readable: ${errorMessage(e)})`);
    }
    out.push(
        '',
        '## Next',
        '',
        `Write ${scenariosFile(o.work)} in this shape, then \`pr-scenarios check\`:`,
        '',
        '```json',
        SCENARIO_SHAPE,
        '```',
        '',
    );
    fs.mkdirSync(scenariosDir(o.work), { recursive: true });
    const file = path.join(scenariosDir(o.work), 'context.md');
    fs.writeFileSync(file, out.join('\n'));
    log(`context: ${file} (${files.length} files, ${allNames.size} touched names)`);

    return file;
};

// ------------------------------------------------------------------ explore, record, compare
const observedFile = (work: string, id: string, side: string, target: Target): string =>
    path.join(scenariosDir(work), 'observed', `${id}.${side}.${target}.json`);
const observe = async (args: string[]): Promise<void> => {
    const code = await observeMain(['observe', ...args]);
    if (code !== 0) throw new PrepError(`suite-drive observe ${args[0]} failed (exit ${code})`, code);
};

/** How long the mock must answer nothing before a window starts, and the most explore waits for that. */
const QUIET_MS = 5000;
const SETTLE_MAX_MS = 60000;

/**
 * Waits until the WORK's mock has answered nothing for QUIET_MS, so the window starts after the app's own start-up
 * syncs instead of counting their tail.
 */
const settle = async (work: string, log: Log): Promise<void> => {
    const b = readWork(work)?.backend;
    if (b?.kind !== 'mock' || !b.calls || !exists(b.calls)) return;
    const started = Date.now();
    let size = fs.statSync(b.calls).size;
    let quietSince = started;
    while (Date.now() - quietSince < QUIET_MS) {
        if (Date.now() - started > SETTLE_MAX_MS) {
            log(`the backend is still busy after ${SETTLE_MAX_MS / 1000} s: the counts may include the app's start`);

            return;
        }
        await sleep(250);
        const now = fs.statSync(b.calls).size;
        if (now !== size) {
            size = now;
            quietSince = Date.now();
        }
    }
    log(`the backend went quiet after ${Math.round((Date.now() - started) / 1000)} s`);
};

export const explore = async (o: {
    work: string;
    id: string;
    side: string;
    target: Target;
    suite?: string;
    log?: Log;
}): Promise<void> => {
    const log = o.log ?? say;
    const { scenario } = scenarioOf(o.work, o.id);
    if (!scenario.targets.includes(o.target)) throw new PrepError(`${o.id} is for ${scenario.targets.join(', ')}`, 2);
    await apply({
        work: o.work,
        name: scenario.state,
        target: o.target,
        mode: scenario.mode,
        side: o.side,
        ...(o.suite !== undefined ? { suite: o.suite } : {}),
        minutes: 60,
        log,
    });
    await observe([
        'start',
        '--work',
        o.work,
        '--target',
        o.target,
        ...(scenario.observe.state ?? []).flatMap(p => ['--sample', p]),
    ]);
    // the WORK may still run another state's mock: only a mock the state uses has start-up syncs to wait out
    const w = readWork(o.work);
    const states = await loadStates(
        statesCheckout({
            ...(o.suite !== undefined ? { suite: o.suite } : {}),
            work: o.work,
            ...(w?.repo !== undefined ? { repo: w.repo } : {}),
        }),
    );
    if (states.find(x => x.name === scenario.state)?.backend.kind === 'mock') await settle(o.work, log);
    await observe(['mark', 'start', '--work', o.work, '--target', o.target]);
    log(`\nExploring ${o.id} on ${o.side} (${o.target}). Do, with the MCP (suite-drive):`);
    scenario.steps.forEach((s, i) => log(`  ${i + 1}. ${s}`));
    log(`then: pr-scenarios record ${o.id} --work ${o.work} --side ${o.side} --target ${o.target}`);
};

export const record = async (o: {
    work: string;
    id: string;
    side: string;
    target: Target;
    log?: Log;
}): Promise<Summary> => {
    const log = o.log ?? say;
    const { scenario } = scenarioOf(o.work, o.id);
    const texts = scenario.observe.text ?? [];
    if (texts.length)
        await observe(['text', '--work', o.work, '--target', o.target, ...texts.flatMap(t => ['--sel', t])]);
    await observe(['mark', 'end', '--work', o.work, '--target', o.target]);
    const w = readWork(o.work);
    const lines = readObservedLines(path.join(o.work, 'observe', `${o.target}.jsonl`));
    const calls = w?.backend?.kind === 'mock' && w.backend.calls ? readMockCalls(w.backend.calls) : [];
    const s = summarize(lines, calls, 'start', 'end');
    const file = observedFile(o.work, o.id, o.side, o.target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
        file,
        `${JSON.stringify({ side: o.side, target: o.target, sha: w?.apps[o.target]?.sha ?? null, summary: s }, null, 2)}\n`,
    );
    await observe(['stop', '--work', o.work, '--target', o.target]);
    await quit(o.work, o.target, log);
    log(`recorded ${o.id} on ${o.side} (${o.target}): ${file}`);

    return s;
};

/** The counts a scenario watches, flattened: `action <prefix>`, `action <type>`, `mock <method>`, `state <path>`. */
export const watchedCounts = (s: Summary, observe: Scenario['observe']): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const prefix of observe.actions ?? []) {
        let total = 0;
        for (const [type, n] of Object.entries(s.actions))
            if (type.startsWith(prefix)) {
                total += n;
                out[`action ${type}`] = n;
            }
        out[`action ${prefix}*`] = total;
    }
    for (const m of observe.mock ?? []) out[`mock ${m}`] = s.mock[m] ?? 0;
    for (const p of observe.state ?? []) out[`state ${p}`] = s.state[p] ?? 0;

    return out;
};
export const diffCounts = (
    base: Record<string, number>,
    pr: Record<string, number>,
): Record<string, [number, number]> => {
    const out: Record<string, [number, number]> = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(pr)])) {
        const b = base[k] ?? 0;
        const p = pr[k] ?? 0;
        if (b !== p) out[k] = [b, p];
    }

    return out;
};

/** selector → [base, pr] for each watched text the two sides read differently. */
export const diffTexts = (base: Summary, pr: Summary, selectors: string[]): Record<string, [string, string]> => {
    const out: Record<string, [string, string]> = {};
    for (const sel of selectors) {
        const b = base.text?.[sel] ?? '(not read)';
        const p = pr.text?.[sel] ?? '(not read)';
        if (b !== p) out[sel] = [b, p];
    }

    return out;
};

export const compare = (o: { work: string; id: string; target: Target; log?: Log }): Confirmation => {
    const log = o.log ?? say;
    const { file, scenario } = scenarioOf(o.work, o.id);
    const read = (side: string): Summary => {
        const f = observedFile(o.work, o.id, side, o.target);
        if (!exists(f))
            throw new PrepError(`no ${side} observation of ${o.id} on ${o.target}: explore and record it first`, 2);

        return readJsonFile(SummaryFileSchema, f).summary;
    };
    const base = read('base');
    const pr = read('pr');
    const diff = diffCounts(watchedCounts(base, scenario.observe), watchedCounts(pr, scenario.observe));
    const text = diffTexts(base, pr, scenario.observe.text ?? []);
    const differs = Object.keys(diff).length > 0 || Object.keys(text).length > 0;
    const conf: Confirmation = {
        at: new Date().toISOString(),
        differs,
        asExpected: differs === (scenario.expectDifference ?? true),
        diff,
        ...(Object.keys(text).length ? { text } : {}),
    };
    scenario.confirmed = { ...scenario.confirmed, [o.target]: conf };
    writeScenarios(o.work, file);
    fs.writeFileSync(path.join(scenariosDir(o.work), 'scenarios.md'), renderScenarios(file));
    const rows = [
        ...Object.entries(diff).map(([k, [b, p]]) => `  ${k.padEnd(60)} ${String(b).padStart(4)} → ${p}`),
        ...Object.entries(text).map(([k, t]) => {
            const [b, p] = textDelta(...t);

            return `  text ${k}: "${b}" → "${p}"`;
        }),
    ];
    const verdict = conf.asExpected ? 'as expected' : 'NOT AS EXPECTED';
    log(
        conf.differs
            ? `${o.id} on ${o.target}: base and PR differ (${verdict})\n${rows.join('\n')}`
            : `${o.id} on ${o.target}: no difference in what it watches (${verdict})${conf.asExpected ? '' : '; change the steps or what it observes, or drop it'}`,
    );

    return conf;
};

export const check = async (o: { work: string; suite?: string; log?: Log }): Promise<ScenariosFile> => {
    const log = o.log ?? say;
    const file = readScenarios(o.work);
    const w = readWork(o.work);
    const states = await loadStates(
        statesCheckout({
            ...(o.suite !== undefined ? { suite: o.suite } : {}),
            work: o.work,
            ...(w?.repo !== undefined ? { repo: w.repo } : {}),
        }),
    );
    const problems: string[] = [];
    for (const s of file.scenarios) {
        const state = states.find(x => x.name === s.state);
        if (!state) problems.push(`${s.id}: no state ${s.state}`);
        else if (s.mode === 'seed' && !state.seedAccounts?.length && !state.syntheticAccounts?.count)
            problems.push(`${s.id}: ${s.state} has no seed mode`);
        else if (s.mode === 'device' && !state.deviceSetup) problems.push(`${s.id}: ${s.state} has no device mode`);
        if (s.observe.mock?.length && state && state.backend.kind !== 'mock')
            problems.push(`${s.id}: watches mock calls, but ${s.state} uses ${state.backend.kind} backends`);
        for (const t of s.existingTests ?? [])
            if (w && !exists(path.join(w.repo, t)) && !gitHas(w.repo, w.pr?.head, t))
                problems.push(`${s.id}: no test ${t}`);
    }
    if (problems.length) throw new PrepError(`scenarios.json:\n  ${problems.join('\n  ')}`, 1);
    fs.writeFileSync(path.join(scenariosDir(o.work), 'scenarios.md'), renderScenarios(file));
    log(`${file.scenarios.length} scenarios valid; ${path.join(scenariosDir(o.work), 'scenarios.md')}`);

    return file;
};
const gitHas = (repo: string, rev: string | undefined, file: string): boolean => {
    if (!rev) return false;
    try {
        git(['cat-file', '-e', `${rev}:${file}`], repo);

        return true;
    } catch {
        return false;
    }
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: pr-scenarios <command> (see the header of shared/scenarios.ts)
  context <pr> --work W [--suite DIR]
  check --work W [--suite DIR]
  explore <id> --work W --side base|pr --target web|desktop [--suite DIR]
  record <id> --work W --side base|pr --target web|desktop
  compare <id> --work W --target web|desktop`;

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                suite: { type: 'string' },
                side: { type: 'string' },
                target: { type: 'string' },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg],
    } = parsed;
    try {
        const work = checkWork(o.work);
        const target = (): Target => {
            if (o.target !== 'web' && o.target !== 'desktop') throw new PrepError('--target is web or desktop', 2);

            return o.target;
        };
        const side = (): string => {
            if (!o.side) throw new PrepError('--side base or pr (or another side of the WORK)', 2);

            return o.side;
        };
        switch (cmd ?? '') {
            case 'context':
                if (!arg || !/^\d+$/.test(arg)) break;
                await context({ work, pr: Number(arg), ...(o.suite !== undefined ? { suite: o.suite } : {}) });

                return 0;
            case 'check':
                await check({ work, ...(o.suite !== undefined ? { suite: o.suite } : {}) });

                return 0;
            case 'explore':
                if (!arg) break;
                await explore({
                    work,
                    id: arg,
                    side: side(),
                    target: target(),
                    ...(o.suite !== undefined ? { suite: o.suite } : {}),
                });

                return 0;
            case 'record':
                if (!arg) break;
                await record({ work, id: arg, side: side(), target: target() });

                return 0;
            case 'compare':
                if (!arg) break;
                compare({ work, id: arg, target: target() });

                return 0;
        }
    } catch (e) {
        if (e instanceof PrepError) {
            console.error(`FATAL: ${e.message}`);

            return e.exitCode;
        }
        throw e;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
