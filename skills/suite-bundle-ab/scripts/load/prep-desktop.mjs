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
import { log, rig, loadDir, pageSpec, ensureDevice, repoFor, changeNetworksPayload, RIG, locks } from './lib.mjs';
import {
    desktopSideOf,
    electronBinary,
    bridgeState,
    clearDesktopCaches,
    launchBoot,
    appEnv,
    DESKTOP_SWITCHES,
} from './desktop.mjs';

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
    if (found.state === 'external')
        throw new Error(
            'another Trezor Bridge answers on 127.0.0.1:21328 (an installed Trezor Suite or trezord?): quit it first',
        );
    if (a.device && found.state === 'own')
        throw new Error(
            "--device needs the rig's trezor-user-env Bridge on 127.0.0.1:21328 (node ~/.claude/skills/suite-perf-ab/rig/tenv.mjs up)",
        );
    if (!a.device && found.state !== 'own')
        log(
            `note: the emulator's Bridge answers on 21328, so the app connects the emulator; a consent-only profile is meant for boots with the app's own Bridge`,
        );

    let emulatorLock = null;
    let machineLock = null;
    let emulator = null;
    let app = null;
    try {
        // an Electron app beside another run's timed session would be in its numbers (every skill's order: the machine, then the emulator)
        machineLock = locks.slotOff()
            ? null
            : await locks.acquire(
                  'machine',
                  { kind: 'bundle-ab prep', label: `bundle-ab prep ${NAME}` },
                  {
                      onWait: ({ holder }) => log(`waiting for the machine: ${locks.holderText(holder)}`),
                  },
              );
        if (a.device) {
            emulatorLock = await locks.acquire(
                'emulator',
                { kind: 'bundle-ab prep', label: `bundle-ab prep ${NAME}` },
                {
                    onWait: ({ holder }) => log(`waiting for the emulator: ${locks.holderText(holder)}`),
                },
            );
        }
        if (a.device) {
            if (!a.keepEmulator) {
                const tenv = await import(path.join(RIG, 'tenv.mjs'));
                log('emulator: wipe + setup + bridge');
                log(JSON.stringify(await tenv.prepare({})));
            }
            emulator = await ensureDevice();
            log(`emulator${a.keepEmulator ? ' (kept as it is)' : ''}: ${JSON.stringify(emulator)}`);
            if (!emulator.initialized)
                throw new Error('the emulator holds no wallet: run without --keep-emulator to seed it');
        }
        fs.rmSync(TEMPLATE, { recursive: true, force: true });
        if (a.from) {
            // the other side's profile, opened once by this side's app so its migrations run (prep.mjs --from)
            const source = path.join(PROFILES, a.from);
            if (!fs.existsSync(source)) throw new Error(`--from ${a.from}: no prepared desktop profile at ${source}`);
            if (found.state !== 'own')
                throw new Error(
                    `--from needs no device in reach, but 127.0.0.1:21328 is ${found.state}: a connected emulator would run this side's discovery and change the wallet (tenv.mjs down first)`,
                );
            execFileSync('cp', ['-cR', source, TEMPLATE]);
            try {
                emulator = JSON.parse(fs.readFileSync(`${source}.json`, 'utf8')).emulator ?? null;
            } catch {
                // the source recorded none
            }
        }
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
        // the status moved from suite.lifecycle to the suiteLifecycle slice on 2026-11-30 (9608eddddc8)
        const first = await waitState(() => {
            if (document.querySelector('[data-testid="@analytics/continue-button"]')) return 'consent';
            const s = window.store.getState();
            return (s.suiteLifecycle?.lifecycle ?? s.suite?.lifecycle)?.status === 'ready' ? 'ready' : null;
        }, 'consent-or-ready');
        if (first === 'consent') {
            await page.waitForTimeout(500);
            const toggle = page.locator('[data-testid="@analytics/toggle-switch"]');
            if (await toggle.count()) {
                await toggle.first().click();
                log('analytics tracking toggled off');
            }
            await consent.click();
        } else log('no consent screen in this build');
        await waitState(() => {
            const s = window.store.getState();
            return (s.suiteLifecycle?.lifecycle ?? s.suite?.lifecycle)?.status === 'ready';
        }, 'lifecycle-ready');
        await page.evaluate(() => {
            for (const t of ['toggleDeviceAuthenticityCheck', 'toggleFirmwareRevisionCheck', 'toggleFirmwareHashCheck'])
                window.store.dispatch({ type: `suiteSettings/${t}`, payload: false });
        });
        log('analytics', JSON.stringify(await page.evaluate(() => window.store.getState().analytics)));
        if (a.device) {
            await page.evaluate(
                payload => window.store.dispatch({ type: '@wallet-settings/change-networks', payload }),
                changeNetworksPayload(path.join(side.appDir, 'build', 'js'), ['btc', 'eth']),
            );
            // --keep-emulator: the Bridge may still hold the session of an earlier prep ("This Trezor is being used by another app")
            const takeOver = page.getByRole('button', { name: 'Use Trezor here' });
            try {
                await takeOver.waitFor({ timeout: 8000 });
                await takeOver.click();
                log('took the device over from an earlier session');
            } catch {
                // nobody holds it
            }
            // the first connection of this device asks "Have you used this Trezor before?"
            const used = page.getByText("Yes, I've used this Trezor before.");
            // builds of mid-2026 ask with two buttons and have no confirm step
            const usedLegacy = page.getByRole('button', { name: 'Yes, I have' });
            let asked = false;
            try {
                await used.or(usedLegacy).first().waitFor({ timeout: 30000 });
                asked = true;
            } catch {
                log('no manual device check prompt');
            }
            if (asked) {
                if (await usedLegacy.count()) {
                    await usedLegacy.click();
                } else {
                    await used.click();
                    await page.locator('[data-testid="@onboarding/complete-onboarding"]').click({ timeout: 10000 });
                }
                log('manual device check answered');
            }
            await waitState(() => {
                const s = window.store.getState();
                const d = s.device.selectedDevice;
                return d && d.connected && d.state && s.wallet.accounts.length > 0;
            }, 'device-and-accounts');
            // discovery done: every discovery loaded all it planned, and the account list unchanged
            // for 8 s (quiet alone ends inside a long Bitcoin bundle; see prep.mjs)
            let last = '';
            let done = false;
            let stableSince = Date.now();
            const t0 = Date.now();
            while (Date.now() - t0 < 300000) {
                const seen = await page.evaluate(() => {
                    const s = window.store.getState();
                    const ds = Object.values(s.wallet.discovery);
                    return {
                        key: JSON.stringify([
                            s.wallet.accounts.map(x => x.key),
                            ds.map(d => [d.status, d.loaded, d.total]),
                        ]),
                        done: ds.length > 0 && ds.every(d => d.total > 0 && d.loaded >= d.total),
                        accounts: s.wallet.accounts.length,
                        progress: ds.map(d => `${d.loaded}/${d.total}`).join(' '),
                    };
                });
                if (seen.key !== last) {
                    last = seen.key;
                    stableSince = Date.now();
                }
                done = seen.done;
                if (done && Date.now() - stableSince >= 8000) {
                    log(
                        `discovery complete: ${seen.accounts} accounts (${seen.progress}) after ${Math.round((Date.now() - t0) / 1000)} s`,
                    );
                    break;
                }
                await page.waitForTimeout(1000);
            }
            if (!done)
                log(
                    'WARNING: discovery did not report completion within 300 s; the profile remembers what was found so far',
                );
            await page.evaluate(() => {
                const d = window.store.getState().device.selectedDevice;
                window.store.dispatch({
                    type: '@suite/device/setRememberDevice',
                    payload: { device: d, remember: true },
                });
            });
            const saved = await waitState(
                () =>
                    new Promise(resolve => {
                        const req = indexedDB.open('trezor-suite');
                        req.onsuccess = () => {
                            const db = req.result;
                            const tx = db.transaction(['devices', 'accounts'], 'readonly');
                            const o = {};
                            tx.objectStore('devices').count().onsuccess = e => {
                                o.devices = e.target.result;
                            };
                            tx.objectStore('accounts').count().onsuccess = e => {
                                o.accounts = e.target.result;
                            };
                            tx.oncomplete = () => {
                                db.close();
                                resolve(o.devices > 0 && o.accounts > 0 ? o : null);
                            };
                        };
                        req.onerror = () => resolve(null);
                    }),
                'idb-saved',
                30000,
            );
            log('remembered in IndexedDB', JSON.stringify(saved));
        }
        if (a.from) {
            await waitState(() => window.store.getState().wallet.accounts.length > 0, 'migrated-accounts');
            await page.waitForTimeout(8000);
            log(
                `migrated from "${a.from}"`,
                JSON.stringify(
                    await page.evaluate(() => {
                        const s = window.store.getState();
                        return {
                            accounts: s.wallet.accounts.length,
                            enabledNetworks: s.wallet.settings.enabledNetworks,
                            devices: s.device.devices.length,
                            connected: s.device.devices.filter(d => d.connected).length,
                        };
                    }),
                ),
            );
        }
        await page.waitForTimeout(3000);
        await page.screenshot({ path: path.join(SHOTS, `${NAME}-prepared.png`) });
        await app.close();
        app = null;
        clearDesktopCaches(TEMPLATE);

        // verify: one launch exactly as the boots run it, on a copy
        const testids = a.device || a.from ? pageSpec(side.web, { route: '/' }).testids : ['@connect-device-prompt'];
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
            throw new Error(
                `the verify launch never showed the page (${verify.errors.join('; ')}${b.r?.timedOut ? `; ${b.r.timedOut}` : ''}) — see ${SHOTS}/${NAME}-verify-output.txt`,
            );
        }
        if (verify.timeToPageMs > 6000)
            log(
                `WARNING: ${Math.round(verify.timeToPageMs)} ms from the spawn is slow for a local launch — find what the loading screen waits for before timing anything`,
            );
        fs.writeFileSync(
            path.join(PROFILES, `${NAME}.json`),
            JSON.stringify(
                {
                    name: NAME,
                    platform: 'desktop',
                    device: a.device || !!a.from,
                    from: a.from || null,
                    emulator,
                    transport: found.state,
                    verify,
                    label: side.name,
                    sha: side.sha,
                    electron: side.electron,
                    preparedAt: new Date().toISOString(),
                },
                null,
                1,
            ),
        );
        log(`profile ready: ${TEMPLATE}`);
    } finally {
        if (app) await app.close().catch(() => {});
        if (machineLock) machineLock.release();
        if (emulatorLock) emulatorLock.release();
    }
};
