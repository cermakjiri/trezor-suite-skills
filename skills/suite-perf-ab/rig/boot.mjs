/**
 * Desktop boot timing: each side's Electron started as a fresh process on a warm profile, launches of the sides
 * interleaved, and when each boot milestone happened. run.mjs cannot time boot: it starts after `isReady`, and
 * desktop-gate.cjs holds Electron's `ready` until Playwright attaches. Here nothing is in the way: no Playwright, no
 * gate, the app spawned directly with CDP on a free port (never 9222), its window attached paused and let go once the
 * probe is added, so the probe runs at document start (~55 ms before navigation, every side alike).
 *
 *   node boot.mjs --run=<id> [--sides=A,B] [--launches=16] [--warmup=1] [--pass=main] [--settle-ms=2500]
 *                 [--gap-ms=1500] [--log-level=info|debug] [--keep-profiles]
 *   node boot.mjs --run=<id> --aggregate [--pass=main] [--sides=A,B,C] [--json]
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
 * Order: every permutation of the sides in turn (ABBA for two). Same switches as launch.mjs (`--offline-mode` for a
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
 * permutation p and whether every launch separates (rig/lib.mjs). Durations from renderer navigation start drop most
 * of the noise of the main process's startup. Desktop only; a web cold load is a follow-up.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
    parseArgs,
    list,
    loadRun,
    home,
    exists,
    log,
    median,
    finite,
    quantile,
    bootstrapCI,
    permutationP,
    separated,
    powerState,
    powerKey,
    loadavg,
    bridgePortMismatch,
} from './lib.mjs';
import { LEASES, acquire, holderText, inspectLease, leaseHeldBy, useClone } from '../../../shared/lock.ts';
import { attach, browserWsUrl, connectCdp, targetsOf } from '../../../shared/cdp.ts';
import { electronBinary } from '../../../shared/builds.ts';

const args = parseArgs();
const run = loadRun(args.run);
const OUT = path.join(run.dir, 'out');
const PASS = String(args.pass || 'main');
const FILE = path.join(OUT, `boot-${PASS}.jsonl`);
const SIDES = list(args.sides).length ? list(args.sides) : Object.keys(run.sides);
const BOOT = run.boot || {};
const SYNTHETIC = (run.device || 'synthetic') === 'synthetic';
for (const k of SIDES) if (!run.sides[k]) throw new Error(`run.json has no side ${k} (${Object.keys(run.sides)})`);
const LOG_MARKS = Object.entries(BOOT.logMarks || {}).map(([name, re]) => [name, new RegExp(re)]);
const EXPECT = list(BOOT.expectTransports);

// ------------------------------------------------------------------ the milestones
/** [key, label]: what the aggregate shows, in boot order; `x-navStart` is x after renderer navigation start. */
const MILESTONES = [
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
const valueOf = (m, key) => {
    const d = key.match(/^(.+)-navStart$/);
    if (d) return m[d[1]] == null || m.navStart == null ? null : m[d[1]] - m.navStart;

    return m[key] ?? null;
};

// ------------------------------------------------------------------ one launch
const freePort = () =>
    new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
const processTable = () => {
    try {
        return execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
            .trim()
            .split('\n')
            .map(l => l.trim().split(/\s+/, 3))
            .map(([p, pp, c]) => ({ pid: +p, ppid: +pp, comm: c || '' }));
    } catch {
        return [];
    }
};
const descendants = pid => {
    const rows = processTable();
    const out = [];
    const walk = p => {
        for (const r of rows)
            if (r.ppid === p) {
                out.push(r);
                walk(r.pid);
            }
    };
    walk(pid);

    return out;
};
const alivePid = pid => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};
const userDataOf = key => path.join(home(), 'apps', `${run.id || path.basename(run.dir)}-boot-${key}`);
const sideApp = key => {
    const s = run.sides[key];
    if (!s.desktop || !exists(path.join(s.desktop, 'dist', 'app.js')))
        throw new Error(
            `side ${key}: no desktop build (${s.desktop}) — node build.mjs --run=${run.id} --targets=desktop`,
        );
    const electron = s.electron || (s.clone ? electronBinary(s.clone) : null);
    if (!electron || !exists(electron)) throw new Error(`side ${key}: no Electron binary at ${electron}`);

    return { ...s, key, electron };
};

