/**
 * Execute a run's plan: every pass's sessions in the given side order (ABBA by default), one
 * process per session, sequentially. Resumable — a session whose output is complete is skipped —
 * so a failed or interrupted plan is continued by running the same command again. Aggregates at
 * the end (aggregate.ts --brief; the full tables: aggregate.ts --run=<id>).
 *
 *   node plan.ts --run=<name|dir> [--plan=<file>] [--only=pass1,pass2] [--dry]
 *        [--retries=1] [--heartbeat=30] [--repo=<checkout>] [--size-pilot=off] [--first-iter-x=5]
 *        [--pcore=auto|off] [--pcore-free=2] [--pcore-max-wait-s=900] [--max-ecore-ms=15]
 *        [--max-ecore-pct=2] [--pcore-retries=5]        (passed to every session: run.ts)
 *        [--max-load=6] [--max-wait-s=900]                (superseded by the performance-core gate)
 *
 * Every measured iteration of a timing, control or trial pass waits for a performance core and
 * is discarded and retried when contention or a demotion pushes its renderer thread onto
 * efficiency cores (rig/pcore.ts), so a busy machine mostly costs waiting (contention under
 * ~100 ms goes unseen: quieter is still cleaner); --max-load (wait for a low load average before
 * each session) stays for machines without the gate. A session whose gate cannot be met fails;
 * --retries runs it again.
 *
 * Power: before every timing or control session the plan checks the power source (lib.ts
 * powerState: pmset). On battery or in Low Power Mode it waits instead of measuring — stage
 * `power-wait` in out/plan-status.json, status.ts and the heartbeat line; counts and trial passes
 * still run. Each session records its power source (meta.power), and aggregate never pools AC and
 * battery sessions in one timing pass. PERF_AB_POWER=ac|battery|lowpower overrides the reading.
 *
 * Fail fast, never at the cost of precision:
 *   size pilot  before timing, one AB pair (k 1, 4x, warm-up 0, role trial: never pooled into a
 *               verdict) for every distinct cfg + target of the selected timing and control passes
 *               that no trial pass of the plan and no finished session has measured (`pilot-<pass>`).
 *               Its iteration time sizes those passes' ETAs. --size-pilot=off skips it.
 *   timeout     a session that ended on run.ts's phase timeout (exit 3: "drain > 10:00") is not run
 *               again with the same configuration: its pass is marked failed with the reason — and
 *               when a trial stood in for other passes' workload (a size pilot), those passes too —
 *               and the plan goes on with the other passes, then reports it at the end.
 *   first       the first iteration of a pass that runs past --first-iter-x (5) times the iteration
 *               time of its size pilot (waits for performance cores not counted) stops: its pass is
 *               marked failed the same way. Single iterations are never dropped or trimmed.
 *
 * plan.json: { "passes": [ { "name": "main", "order": "ABBA", "args": { "k": 8, "rates": "1,4",
 *   "altInject": 10, "target": "desktop", "cfg": { "pages": 40 } } },
 *   { "name": "more", "extends": "main", "order": "ABBA", "optional": true } ] }
 * An optional pass runs only when --only names it. A pass that extends another runs with that
 * pass's args (its own merged over them) and continues its session numbers (main-5-A …), so
 * aggregate pools its sessions into that pass.
 *
 * Builds: a session made from another commit than its side's current build (re-pinned or rebuilt
 * since) is stale and runs again. A deployed preview (side.url) that serves another commit than the
 * side's earlier sessions (develop redeployed mid-run) stops the plan: those numbers cannot pool.
 * A target build.ts found code-identical between the sides (run.json bundles) is flagged: timing it
 * measures nothing the change does.
 *
 * Parallel runs: every session waits for the machine slot (shared/lock.ts) — sessions of several runs
 * interleave, one at a time — and the wait shows as stage `queued`; --slot=off goes to every session.
 *
 * Logs: the plan's whole output is appended to out/plan.log (a header per start) whatever stdout is
 * redirected to; every attempt of a session logs to out/<session>.attempt<n>.log, the latest copied
 * to out/<session>.log; plan-status.json keeps each failed attempt's error.
 *
 * Progress, in the log and in out/plan-status.json (written atomically): the estimate up front, a
 * line per session start and end, and a heartbeat every --heartbeat seconds and on every stage or
 * rate change of the running session (read from its out/progress/<session>.json), each with the
 * plan's done/total and ETA; per pass (plan-status `passes`) its sessions, state, failure reason and
 * expected finish. Estimates come from finished sessions of the same workload (lib.ts etaModel; the
 * size pilot's for a pass not run yet), re-estimated from the running session's own iterations; one
 * from another workload is marked rough (~). Until a session has finished the ETA says so.
 * `node status.ts --run=<id>` reads the same files at once; `--events` prints a line per pass change
 * and on the end state (for the Monitor tool).
 *
 * Start it with run_in_background (sandbox off) and wait for the completion notification instead
 * of polling.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { errorMessage } from '../../../shared/errors.ts';
import { bridgedQueue, holderText } from '../../../shared/lock.ts';
import { readJsonFile, tryReadJsonFile } from '../../../shared/parse.ts';
import { identicalTargets } from './bundlediff.ts';
import {
    type EtaEstimate,
    type EtaShape,
    RIG,
    SESSION_FILE,
    SPARES,
    alive,
    cfgKey,
    clock,
    dur,
    estText,
    etaModel,
    exists,
    home,
    importScenario,
    isPlainRecord,
    list,
    loadRun,
    loadavg,
    log,
    numArg,
    numbers,
    parseArgs,
    passArgv,
    planSessions,
    powerState,
    progressText,
    resolveScenarioFile,
    roleResolver,
    sessionCommit,
    sideCommit,
    sleep,
    strArg,
    timingHistory,
    writeJsonSafe,
} from './lib.ts';
import {
    type FailedPass,
    FailedPassesFileSchema,
    MachineCacheSchema,
    type PlanAttempt,
    PlanFileSchema,
    type PlanPass,
    type PlanPassRow,
    type PlanSessionEntry,
    type PlanStatus,
    PlanStatusSchema,
    type PlanTotals,
    type Role,
    type ScenarioModule,
    type SessionFailure,
    type SessionProgress,
    SessionProgressSchema,
    SessionRecordSchema,
} from './schemas.ts';

const USAGE =
    'usage: node plan.ts --run=<name|dir> [--plan=<file>] [--only=pass1,pass2] [--dry] [--retries=1] [--heartbeat=30] [--repo=<checkout>] [--size-pilot=off] [--first-iter-x=5]';

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const run = loadRun(strArg(args['run']));
const RUN_ID = run.id || path.basename(run.dir);
const OUT = path.join(run.dir, 'out');
fs.mkdirSync(OUT, { recursive: true });

const teeStream = (stream: NodeJS.WriteStream, fd: number): void => {
    const orig = stream.write.bind(stream);
    const wrapped: typeof stream.write = (
        chunk: Uint8Array | string,
        encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
        cb?: (err?: Error | null) => void,
    ): boolean => {
        try {
            if (typeof chunk === 'string') fs.writeSync(fd, chunk);
            else fs.writeSync(fd, chunk);
        } catch {
            // the log is a copy: it never fails the plan
        }
        if (typeof encodingOrCb === 'function') return orig(chunk, encodingOrCb);

        return orig(chunk, encodingOrCb, cb);
    };
    stream.write = wrapped;
};

// the whole output also goes to out/plan.log (appended, a header per start), wherever stdout is redirected
if (!args['dry']) {
    const fd = fs.openSync(path.join(OUT, 'plan.log'), 'a');
    teeStream(process.stdout, fd);
    teeStream(process.stderr, fd);
    fs.writeSync(
        fd,
        `\n===== plan.ts ${new Date().toISOString()} · pid ${process.pid} · ${process.argv.slice(2).join(' ')}\n`,
    );
}
const planFile = path.resolve(strArg(args['plan']) ?? path.join(run.dir, 'plan.json'));
if (!exists(planFile)) throw new Error(`no plan at ${planFile} — copy ${path.join(RIG, 'templates', 'plan.json')}`);
const plan = readJsonFile(PlanFileSchema, planFile);
const only = list(args['only']);
const MAX_LOAD = args['maxLoad'] === undefined ? null : (numArg(args['maxLoad']) ?? null);
const MAX_WAIT_S = numArg(args['maxWaitS']) ?? 900;
const RETRIES = numArg(args['retries']) ?? 1;
const HEARTBEAT_MS = (numArg(args['heartbeat']) ?? 30) * 1000;
const sizePilotRaw = args['sizePilot'];
const SIZE_PILOT = sizePilotRaw !== 'off' && sizePilotRaw !== 'false' && sizePilotRaw !== false;
const FIRST_ITER_X = numArg(args['firstIterX']) ?? 5;
// run.ts's exit code for a phase timeout
const PHASE_TIMEOUT_EXIT = 3;
const POWER_POLL_MS = 10000;
const FAILED_FILE = path.join(OUT, 'failed-passes.json');
const POWER_ASK_MS = 600000;
const GATED_BY_POWER: readonly Role[] = ['timing', 'control'];
// the performance-core gate's flags go to every session as they are
const PCORE_FLAG_KEYS = [
    'pcore',
    'pcoreFree',
    'pcoreMaxWaitS',
    'maxEcoreMs',
    'maxEcorePct',
    'pcoreRetries',
    'slot',
] as const;
const PCORE_FLAGS = PCORE_FLAG_KEYS.flatMap(k => {
    const v = args[k];
    if (v === undefined) return [];
    const text =
        typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);

    return [`--${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}=${text}`];
});
// more free performance cores than the machine has would only time out: refuse before any session runs
const nP = tryReadJsonFile(MachineCacheSchema, path.join(home(), 'machine.json'))?.pIndices?.length ?? 0;
const pcoreFreeNum = numArg(args['pcoreFree']);
if (pcoreFreeNum !== undefined && nP && pcoreFreeNum > nP) {
    console.error(`--pcore-free=${pcoreFreeNum}, but this machine has ${nP} performance cores`);
    process.exit(2);
}
// for the estimates: what a pass leaves out comes from the scenario, as in run.ts
let scenario: ScenarioModule = {};
try {
    scenario = await importScenario(resolveScenarioFile(run.dir, run.scenario));
} catch {
    // run.ts's defaults then
}

const scalarText = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);

const flags = (o: Record<string, unknown> | undefined, prefix = ''): string[] =>
    Object.entries(o ?? {}).flatMap(([k, v]) => {
        if (v === undefined) return [];
        if (isPlainRecord(v)) return flags(v, `${prefix}${k}.`);
        const name = prefix ? `${prefix}${k}` : k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);
        const text = Array.isArray(v) ? v.map(scalarText).join(',') : scalarText(v);

        return [`--${name}=${text}`];
    });

interface SizePilotPass extends PlanPass {
    sizePilot: true;
    for: string[];
    args: Record<string, unknown>;
}
type AnyPass = PlanPass | SizePilotPass;
const isSizePilot = (p: AnyPass): p is SizePilotPass => 'sizePilot' in p && p.sizePilot === true;

interface PassShape extends EtaShape {
    cfg: Record<string, unknown>;
    warmup: number;
    target: string;
}

interface SessionItem {
    id: string;
    pass: string;
    base: string;
    side: string;
    shape: PassShape;
    out: string;
    log: string;
    progress: string;
    args: string[];
    sizePilot: boolean;
    stopped: string | null;
}

// the session list: pass x position in the side order; numbering per side inside a pass (A1 B1 B2 A2)
const passes = plan.passes;
const byName: Record<string, PlanPass> = Object.fromEntries(passes.map(p => [p.name, p]));
for (const p of passes)
    if (p.extends && !byName[p.extends])
        throw new Error(`pass ${p.name} extends ${p.extends}, which ${path.basename(planFile)} does not have`);
const unknown = only.filter(name => !byName[name]);
if (unknown.length) {
    console.error(
        `--only: ${path.basename(planFile)} has no pass ${unknown.join(', ')} (passes: ${passes.map(p => p.name).join(', ')})`,
    );
    process.exit(2);
}
const argsOf = (p: AnyPass): Record<string, unknown> => {
    if (isSizePilot(p)) return p.args;
    if (p.extends) return { ...byName[p.extends]?.args, ...p.args };

    return p.args ?? {};
};
const selected = (p: PlanPass): boolean => (only.length ? only.includes(p.name) : !p.optional);
const roleOf = roleResolver(passes);
/** What the estimate, the resume check and the size pilots need, resolved as run.ts will resolve it. */
const shapeOf = (p: AnyPass): PassShape => {
    const base = p.extends || p.name;
    const a = argsOf(p);
    const aCfg = isPlainRecord(a['cfg']) ? a['cfg'] : undefined;
    const cfg: Record<string, unknown> = { ...scenario.cfg, ...run.cfg, ...aCfg };
    const altInject = typeof a['altInject'] === 'number' ? a['altInject'] : undefined;
    const targetVal = typeof a['target'] === 'string' ? a['target'] : undefined;

    return {
        pass: base,
        role: isSizePilot(p) ? 'trial' : roleOf(base, { cfg, ...(altInject !== undefined ? { altInject } : {}) }),
        cfg,
        k: Number(a['k'] ?? scenario.k ?? 8),
        rates: numbers(a['rates'] ?? scenario.rates ?? '1,4'),
        warmup: Number(a['warmup'] ?? scenario.warmup ?? 2),
        target: targetVal || run.target || 'web',
    };
};
// the same workload: cfg and target (k, rates and the injected cost aside)
const workKey = (sh: { target?: string | undefined; cfg?: Record<string, unknown> | undefined }): string =>
    `${sh.target || 'web'}|${cfgKey(sh.cfg)}`;
