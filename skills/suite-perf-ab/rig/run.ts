/**
 * One page session of one side — the unit of a perf A/B. Iterations inside a session are
 * correlated (same-build sessions differ up to 2x at 4x), so plan.ts runs several sessions per
 * side in ABBA order and aggregate.ts compares session medians.
 *
 *   node run.ts --run=<name|dir> --side=A --out=<file.json>
 *        [--k=8] [--rates=1,4] [--warmup=2] [--cfg.<key>=<value> ...] [--alt-inject=10]
 *        [--target=web|desktop] [--profile-at=<iter>] [--idle-ms=10000] [--headed]
 *        [--phase-timeout-ms=600000] [--allow-coverage] [--progress=<file>|false] [--repo=<checkout>]
 *        [--role=timing|control|trial|counts] [--pcore=auto|off] [--pcore-free=2] [--pcore-max-wait-s=900]
 *        [--max-ecore-ms=15] [--max-ecore-pct=2] [--pcore-retries=5]
 *
 * Performance cores (rig/pcore.ts; macOS arm64, on by default for timing, control and trial
 * passes): every measured iteration first waits for free performance cores and a ready check (a
 * short spin of the renderer main thread on a performance core at full clock). If other programs'
 * load (contention) or a demotion of that thread then pushes its work onto efficiency cores, the
 * iteration is discarded at once, the app brought back to the scenario's start (page.js reset(),
 * else after() and the route; checked) and the iteration retried with fresh data (the next it.n).
 * The session fails after --pcore-retries retries of one iteration, or past SPARES (8, RUN.spares
 * in the page) discards in all. Efficiency-core time with performance cores free at normal priority
 * is macOS's own placement: kept, and recorded per iteration (rec.pcore.eSharePct).
 *
 * Per rate: throttle, calibration loop, an idle window (background CPU per second, for
 * idle-correcting long windows), then k iterations of warm-up spin -> before -> measured phases ->
 * after. CDP Performance.getMetrics (thread ticks) is read at every phase boundary, so each phase
 * gets main-thread task/script/layout/style time next to the in-page probe stats.
 *
 * Progress: a JSON snapshot (--progress, default <out dir>/progress/<session>.json) of the stage
 * (queued, emulator, launch, seed, checks, calibrate, idle, warm-up, pcore-wait, ready, measure,
 * profile, done | failed | interrupted), rate, iteration, phase and the wall time of every finished
 * iteration; the same timing lands in the record as meta.timing for later estimates. The running
 * iteration's start and its wait for performance cores (iterStartedAt, iterGateMs) let plan.ts stop a
 * pass whose first iteration runs far beyond its size pilot.
 *
 * Phase timeout: a measured phase that runs past --phase-timeout-ms (600 s), or gives up on that
 * budget itself (a phase result { timedOut: '<what>' }; the page reads it as H.RUN.phaseTimeoutMs),
 * ends the session with exit 3 and record.failure = { kind: 'phase-timeout', phase, ms }: the same
 * configuration would time out again, so plan.ts does not retry it. Other failures exit 1.
 *
 * --alt-inject (the paired control): the measured iterations inject in ABBA order (0 I I 0 0 I I 0 …),
 * so a cost that climbs inside the session falls on both halves alike; k = warm-up + a multiple of 4
 * keeps the blocks whole. The power source is recorded at the start and the end (meta.power,
 * meta.powerEnd: AC, battery, Low Power Mode).
 *
 * Parallel runs (shared/lock.ts): a session first takes the machine slot — one page session or build
 * step per machine, whichever run it belongs to (stage `queued` while another holds it; --slot=off
 * skips it) — and, with device=emulator, the emulator before that. It registers as a user of the
 * clone it serves, so no other run can --rebuild it underneath.
 *
 * Which build ran, without a marker: every bundle inlines its commit (COMMITHASH and the release
 * string). The env check scans the loaded modules for this side's commit (build.ts's buildSha / sha)
 * and every other side's: another side's commit, or a release string naming another commit, fails
 * the session; neither found yet (the module not loaded) leaves it to the build's offline fingerprint
 * (env.build.verified = 'offline'). A deployed preview (side.url) records the commit it served,
 * which aggregate.ts uses to refuse pooling sessions from two deployments. run.json `markers` are
 * optional extra proof that a given piece of code is in the bundle.
 *
 * Run with the Bash sandbox off (Chromium/Electron cannot start inside it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { errorMessage } from '../../../shared/errors.ts';
import {
    LEASES,
    type WaitInfo,
    acquire,
    cloneOf,
    holderText,
    refreshLease,
    slotOff,
    useClone,
} from '../../../shared/lock.ts';
import { tryReadJsonFile } from '../../../shared/parse.ts';
import { releaseResources, takeResources } from '../../../shared/suite-env.ts';
import { launch } from './launch.ts';
import {
    PROFILES,
    RIG,
    SESSION_FILE,
    SPARES,
    bridgePortMismatch,
    dur,
    importScenario,
    isPlainRecord,
    loadRun,
    loadavg,
    log,
    numArg,
    numbers,
    parseArgs,
    passArgv,
    powerKey,
    powerState,
    recordArg,
    repoRoot,
    resolveScenarioFile,
    roleResolver,
    sideOf,
    sleep,
    strArg,
    writeJson,
    writeJsonSafe,
} from './lib.ts';
import { type GateResult, Pcore, type PcoreBreach, type PcoreMeasure } from './pcore.ts';
import {
    BuildProfileNameSchema,
    CdpPerfMetricsSchema,
    CdpProfilerStopSchema,
    DiscoverySummarySchema,
    type PageFunction,
    type PcoreDiscardEntry,
    type PhaseDef,
    type PhaseResultRaw,
    PhaseResultRawSchema,
    PlanFileSchema,
    type ProgressDiscardEntry,
    ResetResultSchema,
    type Role,
    RoleSchema,
    type RunSide,
    type ScenarioIterInfo,
    type ScenarioNodeSetupCtx,
    type ScenarioRouteObj,
    SessionEnvSchema,
    SessionIdleRawSchema,
    type SessionIterRecord,
    type SessionProgress,
    type SessionRecord,
    type SessionTiming,
    SyntheticBridgeSeenSchema,
} from './schemas.ts';

const USAGE =
    'usage: node run.ts --run=<name|dir> --side=A --out=<file.json> [--k=8] [--rates=1,4] [--warmup=2] [--cfg.<key>=<value>] [--alt-inject=10] [--target=web|desktop] [--profile-at=<iter>] [--idle-ms=10000] [--headed] [--phase-timeout-ms=600000] [--allow-coverage] [--progress=<file>|false] [--repo=<checkout>] [--role=timing|control|trial|counts]';

const T0 = Date.now();
const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const run = loadRun(strArg(args['run']));
const side = sideOf(run, strArg(args['side']));
const outArg = strArg(args['out']);
if (!outArg) throw new Error('--out=<file.json> is required');
const outFile = path.resolve(outArg);
const repo = repoRoot(strArg(args['repo']) ?? run.repo);
const scenarioFile = resolveScenarioFile(run.dir, run.scenario);
const scenario = await importScenario(scenarioFile);
const target = strArg(args['target']) ?? run.target ?? 'web';
const device = run.device || 'synthetic';
if (target === 'desktop' && bridgePortMismatch(run, [side.key]).length)
    throw new Error(
        `side ${side.key} was built with the bridge on ${side.bridgePort || 21328}, run.json bridgePort says ${run.bridgePort || '21328 (none)'}: node build.ts --run=${run.id || path.basename(run.dir)} --targets=desktop`,
    );
const network = run.network || (device === 'synthetic' ? 'none' : 'live');
const cfg: Record<string, unknown> = { ...scenario.cfg, ...run.cfg, ...recordArg(args['cfg']) };
const K = numArg(args['k']) ?? scenario.k ?? 8;
const RATES = numbers(args['rates'] ?? scenario.rates ?? '1,4');
const WARMUP = numArg(args['warmup']) ?? scenario.warmup ?? 2;
const ALT_INJECT = numArg(args['altInject']) ?? 0;
const PROFILE_AT = args['profileAt'] === undefined ? -1 : (numArg(args['profileAt']) ?? -1);
const IDLE_MS = numArg(args['idleMs']) ?? scenario.idleMs ?? 10000;
const PHASE_TIMEOUT = numArg(args['phaseTimeoutMs']) ?? 600000;
const phases: PhaseDef[] = (scenario.phases ?? []).map(p => (typeof p === 'string' ? { name: p } : p));
if (!phases.length) throw new Error(`${scenarioFile}: scenario.phases is empty`);
const RUN_ID = run.id || path.basename(run.dir);
const markerNeedles = Object.keys(side.markers ?? {});
// the automatic proof: the commit this side's bundle carries (build.ts), and every other side's
const commitOf = (s: RunSide | null | undefined): string | null => (s ? s.buildSha || s.sha || null : null);
const OWN = commitOf(side);
const FOREIGN = [
    ...new Set(
        Object.entries(run.sides)
            .filter(([k]) => k !== side.key)
            .map(([, s]) => commitOf(s))
            .filter((c): c is string => Boolean(c && c !== OWN)),
    ),
];
const needles = [...new Set([...markerNeedles, ...(OWN ? [OWN] : []), ...FOREIGN])];
const short = (s: string | null | undefined): string => (s ? s.slice(0, 10) : '–');
// the pass's role (plan.ts passes it; by hand it is read from the run's plan.json and the out file name)
const ROLE: Role = (() => {
    const parsedRole = RoleSchema.safeParse(strArg(args['role']));
    if (parsedRole.success) return parsedRole.data;
    const passes = tryReadJsonFile(PlanFileSchema, path.join(run.dir, 'plan.json'))?.passes ?? [];
    const m = SESSION_FILE.exec(path.basename(outFile));

    return roleResolver(passes)(m?.[1] ?? path.basename(outFile, '.json'), { cfg, altInject: ALT_INJECT });
})();
// performance-core gate and watchdog (rig/pcore.ts). The E limit is on efficiency-core time while
// busy; quiet runs showed 0-0.8 ms at 4x and up to 12 ms (2 %) at 1x, a real migration 169 ms
const PCORE = {
    mode: args['pcore'] === false || strArg(args['pcore']) === 'off' ? 'off' : 'auto',
    need: numArg(args['pcoreFree']) ?? 2,
    maxWaitMs: (numArg(args['pcoreMaxWaitS']) ?? 900) * 1000,
    maxEcoreMs: numArg(args['maxEcoreMs']) ?? 15,
    maxEcorePct: numArg(args['maxEcorePct']) ?? 2,
    retries: numArg(args['pcoreRetries']) ?? 5,
};
// a retried iteration takes fresh data (the next it.n): scenarios seed RUN.iterations + RUN.spares + 1
// targets, SPARES (lib.ts) whatever the flags, so the seeded wallet never depends on them; it is
// also the session's discard budget (--pcore-retries caps one iteration)

// ------------------------------------------------------------------ progress
// Written at once on every stage change and iteration boundary, anything else at most once a
// second, and at least every 30 s as a keepalive (a stale snapshot means a frozen session).
const SESSION = path.basename(outFile, '.json');
const progressArg = args['progress'];
const progressFile =
    progressArg === false
        ? null
        : path.resolve(
              typeof progressArg === 'string'
                  ? progressArg
                  : path.join(path.dirname(outFile), 'progress', `${SESSION}.json`),
          );
const iterMsMap: Record<string, number[]> = {};
const P: SessionProgress & {
    startedAt: string;
    stage: string;
    unitsDone: number;
    iterMs: Record<string, number[]>;
    discards: number;
    discardLog: ProgressDiscardEntry[];
    gateWaitMs: number;
} = {
    session: SESSION,
    side: side.key,
    pid: process.pid,
    startedAt: new Date(T0).toISOString(),
    updatedAt: null,
    stage: 'start',
    stageAt: new Date(T0).toISOString(),
    rate: null,
    rates: RATES,
    rateIndex: null,
    iteration: null,
    k: K,
    warmup: WARMUP,
    phase: null,
    unitsDone: 0,
    unitsTotal: K * RATES.length,
    iterMs: iterMsMap,
    discards: 0,
    discardLog: [],
    gateWaitMs: 0,
};
let lastWrite = 0;
let trailing: NodeJS.Timeout | null = null;
const writeProgress = (): void => {
    if (trailing) {
        clearTimeout(trailing);
        trailing = null;
    }
    if (!progressFile) return;
    lastWrite = Date.now();
    P.updatedAt = new Date(lastWrite).toISOString();
    // never fails the session: the record is what counts
    writeJsonSafe(progressFile, P);
};
const progress = (patch: Partial<SessionProgress>, now = false): void => {
    // once interrupted, the snapshot keeps saying so while the session winds down
    if (P.stage === 'interrupted') return;
    if (patch.stage !== undefined && patch.stage !== P.stage) {
        now = true;
        P.stageAt = new Date().toISOString();
    }
    Object.assign(P, patch);
    if (!progressFile) return;
    const wait = 1000 - (Date.now() - lastWrite);
    if (now || wait <= 0) writeProgress();
    else trailing ??= setTimeout(writeProgress, wait).unref();
};
if (progressFile) {
    setInterval(() => {
        if (Date.now() - lastWrite >= 25000) writeProgress();
    }, 5000).unref();
}
for (const [sig, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
] as const) {
    process.once(sig, () => {
        progress({ stage: 'interrupted', error: sig }, true);
        // Playwright's own handler closes the browser and exits; before the launch nothing else listens
        if (!process.listenerCount(sig)) process.exit(code);
    });
}
// meta.timing: what plan.ts and later estimates learn from (overhead = everything but iterations and
// the wait for the machine slot, which depends on other runs)
let QUEUE_MS = 0;
const timing = (): SessionTiming => {
    const durationMs = Date.now() - T0;
    const iterTotal = Object.values(P.iterMs)
        .flat()
        .reduce((s, x) => s + x, 0);

    return {
        startedAt: P.startedAt,
        durationMs,
        queueMs: QUEUE_MS,
        overheadMs: durationMs - QUEUE_MS - iterTotal,
        iterMs: P.iterMs,
    };
};
// a lock wait as the progress snapshot's `queued` stage
const queued =
    (lock: string, what?: string): ((w: WaitInfo) => void) =>
    w =>
        progress({
            stage: 'queued',
            queue: {
                lock,
                ...(what !== undefined ? { what } : {}),
                holder: holderText(w.holder),
                ahead: w.ahead,
                since: new Date(Date.now() - w.waitedMs).toISOString(),
            },
        });

const pageFile = path.resolve(path.dirname(scenarioFile), scenario.page || 'page.js');
const initScript = [
    'window.Playwright = true;',
    `window.__CFG = ${JSON.stringify(cfg)};`,
    `window.__RUN = ${JSON.stringify({ k: K, rates: RATES, iterations: K * RATES.length, spares: SPARES, side: side.key, target, device, phaseTimeoutMs: PHASE_TIMEOUT })};`,
    fs.readFileSync(path.join(RIG, 'page', 'core.js'), 'utf8'),
    fs.readFileSync(pageFile, 'utf8'),
].join('\n');

const textOf = (v: unknown): string =>
    typeof v === 'string'
        ? v
        : typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : v === null || v === undefined
            ? ''
            : JSON.stringify(v);

const sideLog = (...a: unknown[]): void => log(side.key, ...a);
/**
 * A measured phase that ran past --phase-timeout-ms, or gave up on that budget itself (a phase result
 * `{ timedOut: '<what>' }`). The session stops and exits PHASE_TIMEOUT_EXIT; plan.ts does not run it
 * again with the same configuration (it would time out again) and marks its pass failed with the reason.
 */
