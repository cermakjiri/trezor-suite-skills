// record-changes: helpers for setup and flow scripts, which drive the app `rc.sh run` started over its CDP port
// (web: the Chrome web-e2e.sh launched; desktop: the Electron app) with the worktree's own Playwright.
// Scripts import it through <WORK>/flows/lib.mjs (written by `rc.sh init`) and run with the worktree as cwd,
// which `rc.sh run` and `rc.sh trial` take care of.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');
// the build, serve and recorder helpers: the suite-skills repo's shared/e2e (import.meta.url is this file's real path)
const E2E = process.env.RC_E2E_SCRIPTS ?? fileURLToPath(new URL('../../../shared/e2e', import.meta.url));
const RC_SH = process.env.RC_SH ?? fileURLToPath(new URL('./rc.sh', import.meta.url));

// the named starting states (suite-states): seeds one into the app the rig launched (setup-synthetic.mjs)
export { seedNamed } from '../../../shared/states.ts';

export const WORK = process.env.RC_WORK;
export const TARGET = process.env.RC_TARGET ?? 'web';
// `before` or `after` under `rc.sh run` on a <pair>-before / <pair>-after build, else empty
export const VARIANT = process.env.RC_VARIANT ?? '';
export const FLOW = process.env.RC_FLOW ?? 'flow';
// The page must stay on http://localhost: the Trezor bridge admits only localhost and trezor.io origins.
export const APP = `http://localhost:${process.env.PERF_WEB_PORT ?? 8000}/`;

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// trezor-user-env websocket commands: tenv({ type: 'emulator-press-yes' }), tenv({ type: 'regtest-mine-blocks', block_amount: 1 })
export const tenv = (...commands) =>
    execFileSync('node', [`${E2E}/tenv-ws.mjs`, ...commands.map(c => JSON.stringify(c))], { encoding: 'utf8' });
export const pressYes = () => tenv({ type: 'emulator-press-yes' });
export const pressNo = () => tenv({ type: 'emulator-press-no' });
// rc.sh subcommands from a script: rc('env', 'electrs-fund', address, '0.5'), rc('env', 'electrs-mine')
export const rc = (...args) => execFileSync('bash', [RC_SH, ...args], { encoding: 'utf8' }).trim();

export const connect = async () => {
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
    const context = browser.contexts()[0];
    // web: the served app or the blank first tab; desktop: the Suite window (file://…/index.html or suite://app/index.html)
    const page =
        context.pages().find(p => p.url().startsWith(APP) || /index\.html/.test(p.url())) ?? context.pages()[0];
    page.setDefaultTimeout(30_000);
    if (TARGET === 'web') {
        // Exposes window.store and window.TrezorConnect on every load of the production build. Registered per
        // connection, so a flow that reloads keeps it. The desktop app is launched with the store exposed.
        await context.addInitScript(() => {
            window.Playwright = true;
        });
    }

    return { browser, context, page };
};

/**
 * CDP clicks draw no cursor. `window.__aim` (the recorder's overlay) scrolls the target into the middle of the
 * viewport and parks the pointer on it, so the clip shows what is clicked. It is absent when nothing records.
 */
export const aim = (locator, ms = 700) => locator.evaluate((el, t) => window.__aim?.(el, t), ms);
export const click = async (locator, { ms = 700, ...options } = {}) => {
    await locator.waitFor({ state: 'visible' });
    await aim(locator, ms);
    await locator.click(options);
};
export const type = async (locator, text) => {
    await click(locator);
    await locator.pressSequentially(text, { delay: 35 });
};

export const dispatch = (page, action) => page.evaluate(a => window.store.dispatch(a), action);
// state(page, s => s.wallet.accounts.length): the function is serialized, so it cannot close over local variables
export const state = (page, fn) => page.evaluate(`(${fn})(window.store.getState())`);

/**
 * A fresh profile → an onboarded Suite in English, analytics off, with the emulator connected. Not recorded.
 * `networks` (for example ['btc'] or ['regtest']) replaces the enabled coins; leave it out to keep the defaults.
 */
export const onboard = async ({ page }, { networks, debugMenu = false } = {}) => {
    if (TARGET === 'web') await page.goto(APP);
    await page.waitForFunction(() => !!window.store, null, { timeout: 60_000 });
    await page.getByTestId('@analytics/continue-button').waitFor({ timeout: 60_000 });
    // the emulator's firmware trips both checks ("device may be compromised")
    for (const check of ['toggleFirmwareHashCheck', 'toggleFirmwareRevisionCheck']) {
        await dispatch(page, { type: `suiteSettings/${check}`, payload: false });
    }
    // 'en-US', not 'en': a bare 'en' renders by fallback and then crashes Settings
    await dispatch(page, { type: 'suiteSettings/setAutodetect', payload: { language: false } });
    await dispatch(page, { type: 'suiteSettings/setLanguage', payload: 'en-US' });
    if (debugMenu) await dispatch(page, { type: 'debug/setShowDebugMenu', payload: true });
    // analytics off (the consent screen starts with it on): a recording session must not send Suite's usage events
    const analytics = page.getByTestId('@analytics/toggle-switch');
    if (await analytics.count()) await click(analytics.first());
    await click(page.getByTestId('@analytics/continue-button'));
    await click(page.getByTestId('@onboarding/device-check/checkbox/used-before'));
    await click(page.getByTestId('@onboarding/complete-onboarding'));
    await page.getByTestId('@suite-layout/body').waitFor();
    if (networks) {
        // the payload is an object: a bare array is ignored
        await dispatch(page, {
            type: '@wallet-settings/change-networks',
            payload: { enabledNetworks: networks, supportedNetworks: networks },
        });
    }
};