const MEASURED: readonly Role[] = ['timing', 'control'];

// size pilots: one per workload of the selected timing and control passes that nothing has measured
const sizePilots: SizePilotPass[] = [];
if (SIZE_PILOT) {
    const done = new Set(
        timingHistory(OUT, roleOf)
            .filter(h => h.role !== 'counts')
            .map(workKey),
    );
    const trialKeys = new Set(
        passes.filter(p => selected(p) && shapeOf(p).role === 'trial').map(p => workKey(shapeOf(p))),
    );
    const byKey = new Map<string, SizePilotPass>();
    for (const p of passes.filter(selected)) {
        const sh = shapeOf(p);
        const key = workKey(sh);
        if (!MEASURED.includes(sh.role) || done.has(key) || trialKeys.has(key)) continue;
        const existing = byKey.get(key);
        if (existing) {
            existing.for.push(sh.pass);
            continue;
        }
        const { k: _k, rates: _r, warmup: _w, altInject: _a, profileAt: _p, ...rest } = argsOf(p);
        let name = `pilot-${sh.pass}`;
        while (byName[name] || sizePilots.some(x => x.name === name)) name += '-size';
        const pilot: SizePilotPass = {
            name,
            role: 'trial',
            order: Object.keys(run.sides).join(''),
            sizePilot: true,
            for: [sh.pass],
            args: { ...rest, k: 1, rates: '4', warmup: 0 },
        };
        byKey.set(key, pilot);
        sizePilots.push(pilot);
    }
}
const slots = planSessions(passes);
for (const p of sizePilots) Object.assign(slots, planSessions([p]));
const sessionsOf = (p: AnyPass): SessionItem[] => {
    const shape = shapeOf(p);
    const a = argsOf(p);

    return (slots[p.name] ?? []).map(({ id, side }) => ({
        id,
        pass: p.name,
        base: shape.pass,
        side,
        shape,
        out: path.join(OUT, `${id}.json`),
        log: path.join(OUT, `${id}.log`),
        progress: path.join(OUT, 'progress', `${id}.json`),
        args: flags(a),
        sizePilot: isSizePilot(p),
        stopped: null,
    }));
};
const ordered = passes.filter(selected).flatMap(sessionsOf);
// the size pilots run right before the first timing or control session
const firstMeasured = ordered.findIndex(s => MEASURED.includes(s.shape.role));
const sessions: SessionItem[] =
    firstMeasured < 0
        ? ordered
        : [...ordered.slice(0, firstMeasured), ...sizePilots.flatMap(sessionsOf), ...ordered.slice(firstMeasured)];
