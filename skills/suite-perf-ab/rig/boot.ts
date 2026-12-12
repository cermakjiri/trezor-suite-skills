/**
 * Desktop boot timing: each side's Electron started as a fresh process on a warm profile, launches of the sides
 * interleaved, and when each boot milestone happened. run.ts cannot time boot: it starts after `isReady`, and
 * desktop-gate.cjs holds Electron's `ready` until Playwright attaches. Here nothing is in the way: no Playwright, no
 * gate, the app spawned directly with CDP on a free port (never 9222), its window attached paused and let go once the
 * probe is added, so the probe runs at document start (~55 ms before navigation, every side alike).
 *
 *   node boot.ts --run=<id> [--sides=A,B] [--launches=16] [--warmup=1] [--pass=main] [--settle-ms=2500]
 *                 [--gap-ms=1500] [--log-level=info|debug] [--keep-profiles]
 *   node boot.ts --run=<id> --aggregate [--pass=main] [--sides=A,B,C] [--json]
 *
 * The launch is the unit: one Electron process, measured from its spawn. Per launch, in out/boot-<pass>.jsonl:
 *   main log     `Application starting`, `All modules initialized`, `Main window initialized`, `Stopping (app quit)`,
 *                and run.json `boot.logMarks` ({ "<name>": "<regex on the message>" }, e.g. { "btSpawn":
 *                "Path: .*trezor-bluetooth" }): the log lines carry ISO timestamps, written when logged
 *   CDP          the window's page target created
 *   renderer     navigation start (timeOrigin), first (contentful) paint, Suite's User Timing marks suite:init,
 *                suite:ready and suite:interactive, the store exposed, lifecycle `ready`, the loader gone
 *                (`@suite/loading`), each transport registered with its initialDeviceCount, devices, the route
 * Each side has one warm profile ($PERF_AB_HOME/apps/<run>-boot-<side>, wiped when a pass starts unless
 * --keep-profiles): the warm-up launches create it and answer the analytics consent, which holds suite init.
 * Order: every permutation of the sides in turn (ABBA for two). Same switches as launch.ts (`--offline-mode` for a
 * synthetic run), with the run's machine lock held for the whole pass and each side's clone marked in use.
 *
 * A measured launch is invalid, and listed, when it: did not reach lifecycle `ready` or the dashboard, lacked a
 * transport run.json `boot.expectTransports` names, showed the consent screen, did not quit cleanly on SIGTERM
 * (`Stopping (app quit)`, no forced kill) or left trezor-bluetooth, trezord or tor running, ran off AC power, without
 * the machine lock or its clone mark, or failed. A synthetic launch that sees a device, or a transport with
 * initialDeviceCount > 0, is flagged: another bridge answered (tenv's on 21328: set run.json bridgePort).
 *
 * --aggregate (also written to out/boot-<pass>-summary.txt and .json): per milestone and side the median, IQR and
 * min–max of the valid launches of the side's current build (run.json; a pass run again appends), and against the first side the Δ of medians with a 95 % bootstrap interval, the
 * permutation p and whether every launch separates (rig/lib.ts). Durations from renderer navigation start drop most
 * of the noise of the main process's startup. Desktop only; a web cold load is a follow-up.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { electronBinary } from '../../../shared/builds.ts';
import { type Cdp, attach, browserWsUrl, connectCdp, targetsOf } from '../../../shared/cdp.ts';
import { errorMessage } from '../../../shared/errors.ts';
import { LEASES, acquire, holderText, inspectLease, leaseHeldBy, useClone } from '../../../shared/lock.ts';
import { readJsonLines } from '../../../shared/parse.ts';
import {
    bootstrapCI,
    bridgePortMismatch,
    exists,
    finite,
    home,
    list,
    loadRun,
    loadavg,
    log,
    median,
    numArg,
    parseArgs,
    permutationP,
    powerKey,
    powerState,
    quantile,
    separated,
    strArg,
} from './lib.ts';
import {
    type BootLaunchRecord,
    BootLaunchRecordSchema,
    type BootMilestones,
    type BootProbeData,
    BootProbeDataSchema,
    CdpAttachedToTargetSchema,
    CdpEvalValueSchema,
    type RunSide,
} from './schemas.ts';

const USAGE =
    'usage: node boot.ts --run=<id> [--sides=A,B] [--launches=16] [--warmup=1] [--pass=main] [--settle-ms=2500] [--gap-ms=1500] [--log-level=info|debug] [--keep-profiles] | --aggregate [--json]';

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const run = loadRun(strArg(args['run']));
const OUT = path.join(run.dir, 'out');
const PASS = strArg(args['pass']) ?? 'main';
const FILE = path.join(OUT, `boot-${PASS}.jsonl`);
const sideArgs = list(args['sides']);
const SIDES = sideArgs.length ? sideArgs : Object.keys(run.sides);
const BOOT = run.boot ?? {};
const SYNTHETIC = (run.device || 'synthetic') === 'synthetic';
for (const k of SIDES)
    if (!run.sides[k]) throw new Error(`run.json has no side ${k} (${Object.keys(run.sides).join(', ')})`);
const LOG_MARKS: readonly [string, RegExp][] = Object.entries(BOOT.logMarks ?? {}).map(([name, re]) => [
    name,
    new RegExp(re),
]);
const EXPECT = list(BOOT.expectTransports);

// ------------------------------------------------------------------ the milestones
/** [key, label]: what the aggregate shows, in boot order; `x-navStart` is x after renderer navigation start. */
const MILESTONES: readonly (readonly [string, string])[] = [
    ['appStarting', 'main: Application starting'],
    ['modulesInit', 'main: All modules initialized'],
    ['mainWindowInit', 'main: Main window initialized'],
    ['targetCreated', 'window page target created (CDP)'],
    ['navStart', 'renderer navigation start'],
    ['firstPaint', 'first paint'],
    ['fcp', 'first contentful paint'],
    ['storeSeen', 'store exposed'],
    ['markInit', 'suite:init mark'],
    ['ready', "lifecycle 'ready'"],
    ['markReady', 'suite:ready mark'],
    ['loaderGone', 'loader gone (DOM)'],
    ['markInteractive', 'suite:interactive mark'],
    ['ready-navStart', "lifecycle 'ready' after navigation start"],
    ['markReady-navStart', 'suite:ready after navigation start'],
    ['loaderGone-navStart', 'loader gone after navigation start'],
    ['markInteractive-navStart', 'suite:interactive after navigation start'],
];