class PhaseTimeout extends Error {
    readonly phase: string;
    readonly ms: number;
    readonly detail: string | null;
    constructor(phase: string, ms: number, detail?: string | null) {
        super(`phase ${phase} timed out after ${ms} ms${detail ? ` (${detail})` : ''} — ${phase} > ${dur(ms)}`);
        this.phase = phase;
        this.ms = ms;
        this.detail = detail || null;
    }
}
const PHASE_TIMEOUT_EXIT = 3;
const withTimeout = <T>(p: Promise<T>, ms: number, phase: string): Promise<T> => {
    let t: NodeJS.Timeout | undefined;

    return Promise.race([
        p,
        new Promise<never>((_, rej) => {
            t = setTimeout(() => rej(new PhaseTimeout(phase, ms)), ms);
        }),
    ]).finally(() => clearTimeout(t));
};
// --alt-inject: ABBA inside the session over the measured iterations (0 I I 0 0 I I 0 …), so cost that
// climbs from one iteration to the next falls on both halves alike; the warm-up alternates (0 I)
const injectAt = (i: number): number => {
    if (!ALT_INJECT) return Number(cfg['inject'] || 0);
    if (i < WARMUP) return i % 2 ? ALT_INJECT : 0;

    return [1, 2].includes((i - WARMUP) % 4) ? ALT_INJECT : 0;
};
const PERF = new Set([
    'TaskDuration',
    'ScriptDuration',
    'LayoutDuration',
    'RecalcStyleDuration',
    'LayoutCount',
    'RecalcStyleCount',
    'JSHeapUsedSize',
]);
const diffMetrics = (
    a: Record<string, number>,
    b: Record<string, number>,
): {
    taskMs: number;
    scriptMs: number;
    layoutMs: number;
    styleMs: number;
    otherMs: number;
    layouts: number;
    styleRecalcs: number;
    heapEndMiB: number;
} => {
    const ms = (k: string): number => +(((b[k] ?? 0) - (a[k] ?? 0)) * 1000).toFixed(1);
    const task = ms('TaskDuration');
    const script = ms('ScriptDuration');
    const layout = ms('LayoutDuration');
    const style = ms('RecalcStyleDuration');

    return {
        taskMs: task,
        scriptMs: script,
        layoutMs: layout,
        styleMs: style,
        otherMs: +(task - script - layout - style).toFixed(1),
        layouts: (b['LayoutCount'] ?? 0) - (a['LayoutCount'] ?? 0),
        styleRecalcs: (b['RecalcStyleCount'] ?? 0) - (a['RecalcStyleCount'] ?? 0),
        heapEndMiB: +((b['JSHeapUsedSize'] ?? 0) / 1048576).toFixed(1),
    };
};

