/**
 * Prepare a browser profile once; every boot starts from a copy of it.
 *
 *   node prep.mjs --out <ab.sh out dir> [--device [--keep-emulator]] [--label old]
 *                 [--name wallet|consent] [--port 8000] [--host localhost]
 *
 *   --device   the emulator's standard wallet ("all all … all", T3T1) discovered and remembered in
 *              IndexedDB: boots render the dashboard of a remembered wallet, the common
 *              returning-user boot. Needs the suite-perf-ab rig's trezor-user-env (tenv.mjs up) and
 *              holds its `emulator` lock; wipes and re-seeds that emulator, so only when no other
 *              session is using it. The emulator is left running: the default boots never reach
 *              the Bridge (lib.mjs launchArgs), and boots with --device need it as it is.
 *   --keep-emulator   with --device: do not wipe. The emulator is used as it is (started without
 *              a wipe when stopped), whatever wallet it holds. Keeps its device id, which every
 *              device profile prepared against it is bound to.
 *   (default)  consent given, nothing remembered: boots end on the "connect your Trezor" screen.
 *
 * Both: analytics consent given with tracking off, device authenticity/firmware checks off.
 * Prepared against <label>'s release build (default old) on http://localhost:8000; boots must use
 * the same origin (IndexedDB belongs to it). If the change under test migrates storage, prepare
 * one profile per side (--label, --name) and boot each side with its own.
 * Writes <out>/load/profiles/<name>/ and <name>.json. Run outside the Bash sandbox.
 *
 * --platform desktop prepares an Electron profile for the desktop boots instead (prep-desktop.mjs):
 * "desktop-wallet" with --device, "desktop-consent" without; --port and --host do not apply.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cli, log, sideOf, loadDir, pageSpec, createServer, originOf, repoFor, chromiumOf, launchArgs, ensureDevice, contextOptions, CACHE_DIRS, RIG, locks } from './lib.mjs';

const USAGE = 'node prep.mjs --out <dir> [--platform web|desktop] [--device [--keep-emulator]] [--label old] [--name wallet|consent] [--port 8000] [--host localhost] [--repo <checkout>]';
const a = cli({
    out: { required: true },
    platform: { default: 'web' },
    device: { type: 'boolean', default: false },
    'keep-emulator': { type: 'boolean', default: false },
    label: { default: 'old' },
    name: {},
    port: { default: '8000', number: true },
    host: { default: 'localhost' },
    repo: {},
}, USAGE);
if (a.keepEmulator && !a.device) throw new Error('--keep-emulator goes with --device');
if (!['web', 'desktop'].includes(a.platform)) throw new Error('--platform is web or desktop');
if (a.platform === 'desktop') {
    const { prepDesktop } = await import('./prep-desktop.mjs');
    await prepDesktop(a);
    process.exit(0);
}
const side = sideOf(a.out, a.label);
const NAME = a.name || (a.device ? 'wallet' : 'consent');
const PROFILES = path.join(loadDir(a.out), 'profiles');
const TEMPLATE = path.join(PROFILES, NAME);
const SHOTS = path.join(loadDir(a.out), 'prep');
fs.mkdirSync(SHOTS, { recursive: true });
const ORIGIN = originOf(a.port, a.host);

const srv = createServer({ root: side.buildDir, brDir: side.brDir, mode: 'no-store' });
await srv.listen(a.port);
const { chromium, version, userAgent } = await chromiumOf(repoFor(a.repo));
/** `store`: prep reads and drives the redux store. `bridge`: the page can reach the Bridge. */
const launch = async ({ store = false, bridge = false } = {}) => {
    const context = await chromium.launchPersistentContext(TEMPLATE, { headless: true, args: launchArgs({ bridge }), ...contextOptions(userAgent) });
    // boots never set this flag
    if (store) await context.addInitScript('window.Playwright = true;');
    const page = context.pages()[0] || (await context.newPage());
    return { context, page };
};
const state = (page, fn) => page.evaluate(fn);
const waitState = async (page, fn, label, timeout = 120000) => {
    const t0 = Date.now();
    for (;;) {
        const v = await page.evaluate(fn).catch(() => null);
        if (v) return v;
        if (Date.now() - t0 > timeout) {
            await page.screenshot({ path: path.join(SHOTS, `${NAME}-fail-${label}.png`) });
            throw new Error(`timed out: ${label}`);
        }
        await page.waitForTimeout(500);
    }
};

