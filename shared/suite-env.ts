/**
 * suite-env: everything a PR walkthrough needs on this machine, for one WORK dir: cached builds of the PR's sides, an
 * app with the automation tools on, a device and a backend. WORK/work.json keeps the state, so a later session (or
 * the same one after a restart) goes on from it.
 *
 *   suite-env variant <pr> --work W [--target web,desktop] [--rebased] [--profile e2e|plain] [--no-build] [--repo DIR]
 *   suite-env build <rev> [--target web,desktop] [--profile …] [--repo DIR]
 *   suite-env launch <side|rev> --work W --target web|desktop [--device MODEL] [--seed NAME|PHRASE] [--passphrase]
 *                    [--minutes N] [--profile …] [--keep-profile]
 *   suite-env device <MODEL> --work W [--seed …] [--passphrase]      a new device inside a launch's emulator hold
 *   suite-env quit --work W [--target web|desktop]
 *   suite-env backend mock <symbol> --work W [--checkout DIR] [--minutes N] | backend regtest|real|stop|drop|block --work W
 *   suite-env status --work W [--json]
 *   suite-env cleanup [--yes]          the shared cleanup rule (shared/cleanup.ts --auto): what goes and why; --yes
 *                                      removes it. Run it at the end of a task.
 *   suite-env cleanup --session [--yes]   what this agent session added to the shared homes, and what of it goes
 *                                      (shared/cleanup.ts --session); --yes removes that. At the end of a task, before
 *                                      the rule: show it to the user and suggest the removal.
 *
 * WORK is a scratch dir under /private/tmp/claude… (the drivers' rule for their OUT, WORK/app-<target>).
 * Exit codes: 0 ok, 1 failed, 2 usage, 3 the port or a lock is someone else's, 4/5 lock problems (shared/lock.ts).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { errorCode, errorMessage } from './errors.ts';
import { isObj, isStr } from './guards.ts';
import {
    type BuildRecord,
    PROFILES,
    type PrRevisions,
    type Profile,
    type Target,
    build,
    find,
    hasBridgePortSwitch,
    parseProfile,
    parseTargets,
    prRevisions,
    repoOf,
    resolveRev,
} from './builds.ts';
import { attach, browserWsUrl, connectCdp, evaluate, isSuitePage, targetsOf } from './cdp.ts';
import {
    LEASES,
    type Ticket,
    acquireLease,
    cloneOf,
    leaseHeldBy,
    lockStatus,
    markCloneUser,
    releaseLease,
    unmarkCloneUser,
    useClone,
    waitFree,
    withLock,
} from './lock.ts';
import {
    MNEMONICS,
    PORTS,
    TenvError,
    bridgePort,
    connect as tenvConnect,
    prepare,
    profileOf,
    regtest,
    tcpOpen,
    up,
} from './tenv.ts';
import { PrepError, appPackage, nvmrcNode } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);

const CDP_PORT = 9222;
/** A positive whole number from the environment, or the default. */
const envMs = (name: string, dflt: number): number => {
    const v = Number(process.env[name]);

    return Number.isInteger(v) && v > 0 ? v : dflt;
};
/** Q1: how long a later resource is waited for while an earlier one is held. */
export const HOLD_WAIT_MS = envMs('SUITE_ENV_HOLD_WAIT_MS', 5 * 60000);
/** What every page of an app gets before its own scripts: the automation tools' gate (web) and window.store. */
export const GATE_SCRIPT = 'window.automationTools = true; window.Playwright = true;';
const DRIVER: Record<Target, { script: string; verb: string; key: (out: string) => string }> = {
    web: { script: path.join(import.meta.dirname, 'e2e', 'web-e2e.sh'), verb: 'serve', key: out => `web:${out}` },
    desktop: { script: path.join(import.meta.dirname, 'e2e', 'desktop-e2e.sh'), verb: 'run', key: out => `e2e:${out}` },
};

