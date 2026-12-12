/**
 * Running suite/e2e Playwright tests against a cached build (shared/builds.ts), under the machine's locks: the one
 * runner suite-e2e-author's gate and suite-ab-verify use.
 *
 *   suite-e2e run  --work W --side <side|rev> --target web|desktop [--model T3W1,T3T1] [--repeat N] [--grep RE]
 *                  [--from <checkout>] [--label NAME] -- <test files, relative to suite/e2e>
 *   suite-e2e gate --work W --side <side|rev> [--from <checkout>] [--repeat N] [--model T3W1,T3T1]
 *                  [--target web,desktop] -- <test files>      lint (ESLINT_RULE_SET=all), e2e type-check, then run
 *                                                              every model on every target N times
 *   suite-e2e show --work W [--label NAME]                     the results of earlier runs
 *
 * A run happens in the side's build clone, which has the build, node_modules and Playwright:
 *   1. suite/e2e of --from (default: the checkout the command runs in) is mirrored into the clone, so the tests and
 *      their support code are the author's while the app is the side's build (the clone's own suite/e2e comes back
 *      afterwards);
 *   2. the desktop launcher of that copy gets a --user-data-dir under WORK: suite/e2e's own launcher removes the
 *      default profile, which is the developer's own desktop Suite;
 *   3. web is served from the clone's build on a free localhost port (BASE_URL);
 *   4. the machine and the emulator are taken in line (suite-env's take, issue #1 Q1) and kept fresh while it runs;
 *   5. Playwright runs with a JSON report; the summary (per test: passed, failed, the first error line and step) goes
 *      to WORK/e2e/<label>.json.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type BuildRecord, type Target, TargetSchema, find, parseTargets, repoOf, resolveRev } from './builds.ts';
import { errorMessage } from './errors.ts';
import { LEASES, rebindLease, refreshLease, withLock } from './lock.ts';
import { MODELS, type Model, ModelSchema, readJsonLines, tryReadJsonFile } from './parse.ts';
import { noteUse } from './session.ts';
import {
    checkWork,
    onSignals,
    pickWebPort,
    readWork,
    releaseResources,
    spawnDetached,
    takeResources,
    waitExit,
} from './suite-env.ts';
import { profileOf, regtest as tenvRegtest, up as tenvUp } from './tenv.ts';
import { PrepError, appPackage, nvmrcNode, yarnPathOf } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
const E2E = path.join('suite', 'e2e');
// the step of a failure inside a hook, which the JSON reporter drops
const STEPS_REPORTER = path.join(import.meta.dirname, 'playwright-steps-reporter.mjs');
export { MODELS, type Model, ModelSchema };

// ------------------------------------------------------------------ the report
export const TestErrorSchema = z.object({
    message: z.string(),
    step: z.string().nullable(),
    at: z.exactOptional(z.string().nullable()),
});
export const TestResultSchema = z.object({
    file: z.string(),
    title: z.string(),
    project: z.string(),
    runs: z.number(),
    passed: z.number(),
    failed: z.number(),
    skipped: z.number(),
    /**
     * Per failed run: the first error's first line (and the locator a timed-out call waited for), the step it failed
     * in, and where it was thrown (file:line under suite/e2e). Summaries written before `at` existed lack it.
     */
    errors: z.array(TestErrorSchema),
});
export type TestResult = z.infer<typeof TestResultSchema>;

