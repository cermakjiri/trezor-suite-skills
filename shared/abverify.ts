/**
 * suite-ab-verify: the same e2e tests on the base and the PR builds, and every failure sorted.
 *
 *   suite-ab-verify run --work W --from <PR checkout> [--model T3W1,T3T1] [--target web,desktop] [--repeat N]
 *                       -- <test files, relative to suite/e2e>
 *   suite-ab-verify sort --work W [--from <PR checkout>] [--target web,desktop]
 *   suite-ab-verify show --work W [--md]
 *
 * `sort` sorts the saved runs again without running a test (after an edit of shared/flakes.json, say).
 *
 * Both sides run the PR's tests (its suite/e2e is mirrored into each side's build clone by shared/e2e-run.ts), so the
 * only difference is the app. Per test, model and target, the outcome is one of:
 *
 *   pr-effect        a test the PR adds or changes passes on the PR and fails on base: it shows the change
 *   ok               passes on both
 *   no-effect        a test the PR adds passes on base too: it does not show the change
 *   caused-by-pr     fails on the PR, passes on base (or is new and fails), and failed again when run once more
 *   flaky            failed on the PR, passed when run once more
 *   already-failing  fails on both at the same step: not the PR's
 *   known-flake      fails with the signature of a known flake (shared/flakes.json, shared/docs/flakes.md)
 *   fixed-by-pr      an existing test that fails on base passes on the PR
 *   skipped          no run of it passed or failed on the PR (skipped, or not run on this target)
 *
 * Results: WORK/abverify/results.json and results.md (a table ready for a PR comment).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { isObj, isStr } from './guards.ts';
import { type Target, parseTargets } from './builds.ts';
import { type TestResult, checkoutHere, readSummary, removeSummary, run } from './e2e-run.ts';
import { checkWork, readWork } from './suite-env.ts';
import { PrepError } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);

// ------------------------------------------------------------------ known flakes
export interface Flake {
    id: string;
    title: string;
    /** only on these models (all when absent) */
    models?: string[];
    targets?: Target[];
    /** regular expressions (case-insensitive) over the failed step and the error's first line; both must match */
    step?: string;
    message?: string;
    doc: string;
}
const isFlake = (v: unknown): v is Flake =>
    isObj(v) &&
    isStr(v.id) &&
    isStr(v.title) &&
    isStr(v.doc) &&
    (v.models === undefined || (Array.isArray(v.models) && v.models.every(isStr))) &&
    (v.targets === undefined || (Array.isArray(v.targets) && v.targets.every(t => t === 'web' || t === 'desktop'))) &&
    (v.step === undefined || isStr(v.step)) &&
    (v.message === undefined || isStr(v.message)) &&
    (v.step !== undefined || v.message !== undefined);
export const FLAKES_FILE = path.join(import.meta.dirname, 'flakes.json');
export const loadFlakes = (file = FLAKES_FILE): Flake[] => {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(v) || v.v !== 1 || !Array.isArray(v.flakes))
        throw new PrepError(`${file}: not { v: 1, flakes: [...] }`, 1);
    const bad = v.flakes.findIndex(f => !isFlake(f));
    if (bad >= 0) throw new PrepError(`${file}: flakes[${bad}] needs id, title, doc and a step or message pattern`, 1);

    return v.flakes as Flake[];
};
/** The known flake a failure matches, or null. */
export const matchFlake = (
    flakes: Flake[],
    f: { model: string; target: Target; step: string | null; message: string },
): Flake | null =>
    flakes.find(
        k =>
            (!k.models || k.models.includes(f.model)) &&
            (!k.targets || k.targets.includes(f.target)) &&
            (!k.step || new RegExp(k.step, 'i').test(f.step ?? '')) &&
            (!k.message || new RegExp(k.message, 'i').test(f.message)),
    ) ?? null;

// ------------------------------------------------------------------ sorting
export type Outcome =
    | 'pr-effect'
    | 'ok'
    | 'no-effect'
    | 'caused-by-pr'
    | 'flaky'
    | 'already-failing'
    | 'known-flake'
    | 'fixed-by-pr'
    | 'skipped';
export interface Verdict {
    target: Target;
    model: string;
    file: string;
    title: string;
    /** the PR adds the test, or changes its text; null when it does neither */
    change: Change | null;
    base: { passed: number; runs: number; step: string | null; message: string | null };
    pr: { passed: number; runs: number; step: string | null; message: string | null };
    rerun?: { passed: number; runs: number };
    outcome: Outcome;
    flake?: string;
}