// Installed at document start of index.html (and evaluated once in case the document is already there).
const PROBE = `(() => {
  if (!/index\\.html/.test(location.href)) return 'not-index';
  if (window.__boot) return 'present';
  const now = () => performance.timeOrigin + performance.now();
  const B = (window.__boot = { installedAt: now(), origin: performance.timeOrigin, readyState: document.readyState,
    t: {}, transports: {}, statuses: [], devices: [], loaderToggles: 0, consent: false, done: false });
  const mark = (k, v) => { if (B.t[k] == null) B.t[k] = v == null ? now() : v; };
  let unsub = null, lastStatus, lastDevSig, loaderPresent = false, mo = null, iv = null;
  const onState = () => {
    const s = window.store.getState();
    const lc = (s.suiteLifecycle && s.suiteLifecycle.lifecycle) || (s.suite && s.suite.lifecycle);
    const st = lc && lc.status;
    if (st !== lastStatus) { lastStatus = st; B.statuses.push([st, now()]); if (st === 'ready') mark('ready'); }
    const tr = s.suite && s.suite.transport && s.suite.transport.transports;
    if (tr) for (const x of tr) { const k = x.type || x.apiType; if (k && !B.transports[k]) B.transports[k] = { at: now(), initialDeviceCount: x.initialDeviceCount ?? null }; }
    const devs = ((s.device && s.device.devices) || []).filter(d => d.connected);
    const sig = devs.map(d => d.type + ':' + ((d.features && d.features.internal_model) || '?')).join(',');
    if (sig !== lastDevSig) { lastDevSig = sig; B.devices.push([devs.length, sig, now()]); }
    if (s.router) B.app = s.router.app;
  };
  const checkDom = () => {
    const present = !!document.querySelector('[data-testid="@suite/loading"]');
    if (present !== loaderPresent) {
      loaderPresent = present; B.loaderToggles += 1;
      if (present) mark('loaderSeen'); else B.t.loaderGone = now();
    }
    if (document.querySelector('[data-testid="@analytics/continue-button"]')) B.consent = true;
    if (!unsub && window.store && window.store.subscribe) { mark('storeSeen'); unsub = window.store.subscribe(onState); onState(); }
  };
  B.marks = () => { for (const e of performance.getEntriesByType('mark')) if (/^suite:/.test(e.name) && B.t[e.name] == null) B.t[e.name] = performance.timeOrigin + e.startTime; };
  B.stop = () => { if (mo) mo.disconnect(); if (iv) clearInterval(iv); if (unsub) unsub(); B.done = true; };
  mo = new MutationObserver(checkDom);
  mo.observe(document, { childList: true, subtree: true });
  iv = setInterval(() => { checkDom(); if (unsub) { clearInterval(iv); iv = null; } }, 5);
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) mark(e.name, performance.timeOrigin + e.startTime); }).observe({ type: 'paint', buffered: true }); } catch (e) { B.paintError = String(e); }
  checkDom();
  return 'installed';
})()`;
// the first launch of a profile asks for analytics consent, which holds suite init: off, and continue
const CONSENT = `(() => {
  const go = document.querySelector('[data-testid="@analytics/continue-button"]');
  if (!go) return 'none';
  const input = document.querySelector('[data-testid="@analytics/toggle-switch"] input');
  if (input && input.checked) input.click();
  go.click();
  return 'clicked';
})()`;
// a log line's colour codes (ESC [ … m)
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const LOGLINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) - (\w+)\(([^)]*)\): (.*)$/;
const HELPERS = /trezor-bluetooth|trezord|(^|\/)tor$/;

