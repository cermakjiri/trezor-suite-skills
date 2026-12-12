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
 * only difference is the app. Two failures are the same when they stopped in the same step at the same line. Each
 * failure on the PR runs once more, unless an existing test fails the same way on base; so does each failure on base
 * with a known flake's signature (shared/flakes.json, shared/docs/flakes.md) where the PR passed. Per test, model and
 * target, the outcome is one of:
 *
 *   pr-effect        a test the PR adds or changes passes on the PR and fails on base: it shows the change
 *   ok               an existing test passes on both
 *   no-effect        a test the PR adds or changes passes on base too: it does not show the change
 *   caused-by-pr     fails on the PR, also when run once more, and base does not fail the same way
 *   flaky            failed on the PR, passed when run once more
 *   already-failing  an existing test fails on both the same way: not the PR's
 *   known-flake      failed with a known flake's signature on the PR and passed when run once more, or failed with
 *                    one on base (also when run once more) while the PR passed: it says nothing about the change
 *   fixed-by-pr      an existing test that fails on base passes on the PR
 *   no-base          passes on the PR, and base has no result for it (its file did not load there, or it was skipped)
 *   skipped          no run of it passed or failed on the PR (skipped, or tagged for the other target)
 *
 * Results: WORK/abverify/results.json and results.md (a table ready for a PR comment). Exits 1 when anything fails on
 * the PR or a run of the PR's side could not start.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { isObj, isStr } from './guards.ts';
import { type Target, parseTargets } from './builds.ts';
import { errorMessage } from './errors.ts';
import {
    type RunSummary,
    type TestResult,
    checkoutHere,
    readSummary,
    removeSummary,
    run,
    testFiles,
} from './e2e-run.ts';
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
    /** regular expressions (case-insensitive) over the failed step and the error's text; both must match */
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
const compiles = (pattern: string | undefined): boolean => {
    try {
        RegExp(pattern ?? '', 'i');

        return true;
    } catch {
        return false;
    }
};
export const FLAKES_FILE = path.join(import.meta.dirname, 'flakes.json');
export const loadFlakes = (file = FLAKES_FILE): Flake[] => {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(v) || v.v !== 1 || !Array.isArray(v.flakes))
        throw new PrepError(`${file}: not { v: 1, flakes: [...] }`, 1);
    for (const [i, f] of v.flakes.entries()) {
        if (!isFlake(f))
            throw new PrepError(`${file}: flakes[${i}] needs id, title, doc and a step or message pattern`, 1);
        if (!compiles(f.step) || !compiles(f.message))
            throw new PrepError(`${file}: ${f.id}: a pattern is no regular expression`, 1);
    }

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
    | 'no-base'
    | 'skipped';
/** What the PR does to a test: adds it, changes its own text, or changes its file where its text was not found. */
export type Change = 'new' | 'changed' | 'unknown';
interface Failure {
    step: string | null;
    message: string | null;
    at: string | null;
}
interface Ratio {
    passed: number;
    runs: number;
}
export interface Verdict {
    target: Target;
    model: string;
    file: string;
    title: string;
    change: Change | null;
    base: Ratio & Failure;
    pr: Ratio & Failure;
    baseRerun?: Ratio & Failure;
    prRerun?: Ratio & Failure;
    outcome: Outcome;
    /** the known flake a failure matched: the PR's failure, or base's where the PR passed */
    flake?: { id: string; side: 'pr' | 'base' };
}

const firstError = (t: TestResult | undefined): Failure => {
    const e = t?.errors[0];

    return { step: e?.step ?? null, message: e?.message ?? null, at: e?.at ?? null };
};
/** Two failures are the same when they stopped in the same step at the same line; one with neither is like no other. */
export const sameFailure = (a: Failure, b: Failure): boolean =>
    (a.step !== null || a.at !== null) && a.step === b.step && a.at === b.at;