export const isAlive = (pid: number): boolean => {
    // kill(0) would signal this process group and always succeed
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

// ------------------------------------------------------------------ WORK
export interface AppState {
    side: string;
    sha: string;
    clone: string;
    out: string;
    driverPid: number;
    startedAt: string;
    minutes: number;
    url: string | null;
    /** the seed by name ("custom phrase" for a phrase): work.json never holds a phrase */
    device: { model: string; seed: string; passphrase: boolean } | null;
    /** kept off the bridge (a seeded app): no device of another session shows up in it */
    isolated?: boolean;
    /** a desktop app kept off it by its own bridge on this port (the build's --bridge-port switch), not the emulator */
    bridgePort?: number;
    tools: ToolsCheck | null;
}
export interface BackendState {
    kind: 'mock' | 'regtest' | 'real';
    /** none for real: the app's own default backends */
    url?: string;
    symbol?: string;
    pid?: number;
    calls?: string;
    source?: string;
    checkout?: string;
    /** when the mock stops by itself (its --minutes) */
    endsAt?: string;
}
export interface Work {
    v: 1;
    repo: string;
    pr?: PrRevisions;
    sides: Record<string, { sha: string; profile: Profile }>;
    apps: Partial<Record<Target, AppState>>;
    backend?: BackendState;
    /** the last state suite-states applied, with its check (counts only) */
    state?: {
        name: string;
        mode: 'seed' | 'device';
        target: Target;
        appliedAt: string;
        ok: boolean;
        check: { accounts: Record<string, number>; devices: number; selectedDevice: boolean; route: string | null };
    };
    /** pr-e2e-workflow's options and checkpoints: shared/workflow.ts owns and checks it */
    workflow?: unknown;
    /** perf-task-workflow's per-issue state and evidence SHAs: shared/perf-workflow.ts owns and checks it */
    perf?: unknown;
    /** the checkout suite-states reads the states from, once a command of this WORK was given one (--suite) */
    suite?: string;
}

const optional = (v: unknown, is: (x: unknown) => boolean): boolean => v === undefined || is(v);
const isSide = (v: unknown): boolean => isObj(v) && isStr(v.sha) && (v.profile === 'e2e' || v.profile === 'plain');
const isApp = (v: unknown): v is AppState =>
    isObj(v) &&
    isStr(v.side) &&
    isStr(v.sha) &&
    isStr(v.clone) &&
    isStr(v.out) &&
    typeof v.driverPid === 'number' &&
    isStr(v.startedAt) &&
    typeof v.minutes === 'number' &&
    (v.url === null || isStr(v.url)) &&
    (v.device === null || (isObj(v.device) && isStr(v.device.model) && isStr(v.device.seed))) &&
    (v.tools === null || (isObj(v.tools) && Array.isArray(v.tools.tools)));
export const isBackend = (v: unknown): v is BackendState =>
    isObj(v) &&
    (v.kind === 'mock' || v.kind === 'regtest' || v.kind === 'real') &&
    optional(v.url, isStr) &&
    optional(v.pid, x => Number.isInteger(x)) &&
    optional(v.calls, isStr) &&
    optional(v.source, isStr) &&
    optional(v.checkout, isStr) &&
    optional(v.endsAt, isStr);
/** work.json as this suite-env writes it; anything else stops the command instead of being overwritten. */
export const parseWork = (text: string, file: string): Work => {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch (e) {
        throw new PrepError(`${file} is not JSON (${errorMessage(e)}): move it away`, 1);
    }
    const bad = (what: string): never => {
        throw new PrepError(`${file} is not a work.json suite-env wrote (${what}): move it away`, 1);
    };
    if (!isObj(v) || v.v !== 1 || !isStr(v.repo)) return bad('version or repo');
    if (!isObj(v.sides) || !Object.values(v.sides).every(isSide)) return bad('sides');
    if (!isObj(v.apps) || !Object.entries(v.apps).every(([t, a]) => (t === 'web' || t === 'desktop') && isApp(a)))
        return bad('apps');
    if (v.backend !== undefined && !isBackend(v.backend)) return bad('backend');
    if (v.state !== undefined && !(isObj(v.state) && isStr(v.state.name) && isObj(v.state.check))) return bad('state');
    if (v.pr !== undefined && !(isObj(v.pr) && isStr(v.pr.head) && isStr(v.pr.base))) return bad('pr');
    if (!optional(v.suite, isStr)) return bad('suite');

    return v as unknown as Work;
};

/** The drivers take only scratch dirs as OUT; WORK holds the OUTs, so the same rule, for the real path too. */
export const checkWork = (dir: string | undefined): string => {
    if (!dir) throw new PrepError('--work <dir> is required: a scratch dir under /private/tmp/claude…/', 2);
    const scratch = (p: string): boolean => !p.includes('..') && /^\/(private\/)?tmp\/claude[^/]*\/./.test(p);
    const abs = path.resolve(dir);
    if (!scratch(abs)) throw new PrepError(`--work must be a scratch dir under /private/tmp/claude…/, not ${abs}`, 2);
    // a symlink there could lead anywhere
    if (exists(abs) && !scratch(fs.realpathSync(abs)))
        throw new PrepError(`--work ${abs} leads to ${fs.realpathSync(abs)}, outside the scratch dirs`, 2);

    return abs;
};
const workFile = (work: string): string => path.join(work, 'work.json');
export const readWork = (work: string): Work | null =>
    exists(workFile(work)) ? parseWork(fs.readFileSync(workFile(work), 'utf8'), workFile(work)) : null;
/** Read-modify-write, so two commands of one WORK (an app's launch and a backend) keep each other's fields. */
export const updateWork = (work: string, repo: string, fn: (w: Work) => void): Work => {
    fs.mkdirSync(work, { recursive: true });
    const w: Work = readWork(work) ?? { v: 1, repo, sides: {}, apps: {} };
    fn(w);
    const tmp = `${workFile(work)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(w, null, 2)}\n`);
    fs.renameSync(tmp, workFile(work));

    return w;
};

// ------------------------------------------------------------------ resources (Q1)
class HeldTooLong extends Error {}
export interface Take {
    machineKey: string;
    emuKey: string | null;
    /** the key the app will hold port 9222 under (CDP_PORT_KEY); null for work without an app on the port */
    cdpKey: string | null;
    label: string;
    wt: string;
    /**
     * lease (default): the holds outlive this process (an app's launcher keeps them); process: this process holds them,
     * and they are free the moment it is gone (it may hand them on, rebindLease)
     */
    mode?: 'lease' | 'process';
    log?: Log;
    holdWaitMs?: number;
    /** each poll while it waits for one of them: a caller's progress display */
    onWait?: (lock: 'machine' | 'emulator', holder: Partial<Ticket> | null) => void;
}
/**
 * Takes the machine, then the emulator when asked, in the lock order, waiting in line for each. CDP is waited for
 * first while holding nothing (the driver takes it without waiting). The emulator is waited for while the machine is
 * held for at most holdWaitMs; past that the machine goes back and the take starts over once the emulator is free.
 */
export const takeResources = async (o: Take): Promise<void> => {
    const log = o.log ?? say;
    const holdWaitMs = o.holdWaitMs ?? HOLD_WAIT_MS;
    for (;;) {
        if (o.cdpKey) await waitFree(LEASES.cdp, o.cdpKey, log);
        await acquireLease({
            spec: LEASES.machine,
            key: o.machineKey,
            label: o.label,
            mode: o.mode ?? 'lease',
            pid: process.pid,
            wt: o.wt,
            waitingRoom: 'machine',
            log,
            onWait: holder => o.onWait?.('machine', holder),
        });
        if (!o.emuKey) return;
        const deadline = Date.now() + holdWaitMs;
        try {
            await acquireLease({
                spec: LEASES.emulator,
                key: o.emuKey,
                label: o.label,
                mode: o.mode ?? 'lease',
                pid: process.pid,
                wt: o.wt,
                waitingRoom: 'emulator',
                log,
                onWait: holder => {
                    if (Date.now() > deadline) throw new HeldTooLong();
                    o.onWait?.('emulator', holder);
                },
            });

            return;
        } catch (e) {
            releaseLease(LEASES.machine.path(), o.machineKey);
            if (!(e instanceof HeldTooLong)) throw e;
            log(
                `[lock] the emulator stayed busy for ${Math.round(holdWaitMs / 60000)} min: the machine goes back meanwhile`,
            );
            await waitFree(LEASES.emulator, o.emuKey, log);
        }
    }
};
export const releaseResources = (machineKey: string, emuKey: string | null): void => {
    if (emuKey) releaseLease(LEASES.emulator.path(), emuKey);
    releaseLease(LEASES.machine.path(), machineKey);
};

