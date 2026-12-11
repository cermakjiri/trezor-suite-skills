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
 *     "observe": { "actions": [prefix…], "mock": [method…], "state": [path…] }, "expect": { "base", "pr" },
 *     "existingTests": [file…] } ] }
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { isObj, isStr, isStrs } from './guards.ts';
import { prRevisions } from './builds.ts';
import { main as observeMain, readLines, summarize, type ObservedLine, type Summary } from './observe.ts';
import { type SuiteState, apply, loadStates, statesCheckout } from './states.ts';
import { checkWork, quit, readWork } from './suite-env.ts';
import { PrepError, git } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
type Target = 'web' | 'desktop';

// ------------------------------------------------------------------ the scenarios file
export interface Confirmation {
    at: string;
    differs: boolean;
    /** whether that is what the scenario expects */
    asExpected: boolean;
    /** key → [base, pr] for every observed count that differs */
    diff: Record<string, [number, number]>;
}
export interface Scenario {
    id: string;
    title: string;
    /** the changed files or functions it exercises */
    covers: string[];
    state: string;
    mode: 'seed' | 'device';
    targets: Target[];
    /** what to do once the state is applied, in words: the agent drives it */
    steps: string[];
    observe: { actions?: string[]; mock?: string[]; state?: string[] };
    expect: { base: string; pr: string };
    /** false for a control: a flow the PR must leave as it was (default true) */
    expectDifference?: boolean;
    existingTests?: string[];
    confirmed?: Partial<Record<Target, Confirmation>>;
}
export interface ScenariosFile {
    v: 1;
    pr: number;
    scenarios: Scenario[];
}
export const SCENARIO_SHAPE = `{ "v": 1, "pr": <number>, "scenarios": [{
  "id": "kebab-case", "title": "what the user does and sees", "covers": ["changed file or function"],
  "state": "<suite-states name>", "mode": "seed" | "device", "targets": ["web", "desktop"],
  "steps": ["one action per entry, as an agent does it"],
  "observe": { "actions": ["action type prefix"], "mock": ["backend method"], "state": ["state.path"] },
  "expect": { "base": "what base does", "pr": "what the PR does" }, "expectDifference": true (false for a control),
  "existingTests": ["suite/e2e/... or unit test files that cover it already"] }] }`;

/** Why a scenario is not one this skill can run, or null. */
export const scenarioProblem = (v: unknown, i: number): string | null => {
    const at = `scenarios[${i}]`;
    if (!isObj(v)) return `${at}: not an object`;
    if (!isStr(v.id) || !/^[a-z0-9-]+$/.test(v.id)) return `${at}.id: kebab-case`;
    if (!isStr(v.title) || !v.title.trim()) return `${v.id}.title`;
    if (!isStrs(v.covers) || !v.covers.length) return `${v.id}.covers: what of the diff it exercises`;
    if (!isStr(v.state)) return `${v.id}.state: a suite-states name`;
    if (v.mode !== 'seed' && v.mode !== 'device') return `${v.id}.mode: seed or device`;
    if (!isStrs(v.targets) || !v.targets.length || !v.targets.every(t => t === 'web' || t === 'desktop'))
        return `${v.id}.targets: web and/or desktop`;
    if (!isStrs(v.steps) || !v.steps.length) return `${v.id}.steps`;
    const o = v.observe;
    if (
        !isObj(o) ||
        !['actions', 'mock', 'state'].every(k => o[k] === undefined || isStrs(o[k])) ||
        !['actions', 'mock', 'state'].some(k => isStrs(o[k]) && o[k].length > 0)
    )
        return `${v.id}.observe: at least one of actions, mock, state`;
    if (!isObj(v.expect) || !isStr(v.expect.base) || !isStr(v.expect.pr)) return `${v.id}.expect: base and pr`;
    if (v.existingTests !== undefined && !isStrs(v.existingTests)) return `${v.id}.existingTests`;
    if (v.expectDifference !== undefined && typeof v.expectDifference !== 'boolean') return `${v.id}.expectDifference`;

    return null;
};

const scenariosDir = (work: string): string => path.join(work, 'scenarios');
const scenariosFile = (work: string): string => path.join(scenariosDir(work), 'scenarios.json');