export const RunSummarySchema = z.object({
    label: z.string(),
    side: z.string(),
    sha: z.string(),
    target: TargetSchema,
    models: z.array(z.string()),
    repeat: z.number(),
    files: z.array(z.string()),
    at: z.string(),
    exitCode: z.number(),
    tests: z.array(TestResultSchema),
    /** a run that failed before any test (a compile error, a missing project) */
    setupError: z.exactOptional(z.string()),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

const FailedStepLineSchema = z.object({
    project: z.exactOptional(z.string()),
    title: z.exactOptional(z.string()),
    startTime: z.exactOptional(z.string()),
    workerIndex: z.exactOptional(z.unknown()),
    step: z.string().nullable(),
});

const PlaywrightLocationSchema = z.object({ file: z.string(), line: z.number() });
const PlaywrightErrorSchema = z.object({
    message: z.exactOptional(z.string()),
    location: z.exactOptional(z.unknown()),
});
interface PlaywrightStep {
    title?: string;
    error?: unknown;
    steps?: PlaywrightStep[];
}
const PlaywrightStepSchema: z.ZodType<PlaywrightStep> = z.lazy(() =>
    z.object({
        title: z.exactOptional(z.string()),
        error: z.exactOptional(z.unknown()),
        steps: z.exactOptional(z.array(PlaywrightStepSchema)),
    }),
);
const PlaywrightResultSchema = z.object({
    status: z.exactOptional(z.string()),
    startTime: z.exactOptional(z.string()),
    workerIndex: z.exactOptional(z.unknown()),
    errors: z.exactOptional(z.array(PlaywrightErrorSchema)),
    error: z.exactOptional(PlaywrightErrorSchema),
    steps: z.exactOptional(z.array(PlaywrightStepSchema)),
});
const PlaywrightTestSchema = z.object({
    projectName: z.exactOptional(z.string()),
    results: z.exactOptional(z.array(PlaywrightResultSchema)),
});
const PlaywrightSpecSchema = z.object({
    title: z.exactOptional(z.string()),
    tests: z.exactOptional(z.array(PlaywrightTestSchema)),
});
interface PlaywrightSuite {
    file?: string;
    specs?: z.infer<typeof PlaywrightSpecSchema>[];
    suites?: PlaywrightSuite[];
}
const PlaywrightSuiteSchema: z.ZodType<PlaywrightSuite> = z.lazy(() =>
    z.object({
        file: z.exactOptional(z.string()),
        specs: z.exactOptional(z.array(PlaywrightSpecSchema)),
        suites: z.exactOptional(z.array(PlaywrightSuiteSchema)),
    }),
);
const PlaywrightReportSchema = z.object({
    suites: z.exactOptional(z.array(PlaywrightSuiteSchema)),
    errors: z.exactOptional(z.array(PlaywrightErrorSchema)),
});

const E2eGroupsSchema = z.array(z.unknown());

// ANSI colours Playwright puts in error messages
const ESC = String.fromCharCode(27);
const plain = (s: string): string => s.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

/** The deepest failed step of a result: where the test stopped. */
const failedStep = (steps: PlaywrightStep[]): string | null => {
    for (const s of steps) {
        if (typeof s.error !== 'object' || s.error === null || Array.isArray(s.error)) continue;

        return failedStep(s.steps ?? []) ?? (s.title || null);
    }

    return null;
};

/** The key of one run of a test in the JSON report and in playwright-steps-reporter.mjs's lines. */
const runKey = (project: string, title: string, startTime: string, workerIndex: unknown): string =>
    [project, title, startTime, String(workerIndex)].join('\u0000');
/** playwright-steps-reporter.mjs's lines: the step of each failed run, from every step category. */
export const readFailedSteps = (file: string): Map<string, string | null> => {
    const steps = new Map<string, string | null>();
    for (const v of readJsonLines(FailedStepLineSchema, file)) {
        steps.set(runKey(v.project ?? '', v.title ?? '', v.startTime ?? '', v.workerIndex), v.step);
    }

    return steps;
};
/** The first line of an error's message, and the locator a timed-out call waited for (its call log says which). */
const errorText = (message: string, fallback: string): string => {
    const lines = plain(message).split('\n');
    const first = (lines.find(l => l.trim()) ?? fallback).trim();
    const waited = lines.map(l => /^\s*- waiting for (.+)$/.exec(l)?.[1]).find(Boolean);

    return (waited ? `${first} (waiting for ${waited.trim()})` : first).slice(0, 300);
};
/** Where an error was thrown, relative to suite/e2e (both sides run the same tests, so it is the same place). */
const errorAt = (location: unknown): string | null => {
    const parsed = PlaywrightLocationSchema.safeParse(location);
    if (!parsed.success) return null;
    const marker = `/${E2E}/`;
    const i = parsed.data.file.lastIndexOf(marker);

    return `${i >= 0 ? parsed.data.file.slice(i + marker.length) : path.basename(parsed.data.file)}:${parsed.data.line}`;
};

/**
 * Playwright's JSON report as one line per test and project, its repeats folded together. `steps`: the failed runs'
 * steps from playwright-steps-reporter.mjs, which sees the steps inside hooks the JSON report drops.
 */
export const summarizeReport = (
    report: unknown,
    steps: Map<string, string | null> = new Map(),
): { tests: TestResult[]; setupError?: string } => {
    const tests = new Map<string, TestResult>();
    const walk = (suite: PlaywrightSuite, file: string): void => {
        const f = suite.file || file;
        for (const spec of suite.specs ?? []) {
            for (const t of spec.tests ?? []) {
                const project = t.projectName ?? '';
                const title = spec.title ?? '';
                const key = `${f}\u0000${title}\u0000${project}`;
                const r = tests.get(key) ?? {
                    file: f,
                    title,
                    project,
                    runs: 0,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                    errors: [],
                };
                for (const res of t.results ?? []) {
                    r.runs += 1;
                    const status = res.status ?? '';
                    if (status === 'passed') r.passed += 1;
                    else if (status === 'skipped') r.skipped += 1;
                    else {
                        r.failed += 1;
                        const err = res.errors?.[0] ?? res.error ?? null;
                        const rk = runKey(project, title, res.startTime ?? '', res.workerIndex);
                        r.errors.push({
                            message: errorText(err?.message ?? '', status),
                            step: steps.has(rk) ? (steps.get(rk) ?? null) : failedStep(res.steps ?? []),
                            at: errorAt(err?.location),
                        });
                    }
                }
                tests.set(key, r);
            }
        }
        for (const child of suite.suites ?? []) walk(child, f);
    };
    const parsed = PlaywrightReportSchema.safeParse(report);
    const root = parsed.success ? parsed.data : {};
    for (const s of root.suites ?? []) walk(s, '');
    const setupErrors = (root.errors ?? []).map(e => plain(e.message ?? '').split('\n')[0] ?? '').filter(Boolean);

    return { tests: [...tests.values()], ...(setupErrors.length ? { setupError: setupErrors.join(' | ') } : {}) };
};

const resultsDir = (work: string): string => path.join(work, 'e2e');
const summaryFile = (work: string, label: string): string => path.join(resultsDir(work), `${label}.json`);
/** A summary this file wrote; anything else in the dir is skipped. */
export const isRunSummary = (v: unknown): v is RunSummary => RunSummarySchema.safeParse(v).success;
/** The summary of the run labelled `label` in WORK, or null. */
export const readSummary = (work: string, label: string): RunSummary | null =>
    tryReadJsonFile(RunSummarySchema, summaryFile(work, label));
export const removeSummary = (work: string, label: string): void =>
    fs.rmSync(summaryFile(work, label), { force: true });
export const readSummaries = (work: string): RunSummary[] => {
    const dir = resultsDir(work);
    if (!exists(dir)) return [];

    return fs
        .readdirSync(dir)
        .filter(f => f.endsWith('.json') && !f.endsWith('.report.json'))
        .flatMap(f => {
            const s = tryReadJsonFile(RunSummarySchema, path.join(dir, f));

            return s ? [s] : [];
        });
};

export const summaryText = (s: RunSummary): string => {
    const lines = [
        `${s.label}: ${s.target} ${s.side} ${s.sha.slice(0, 10)} · ${s.models.join(',')} × ${s.repeat} · exit ${s.exitCode}`,
    ];
    if (s.setupError) lines.push(`  SETUP: ${s.setupError}`);
    for (const t of s.tests) {
        const mark = t.failed ? 'FAIL' : t.passed ? 'ok  ' : 'skip';
        lines.push(`  ${mark} ${t.project.padEnd(5)} ${t.passed}/${t.runs}  ${t.file} › ${t.title}`);
        for (const e of t.errors.slice(0, 2)) lines.push(`         ${e.step ? `[${e.step}] ` : ''}${e.message}`);
    }

    return lines.join('\n');
};

// ------------------------------------------------------------------ the clone
/** suite/e2e of `from` into the clone's (node_modules and test output stay). */
const mirrorE2e = (from: string, clone: string): void => {
    if (path.resolve(from) === path.resolve(clone)) return;
    const r = spawnSync(
        'rsync',
        [
            '-a',
            '--delete',
            '--exclude',
            'node_modules',
            '--exclude',
            'test-results',
            '--exclude',
            '.env',
            `${path.join(from, E2E)}/`,
            `${path.join(clone, E2E)}/`,
        ],
        { encoding: 'utf8' },
    );
    if (r.status !== 0) throw new PrepError(`copying ${from}/${E2E} into the clone failed: ${r.stderr}`, 1);
};
/** The clone's own suite/e2e back. */
const restoreE2e = (clone: string): void => {
    spawnSync('git', ['-c', 'core.fsmonitor=false', 'checkout', '--quiet', '--', E2E], { cwd: clone });
    spawnSync('git', ['-c', 'core.fsmonitor=false', 'clean', '-fdq', '--', E2E], { cwd: clone });
};

/** The launcher's first argument is the app; a --user-data-dir right after it keeps the run off the user's profile. */
export const patchElectronLauncher = (clone: string, userData: string): void => {
    const file = path.join(clone, E2E, 'support', 'electron.ts');
    const text = fs.readFileSync(file, 'utf8');
    const anchor = /(\n\s*)appDir,\n/;
    if (!anchor.test(text) || !text.includes("'--remove-user-data-on-start'"))
        throw new PrepError(
            `${E2E}/support/electron.ts changed: no place for --user-data-dir, and its launcher would remove the developer's desktop profile; desktop runs are refused until suite-e2e is updated`,
            1,
        );
    fs.writeFileSync(file, text.replace(anchor, `$1appDir,$1${JSON.stringify(`--user-data-dir=${userData}`)},\n`));
};

/** The Node the clone was built with: yarn runs every bin and script on the Node that started it. */
const clonesNode = (clone: string): string => nvmrcNode(clone, { sameMajor: true }).bin;
const nodeEnv = (clone: string): NodeJS.ProcessEnv => {
    const node = nvmrcNode(clone, { sameMajor: true });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${path.dirname(node.bin)}:${process.env.PATH ?? ''}` };
    // a CI value switches the e2e config to retries and the GitHub reporter
    delete env.CI;
    delete env.GITHUB_ACTIONS;

    return env;
};

/** Sleeps without returning to the event loop (a signal handler cannot await). */
const sleepSync = (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const groupAlive = (pid: number): boolean => {
    try {
        process.kill(-pid, 0);

        return true;
    } catch {
        return false;
    }
};
/** Ends a detached child's whole process group and waits for it (10 s, then SIGKILL). */
const stopGroupSync = (child: ChildProcess | null): void => stopGroup(child?.pid);
const stopGroup = (pid: number | undefined): void => {
    if (!pid || !groupAlive(pid)) return;
    try {
        process.kill(-pid, 'SIGTERM');
    } catch {
        return;
    }
    for (let i = 0; i < 50 && groupAlive(pid); i++) sleepSync(200);
    if (groupAlive(pid))
        try {
            process.kill(-pid, 'SIGKILL');
        } catch {
            // gone meanwhile
        }
};

/**
 * The process groups a run starts in a clone (the Playwright runner, the web server), kept in the clone while they
 * run: a run killed without its cleanup (SIGKILL) leaves them going, holding the emulator and the app, and the next
 * run of the clone ends them before it takes anything.
 */
const groupsFile = (clone: string): string => path.join(clone, '.suite-build', 'e2e-groups.json');
const readGroups = (clone: string): number[] => {
    const v = tryReadJsonFile(E2eGroupsSchema, groupsFile(clone));

    return v ? v.filter((g): g is number => typeof g === 'number' && Number.isInteger(g) && g > 1) : [];
};
const writeGroups = (clone: string, groups: number[]): void => {
    fs.mkdirSync(path.dirname(groupsFile(clone)), { recursive: true });
    fs.writeFileSync(groupsFile(clone), JSON.stringify([...new Set(groups)]));
};
const keepGroup = (clone: string, child: ChildProcess | null): void => {
    if (child?.pid) writeGroups(clone, [...readGroups(clone), child.pid]);
};
/** Whether a process of the group still runs from the clone: a group id the system reused is somebody else's. */
const groupOfClone = (pgid: number, clone: string): boolean =>
    spawnSync('ps', ['-axo', 'pgid=,command='], { encoding: 'utf8' })
        .stdout.split('\n')
        .some(l => {
            const m = /^\s*(\d+)\s+(.*)$/.exec(l);

            return Number(m?.[1]) === pgid && (m?.[2] ?? '').includes(clone);
        });
/** Ends the groups a killed run of the clone left; call it holding the clone's lock. */
export const endLeftGroups = (clone: string, log: Log): void => {
    for (const g of readGroups(clone))
        if (groupAlive(g) && groupOfClone(g, clone)) {
            log(`ending what a killed e2e run of this clone left running (process group ${g})`);
            stopGroup(g);
        }
    fs.rmSync(groupsFile(clone), { force: true });
};

/** How long vite preview may take to serve the build. */
const WEB_START_MS = 60000;
const serveWeb = async (clone: string, port: number, logFile: string): Promise<ChildProcess> => {
    const app = appPackage(clone, 'web-app').dir;
    const child = spawnDetached(
        clonesNode(clone),
        [
            yarnPathOf(clone),
            'vite',
            'preview',
            '-c',
            './preview.vite.config.mts',
            '--outDir',
            './build',
            '--mode',
            'production',
            '--port',
            String(port),
            '--strictPort',
        ],
        { cwd: app, env: { ...nodeEnv(clone), BROWSER: 'none' }, logFile },
    );
    const deadline = Date.now() + WEB_START_MS;
    while (Date.now() < deadline && child.exitCode === null) {
        try {
            if ((await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(2000) })).ok) return child;
        } catch {
            // not up yet
        }
        await sleep(500);
    }
    stopGroupSync(child);
    throw new PrepError(
        `the web build did not come up on :${port} ${child.exitCode === null ? `in ${WEB_START_MS / 1000} s` : `(the server exited with ${child.exitCode})`}, see ${logFile}`,
        1,
    );
};

// ------------------------------------------------------------------ running
export interface RunOptions {
    work: string;
    side: string;
    target: Target;
    models: string[];
    repeat: number;
    grep?: string;
    from: string;
    files: string[];
    label?: string;
    log?: Log;
}

const sideRecord = async (
    work: string,
    side: string,
    target: Target,
): Promise<{ sha: string; record: BuildRecord }> => {
    const w = readWork(work);
    const s = w?.sides[side] ?? { sha: await resolveRev(w?.repo ?? repoOf(undefined), side), profile: 'e2e' as const };
    const record = find(s.sha, s.profile, [target]);
    if (!record) throw new PrepError(`no ${target} build of ${side}: suite-env build ${side} --target ${target}`, 2);
    noteUse(record.clone);

    return { sha: s.sha, record };
};

/** Test files relative to suite/e2e in one spelling (`./tests/x` is `tests/x`): a summary names each as the run did. */
export const testFiles = (from: string, files: string[]): string[] =>
    files.map(f => {
        const n = path.posix.normalize(f);
        if (
            path.isAbsolute(n) ||
            n.startsWith('..') ||
            !fs.statSync(path.join(from, E2E, n), { throwIfNoEntry: false })?.isFile()
        )
            throw new PrepError(`${f}: not a test file under ${from}/${E2E}`, 2);

        return n;
    });

/** Whether one of the test files (relative to suite/e2e of `from`) runs on regtest. */
export const usesRegtest = (from: string, files: string[]): boolean =>
    files.some(f => {
        try {
            return /regtest/i.test(fs.readFileSync(path.join(from, E2E, f), 'utf8'));
        } catch {
            return false;
        }
    });

/** One Playwright run in the side's clone; resolves with its summary (also written to WORK/e2e/<label>.json). */
export const run = async (opts: RunOptions): Promise<RunSummary> => {
    const o = { ...opts, files: testFiles(opts.from, opts.files) };
    const log = o.log ?? say;
    for (const m of o.models)
        if (!(MODELS as readonly string[]).includes(m)) throw new PrepError(`unknown model ${m}`, 2);
    const { sha, record } = await sideRecord(o.work, o.side, o.target);
    const label = o.label ?? `${o.side}-${o.target}-${o.models.join('+')}`;
    if (!/^[\w.+-]+$/.test(label)) throw new PrepError(`--label is letters, digits and . _ + -, not ${label}`, 2);
    const dir = resultsDir(o.work);
    fs.mkdirSync(dir, { recursive: true });
    const report = path.join(dir, `${label}.report.json`);
    const stepsFile = path.join(dir, `${label}.steps.jsonl`);
    for (const f of [report, stepsFile]) fs.rmSync(f, { force: true });
    // this run's own key: two runs of one WORK (base and PR side by side) must not re-enter each other's leases
    const key = `suite-e2e:${o.work}:${process.pid}`;
    const node = clonesNode(record.clone);
    // the clone's lock for the whole run: no build of it changes the app, no other run mirrors its tests in
    return withLock(`clone-${record.name}`, { kind: 'e2e', label: `e2e ${label}` }, {}, async () => {
        let web: ChildProcess | null = null;
        let tests: ChildProcess | null = null;
        const cleanUp = (): void => {
            // the runner first: once the leases are free another session may take the emulator
            stopGroupSync(tests);
            stopGroupSync(web);
            fs.rmSync(groupsFile(record.clone), { force: true });
            restoreE2e(record.clone);
            // releases only what this key holds: also the machine taken while the emulator was still awaited
            releaseResources(key, key);
        };
        // set while this process holds the clone: a run killed while it waits for it leaves the clone alone
        const offSignals = onSignals(cleanUp);
        const refresh = setInterval(() => {
            refreshLease(LEASES.machine.path(), key);
            refreshLease(LEASES.emulator.path(), key);
        }, 60000);
        try {
            mirrorE2e(o.from, record.clone);
            if (!exists(path.join(record.clone, E2E, '.env')))
                fs.writeFileSync(path.join(record.clone, E2E, '.env'), '');
            const userData = path.join(dir, `${label}-userdata`);
            if (o.target === 'desktop') patchElectronLauncher(record.clone, userData);
            endLeftGroups(record.clone, log);
            await tenvUp({ profile: profileOf('e2e'), repo: record.clone, log });
            // a test on regtest needs its chain, whose sidecar a restart of Docker leaves stopped
            if (usesRegtest(o.from, o.files)) await tenvRegtest({ profile: profileOf('e2e'), fresh: false, log });
            await takeResources({
                machineKey: key,
                emuKey: key,
                cdpKey: null,
                label: `e2e ${label}`,
                wt: record.clone,
                // free the moment this process is gone, until the runner is started and they are handed to it
                mode: 'process',
                log,
            });
            const env: NodeJS.ProcessEnv = {
                ...nodeEnv(record.clone),
                PLAYWRIGHT_JSON_OUTPUT_NAME: report,
                SUITE_E2E_STEPS_FILE: stepsFile,
                PERF_HEAVY_KEY: key,
                TENV_EMULATOR_KEY: key,
            };
            if (o.target === 'web') {
                const port = await pickWebPort();
                web = await serveWeb(record.clone, port, path.join(dir, `${label}-web.log`));
                keepGroup(record.clone, web);
                env.BASE_URL = `http://localhost:${port}/`;
            }
            const argv = [
                yarnPathOf(record.clone),
                'workspace',
                '@trezor/suite-e2e',
                'playwright',
                'test',
                `--config=./playwright-config/playwright-${o.target}.config.ts`,
                ...o.models.map(m => `--project=${m}`),
                `--repeat-each=${o.repeat}`,
                `--reporter=line,json,${STEPS_REPORTER}`,
                // a file tagged @webOnly or @desktopOnly has no tests on the other target: not a failure
                '--pass-with-no-tests',
                `--output=${path.join(dir, `${label}-artifacts`)}`,
                ...(o.grep ? ['--grep', o.grep] : []),
                ...o.files,
            ];
            log(
                `running ${o.files.join(' ')} on ${o.target} ${o.models.join(',')} × ${o.repeat} against ${record.name}`,
            );
            // a group of its own, so a kill of this process stops yarn, the runner and its workers with it
            tests = spawn(node, argv, {
                cwd: record.clone,
                env,
                detached: true,
                stdio: ['ignore', fs.openSync(path.join(dir, `${label}.log`), 'w'), 'inherit'],
            });
            keepGroup(record.clone, tests);
            // the runner drives the emulator, even after this process is killed: they are held while it runs, and
            // free once it is gone instead of after the stale timeout
            if (tests.pid)
                for (const lease of [LEASES.machine, LEASES.emulator]) rebindLease(lease.path(), key, tests.pid);
            const exitCode = await waitExit(tests);
            tests = null;
            const parsed = exists(report)
                ? summarizeReport(JSON.parse(fs.readFileSync(report, 'utf8')), readFailedSteps(stepsFile))
                : { tests: [], setupError: `no report: see ${path.join(dir, `${label}.log`)}` };
            const summary: RunSummary = {
                label,
                side: o.side,
                sha,
                target: o.target,
                models: o.models,
                repeat: o.repeat,
                files: o.files,
                at: new Date().toISOString(),
                exitCode,
                ...parsed,
            };
            fs.writeFileSync(summaryFile(o.work, label), `${JSON.stringify(summary, null, 2)}\n`);

            return summary;
        } finally {
            clearInterval(refresh);
            cleanUp();
            offSignals();
        }
    });
};