// ------------------------------------------------------------------ device
/** --profile for builds an app is driven in: the automation tools are off in a codesign (release) build. */
const toolsProfile = (v: string | undefined): Profile => {
    const p = parseProfile(v);
    if (PROFILES[p].codesign)
        throw new PrepError(`--profile ${p} is a codesign build, which has no automation tools: e2e or plain`, 2);

    return p;
};
export const resolveSeed = (seed: string | undefined): string => {
    const s = (seed ?? 'mnemonic_all').trim();
    if (s.includes(' ') || MNEMONICS[s]) return s;
    throw new PrepError(`--seed is ${Object.keys(MNEMONICS).join(', ')} or a public test phrase, not "${s}"`, 2);
};
/** What logs and work.json say about a seed: its name, never the words of a phrase. */
export const seedLabel = (seed: string): string => (seed.includes(' ') ? 'custom phrase' : seed);
/** A wiped emulator with the seed and the bridge on; once more when the first start dies (T3W1's first launch does). */
export const setUpDevice = async (
    repo: string,
    model: string,
    seed: string,
    passphrase: boolean,
    log: Log = say,
): Promise<void> => {
    // the image the checkout pins (tenv.ts pinnedImage)
    await up({ profile: profileOf('e2e'), repo, log });
    for (let attempt = 1; ; attempt++) {
        try {
            const r = await prepare({ model, mnemonic: seed, passphrase, label: 'suite-env' });
            // prepare probes the bridge right after starting it, often before it listens
            const bridge = r.bridge === 200 ? 200 : await bridgeStatus();
            log(`device ${String(r.model)} ${String(r.fw)}, seed ${String(r.seed)}, bridge ${String(bridge)}`);

            return;
        } catch (e) {
            if (attempt >= 2) throw e;
            log(`device setup failed (${errorMessage(e)}): once more`);
            await sleep(3000);
        }
    }
};

/** The port a desktop app without a device runs its own bridge on (the --bridge-port switch), off tenv's 21328. */
export const ISOLATED_BRIDGE_PORT = 21338;
/**
 * A switched app proves its port in its main log (`bridge: Starting (Test: No, port: 21338)`): without that line its
 * bridge, and so whatever device another session's emulator shows, could be tenv's.
 */
const checkBridgePort = async (out: string, port: number, log: Log): Promise<void> => {
    const file = path.join(out, 'electron.log');
    for (let i = 0; i < 40; i++) {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        if (new RegExp(`Starting \\(Test: \\w+, port: ${port}\\)`).test(text)) {
            log(`bridge: the app's own on :${port} (--bridge-port), off tenv's :21328`);

            return;
        }
        await sleep(500);
    }
    throw new PrepError(`the app did not log its bridge starting on :${port} (${file}): it may be on tenv's :21328`, 1);
};
/** Web Suite's bridge transport (transport-common BridgeTransport: http://127.0.0.1:21328), by both host names. */
export const BRIDGE_URLS = ['http://127.0.0.1:21328/*', 'http://localhost:21328/*'];
/** The emulator off, the bridge left answering: an app on it finds no device. Without a tenv container: nothing. */
export const stopEmulator = async (log: Log = say): Promise<void> => {
    if (!(await tcpOpen(PORTS.controller))) return;
    const c = await tenvConnect(30000, () => {});
    try {
        await c.request('emulator-stop');
        log('emulator stopped: the app finds no device on the bridge');
    } finally {
        c.close();
    }
};