// complete AND made with this pass's arguments (an edited plan reruns the sessions it changed) AND
// seeded with today's spare targets (SPARES; a record from before meta.spares seeded fewer accounts);
// a record from before meta.argv counts as made with them when k, rates, warmup and cfg match.
// Gate flags are not the pass's configuration: stripped from both sides (passArgv)
const state = (s: SessionItem): 'done' | 'stale' | 'todo' => {
    const d = tryReadJsonFile(SessionRecordSchema, s.out);
    if (d?.complete !== true) return 'todo';
    const m = d.meta;
    if (m.spares !== SPARES) return 'stale';
    // built from another commit than the side's current build (re-pinned or rebuilt since)
    const want = sideCommit(run.sides[s.side]);
    const got = sessionCommit(d);
    if (want && got && got !== want) return 'stale';
    if (!m.argv)
        return m.k === s.shape.k &&
            JSON.stringify(m.rates) === JSON.stringify(s.shape.rates) &&
            m.warmup === s.shape.warmup &&
            cfgKey(m.cfg) === cfgKey(s.shape.cfg)
            ? 'done'
            : 'stale';

    return JSON.stringify(passArgv(m.argv)) === JSON.stringify(passArgv(s.args)) ? 'done' : 'stale';
};
const isComplete = (s: SessionItem): boolean => state(s) === 'done';
// a pass that extends another pools with its sessions: refuse while those are stale (made with other
// arguments or spare targets), or the pooled numbers would mix two configurations
for (const p of passes.filter(x => selected(x) && Boolean(x.extends))) {
    const parent = p.extends ? byName[p.extends] : undefined;
    if (!parent) continue;
    const stale = sessionsOf(parent)
        .filter(s => state(s) === 'stale')
        .map(s => s.id);
    if (stale.length && !args['dry']) {
        console.error(
            `pass ${p.name} extends ${parent.name}, whose sessions ${stale.join(', ')} are stale (made with other arguments or spare targets) — run ${parent.name} again first: plan.ts --run=${RUN_ID} --only=${parent.name}`,
        );
        process.exit(2);
    }
}

