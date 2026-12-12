/**
 * Exploration session: one side of a run, seeded exactly as a timing session would be, left open
 * with CDP on 127.0.0.1:9222 so the MCPs can attach:
 *
 *   playwright MCP               (`playwright mcp --cdp-endpoint=http://127.0.0.1:9222`)
 *       browser_snapshot for testids/roles, browser_evaluate / browser_run_code_unsafe to prototype
 *       the scenario's page.js against the live app (window.__H and window.__A are installed)
 *   chrome-devtools-electron MCP (`chrome-devtools-mcp --browserUrl http://127.0.0.1:9222`)
 *       performance_start_trace / performance_analyze_insight, take_heapsnapshot, list_console_messages
 *       — works for a web side too: it attaches to whatever listens on :9222
 *
 *   node open.ts --run=<name|dir> --side=B [--target=web|desktop] [--port=9222|auto] [--headed]
 *        [--no-seed] [--minutes=90] [--cfg.<key>=<value>]
 *
 * Start it with run_in_background and the sandbox off; it prints "READY" and stays up until
 * killed, --minutes pass, or the window is closed. Never take timing numbers from an
 * MCP-attached page: the DevTools MCP enables the V8 debugger, which makes array spreads ~20x
 * slower. Timings come from plan.ts/run.ts only. Only one MCP should drive the page at a time.
 *
 * Parallel runs: port 9222 is the machine's one attach point (the MCPs as configured attach to it
 * only), so the session holds its lease (shared/lock.ts `cdp`) until it closes, and waits for it
 * while another session's app or exploration has it — never on another port its agent's MCP would
 * not reach. --port=auto takes the first free port from 9222 instead (then point the MCP there),
 * --port=<n> that port. The session's pid, port and URL go to <run>/open-<side>.json; the web
 * profile is per run and side. It registers as a user of the clone it serves and, with
 * device=emulator, holds the emulator until it closes (before the port: the lock order; port 9222 is waited for
 * first while holding nothing, and with the emulator held for 5 minutes at most, so the emulator is never held idle
 * for long while another session's app has the port) — it never
 * takes the machine slot, so another run's timing session next to it sees its CPU as load.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { type Held, LEASES, acquire, busyWith, cloneOf, holderText, useClone, waitFree } from '../../../shared/lock.ts';
import { HOLD_WAIT_MS } from '../../../shared/suite-env.ts';
import { type Launched, launch } from './launch.ts';
import {
    RIG,
    home,
    importScenario,
    loadRun,
    log,
    numArg,
    parseArgs,
    recordArg,
    repoRoot,
    resolveScenarioFile,
    sideOf,
    strArg,
    writeJson,
} from './lib.ts';

const USAGE =
    'usage: node open.ts --run=<name|dir> --side=B [--target=web|desktop] [--port=9222|auto] [--headed] [--no-seed] [--minutes=90] [--cfg.<key>=<value>]';

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const run = loadRun(strArg(args['run']));
const side = sideOf(run, strArg(args['side']) ?? 'B');
const repo = repoRoot(strArg(args['repo']) ?? run.repo);
const target = strArg(args['target']) ?? run.target ?? 'web';
const device = run.device || 'synthetic';
const network = run.network || (device === 'synthetic' ? 'none' : 'live');
const RUN_ID = run.id || path.basename(run.dir);
const scenarioFile = resolveScenarioFile(run.dir, run.scenario);
const scenario = await importScenario(scenarioFile);
const cfg: Record<string, unknown> = { ...scenario.cfg, ...run.cfg, ...recordArg(args['cfg']) };
const pageFile = path.resolve(path.dirname(scenarioFile), scenario.page || 'page.js');
const initScript = [
    'window.Playwright = true;',
    `window.__CFG = ${JSON.stringify(cfg)};`,
    `window.__RUN = ${JSON.stringify({ k: 8, rates: [1], iterations: 40, side: side.key, target, device, explore: true })};`,
    fs.readFileSync(path.join(RIG, 'page', 'core.js'), 'utf8'),
    fs.readFileSync(pageFile, 'utf8'),
].join('\n');

const busy = (port: number): Promise<boolean> =>
    new Promise(resolve => {
        const s = net.connect({ port, host: '127.0.0.1' });
        s.once('connect', () => {
            s.destroy();
            resolve(true);
        });
        s.once('error', () => resolve(false));
    });

const cdpInfo = (): { kind: string; run: string; label: string } => ({
    kind: 'explore',
    run: RUN_ID,
    label: `open ${side.key}`,
});
class HeldTooLong extends Error {}
let cdpHeld = false;
/**
 * Port 9222's lease, waited for while another session's app or exploration has it (until `deadline`, then
 * HeldTooLong); held until this process exits.
 */
const holdCdp = async (deadline = Infinity): Promise<void> => {
    let next = 0;
    await acquire('cdp', cdpInfo(), {
        onWait: w => {
            if (Date.now() > deadline) throw new HeldTooLong();
            if (Date.now() < next) return;
            next = Date.now() + 30000;
            log(`waiting for CDP port 9222 · ${holderText(w.holder)} (--port=auto takes the next free port instead)`);
        },
    });
    cdpHeld = true;
};
/**
 * The CDP port: 9222 under its lease (default); with --port=auto 9222 when nobody has it, else the first free one
 * after it; with --port=<n> that one. Returns the port and a mutex to release once the browser listens on it.
 */