/** The bridge's /status/ answer once it listens (up to 15 s), as an allowed origin sees it. */
const bridgeStatus = async (): Promise<number | string> => {
    let last: number | string = 'no answer';
    for (let i = 0; i < 30; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${bridgePort()}/status/`, {
                headers: { Origin: 'http://localhost' },
                signal: AbortSignal.timeout(2000),
            });
            if (r.status === 200) return 200;
            last = r.status;
        } catch (e) {
            last = errorMessage(e);
        }
        await sleep(500);
    }

    return last;
};

// ------------------------------------------------------------------ the app
const portFree = (port: number): Promise<boolean> =>
    new Promise(resolve => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        // vite preview binds `localhost` (::1 on macOS): probe the same name
        srv.listen(port, 'localhost', () => srv.close(() => resolve(true)));
    });
/** The web app's port: PERF_WEB_PORT, else the first free one from 8000 (the user's own servers often sit there). */
export const pickWebPort = async (): Promise<number> => {
    const fixed = process.env.PERF_WEB_PORT;
    if (fixed) {
        const port = Number(fixed);
        if (!Number.isInteger(port) || port < 1024 || port > 65535)
            throw new PrepError(`PERF_WEB_PORT is a port from 1024 to 65535, not "${fixed}"`, 2);

        return port;
    }
    for (let port = 8000; port < 8100; port++) if (await portFree(port)) return port;
    throw new PrepError('no free port in 8000-8099 for the web app', 3);
};

export interface ToolsCheck {
    toolsVersion: number | null;
    commit: string | null;
    codesign: boolean | null;
    tools: string[];
    route: string | null;
}
/** Asks the page for the suite tool group (devtoolstooldiscovery) and runs suite.build; null when the gate is off. */
export const TOOLS_PROBE = `(async () => {
    for (let i = 0; i < 120; i++) {
        const groups = [];
        const event = new CustomEvent('devtoolstooldiscovery');
        event.respondWith = group => groups.push(group);
        window.dispatchEvent(event);
        const group = groups.find(g => g && g.name === 'suite');
        if (group) {
            const tools = Object.fromEntries(group.tools.map(t => [t.name, t]));
            const b = tools['suite.build'].execute({});
            const r = tools['suite.ready'].execute({});
            return { toolsVersion: b.toolsVersion ?? null, commit: b.commit ?? null, codesign: b.codesign ?? null,
                tools: group.tools.map(t => t.name), route: r.route ?? null };
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    return null;
})()`;

const isToolsCheck = (v: unknown): v is ToolsCheck =>
    typeof v === 'object' && v !== null && Array.isArray((v as ToolsCheck).tools);

/** Finds the Suite page and probes its automation tools. */
export const checkTools = async (webUrl: string | null, log: Log = say, timeoutMs = 120000): Promise<ToolsCheck> => {
    const ws = await browserWsUrl(CDP_PORT);
    if (!ws) throw new PrepError(`nothing answers CDP on :${CDP_PORT}`, 1);
    const cdp = await connectCdp(ws);
    try {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const page = (await targetsOf(cdp)).find(t => isSuitePage(t, webUrl));
            if (page) {
                const sessionId = await attach(cdp, page.targetId);
                const r = await evaluate(cdp, sessionId, TOOLS_PROBE, 70000);
                if (!isToolsCheck(r))
                    throw new PrepError(
                        'the page answered without the suite tool group: the automation tools gate is off',
                        1,
                    );

                return r;
            }
            if (Date.now() > deadline)
                throw new PrepError(`no Suite page on CDP :${CDP_PORT} after ${timeoutMs / 1000} s`, 1);
            await sleep(1000);
        }
    } finally {
        cdp.close();
        log('checked the automation tools');
    }
};

const appUp = async (webUrl: string | null, out: string): Promise<boolean> => {
    if (!(await browserWsUrl(CDP_PORT))) return false;
    if (webUrl) {
        try {
            return (await fetch(webUrl, { signal: AbortSignal.timeout(3000) })).ok;
        } catch {
            return false;
        }
    }
    const log = path.join(out, 'electron.log');

    return exists(log) && fs.readFileSync(log, 'utf8').includes('Main window initialized');
};

export const spawnDetached = (
    cmd: string,
    argv: string[],
    o: { cwd: string; env: NodeJS.ProcessEnv; logFile: string },
): ChildProcess => {
    const fd = fs.openSync(o.logFile, 'a');
    const child = spawn(cmd, argv, { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    child.unref();

    return child;
};
export const waitExit = (child: ChildProcess): Promise<number> =>
    new Promise(resolve => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once('exit', code => resolve(code ?? 1));
    });

/** The key an app's driver holds port 9222 and the emulator under: that app's own, so quitting another app (the other
 * target of the WORK, or a stale entry) never frees them. */
export const appKey = (out: string): string => `suite-env:${out}`;

/** One launch per WORK and target at a time: <OUT>/launch.pid, made exclusively; a dead launcher's is taken over. */
const claimLaunch = (out: string): (() => void) => {
    const file = path.join(out, 'launch.pid');
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.writeFileSync(file, String(process.pid), { flag: 'wx' });

            return () => {
                if (exists(file) && fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file);
            };
        } catch (e) {
            if (errorCode(e) !== 'EEXIST') throw e;
            const pid = Number(fs.readFileSync(file, 'utf8'));
            if (isAlive(pid)) throw new PrepError(`another launch of this WORK and target runs (pid ${pid})`, 1);
            fs.rmSync(file, { force: true });
        }
    }
    throw new PrepError(`could not claim ${file}`, 1);
};

/** Runs `fn` on SIGINT, SIGTERM or SIGHUP, then exits as the signal would; returns the function that removes it. */
export const onSignals = (fn: () => void): (() => void) => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const handler = (signal: NodeJS.Signals): void => {
        fn();
        process.exit(128 + (os.constants.signals[signal] ?? 1));
    };
    for (const s of signals) process.on(s, handler);

    return () => {
        for (const s of signals) process.off(s, handler);
    };
};

export interface LaunchOptions {
    work: string;
    repo: string;
    ref: string;
    target: Target;
    profile: Profile;
    device: { model: string; seed: string; passphrase: boolean } | null;
    /**
     * Keep the app off the bridge (issue #1 Q3), for a state seeded without a device: web blocks the bridge's URL in
     * the keeper; desktop, whose main process reaches the bridge where CDP cannot block it, runs its own bridge on
     * ISOLATED_BRIDGE_PORT when the build has the --bridge-port switch, else holds the emulator with it stopped.
     */
    isolate?: boolean;
    minutes: number;
    keepProfile: boolean;
    log?: Log;
}

export const launch = async (o: LaunchOptions): Promise<AppState> => {
    const log = o.log ?? say;
    const w = readWork(o.work);
    const running = w?.apps[o.target];
    // an app that quit by itself (its cap, a crash) leaves its entry behind: only a live driver counts
    if (running && isAlive(running.driverPid))
        throw new PrepError(
            `${o.target} already runs for this WORK (suite-env quit --work ${o.work} --target ${o.target})`,
            1,
        );
    const side = w?.sides[o.ref];
    const sha = side?.sha ?? (await resolveRev(o.repo, o.ref, log));
    const record: BuildRecord | null = find(sha, side?.profile ?? o.profile, [o.target]);
    if (!record)
        throw new PrepError(
            `no ${o.target} build of ${sha.slice(0, 10)} (${side?.profile ?? o.profile}): suite-env build ${sha.slice(0, 12)} --target ${o.target}`,
            1,
        );
    const out = path.join(o.work, `app-${o.target}`);
    fs.mkdirSync(out, { recursive: true });
    const releaseClaim = claimLaunch(out);
    const driver = DRIVER[o.target];
    const machineKey = driver.key(out);
    const key = appKey(out);
    // a desktop build with the --bridge-port switch keeps itself off tenv's bridge: no emulator hold needed for that
    const bridgePort =
        o.isolate && o.target === 'desktop' && hasBridgePortSwitch(appPackage(record.clone, 'desktop-app').dir)
            ? ISOLATED_BRIDGE_PORT
            : null;
    const emuKey = o.device || (o.isolate && o.target === 'desktop' && !bridgePort) ? key : null;
    // Until the driver holds them, the machine and the emulator are this process's, taken mode=lease (stale by age
    // only, after 45 min): a kill meanwhile (a tool's timeout, Ctrl-C) frees them here instead.
    let handedOver = false;
    const offSignals = onSignals(() => {
        if (!handedOver) releaseResources(machineKey, emuKey);
        releaseClaim();
    });
    let dropUser = (): void => {};
    try {
        // under the clone's lock: no build of it runs now, and none starts while this process is its user
        dropUser = await withLock(
            `clone-${record.name}`,
            { kind: 'launch', label: `launch ${o.target} of ${record.name}` },
            {},
            () => useClone(record.clone, { kind: 'suite-env launch', work: o.work }),
        );
        const webPort = o.target === 'web' ? await pickWebPort() : null;
        const url = webPort ? `http://localhost:${webPort}/` : null;
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(webPort ? { PERF_WEB_PORT: String(webPort) } : {}),
            CDP_PORT_KEY: key,
            TENV_EMULATOR_KEY: key,
            E2E_APP_MINUTES: String(o.minutes),
            E2E_AUTOMATION_TOOLS: '1',
            ...(bridgePort ? { E2E_BRIDGE_PORT: String(bridgePort) } : {}),
            ...(o.keepProfile ? { PERF_E2E_KEEP_PROFILE: '1' } : {}),
        };
        delete env.PERF_HEAVY_KEY;
        const logFile = path.join(out, 'driver.log');
        const app: AppState = {
            side: side ? o.ref : sha.slice(0, 12),
            sha,
            clone: record.clone,
            out,
            driverPid: 0,
            startedAt: '',
            minutes: o.minutes,
            url,
            device: o.device ? { ...o.device, seed: seedLabel(o.device.seed) } : null,
            ...(o.isolate ? { isolated: true } : {}),
            ...(bridgePort ? { bridgePort } : {}),
            tools: null,
        };
        for (;;) {
            handedOver = false;
            await takeResources({
                machineKey,
                emuKey,
                cdpKey: key,
                label: `suite-env ${o.target} ${record.name}`,
                wt: record.clone,
                log,
            });
            try {
                if (o.device) await setUpDevice(record.clone, o.device.model, o.device.seed, o.device.passphrase, log);
                else if (emuKey) await stopEmulator(log);
            } catch (e) {
                releaseResources(machineKey, emuKey);
                throw e;
            }
            log(`starting the ${o.target} app of ${record.name} (log ${logFile})`);
            // this start's own log: an earlier one's last lines would read as this one's failure
            fs.writeFileSync(logFile, '');
            const child = spawnDetached('bash', [driver.script, driver.verb, out], { cwd: record.clone, env, logFile });
            // the driver re-enters the leases under the same keys and frees them when it exits
            handedOver = true;
            // recorded at once: a launch killed from here on leaves an app `quit` and the next launch know about
            app.driverPid = child.pid ?? 0;
            app.startedAt = new Date().toISOString();
            markCloneUser(record.clone, app.driverPid, { kind: 'suite-env', work: o.work, target: o.target });
            updateWork(o.work, o.repo, ww => {
                ww.apps[o.target] = app;
            });
            const exited = waitExit(child);
            let code: number | null = null;
            const deadline = Date.now() + 10 * 60000;
            while (!(await appUp(url, out))) {
                code = await Promise.race([exited, sleep(2000).then(() => null)]);
                if (code !== null) break;
                if (Date.now() > deadline)
                    throw new PrepError(`the ${o.target} app did not come up in 10 min, see ${logFile}`, 1);
            }
            if (code === null) break;
            // the driver's EXIT trap freed what it took; anything it did not get to is freed here
            releaseResources(machineKey, emuKey);
            updateWork(o.work, o.repo, ww => {
                delete ww.apps[o.target];
            });
            const tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-6).join('\n');
            if (code === 3 && tail.includes('CDP port 9222 is held')) {
                log('another app took CDP port 9222 first: waiting for it while holding nothing, then again');
                continue;
            }
            throw new PrepError(`the ${o.target} driver exited with ${code}:\n${tail}`, code === 3 ? 3 : 1);
        }
        try {
            const keeperLog = path.join(out, 'keeper.log');
            fs.writeFileSync(keeperLog, '');
            spawnDetached(
                process.execPath,
                [
                    path.join(import.meta.dirname, 'app-keeper.ts'),
                    '--out',
                    out,
                    ...(url ? ['--init', GATE_SCRIPT] : []),
                    ...(url && o.isolate ? BRIDGE_URLS.flatMap(u => ['--block', u]) : []),
                    ...(url ? ['--navigate', url] : []),
                ],
                { cwd: o.work, env: process.env, logFile: keeperLog },
            );
            for (let i = 0; !fs.readFileSync(keeperLog, 'utf8').includes('KEEPING'); i++) {
                if (i > 60 || fs.readFileSync(keeperLog, 'utf8').includes('FATAL'))
                    throw new PrepError(`the app keeper did not start, see ${keeperLog}`, 1);
                await sleep(500);
            }
            app.tools = await checkTools(url, log);
            if (bridgePort) await checkBridgePort(out, bridgePort, log);
        } catch (e) {
            log('launch failed: quitting the app it started');
            await quit(o.work, o.target, log).catch((q: unknown) => log(`quit failed too: ${errorMessage(q)}`));
            throw e;
        }
        updateWork(o.work, o.repo, ww => {
            ww.apps[o.target] = app;
        });
        if (app.tools.commit !== sha)
            log(
                `WARNING: the app says it is ${String(app.tools.commit).slice(0, 10)}, the build is ${sha.slice(0, 10)}`,
            );

        return app;
    } catch (e) {
        // a driver that did not come up in time is still this launch's: quit it with everything it holds
        if (handedOver && e instanceof PrepError && /did not come up/.test(e.message))
            await quit(o.work, o.target, log).catch((q: unknown) => log(`quit failed too: ${errorMessage(q)}`));
        throw e;
    } finally {
        offSignals();
        releaseClaim();
        dropUser();
    }
};