let emulatorLock = null;
let emulator = null;
try {
    if (a.device) {
        emulatorLock = await locks.acquire('emulator', { kind: 'bundle-ab prep', label: `bundle-ab prep ${NAME}` }, {
            onWait: ({ holder }) => log(`waiting for the emulator: ${locks.holderText(holder)}`),
        });
        if (!a.keepEmulator) {
            const tenv = await import(path.join(RIG, 'tenv.mjs'));
            log('emulator: wipe + setup + bridge');
            log(JSON.stringify(await tenv.prepare({})));
        }
        emulator = await ensureDevice();
        log(`emulator${a.keepEmulator ? ' (kept as it is)' : ''}: ${JSON.stringify(emulator)}`);
        if (!emulator.initialized) throw new Error('the emulator holds no wallet: run without --keep-emulator to seed it');
    }
    fs.rmSync(TEMPLATE, { recursive: true, force: true });
    const { context, page } = await launch({ store: true, bridge: a.device });
    await page.goto(`${ORIGIN}/`);
    const consent = page.locator('[data-testid="@analytics/continue-button"]');
    await consent.waitFor({ timeout: 60000 });
    await page.waitForTimeout(500);
    const toggle = page.locator('[data-testid="@analytics/toggle-switch"]');
    if (await toggle.count()) {
        await toggle.first().click();
        log('analytics tracking toggled off');
    }
    await consent.click();
    await waitState(page, () => window.store && window.store.getState().suite.lifecycle.status === 'ready', 'lifecycle-ready');
    await page.evaluate(() => {
        for (const t of ['toggleDeviceAuthenticityCheck', 'toggleFirmwareRevisionCheck', 'toggleFirmwareHashCheck']) window.store.dispatch({ type: `suiteSettings/${t}`, payload: false });
    });
    log('analytics', JSON.stringify(await state(page, () => window.store.getState().analytics)));
    if (a.device) {
        await page.evaluate(() => window.store.dispatch({ type: '@wallet-settings/change-networks', payload: { enabledNetworks: ['btc', 'eth'], supportedNetworks: ['btc', 'eth'] } }));
        // the first connection of this device asks "Have you used this Trezor before?"
        const used = page.getByText("Yes, I've used this Trezor before.");
        try {
            await used.waitFor({ timeout: 30000 });
            await used.click();
            await page.getByRole('button', { name: 'Continue' }).click();
            log('manual device check answered');
        } catch {
            log('no manual device check prompt');
        }
        await waitState(page, () => {
            const s = window.store.getState();
            const d = s.device.selectedDevice;
            return d && d.connected && d.state && s.wallet.accounts.length > 0;
        }, 'device-and-accounts');
        // discovery done: the account list unchanged for 8 s
        let last = '';
        let stableSince = Date.now();
        const t0 = Date.now();
        while (Date.now() - stableSince < 8000 && Date.now() - t0 < 180000) {
            const now = await state(page, () => JSON.stringify([window.store.getState().wallet.accounts.map(x => x.key), Object.values(window.store.getState().wallet.discovery).map(d => [d.status, d.loaded, d.total])]));
            if (now !== last) {
                last = now;
                stableSince = Date.now();
            }
            await page.waitForTimeout(1000);
        }
        log('discovery', last.slice(0, 200));
        await page.evaluate(() => {
            const d = window.store.getState().device.selectedDevice;
            window.store.dispatch({ type: '@suite/device/setRememberDevice', payload: { device: d, remember: true } });
        });
        const saved = await waitState(page, () => new Promise(resolve => {
            const req = indexedDB.open('trezor-suite');
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction(['devices', 'accounts'], 'readonly');
                const o = {};
                tx.objectStore('devices').count().onsuccess = e => { o.devices = e.target.result; };
                tx.objectStore('accounts').count().onsuccess = e => { o.accounts = e.target.result; };
                tx.oncomplete = () => { db.close(); resolve(o.devices > 0 && o.accounts > 0 ? o : null); };
            };
            req.onerror = () => resolve(null);
        }), 'idb-saved', 30000);
        log('remembered in IndexedDB', JSON.stringify(saved));
    }
    await page.waitForTimeout(3000);
    await page.screenshot({ path: path.join(SHOTS, `${NAME}-prepared.png`) });
    await context.close();
    if (a.device) log('emulator left running (the default boots never reach the Bridge; boots with --device need it)');
    // verify: a plain boot as the boots will run it (no store flag, no Bridge) reaches the screen they time
    const v = await launch();
    await v.page.goto(`${ORIGIN}/`);
    // the dashboard's own testids from the build's page map (route /), or the connect prompt
    const sel = a.device ? pageSpec(side, { route: '/' }).testids.map(t => `[data-testid=${JSON.stringify(t)}]`).join(',') : '[data-testid="@connect-device-prompt"]';
    await v.page.locator(sel).first().waitFor({ timeout: 90000 });
    const verifyMs = Math.round(await v.page.evaluate(() => performance.now()));
    log(`verify boot (no Bridge): ${sel.slice(0, 80)} within ${verifyMs} ms of the navigation`);
    // a remembered wallet shows in ~1.5 s on localhost; 4 s or more is something holding the loading screen
    if (verifyMs > 4000) log(`WARNING: ${verifyMs} ms is slow for a local boot — find what the loading screen waits for (a transport? a backend?) before timing anything`);
    await v.page.screenshot({ path: path.join(SHOTS, `${NAME}-verify.png`) });
    await v.context.close();
    for (const d of CACHE_DIRS) fs.rmSync(path.join(TEMPLATE, 'Default', d), { recursive: true, force: true });
    fs.writeFileSync(path.join(PROFILES, `${NAME}.json`), JSON.stringify({ name: NAME, device: a.device, emulator, verifyMs, origin: ORIGIN, label: side.name, sha: side.sha, chromium: version, preparedAt: new Date().toISOString() }, null, 1));
    log(`profile ready: ${TEMPLATE}`);
} finally {
    if (emulatorLock) emulatorLock.release();
    await srv.close();
}
process.exit(0);
