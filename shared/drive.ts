/**
 * Driving the Suite app suite-env launched (CDP :9222) from Node: the checkout's own Playwright over CDP for trusted
 * clicks, the app's automation tools (suite.*) for state, and the emulator's buttons through trezor-user-env.
 * suite-states applies a state with it; the flows follow suite/e2e's page objects (onboardingPage, devicePrompt,
 * dashboardPage), whose test ids they use.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import { errorMessage } from './errors.ts';
import { formatZodError } from './parse.ts';
import { connect as tenvConnect } from './tenv.ts';
import { PrepError } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);

// ------------------------------------------------------------------ Playwright, the subset used here
// The skills carry no npm dependencies: Playwright is the checkout's (record-changes drives the same way).
export interface Locator {
    click: (o?: { timeout?: number }) => Promise<void>;
    fill: (value: string, o?: { timeout?: number }) => Promise<void>;
    count: () => Promise<number>;
    first: () => Locator;
    nth: (index: number) => Locator;
    waitFor: (o?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }) => Promise<void>;
    isVisible: () => Promise<boolean>;
    locator: (selector: string) => Locator;
}
export interface Page {
    url: () => string;
    getByTestId: (id: string | RegExp) => Locator;
    evaluate: (expression: string) => Promise<unknown>;
}
interface Context {
    pages: () => Page[];
}
export interface Browser {
    contexts: () => Context[];
    /** for a browser reached over CDP: disconnects, the app keeps running */
    close: () => Promise<void>;
}
interface Chromium {
    connectOverCDP: (endpoint: string) => Promise<Browser>;
}
const isChromium = (v: unknown): v is Chromium =>
    typeof v === 'object' && v !== null && 'connectOverCDP' in v && typeof v.connectOverCDP === 'function';

const playwrightOf = (checkout: string): Chromium => {
    let pw: unknown;
    try {
        pw = createRequire(path.join(checkout, 'package.json'))('playwright');
    } catch (e) {
        throw new PrepError(`no Playwright in ${checkout}/node_modules (${errorMessage(e)})`, 2);
    }
    if (typeof pw !== 'object' || pw === null || !('chromium' in pw) || !isChromium(pw.chromium))
        throw new PrepError(`${checkout}'s playwright has no chromium`, 2);

    return pw.chromium;
};

export interface App {
    browser: Browser;
    page: Page;
}
/** Connects to the app on :9222 and finds its Suite page (web: the app's URL; desktop: the renderer). */
export const connectApp = async (checkout: string, webUrl: string | null, timeoutMs = 60000): Promise<App> => {
    const browser = await playwrightOf(checkout).connectOverCDP('http://127.0.0.1:9222');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const page = browser
            .contexts()
            .flatMap(c => c.pages())
            .find(p => (webUrl ? p.url().startsWith(webUrl) : /\/build\/index\.html$|^suite:\/\/app\//.test(p.url())));
        if (page) return { browser, page };
        if (Date.now() > deadline) {
            await browser.close();
            throw new PrepError(`no Suite page on CDP :9222 after ${timeoutMs / 1000} s`, 1);
        }
        await sleep(500);
    }
};

// ------------------------------------------------------------------ the automation tools
/** Runs a suite.* tool in the page; asks again while the tools' chunk is still loading (up to 30 s). */
export async function suiteTool(page: Page, name: string, params?: object): Promise<unknown>;
export async function suiteTool<S extends z.ZodType>(
    page: Page,
    name: string,
    params: object,
    schema: S,
): Promise<z.infer<S>>;
export async function suiteTool(page: Page, name: string, params: object = {}, schema?: z.ZodType): Promise<unknown> {
    const raw = await page.evaluate(`(async () => {
        for (let i = 0; i < 60; i++) {
            const groups = [];
            const event = new CustomEvent('devtoolstooldiscovery');
            event.respondWith = group => groups.push(group);
            window.dispatchEvent(event);
            const tool = groups.find(g => g && g.name === 'suite')?.tools.find(t => t.name === ${JSON.stringify(name)});
            if (tool) return await tool.execute(${JSON.stringify(params)});
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        throw new Error('no ${name} tool: the automation tools gate is off');
    })()`);
    if (!schema) return raw;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new PrepError(`${name} returned unexpected shape: ${formatZodError(parsed.error)}`, 1);

    return parsed.data;
}

/**
 * Runs `body` in the page with `state` bound to the live Redux state (suite.services' store), returning only what
 * the body returns: a projection computed in the page instead of a whole slice serialized and sent over CDP.
 */
export async function projectState(page: Page, body: string): Promise<unknown>;
export async function projectState<S extends z.ZodType>(page: Page, body: string, schema: S): Promise<z.infer<S>>;
export async function projectState(page: Page, body: string, schema?: z.ZodType): Promise<unknown> {
    const raw = await page.evaluate(`(() => {
        const groups = [];
        const event = new CustomEvent('devtoolstooldiscovery');
        event.respondWith = group => groups.push(group);
        window.dispatchEvent(event);
        const tool = groups.find(g => g && g.name === 'suite')?.tools.find(t => t.name === 'suite.services');
        if (!tool) throw new Error('no suite.services tool: the automation tools gate is off');
        const state = tool.execute({ name: 'store' }).getState();
        ${body}
    })()`);
    if (!schema) return raw;
    const parsed = schema.safeParse(raw);
    if (!parsed.success)
        throw new PrepError(`projectState returned unexpected shape: ${formatZodError(parsed.error)}`, 1);

    return parsed.data;
}

export const dispatch = (page: Page, action: { type: string; payload?: unknown }): Promise<unknown> =>
    suiteTool(page, 'suite.dispatch', { action });
/** A state path's value; up to 4 MB of JSON (a discovered all-all wallet's accounts are ~200 KB). */
export async function readState(page: Page, statePath: string, maxChars?: number): Promise<unknown>;
export async function readState<S extends z.ZodType>(
    page: Page,
    statePath: string,
    schema: S,
    maxChars?: number,
): Promise<z.infer<S>>;
export async function readState(
    page: Page,
    statePath: string,
    schemaOrMax?: z.ZodType | number,
    maxChars = 4 << 20,
): Promise<unknown> {
    const schema = typeof schemaOrMax === 'number' || schemaOrMax === undefined ? z.unknown() : schemaOrMax;
    const limit = typeof schemaOrMax === 'number' ? schemaOrMax : maxChars;
    const res = await suiteTool(page, 'suite.state', { path: statePath, maxChars: limit }, z.object({ value: schema }));

    return res.value;
}

/** Polls `check` until it holds (true) or the time is up; returns whether it held. */
export const until = async (check: () => Promise<boolean>, timeoutMs: number, everyMs = 500): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await check().catch(() => false)) return true;
        if (Date.now() > deadline) return false;
        await sleep(everyMs);
    }
};