export const quit = async (work: string, target: Target, log: Log = say): Promise<void> => {
    const w = readWork(work);
    const app = w?.apps[target];
    const out = app?.out ?? path.join(work, `app-${target}`);
    const cwd = app?.clone ?? (w ? w.repo : process.cwd());
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(app?.url ? { PERF_WEB_PORT: new URL(app.url).port } : {}),
        CDP_PORT_KEY: appKey(out),
        TENV_EMULATOR_KEY: appKey(out),
    };
    const driver = (verb: 'quit' | 'release'): Promise<number> =>
        waitExit(spawn('bash', [DRIVER[target].script, verb, out], { cwd, env, stdio: 'inherit' }));
    let code = await driver('quit');
    // The driver gives the app 15 s to quit. One that takes longer still runs in the driver's process group (spawned
    // detached, so the group is the driver's pid): end the group, then free what its driver held.
    if (code !== 0 && app && isAlive(app.driverPid)) {
        log(`the ${target} app did not quit in time: ending its process group`);
        const group = (signal: NodeJS.Signals): void => {
            try {
                process.kill(-app.driverPid, signal);
            } catch {
                // the group is gone
            }
        };
        group('SIGTERM');
        for (let i = 0; i < 20 && isAlive(app.driverPid); i++) await sleep(500);
        if (isAlive(app.driverPid)) group('SIGKILL');
        await sleep(500);
        code = isAlive(app.driverPid) ? code : await driver('release');
    }
    if (app) unmarkCloneUser(app.clone, app.driverPid);
    if (code !== 0) throw new PrepError(`quit failed (exit ${code}): the app may still run`, 1);
    if (w)
        updateWork(work, w.repo, ww => {
            delete ww.apps[target];
        });
    log(`${target} quit`);
};