// ------------------------------------------------------------------ the gate
/** Lint with the type-aware rule set and the e2e type-check, in the clone with the author's suite/e2e mirrored in. */
export const staticChecks = async (o: {
    work: string;
    side: string;
    /** a target the side is built for: only the clone is needed */
    target: Target;
    from: string;
    files: string[];
    log?: Log;
}): Promise<{ lint: number; typecheck: number }> => {
    const log = o.log ?? say;
    const { record } = await sideRecord(o.work, o.side, o.target);
    const dir = resultsDir(o.work);
    fs.mkdirSync(dir, { recursive: true });

    return withLock(`clone-${record.name}`, { kind: 'e2e', label: 'e2e static checks' }, {}, async () => {
        try {
            endLeftGroups(record.clone, log);
            mirrorE2e(o.from, record.clone);
            const env = nodeEnv(record.clone);
            const sh = async (name: string, argv: string[], extra: NodeJS.ProcessEnv = {}): Promise<number> => {
                const logFile = path.join(dir, `${name}.log`);
                const code = await waitExit(
                    spawn(clonesNode(record.clone), argv, {
                        cwd: record.clone,
                        env: { ...env, ...extra },
                        stdio: ['ignore', fs.openSync(logFile, 'w'), fs.openSync(logFile, 'a')],
                    }),
                );
                log(`${name}: ${code === 0 ? 'ok' : `failed (exit ${code}), see ${logFile}`}`);

                return code;
            };
            const lint = await sh(
                'lint',
                [
                    path.join(record.clone, 'packages', 'eslint', 'bin', 'eslint.mjs'),
                    ...o.files.map(f => path.join(E2E, f)),
                ],
                { ESLINT_RULE_SET: 'all' },
            );
            // what `yarn build:essential` makes and the e2e type-check reads: a clone built for desktop has it all,
            // one built for web only lacks the transport bridge's library
            if (!exists(path.join(record.clone, 'packages', 'transport-bridge', 'dist')))
                await withLock('machine', { kind: 'e2e', label: 'transport-bridge build:lib' }, {}, () =>
                    sh('transport-bridge-build', [
                        yarnPathOf(record.clone),
                        'workspace',
                        '@trezor/transport-bridge',
                        'build:lib',
                    ]),
                );
            const typecheck = await sh('type-check', [
                yarnPathOf(record.clone),
                'workspace',
                '@trezor/suite-e2e',
                'type-check',
            ]);

            return { lint, typecheck };
        } finally {
            restoreE2e(record.clone);
        }
    });
};