export const parseScenarios = (text: string, file: string): ScenariosFile => {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (e) {
        throw new PrepError(`${file} is not JSON: ${(e as Error).message}`, 1);
    }
    if (!isObj(v) || v.v !== 1 || !Number.isInteger(v.pr) || !Array.isArray(v.scenarios))
        throw new PrepError(`${file}: not { v: 1, pr, scenarios: [...] }; the shape:\n${SCENARIO_SHAPE}`, 1);
    const problems = v.scenarios.map(scenarioProblem).filter(isStr);
    const ids = v.scenarios.map(s => (isObj(s) && isStr(s.id) ? s.id : ''));
    const dup = ids.find((id, i) => id && ids.indexOf(id) !== i);
    if (dup) problems.push(`id ${dup} twice`);
    if (problems.length) throw new PrepError(`${file}:\n  ${problems.join('\n  ')}\nThe shape:\n${SCENARIO_SHAPE}`, 1);

    return v as unknown as ScenariosFile;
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
                    conf.differs
                        ? Object.entries(conf.diff)
                              .map(([k, [b, p]]) => `${k} ${b} → ${p}`)
                              .join(', ')
                        : 'no difference observed'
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
    const info: unknown = view.status === 0 ? JSON.parse(view.stdout) : {};
    const title = isObj(info) && isStr(info.title) ? info.title : '';
    // the template's part: CI bots append their own sections after a `<!-- …:START -->` marker
    const body =
        (isObj(info) && isStr(info.body) ? info.body : '').split(/<!--[^>]*:(?:DETAILS:)?START\s*-->/)[0] ?? '';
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
            if (code.length) out.push(`- \`${n}\` is used in ${list(code)}`);
            if (tests.length) out.push(`- \`${n}\` is tested in ${list(tests)}`);
        }
        out.push('');
    }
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
    out.push('## States', '', `Networks the diff mentions: ${[...networks].join(', ') || 'none'}`, '');
    try {
        const states: SuiteState[] = await loadStates(statesCheckout({ suite: o.suite, repo }));
        for (const s of states)
            out.push(
                `- \`${s.name}\` ${s.networks.some(n => networks.has(n)) || (networks.has('evm') && s.networks.some(n => ['eth', 'pol'].includes(n))) ? '(matches) ' : ''}· ${s.networks.join(',')} · ${s.backend.kind} · ${s.description}`,
            );
    } catch (e) {
        out.push(`(states not readable: ${(e as Error).message})`);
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
        suite: o.suite,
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
    scenarioOf(o.work, o.id);
    await observe(['mark', 'end', '--work', o.work, '--target', o.target]);
    const w = readWork(o.work);
    const lines = readLines(
        path.join(o.work, 'observe', `${o.target}.jsonl`),
        (v): v is ObservedLine => isObj(v) && typeof v.t === 'number',
    );
    const calls = w?.backend?.calls
        ? readLines(
              w.backend.calls,
              (v): v is { t: number; method: string } => isObj(v) && typeof v.t === 'number' && isStr(v.method),
          )
        : [];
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

const isSummaryFile = (v: unknown): v is { summary: Summary } =>
    isObj(v) && isObj(v.summary) && isObj(v.summary.actions);
export const compare = (o: { work: string; id: string; target: Target; log?: Log }): Confirmation => {
    const log = o.log ?? say;
    const { file, scenario } = scenarioOf(o.work, o.id);
    const read = (side: string): Summary => {
        const f = observedFile(o.work, o.id, side, o.target);
        if (!exists(f))
            throw new PrepError(`no ${side} observation of ${o.id} on ${o.target}: explore and record it first`, 2);
        const v: unknown = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!isSummaryFile(v)) throw new PrepError(`${f} is not an observation this skill wrote`, 1);

        return v.summary;
    };
    const diff = diffCounts(watchedCounts(read('base'), scenario.observe), watchedCounts(read('pr'), scenario.observe));
    const differs = Object.keys(diff).length > 0;
    const conf: Confirmation = {
        at: new Date().toISOString(),
        differs,
        asExpected: differs === (scenario.expectDifference ?? true),
        diff,
    };
    scenario.confirmed = { ...scenario.confirmed, [o.target]: conf };
    writeScenarios(o.work, file);
    fs.writeFileSync(path.join(scenariosDir(o.work), 'scenarios.md'), renderScenarios(file));
    const rows = Object.entries(diff).map(([k, [b, p]]) => `  ${k.padEnd(60)} ${String(b).padStart(4)} → ${p}`);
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
    const states = await loadStates(statesCheckout({ suite: o.suite, repo: w?.repo }));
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
        console.error(`${(e as Error).message}\n${USAGE}`);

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
        switch (cmd) {
            case 'context':
                if (!arg || !/^\d+$/.test(arg)) break;
                await context({ work, pr: Number(arg), suite: o.suite });

                return 0;
            case 'check':
                await check({ work, suite: o.suite });

                return 0;
            case 'explore':
                if (!arg) break;
                await explore({ work, id: arg, side: side(), target: target(), suite: o.suite });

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