/** The value of a milestone in one launch: ms after spawn, or after navigation start for `x-navStart`. */
const numField = (m: BootMilestones, key: string): number | null => {
    const v = m[key];

    return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const valueOf = (m: BootMilestones | undefined, key: string): number | null => {
    if (!m) return null;
    const d = /^(.+)-navStart$/.exec(key);
    if (d?.[1]) {
        const a = numField(m, d[1]);
        const nav = numField(m, 'navStart');

        return a === null || nav === null ? null : a - nav;
    }

    return numField(m, key);
};

// ------------------------------------------------------------------ one launch
const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            if (!addr || typeof addr === 'string') {
                srv.close(() => reject(new Error('net.Server did not bind a TCP port')));

                return;
            }
            const { port } = addr;
            srv.close(() => resolve(port));
        });
    });

interface ProcRow {
    pid: number;
    ppid: number;
    comm: string;
}
const processTable = (): ProcRow[] => {
    try {
        return execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
            .trim()
            .split('\n')
            .map(l => l.trim().split(/\s+/, 3))
            .map(([p, pp, c]) => ({ pid: Number(p), ppid: Number(pp), comm: c ?? '' }));
    } catch {
        return [];
    }
};
const descendants = (pid: number | undefined): ProcRow[] => {
    if (pid === undefined) return [];
    const rows = processTable();
    const out: ProcRow[] = [];
    const walk = (p: number): void => {
        for (const r of rows)
            if (r.ppid === p) {
                out.push(r);
                walk(r.pid);
            }
    };
    walk(pid);

    return out;
};
const alivePid = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};
const userDataOf = (key: string): string =>
    path.join(home(), 'apps', `${run.id || path.basename(run.dir)}-boot-${key}`);

interface BootSide extends RunSide {
    key: string;
    desktop: string;
    electron: string;
}

const sideApp = (key: string): BootSide => {
    const s = run.sides[key];
    if (!s?.desktop || !exists(path.join(s.desktop, 'dist', 'app.js')))
        throw new Error(
            `side ${key}: no desktop build (${s?.desktop ?? 'none'}) — node build.ts --run=${run.id ?? path.basename(run.dir)} --targets=desktop`,
        );
    const electron = s.electron || (s.clone ? electronBinary(s.clone) : null);
    if (!electron || !exists(electron)) throw new Error(`side ${key}: no Electron binary at ${electron ?? 'none'}`);

    return { ...s, key, desktop: s.desktop, electron };
};