// ------------------------------------------------------------------ CLI
/** The checkout the command runs in: a worktree's own files, not its main checkout's. */
export const checkoutHere = (): string => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (r.status !== 0) throw new PrepError('not in a trezor-suite checkout: pass --from <checkout>', 2);

    return r.stdout.trim();
};
const USAGE = `usage: suite-e2e <command> (see the header of shared/e2e-run.ts)
  run  --work W --side <side|rev> --target web|desktop [--model T3W1,T3T1] [--repeat N] [--grep RE] [--from DIR] [--label NAME] -- <files>
  gate --work W --side <side|rev> [--from DIR] [--repeat N] [--model T3W1,T3T1] [--target web,desktop] -- <files>
  show --work W [--label NAME]`;

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                side: { type: 'string' },
                target: { type: 'string' },
                model: { type: 'string' },
                repeat: { type: 'string' },
                grep: { type: 'string' },
                from: { type: 'string' },
                label: { type: 'string' },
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
        const repeat = Number(o.repeat ?? 1);
        if (!Number.isInteger(repeat) || repeat < 1 || repeat > 50) throw new PrepError('--repeat is 1 to 50', 2);
        const models = (o.model ?? 'T3W1').split(',').filter(Boolean);
        const from = o.from ? path.resolve(o.from) : checkoutHere();
        switch (cmd ?? '') {
            case 'run': {
                if (!o.side || !files.length) break;
                const targets = parseTargets(o.target);
                const [target] = targets;
                if (!target || targets.length !== 1) throw new PrepError('--target is web or desktop', 2);
                const s = await run({
                    work,
                    side: o.side,
                    target,
                    models,
                    repeat,
                    ...(o.grep !== undefined ? { grep: o.grep } : {}),
                    from,
                    files,
                    ...(o.label !== undefined ? { label: o.label } : {}),
                });
                say(summaryText(s));

                return s.exitCode === 0 ? 0 : 1;
            }
            case 'gate': {
                if (!o.side || !files.length) break;
                const targets = parseTargets(o.target ?? 'web,desktop');
                const [firstTarget] = targets;
                if (!firstTarget) throw new PrepError('--target is web or desktop', 2);
                const checks = await staticChecks({ work, side: o.side, target: firstTarget, from, files });
                let failed = checks.lint !== 0 || checks.typecheck !== 0;
                let ran = 0;
                for (const target of targets) {
                    const s = await run({
                        work,
                        side: o.side,
                        target,
                        models,
                        repeat,
                        from,
                        files,
                        label: `gate-${target}`,
                    });
                    say(
                        s.tests.length
                            ? summaryText(s)
                            : `${target}: no tests for this target (@webOnly or @desktopOnly)`,
                    );
                    ran += s.tests.reduce((n, t) => n + t.runs, 0);
                    failed ||= s.exitCode !== 0 || !!s.setupError || s.tests.some(t => t.failed > 0);
                }
                if (!ran) {
                    say('no test ran on any target: check the files and their model tags');
                    failed = true;
                }
                say(
                    failed
                        ? 'GATE FAILED'
                        : `GATE PASSED: lint, type-check, ${models.join('+')} × ${repeat} on every target`,
                );

                return failed ? 1 : 0;
            }
            case 'show': {
                const all = readSummaries(work).filter(s => !o.label || s.label === o.label);
                say(all.length ? all.map(summaryText).join('\n\n') : 'no runs yet');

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
