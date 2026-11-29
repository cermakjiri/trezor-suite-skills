/**
 * prep.mjs --platform desktop: an Electron profile (user-data dir) every desktop boot starts from a
 * copy of. Driven through Playwright's Electron launcher (not timed), then checked with one launch
 * exactly as the boots run it (desktop.mjs launchBoot).
 *
 *   --device   the emulator's standard wallet ("all all … all", T3T1) discovered and remembered:
 *              boots render the dashboard of a returning user. Needs the rig's trezor-user-env Bridge
 *              on 127.0.0.1:21328 and holds the `emulator` lock; wipes and re-seeds the emulator
 *              unless --keep-emulator. Profile "desktop-wallet".
 *   (default)  consent given, nothing remembered: profile "desktop-consent", for boots with the app's
 *              own Bridge (nothing on 21328), which end on the connect screen.
 * Both: analytics consent given with tracking off (when the build asks), device checks off.
 * Writes <out>/load/profiles/<name>/ and <name>.json (platform desktop, the emulator's device id,
 * the transport, the verify launch).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { log, rig, loadDir, pageSpec, ensureDevice, repoFor, RIG, locks } from './lib.mjs';
import { desktopSideOf, electronBinary, bridgeState, clearDesktopCaches, launchBoot, appEnv, DESKTOP_SWITCHES } from './desktop.mjs';

export const prepDesktop = async a => {
    const side = desktopSideOf(a.out, a.label);
    const NAME = a.name || (a.device ? 'desktop-wallet' : 'desktop-consent');
    const PROFILES = path.join(loadDir(a.out), 'profiles');
    const TEMPLATE = path.join(PROFILES, NAME);
    const SHOTS = path.join(loadDir(a.out), 'prep');
    fs.mkdirSync(SHOTS, { recursive: true });
    const exe = electronBinary(side.electron);
    const found = await bridgeState();
    log(`127.0.0.1:21328: ${found.state} ${JSON.stringify(found.probe)}`);
    if (found.state === 'external') throw new Error('another Trezor Bridge answers on 127.0.0.1:21328 (an installed Trezor Suite or trezord?): quit it first');
    if (a.device && found.state === 'own') throw new Error("--device needs the rig's trezor-user-env Bridge on 127.0.0.1:21328 (node ~/.claude/skills/suite-perf-ab/rig/tenv.mjs up)");
    if (!a.device && found.state !== 'own') log(`note: the emulator's Bridge answers on 21328, so the app connects the emulator; a consent-only profile is meant for boots with the app's own Bridge`);

    let emulatorLock = null;
    let machineLock = null;
    let emulator = null;
    let app = null;
    try {
        if (a.device) {
            emulatorLock = await locks.acquire('emulator', { kind: 'bundle-ab prep', label: `bundle-ab prep ${NAME}` }, {
                onWait: ({ holder }) => log(`waiting for the emulator: ${locks.holderText(holder)}`),
            });
        }
        // an Electron app beside another run's timed session would be in its numbers (the rig's order: emulator, machine)
        machineLock = locks.slotOff() ? null : await locks.acquire('machine', { kind: 'bundle-ab prep', label: `bundle-ab prep ${NAME}` }, {
            onWait: ({ holder }) => log(`waiting for the machine: ${locks.holderText(holder)}`),
        });
        if (a.device) {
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
        const { _electron } = await rig.playwright(repoFor(a.repo));
        app = await _electron.launch({
            executablePath: exe,
            args: [side.appDir, `--user-data-dir=${TEMPLATE}`, '--expose-store', ...DESKTOP_SWITCHES],
            cwd: side.appDir,
            env: appEnv(),
            timeout: 120000,
        });
        const page = await app.firstWindow({ timeout: 120000 });
        const waitState = async (fn, label, timeout = 120000) => {
            const t0 = Date.now();
            for (;;) {
                const v = await page.evaluate(fn).catch(() => null);
                if (v) return v;
                if (Date.now() - t0 > timeout) {
                    await page.screenshot({ path: path.join(SHOTS, `${NAME}-fail-${label}.png`) }).catch(() => {});
                    throw new Error(`timed out: ${label}`);
                }
                await page.waitForTimeout(500);
            }
        };
        await waitState(() => !!window.store, 'store');
        // the consent screen, when this build asks for it, holds the boot before initThunk
        const consent = page.locator('[data-testid="@analytics/continue-button"]');
        const first = await waitState(() => (document.querySelector('[data-testid="@analytics/continue-button"]') ? 'consent' : window.store.getState().suite.lifecycle.status === 'ready' ? 'ready' : null), 'consent-or-ready');
        if (first === 'consent') {
            await page.waitForTimeout(500);
            const toggle = page.locator('[data-testid="@analytics/toggle-switch"]');
            if (await toggle.count()) {
                await toggle.first().click();
                log('analytics tracking toggled off');
            }
            await consent.click();
        } else log('no consent screen in this build');
        await waitState(() => window.store.getState().suite.lifecycle.status === 'ready', 'lifecycle-ready');
        await page.evaluate(() => {
            for (const t of ['toggleDeviceAuthenticityCheck', 'toggleFirmwareRevisionCheck', 'toggleFirmwareHashCheck']) window.store.dispatch({ type: `suiteSettings/${t}`, payload: false });
        });
        log('analytics', JSON.stringify(await page.evaluate(() => window.store.getState().analytics)));
        if (a.device) {
            await page.evaluate(() => window.store.dispatch({ type: '@wallet-settings/change-networks', payload: { enabledNetworks: ['btc', 'eth'], supportedNetworks: ['btc', 'eth'] } }));
            // the first connection of this device asks "Have you used this Trezor before?"
            const used = page.getByText("Yes, I've used this Trezor before.");
            let asked = false;
            try {
                await used.waitFor({ timeout: 30000 });
                asked = true;
            } catch {
                log('no manual device check prompt');
            }
            if (asked) {
                await used.click();
                await page.locator('[data-testid="@onboarding/complete-onboarding"]').click({ timeout: 10000 });
                log('manual device check answered');
            }
            await waitState(() => {
                const s = window.store.getState();
                const d = s.device.selectedDevice;
                return d && d.connected && d.state && s.wallet.accounts.length > 0;
            }, 'device-and-accounts');
            let last = '';
            let stableSince = Date.now();
            const t0 = Date.now();
            while (Date.now() - stableSince < 8000 && Date.now() - t0 < 180000) {
                const now = await page.evaluate(() => JSON.stringify([window.store.getState().wallet.accounts.map(x => x.key), Object.values(window.store.getState().wallet.discovery).map(d => [d.status, d.loaded, d.total])]));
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
            const saved = await waitState(() => new Promise(resolve => {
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
        await app.close();
        app = null;
        clearDesktopCaches(TEMPLATE);

        // verify: one launch exactly as the boots run it, on a copy
        const testids = a.device ? pageSpec(side.web, { route: '/' }).testids : ['@connect-device-prompt'];
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-ab-desktop-verify-'));
        fs.rmSync(dir, { recursive: true, force: true });
        execFileSync('cp', ['-cR', TEMPLATE, dir]);
        const b = await launchBoot({ side, userDataDir: dir, testids, timeoutMs: 60000 });
        fs.rmSync(dir, { recursive: true, force: true });
        const c = b.r?.collected;
        const page0 = c?.T?.content;
        const verify = {
            timeToPageMs: page0 !== null && page0 !== undefined && c ? c.timeOrigin + page0 - b.spawnEpoch : null,
            testid: c?.T?.contentTestid || null,
            store: c?.store || null,
            errors: b.r?.errors || ['no record from the hook'],
            initScriptMissed: !!b.r?.initScriptMissed,
            leftovers: b.leftovers,
        };
        log(`verify launch: ${JSON.stringify(verify)}`);
        if (verify.timeToPageMs === null) {
            fs.writeFileSync(path.join(SHOTS, `${NAME}-verify-output.txt`), b.output);
            throw new Error(`the verify launch never showed the page (${verify.errors.join('; ')}${b.r?.timedOut ? `; ${b.r.timedOut}` : ''}) — see ${SHOTS}/${NAME}-verify-output.txt`);
        }
        if (verify.timeToPageMs > 6000) log(`WARNING: ${Math.round(verify.timeToPageMs)} ms from the spawn is slow for a local launch — find what the loading screen waits for before timing anything`);
        fs.writeFileSync(path.join(PROFILES, `${NAME}.json`), JSON.stringify({ name: NAME, platform: 'desktop', device: a.device, emulator, transport: found.state, verify, label: side.name, sha: side.sha, electron: side.electron, preparedAt: new Date().toISOString() }, null, 1));
        log(`profile ready: ${TEMPLATE}`);
    } finally {
        if (app) await app.close().catch(() => {});
        if (machineLock) machineLock.release();
        if (emulatorLock) emulatorLock.release();
    }
};
