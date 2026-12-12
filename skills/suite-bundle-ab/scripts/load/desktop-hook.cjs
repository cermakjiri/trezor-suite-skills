// @ts-check
/**
 * Preloaded into the desktop app's main process (`electron -r desktop-hook.cjs <app dir> …`, see
 * desktop.ts launchBoot) before the app's own entry runs. It times one launch and writes what it
 * saw to the result file named in the config ($BOOT_AB_CONFIG), then quits the app:
 *
 *   main process: when this hook ran (≈ the main script started), `ready`, the main window's
 *   webContents created, its first navigation;
 *   renderer: the init script (lib.ts initScript, the same instrument as on web) registered as a
 *   session preload before any window exists, so Electron runs it in every new document before the
 *   page's scripts (in the preload world, 999: the DOM and the performance timeline are the page's);
 *   read back from that world once the page showed, plus the navigation timing, paints, file reads
 *   and a few store fields (--expose-store) from the page's world. Registering it over the
 *   webContents' DevTools protocol instead lands ~100 ms after the first navigation started and
 *   misses the first document (for the same reason no CPU throttling is offered: it would not
 *   reach the renderer's start, and the init script's calibration showed none);
 *   processes: Electron's app metrics (creation time and CPU per process) when the page showed.
 *
 * Every timestamp is an epoch in ms (performance.timeOrigin + now in each process), so main and
 * renderer events line up with the launcher's spawn time. The positive control (config.inject)
 * serves file:// through protocol.handle and holds one renderer file for config.inject.ms.
 * Nothing here changes what the app does: no flag of the app is set, no module of it is touched.
 */
'use strict';

/**
 * @typedef {{
 *   result: string;
 *   initScript: string;
 *   timeoutMs: number;
 *   settleMs: number;
 *   inject?: { file: string; ms: number };
 * }} BootHookConfig
 * @typedef {{
 *   pid: number;
 *   type: string;
 *   serviceName?: string;
 *   name?: string;
 *   creationTime: number;
 *   cpu?: { cumulativeCPUUsage?: number };
 * }} ElectronAppMetric
 * @typedef {{
 *   getType: () => string;
 *   isDestroyed: () => boolean;
 *   on: (event: string, listener: (...args: any[]) => void) => void;
 *   executeJavaScript: (code: string) => Promise<any>;
 *   executeJavaScriptInIsolatedWorld: (worldId: number, scripts: { code: string }[]) => Promise<any>;
 * }} ElectronWebContents
 * @typedef {{
 *   on: (event: string, listener: (...args: any[]) => void) => void;
 *   whenReady: () => Promise<void>;
 *   getAppMetrics: () => ElectronAppMetric[];
 *   quit: () => void;
 *   exit: (code: number) => void;
 * }} ElectronApp
 * @typedef {{
 *   handle: (scheme: string, handler: (req: { url: string }) => Promise<unknown>) => void;
 * }} ElectronProtocol
 * @typedef {{ fetch: (req: unknown, opts: { bypassCustomProtocolHandlers: boolean }) => Promise<unknown> }} ElectronNet
 * @typedef {{
 *   defaultSession: {
 *     registerPreloadScript?: (opts: { type: string; id: string; filePath: string }) => void;
 *     getPreloads: () => string[];
 *     setPreloads: (paths: string[]) => void;
 *   };
 * }} ElectronSession
 * @typedef {{
 *   hookStart: number;
 *   spawn: number | null;
 *   pid: number;
 *   events: Record<string, number>;
 *   errors: string[];
 *   injected: number;
 *   initScriptRegistered: number | null;
 *   initScriptMissed: boolean | null;
 *   timedOut: string | null;
 *   collected?: { T?: unknown; missed?: boolean } & Record<string, unknown>;
 *   finishedBy?: string;
 *   navUrl?: string;
 *   processes?: { pid: number; type: string; service: string | null; creationTime: number; cpuS: number | null }[];
 *   mainCpuMs?: number;
 *   transportsSeen?: Record<string, number>;
 * }} BootHookResult
 */