// Resolves once every discovery is complete (the state is an object keyed by device state, not an array).
export const waitForDiscovery = async (page, timeoutMs = 180_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const statuses = await state(page, s => Object.values(s.wallet.discovery).map(d => d.status));
        if (statuses.length && statuses.every(status => status === 'complete')) return;
        await sleep(1000);
    }
    throw new Error('discovery did not complete');
};

// What a user reads in an element, on one line.
export const text = locator => locator.evaluate(el => el.innerText.replace(/\s+/g, ' ').trim());
export const texts = (page, selector) =>
    page.evaluate(
        sel => [...document.querySelectorAll(sel)].map(el => el.innerText.replace(/\s+/g, ' ').trim()),
        selector,
    );

/**
 * Writes the flow's dump to <WORK>/out/<pair>-<flow>-<before|after>.json (trial-<flow>.json under `rc.sh trial`),
 * replacing it: collect what is visible after each step (and store state where the change lives there) into one
 * object and call this once, at the end. Mask what legitimately differs between two runs (clock times, confirmation
 * counts, today's prices) before it gets here, so `rc.sh compare` can demand byte-identical files. `rc.sh run` fails
 * a flow that never calls it.
 */
export const dump = data => {
    const dir = path.join(WORK ?? process.cwd(), 'out');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.env.RC_STEM ?? FLOW}${VARIANT ? `-${VARIANT}` : ''}.json`);
    writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);

    return file;
};

/**
 * Suite's automation tools (`devtoolstooldiscovery`, docs/tests/automation-tools.md in trezor-suite, develop since
 * 2026-11-28): the `suite` tool group of a gated build. Call `enableAutomationTools(context)` BEFORE the app loads
 * (the gate reads `window.automationTools` at boot). Codesigned release builds never answer.
 */
export const enableAutomationTools = context =>
    context.addInitScript(() => {
        window.automationTools = true;
    });

// Runs one `suite` tool in the page and returns its JSON result: suiteTool(page, 'suite.seed', { storage, selectedDevice }).
// Suite registers the tools from a lazy chunk shortly after boot, so the discovery is retried for up to 20 s.
export const suiteTool = (page, name, params = {}) =>
    page.evaluate(
        async ([n, p]) => {
            for (let i = 0; i < 100; i++) {
                const groups = [];
                const event = new CustomEvent('devtoolstooldiscovery');
                event.respondWith = group => groups.push(group);
                window.dispatchEvent(event);
                const t = groups.find(g => g.name === 'suite')?.tools.find(x => x.name === n);
                if (t) return JSON.parse(JSON.stringify((await t.execute(p)) ?? null));
                await new Promise(r => setTimeout(r, 200));
            }
            throw new Error(
                `no suite tool ${n}: an ungated build (enableAutomationTools before the load) or one without the tools`,
            );
        },
        [name, params],
    );

/**
 * Pins a message-system A/B experiment to one variant (Home's asset-first layout is one: only its variant B links to
 * the asset detail page). The config arrives after boot on a fresh profile, so this waits for the experiment.
 */
export const pinExperimentVariant = async (page, experimentId, variant, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    let groups = null;
    while (!groups && Date.now() < deadline) {
        groups = await state(
            page,
            `s => (s.messageSystem.config?.experiments ?? []).map(e => e.experiment ?? e).find(e => e.id === '${experimentId}')?.groups ?? null`,
        );
        if (!groups) await sleep(200);
    }
    let start = 0;
    let inclusion = null;
    for (const g of groups ?? []) {
        if (g.variant === variant) inclusion = start;
        start += g.percentage;
    }
    if (inclusion === null)
        throw new Error(`experiment ${experimentId} has no variant ${variant}: ${JSON.stringify(groups)}`);
    await dispatch(page, {
        type: '@message-system/setExperimentsInclusionOverride',
        payload: { id: experimentId, inclusion },
    });

    return { groups, inclusion };
};

/**
 * Re-applies a step's inputs until they hold for `streak` checks in a row. Live syncs can overwrite store values a
 * flow set (an account update even after the connect object's methods were stubbed), so read nothing before this
 * returns. `check()` resolves to { ok, ...values }; `apply(values)` puts back what does not hold.
 */
export const hold = async ({ check, apply, streak = 2, intervalMs = 750, tries = 40 }) => {
    let held = 0;
    let last;
    for (let i = 0; i < tries && held < streak; i++) {
        last = await check();
        if (last.ok) {
            held++;
        } else {
            held = 0;
            await apply(last);
        }
        await sleep(intervalMs);
    }
    if (held < streak) throw new Error(`inputs did not hold: ${JSON.stringify(last)}`);
};