// emulator.prepare: false = use whatever is on the bridge (a prepared emulator, a physical device)
const USES_EMULATOR = device === 'emulator' && run.emulator?.prepare !== false;
const slotArg = args['slot'] === false ? 'off' : strArg(args['slot']);

/** The locks a session holds (shared/lock.ts), then the session itself. */
const main = async (): Promise<void> => {
    const held: { release: () => void }[] = [];
    const t0 = Date.now();
    const who = { kind: 'session', run: RUN_ID, label: `${SESSION} (${side.key})`, role: ROLE };
    try {
        // no other run may --rebuild the clone this session serves — from the moment it is queued
        const clone = cloneOf(target === 'desktop' ? side.desktop : side.web);
        held.push({ release: useClone(clone, who) });
        if (!slotOff(slotArg)) {
            // the machine, then the emulator: the order every skill takes them in. It waits for the emulator while
            // holding the machine for 5 min at most, then lets the machine go until the emulator is free (Q1,
            // shared/suite-env.ts takeResources); this process holds them, so they are free the moment it is gone
            const key = `perf-ab:${RUN_ID}:${SESSION}:${process.pid}`;
            const emuKey = USES_EMULATOR ? key : null;
            await takeResources({
                machineKey: key,
                emuKey,
                cdpKey: null,
                label: who.label,
                wt: clone ?? '',
                mode: 'process',
                log: sideLog,
                onWait: (lock, holder) => queued(lock)({ holder, ahead: 1, waitedMs: Date.now() - t0 }),
            });
            // fresh for older lock copies, which judge a lease by its age (as shared/e2e-run.ts does)
            const refresh = setInterval(() => {
                refreshLease(LEASES.machine.path(), key);
                if (emuKey) refreshLease(LEASES.emulator.path(), emuKey);
            }, 60000);
            refresh.unref();
            held.push({
                release: () => {
                    clearInterval(refresh);
                    releaseResources(key, emuKey);
                },
            });
        } else if (USES_EMULATOR) held.push(await acquire('emulator', who, { onWait: queued('emulator') }));
        QUEUE_MS = Date.now() - t0;
        if (QUEUE_MS >= 1000)
            sideLog(`waited ${dur(QUEUE_MS)} for the ${USES_EMULATOR ? 'emulator and the machine' : 'machine'}`);
        progress({ queueMs: QUEUE_MS });
        await session();
    } finally {
        for (const h of held.reverse()) h.release();
    }
};