const ran = (t: TestResult | undefined): t is TestResult => !!t && t.passed + t.failed > 0;
const failed = (t: TestResult | undefined): boolean => !!t && t.failed > 0;
const passedAll = (t: TestResult | undefined): boolean => !!t && t.passed > 0 && t.failed === 0;
const isChange = (c: Change | null | undefined): boolean => c === 'new' || c === 'changed';
/** An existing test failing on base the way it fails on the PR: not the PR's, and not run again. */
const sharedFailure = (changed: boolean, base: TestResult | undefined, pr: TestResult | undefined): boolean =>
    !changed && failed(base) && failed(pr) && sameFailure(firstError(base), firstError(pr));
const flakeOf = (flakes: Flake[], t: TestResult | undefined, target: Target): Flake | null =>
    t && failed(t)
        ? matchFlake(flakes, {
              model: t.project,
              target,
              step: firstError(t).step,
              message: firstError(t).message ?? '',
          })
        : null;

/**
 * The outcome of one test from its base and PR results and their reruns. `changed`: the PR adds the test or changes
 * it, so a base failure is the change showing.
 */
export const sortOutcome = (o: {
    changed: boolean;
    base: TestResult | undefined;
    pr: TestResult | undefined;
    baseRerun?: TestResult;
    prRerun?: TestResult;
    isFlake: (t: TestResult) => boolean;
}): Outcome => {
    if (!ran(o.pr)) return 'skipped';
    if (failed(o.pr)) {
        if (sharedFailure(o.changed, o.base, o.pr)) return 'already-failing';
        if (passedAll(o.prRerun)) return o.isFlake(o.pr) ? 'known-flake' : 'flaky';

        return 'caused-by-pr';
    }
    const base = o.baseRerun ?? o.base;
    if (!ran(base)) return 'no-base';
    if (failed(base)) {
        if (o.isFlake(base)) return 'known-flake';

        return o.changed ? 'pr-effect' : 'fixed-by-pr';
    }

    return o.changed ? 'no-effect' : 'ok';
};

/**
 * The run's file a reported file is: Playwright reports paths relative to its testDir, the run takes them relative to
 * suite/e2e.
 */
export const runFileOf = (files: string[], reported: string): string | null =>
    files.find(f => f === reported || f.endsWith(`/${reported}`)) ?? null;

const TEST_OPENER = /^\s*test(?:\.(?:only|skip|fixme|fail|slow))?\s*\(/;
const indentOf = (line: string): number => line.length - line.trimStart().length;
/**
 * A test's own text, from its `test(` line to its closing line, found by indentation (the e2e tests are formatted);
 * null when its title is not in the file as written (built in a template, or with an escaped quote).
 */
const testText = (lines: string[], title: string): string | null => {
    const quoted = ["'", '"', '`'].map(q => `${q}${title}${q}`);
    for (const [i, line] of lines.entries()) {
        if (!quoted.some(q => line.includes(q))) continue;
        const opener = [i, i - 1].find(k => TEST_OPENER.test(lines[k] ?? ''));
        if (opener === undefined) continue;
        const indent = indentOf(lines[opener] ?? '');
        let end = i + 1;
        while (end < lines.length && (!lines[end]?.trim() || indentOf(lines[end] ?? '') > indent)) end += 1;
        if (indentOf(lines[end] ?? '') === indent && /^\s*[)}]/.test(lines[end] ?? '')) end += 1;
        const own = lines.slice(opener, end);
        while (own.length > 1 && !own.at(-1)?.trim()) own.pop();

        return own.join('\n');
    }

    return null;
};
/**
 * What the PR does to each test: base's copy of the file lacks it (new), or its own text differs (changed). A change
 * to a hook, helper or another test leaves it alone. A test whose title is not in the file as written is unknown when
 * the file changed.
 */