/** The Electron of the launch in progress: an interrupted pass quits it (and its helpers) before it exits. */
let active: ChildProcess | null = null;
const launchOnce = async (
    side: BootSide,
    {
        warm,
        index,
        holdsMachine,
        marked,
    }: { warm: boolean; index: number; holdsMachine: () => boolean; marked: () => boolean },
): Promise<BootLaunchRecord> => {
    const port = await freePort();
    const userData = userDataOf(side.key);
    const logLevel = strArg(args['logLevel']);
    const argv = [
        side.desktop,
        `--user-data-dir=${userData}`,
        '--expose-store',
        '--js-flags=--expose-gc',
        '--enable-precise-memory-info',
        '--width=1440',
        '--height=900',
        '--host-resolver-rules=MAP *.sentry.io ~NOTFOUND',
        ...(SYNTHETIC && run.network !== 'live' ? ['--offline-mode'] : []),
        `--remote-debugging-port=${port}`,
        ...(logLevel ? [`--log-level=${logLevel}`] : []),
    ];
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ['PLAYWRIGHT_RUN', 'NODE_ENV', 'ELECTRON_RUN_AS_NODE', 'TEST_BUILD', 'IS_CODESIGN_BUILD'])
        delete env[k];
    const t0 = Date.now();
    const rec: BootLaunchRecord = {
        pass: PASS,
        side: side.key,
        sha: side.buildSha || side.sha || null,
        index,
        warm,
        port,
        loadavg: loadavg(),
        power: powerState(),
        holdsMachine: holdsMachine(),
        marked: marked(),
        lines: [],
        t0,
    };
    const child = spawn(side.electron, argv, { cwd: side.desktop, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid !== undefined) rec.pid = child.pid;
    active = child;
    const exitState: { value: { code: number | null; sig: NodeJS.Signals | null; at: number } | null } = {
        value: null,
    };
    const exitP = new Promise<void>(r => {
        child.once('exit', (code, sig) => {
            exitState.value = { code, sig, at: Date.now() };
            r();
        });
    });
    const buf = { out: '', err: '' };
    const onData =
        (which: 'out' | 'err'): ((d: Buffer | string) => void) =>
        d => {
            buf[which] += typeof d === 'string' ? d : d.toString('utf8');
            for (let i = buf[which].indexOf('\n'); i >= 0; i = buf[which].indexOf('\n')) {
                rec.lines.push([Date.now() - t0, buf[which].slice(0, i).replace(ANSI, '')]);
                buf[which] = buf[which].slice(i + 1);
            }
        };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));
    let cdp: Cdp | null = null;
    // a renderer that hangs never answers CDP: every call is raced against a timeout, and past this the app is killed
    // (its socket closes, so any call still pending rejects)
    const watchdog = setTimeout(() => {
        rec.watchdog = true;
        child.kill('SIGKILL');
    }, 120000);
    const send = (
        method: string,
        params: Record<string, unknown> = {},
        sid?: string,
        ms = 10000,
    ): Promise<Record<string, unknown>> => {
        const client = cdp;
        if (!client) return Promise.reject(new Error('CDP client not connected'));

        return Promise.race([
            client.send(method, params, sid),
            sleep(ms).then(() => {
                throw new Error(`CDP ${method} gave no answer in ${ms / 1000} s`);
            }),
        ]);
    };
    try {
        let ws: string | null = null;
        // the browser endpoint answers before the window exists
        for (let i = 0; !ws && i < 3000 && !exitState.value; i++) {
            ws = await browserWsUrl(port, 200);
            if (!ws) await sleep(5);
        }
        if (!ws) throw new Error('no CDP endpoint');
        const client = await connectCdp(ws);
        cdp = client;
        // every new target is attached paused: the probe is added before the window's first document runs, then the
        // renderer goes on. A page that existed before this is attached unpaused: its probe is late (flagged)
        const pageP = Promise.withResolvers<string>();
        client.on('Target.attachedToTarget', rawParams => {
            void (async () => {
                const parsed = CdpAttachedToTargetSchema.safeParse(rawParams);
                if (!parsed.success) return;
                const p = parsed.data;
                const ti = p.targetInfo;
                const sid = p.sessionId;
                if (ti?.type !== 'page') {
                    await send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});

                    return;
                }
                rec.targetCreated ??= Date.now() - t0;
                if (!p.waitingForDebugger) rec.targetLate = true;
                // sent back to back: a paused renderer answers neither until it runs, and takes them in order, so the
                // script is in place before the first document (as Puppeteer does)
                await Promise.all([
                    send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE }, sid).catch((e: unknown) => {
                        rec.probeError = errorMessage(e);
                    }),
                    send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {}),
                ]);
                pageP.resolve(sid);
            })();
        });
        await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        let sid: string | null = await Promise.race([pageP.promise, sleep(1000).then(() => null)]);
        if (!sid) {
            // a window that was there before the auto-attach and was not attached by it: attached late
            const existing = (await targetsOf(client)).find(x => x.type === 'page');
            if (existing) {
                rec.targetLate = true;
                rec.targetCreated ??= Date.now() - t0;
                sid = await attach(client, existing.targetId);
            } else sid = await Promise.race([pageP.promise, sleep(30000).then(() => null)]);
        }
        if (!sid) throw new Error('no page target in 30 s');
        // installs it now if the document came first (the probe says so: readyState is no longer 'loading')
        await send('Runtime.evaluate', { expression: PROBE }, sid);
        const read = async (): Promise<BootProbeData | 'missing' | null> => {
            const raw = CdpEvalValueSchema.safeParse(
                await send(
                    'Runtime.evaluate',
                    {
                        expression:
                            'window.__boot ? (window.__boot.marks(), JSON.stringify({ ...window.__boot, stop: undefined, marks: undefined })) : (/index\\.html/.test(location.href) ? "missing" : null)',
                        returnByValue: true,
                    },
                    sid,
                ),
            );
            const v = raw.success ? raw.data.result?.value : undefined;
            if (v === 'missing') return 'missing';
            if (typeof v !== 'string' || !v) return null;
            const parsed = BootProbeDataSchema.safeParse(JSON.parse(v));

            return parsed.success ? parsed.data : null;
        };
        let B: BootProbeData | 'missing' | null = null;
        let lastBoot: BootProbeData | null = null;
        let readyAt: number | null = null;
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && !exitState.value) {
            await sleep(100);
            B = await read().catch(() => null);
            if (B === 'missing') {
                // the probe missed the document: injected late, its early milestones lost
                rec.probeLate = true;
                await send('Runtime.evaluate', { expression: PROBE }, sid).catch(() => {});
                continue;
            }
            if (!B) continue;
            const cur = B;
            lastBoot = cur;
            if (cur.readyState !== 'loading') rec.probeLate = true;
            if (warm && !cur.t['ready']) {
                const c = CdpEvalValueSchema.safeParse(
                    await send('Runtime.evaluate', { expression: CONSENT, returnByValue: true }, sid).catch(() => null),
                );
                if (c.success && c.data.result?.value === 'clicked') rec.consentClicked = (rec.consentClicked ?? 0) + 1;
            }
            if (cur.consent && !warm) break;
            if (cur.t['ready'] && cur.t['loaderGone'] && readyAt === null) readyAt = Date.now();
            const have = EXPECT.every(k => Boolean(cur.transports[k]));
            if (readyAt !== null && (have || Date.now() - readyAt > 8000)) break;
        }
        // settle: work after ready finishes and the app idles before it quits
        await sleep(numArg(args['settleMs']) ?? 2500);
        const B2 = await read().catch(() => null);
        rec.boot = B2 && B2 !== 'missing' ? B2 : lastBoot;
        await send('Runtime.evaluate', { expression: 'window.__boot && window.__boot.stop()' }, sid).catch(() => {});
    } catch (e) {
        rec.error = errorMessage(e);
    } finally {
        try {
            cdp?.close();
        } catch {
            // gone with the app
        }
    }
    // on every path: the helpers it started, which must not outlive it
    const kids = descendants(child.pid).map(d => ({ pid: d.pid, comm: path.basename(d.comm) }));
    rec.children = kids;
    // a graceful quit: Electron turns SIGTERM into app.quit() (before-quit: Suite stops its modules)
    const tq = Date.now();
    if (!exitState.value) child.kill('SIGTERM');
    await Promise.race([exitP, sleep(20000)]);
    rec.quitMs = exitState.value && !rec.watchdog ? exitState.value.at - tq : null;
    if (!exitState.value) {
        rec.quitForced = true;
        child.kill('SIGKILL');
        await Promise.race([exitP, sleep(5000)]);
    }
    clearTimeout(watchdog);
    active = null;
    await sleep(300);
    const left = kids.filter(c => HELPERS.test(c.comm) && alivePid(c.pid));
    rec.orphans = left.map(c => c.comm);
    for (const c of left) {
        try {
            process.kill(c.pid, 'SIGKILL');
        } catch {
            // gone meanwhile
        }
    }

    return rec;
};