// ------------------------------------------------------------------ backends
export const startMock = async (o: {
    work: string;
    repo: string;
    checkout: string;
    symbol: string;
    minutes: number;
    log?: Log;
}): Promise<BackendState> => {
    const log = o.log ?? say;
    const tsx = path.join(o.checkout, 'node_modules', '.bin', 'tsx');
    if (!exists(tsx))
        throw new PrepError(
            `${o.checkout} has no node_modules/.bin/tsx: use a built clone (suite-env build) or install it`,
            2,
        );
    const w = readWork(o.work);
    if (w?.backend?.pid && isAlive(w.backend.pid))
        throw new PrepError(`a backend already runs for this WORK (pid ${w.backend.pid}): backend stop first`, 1);
    const out = path.join(o.work, 'backend');
    fs.rmSync(path.join(out, 'backend.json'), { force: true });
    fs.mkdirSync(out, { recursive: true });
    const node = nvmrcNode(o.checkout, { sameMajor: true });
    const logFile = path.join(out, 'mock.log');
    const child = spawnDetached(
        tsx,
        [
            '--import',
            path.join(import.meta.dirname, 'mock', 'hooks.mjs'),
            path.join(import.meta.dirname, 'mock', 'blockbook.ts'),
            '--checkout',
            o.checkout,
            '--symbol',
            o.symbol,
            '--out',
            out,
            '--minutes',
            String(o.minutes),
        ],
        {
            cwd: o.checkout,
            env: { ...process.env, PATH: `${path.dirname(node.bin)}:${process.env.PATH ?? ''}` },
            logFile,
        },
    );
    const exited = waitExit(child);
    const info = path.join(out, 'backend.json');
    for (let i = 0; !exists(info); i++) {
        const code = await Promise.race([exited, sleep(500).then(() => null)]);
        if (code !== null || i > 240) throw new PrepError(`the mock did not start, see ${logFile}`, 1);
    }
    let b: unknown = null;
    try {
        b = JSON.parse(fs.readFileSync(info, 'utf8'));
    } catch {
        // checked below
    }
    if (!isBackend(b) || b.kind !== 'mock' || !b.url || !b.pid)
        throw new PrepError(`the mock wrote an unexpected ${info}, see ${logFile}`, 1);
    const state: BackendState = {
        ...b,
        checkout: o.checkout,
        endsAt: new Date(Date.now() + o.minutes * 60000).toISOString(),
    };
    updateWork(o.work, o.repo, ww => {
        ww.backend = state;
    });
    // it runs from the clone's node_modules: nobody may remove or rebuild the clone under it
    const clone = cloneOf(o.checkout);
    if (clone) markCloneUser(clone, b.pid, { kind: 'suite-env mock', work: o.work });
    log(`mock ${o.symbol} on ${state.url} (${String(state.source)}), calls in ${String(state.calls)}`);

    return state;
};
/**
 * Has the WORK's mock drop its connections or push a new block (shared/mock/blockbook.ts), and waits for the call
 * line that says it did.
 */
export const mockCommand = (work: string, command: 'drop' | 'block'): Promise<string> =>
    // one command at a time: the mock reads a single command file per signal
    withLock(
        `mock-${createHash('sha256').update(work).digest('hex').slice(0, 16)}`,
        { kind: 'mock', label: command },
        {},
        () => sendMockCommand(work, command),
    );