export const changedTests = (baseText: string | null, prText: string, titles: string[]): Map<string, Change> => {
    const changes = new Map<string, Change>();
    const before = baseText?.split('\n') ?? null;
    const after = prText.split('\n');
    for (const t of titles) {
        const now = testText(after, t);
        const then = before && testText(before, t);
        if (!before) changes.set(t, 'new');
        else if (now === null) {
            if (prText !== baseText) changes.set(t, 'unknown');
        } else if (then === null) changes.set(t, 'new');
        else if (then !== now) changes.set(t, 'changed');
    }

    return changes;
};

const git = (repo: string, args: string[]) =>
    spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26 });
/** Base's copy of a file (relative to suite/e2e), or null when base has none. */
const baseText = (repo: string, base: string, file: string): string | null => {
    const at = `suite/e2e/${file}`;
    const listed = git(repo, ['ls-tree', '--name-only', base, '--', at]);
    if (listed.status !== 0) throw new PrepError(`git ls-tree ${base} ${at}: ${listed.stderr.trim()}`, 1);
    if (!listed.stdout.trim()) return null;
    const shown = git(repo, ['show', `${base}:${at}`]);
    if (shown.status !== 0) throw new PrepError(`git show ${base}:${at}: ${shown.stderr.trim()}`, 1);

    return shown.stdout;
};
/** Per reported file, what the PR does to each of its tests that ran. */
const changesOf = (repo: string, base: string, from: string, pr: RunSummary): Map<string, Map<string, Change>> => {
    const byFile = new Map<string, Map<string, Change>>();
    for (const file of new Set(pr.tests.map(t => t.file))) {
        const runFile = runFileOf(pr.files, file);
        if (runFile === null || !fs.existsSync(path.join(from, 'suite', 'e2e', runFile)))
            throw new PrepError(`${file}: not among the run's files in ${from}/suite/e2e`, 2);
        const titles = [...new Set(pr.tests.filter(t => t.file === file).map(t => t.title))];
        const text = fs.readFileSync(path.join(from, 'suite', 'e2e', runFile), 'utf8');
        byFile.set(file, changedTests(baseText(repo, base, runFile), text, titles));
    }

    return byFile;
};

const resultsDir = (work: string): string => path.join(work, 'abverify');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const abLabel = (side: 'pr' | 'base', target: Target, rerun = false): string =>
    `ab-${side}-${target}${rerun ? '-rerun' : ''}`;