/** The milestones of one launch, from the main log (ISO timestamps) and the probe (epoch ms), in ms after spawn. */
const milestones = (rec: BootLaunchRecord): BootMilestones => {
    const t0 = rec.t0;
    const parsed: { at: number; top: string; msg: string }[] = [];
    for (const [, line] of rec.lines) {
        const x = LOGLINE.exec(line);
        if (x?.[1] && x[3] !== undefined && x[4] !== undefined)
            parsed.push({ at: Date.parse(x[1]) - t0, top: x[3], msg: x[4] });
    }
    const first = (re: RegExp): number | null => parsed.find(p => re.test(p.msg))?.at ?? null;
    const m: BootMilestones = {
        appStarting: first(/Application starting/),
        modulesInit: first(/All modules initialized/),
        mainWindowInit: first(/Main window initialized/),
        quitModules: first(/Stopping \(app quit\)/),
        targetCreated: rec.targetCreated ?? null,
    };
    for (const [name, re] of LOG_MARKS) m[name] = first(re);
    const B = rec.boot;
    if (B) {
        const rel = (v: number | null | undefined): number | null =>
            v === null || v === undefined ? null : +(v - t0).toFixed(1);
        m.navStart = rel(B.origin);
        m.firstPaint = rel(B.t['first-paint']);
        m.fcp = rel(B.t['first-contentful-paint']);
        m.storeSeen = rel(B.t['storeSeen']);
        m.ready = rel(B.t['ready']);
        m.loaderGone = rel(B.t['loaderGone']);
        m.markInit = rel(B.t['suite:init']);
        m.markReady = rel(B.t['suite:ready']);
        m.markInteractive = rel(B.t['suite:interactive']);
        m.app = B.app ?? null;
        m.consent = Boolean(B.consent);
        m.loaderToggles = B.loaderToggles;
        m.devices = Math.max(0, ...B.devices.map(([n]) => n));
        m.initialDeviceCounts = Object.fromEntries(
            Object.entries(B.transports).map(([k, v]) => [k, v.initialDeviceCount]),
        );
        for (const [k, v] of Object.entries(B.transports)) m[`transport:${k}`] = rel(v.at);
    }

    return m;
};
/** Why a measured launch does not count (empty: it counts), and what it should flag without being dropped. */
const checkLaunch = (
    rec: BootLaunchRecord,
    m: BootMilestones,
    { expect = EXPECT, synthetic = SYNTHETIC }: { expect?: readonly string[]; synthetic?: boolean } = {},
): { invalid: string[]; flags: string[] } => {
    const invalid: string[] = [];
    if (rec.error) invalid.push(`error: ${rec.error}`);
    if (rec.watchdog) invalid.push('hung: killed after 120 s');
    if (m.ready === null || m.ready === undefined) invalid.push('no lifecycle ready');
    if (m.ready !== null && m.ready !== undefined && m.app !== 'dashboard')
        invalid.push(`route ${m.app ?? '?'}, not the dashboard`);
    for (const k of expect) if (numField(m, `transport:${k}`) === null) invalid.push(`no ${k}`);
    if (m.consent) invalid.push('the consent screen showed (the profile is not warm)');
    if (rec.quitForced || m.quitModules === null) invalid.push('no clean quit (Stopping (app quit))');
    if (rec.orphans?.length) invalid.push(`left running: ${rec.orphans.join(', ')}`);
    if (rec.power.source === 'battery') invalid.push('on battery');
    if (rec.power.lowPower) invalid.push('Low Power Mode');
    if (!rec.holdsMachine) invalid.push('the machine lock was not held');
    if (!rec.marked) invalid.push('its clone was not marked in use');
    const flags: string[] = [];
    const devCount = m.devices ?? 0;
    if (
        synthetic &&
        (devCount > 0 || Object.values(m.initialDeviceCounts ?? {}).some(n => typeof n === 'number' && n > 0))
    )
        flags.push(
            `a synthetic launch saw a device (${devCount} connected, ${JSON.stringify(m.initialDeviceCounts ?? {})}): another bridge answers (tenv's on 21328? set run.json bridgePort)`,
        );
    if (rec.probeLate) flags.push('the probe was injected late: its early milestones are missing');

    return { invalid, flags };
};