const firstError = (t: TestResult | undefined): { step: string | null; message: string | null } => ({
    step: t?.errors[0]?.step ?? null,
    message: t?.errors[0]?.message ?? null,
});
const failed = (t: TestResult | undefined): boolean => !!t && t.failed > 0;

/**
 * The outcome of one test from its base and PR results (and the PR rerun when there was one). `changed`: the PR adds
 * the test or changes it, so a base failure at its assertions is the change showing.
 */
export const sortOutcome = (o: {
    changed: boolean;
    base: TestResult | undefined;
    pr: TestResult | undefined;
    rerun?: TestResult;
    flake: Flake | null;
}): Outcome => {
    const baseError = firstError(o.base);
    const prError = firstError(o.pr);
    if (failed(o.pr)) {
        if (o.flake) return 'known-flake';
        if (failed(o.base) && baseError.step === prError.step && !o.changed) return 'already-failing';
        if (o.rerun && !failed(o.rerun) && o.rerun.passed > 0) return 'flaky';

        return 'caused-by-pr';
    }
    if (!o.pr?.passed) return 'skipped';
    if (failed(o.base)) return o.changed ? 'pr-effect' : 'fixed-by-pr';

    return o.changed ? 'no-effect' : 'ok';
};

/**
 * The run's file a reported file is: Playwright reports paths relative to its testDir, the run takes them relative to
 * suite/e2e.
 */
export const runFileOf = (files: string[], reported: string): string | null =>
    files.find(f => f === reported || f.endsWith(`/${reported}`)) ?? null;

// what may stand between two tests: closers, comments, a test( or describe( opener, blank lines
const BETWEEN = /^\s*(?:[})\];,]*|\/\/.*|test(?:\.\w+)*\(|test\.describe(?:\.\w+)*\(.*)\s*$/;

/** Each test's text: from its quoted title up to the next test's, without what stands between them. */
const testTexts = (text: string, titles: string[]): Map<string, string> => {
    const at = titles
        .map(t => ({
            t,
            i: Math.min(...["'", '"', '`'].map(q => text.indexOf(`${q}${t}${q}`)).map(i => (i < 0 ? Infinity : i))),
        }))
        .filter(x => x.i !== Infinity)
        .sort((a, b) => a.i - b.i);
    const own = (from: number, to: number): string => {
        const lines = text.slice(from, to).split('\n');
        while (lines.length > 1 && BETWEEN.test(lines.at(-1) ?? '')) lines.pop();

        return lines.join('\n');
    };

    return new Map(at.map((x, k) => [x.t, own(x.i, at[k + 1]?.i ?? text.length)]));
};

export type Change = 'new' | 'changed';
/**
 * The tests the PR adds (base's copy of the file lacks them) or changes (their own text differs). A change to a shared
 * hook or helper above the tests does not count. A title not found as written (an escaped quote in it) counts as
 * changed.
 */
export const changedTests = (baseText: string | null, prText: string, titles: string[]): Map<string, Change> => {
    if (baseText === null) return new Map(titles.map(t => [t, 'new']));
    const before = testTexts(baseText, titles);
    const after = testTexts(prText, titles);
    const changes = new Map<string, Change>();
    for (const t of titles)
        if (!after.has(t)) changes.set(t, 'changed');
        else if (!before.has(t)) changes.set(t, 'new');
        else if (before.get(t) !== after.get(t)) changes.set(t, 'changed');

    return changes;
};

/** Base's copy of a file (relative to suite/e2e), or null when base has none. */
const baseText = (repo: string, base: string, file: string): string | null => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'show', `${base}:suite/e2e/${file}`], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 1 << 26,
    });

    return r.status === 0 ? r.stdout : null;
};

const resultsDir = (work: string): string => path.join(work, 'abverify');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const abLabel = (side: 'pr' | 'base', target: Target, rerun = false): string =>
    `ab-${side}-${target}${rerun ? '-rerun' : ''}`;