/** For a deployed-preview side: the session just finished served another commit than the side's earlier ones. */
const previewMoved = (s: SessionItem): string | null => {
    const side = run.sides[s.side];
    if (!side?.url || sideCommit(side)) return null;
    const mine = sessionCommit(tryReadJsonFile(SessionRecordSchema, s.out));
    if (!mine) return null;
    for (const f of fs.readdirSync(OUT).filter(x => SESSION_FILE.test(x) && x !== path.basename(s.out))) {
        const m = SESSION_FILE.exec(f);
        const d = m?.[3] === s.side ? tryReadJsonFile(SessionRecordSchema, path.join(OUT, f)) : null;
        const c = d?.complete === true ? sessionCommit(d) : null;
        if (c && c !== mine)
            return `side ${s.side} (${side.url}) served ${mine.slice(0, 10)}, its earlier session ${f.slice(0, -5)} ${c.slice(0, 10)}`;
    }

    return null;
};

/** The next attempt's log: out/<session>.attempt<n>.log (a log from before attempt logs is kept as attempt 1). */
const attemptLog = (s: SessionItem): string => {
    const re = new RegExp(`^${s.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.attempt(\\d+)\\.log$`);
    const ns = fs
        .readdirSync(OUT)
        .map(f => re.exec(f))
        .filter((m): m is RegExpExecArray => m !== null)
        .map(m => Number(m[1]));
    if (!ns.length && exists(s.log)) {
        fs.renameSync(s.log, path.join(OUT, `${s.id}.attempt1.log`));
        ns.push(1);
    }

    return path.join(OUT, `${s.id}.attempt${Math.max(0, ...ns) + 1}.log`);
};

let child: ChildProcess | null = null;
const runSession = (s: SessionItem, logFile: string): Promise<number | NodeJS.Signals | null> =>
    new Promise(resolve => {
        fs.rmSync(s.progress, { force: true });
        const argv = [
            path.join(RIG, 'run.ts'),
            `--run=${run.dir}`,
            `--side=${s.side}`,
            `--out=${s.out}`,
            `--progress=${s.progress}`,
            `--role=${s.shape.role}`,
            ...PCORE_FLAGS,
            ...s.args,
        ];
        const repoArg = strArg(args['repo']);
        if (repoArg) argv.push(`--repo=${repoArg}`);
        const fd = fs.openSync(logFile, 'w');
        child = spawn(process.execPath, argv, { stdio: ['ignore', fd, fd] });
        child.on('exit', (code, signal) => {
            child = null;
            fs.closeSync(fd);
            // the latest attempt is also <session>.log
            fs.copyFileSync(logFile, s.log);
            resolve(code ?? signal);
        });
    });

interface MutablePlanStatus extends PlanStatus {
    state: string;
    totals: PlanTotals & { notRun: number };
    done: number;
    failed: string[];
    durationsS: number[];
    powerWaitMs: number;
    sessions: (PlanSessionEntry & { attempts: PlanAttempt[] })[];
}

let status: MutablePlanStatus | null = null;
let saveStatus: () => void = () => {};