/** Every permutation of n sides, in a fixed order: round r runs the r-th (mod n!). Two sides: A B, B A, … (ABBA). */
const orders = (n: number): number[][] => {
    const out: number[][] = [];
    const perm = (rest: readonly number[], acc: readonly number[]): void => {
        if (!rest.length) out.push([...acc]);
        for (const [i, x] of rest.entries()) perm([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, x]);
    };
    perm(
        Array.from({ length: n }, (_, i) => i),
        [],
    );
    // A B, B A: the reverse of each order follows it
    if (n === 2) {
        const first = out[0];
        const second = out[1];
        if (first && second) return [first, second];
    }

    return out;
};

// ------------------------------------------------------------------ the aggregate
interface BootSideStats {
    n: number;
    median: number | null;
    p25: number | null;
    p75: number | null;
    min: number | null;
    max: number | null;
}

interface BootDeltaRow {
    side: string;
    vs: string;
    delta: number | null;
    ci: [number, number] | null;
    p: number | null;
    separated: string | null;
}

interface BootAggregateRow {
    key: string;
    label: string;
    sides: Record<string, BootSideStats>;
    deltas: BootDeltaRow[];
}

interface BootSideChecks {
    build: string | null;
    otherBuilds: number;
    launches: number;
    valid: number;
    invalid: Record<string, number>;
    flags: Record<string, number>;
    power: (string | null)[];
    load1: [number, number] | null;
    quitMs: number | null;
    initialDeviceCounts: string[];
}

interface BootAggregate {
    sides: string[];
    rows: BootAggregateRow[];
    checks: Record<string, BootSideChecks>;
}

const fmt = (v: number | null | undefined): string => (v === null || v === undefined ? '–' : String(Math.round(v)));
const aggregate = (
    allRecords: readonly BootLaunchRecord[],
    sides: readonly string[],
    current: Record<string, string | null | undefined> = {},
): BootAggregate => {
    // one build per side: the one run.json names now, else the newest recorded. A pass run again after a re-pin or a
    // rebuild appends launches of another build, which must not pool with these
    const buildOf: Record<string, string | null> = Object.fromEntries(
        sides.map(s => [
            s,
            current[s] ?? allRecords.filter(r => r.side === s).toSorted((a, b) => b.t0 - a.t0)[0]?.sha ?? null,
        ]),
    );
    const otherBuilds: Record<string, number> = Object.fromEntries(
        sides.map(s => [s, allRecords.filter(r => r.side === s && !r.warm && r.sha !== buildOf[s]).length]),
    );
    const records = allRecords.filter(r => sides.includes(r.side) && r.sha === buildOf[r.side]);
    const valid = records.filter(r => !r.warm && !r.invalid?.length);
    const by: Record<string, BootLaunchRecord[]> = Object.fromEntries(
        sides.map(s => [s, valid.filter(r => r.side === s)]),
    );
    const keys = [
        ...MILESTONES.map(([k]) => k),
        ...LOG_MARKS.map(([k]) => k),
        ...[...new Set(valid.flatMap(r => Object.keys(r.m ?? {}).filter(k => k.startsWith('transport:'))))].sort(),
    ];
    const label = (k: string): string =>
        MILESTONES.find(([x]) => x === k)?.[1] ??
        (k.startsWith('transport:') ? `${k.slice(10)} in the store` : `main log: ${k}`);
    const rows: BootAggregateRow[] = [];
    const [ref, ...others] = sides;
    for (const key of keys) {
        const vals: Record<string, number[]> = Object.fromEntries(
            sides.map(s => [s, finite((by[s] ?? []).map(r => valueOf(r.m, key)))]),
        );
        if (sides.every(s => !(vals[s]?.length ?? 0))) continue;
        rows.push({
            key,
            label: label(key),
            sides: Object.fromEntries(
                sides.map(s => {
                    const vs = vals[s] ?? [];

                    return [
                        s,
                        {
                            n: vs.length,
                            median: median(vs),
                            p25: quantile(vs, 0.25),
                            p75: quantile(vs, 0.75),
                            min: vs.length ? Math.min(...vs) : null,
                            max: vs.length ? Math.max(...vs) : null,
                        },
                    ];
                }),
            ),
            deltas: ref
                ? others.map(s => {
                      const a = vals[ref] ?? [];
                      const b = vals[s] ?? [];
                      const ma = median(a);
                      const mb = median(b);
                      const ok = ma !== null && mb !== null;
                      const sep = ok ? separated(a, b) : null;

                      return {
                          side: s,
                          vs: ref,
                          delta: ok ? mb - ma : null,
                          ci: ok ? bootstrapCI(a, b) : null,
                          p: ok ? permutationP(a, b) : null,
                          // lib.ts names the second side B: here it is this one
                          separated: sep ? sep.replace(/^B /, `${s} `) : null,
                      };
                  })
                : [],
        });
    }
    const checks: Record<string, BootSideChecks> = Object.fromEntries(
        sides.map(s => {
            const all = records.filter(r => !r.warm && r.side === s);
            const reasons: Record<string, number> = {};
            for (const r of all) for (const why of r.invalid ?? []) reasons[why] = (reasons[why] ?? 0) + 1;
            const flags: Record<string, number> = {};
            for (const r of all) for (const f of r.flags ?? []) flags[f] = (flags[f] ?? 0) + 1;
            const loads = finite(all.map(r => r.loadavg[0]));

            return [
                s,
                {
                    build: buildOf[s] ?? null,
                    otherBuilds: otherBuilds[s] ?? 0,
                    launches: all.length,
                    valid: (by[s] ?? []).length,
                    invalid: reasons,
                    flags,
                    power: [...new Set(all.map(r => powerKey(r.power)))],
                    load1: loads.length ? [Math.min(...loads), Math.max(...loads)] : null,
                    quitMs: median(all.map(r => r.quitMs)),
                    initialDeviceCounts: [...new Set(all.map(r => JSON.stringify(r.m?.initialDeviceCounts ?? {})))],
                },
            ];
        }),
    );

    return { sides: [...sides], rows, checks };
};
const aggregateText = (A: BootAggregate, pass: string, labels: Record<string, string | undefined> = {}): string => {
    const out = [
        `boot pass ${pass}: ${A.sides.map(s => `${s}${labels[s] ? ` (${labels[s]})` : ''} n=${A.checks[s]?.valid ?? 0}/${A.checks[s]?.launches ?? 0}`).join(', ')}`,
        'ms after spawn (or after navigation start); median [p25–p75] (min–max); Δ vs the first side with a 95 % bootstrap interval, the permutation p and whether every launch separates',
    ];
    for (const r of A.rows) {
        out.push('', `${r.label} (${r.key})`);
        for (const s of A.sides) {
            const v = r.sides[s];
            const validCount = A.checks[s]?.valid ?? 0;
            out.push(
                v?.n
                    ? `  ${s}: ${fmt(v.median)} [${fmt(v.p25)}–${fmt(v.p75)}] (${fmt(v.min)}–${fmt(v.max)})${v.n < validCount ? ` n=${v.n}` : ''}`
                    : `  ${s}: –`,
            );
        }
        for (const d of r.deltas)
            if (d.delta !== null)
                out.push(
                    `  ${d.side}−${d.vs} ${d.delta > 0 ? '+' : ''}${fmt(d.delta)} CI[${fmt(d.ci?.[0])}, ${fmt(d.ci?.[1])}] p=${d.p ?? '–'} ${d.separated ?? ''}`,
                );
    }
    out.push('', 'checks');
    for (const s of A.sides) {
        const c = A.checks[s];
        if (!c) continue;
        out.push(
            `  ${s}: ${(c.build ?? 'null').slice(0, 10)} ${c.valid}/${c.launches} valid${c.otherBuilds ? ` (${c.otherBuilds} launches of another build left out)` : ''}${
                Object.keys(c.invalid).length
                    ? ` · invalid: ${Object.entries(c.invalid)
                          .map(([w, n]) => `${w} ×${n}`)
                          .join('; ')}`
                    : ''
            }${
                Object.keys(c.flags).length
                    ? ` · FLAGGED: ${Object.entries(c.flags)
                          .map(([w, n]) => `${w} ×${n}`)
                          .join('; ')}`
                    : ''
            } · power ${c.power.map(p => p ?? '–').join(',')} · load1 ${c.load1 ? c.load1.join('–') : '–'} · quit ${fmt(c.quitMs)} ms · initialDeviceCount ${c.initialDeviceCounts.join(' ')}`,
        );
    }

    return out.join('\n');
};