const testKey = (t: TestResult): string => `${t.file}\u0000${t.title}\u0000${t.project}`;
const byKey = (s: RunSummary | null): Map<string, TestResult> => new Map((s?.tests ?? []).map(t => [testKey(t), t]));
const workPr = (work: string) => {
    const w = readWork(work);
    if (!w?.pr || !w.sides.base || !w.sides.pr)
        throw new PrepError(`no PR in ${work}: suite-env variant <pr> first`, 2);

    return { repo: w.repo, base: w.sides.base.sha, head: w.sides.pr.sha };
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
/** Per target, both sides' runs, then one more run of the failures that need one (see the header). */
export const runBoth = async (o: VerifyOptions): Promise<void> => {
    const log = o.log ?? say;
    const w = workPr(o.work);
    const flakes = loadFlakes();
    const files = testFiles(o.from, o.files);
    for (const target of o.targets) {
        // runs left from an earlier run would be read as this one's
        for (const side of ['pr', 'base'] as const)
            for (const rerun of [false, true]) removeSummary(o.work, abLabel(side, target, rerun));
        const common = { work: o.work, target, models: o.models, repeat: o.repeat, from: o.from, files, log };
        const pr = await run({ ...common, side: 'pr', label: abLabel('pr', target) });
        const base = await run({ ...common, side: 'base', label: abLabel('base', target) });
        for (const s of [pr, base]) if (s.setupError) log(`${s.label}: ${s.setupError}`);
        const changes = changesOf(w.repo, w.base, o.from, pr);
        const baseBy = byKey(base);
        const prBy = byKey(pr);
        const again = {
            pr: pr.tests.filter(
                t =>
                    failed(t) && !sharedFailure(isChange(changes.get(t.file)?.get(t.title)), baseBy.get(testKey(t)), t),
            ),
            base: base.tests.filter(b => {
                const t = prBy.get(testKey(b));

                return ran(t) && !failed(t) && flakeOf(flakes, b, target) !== null;
            }),
        };
        for (const side of ['pr', 'base'] as const) {
            const tests = again[side];
            if (!tests.length) continue;
            await run({
                ...common,
                side,
                repeat: 1,
                models: [...new Set(tests.map(t => t.project))],
                grep: [...new Set(tests.map(t => escapeRe(t.title)))].join('|'),
                label: abLabel(side, target, true),
            });
        }
    }
};

export interface Results {
    v: 1;
    base: string;
    head: string;
    /** a run that failed before any test, or a target without both sides' runs */
    setup: { target: Target; run: string; error: string }[];
    verdicts: Verdict[];
}
const sameRun = (a: RunSummary, b: RunSummary): boolean =>
    a.files.join('\u0000') === b.files.join('\u0000') && a.models.join() === b.models.join() && a.repeat === b.repeat;
const sideOf = (t: TestResult | undefined): Ratio & Failure => ({
    passed: t?.passed ?? 0,
    runs: t?.runs ?? 0,
    ...firstError(t),
});

/**
 * Sorts the saved runs of each target into verdicts, and writes WORK/abverify/results.{json,md}. `from`: the checkout
 * whose tests ran, to tell which the PR adds or changes.
 */
export const sortRuns = (o: { work: string; from: string; targets: Target[] }): Results => {
    const w = workPr(o.work);
    const flakes = loadFlakes();
    const results: Results = { v: 1, base: w.base, head: w.head, setup: [], verdicts: [] };
    let sorted = 0;
    for (const target of o.targets) {
        const pr = readSummary(o.work, abLabel('pr', target));
        const base = readSummary(o.work, abLabel('base', target));
        if (!pr || !base) {
            results.setup.push({ target, run: abLabel(pr ? 'base' : 'pr', target), error: 'no saved run' });
            continue;
        }
        if (pr.sha !== w.head || base.sha !== w.base || base.at < pr.at || !sameRun(pr, base))
            throw new PrepError(
                `${target}: the saved base and PR runs are not one run of ${o.work}'s PR: run again`,
                2,
            );
        sorted += 1;
        const rerunOf = (s: RunSummary | null, of: RunSummary): RunSummary | null =>
            s && s.sha === of.sha && s.at >= base.at ? s : null;
        const prRerun = rerunOf(readSummary(o.work, abLabel('pr', target, true)), pr);
        const baseRerun = rerunOf(readSummary(o.work, abLabel('base', target, true)), base);
        for (const s of [pr, base, prRerun, baseRerun])
            if (s?.setupError) results.setup.push({ target, run: s.label, error: s.setupError });
        const changes = changesOf(w.repo, w.base, o.from, pr);
        const baseBy = byKey(base);
        const prRerunBy = byKey(prRerun);
        const baseRerunBy = byKey(baseRerun);
        const isFlake = (t: TestResult): boolean => flakeOf(flakes, t, target) !== null;
        for (const t of pr.tests) {
            const b = baseBy.get(testKey(t));
            const prAgain = prRerunBy.get(testKey(t));
            const baseAgain = baseRerunBy.get(testKey(t));
            const change = changes.get(t.file)?.get(t.title) ?? null;
            const prFlake = flakeOf(flakes, t, target);
            const baseFlake = failed(t) ? null : flakeOf(flakes, baseAgain ?? b, target);
            const flake = prFlake ?? baseFlake;
            results.verdicts.push({
                target,
                model: t.project,
                file: t.file,
                title: t.title,
                change,
                base: sideOf(b),
                pr: sideOf(t),
                ...(baseAgain ? { baseRerun: sideOf(baseAgain) } : {}),
                ...(prAgain ? { prRerun: sideOf(prAgain) } : {}),
                outcome: sortOutcome({
                    changed: isChange(change),
                    base: b,
                    pr: t,
                    baseRerun: baseAgain,
                    prRerun: prAgain,
                    isFlake,
                }),
                ...(flake ? { flake: { id: flake.id, side: prFlake ? 'pr' : 'base' } } : {}),
            });
        }
    }
    if (!sorted) throw new PrepError(`no saved runs of both sides in ${o.work}/e2e: run first`, 2);
    fs.mkdirSync(resultsDir(o.work), { recursive: true });
    fs.writeFileSync(path.join(resultsDir(o.work), 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
    fs.writeFileSync(path.join(resultsDir(o.work), 'results.md'), renderResults(results));

    return results;
};
/** Something fails on the PR, or a run of the PR's side could not start. */
export const failsOnPr = (r: Results): boolean =>
    r.verdicts.some(v => v.outcome === 'caused-by-pr') || r.setup.some(s => s.run.startsWith('ab-pr-'));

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
    'no-base': 'no result on base',
    skipped: 'skipped',
};
const CHANGE: Record<Change, string> = { new: ' (new)', changed: ' (changed)', unknown: ' (in a changed file)' };
const cell = (s: string): string => s.replaceAll('|', '&#124;').replaceAll('\n', ' ');
const ratio = (r: Ratio): string => (r.runs ? `${r.passed}/${r.runs}` : '–');
const withRerun = (r: Ratio, again: Ratio | undefined): string =>
    `${ratio(r)}${again ? `, rerun ${ratio(again)}` : ''}`;

const noteOf = (v: Verdict): string => {
    switch (v.outcome) {
        case 'known-flake':
            return v.flake ? ` (${v.flake.id}${v.flake.side === 'base' ? ', on base' : ''})` : '';
        case 'pr-effect': {
            const step = (v.baseRerun ?? v.base).step;

            return step ? ` (base fails at: ${step})` : '';
        }
        case 'caused-by-pr':
            return [
                v.pr.step ? ` (at: ${v.pr.step})` : '',
                v.flake ? ` (matches ${v.flake.id}, failed again)` : '',
            ].join('');
        case 'ok':
        case 'no-effect':
        case 'flaky':
        case 'already-failing':
        case 'fixed-by-pr':
        case 'no-base':
        case 'skipped':
            return '';
    }
};

export const renderResults = (r: Results): string => {
    const counts = new Map<Outcome, number>();
    for (const v of r.verdicts) counts.set(v.outcome, (counts.get(v.outcome) ?? 0) + 1);
    const out = [
        `Base \`${r.base.slice(0, 10)}\`, PR \`${r.head.slice(0, 10)}\`: the PR's e2e tests on both builds.`,
        '',
    ];
    if (r.setup.length) {
        for (const s of r.setup) out.push(`- **${s.target}, ${s.run} did not run its tests:** ${cell(s.error)}`);
        out.push('');
    }
    out.push(
        [...counts].map(([o, n]) => `${LABEL[o]}: ${n}`).join(' · '),
        '',
        '| Test | Model | Target | Base | PR | Outcome |',
        '| --- | --- | --- | --- | --- | --- |',
    );
    for (const v of r.verdicts)
        out.push(
            `| ${cell(v.title)}${v.change ? CHANGE[v.change] : ''} | ${v.model} | ${v.target} | ${withRerun(v.base, v.baseRerun)} | ${withRerun(v.pr, v.prRerun)} | ${cell(LABEL[v.outcome] + noteOf(v))} |`,
        );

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
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    const [cmd, ...files] = positionals;
    try {
        const work = checkWork(o.work);
        const from = (): string => (o.from ? path.resolve(o.from) : checkoutHere());
        const targets = parseTargets(o.target ?? 'web,desktop');
        const sorted = (): number => {
            const r = sortRuns({ work, from: from(), targets });
            say(fs.readFileSync(path.join(resultsDir(work), 'results.md'), 'utf8'));

            return failsOnPr(r) ? 1 : 0;
        };
        switch (cmd ?? '') {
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