/** The Electron of the launch in progress: an interrupted pass quits it (and its helpers) before it exits. */
let active = null;
const launchOnce = async (side, { warm, index, holdsMachine, marked }) => {
    const port = await freePort();
    const userData = userDataOf(side.key);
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
        ...(args.logLevel ? [`--log-level=${args.logLevel}`] : []),
    ];
    const env = { ...process.env };
    for (const k of ['PLAYWRIGHT_RUN', 'NODE_ENV', 'ELECTRON_RUN_AS_NODE', 'TEST_BUILD', 'IS_CODESIGN_BUILD'])
        delete env[k];
    const rec = {
        pass: PASS,
        side: side.key,
        sha: side.buildSha || side.sha,
        index,
        warm,
        port,
        loadavg: loadavg(),
        power: powerState(),
        holdsMachine: holdsMachine(),
        marked: marked(),
        lines: [],
    };
    const t0 = Date.now();
    rec.t0 = t0;
    const child = spawn(side.electron, argv, { cwd: side.desktop, env, stdio: ['ignore', 'pipe', 'pipe'] });
    rec.pid = child.pid;
    active = child;
    let exited = null;
    const exitP = new Promise(r =>
        child.once('exit', (code, sig) => {
            exited = { code, sig, at: Date.now() };
            r();
        }),
    );
    const buf = { out: '', err: '' };
    const onData = which => d => {
        buf[which] += d.toString();
        for (let i = buf[which].indexOf('\n'); i >= 0; i = buf[which].indexOf('\n')) {
            rec.lines.push([Date.now() - t0, buf[which].slice(0, i).replace(ANSI, '')]);
            buf[which] = buf[which].slice(i + 1);
        }
    };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));
    let cdp = null;
    // a renderer that hangs never answers CDP: every call is raced against a timeout, and past this the app is killed
    // (its socket closes, so any call still pending rejects)
    const watchdog = setTimeout(() => {
        rec.watchdog = true;
        child.kill('SIGKILL');
    }, 120000);
    const send = (method, params = {}, sid, ms = 10000) =>
        Promise.race([
            cdp.send(method, params, sid),
            sleep(ms).then(() => {
                throw new Error(`CDP ${method} gave no answer in ${ms / 1000} s`);
            }),
        ]);
    try {
        let ws = null;
        // the browser endpoint answers before the window exists
        for (let i = 0; !ws && i < 3000 && !exited; i++) {
            ws = await browserWsUrl(port, 200);
            if (!ws) await sleep(5);
        }
        if (!ws) throw new Error('no CDP endpoint');
        cdp = await connectCdp(ws);
        // every new target is attached paused: the probe is added before the window's first document runs, then the
        // renderer goes on. A page that existed before this is attached unpaused: its probe is late (flagged)
        const pageP = Promise.withResolvers();
        cdp.on('Target.attachedToTarget', async p => {
            const ti = p.targetInfo;
            const sid = p.sessionId;
            if (!ti || ti.type !== 'page') {
                await send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});

                return;
            }
            rec.targetCreated ??= Date.now() - t0;
            if (!p.waitingForDebugger) rec.targetLate = true;
            // sent back to back: a paused renderer answers neither until it runs, and takes them in order, so the
            // script is in place before the first document (as Puppeteer does)
            await Promise.all([
                send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE }, sid).catch(e => {
                    rec.probeError = String(e?.message ?? e);
                }),
                send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {}),
            ]);
            pageP.resolve(sid);
        });
        await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        let sid = await Promise.race([pageP.promise, sleep(1000).then(() => null)]);
        if (!sid) {
            // a window that was there before the auto-attach and was not attached by it: attached late
            const existing = (await targetsOf(cdp)).find(x => x.type === 'page');
            if (existing) {
                rec.targetLate = true;
                rec.targetCreated ??= Date.now() - t0;
                sid = await attach(cdp, existing.targetId);
            } else sid = await Promise.race([pageP.promise, sleep(30000).then(() => null)]);
        }
        if (!sid) throw new Error('no page target in 30 s');
        // installs it now if the document came first (the probe says so: readyState is no longer 'loading')
        await send('Runtime.evaluate', { expression: PROBE }, sid);
        const read = async () => {
            const r = await send(
                'Runtime.evaluate',
                {
                    expression:
                        'window.__boot ? (window.__boot.marks(), JSON.stringify({ ...window.__boot, stop: undefined, marks: undefined })) : (/index\\.html/.test(location.href) ? "missing" : null)',
                    returnByValue: true,
                },
                sid,
            );
            const v = r?.result?.value;

            return v === 'missing' ? 'missing' : v ? JSON.parse(v) : null;
        };
        let B = null;
        let readyAt = null;
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && !exited) {
            await sleep(100);
            B = await read().catch(() => null);
            if (B === 'missing') {
                // the probe missed the document: injected late, its early milestones lost
                rec.probeLate = true;
                await send('Runtime.evaluate', { expression: PROBE }, sid).catch(() => {});
                continue;
            }
            if (!B || typeof B !== 'object') continue;
            if (B.readyState !== 'loading') rec.probeLate = true;
            if (warm && !B.t.ready) {
                const c = await send('Runtime.evaluate', { expression: CONSENT, returnByValue: true }, sid).catch(
                    () => null,
                );
                if (c?.result?.value === 'clicked') rec.consentClicked = (rec.consentClicked || 0) + 1;
            }
            if (B.consent && !warm) break;
            if (B.t.ready && B.t.loaderGone && readyAt === null) readyAt = Date.now();
            const have = EXPECT.every(k => B.transports[k]);
            if (readyAt !== null && (have || Date.now() - readyAt > 8000)) break;
        }
        // settle: work after ready finishes and the app idles before it quits
        await sleep(Number(args.settleMs ?? 2500));
        const B2 = await read().catch(() => null);
        rec.boot = B2 && typeof B2 === 'object' ? B2 : B && typeof B === 'object' ? B : null;
        await send('Runtime.evaluate', { expression: 'window.__boot && window.__boot.stop()' }, sid).catch(() => {});
    } catch (e) {
        rec.error = String(e?.message ?? e);
    } finally {
        try {
            cdp?.close();
        } catch {
            // gone with the app
        }
    }
    // on every path: the helpers it started, which must not outlive it
    rec.children = descendants(child.pid).map(d => ({ pid: d.pid, comm: path.basename(d.comm) }));
    // a graceful quit: Electron turns SIGTERM into app.quit() (before-quit: Suite stops its modules)
    const tq = Date.now();
    if (!exited) child.kill('SIGTERM');
    await Promise.race([exitP, sleep(20000)]);
    rec.quitMs = exited && !rec.watchdog ? exited.at - tq : null;
    if (!exited) {
        rec.quitForced = true;
        child.kill('SIGKILL');
        await Promise.race([exitP, sleep(5000)]);
    }
    clearTimeout(watchdog);
    active = null;
    await sleep(300);
    const left = rec.children.filter(c => HELPERS.test(c.comm) && alivePid(c.pid));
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
const milestones = rec => {
    const t0 = rec.t0;
    const parsed = rec.lines
        .map(([, line]) => {
            const x = line.match(LOGLINE);

            return x ? { at: Date.parse(x[1]) - t0, top: x[3], msg: x[4] } : null;
        })
        .filter(Boolean);
    const first = re => parsed.find(p => re.test(p.msg))?.at ?? null;
    const m = {
        appStarting: first(/Application starting/),
        modulesInit: first(/All modules initialized/),
        mainWindowInit: first(/Main window initialized/),
        quitModules: first(/Stopping \(app quit\)/),
        targetCreated: rec.targetCreated ?? null,
    };
    for (const [name, re] of LOG_MARKS) m[name] = first(re);
    const B = rec.boot;
    if (B) {
        const rel = v => (v == null ? null : +(v - t0).toFixed(1));
        Object.assign(m, {
            navStart: rel(B.origin),
            firstPaint: rel(B.t['first-paint']),
            fcp: rel(B.t['first-contentful-paint']),
            storeSeen: rel(B.t.storeSeen),
            ready: rel(B.t.ready),
            loaderGone: rel(B.t.loaderGone),
            markInit: rel(B.t['suite:init']),
            markReady: rel(B.t['suite:ready']),
            markInteractive: rel(B.t['suite:interactive']),
            app: B.app ?? null,
            consent: !!B.consent,
            loaderToggles: B.loaderToggles,
            devices: Math.max(0, ...(B.devices || []).map(([n]) => n)),
            initialDeviceCounts: Object.fromEntries(
                Object.entries(B.transports).map(([k, v]) => [k, v.initialDeviceCount]),
            ),
        });
        for (const [k, v] of Object.entries(B.transports)) m[`transport:${k}`] = rel(v.at);
    }

    return m;
};
/** Why a measured launch does not count (empty: it counts), and what it should flag without being dropped. */
const checkLaunch = (rec, m, { expect = EXPECT, synthetic = SYNTHETIC } = {}) => {
    const invalid = [];
    if (rec.error) invalid.push(`error: ${rec.error}`);
    if (rec.watchdog) invalid.push('hung: killed after 120 s');
    if (m.ready == null) invalid.push('no lifecycle ready');
    if (m.ready != null && m.app !== 'dashboard') invalid.push(`route ${m.app ?? '?'}, not the dashboard`);
    for (const k of expect) if (m[`transport:${k}`] == null) invalid.push(`no ${k}`);
    if (m.consent) invalid.push('the consent screen showed (the profile is not warm)');
    if (rec.quitForced || m.quitModules == null) invalid.push('no clean quit (Stopping (app quit))');
    if (rec.orphans?.length) invalid.push(`left running: ${rec.orphans.join(', ')}`);
    if (rec.power && rec.power.source === 'battery') invalid.push('on battery');
    if (rec.power && rec.power.lowPower) invalid.push('Low Power Mode');
    if (rec.holdsMachine === false) invalid.push('the machine lock was not held');
    if (rec.marked === false) invalid.push('its clone was not marked in use');
    const flags = [];
    if (synthetic && (m.devices > 0 || Object.values(m.initialDeviceCounts || {}).some(n => n > 0)))
        flags.push(
            `a synthetic launch saw a device (${m.devices} connected, ${JSON.stringify(m.initialDeviceCounts)}): another bridge answers (tenv's on 21328? set run.json bridgePort)`,
        );
    if (rec.probeLate) flags.push('the probe was injected late: its early milestones are missing');

    return { invalid, flags };
};