// ------------------------------------------------------------------ main
const readRecords = (): BootLaunchRecord[] => readJsonLines(BootLaunchRecordSchema, FILE);

if (args['aggregate']) {
    const recs = readRecords();
    if (!recs.length) throw new Error(`no launches in ${FILE}`);
    const sides = sideArgs.length ? sideArgs : [...new Set(recs.map(r => r.side))];
    const A = aggregate(
        recs,
        sides,
        Object.fromEntries(sides.map(s => [s, run.sides[s]?.buildSha || run.sides[s]?.sha || null])),
    );
    const text = aggregateText(A, PASS, Object.fromEntries(sides.map(s => [s, run.sides[s]?.label])));
    fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.txt`), `${text}\n`);
    fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.json`), `${JSON.stringify(A, null, 1)}\n`);
    console.log(args['json'] ? JSON.stringify(A, null, 1) : text);
    process.exit(0);
}

if ((run.target || 'web') !== 'desktop' && !(run.target ?? '').includes('desktop'))
    throw new Error(
        `boot.ts times desktop boots: run.json target is ${run.target ?? 'web'} (a web cold load is a follow-up)`,
    );
if (!SYNTHETIC)
    throw new Error(
        `boot.ts times synthetic boots (no device): run.json device is ${run.device ?? 'unknown'}. A device boot needs the emulator lease and a prepared emulator per pass — a follow-up`,
    );
const sides = SIDES.map(sideApp);
const offPort = bridgePortMismatch(run, SIDES);
if (offPort.length)
    throw new Error(
        `sides built with another bridge port than run.json's ${run.bridgePort || '21328 (no bridgePort)'}: ${offPort.join(', ')} — node build.ts --run=${run.id ?? path.basename(run.dir)} --targets=desktop`,
    );
const N = numArg(args['launches']) ?? 16;
const WARMUP = numArg(args['warmup']) ?? 1;
if (!(N >= 1) || !(WARMUP >= 1))
    throw new Error('--launches and --warmup are at least 1 (the warm-up answers the consent screen)');