const testKey = (t: TestResult): string => `${t.file}\u0000${t.title}\u0000${t.project}`;
const flakeOf = (flakes: Flake[], t: TestResult, target: Target): Flake | null => {
    const e = firstError(t);

    return failed(t) ? matchFlake(flakes, { model: t.project, target, step: e.step, message: e.message ?? '' }) : null;
};
const workPr = (work: string) => {
    const w = readWork(work);
    if (!w?.pr || !w.sides.base || !w.sides.pr)
        throw new PrepError(`no PR in ${work}: suite-env variant <pr> first`, 2);

    return { repo: w.repo, pr: w.pr, base: w.sides.base.sha, head: w.sides.pr.sha };
};

export interface VerifyOptions {
    work: string;
    from: string;
    files: string[];
    models: string[];
    targets: Target[];
    repeat: number;
    log?: Log;
}
/** Both sides' runs per target, and one more run of the PR's failures no known flake explains. */
export const runBoth = async (o: VerifyOptions): Promise<void> => {
    const log = o.log ?? say;
    workPr(o.work);
    const flakes = loadFlakes();
    for (const target of o.targets) {
        // a rerun left from an earlier run would be read as this one's
        removeSummary(o.work, abLabel('pr', target, true));
        const common = { work: o.work, target, models: o.models, repeat: o.repeat, from: o.from, files: o.files, log };
        const pr = await run({ ...common, side: 'pr', label: abLabel('pr', target) });
        const base = await run({ ...common, side: 'base', label: abLabel('base', target) });
        for (const s of [pr, base]) if (s.setupError) log(`${s.label}: ${s.setupError}`);
        const unexplained = pr.tests.filter(t => failed(t) && !flakeOf(flakes, t, target));
        if (unexplained.length)
            await run({
                ...common,
                side: 'pr',
                repeat: 1,
                models: [...new Set(unexplained.map(t => t.project))],
                grep: unexplained.map(t => escapeRe(t.title)).join('|'),
                label: abLabel('pr', target, true),
            });
    }
};

/**
 * Sorts the saved runs of each target into verdicts, and writes WORK/abverify/results.{json,md}. `from`: the checkout
 * whose tests ran, to tell which the PR adds or changes. Runs again after a fix to flakes.json without running a test.
 */
export const sortRuns = (o: { work: string; from: string; targets: Target[]; log?: Log }): Verdict[] => {
    const log = o.log ?? say;
    const w = workPr(o.work);
    const flakes = loadFlakes();
    const verdicts: Verdict[] = [];
    for (const target of o.targets) {
        const pr = readSummary(o.work, abLabel('pr', target));
        const base = readSummary(o.work, abLabel('base', target));
        if (!pr || !base) {
            log(`${target}: no saved runs of both sides, skipped`);
            continue;
        }
        if (pr.sha !== w.head || base.sha !== w.base)
            throw new PrepError(`${target}: the saved runs are of other builds than ${o.work}'s PR: run again`, 2);
        const again = readSummary(o.work, abLabel('pr', target, true));
        const reruns = new Map(
            again && again.sha === pr.sha && again.at >= pr.at ? again.tests.map(t => [testKey(t), t]) : [],
        );
        const baseBy = new Map(base.tests.map(t => [testKey(t), t]));
        const changedBy = new Map<string, Map<string, Change>>();
        for (const file of new Set(pr.tests.map(t => t.file))) {
            const runFile = runFileOf(pr.files, file);
            const local = runFile ? path.join(o.from, 'suite', 'e2e', runFile) : null;
            if (!runFile || !local || !fs.existsSync(local))
                throw new PrepError(`${file}: not among the run's files in ${o.from}/suite/e2e`, 2);
            const titles = [...new Set(pr.tests.filter(t => t.file === file).map(t => t.title))];
            changedBy.set(
                file,
                changedTests(baseText(w.repo, w.base, runFile), fs.readFileSync(local, 'utf8'), titles),
            );
        }
        for (const t of pr.tests) {
            const b = baseBy.get(testKey(t));
            const flake = flakeOf(flakes, t, target);
            const rerun = reruns.get(testKey(t));
            const change = changedBy.get(t.file)?.get(t.title) ?? null;
            verdicts.push({
                target,
                model: t.project,
                file: t.file,
                title: t.title,
                change,
                base: { passed: b?.passed ?? 0, runs: b?.runs ?? 0, ...firstError(b) },
                pr: { passed: t.passed, runs: t.runs, ...firstError(t) },
                ...(rerun ? { rerun: { passed: rerun.passed, runs: rerun.runs } } : {}),
                outcome: sortOutcome({ changed: change !== null, base: b, pr: t, rerun, flake }),
                ...(flake ? { flake: flake.id } : {}),
            });
        }
    }
    if (!verdicts.length) throw new PrepError(`no saved runs in ${o.work}/e2e: run first`, 2);
    fs.mkdirSync(resultsDir(o.work), { recursive: true });
    fs.writeFileSync(path.join(resultsDir(o.work), 'results.json'), `${JSON.stringify(verdicts, null, 2)}\n`);
    fs.writeFileSync(path.join(resultsDir(o.work), 'results.md'), renderResults(verdicts, w.base, w.head));

    return verdicts;
};