/** Every permutation of n sides, in a fixed order: round r runs the r-th (mod n!). Two sides: A B, B A, … (ABBA). */
const orders = n => {
    const out = [];
    const perm = (rest, acc) => {
        if (!rest.length) out.push(acc);
        for (const [i, x] of rest.entries()) perm([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, x]);
    };
    perm(
        Array.from({ length: n }, (_, i) => i),
        [],
    );
    // A B, B A: the reverse of each order follows it
    return n === 2 ? [out[0], out[1]] : out;
};

// ------------------------------------------------------------------ the aggregate
const fmt = v => (v == null ? '–' : String(Math.round(v)));
const aggregate = (records, sides, current = {}) => {
    // one build per side: the one run.json names now, else the newest recorded. A pass run again after a re-pin or a
    // rebuild appends launches of another build, which must not pool with these
    const buildOf = Object.fromEntries(
        sides.map(s => [s, current[s] || records.filter(r => r.side === s).toSorted((a, b) => b.t0 - a.t0)[0]?.sha]),
    );
    const otherBuilds = Object.fromEntries(
        sides.map(s => [s, records.filter(r => r.side === s && !r.warm && r.sha !== buildOf[s]).length]),
    );
    records = records.filter(r => sides.includes(r.side) && r.sha === buildOf[r.side]);
    const valid = records.filter(r => !r.warm && !r.invalid?.length);
    const by = Object.fromEntries(sides.map(s => [s, valid.filter(r => r.side === s)]));
    const keys = [
        ...MILESTONES.map(([k]) => k),
        ...LOG_MARKS.map(([k]) => k),
        ...[...new Set(valid.flatMap(r => Object.keys(r.m).filter(k => k.startsWith('transport:'))))].sort(),
    ];
    const label = k =>
        MILESTONES.find(([x]) => x === k)?.[1] ??
        (k.startsWith('transport:') ? `${k.slice(10)} in the store` : `main log: ${k}`);
    const rows = [];
    for (const key of keys) {
        const vals = Object.fromEntries(sides.map(s => [s, finite(by[s].map(r => valueOf(r.m, key)))]));
        if (sides.every(s => !vals[s].length)) continue;
        const [ref, ...others] = sides;
        rows.push({
            key,
            label: label(key),
            sides: Object.fromEntries(
                sides.map(s => [
                    s,
                    {
                        n: vals[s].length,
                        median: median(vals[s]),
                        p25: quantile(vals[s], 0.25),
                        p75: quantile(vals[s], 0.75),
                        min: vals[s].length ? Math.min(...vals[s]) : null,
                        max: vals[s].length ? Math.max(...vals[s]) : null,
                    },
                ]),
            ),
            deltas: others.map(s => {
                const a = vals[ref];
                const b = vals[s];
                const ok = a.length && b.length;

                return {
                    side: s,
                    vs: ref,
                    delta: ok ? median(b) - median(a) : null,
                    ci: ok ? bootstrapCI(a, b) : null,
                    p: ok ? permutationP(a, b) : null,
                    // lib.mjs names the second side B: here it is this one
                    separated: ok ? (separated(a, b) || '').replace(/^B /, `${s} `) || null : null,
                };
            }),
        });
    }
    const checks = Object.fromEntries(
        sides.map(s => {
            const all = records.filter(r => !r.warm && r.side === s);
            const reasons = {};
            for (const r of all) for (const why of r.invalid || []) reasons[why] = (reasons[why] || 0) + 1;
            const flags = {};
            for (const r of all) for (const f of r.flags || []) flags[f] = (flags[f] || 0) + 1;

            return [
                s,
                {
                    build: buildOf[s] || null,
                    otherBuilds: otherBuilds[s],
                    launches: all.length,
                    valid: by[s].length,
                    invalid: reasons,
                    flags,
                    power: [...new Set(all.map(r => powerKey(r.power)))],
                    load1: all.length
                        ? [Math.min(...all.map(r => r.loadavg[0])), Math.max(...all.map(r => r.loadavg[0]))]
                        : null,
                    quitMs: median(all.map(r => r.quitMs)),
                    initialDeviceCounts: [...new Set(all.map(r => JSON.stringify(r.m.initialDeviceCounts || {})))],
                },
            ];
        }),
    );

    return { sides, rows, checks };
};
const aggregateText = (A, pass, labels = {}) => {
    const out = [
        `boot pass ${pass}: ${A.sides.map(s => `${s}${labels[s] ? ` (${labels[s]})` : ''} n=${A.checks[s].valid}/${A.checks[s].launches}`).join(', ')}`,
        'ms after spawn (or after navigation start); median [p25–p75] (min–max); Δ vs the first side with a 95 % bootstrap interval, the permutation p and whether every launch separates',
    ];
    for (const r of A.rows) {
        out.push('', `${r.label} (${r.key})`);
        for (const s of A.sides) {
            const v = r.sides[s];
            out.push(
                v.n
                    ? `  ${s}: ${fmt(v.median)} [${fmt(v.p25)}–${fmt(v.p75)}] (${fmt(v.min)}–${fmt(v.max)})${v.n < A.checks[s].valid ? ` n=${v.n}` : ''}`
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
        out.push(
            `  ${s}: ${String(c.build).slice(0, 10)} ${c.valid}/${c.launches} valid${c.otherBuilds ? ` (${c.otherBuilds} launches of another build left out)` : ''}${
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
            } · power ${c.power.join(',')} · load1 ${c.load1 ? c.load1.join('–') : '–'} · quit ${fmt(c.quitMs)} ms · initialDeviceCount ${c.initialDeviceCounts.join(' ')}`,
        );
    }

    return out.join('\n');
};

// ------------------------------------------------------------------ main
const readRecords = () =>
    exists(FILE)
        ? fs
              .readFileSync(FILE, 'utf8')
              .split('\n')
              .filter(Boolean)
              .map(l => JSON.parse(l))
        : [];
if (args.aggregate) {
    const recs = readRecords();
    if (!recs.length) throw new Error(`no launches in ${FILE}`);
    const sides = list(args.sides).length ? list(args.sides) : [...new Set(recs.map(r => r.side))];
    const A = aggregate(
        recs,
        sides,
        Object.fromEntries(sides.map(s => [s, run.sides[s] && (run.sides[s].buildSha || run.sides[s].sha)])),
    );
    const text = aggregateText(A, PASS, Object.fromEntries(sides.map(s => [s, run.sides[s]?.label])));
    fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.txt`), `${text}\n`);
    fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.json`), `${JSON.stringify(A, null, 1)}\n`);
    console.log(args.json ? JSON.stringify(A, null, 1) : text);
    process.exit(0);
}