const pickPort = async (): Promise<{ port: number; portLock: Held | null }> => {
    const portArg = strArg(args['port']);
    if (portArg === 'auto') {
        // two explorations started together would both find the same port free: pick it and bind it one at a time
        const portLock = await acquire('cdp-port', cdpInfo());
        if (!busyWith('cdp') && !(await busy(9222))) {
            await holdCdp();

            return { port: 9222, portLock };
        }
        for (let p = 9223; p < 9300; p++) if (!(await busy(p))) return { port: p, portLock };
        portLock.release();
        throw new Error('no free port in 9223-9299');
    }
    const p = portArg ? Number(portArg) : 9222;
    if (p === 9222 && !cdpHeld) await holdCdp();
    if (await busy(p))
        throw new Error(
            `127.0.0.1:${p} already answers and no session of these skills holds it (a Chrome with remote debugging?) — stop it, or pass --port=auto to take the next free one`,
        );

    return { port: p, portLock: null };
};

const main = async (): Promise<void> => {
    // the clone this session serves must not be rebuilt underneath it; the emulator is held while it is open
    useClone(cloneOf(target === 'desktop' ? side.desktop : side.web), {
        kind: 'explore',
        run: RUN_ID,
        label: `open ${side.key}`,
    });
    if (device === 'emulator' && run.emulator?.prepare !== false) {
        // Q1: port 9222 waited for while holding nothing, then the emulator, then the port (the lock order), waited for
        // with the emulator held for HOLD_WAIT_MS at most: then the emulator goes back until the port is free again
        const portArg = strArg(args['port']);
        const on9222 = portArg === undefined || Number(portArg) === 9222;
        for (;;) {
            if (on9222) await waitFree(LEASES.cdp, `open:${RUN_ID}:${side.key}:${process.pid}`, log);
            let next = 0;
            const emulator = await acquire(
                'emulator',
                { kind: 'explore', run: RUN_ID, label: `open ${side.key}` },
                {
                    onWait: w => {
                        if (Date.now() < next) return;
                        next = Date.now() + 30000;
                        log(`waiting for the emulator · ${holderText(w.holder)}`);
                    },
                },
            );
            const tenv = await import('./tenv.ts');
            log('emulator', JSON.stringify(await tenv.prepare(run.emulator ?? {})));
            if (!on9222) break;
            try {
                await holdCdp(Date.now() + HOLD_WAIT_MS);
                break;
            } catch (e) {
                if (!(e instanceof HeldTooLong)) throw e;
                emulator.release();
                log(
                    `CDP port 9222 stayed busy for ${Math.round(HOLD_WAIT_MS / 60000)} min: the emulator goes back until it is free`,
                );
            }
        }
    }
    const { port: PORT, portLock } = await pickPort();
    if (PORT !== 9222)
        log(
            `CDP on ${PORT}, not 9222 — the MCPs as configured attach to 9222 only (point them at http://127.0.0.1:${PORT})`,
        );
    let L: Launched;
    try {
        L = await launch(target, {
            repo,
            side,
            initScript,
            headed: Boolean(args['headed']),
            cdpPort: PORT,
            device,
            network,
            tag: `${RUN_ID}-open-${side.key}`,
            userDataDir: path.join(home(), 'profiles', `${RUN_ID}-web-${side.key}`),
            lateInject: true,
            webBase: run.webBase ?? null,
        });
    } finally {
        portLock?.release();
    }
    const { page } = L;
    await L.open();
    await page.waitForFunction(
        'Boolean(window.__A && window.__H && (window.__A.ready ? window.__A.ready() : window.__H.store()))',
        null,
        { timeout: 90000 },
    );
    if (!args['noSeed']) {
        log('seed', JSON.stringify(await page.evaluate('window.__A.seed ? window.__A.seed() : null')));
        await page.waitForFunction(
            'Boolean(window.__A.isReady ? window.__A.isReady() : window.__H.suiteReady())',
            null,
            {
                timeout: 180000,
                polling: 250,
            },
        );
        log(
            'postInit',
            JSON.stringify(await page.evaluate('window.__A.postInit ? window.__A.postInit() : null')).slice(0, 300),
        );
        if (scenario.route) {
            const route = typeof scenario.route === 'string' ? { name: scenario.route } : scenario.route;
            log(
                'route',
                await page.evaluate(
                    `window.__H.goto(${JSON.stringify(route.name)}, ${JSON.stringify(route.params ?? undefined)})`,
                ),
            );
        }
    }
    const info = {
        pid: process.pid,
        port: PORT,
        cdp: `http://127.0.0.1:${PORT}`,
        side: side.key,
        label: side.label,
        target,
        url: page.url(),
        run: run.dir,
        started: new Date().toISOString(),
    };
    const infoFile = path.join(run.dir, `open-${side.key}.json`);
    writeJson(infoFile, info);
    log(`READY ${target} side ${side.key} on ${info.cdp} — ${info.url}`);
    if (L.kind === 'desktop' && L.probesLate())
        log(
            'note: desktop with a fixed CDP port loads before the init script — probes injected after boot, React commit counts are not available in this session',
        );
    log(
        'in the page: window.__H (probes, store, findThunk, goto, runPhase), window.__A (the scenario: seed/postInit/phases/after)',
    );
    let stopping = false;
    const stop = async (why: string): Promise<void> => {
        if (stopping) return;
        stopping = true;
        log('closing:', why);
        await L.close();
        fs.rmSync(infoFile, { force: true });
        process.exit(0);
    };
    const minutes = numArg(args['minutes']) ?? 90;
    process.on('SIGINT', () => {
        void stop('SIGINT');
    });
    process.on('SIGTERM', () => {
        void stop('SIGTERM');
    });
    page.on('close', () => {
        void stop('window closed');
    });
    setTimeout(() => {
        void stop(`${minutes} minutes passed`);
    }, minutes * 60000);
};

await main().catch((e: unknown) => {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
});