// ------------------------------------------------------------------ the report
const LABEL: Record<Outcome, string> = {
    'pr-effect': 'shows the change',
    ok: 'ok',
    'no-effect': 'passes on base too',
    'caused-by-pr': 'FAILS on the PR',
    flaky: 'flaky (passed on rerun)',
    'already-failing': 'fails on base too',
    'known-flake': 'known flake',
    'fixed-by-pr': 'fixed by the PR',
    skipped: 'skipped',
};
const cell = (s: string): string => s.replaceAll('|', '&#124;').replaceAll('\n', ' ');
const ratio = (r: { passed: number; runs: number }): string => (r.runs ? `${r.passed}/${r.runs}` : '–');

export const renderResults = (vs: Verdict[], base: string, head: string): string => {
    const counts = new Map<Outcome, number>();
    for (const v of vs) counts.set(v.outcome, (counts.get(v.outcome) ?? 0) + 1);
    const out = [
        `Base \`${base.slice(0, 10)}\`, PR \`${head.slice(0, 10)}\`: the PR's e2e tests on both builds.`,
        '',
        [...counts].map(([o, n]) => `${LABEL[o]}: ${n}`).join(' · '),
        '',
        '| Test | Model | Target | Base | PR | Outcome |',
        '| --- | --- | --- | --- | --- | --- |',
    ];
    for (const v of vs) {
        const note =
            v.outcome === 'known-flake' && v.flake
                ? ` (${v.flake})`
                : v.outcome === 'pr-effect' && v.base.step
                  ? ` (base fails at: ${v.base.step})`
                  : v.outcome === 'caused-by-pr' && v.pr.step
                    ? ` (at: ${v.pr.step})`
                    : '';
        out.push(
            `| ${cell(v.title)}${v.change ? ` (${v.change})` : ''} | ${v.model} | ${v.target} | ${ratio(v.base)} | ${ratio(v.pr)}${v.rerun ? `, rerun ${ratio(v.rerun)}` : ''} | ${cell(LABEL[v.outcome] + note)} |`,
        );
    }

    return `${out.join('\n')}\n`;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: suite-ab-verify <command> (see the header of shared/abverify.ts)
  run --work W --from <PR checkout> [--model T3W1,T3T1] [--target web,desktop] [--repeat N] -- <test files>
  sort --work W [--from <PR checkout>] [--target web,desktop]
  show --work W [--md]`;

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                from: { type: 'string' },
                model: { type: 'string' },
                target: { type: 'string' },
                repeat: { type: 'string' },
                md: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${(e as Error).message}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    const [cmd, ...files] = positionals;
    try {
        const work = checkWork(o.work);
        const from = (): string => (o.from ? path.resolve(o.from) : checkoutHere());
        const targets = parseTargets(o.target ?? 'web,desktop');
        const sorted = (): number => {
            const vs = sortRuns({ work, from: from(), targets });
            say(fs.readFileSync(path.join(resultsDir(work), 'results.md'), 'utf8'));

            return vs.some(v => v.outcome === 'caused-by-pr') ? 1 : 0;
        };
        switch (cmd) {
            case 'run': {
                if (!files.length) break;
                const repeat = Number(o.repeat ?? 1);
                if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20)
                    throw new PrepError('--repeat is 1 to 20', 2);
                await runBoth({
                    work,
                    from: from(),
                    files,
                    models: (o.model ?? 'T3W1').split(',').filter(Boolean),
                    targets,
                    repeat,
                });

                return sorted();
            }
            case 'sort':
                return sorted();
            case 'show': {
                const f = path.join(resultsDir(work), o.md ? 'results.md' : 'results.json');
                if (!fs.existsSync(f)) throw new PrepError(`no results in ${resultsDir(work)}: run first`, 2);
                say(fs.readFileSync(f, 'utf8'));

                return 0;
            }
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