if ((run.target || 'web') !== 'desktop' && !String(run.target || '').includes('desktop'))
    throw new Error(`boot.mjs times desktop boots: run.json target is ${run.target} (a web cold load is a follow-up)`);
if (!SYNTHETIC)
    throw new Error(
        `boot.mjs times synthetic boots (no device): run.json device is ${run.device}. A device boot needs the emulator lease and a prepared emulator per pass — a follow-up`,
    );
const sides = SIDES.map(sideApp);
const offPort = bridgePortMismatch(run, SIDES);
if (offPort.length)
    throw new Error(
        `sides built with another bridge port than run.json's ${run.bridgePort || '21328 (no bridgePort)'}: ${offPort.join(', ')} — node build.mjs --run=${run.id} --targets=desktop`,
    );
const N = Number(args.launches ?? 16);
const WARMUP = Number(args.warmup ?? 1);
if (!(N >= 1) || !(WARMUP >= 1))
    throw new Error('--launches and --warmup are at least 1 (the warm-up answers the consent screen)');
if (SYNTHETIC && !run.bridgePort) {
    const r = spawnSync('lsof', ['-nP', '-iTCP:21328', '-sTCP:LISTEN', '-Fc'], { encoding: 'utf8' });
    if (r.stdout.trim())
        throw new Error(
            `${(r.stdout.match(/^c(.+)/m) || [])[1] || 'a process'} answers on :21328: a synthetic desktop boot would use that bridge (and see its emulator). Set run.json "bridgePort": 21338 and build again, or stop tenv when no other session needs it`,
        );
}
fs.mkdirSync(OUT, { recursive: true });
const RUN_ID = run.id || path.basename(run.dir);
log(
    `boot ${RUN_ID} · pass ${PASS} · ${sides.map(s => `${s.key} ${String(s.buildSha || s.sha).slice(0, 10)}`).join(', ')} · ${N} launches each + ${WARMUP} warm-up · ${FILE}`,
);
const held = await acquire(
    'machine',
    { kind: 'boot', label: `desktop boot launches (${PASS})`, run: RUN_ID },
    { onWait: w => log(`[lock] waiting for the machine: ${holderText(w.holder)}`) },
);
const holdsMachine = () => {
    const s = inspectLease(LEASES.machine.path());
    // its own lease, or a parent's it runs inside (PERF_HEAVY_KEY passed down)
    return (
        s.state === 'held' &&
        (s.owner?.pid === process.pid ||
            (!!process.env.PERF_HEAVY_KEY && leaseHeldBy(LEASES.machine.path(), process.env.PERF_HEAVY_KEY)))
    );
};
const unmark = sides.map(s => useClone(s.clone, { kind: 'boot', run: RUN_ID, label: `boot ${PASS}` }));
const markedOf = s => () => !s.clone || exists(path.join(s.clone, '.perf-ab-users', `${process.pid}.json`));
log(`machine lock held (waited ${held.waitedMs} ms)`);
const out = fs.createWriteStream(FILE, { flags: 'a' });
// stopped from outside (Ctrl-C, a kill, a parent's SIGTERM): the app in flight and its helpers must not outlive the
// pass, or they keep its bridge port and Bluetooth helper on the shared machine
for (const [sig, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
])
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
            for (const p of [app?.pid, ...kids.map(k => k.pid)].filter(Boolean))
                try {
                    process.kill(p, 'SIGKILL');
                } catch {
                    // gone
                }
            out.end();
            unmark.forEach(f => f());
            held.release();
            process.exit(code);
        }, 3000);
    });