/** Clicks a test id when it shows up within the time; false when it never did. */
export const clickIfShown = async (page: Page, testId: string, timeoutMs: number): Promise<boolean> => {
    const el = page.getByTestId(testId).first();
    try {
        await el.waitFor({ state: 'visible', timeout: timeoutMs });
    } catch {
        return false;
    }
    await el.click();

    return true;
};

// ------------------------------------------------------------------ the emulator
const tenvRequest = async (type: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const c = await tenvConnect(30000, () => {});
    try {
        return await c.request(type, params);
    } finally {
        c.close();
    }
};
export const pressYes = (): Promise<unknown> => tenvRequest('emulator-press-yes');
/** What the emulator's screen shows, as one string. */
export const screenText = async (): Promise<string> => {
    const r = await tenvRequest('emulator-get-screen-content');
    const body = typeof r === 'object' && r !== null && 'body' in r ? r.body : r;

    if (typeof body === 'string') return body;

    return Array.isArray(body) ? body.flat().map(String).join('\n') : JSON.stringify(body ?? '');
};
/** Waits for the screen to contain `text`, then presses yes (a confirmation the e2e page objects do the same way). */
export const confirmOnDevice = async (text: string, timeoutMs = 30000): Promise<void> => {
    if (!(await until(async () => (await screenText()).includes(text), timeoutMs)))
        throw new PrepError(`the emulator never showed "${text}"`, 1);
    await pressYes();
};

// ------------------------------------------------------------------ flows
/** The models with a secure element (the authenticity check) and with THP pairing (suite/e2e/support/device.ts). */
const SECURE_ELEMENT = ['T3B1', 'T3T1', 'T3W1'];
const THP = ['T3W1'];

/** Settings an emulator onboarding needs: its firmware trips the hash and revision checks, it has no authenticity. */
/**
 * Resolves once Suite hydrated its store. The tools answer before that, and hydration replaces the whole state, so
 * anything dispatched earlier is lost. The app renders past its loading screen only after hydrating, and a fresh
 * profile (every app suite-env launches) first shows the analytics consent screen.
 */
export const waitForHydration = async (page: Page, timeoutMs = 120000): Promise<void> => {
    try {
        await page.getByTestId('@analytics/continue-button').waitFor({ state: 'visible', timeout: timeoutMs });
    } catch {
        throw new PrepError(
            `Suite showed no consent screen in ${timeoutMs / 1000} s: not hydrated, or not a fresh profile`,
            1,
        );
    }
};

export const prepareSettings = async (page: Page, model: string | null): Promise<void> => {
    await waitForHydration(page);
    const actions = [
        { type: 'suiteSettings/toggleFirmwareHashCheck', payload: false },
        { type: 'suiteSettings/toggleFirmwareRevisionCheck', payload: false },
        { type: 'flags/setFlag', payload: { key: 'hasSeenDisconnectTooltip', value: true } },
        // 'en-US', not 'en': a bare 'en' renders by fallback and then crashes Settings (record-changes)
        { type: 'suiteSettings/setAutodetect', payload: { language: false } },
        { type: 'suiteSettings/setLanguage', payload: 'en-US' },
    ];
    if (model && SECURE_ELEMENT.includes(model))
        actions.push({ type: 'suiteSettings/toggleDeviceAuthenticityCheck', payload: false });
    for (const action of actions) await dispatch(page, action);
};