const session = async (): Promise<void> => {
    const started = new Date().toISOString();
    if (USES_EMULATOR) {
        progress({ stage: 'emulator' });
        const tenv = await import('./tenv.ts');
        sideLog('emulator', JSON.stringify(await tenv.prepare(run.emulator ?? {})));
    }
    progress({ stage: 'launch' });
    const L = await launch(target, {
        repo,
        side,
        initScript,
        headed: Boolean(args['headed']),
        device,
        network,
        tag: `${run.id || path.basename(run.dir)}-${side.key}`,
        webBase: run.webBase ?? null,
    });
    const { page, cdp } = L;
    const diag: string[] = [];
    page.on('console', m => {
        if ((m.type() === 'error' || m.type() === 'warning') && diag.length < 200)
            diag.push(`${m.type()}: ${m.text().slice(0, 240)}`);
    });
    page.on('pageerror', e => {
        if (diag.length < 200) diag.push(`pageerror: ${String(e).slice(0, 300)}`);
    });
    const ev = (fn: PageFunction, arg?: unknown): Promise<unknown> => page.evaluate(fn, arg);
    const startPower = powerState();
    const calibMap: Record<string, number[]> = {};
    const idleMap: Record<string, { ms: number; taskMs: number; commits?: number; [key: string]: unknown }> = {};
    const runsList: SessionIterRecord[] = [];
    const out: SessionRecord = {
        meta: {
            run: RUN_ID,
            side: side.key,
            label: side.label ?? null,
            rev: side.rev ?? null,
            sha: side.sha ?? null,
            buildSha: OWN,
            variant: side.variant || null,
            profile: side.profile || null,
            build: target === 'desktop' ? (side.desktop ?? null) : (side.web ?? side.url ?? null),
            target,
            device,
            network,
            slot: slotOff(slotArg) ? 'off' : 'machine',
            scenario: scenario.name ?? null,
            cfg,
            k: K,
            rates: RATES,
            warmup: WARMUP,
            idleMs: IDLE_MS,
            altInject: ALT_INJECT,
            started,
            // the pass arguments, so plan.ts can tell a finished session of another configuration from this one
            argv: passArgv(process.argv.slice(2)),
            // the spare targets the scenario seeded: plan.ts never pools sessions seeded differently
            spares: SPARES,
            // the power source at the start (and powerEnd at the end): aggregate never pools AC and battery sessions
            power: startPower,
            host: {
                cpu: os.cpus()[0]?.model ?? null,
                ncpu: os.cpus().length,
                memGiB: Math.round(os.totalmem() / 1073741824),
                os: `${os.platform()} ${os.release()}`,
                node: process.version,
                load: loadavg(),
            },
            browser: L.version,
        },
        complete: false,
        env: null,
        seed: null,
        post: null,
        calib: calibMap,
        idle: idleMap,
        runs: runsList,
        end: null,
        hits: L.hits,
        diag,
    };
    const save = (): void => {
        out.meta.timing = timing();
        writeJson(outFile, out);
    };
    const fail = (msg: string): never => {
        out.error = msg;
        save();
        throw new Error(msg);
    };
    let pc: Pcore | null = null;

    try {
        sideLog('open', L.base, out.meta.build, JSON.stringify(cfg));
        sideLog(
            `power: ${startPower.text}${startPower.ok ? '' : ' — not what users time on: plan.ts waits for AC power before timing and control sessions'}`,
        );
        if (ALT_INJECT && (K - WARMUP) % 4)
            sideLog(
                `alt-inject: ${K - WARMUP} measured iterations are not whole ABBA blocks (0 I I 0) — the naive landing keeps part of any in-session climb; the landing paired with neighbours, which the verdict reads, does not depend on it (k = warm-up + a multiple of 4 balances both)`,
            );
        await L.open();
        await page.waitForFunction(
            'Boolean(window.__A && window.__H && (window.__A.ready ? window.__A.ready() : window.__H.store()))',
            null,
            { timeout: 90000 },
        );
        progress({ stage: 'seed' });
        out.seed = await ev('window.__A.seed ? window.__A.seed() : null');
        sideLog('seed', JSON.stringify(out.seed));
        const t0 = Date.now();
        try {
            await page.waitForFunction(
                'Boolean(window.__A.isReady ? window.__A.isReady() : window.__H.suiteReady())',
                null,
                { timeout: 180000, polling: 250 },
            );
        } catch {
            const s = await ev(
                '(() => ({ lifecycle: window.__H.store() && ((window.__H.state().suiteLifecycle || {}).lifecycle || window.__H.state().suite.lifecycle), text: document.body.innerText.slice(0, 300) }))()',
            ).catch(() => null);
            fail(`app did not get ready: ${JSON.stringify(s)}\n${diag.slice(0, 15).join('\n')}`);
        }
        sideLog(
            `ready ${Date.now() - t0} ms after seeding${L.kind === 'desktop' && L.launches() > 1 ? ` (desktop: ${L.launches()} launches until the probes caught the first load)` : ''}`,
        );
        if (device === 'synthetic') {
            // a synthetic session sees no device: one here came over another bridge (tenv's on :21328), and the numbers
            // include it (preflight.ts; run.json bridgePort builds the sides with their bridge moved)
            const seenRaw = await ev(
                `(() => {
                    const s = window.__H.state();
                    const tr = (s.suite && s.suite.transport && s.suite.transport.transports) || [];
                    return {
                        devices: ((s.device && s.device.devices) || []).filter(d => d.connected).length,
                        transports: tr.map(x => ({
                            type: x.type || x.apiType || '?',
                            initialDeviceCount: x.initialDeviceCount ?? null,
                        })),
                    };
                })()`,
            ).catch(() => null);
            const seenParsed = SyntheticBridgeSeenSchema.safeParse(seenRaw);
            const seen = seenParsed.success ? seenParsed.data : null;
            out.bridge = seen;
            const sawDevice =
                seen !== null && (seen.devices > 0 || seen.transports.some(x => (x.initialDeviceCount ?? 0) > 0));
            if (seen && !sawDevice)
                sideLog(
                    `bridge: ${seen.transports.map(x => `${x.type} ${x.initialDeviceCount ?? '?'}`).join(', ') || 'no transport yet'}, 0 connected devices${run.bridgePort ? ` (sides built with the bridge on :${run.bridgePort})` : ''}`,
                );
            if (seen && sawDevice) {
                out.syntheticSawDevice = seen;
                sideLog(
                    `WARNING: this synthetic session sees ${seen.devices} connected device(s) (transports ${seen.transports.map(x => `${x.type} ${x.initialDeviceCount ?? '?'}`).join(', ')}): another bridge answers on its port (tenv's :21328?), so its numbers include a device — set run.json "bridgePort": 21338 (preflight.ts)`,
                );
            }
        }
        out.post = await ev('window.__A.postInit ? window.__A.postInit() : null');
        sideLog('postInit', JSON.stringify(out.post).slice(0, 400));
        // page-provided tools (devtoolstooldiscovery, references/discovery.md): asked once here, lazily by the helpers that prefer them
        const toolsParsed = DiscoverySummarySchema.safeParse(await ev('window.__H.discover()'));
        out.tools = toolsParsed.success ? toolsParsed.data : null;
        sideLog(
            'tools',
            out.tools?.found
                ? out.tools.groups
                      .map(g => `${g.name}${g.description ? ` (${g.description})` : ''}: ${g.tools.join(', ')}`)
                      .join('; ')
                : 'none (the page answered no devtoolstooldiscovery)',
        );
        // app: the Playwright ElectronApplication on desktop (main-process access: app.evaluate), undefined on web
        const ctxBase: ScenarioNodeSetupCtx = {
            page,
            cdp,
            context: L.context,
            app: L.kind === 'desktop' ? L.app : undefined,
            cfg,
            side,
            target,
            ev,
        };
        if (scenario.nodeSetup) await scenario.nodeSetup(ctxBase);
        const START: ScenarioRouteObj | null = scenario.route
            ? typeof scenario.route === 'string'
                ? { name: scenario.route }
                : scenario.route
            : null;
        if (START)
            sideLog(
                'route',
                await ev(
                    `window.__H.goto(${JSON.stringify(START.name)}, ${JSON.stringify(START.params ?? undefined)})`,
                ),
            );
        await ev('window.__H.settle(1000)');

        progress({ stage: 'checks' });
        const envRaw = await ev(
            `Object.assign(window.__H.env(${JSON.stringify(needles)}), { verify: window.__A.verify ? window.__A.verify() : null })`,
        );
        const env = SessionEnvSchema.parse(envRaw);
        env.desktopLaunches = L.kind === 'desktop' ? L.launches() : null;
        out.env = env;
        sideLog('env', JSON.stringify({ ...env, verify: undefined, support: undefined, build: undefined }));
        if ((env.coverageFiles ?? 0) !== 0 && !args['allowCoverage'])
            fail(
                `build is coverage-instrumented (${env.coverageFiles ?? '?'} files) — not comparable; rebuild without INSTRUMENT_CODE`,
            );
        // React commits: react-dom registered with the init script's hook; else the hook wrapped one that was
        // already there (the page's early hook: every commit passes through from then on); else the page's own
        // count (suite.perf) when Suite ships one
        const pageHook = Boolean(
            env.pageHook?.installed &&
            (env.pageHook.renderers === null || env.pageHook.renderers === undefined || env.pageHook.renderers >= 1),
        );
        const ownHook = Boolean(env.hook && (env.renderers ?? 0) >= 1);
        if (!ownHook && !env.hookWrapped && !pageHook)
            fail('React hook did not install before react-dom (commit counts would read 0)');
        if (!ownHook)
            sideLog(
                `React commits counted ${env.hookWrapped ? "through the page's own early hook, wrapped after a late injection" : "by the page's own early hook (suite.perf)"}: the init script's hook was late`,
            );
        // which build ran: this side's commit in the loaded modules, and no other side's
        const b = env.build ?? {};
        const envMarkers = env.markers ?? {};
        const foreign = FOREIGN.filter(c => (envMarkers[c] ?? 0) > 0 || b.commit === c);
        if (foreign.length)
            fail(
                `side ${side.key}: the running bundle carries the commit of ${foreign.map(c => `side ${Object.keys(run.sides).find(k => commitOf(run.sides[k]) === c) ?? '?'} (${short(c)})`).join(', ')} — wrong build`,
            );
        if (OWN && b.commit && b.commit !== OWN)
            fail(
                `side ${side.key}: the running bundle was built from ${short(b.commit)}, this side is ${short(OWN)} — a stale or wrong build`,
            );
        const verified: boolean | 'offline' | null = !OWN
            ? null
            : (envMarkers[OWN] ?? 0) > 0 || b.commit === OWN
              ? true
              : 'offline';
        env.build = { ...b, expected: OWN, verified };
        const parsedProf = BuildProfileNameSchema.safeParse(side.profile);
        const codesign = parsedProf.success ? PROFILES[parsedProf.data].codesign : null;
        if (codesign !== null && b.release && b.release.codesign !== codesign)
            fail(
                `side ${side.key}: the running bundle is ${b.release.codesign ? '' : 'not '}a codesign build, its ${side.profile ?? ''} profile says otherwise — a stale build`,
            );
        sideLog(
            `build ${b.commit ? short(b.commit) : 'commit not seen'}${b.release ? ` (${b.release.version}.${b.release.suiteType}${b.release.codesign ? '.codesign' : ''})` : ''} · ${verified === true ? "this side's commit ✓" : verified === 'offline' ? 'not in a loaded module yet: the build fingerprint vouches for it' : 'recorded (no expected commit: a deployed preview)'} · compiler output in ${b.sentinelModules ?? '–'} of ${b.modules ?? '–'} loaded modules`,
        );
        for (const [needle, want] of Object.entries(side.markers ?? {})) {
            if (envMarkers[needle] !== want)
                fail(
                    `side ${side.key}: marker ${JSON.stringify(needle)} found in ${envMarkers[needle] ?? 0} modules, expected ${String(want)} — wrong build?`,
                );
        }
        if (scenario.check) {
            const problem = scenario.check(env, out);
            if (problem) fail(`scenario check: ${textOf(problem)}`);
        }

        await cdp.send('Performance.enable', { timeDomain: 'threadTicks' }).catch(() => cdp.send('Performance.enable'));
        const metrics = async (): Promise<Record<string, number>> => {
            const { metrics: listed } = CdpPerfMetricsSchema.parse(await cdp.send('Performance.getMetrics'));
            const o: Record<string, number> = {};
            for (const m of listed) if (PERF.has(m.name)) o[m.name] = m.value;

            return o;
        };

        // performance cores (rig/pcore.ts): timing, control and trial passes on macOS arm64
        const pcore = new Pcore({ role: ROLE, target, root: process.pid, log: (...a) => sideLog(...a), ...PCORE });
        pc = pcore;
        if (await pcore.init()) {
            const pm = pcore.meta.machine;
            sideLog(
                `pcore: on (${ROLE} pass) — ${pm?.pIndices ? `performance cores are os.cpus() ${pm.pIndices.join(',')}${pm.verified ? '' : ' (assumed)'}, ` : ''}need ${PCORE.need} free, efficiency time under contention or demotion (priority < ${pcore.basePri()}) ≤ max(${PCORE.maxEcoreMs} ms, ${PCORE.maxEcorePct} %), ${PCORE.retries} retries`,
            );
        } else {
            sideLog(`pcore: off (${pcore.meta.reason ?? 'unknown'})`);
        }
        out.meta.pcore = pcore.meta;
        // the gate was meant to run: measured iterations it misses later are flagged `gate: 'off'`
        const gatedSession = pcore.on;
        P.discards = 0;
        P.discardLog = [];
        P.gateWaitMs = 0;
        P.gate = null;
        const gateFor = async (rate: number, budgetMs: number): Promise<GateResult | null> => {
            for (let attempt = 0; ; attempt++) {
                try {
                    const gate = await pcore.gate({
                        ev,
                        rate,
                        budgetMs,
                        onWait: w =>
                            progress(
                                w.stage === 'pcore-wait'
                                    ? {
                                          stage: 'pcore-wait',
                                          gate: {
                                              free: w.free,
                                              total: w.total,
                                              need: w.need,
                                              since: new Date(w.since).toISOString(),
                                          },
                                      }
                                    : {
                                          stage: 'ready',
                                          gate: {
                                              attempts: w.attempts,
                                              since: new Date(w.since).toISOString(),
                                              share: w.share,
                                              ghz: w.ghz,
                                              ref: w.ref,
                                          },
                                      },
                            ),
                    });
                    // the watched renderer, for status and for anyone who wants to check it by hand
                    if (pcore.meta.renderer && P.renderer?.pid !== pcore.meta.renderer.pid)
                        progress({ renderer: pcore.meta.renderer });

                    return gate;
                } catch (e) {
                    const why = errorMessage(e).split('\n')[0] ?? 'unknown';
                    // a watcher that died or stopped answering: the gate finds the renderer again, once
                    if (attempt === 0) {
                        sideLog(`pcore: ${why} — trying the gate once more`);
                        continue;
                    }
                    pcore.meta.enabled = false;
                    pcore.meta.reason = `off mid-session: ${why}`;
                    sideLog(`pcore: ${pcore.meta.reason} — the remaining measured iterations are flagged gate: off`);

                    return null;
                }
            }
        };
        // after a discarded attempt: the aborted work finishes, then the app goes back to the scenario's
        // start — its reset(), else after() and the start route — and the runner checks it got there;
        // nothing of the attempt is recorded, and an iteration that would start elsewhere never runs
        const settleDiscarded = async (it: ScenarioIterInfo, pending: Promise<unknown> | null): Promise<void> => {
            if (pending) await Promise.race([pending.catch(() => {}), sleep(15000)]);
            await ev('window.__H.drainAborted(60000)').catch(() => null);
            await ev('window.__H.clearAbort()').catch(() => {});
            const from = await ev('window.__H.routeName()').catch(() => null);
            const how = await ev(
                `(async () => {
                    const x = ${JSON.stringify(it)};
                    const route = ${JSON.stringify(START)};
                    const A = window.__A;
                    const H = window.__H;
                    if (A.reset) return { by: 'reset()', ok: (await A.reset(x)) !== false };
                    if (A.after) await A.after(x);
                    if (route && H.routeName() !== route.name) await H.goto(route.name, route.params);
                    return { by: A.after ? 'after() + goto' : 'goto', ok: true };
                })()`,
            )
                .then(raw => ResetResultSchema.parse(raw))
                .catch((e: unknown) => ({
                    by: 'reset',
                    ok: false,
                    error: errorMessage(e).split('\n')[0] ?? 'reset failed',
                }));
            const startName = START?.name ?? null;
            const back =
                how.ok &&
                (await page
                    .waitForFunction(
                        `(${JSON.stringify(startName)} === null || window.__H.routeName() === ${JSON.stringify(startName)}) && window.__H.suiteReady()`,
                        null,
                        { timeout: 30000, polling: 100 },
                    )
                    .then(
                        () => true,
                        () => false,
                    ));
            const to = await ev('window.__H.routeName()').catch(() => null);
            sideLog(
                `reset after the discard by ${how.by}: route ${String(from)} → ${String(to)}${START ? ` (start ${START.name})` : ''}${back ? '' : ' — NOT at the start'}`,
            );
            if (!back)
                throw new Error(
                    `after a discarded attempt the app could not be brought back to its start (${how.error || `on ${String(to)}${START ? `, start ${START.name}` : ''}, Suite not ready`}) — the session stops rather than measure an iteration that starts elsewhere`,
                );
            await ev('window.__H.settle(200)').catch(() => {});
        };
        // what pushed a discarded attempt onto efficiency cores: other programs' load (contention, with
        // the performance capacity free meanwhile, this renderer left out) or a demotion of the thread
        const nP = pcore.meta.machine?.pIndices?.length ?? null;
        const freeText = (f: number | null | undefined): string =>
            typeof f === 'number' ? `${f} of ${nP ?? '?'} performance cores free` : 'free performance capacity unknown';
        const discardOf = (x: PcoreBreach): { cause: string; why: string } => {
            if ('watcher' in x) return { cause: 'watcher', why: `the counter watcher failed (${x.watcher})` };
            const demMs = x.eDemotionMs ?? 0;
            const conMs = x.eContentionMs ?? 0;
            const how = [
                demMs > 0 ? `while demoted (priority ${x.basePri ?? '?'} → ${x.minPri ?? '?'})` : null,
                conMs > 0 ? `under contention (${freeText(x.contentionFreeP)})` : null,
            ]
                .filter((s): s is string => Boolean(s))
                .join(' and ');

            return {
                cause: demMs >= conMs ? 'demotion' : 'contention',
                why: `main thread ran ${x.eCountedMs} ms on efficiency cores ${how} (${x.eJudgedMs} ms judged of ${x.cpuMs} ms CPU)`,
            };
        };
        const eCause = (ds: readonly PcoreDiscardEntry[]): string => {
            const demoted = ds.filter(d => d.cause === 'demotion');
            const contended = ds.filter(d => d.cause === 'contention');
            const failed = ds.filter(d => d.cause === 'watcher');
            const known = contended.filter(
                (d): d is PcoreDiscardEntry & { contentionFreeP: number } => typeof d.contentionFreeP === 'number',
            );
            const w = known.reduce((s, d) => s + Math.max(d.eContentionMs ?? 0, 0.1), 0);
            const free = known.length
                ? +(known.reduce((s, d) => s + d.contentionFreeP * Math.max(d.eContentionMs ?? 0, 0.1), 0) / w).toFixed(
                      1,
                  )
                : null;

            return (
                [
                    demoted.length
                        ? `${demoted.length} demoted (priority ${Math.max(...demoted.map(d => d.basePri ?? -1))} → ${Math.min(...demoted.map(d => d.minPri ?? 99))}): a hidden or occluded window, App Nap or a background policy`
                        : null,
                    contended.length
                        ? `${contended.length} under contention (${freeText(free)} meanwhile): other programs' load`
                        : null,
                    failed.length ? `${failed.length} with a failed counter watcher` : null,
                ]
                    .filter((s): s is string => Boolean(s))
                    .join('; ') || 'unknown cause'
            );
        };

        let n = 0;
        for (const [rateIndex, rate] of RATES.entries()) {
            const rateKey = String(rate);
            progress({ stage: 'calibrate', rate, rateIndex, iteration: null, phase: null });
            await cdp.send('Emulation.setCPUThrottlingRate', { rate });
            const calibVals = z.array(z.number()).parse(await ev('window.__H.calib()'));
            calibMap[rateKey] = calibVals;
            progress({ stage: 'idle' });
            const mi0 = await metrics();
            const idleRaw = SessionIdleRawSchema.parse(await ev(`window.__H.idleWindow(${JSON.stringify(IDLE_MS)})`));
            const idleEntry = { ...idleRaw, ...diffMetrics(mi0, await metrics()) };
            idleMap[rateKey] = idleEntry;
            sideLog(
                `${rate}x calib ${calibVals.join('/')} ms; idle ${IDLE_MS} ms: task ${idleEntry.taskMs} ms, commits ${idleRaw.commits ?? 0}`,
            );
            const rateIterMs = (P.iterMs[rateKey] ??= []);
            for (let i = 0; i < K; i++) {
                const ti = Date.now();
                const profiling = PROFILE_AT === i && rate === RATES[0];
                // warm-up = the iterations aggregate discards; the measured ones wait for a performance core
                const stage = profiling ? 'profile' : i < WARMUP ? 'warm-up' : 'measure';
                const inject = injectAt(i);
                // when this iteration started and how long it waited for performance cores: plan.ts's
                // first-iteration check counts the rest
                progress({ iterStartedAt: new Date(ti).toISOString(), iterGateMs: 0 });
                let budgetMs = PCORE.maxWaitMs;
                let waitMs = 0;
                let ready = 0;
                let retry = 0;
                let kept: (PcoreMeasure & { breach: boolean }) | null = null;
                let it: ScenarioIterInfo;
                let rec: SessionIterRecord;
                const measured = i >= WARMUP || profiling;
                for (;;) {
                    progress({ stage, iteration: i, phase: 'before' }, true);
                    const gate = pcore.on && measured ? await gateFor(rate, budgetMs) : null;
                    if (gate) {
                        budgetMs = Math.max(0, budgetMs - gate.waitMs);
                        waitMs += gate.waitMs;
                        ready += gate.attempts;
                        P.gateWaitMs += gate.waitMs;
                        progress({ stage, gate: null, iterGateMs: waitMs });
                        // no measurement off the performance cores: a gate that cannot be met ends the session
                        if (gate.timeout)
                            throw new Error(
                                `no performance core for ${SESSION} ${rate}x it ${i + 1}/${K}: ${gate.reason ?? 'timeout'} — the session stops rather than measure there (plan.ts --retries runs it again)`,
                            );
                        if (gate.waitMs >= 1000 && gate.check)
                            sideLog(
                                `${rate}x it ${i + 1}/${K}: waited ${dur(gate.waitMs)} for a performance core · ${gate.attempts} ready checks, the last ${Math.round(gate.check.share * 100)} % on P at ${gate.check.ghz} GHz`,
                            );
                    }
                    await ev(`(() => { window.__H.CFG.inject = ${JSON.stringify(inject)}; })()`);
                    it = { i, n: n++, rate };
                    const load1m = loadavg()[0];
                    rec = {
                        rate,
                        iter: i,
                        n: it.n,
                        inject,
                        ...(load1m !== undefined ? { load1m } : {}),
                        phases: {},
                    };
                    // meant to be gated, but the gate turned off mid-session: aggregate leaves it out of "gated"
                    if (!gate && measured && gatedSession) rec.gate = 'off';
                    // the watchdog: too much efficiency-core time ends the attempt at once
                    const hitBox: { value: PcoreBreach | null } = { value: null };
                    const getHit = (): PcoreBreach | null => hitBox.value;
                    let pending: Promise<unknown> | null = null;
                    let profiler = false;
                    const stopped = Promise.withResolvers<never>();
                    stopped.promise.catch(() => {});
                    const gateBase = gate?.base ?? null;
                    if (gateBase) {
                        pcore.arm(gateBase, rate, x => {
                            hitBox.value = x;
                            stopped.reject(new Error('discarded'));
                            ev(`window.__H.abort(${JSON.stringify('main thread on efficiency cores')})`).catch(
                                () => {},
                            );
                        });
                    }
                    try {
                        rec.before = await ev(`window.__A.before ? window.__A.before(${JSON.stringify(it)}) : null`);
                        progress({ phase: 'spin' });
                        await ev('window.__H.warm()');
                        if (profiling && !getHit()) {
                            await cdp.send('Profiler.enable');
                            await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
                            await cdp.send('Profiler.start');
                            profiler = true;
                        }
                        for (const ph of phases) {
                            if (getHit()) break;
                            progress({ phase: ph.name });
                            const m0 = await metrics();
                            let r: PhaseResultRaw;
                            if (ph.node) {
                                await ev('window.__H.windowStart()');
                                pending = Promise.resolve(ph.node({ it, ...ctxBase }));
                                const own = await withTimeout(
                                    Promise.race([pending, stopped.promise]),
                                    PHASE_TIMEOUT,
                                    ph.name,
                                );
                                const winEnd = PhaseResultRawSchema.parse(await ev('window.__H.windowEnd()'));
                                r = PhaseResultRawSchema.parse({
                                    ...winEnd,
                                    ...(isPlainRecord(own) ? own : {}),
                                });
                            } else {
                                const rawPhase = await withTimeout(
                                    ev(`window.__H.runPhase(${JSON.stringify(ph.name)}, ${JSON.stringify(it)})`),
                                    PHASE_TIMEOUT,
                                    ph.name,
                                );
                                r = PhaseResultRawSchema.parse(rawPhase);
                            }
                            if (getHit()) break;
                            // the phase gave up on the runner's budget itself (H.RUN.phaseTimeoutMs): a phase timeout too
                            if (r.timedOut) throw new PhaseTimeout(ph.name, PHASE_TIMEOUT, textOf(r.timedOut));
                            rec.phases[ph.name] = { ...r, ...diffMetrics(m0, await metrics()) };
                            if (r.error) break;
                        }
                    } catch (e) {
                        if (!getHit()) throw e;
                    }
                    // the measured part is over: an exact reading decides between keeping and discarding; a
                    // watcher that failed cannot vouch for the iteration, so it is discarded too
                    if (gateBase && !getHit()) {
                        try {
                            kept = await pcore.disarm();
                            if (kept.breach) hitBox.value = kept;
                        } catch (e) {
                            hitBox.value = { watcher: errorMessage(e).split('\n')[0] ?? 'watcher failed' };
                        }
                    }
                    const hit = getHit();
                    if (profiler) {
                        progress({ phase: 'write profile' });
                        const { profile } = CdpProfilerStopSchema.parse(await cdp.send('Profiler.stop'));
                        await cdp.send('Profiler.disable');
                        if (!hit) {
                            const pf = outFile.replace(/\.json$/, `.r${rate}i${i}.cpuprofile`);
                            fs.writeFileSync(pf, JSON.stringify(profile));
                            sideLog('profile written', pf);
                        }
                    }
                    if (!hit) break;
                    retry += 1;
                    // eMs: the efficiency-core time that counted (under contention or demoted); eJudgedMs: all
                    // the watchdog judged; eTotalMs: all of it, isolated wake-ups too
                    const { cause, why } = discardOf(hit);
                    const d: PcoreDiscardEntry =
                        'watcher' in hit
                            ? {
                                  rate,
                                  iter: i,
                                  n: it.n,
                                  cause,
                                  eMs: null,
                                  eJudgedMs: null,
                                  eTotalMs: null,
                                  cpuMs: null,
                                  eContentionMs: null,
                                  contentionFreeP: null,
                                  eDemotionMs: null,
                                  basePri: null,
                                  minPri: null,
                                  freeP: null,
                                  eFreeP: null,
                                  eFreeMinP: null,
                                  watcher: hit.watcher,
                                  why,
                                  retry,
                                  at: new Date().toISOString(),
                              }
                            : {
                                  rate,
                                  iter: i,
                                  n: it.n,
                                  cause,
                                  eMs: hit.eCountedMs,
                                  eJudgedMs: hit.eJudgedMs,
                                  eTotalMs: hit.eMs,
                                  cpuMs: hit.cpuMs,
                                  eContentionMs: hit.eContentionMs,
                                  contentionFreeP: hit.contentionFreeP,
                                  eDemotionMs: hit.eDemotionMs,
                                  basePri: hit.basePri,
                                  minPri: hit.minPri,
                                  freeP: hit.freeP,
                                  eFreeP: hit.eFreeP,
                                  eFreeMinP: hit.eFreeMinP,
                                  why,
                                  retry,
                                  at: new Date().toISOString(),
                              };
                    pcore.meta.discards.push(d);
                    P.discards += 1;
                    P.discardLog = [...P.discardLog, { ...d, iteration: i, retries: PCORE.retries }].slice(-20);
                    sideLog(
                        `${rate}x it ${i + 1}/${K} discarded — ${why} · ${retry > PCORE.retries ? 'no retries left' : `retry ${retry}/${PCORE.retries}`}`,
                    );
                    progress({ phase: 'settle' }, true);
                    await settleDiscarded(it, pending);
                    if (retry > PCORE.retries) {
                        const mine = pcore.meta.discards.filter(x => x.rate === rate && x.iter === i);
                        throw new Error(
                            `renderer main thread keeps landing on efficiency cores (${SESSION} ${rate}x it ${i + 1}/${K}: ${retry} discards, the last: ${why}) — ${eCause(mine)}`,
                        );
                    }
                    // every retry takes a spare target (the next it.n): past the spares, the session stops
                    if (P.discards > SPARES) {
                        throw new Error(
                            `too many discarded iterations: ${P.discards} in this session, more than its ${SPARES} spare targets — ${eCause(pcore.meta.discards)} (plan.ts --retries runs the session again)`,
                        );
                    }
                    kept = null;
                }
                if (kept) {
                    // the shares are the main thread's only in thread scope; process scope counts the whole renderer
                    const thread = pcore.meta.scope === 'thread';
                    pcore.meta.kept.push({
                        rate,
                        iter: i,
                        scope: pcore.meta.scope,
                        pMs: kept.pMs,
                        eMs: kept.eMs,
                        eJudgedMs: kept.eJudgedMs,
                        eCountedMs: kept.eCountedMs,
                        eHeadMs: kept.eHeadMs,
                        cpuMs: kept.cpuMs,
                        eSharePct: thread ? kept.eSharePct : null,
                        eJudgedSharePct: thread ? kept.eJudgedSharePct : null,
                        eContentionMs: kept.eContentionMs,
                        eDemotionMs: kept.eDemotionMs,
                        basePri: kept.basePri,
                        minPri: kept.minPri,
                        pGHz: kept.pGHz,
                        freeP: kept.freeP,
                        eFreeP: kept.eFreeP,
                        eFreeMinP: kept.eFreeMinP,
                        eSamples: kept.eSamples,
                        waitMs,
                        ready,
                        retries: retry,
                    });
                    // macOS's own placement, kept: aggregate reports it per side like any metric (pcore.eSharePct)
                    if (thread) rec.pcore = { eSharePct: kept.eSharePct, eJudgedSharePct: kept.eJudgedSharePct };
                }
                progress({ phase: 'after' });
                rec.after = await ev(`window.__A.after ? window.__A.after(${JSON.stringify(it)}) : null`);
                const errors = Object.entries(rec.phases)
                    .filter(([, p]) => Boolean(p.error))
                    .map(([name, p]) => `${name}: ${(p.error ?? '').split('\n')[0] ?? ''}`);
                const verdict = scenario.valid ? scenario.valid(rec, cfg) : true;
                rec.problem = errors.length
                    ? errors.join('; ')
                    : verdict === true || verdict === undefined
                      ? null
                      : textOf(verdict) || 'invalid';
                runsList.push(rec);
                rateIterMs.push(Date.now() - ti);
                P.unitsDone += 1;
                save();
                progress({ phase: null }, true);
                const phaseLine = Object.entries(rec.phases)
                    .map(([name, p]) => `${name} ${p.ms ?? '–'} ms task ${p.taskMs ?? '–'}`)
                    .join(' | ');
                const extraLine = scenario.line ? textOf(scenario.line(rec)) : '';
                sideLog(
                    `${rate}x #${i}${inject ? ` +${inject}ms` : ''}: ${phaseLine}${extraLine ? ` ${extraLine}` : ''}${kept ? ` · E ${kept.eSharePct ?? '–'} % of ${kept.cpuMs} ms CPU (${kept.eMs} ms; judged ${kept.eJudgedMs}, counted ${kept.eCountedMs}${kept.eJudgedMs > kept.eCountedMs ? ' — the rest macOS placement' : ''}${kept.eSamples ? `, ${kept.eFreeP ?? '–'} P free next to it` : ''}), P ${kept.pGHz ?? '–'} GHz` : ''}${rec.gate ? ` · gate: ${rec.gate}` : ''}${rec.problem ? ` PROBLEM ${rec.problem}` : ''}`,
                );
            }
        }
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        out.end = await ev('window.__A.verify ? window.__A.verify() : null');
        const endPower = powerState();
        out.meta.powerEnd = endPower;
        if (powerKey(endPower) !== powerKey(startPower))
            sideLog(
                `power changed during the session: ${startPower.text} → ${endPower.text} — aggregate will not pool it with sessions on one source`,
            );
        out.complete = true;
        out.meta.finished = new Date().toISOString();
        save();
        progress({ stage: 'done', rate: null, rateIndex: null, iteration: null, phase: null });
        sideLog('written', outFile);
    } catch (e) {
        // the record keeps why the session failed (e.g. a renderer that keeps landing on efficiency cores)
        if (e instanceof PhaseTimeout)
            out.failure = { kind: 'phase-timeout', phase: e.phase, ms: e.ms, detail: e.detail };
        if (!out.error) {
            out.error = errorMessage(e).split('\n')[0] ?? 'session failed';
            save();
        } else if (out.failure) {
            save();
        }
        throw e;
    } finally {
        if (pc) pc.close();
        await L.close();
    }
};

await main().catch((e: unknown) => {
    const timeout = e instanceof PhaseTimeout;
    // an interrupted session fails on the closed browser next: keep the cause
    if (P.stage !== 'interrupted')
        progress(
            {
                stage: 'failed',
                error: (errorMessage(e).split('\n')[0] ?? '').slice(0, 300),
                failure: timeout ? { kind: 'phase-timeout', phase: e.phase, ms: e.ms, detail: e.detail } : null,
            },
            true,
        );
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(timeout ? PHASE_TIMEOUT_EXIT : 1);
});