if (/** @type {{ type?: string }} */ (process).type === 'browser' && process.env.BOOT_AB_CONFIG) {
    const fs = require('fs');
    /** @type {{ app: ElectronApp; protocol: ElectronProtocol; net: ElectronNet; session: ElectronSession }} */
    // @ts-expect-error -- 'electron' is resolved inside Electron's runtime
    const { app, protocol, net, session } = require('electron');
    /** @type {BootHookConfig} */
    const cfg = JSON.parse(fs.readFileSync(process.env.BOOT_AB_CONFIG, 'utf8'));
    // the preload world of a context-isolated renderer (Electron's ISOLATED_WORLD_ID)
    const PRELOAD_WORLD = 999;
    const preloadFile = `${cfg.result}.preload.js`;
    fs.writeFileSync(preloadFile, cfg.initScript);
    const epoch = () => performance.timeOrigin + performance.now();
    /** @type {BootHookResult} */
    const R = {
        hookStart: epoch(),
        spawn: Number(process.env.BOOT_AB_SPAWN) || null,
        pid: process.pid,
        events: {},
        errors: [],
        injected: 0,
        initScriptRegistered: null,
        initScriptMissed: null,
        timedOut: null,
    };
    /** @param {string} k */
    const mark = k => {
        if (R.events[k] === undefined) R.events[k] = epoch();
    };
    let written = false;
    const write = () => {
        if (written) return;
        written = true;
        fs.writeFileSync(cfg.result, JSON.stringify(R));
    };
    /** @param {number} ms */
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    app.on('will-finish-launching', () => mark('willFinishLaunching'));
    app.on('ready', () => mark('ready'));
    // registered before the app's own whenReady handlers (this hook ran first), so before its window
    void app.whenReady().then(() => {
        try {
            if (typeof session.defaultSession.registerPreloadScript === 'function') {
                session.defaultSession.registerPreloadScript({
                    type: 'frame',
                    id: 'bundle-ab-boot',
                    filePath: preloadFile,
                });
            } else {
                session.defaultSession.setPreloads([...session.defaultSession.getPreloads(), preloadFile]);
            }
            R.initScriptRegistered = epoch();
        } catch (e) {
            R.errors.push(`preload: ${e instanceof Error ? e.message : String(e)}`);
        }
    });
    if (cfg.inject) {
        const inject = cfg.inject;
        void app.whenReady().then(() => {
            protocol.handle('file', async req => {
                if (inject.ms > 0 && req.url.endsWith(`/${inject.file}`)) {
                    R.injected += 1;
                    await sleep(inject.ms);
                }
                return net.fetch(req, { bypassCustomProtocolHandlers: true });
            });
        });
    }

    // in the preload world, where the init script keeps its record
    const COLLECT_T = `(() => {
      const T = window.__bootAB || null;
      if (T && T.check) T.check();
      return T && { loading: T.loading, bundle: T.bundle, content: T.content, contentTestid: T.contentTestid, contentFrame: T.contentFrame, longtasks: T.longtasks, calibMs: T.calibMs, bundleOpacity: T.bundleOpacity };
    })()`;
    // in the page's world: its store, and the document's timeline
    const COLLECT = `(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const base = location.href.replace(/[^/]*$/, '');
      let store = null;
      try {
        if (window.store) {
          const s = window.store.getState();
          const devices = (s.device && s.device.devices) || [];
          store = {
            lifecycle: ((s.suiteLifecycle && s.suiteLifecycle.lifecycle) || (s.suite && s.suite.lifecycle) || {}).status,
            transports: ((s.suite && s.suite.transport && s.suite.transport.transports) || []).map(t => ({ type: t.type || t.name || null, devices: t.initialDeviceCount ?? null })),
            transportError: (s.suite && s.suite.transport && s.suite.transport.error) || null,
            devices: devices.length,
            connected: devices.filter(d => d.connected).length,
            accounts: s.wallet && s.wallet.accounts ? s.wallet.accounts.length : null,
            route: s.router && s.router.route ? s.router.route.name : null,
          };
        }
      } catch (e) { store = { error: String(e) }; }
      return {
        timeOrigin: performance.timeOrigin,
        marks: performance.getEntriesByType('mark').map(m => [m.name, m.startTime]),
        measures: performance.getEntriesByType('measure').filter(m => m.name.startsWith('suite:')).map(m => [m.name, m.startTime, m.duration]),
        paint: performance.getEntriesByType('paint').map(m => [m.name, m.startTime]),
        nav: nav && { requestStart: nav.requestStart, domInteractive: nav.domInteractive, domContentLoadedEventEnd: nav.domContentLoadedEventEnd, loadEventEnd: nav.loadEventEnd, responseEnd: nav.responseEnd },
        own: performance.getEntriesByType('resource').filter(e => e.name.startsWith(base)).map(e => ({ name: e.name.slice(base.length).split('?')[0], startTime: e.startTime, responseEnd: e.responseEnd, decodedBodySize: e.decodedBodySize })),
        href: location.href,
        heapMiB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null,
        store,
      };
    })()`;
    const READY =
        'window.__bootAB ? (window.__bootAB.content !== null && window.__bootAB.contentFrame !== null) : null';
    const TRANSPORT_TYPES = `(() => {
      const s = window.store && window.store.getState();
      return ((s && s.suite && s.suite.transport && s.suite.transport.transports) || []).map(t => t.type || t.name || null);
    })()`;

    const metrics = () =>
        app.getAppMetrics().map(m => ({
            pid: m.pid,
            type: m.type,
            service: m.serviceName || m.name || null,
            creationTime: m.creationTime,
            cpuS: m.cpu ? (m.cpu.cumulativeCPUUsage ?? null) : null,
        }));

    /**
     * @param {ElectronWebContents} wc
     * @param {string} code
     */
    const inPreloadWorld = (wc, code) => wc.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{ code }]);
    let finishing = false;
    /**
     * @param {ElectronWebContents} wc
     * @param {string} why
     */
    const finish = async (wc, why) => {
        if (written || finishing) return;
        finishing = true;
        /**
         * @template T
         * @param {Promise<T>} p
         * @param {number} ms
         */
        const within = (p, ms) => Promise.race([p, sleep(ms).then(() => undefined)]);
        try {
            R.collected = await within(wc.executeJavaScript(COLLECT), 5000);
            const T = await within(inPreloadWorld(wc, COLLECT_T), 5000);
            if (R.collected) {
                R.collected.T = T || null;
                R.collected.missed = !T;
            }
        } catch (e) {
            R.errors.push(`collect: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!R.collected) R.errors.push('collect: no answer from the page');
        else if (R.collected.missed) R.initScriptMissed = true;
        R.finishedBy = why;
        write();
        app.quit();
    };

    /** @type {ElectronWebContents | null} */
    let mainWc = null;
    app.on('web-contents-created', (_, /** @type {ElectronWebContents} */ wc) => {
        if (mainWc || wc.getType() !== 'window') return;
        mainWc = wc;
        mark('webContentsCreated');
        wc.on('did-start-navigation', (/** @type {{ isMainFrame?: boolean; url?: string }} */ d) => {
            if (d.isMainFrame && !String(d.url).startsWith('about:') && !R.events.navigationStart) {
                R.events.navigationStart = epoch();
                if (typeof d.url === 'string') R.navUrl = d.url;
            }
        });
        wc.on('dom-ready', () => mark('domReady'));
        wc.on('did-finish-load', () => mark('didFinishLoad'));
        wc.on('render-process-gone', (__, /** @type {{ reason?: string }} */ d) =>
            R.errors.push(`renderer gone: ${String(d.reason)}`),
        );
        wc.on('preload-error', (__, _p, /** @type {Error | undefined} */ e) =>
            R.errors.push(`preload error: ${String(e && e.message)}`),
        );

        // poll like the web boots (250 ms); a script waits until the page has loaded
        const poll = async () => {
            while (!written && !finishing) {
                let v = null;
                try {
                    v = await inPreloadWorld(wc, READY);
                } catch {
                    // a navigation in flight
                }
                if (v === true) {
                    R.events.contentSeen = epoch();
                    R.processes = metrics();
                    R.mainCpuMs = (process.cpuUsage().user + process.cpuUsage().system) / 1000;
                    /** During the settle only, outside the timed window: when each transport first shows in the store (one there at the page reads as the page's time). */
                    R.transportsSeen = {};
                    const settleEnd = Date.now() + cfg.settleMs;
                    while (Date.now() < settleEnd) {
                        try {
                            /** @type {string[] | null} */
                            const types = await wc.executeJavaScript(TRANSPORT_TYPES);
                            const at = epoch();
                            for (const t of types || []) if (!(t in R.transportsSeen)) R.transportsSeen[t] = at;
                        } catch {
                            // the page is busy or navigating; try again
                        }
                        await sleep(50);
                    }
                    return finish(wc, 'content');
                }
                await sleep(250);
            }
            return undefined;
        };
        void poll();
    });

    setTimeout(() => {
        R.timedOut = `no page within ${cfg.timeoutMs} ms of the launch`;
        R.processes = R.processes || metrics();
        if (mainWc && !mainWc.isDestroyed()) void finish(mainWc, 'timeout');
        else {
            write();
            app.quit();
        }
    }, cfg.timeoutMs).unref();
    // a quit the app holds up (a module's async cleanup) must not hang the session
    app.on('will-quit', () => {
        write();
        setTimeout(() => app.exit(0), 10000).unref();
    });
}