if (!run.bridgePort) {
    const r = spawnSync('lsof', ['-nP', '-iTCP:21328', '-sTCP:LISTEN', '-Fc'], { encoding: 'utf8' });
    if (r.stdout.trim())
        throw new Error(
            `${/^c(.+)/m.exec(r.stdout)?.[1] || 'a process'} answers on :21328: a synthetic desktop boot would use that bridge (and see its emulator). Set run.json "bridgePort": 21338 and build again, or stop tenv when no other session needs it`,
        );
}
fs.mkdirSync(OUT, { recursive: true });
const RUN_ID = run.id || path.basename(run.dir);
log(
    `boot ${RUN_ID} · pass ${PASS} · ${sides.map(s => `${s.key} ${(s.buildSha || s.sha || '').slice(0, 10)}`).join(', ')} · ${N} launches each + ${WARMUP} warm-up · ${FILE}`,
);
const held = await acquire(
    'machine',
    { kind: 'boot', label: `desktop boot launches (${PASS})`, run: RUN_ID },
    { onWait: w => log(`[lock] waiting for the machine: ${holderText(w.holder)}`) },
);
const holdsMachine = (): boolean => {
    const s = inspectLease(LEASES.machine.path());
    // its own lease, or a parent's it runs inside (PERF_HEAVY_KEY passed down)
    return (
        s.state === 'held' &&
        (s.owner?.pid === process.pid ||
            (Boolean(process.env.PERF_HEAVY_KEY) &&
                leaseHeldBy(LEASES.machine.path(), process.env.PERF_HEAVY_KEY ?? '')))
    );
};
const unmark = sides.map(s => useClone(s.clone ?? null, { kind: 'boot', run: RUN_ID, label: `boot ${PASS}` }));
const markedOf =
    (s: BootSide): (() => boolean) =>
    () =>
        !s.clone || exists(path.join(s.clone, '.perf-ab-users', `${process.pid}.json`));
log(`machine lock held (waited ${held.waitedMs} ms)`);
const out = fs.createWriteStream(FILE, { flags: 'a' });
// stopped from outside (Ctrl-C, a kill, a parent's SIGTERM): the app in flight and its helpers must not outlive the
// pass, or they keep its bridge port and Bluetooth helper on the shared machine
for (const [sig, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
] as const)
    process.once(sig, () => {
        log(`boot interrupted by ${sig}${active ? ': quitting the app in flight' : ''}`);
        const app = active;
        const kids = app ? descendants(app.pid).filter(k => HELPERS.test(path.basename(k.comm))) : [];
        try {
            app?.kill('SIGTERM');
        } catch {
            // gone
        }
        setTimeout(() => {
            for (const p of [app?.pid, ...kids.map(k => k.pid)].filter((x): x is number => typeof x === 'number'))
                try {
                    process.kill(p, 'SIGKILL');
                } catch {
                    // gone
                }
            out.end();
            for (const f of unmark) f();
            held.release();
            process.exit(code);
        }, 3000);
    });
const ORDERS = orders(sides.length);
const once = async (side: BootSide, opts: { warm: boolean; index: number }): Promise<void> => {
    const rec = await launchOnce(side, { ...opts, holdsMachine, marked: markedOf(side) });
    const m = milestones(rec);
    rec.m = m;
    if (!rec.warm) {
        const checked = checkLaunch(rec, m);
        rec.invalid = checked.invalid;
        rec.flags = checked.flags;
    }
    out.write(`${JSON.stringify(rec)}\n`);
    log(
        `${rec.warm ? 'warm' : `#${rec.index}`} ${side.key}: navStart ${fmt(m.navStart)} ready ${fmt(m.ready)} suite:ready ${fmt(m.markReady)} loaderGone ${fmt(m.loaderGone)} quit ${fmt(rec.quitMs)}${rec.consentClicked ? ' (consent answered)' : ''}${rec.invalid?.length ? ` INVALID: ${rec.invalid.join('; ')}` : ''}${rec.flags?.length ? ` FLAG: ${rec.flags.join('; ')}` : ''}`,
    );
    await sleep(numArg(args['gapMs']) ?? 1500);
};
try {
    if (!args['keepProfiles']) for (const s of sides) fs.rmSync(userDataOf(s.key), { recursive: true, force: true });
    for (let w = 0; w < WARMUP; w++)
        for (const i of ORDERS[w % ORDERS.length] ?? []) {
            const side = sides[i];
            if (side) await once(side, { warm: true, index: w });
        }
    for (let r = 0; r < N; r++)
        for (const i of ORDERS[r % ORDERS.length] ?? []) {
            const side = sides[i];
            if (side) await once(side, { warm: false, index: r });
        }
} finally {
    out.end();
    for (const f of unmark) f();
    held.release();
    log('machine lock released');
}
const A = aggregate(readRecords(), SIDES, Object.fromEntries(sides.map(s => [s.key, s.buildSha || s.sha || null])));
const text = aggregateText(A, PASS, Object.fromEntries(SIDES.map(s => [s, run.sides[s]?.label])));
fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.txt`), `${text}\n`);
fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.json`), `${JSON.stringify(A, null, 1)}\n`);
console.log(`\n${text}`);