/** Networks on (and supported), and a custom backend for the ones a mock or regtest serves. */
export const setNetworks = async (
    page: Page,
    networks: string[],
    backend: { symbols: string[]; url: string } | null,
): Promise<void> => {
    // the payload is an object: a bare array is ignored
    await dispatch(page, {
        type: '@wallet-settings/change-networks',
        payload: { enabledNetworks: networks, supportedNetworks: networks },
    });
    for (const symbol of backend?.symbols ?? [])
        await dispatch(page, {
            type: '@common/wallet-core/blockchain/setBackend',
            payload: { symbol, type: 'blockbook', urls: [backend?.url] },
        });
};

/** THP pairing (T3W1): allow on the device, the code from its screen into Suite, automatic connection on. */
const pairThp = async (page: Page, log: Log): Promise<void> => {
    await confirmOnDevice('to pair with this Trezor?', 60000);
    await page.getByTestId('@modal/thp-paring').waitFor({ timeout: 30000 });
    let code: string[] = [];
    // the device renders the code only once the handshake completes, after the host-side confirmation
    await until(async () => {
        // the code ends the screen's text (suite/e2e's THP_PAIRING_CODE_REGEX); other digits may come before it
        const m = (await screenText()).trim().match(/(?:\d\s*){6}$/);
        code = m ? m[0].replace(/\s+/g, '').split('') : [];

        return code.length === 6;
    }, 15000);
    if (code.length !== 6) throw new PrepError('no THP pairing code on the emulator screen', 1);
    const inputs = page.getByTestId('@modal/thp-paring').locator('input');
    for (const [i, digit] of code.entries()) await inputs.nth(i).fill(digit);
    log('THP paired');
};

/** suite/e2e's completeOnboarding: analytics (off), THP where the model has it, the device check, then discovery. */
export const onboard = async (page: Page, model: string, log: Log = say): Promise<void> => {
    if (await page.getByTestId('@analytics/toggle-switch').count())
        await page.getByTestId('@analytics/toggle-switch').first().click();
    await page.getByTestId('@analytics/continue-button').click({ timeout: 60000 });
    if (THP.includes(model)) await pairThp(page, log);
    await page.getByTestId('@onboarding/complete-onboarding').waitFor({ timeout: 60000 });
    const boxes = page.getByTestId(/^@onboarding\/device-check\/checkbox/);
    for (let i = 0; i < (await boxes.count()); i++) await boxes.nth(i).click();
    await page.getByTestId('@onboarding/complete-onboarding').click();
    // the emulator's firmware can still trip the hash check before the settings took effect
    void clickIfShown(page, '@device-compromised/dismiss-button', 10000);
    log('onboarded');
};

const DiscoveryStateSchema = z.record(z.string(), z.object({ status: z.exactOptional(z.unknown()) })).nullable();

/** Resolves once every discovery is complete (an object keyed by device state, not an array). */
export const waitForDiscovery = async (page: Page, timeoutMs = 180000): Promise<void> => {
    const done = await until(
        async () => {
            const discovery = await readState(page, 'wallet.discovery', DiscoveryStateSchema.optional());
            const statuses = Object.values(discovery ?? {}).map(d => d.status);

            return statuses.length > 0 && statuses.every(s => s === 'complete');
        },
        timeoutMs,
        1000,
    );
    if (!done) throw new PrepError(`discovery did not complete in ${timeoutMs / 1000} s`, 1);
};

/**
 * suite/e2e's openDeviceSwitcher + addUnusedHiddenWallet: a new hidden wallet, its passphrase typed in Suite and
 * shown on the device for confirmation, then typed and confirmed once more.
 */
export const addHiddenWallet = async (page: Page, passphrase: string, log: Log = say): Promise<void> => {
    await page.getByTestId('@menu/switch-device').first().click();
    await page.getByTestId('@modal/switch-device').waitFor({ timeout: 30000 });
    await page.getByTestId('@switch-device/add-hidden-wallet-button').click();
    await page.getByTestId('@switch-device/add-new-hidden-wallet-button').click();
    await page.getByTestId('@passphrase-confirmation/step2-button').click();
    const input = page.getByTestId('@passphrase/input');
    for (let round = 0; round < 2; round++) {
        await input.waitFor({ state: 'visible', timeout: 60000 });
        await input.fill(passphrase);
        await page.getByTestId('@passphrase/hidden/submit-button').click();
        await input.waitFor({ state: 'hidden', timeout: 30000 });
        await confirmOnDevice('The next screen shows your passphrase.');
        await confirmOnDevice(passphrase);
    }
    log('hidden wallet opened');
};