const main = async (): Promise<void> => {
    const T0 = Date.now();
    // one plan per run: another live plan would interleave sessions and fight over plan-status.json
    const other = tryReadJsonFile(PlanStatusSchema, path.join(OUT, 'plan-status.json'));
    if (!args['dry'] && other?.state === 'running' && other.pid && other.pid !== process.pid && alive(other.pid)) {
        console.error(
            `another plan is running on this run: pid ${other.pid} (${path.basename(other.plan || 'plan.json')}, started ${other.startedAt ?? '?'}) — wait for it or stop it first`,
        );
        process.exit(1);
    }
    const history = () => timingHistory(OUT, roleOf);
    let model = etaModel(history());
    const todo = sessions.filter(s => !isComplete(s));
    const skipped = sessions.length - todo.length;
    // passes marked failed: base pass -> { reason, session }; their sessions left are skipped
    const failedPasses = new Map<string, FailedPass>();
    // plan, started, total, done, skipped, failed, current, etaS, durationsS, finished: the earlier schema
    const curStatus: MutablePlanStatus = {
        run: RUN_ID,
        plan: planFile,
        pid: process.pid,
        state: 'running',
        startedAt: new Date(T0).toISOString(),
        started: new Date(T0).toISOString(),
        updatedAt: null,
        elapsedMs: 0,
        totals: { toRun: todo.length, done: 0, failed: 0, skipped, notRun: 0 },
        total: sessions.length,
        done: 0,
        skipped,
        failed: [],
        durationsS: [],
        current: null,
        passes: [],
        failedPasses: {},
        powerWaitMs: 0,
        log: path.join(OUT, 'plan.log'),
        sessions: sessions.map(s => ({
            id: s.id,
            pass: s.pass,
            side: s.side,
            state: todo.includes(s) ? 'todo' : 'skipped',
            startedAt: null,
            durationMs: null,
            exit: null,
            attempts: [],
        })),
        etaMs: null,
        etaAt: null,
        etaRough: false,
        etaS: null,
    };
    status = curStatus;
    const entry = (s: SessionItem): PlanSessionEntry & { attempts: PlanAttempt[] } => {
        const found = curStatus.sessions.find(x => x.id === s.id);
        if (!found) throw new Error(`internal: missing status entry for ${s.id}`);

        return found;
    };
    let running: { s: SessionItem; t0: number; p: SessionProgress | null } | null = null;
    // the running session's own iterations size the rest of its pass (same workload)
    const ownOf = (s: SessionItem): Record<string, readonly number[]> =>
        running?.p?.iterMs && running.s.base === s.base && workKey(running.s.shape) === workKey(s.shape)
            ? running.p.iterMs
            : {};
    // what is left of each session still to run, in plan order: { s, ms, rough } (ms null: unknown)
    const left = (): { s: SessionItem; ms: number | null; rough: boolean }[] =>
        todo
            .filter(s => {
                const st = entry(s).state;

                return st === 'todo' || st === 'running';
            })
            .map(s => {
                if (running?.s === s) {
                    const l = model.leftEst(s.shape, running.p, running.t0);

                    return { s, ms: l ? l.ms : null, rough: Boolean(l?.rough) };
                }
                const one = model.sessionEst(s.shape, ownOf(s));

                return { s, ms: one ? one.ms : null, rough: Boolean(one?.rough) };
            });
    // { ms, rough } of what is left, or null until a session has finished
    const eta = (): EtaEstimate | null => {
        const l = left();
        if (l.some(x => x.ms === null)) return null;

        return { ms: l.reduce((t, x) => t + (x.ms ?? 0), 0), rough: l.some(x => x.rough) };
    };
    const etaText = (e: EtaEstimate | null = eta()): string =>
        e ? `ETA ${estText(e, true)} ≈ ${clock(Date.now() + e.ms)}` : 'ETA after the first session';
    const planText = (): string =>
        `plan ${curStatus.totals.skipped + curStatus.totals.done}/${sessions.length}${curStatus.totals.failed ? ` (${curStatus.totals.failed} failed)` : ''}`;
    // per pass, in plan order: sessions, state, failure, and when it should end at today's estimates
    const passRows = (): PlanPassRow[] => {
        const now = Date.now();
        let t = now;
        const ends: Record<string, { at: number; ms: number; rough: boolean; known: boolean }> = {};
        let known = true;
        for (const x of left()) {
            if (x.ms === null) known = false;
            t += x.ms ?? 0;
            const e = (ends[x.s.pass] ??= { at: t, ms: 0, rough: false, known: true });
            e.at = t;
            e.ms += x.ms ?? 0;
            e.rough ||= x.rough;
            e.known &&= known;
        }

        return [...new Set(sessions.map(s => s.pass))].flatMap(name => {
            const list_ = sessions.filter(s => s.pass === name);
            const first = list_[0];
            if (!first) return [];
            const st = list_.map(s => entry(s).state ?? 'todo');
            const base = first.base;
            const f = failedPasses.get(base);
            const e = ends[name];
            const ended = !st.some(x => x === 'todo' || x === 'running');
            const state_ =
                f || (ended && st.every(x => x === 'failed' || x === 'not-run'))
                    ? 'failed'
                    : st.includes('running')
                      ? 'running'
                      : ended
                        ? 'done'
                        : 'todo';

            return [
                {
                    name,
                    base,
                    role: first.shape.role,
                    ...(first.sizePilot ? { sizePilot: true } : {}),
                    sessions: list_.length,
                    done: st.filter(x => x === 'done').length,
                    completeBefore: st.filter(x => x === 'skipped').length,
                    failed: st.filter(x => x === 'failed').length,
                    notRun: st.filter(x => x === 'not-run').length,
                    state: state_,
                    reason: f ? f.reason : null,
                    leftMs: e?.known ? e.ms : null,
                    rough: Boolean(e?.rough),
                    finishAt: e?.known ? new Date(e.at).toISOString() : null,
                },
            ];
        });
    };
    saveStatus = (): void => {
        const now = Date.now();
        const e =
            curStatus.state === 'running' ? eta() : curStatus.state === 'interrupted' ? null : { ms: 0, rough: false };
        curStatus.updatedAt = new Date(now).toISOString();
        curStatus.elapsedMs = now - T0;
        curStatus.etaMs = e ? e.ms : null;
        curStatus.etaAt = e ? new Date(now + e.ms).toISOString() : null;
        curStatus.etaRough = Boolean(e?.rough);
        curStatus.etaS = e ? Math.round(e.ms / 1000) : null;
        curStatus.passes = passRows();
        curStatus.failedPasses = Object.fromEntries(failedPasses);
        writeJsonSafe(path.join(OUT, 'plan-status.json'), curStatus);
    };
    /** Mark a pass failed (and, for a trial that stood in for other passes' workload, those too); their sessions left are not run. */
    const failPass = (s: SessionItem, why: string): void => {
        const bases = new Set([s.base]);
        if (s.shape.role === 'trial')
            for (const p of passes.filter(selected))
                if (MEASURED.includes(shapeOf(p).role) && workKey(shapeOf(p)) === workKey(s.shape))
                    bases.add(shapeOf(p).pass);
        for (const b of bases)
            if (!failedPasses.has(b))
                failedPasses.set(b, { reason: why, session: s.id, via: b === s.base ? null : s.base });
        // kept across plans (the report lists them): out/failed-passes.json, until a later plan completes the pass
        const kept = { ...tryReadJsonFile(FailedPassesFileSchema, FAILED_FILE) };
        for (const b of bases) {
            const fp = failedPasses.get(b);
            if (fp) kept[b] = { ...fp, at: new Date().toISOString() };
        }
        writeJsonSafe(FAILED_FILE, kept);
        const notRun = todo.filter(x => bases.has(x.base) && entry(x).state === 'todo');
        for (const x of notRun) {
            const ex = entry(x);
            ex.state = 'not-run';
            ex.reason = `pass ${x.base} failed: ${why}`;
        }
        curStatus.totals.notRun += notRun.length;
        log(
            `   pass ${[...bases].join(', ')} failed: ${why} (${s.id}) — not run again with this configuration${notRun.length ? `; not run: ${notRun.map(x => x.id).join(', ')}` : ''}; the plan goes on with the other passes`,
        );
    };

    const perPass = Object.entries(Object.groupBy(todo, s => s.pass))
        .map(([p, l]) => `${p} ${l?.length ?? 0}`)
        .join(', ');
    const optional = passes.filter(p => p.optional && !selected(p));
    const est = eta();
    const estimate = !todo.length
        ? ''
        : est
          ? ` · est ${estText(est, true)}, ≈ ${clock(Date.now() + est.ms)}`
          : ' · ETA after the first session';
    log(
        `plan ${path.basename(planFile)} · to run: ${perPass || 'nothing'} · ${skipped} done (skipped)${estimate}${optional.length ? ` · optional, not run: ${optional.map(p => p.name).join(', ')}` : ''}`,
    );
    const pilots = sizePilots.filter(p => todo.some(s => s.pass === p.name));
    if (pilots.length)
        log(
            `size pilots (k 1 at 4x, trial: never pooled into a verdict) before timing: ${pilots.map(p => `${p.name} for ${p.for.join(', ')}`).join('; ')} — they size the ETAs and the first-iteration check (--size-pilot=off skips them)`,
        );
    const same = identicalTargets(run);
    const onSame = [
        ...new Set(todo.filter(s => MEASURED.includes(s.shape.role) && same.includes(s.shape.target)).map(s => s.base)),
    ];
    if (onSame.length)
        log(
            `warning: ${same.join(', ')} is code-identical between the sides (run.json bundles): ${onSame.join(', ')} time${onSame.length === 1 ? 's' : ''} a target the change does not reach — report it as unaffected instead of timing it`,
        );
    const others = bridgedQueue('machine').filter(t => t.run !== RUN_ID);
    if (others.length && todo.length)
        log(
            `machine: ${holderText(others[0])}${others.length > 1 ? ` and ${others.length - 1} more waiting` : ''} — this plan's sessions queue behind them and interleave (one session or build step at a time per machine)`,
        );
    if (todo.some(s => GATED_BY_POWER.includes(s.shape.role))) {
        const pw = powerState();
        if (!pw.ok)
            log(
                `power: ${pw.text} — timing and control sessions wait for AC power without Low Power Mode (stage power-wait)`,
            );
    }
    if (args['dry']) {
        for (const s of sessions) log(state(s).padEnd(5), s.id, s.args.join(' '));
        if (model.empty) {
            log('estimate: no finished session with timing in out/ yet — ETA after the first session');

            return;
        }
        const dryPasses: AnyPass[] = [...passes.filter(x => selected(x) || Boolean(x.optional)), ...pilots];
        for (const p of dryPasses) {
            const pSessions = sessionsOf(p);
            const first = pSessions[0];
            if (!first) continue;
            const l = pSessions.filter(s => !isComplete(s));
            const one = model.sessionEst(first.shape);
            const isSel = isSizePilot(p) || selected(p);
            log(
                `est ${p.name}: ${l.length} to run × ${one?.rough ? '' : '≈ '}${estText(one)} = ${one ? estText({ ms: one.ms * l.length, rough: one.rough }, true) : '–'}${isSel ? '' : ` (optional: --only=${p.name})`}${one?.rough ? ' (~ rough: from another workload until its size pilot ran)' : ''}`,
            );
        }
        log(
            `est total ${est ? `${estText(est, true)}, ≈ ${clock(Date.now() + est.ms)}` : '–'}${est?.rough ? ' (~ rough: from other workloads)' : ''}`,
        );

        return;
    }

    const stop = (sig: NodeJS.Signals, code: number): void => {
        curStatus.state = 'interrupted';
        curStatus.signal = sig;
        if (running) entry(running.s).state = 'interrupted';
        saveStatus();
        log(
            `plan interrupted by ${sig}${running ? ` during ${running.s.id}` : ''} — run the same command again to resume`,
        );
        if (child) child.kill(sig);
        process.exit(code);
    };
    process.once('SIGINT', () => stop('SIGINT', 130));
    process.once('SIGTERM', () => stop('SIGTERM', 143));

    const waitForLoad = async (maxLoad: number): Promise<void> => {
        const t0 = Date.now();
        let next = t0;
        while ((loadavg()[0] ?? 0) > maxLoad && Date.now() - t0 < MAX_WAIT_S * 1000) {
            const curLoad = loadavg()[0] ?? 0;
            curStatus.current = {
                waiting: 'load',
                load: curLoad,
                maxLoad,
                since: new Date(t0).toISOString(),
            };
            saveStatus();
            if (Date.now() >= next) {
                log(
                    `   waiting for load ${curLoad} ≤ ${maxLoad} · ${dur(Date.now() - t0)} of max ${dur(MAX_WAIT_S * 1000)} · ${planText()}`,
                );
                next = Date.now() + HEARTBEAT_MS;
            }
            await sleep(5000);
        }
        curStatus.current = null;
        if (Date.now() - t0 > 1000) log(`   waited ${dur(Date.now() - t0)} for load ${loadavg()[0] ?? 0} ≤ ${maxLoad}`);
    };
    // timing and control measure on AC power only: on battery or in Low Power Mode the plan waits (no limit;
    // past 10 minutes the heartbeat says to ask the user)
    const waitForPower = async (s: SessionItem): Promise<void> => {
        let p = powerState();
        if (p.ok) return;
        const t0 = Date.now();
        let next = t0;
        while (!p.ok) {
            curStatus.current = {
                stage: 'power-wait',
                waiting: 'power',
                next: s.id,
                pass: s.pass,
                side: s.side,
                power: { source: p.source, lowPower: p.lowPower, text: p.text },
                since: new Date(t0).toISOString(),
            };
            saveStatus();
            if (Date.now() >= next) {
                const waited = Date.now() - t0;
                log(
                    `   power-wait before ${s.id}: ${p.text} — timing and control sessions need AC power without Low Power Mode · ${dur(waited)}${waited >= POWER_ASK_MS ? ' — over 10 min: ask the user to plug in' : ''} · ${planText()} · ${etaText()}`,
                );
                next = Date.now() + HEARTBEAT_MS;
            }
            await sleep(POWER_POLL_MS);
            p = powerState();
        }
        curStatus.powerWaitMs += Date.now() - t0;
        curStatus.current = null;
        log(`   ${p.text} after ${dur(Date.now() - t0)} of power-wait — ${s.id} starts`);
    };
    // the first iteration of a pass against its size pilot's (or earlier sessions') iteration time
    const firstOfPass = (s: SessionItem): boolean => !history().some(h => h.pass === s.base);
    // one attempt of a session: a heartbeat every HEARTBEAT_MS and on every stage or rate change
    const watch = async (
        s: SessionItem,
        e: PlanSessionEntry,
        logFile: string,
    ): Promise<number | NodeJS.Signals | null> => {
        const done = runSession(s, logFile);
        const check = FIRST_ITER_X > 0 && firstOfPass(s);
        let key = 'launch|null';
        let beat = Date.now();
        let shown = 0;
        const tick = (): void => {
            const p = tryReadJsonFile(SessionProgressSchema, s.progress);
            if (p && running) running.p = p;
            // iterations the performance-core watchdog discarded: one line each
            if (p && (p.discards ?? 0) > shown) {
                const count = p.discards ?? 0;
                for (const d of (p.discardLog ?? []).slice(-(count - shown))) {
                    const retryNum = d.retry ?? 0;
                    log(
                        `   ${s.id} ${d.rate}x it ${d.iteration + 1}/${p.k ?? '?'} discarded — ${d.why || `main thread ran ${d.eMs ?? '?'} ms on efficiency cores (of ${d.cpuMs ?? '?'} ms)`} · ${retryNum > d.retries ? 'no retries left' : `retry ${retryNum}/${d.retries}`}`,
                    );
                }
                shown = count;
            }
            const now = Date.now();
            // a first iteration far beyond its workload's iteration time: stop the pass (waits for performance cores not counted)
            if (
                check &&
                p &&
                !s.stopped &&
                p.rateIndex === 0 &&
                p.iteration === 0 &&
                p.iterStartedAt &&
                p.rate !== null &&
                p.rate !== undefined &&
                p.stage !== undefined &&
                ['warm-up', 'measure', 'profile', 'pcore-wait', 'ready'].includes(p.stage)
            ) {
                const ref = model.refIter(s.shape, p.rate);
                const gateSince = p.gate?.since;
                const gateSinceMs =
                    typeof gateSince === 'number'
                        ? gateSince
                        : typeof gateSince === 'string'
                          ? Date.parse(gateSince)
                          : NaN;
                const waiting =
                    ['pcore-wait', 'ready'].includes(p.stage) && Number.isFinite(gateSinceMs) ? now - gateSinceMs : 0;
                const active = now - Date.parse(p.iterStartedAt) - (p.iterGateMs ?? 0) - waiting;
                if (ref && active > FIRST_ITER_X * ref) {
                    s.stopped = `first iteration ran past ${FIRST_ITER_X} × the ${dur(ref)} an iteration of this workload took at ${p.rate}x in its size pilot or earlier sessions (${dur(active)} and counting)`;
                    log(`   ${s.id}: ${s.stopped} — stopping it`);
                    if (child) child.kill('SIGTERM');
                }
            }
            const k = p ? `${p.stage ?? ''}|${p.rate ?? 'null'}` : key;
            const runStart = running?.t0 ?? now;
            if ((k !== key && p?.stage !== 'done' && p?.stage !== 'failed') || now - beat >= HEARTBEAT_MS) {
                const estOne = model.sessionEst(s.shape, p?.iterMs ?? {});
                log(
                    `   ${s.id} ${progressText(p)} · ${dur(now - runStart)}/${estText(estOne)} · ${planText()} · ${etaText()}`,
                );
                beat = now;
            }
            key = k;
            // a session queued for the machine has not started: its clock starts when it gets it
            const queuedMs = p
                ? p.stage === 'queued' && p.queue?.since
                    ? Date.now() - Date.parse(p.queue.since)
                    : (p.queueMs ?? 0)
                : 0;
            const l = model.leftEst(s.shape, p, runStart + queuedMs);
            curStatus.current = {
                ...p,
                id: s.id,
                pass: s.pass,
                side: s.side,
                ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
                startedAt: e.startedAt ?? null,
                estMs: e.estMs ?? null,
                estRough: Boolean(e.estRough),
                leftMs: l ? l.ms : null,
                log: logFile,
            };
            saveStatus();
        };
        const timer = setInterval(tick, 1000);
        const code = await done;
        clearInterval(timer);
        curStatus.current = null;

        return code;
    };
    /** Why an attempt failed, from its progress snapshot, its record or its log's last lines. */
    const failureOf = (
        s: SessionItem,
        code: number | NodeJS.Signals | null,
        logFile: string,
    ): { error: string; failure: SessionFailure | null; reason: string | null } => {
        const fin = tryReadJsonFile(SessionProgressSchema, s.progress);
        const rec = tryReadJsonFile(SessionRecordSchema, s.out);
        const lines = exists(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
        const f = fin?.failure ?? rec?.failure ?? null;
        const timeout = code === PHASE_TIMEOUT_EXIT || f?.kind === 'phase-timeout';
        const error =
            s.stopped || fin?.error || rec?.error || lines.slice(-3).join(' / ').slice(0, 400) || `exit ${code ?? '?'}`;
        const reason = s.stopped
            ? s.stopped
            : timeout
              ? f?.phase
                  ? `${f.phase} > ${dur(f.ms)}${f.detail ? ` (${f.detail})` : ''}`
                  : error.slice(0, 160)
              : null;

        return {
            error: error.slice(0, 500),
            failure: s.stopped ? { kind: 'first-iteration' } : timeout ? { ...f, kind: 'phase-timeout' } : null,
            reason,
        };
    };

    saveStatus();
    for (const s of todo) {
        const e = entry(s);
        if (e.state === 'not-run') continue;
        if (state(s) === 'stale') log(`${s.id}: complete but made with other arguments — running it again`);
        if (MAX_LOAD !== null) await waitForLoad(MAX_LOAD);
        let code: number | NodeJS.Signals | null = null;
        for (let attempt = 0; attempt <= RETRIES && code !== 0; attempt++) {
            if (GATED_BY_POWER.includes(s.shape.role)) await waitForPower(s);
            const t0 = Date.now();
            running = { s, t0, p: null };
            const estOne = model.sessionEst(s.shape, ownOf(s));
            const logFile = attemptLog(s);
            e.state = 'running';
            e.startedAt = new Date(t0).toISOString();
            e.estMs = estOne ? estOne.ms : null;
            e.estRough = Boolean(estOne?.rough);
            e.attempt = attempt;
            e.log = logFile;
            log(
                `== [${sessions.indexOf(s) + 1}/${sessions.length}] ${s.pass} · ${s.id} (${s.side}) · k${s.shape.k} · rates ${s.shape.rates.join(',')} · est ${estText(estOne)}${estOne?.rough ? ' (another workload: re-estimated from its first iterations)' : ''} · load ${loadavg()[0] ?? 0}${attempt ? ` · retry ${attempt}/${RETRIES}` : ''} · log ${path.basename(logFile)}`,
            );
            saveStatus();
            code = await watch(s, e, logFile);
            const ms = Date.now() - t0;
            const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
            const iters = lines.filter(l => / #\d+/.test(l)).length;
            const problems = lines.filter(l => l.includes(' PROBLEM ')).length;
            running = null;
            const fin = tryReadJsonFile(SessionProgressSchema, s.progress);
            // discards and gate waits add up over the session's attempts (a retry starts its own counts)
            e.durationMs = ms;
            e.exit = code;
            e.endedAt = new Date().toISOString();
            e.iterations = iters;
            e.discards = (e.discards ?? 0) + (fin?.discards ?? 0);
            e.gateWaitMs = (e.gateWaitMs ?? 0) + (fin?.gateWaitMs ?? 0);
            curStatus.discards = curStatus.sessions.reduce((t, x) => t + (x.discards ?? 0), 0);
            curStatus.gateWaitMs = curStatus.sessions.reduce((t, x) => t + (x.gateWaitMs ?? 0), 0);
            // a deployed preview serving another commit than this side's earlier sessions: develop redeployed
            const moved = code === 0 ? previewMoved(s) : null;
            if (moved) {
                log(
                    `   ${s.id}: ${moved} — stopping the plan: sessions from two deployments cannot pool (aggregate refuses them). Keep one deployment's sessions (move the others out of out/), or pin local builds`,
                );
                e.state = 'failed';
                e.durationMs = Date.now() - t0;
                e.exit = code;
                e.endedAt = new Date().toISOString();
                curStatus.totals.failed += 1;
                curStatus.failed.push(s.id);
                curStatus.state = 'failed';
                curStatus.error = moved;
                saveStatus();
                process.exit(1);
            }
            let fail: { error: string; failure: SessionFailure | null; reason: string | null } | null = null;
            if (code === 0) {
                e.state = 'done';
                curStatus.totals.done += 1;
                curStatus.done += 1;
                curStatus.durationsS.push(Math.round(ms / 1000));
                const wasRough =
                    Boolean(e.estRough) && !firstOfPass(s) && history().filter(h => h.pass === s.base).length === 1;
                model = etaModel(history());
                if (wasRough) {
                    const next = model.sessionEst(s.shape);
                    const rest = todo.filter(x => x.base === s.base && entry(x).state === 'todo').length;
                    if (next && rest)
                        log(
                            `   ${s.pass}: re-estimated from ${s.id} — ${rest} session${rest === 1 ? '' : 's'} left × ${estText(next)} (was ${estText(e.estMs !== null ? { ms: e.estMs, rough: true } : null)} from another workload)`,
                        );
                }
            } else {
                fail = failureOf(s, code, logFile);
                e.attempts.push({
                    attempt,
                    exit: code,
                    error: fail.error,
                    failure: fail.failure,
                    log: path.basename(logFile),
                    endedAt: e.endedAt,
                });
                // a phase timeout or a runaway first iteration would repeat with the same configuration: no retry
                if (attempt === RETRIES || fail.reason) {
                    e.state = 'failed';
                    curStatus.totals.failed += 1;
                    curStatus.failed.push(s.id);
                } else {
                    e.state = 'todo';
                }
            }
            saveStatus();
            const gated =
                e.discards || e.gateWaitMs >= 1000
                    ? ` · ${e.discards} discarded, waited ${dur(e.gateWaitMs)} for performance cores`
                    : '';
            log(
                `   ${s.id} exit ${code ?? '?'} in ${dur(ms)} · ${iters} iterations${problems ? `, ${problems} PROBLEM` : ''}${gated} · ${planText()} · ${etaText()}${fail ? ` — ${fail.error.slice(0, 300)}` : ''}`,
            );
            if (fail?.reason) {
                failPass(s, fail.reason);
                saveStatus();
                break;
            }
            if (e.state === 'todo') log(`   ${s.id}: retry ${attempt + 1}/${RETRIES} next`);
        }
    }
    curStatus.state = curStatus.totals.failed || failedPasses.size ? 'failed' : 'finished';
    curStatus.finished = new Date().toISOString();
    saveStatus();
    // a pass marked failed by an earlier plan whose sessions are all complete now is no longer failed
    const kept = tryReadJsonFile(FailedPassesFileSchema, FAILED_FILE);
    if (kept) {
        const updated = { ...kept };
        for (const b of Object.keys(updated)) {
            const mine = sessions.filter(s => s.base === b);
            if (!failedPasses.has(b) && mine.length && mine.every(isComplete)) delete updated[b];
        }
        writeJsonSafe(FAILED_FILE, updated);
    }
    log(
        `plan finished in ${dur(Date.now() - T0, true)}: ${curStatus.totals.done} run, ${skipped} skipped, ${curStatus.totals.failed} failed${curStatus.failed.length ? ` (${curStatus.failed.join(', ')})` : ''}${curStatus.totals.notRun ? `, ${curStatus.totals.notRun} not run (failed passes)` : ''}${curStatus.powerWaitMs >= 1000 ? ` · waited ${dur(curStatus.powerWaitMs)} for AC power` : ''}`,
    );
    for (const [name, f] of failedPasses)
        log(
            `FAILED pass ${name}: ${f.reason} (${f.session}${f.via ? `, the trial run for its workload` : ''}) — see out/${f.session}.log; change the configuration (a smaller size, a longer --phase-timeout-ms) before running it again`,
        );
    for (const x of curStatus.sessions.filter(y => y.attempts.length))
        for (const a of x.attempts)
            log(`attempt ${x.id} exit ${a.exit ?? '?'}: ${a.error.slice(0, 200)} (out/${a.log})`);
    const printed = [...new Set(sessions.map(s => s.base))];
    log(
        `aggregate --brief (the full tables: node ${path.join(RIG, 'aggregate.ts')} --run=${RUN_ID}; this output is in out/plan.log)`,
    );
    await new Promise<void>(resolve => {
        // summary.json always covers every pass in out/; the console shows this plan's passes, briefly
        const agg = spawn(
            process.execPath,
            [path.join(RIG, 'aggregate.ts'), `--run=${run.dir}`, `--print=${printed.join(',')}`, '--brief'],
            { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        agg.stdout.on('data', (d: Buffer | string) => {
            process.stdout.write(d);
        });
        agg.stderr.on('data', (d: Buffer | string) => {
            process.stderr.write(d);
        });
        agg.on('exit', () => resolve());
    });
    if (curStatus.failed.length || failedPasses.size) process.exitCode = 1;
};

await main().catch((e: unknown) => {
    if (status) {
        status.state = 'failed';
        status.error = errorMessage(e).slice(0, 500);
        saveStatus();
    }
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
});