const ORDERS = orders(sides.length);
const once = async (side, opts) => {
    const rec = await launchOnce(side, { ...opts, holdsMachine, marked: markedOf(side) });
    rec.m = milestones(rec);
    if (!rec.warm) Object.assign(rec, checkLaunch(rec, rec.m));
    out.write(`${JSON.stringify(rec)}\n`);
    const m = rec.m;
    log(
        `${rec.warm ? 'warm' : `#${rec.index}`} ${side.key}: navStart ${fmt(m.navStart)} ready ${fmt(m.ready)} suite:ready ${fmt(m.markReady)} loaderGone ${fmt(m.loaderGone)} quit ${fmt(rec.quitMs)}${rec.consentClicked ? ' (consent answered)' : ''}${rec.invalid?.length ? ` INVALID: ${rec.invalid.join('; ')}` : ''}${rec.flags?.length ? ` FLAG: ${rec.flags.join('; ')}` : ''}`,
    );
    await sleep(Number(args.gapMs ?? 1500));
};
try {
    if (!args.keepProfiles) for (const s of sides) fs.rmSync(userDataOf(s.key), { recursive: true, force: true });
    for (let w = 0; w < WARMUP; w++)
        for (const i of ORDERS[w % ORDERS.length]) await once(sides[i], { warm: true, index: w });
    for (let r = 0; r < N; r++)
        for (const i of ORDERS[r % ORDERS.length]) await once(sides[i], { warm: false, index: r });
} finally {
    out.end();
    unmark.forEach(f => f());
    held.release();
    log('machine lock released');
}
const A = aggregate(readRecords(), SIDES, Object.fromEntries(sides.map(s => [s.key, s.buildSha || s.sha])));
const text = aggregateText(A, PASS, Object.fromEntries(SIDES.map(s => [s, run.sides[s].label])));
fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.txt`), `${text}\n`);
fs.writeFileSync(path.join(OUT, `boot-${PASS}-summary.json`), `${JSON.stringify(A, null, 1)}\n`);
console.log(`\n${text}`);