const sendMockCommand = async (work: string, command: 'drop' | 'block'): Promise<string> => {
    const b = readWork(work)?.backend;
    if (b?.kind !== 'mock' || !b.pid || !isAlive(b.pid) || !b.calls)
        throw new PrepError('no mock runs for this WORK (backend mock <symbol> first)', 2);
    const done = command === 'drop' ? ['(connections dropped)'] : ['(new block)', '(new block refused)'];
    const from = fs.statSync(b.calls).size;
    fs.writeFileSync(path.join(work, 'backend', 'command'), command);
    process.kill(b.pid, 'SIGUSR2');
    for (let i = 0; i < 50; i++) {
        await sleep(100);
        const fd = fs.openSync(b.calls, 'r');
        try {
            const size = fs.fstatSync(fd).size;
            const buf = Buffer.alloc(Math.max(0, size - from));
            fs.readSync(fd, buf, 0, buf.length, from);
            const hit = buf
                .toString('utf8')
                .split('\n')
                .map(l => /"method":"(\([^"]*\))"/.exec(l)?.[1])
                .find(m => m !== undefined && done.includes(m));
            if (hit) return hit;
        } finally {
            fs.closeSync(fd);
        }
    }
    throw new PrepError(
        `the mock did not answer ${command} within 5 s, see ${path.join(work, 'backend', 'mock.log')}`,
        1,
    );
};
export const stopBackend = (work: string, log: Log = say): void => {
    const w = readWork(work);
    const b = w?.backend;
    if (!w || !b) {
        log('no backend runs for this WORK');

        return;
    }
    if (b.kind === 'mock' && b.pid && isAlive(b.pid)) process.kill(b.pid, 'SIGTERM');
    const clone = b.kind === 'mock' && b.pid && typeof b.checkout === 'string' ? cloneOf(b.checkout) : null;
    if (clone && b.pid) unmarkCloneUser(clone, b.pid);
    updateWork(work, w.repo, ww => {
        delete ww.backend;
    });
    log(`${b.kind} backend stopped`);
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: suite-env <command> (see the header of shared/suite-env.ts)
  variant <pr> --work W [--target web,desktop] [--rebased] [--profile e2e|plain] [--no-build] [--repo DIR]
  build <rev> [--target web,desktop] [--profile …] [--repo DIR]
  launch <side|rev> --work W --target web|desktop [--device MODEL] [--seed NAME|PHRASE] [--passphrase] [--minutes N] [--keep-profile]
  device <MODEL> --work W [--seed …] [--passphrase]
  quit --work W [--target web|desktop]
  backend mock <symbol> --work W [--checkout DIR] [--minutes N] | backend regtest|real|stop|drop --work W
  status --work W [--json]
  cleanup [--session] [--yes]`;

const oneTarget = (v: string | undefined): Target => {
    const ts = parseTargets(v);
    const [target] = ts;
    if (!target || ts.length !== 1) throw new PrepError('--target is web or desktop here', 2);

    return target;
};
const minutesOf = (v: string | undefined, dflt: number): number => {
    const n = Number(v ?? dflt);
    if (!Number.isInteger(n) || n < 1 || n > 720) throw new PrepError(`--minutes is 1 to 720, not ${v}`, 2);

    return n;
};

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                target: { type: 'string' },
                profile: { type: 'string' },
                repo: { type: 'string' },
                rebased: { type: 'boolean', default: false },
                'no-build': { type: 'boolean', default: false },
                device: { type: 'string' },
                seed: { type: 'string' },
                passphrase: { type: 'boolean', default: false },
                minutes: { type: 'string' },
                'keep-profile': { type: 'boolean', default: false },
                checkout: { type: 'string' },
                json: { type: 'boolean', default: false },
                yes: { type: 'boolean', default: false },
                session: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg, arg2],
    } = parsed;
    try {
        switch (cmd ?? '') {
            case 'variant': {
                if (!arg || !/^\d+$/.test(arg)) break;
                const work = checkWork(o.work);
                const repo = repoOf(o.repo);
                const profile = toolsProfile(o.profile);
                const targets = parseTargets(o.target ?? 'web,desktop');
                const pr = await prRevisions(repo, Number(arg), { rebased: o.rebased });
                const sides: Record<string, string> = { base: pr.base, pr: pr.head };
                if (pr.rebased) sides.rebased = pr.rebased;
                else if (o.rebased)
                    say(
                        pr.rebaseError
                            ? `no rebased side: ${pr.rebaseError}`
                            : `no rebased side: the PR is not behind ${pr.baseRef}`,
                    );
                updateWork(work, repo, w => {
                    w.pr = pr;
                    for (const [name, sha] of Object.entries(sides)) w.sides[name] = { sha, profile };
                });
                say(
                    `PR ${pr.pr}: ${Object.entries(sides)
                        .map(([n, s]) => `${n} ${s.slice(0, 10)}`)
                        .join(', ')} (${pr.baseRef} is ${pr.behind} commits ahead of base)`,
                );
                if (!o['no-build'])
                    for (const [name, sha] of Object.entries(sides)) {
                        say(`== ${name}`);
                        await build({
                            repo,
                            sha,
                            targets,
                            profile,
                            ...(name === 'rebased' ? { rebased: { head: pr.head, onto: pr.baseTip } } : {}),
                        });
                    }

                return 0;
            }
            case 'build': {
                if (!arg) break;
                const repo = repoOf(o.repo);
                const r = await build({
                    repo,
                    sha: await resolveRev(repo, arg),
                    targets: parseTargets(o.target),
                    profile: toolsProfile(o.profile),
                });
                say(r.clone);

                return 0;
            }
            case 'launch': {
                if (!arg) break;
                const work = checkWork(o.work);
                const w = readWork(work);
                const app = await launch({
                    work,
                    repo: w?.repo ?? repoOf(o.repo),
                    ref: arg,
                    target: oneTarget(o.target),
                    profile: toolsProfile(o.profile),
                    device: o.device ? { model: o.device, seed: resolveSeed(o.seed), passphrase: o.passphrase } : null,
                    minutes: minutesOf(o.minutes, 90),
                    keepProfile: o['keep-profile'],
                });
                const t = app.tools;
                say(
                    `READY ${app.url ?? 'desktop'} · ${app.side} ${app.sha.slice(0, 10)} · automation tools v${String(t?.toolsVersion)} (${t?.tools.length ?? 0} tools) · CDP :${CDP_PORT} · quits by itself in ${app.minutes} min`,
                );

                return 0;
            }
            case 'device': {
                if (!arg) break;
                const work = checkWork(o.work);
                const w = readWork(work);
                // the app that holds the emulator: launched with --device, its driver alive, its key on the lease
                const [target, app] =
                    Object.entries(w?.apps ?? {}).find(
                        ([, a]) =>
                            a.device && isAlive(a.driverPid) && leaseHeldBy(LEASES.emulator.path(), appKey(a.out)),
                    ) ?? [];
                if (!w || !target || !app)
                    throw new PrepError(
                        'no app of this WORK holds the emulator: launch with --device first (a device set up ahead of a launch would hold the emulator while the launch waits)',
                        2,
                    );
                const seed = resolveSeed(o.seed);
                await setUpDevice(app.clone, arg, seed, o.passphrase);
                updateWork(work, w.repo, ww => {
                    const a = ww.apps[target as Target];
                    if (a) a.device = { model: arg, seed: seedLabel(seed), passphrase: o.passphrase };
                });

                return 0;
            }
            case 'quit': {
                const work = checkWork(o.work);
                const w = readWork(work);
                const targets = o.target ? [oneTarget(o.target)] : (Object.keys(w?.apps ?? {}) as Target[]);
                if (!targets.length) say('no app runs for this WORK');
                for (const t of targets) await quit(work, t);

                return 0;
            }
            case 'backend': {
                const work = checkWork(o.work);
                const w = readWork(work);
                const repo = w?.repo ?? repoOf(o.repo);
                if (arg === 'mock' && arg2) {
                    // the PR's checkout by default: a PR's changes to the mock come along
                    const checkout =
                        o.checkout ??
                        (w?.apps.web ?? w?.apps.desktop)?.clone ??
                        (w?.sides.pr ? find(w.sides.pr.sha, w.sides.pr.profile)?.clone : undefined);
                    if (!checkout)
                        throw new PrepError(
                            'which checkout serves the mock? --checkout <dir> (or launch an app, or variant a PR, first)',
                            2,
                        );
                    await startMock({ work, repo, checkout, symbol: arg2, minutes: minutesOf(o.minutes, 180) });

                    return 0;
                }
                if (arg === 'regtest') {
                    await up({ profile: profileOf('e2e'), repo, log: say });
                    const url = await regtest({ profile: profileOf('e2e'), fresh: false, log: say });
                    updateWork(work, repo, ww => {
                        ww.backend = { kind: 'regtest', url };
                    });
                    say(`regtest blockbook on ${url}`);

                    return 0;
                }
                if (arg === 'stop') {
                    stopBackend(work);

                    return 0;
                }
                if (arg === 'drop' || arg === 'block') {
                    const result = await mockCommand(work, arg);
                    say(
                        result === '(connections dropped)'
                            ? 'the mock dropped its connections: the app reconnects'
                            : result === '(new block)'
                              ? 'the mock pushed a new block to the app'
                              : `the mock pushed no block, see ${path.join(work, 'backend', 'mock.log')}`,
                    );

                    return result === '(new block refused)' ? 1 : 0;
                }
                if (arg === 'real') {
                    // the app's own default backends: nothing runs here, only a mock is stopped
                    if (w?.backend?.kind === 'mock') stopBackend(work);
                    updateWork(work, repo, ww => {
                        ww.backend = { kind: 'real' };
                    });
                    say('real backends: the app uses its defaults (counts move with every new block)');

                    return 0;
                }
                break;
            }
            case 'cleanup': {
                const { autoCleanup, sessionCleanup } = await import('./cleanup.ts');
                const repo = o.repo ? repoOf(o.repo) : undefined;
                if (o.session) {
                    const { SESSION_ENV, sessionId } = await import('./session.ts');
                    const session = sessionId();
                    if (!session) throw new PrepError(`no session id: none of ${SESSION_ENV.join(', ')} is set`, 2);
                    await sessionCleanup({ session, yes: o.yes, repo });

                    return 0;
                }
                await autoCleanup({ yes: o.yes, repo });

                return 0;
            }
            case 'status': {
                const work = checkWork(o.work);
                const w = readWork(work);
                const locks = lockStatus();
                if (o.json) {
                    say(JSON.stringify({ work: w, locks }, null, 2));

                    return 0;
                }
                if (!w) say(`nothing in ${work} yet`);
                else {
                    if (w.pr) say(`PR ${w.pr.pr} (${w.pr.baseRef} ${w.pr.behind} ahead of base)`);
                    for (const [n, s] of Object.entries(w.sides))
                        say(
                            `side ${n}: ${s.sha.slice(0, 10)} ${find(s.sha, s.profile) ? `built (${Object.keys(find(s.sha, s.profile)?.targets ?? {}).join(',')})` : 'not built'}`,
                        );
                    for (const [t, a] of Object.entries(w.apps))
                        say(
                            `app ${t}: ${a.side} since ${a.startedAt}, cap ${a.minutes} min, tools v${String(a.tools?.toolsVersion)}${a.device ? `, device ${a.device.model}` : ''}${isAlive(a.driverPid) ? '' : ' (gone: it quit by itself or crashed)'}`,
                        );
                    if (w.backend) say(`backend: ${w.backend.kind}${w.backend.url ? ` ${w.backend.url}` : ''}`);
                }
                for (const [name, holder] of Object.entries(locks))
                    say(`${name}: ${typeof holder === 'string' ? holder : JSON.stringify(holder)}`);

                return 0;
            }
        }
    } catch (e) {
        if (e instanceof PrepError || e instanceof TenvError) {
            console.error(`FATAL: ${e.message}`);

            return e instanceof PrepError ? e.exitCode : 1;
        }
        throw e;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
