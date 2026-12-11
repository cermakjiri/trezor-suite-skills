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

import { type BuildRecord, type Target, find, parseTargets, repoOf, resolveRev } from './builds.ts';
import { LEASES, refreshLease, withLock } from './lock.ts';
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
import { profileOf, up as tenvUp } from './tenv.ts';
import { PrepError, appPackage, nvmrcNode, yarnPathOf } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
const E2E = path.join('suite', 'e2e');
export const MODELS = ['T3W1', 'T3T1', 'T3B1', 'T2T1', 'T1B1'] as const;

// ------------------------------------------------------------------ the report
export interface TestResult {
    file: string;
    title: string;
    project: string;
    runs: number;
    passed: number;
    failed: number;
    skipped: number;
    /** the first error's first line and the step it failed in, per failed run (no values beyond what the error says) */
    errors: { message: string; step: string | null }[];
}
export interface RunSummary {
    label: string;
    side: string;
    sha: string;
    target: Target;
    models: string[];
    repeat: number;
    files: string[];
    at: string;
    exitCode: number;
    tests: TestResult[];
    /** a run that failed before any test (a compile error, a missing project) */
    setupError?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
// ANSI colours Playwright puts in error messages
const ESC = String.fromCharCode(27);
const plain = (s: string): string => s.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

/** The deepest failed step of a result: where the test stopped. */
const failedStep = (steps: unknown[]): string | null => {
    for (const s of steps) {
        if (!isObj(s) || !isObj(s.error)) continue;

        return failedStep(arr(s.steps)) ?? (str(s.title) || null);
    }

    return null;
};

/** Playwright's JSON report as one line per test and project, its repeats folded together. */
export const summarizeReport = (report: unknown): { tests: TestResult[]; setupError?: string } => {
    const tests = new Map<string, TestResult>();
    const walk = (suite: unknown, file: string): void => {
        if (!isObj(suite)) return;
        const f = str(suite.file) || file;
        for (const spec of arr(suite.specs)) {
            if (!isObj(spec)) continue;
            for (const t of arr(spec.tests)) {
                if (!isObj(t)) continue;
                const project = str(t.projectName);
                const key = `${f}\u0000${str(spec.title)}\u0000${project}`;
                const r = tests.get(key) ?? {
                    file: f,
                    title: str(spec.title),
                    project,
                    runs: 0,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                    errors: [],
                };
                for (const res of arr(t.results)) {
                    if (!isObj(res)) continue;
                    r.runs += 1;
                    const status = str(res.status);
                    if (status === 'passed') r.passed += 1;
                    else if (status === 'skipped') r.skipped += 1;
                    else {
                        r.failed += 1;
                        const err = arr(res.errors).find(isObj) ?? (isObj(res.error) ? res.error : null);
                        const message =
                            plain(str(err?.message))
                                .split('\n')
                                .find(l => l.trim()) ?? status;
                        r.errors.push({ message: message.trim().slice(0, 300), step: failedStep(arr(res.steps)) });
                    }
                }
                tests.set(key, r);
            }
        }
        for (const child of arr(suite.suites)) walk(child, f);
    };
    const root = isObj(report) ? report : {};
    for (const s of arr(root.suites)) walk(s, '');
    const setupErrors = arr(root.errors)
        .filter(isObj)
        .map(e => plain(str(e.message)).split('\n')[0] ?? '')
        .filter(Boolean);

    return { tests: [...tests.values()], ...(setupErrors.length ? { setupError: setupErrors.join(' | ') } : {}) };
};

const resultsDir = (work: string): string => path.join(work, 'e2e');
const summaryFile = (work: string, label: string): string => path.join(resultsDir(work), `${label}.json`);
export const readSummaries = (work: string): RunSummary[] => {
    const dir = resultsDir(work);
    if (!exists(dir)) return [];

    return fs
        .readdirSync(dir)
        .filter(f => f.endsWith('.json') && !f.endsWith('.report.json'))
        .flatMap(f => {
            try {
                const v: unknown = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

                return isObj(v) && Array.isArray(v.tests) && typeof v.label === 'string'
                    ? [v as unknown as RunSummary]
                    : [];
            } catch {
                return [];
            }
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

const nodeEnv = (clone: string): NodeJS.ProcessEnv => {
    const node = nvmrcNode(clone, { sameMajor: true });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${path.dirname(node.bin)}:${process.env.PATH ?? ''}` };
    // a CI value switches the e2e config to retries and the GitHub reporter
    delete env.CI;
    delete env.GITHUB_ACTIONS;

    return env;
};

const serveWeb = async (clone: string, port: number, logFile: string): Promise<ChildProcess> => {
    const app = appPackage(clone, 'web-app').dir;
    const child = spawnDetached(
        process.execPath,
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
    for (let i = 0; i < 120; i++) {
        try {
            if ((await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(2000) })).ok) return child;
        } catch {
            // not up yet
        }
        if (child.exitCode !== null) break;
        await sleep(500);
    }
    throw new PrepError(`the web build did not come up on :${port}, see ${logFile}`, 1);
};
const stopGroup = (child: ChildProcess | null): void => {
    if (!child?.pid) return;
    try {
        process.kill(-child.pid, 'SIGTERM');
    } catch {
        // gone
    }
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

    return { sha: s.sha, record };
};

/** One Playwright run in the side's clone; resolves with its summary (also written to WORK/e2e/<label>.json). */
export const run = async (o: RunOptions): Promise<RunSummary> => {
    const log = o.log ?? say;
    for (const m of o.models)
        if (!(MODELS as readonly string[]).includes(m)) throw new PrepError(`unknown model ${m}`, 2);
    for (const f of o.files)
        if (path.isAbsolute(f) || f.includes('..') || !exists(path.join(o.from, E2E, f)))
            throw new PrepError(`${f}: not a file under ${o.from}/${E2E}`, 2);
    const { sha, record } = await sideRecord(o.work, o.side, o.target);
    const label = o.label ?? `${o.side}-${o.target}-${o.models.join('+')}`;
    if (!/^[\w.+-]+$/.test(label)) throw new PrepError(`--label is letters, digits and . _ + -, not ${label}`, 2);
    const dir = resultsDir(o.work);
    fs.mkdirSync(dir, { recursive: true });
    const report = path.join(dir, `${label}.report.json`);
    fs.rmSync(report, { force: true });
    const key = `suite-e2e:${o.work}`;
    let web: ChildProcess | null = null;
    let held = false;
    const offSignals = onSignals(() => {
        stopGroup(web);
        restoreE2e(record.clone);
        if (held) releaseResources(key, key);
    });
    // the clone's lock for the whole run: no build of it changes the app, no other run mirrors its tests in
    return withLock(`clone-${record.name}`, { kind: 'e2e', label: `e2e ${label}` }, {}, async () => {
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
            await tenvUp({ profile: profileOf('e2e'), repo: record.clone, log });
            await takeResources({
                machineKey: key,
                emuKey: key,
                cdpKey: null,
                label: `e2e ${label}`,
                wt: record.clone,
                log,
            });
            held = true;
            const env: NodeJS.ProcessEnv = {
                ...nodeEnv(record.clone),
                PLAYWRIGHT_JSON_OUTPUT_NAME: report,
                PERF_HEAVY_KEY: key,
                TENV_EMULATOR_KEY: key,
            };
            if (o.target === 'web') {
                const port = await pickWebPort();
                web = await serveWeb(record.clone, port, path.join(dir, `${label}-web.log`));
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
                '--reporter=line,json',
                `--output=${path.join(dir, `${label}-artifacts`)}`,
                ...(o.grep ? ['--grep', o.grep] : []),
                ...o.files,
            ];
            log(
                `running ${o.files.join(' ')} on ${o.target} ${o.models.join(',')} × ${o.repeat} against ${record.name}`,
            );
            const child = spawn(process.execPath, argv, {
                cwd: record.clone,
                env,
                stdio: ['ignore', fs.openSync(path.join(dir, `${label}.log`), 'w'), 'inherit'],
            });
            const exitCode = await waitExit(child);
            const parsed = exists(report)
                ? summarizeReport(JSON.parse(fs.readFileSync(report, 'utf8')))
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
            stopGroup(web);
            restoreE2e(record.clone);
            if (held) releaseResources(key, key);
            offSignals();
        }
    });
};

// ------------------------------------------------------------------ the gate
/** Lint with the type-aware rule set and the e2e type-check, in the clone with the author's suite/e2e mirrored in. */
export const staticChecks = async (o: {
    work: string;
    side: string;
    from: string;
    files: string[];
    log?: Log;
}): Promise<{ lint: number; typecheck: number }> => {
    const log = o.log ?? say;
    const { record } = await sideRecord(o.work, o.side, 'web');
    const dir = resultsDir(o.work);
    fs.mkdirSync(dir, { recursive: true });

    return withLock(`clone-${record.name}`, { kind: 'e2e', label: 'e2e static checks' }, {}, async () => {
        try {
            mirrorE2e(o.from, record.clone);
            const env = nodeEnv(record.clone);
            const sh = async (name: string, argv: string[], extra: NodeJS.ProcessEnv = {}): Promise<number> => {
                const logFile = path.join(dir, `${name}.log`);
                const code = await waitExit(
                    spawn(process.execPath, argv, {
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
        console.error(`${(e as Error).message}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    const [cmd, ...files] = positionals;
    try {
        const work = checkWork(o.work);
        const repeat = Number(o.repeat ?? 1);
        if (!Number.isInteger(repeat) || repeat < 1 || repeat > 50) throw new PrepError('--repeat is 1 to 50', 2);
        const models = (o.model ?? 'T3W1').split(',').filter(Boolean);
        const from = o.from ? path.resolve(o.from) : repoOf(undefined);
        switch (cmd) {
            case 'run': {
                if (!o.side || !files.length) break;
                const targets = parseTargets(o.target);
                if (targets.length !== 1) throw new PrepError('--target is web or desktop', 2);
                const s = await run({
                    work,
                    side: o.side,
                    target: targets[0] as Target,
                    models,
                    repeat,
                    grep: o.grep,
                    from,
                    files,
                    label: o.label,
                });
                say(summaryText(s));

                return s.exitCode === 0 ? 0 : 1;
            }
            case 'gate': {
                if (!o.side || !files.length) break;
                const checks = await staticChecks({ work, side: o.side, from, files });
                let failed = checks.lint !== 0 || checks.typecheck !== 0;
                for (const target of parseTargets(o.target ?? 'web,desktop')) {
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
                    say(summaryText(s));
                    failed ||= s.exitCode !== 0 || !!s.setupError || s.tests.some(t => t.failed > 0);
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
