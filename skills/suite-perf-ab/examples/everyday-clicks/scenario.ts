/**
 * everyday-clicks — Node part. One iteration is a short walk through the app, every step a trusted
 * click or keystroke (so Event Timing records it and inpMs is real):
 *
 *   open      dashboard → an account in the menu, until its transaction list is on screen
 *   switch    → another account in the menu, until its list is on screen
 *   send      → Send, until the form's amount field is on screen
 *   type      type an amount into the form (seven keystrokes, 40 ms apart)
 *   settings  → Settings in the main menu, until the settings page is on screen
 *   back      → Dashboard in the main menu, until the dashboard is on screen
 *
 * cfg.rich accounts hold cfg.txs stored transactions each; an iteration uses two of them and two
 * warm-up iterations visit all four, so every measured click is a repeat visit (code and data
 * already in memory). The first click after start-up is the `first` pass: k 1, no warm-up.
 *
 *   sizes: --cfg.accounts=6 --cfg.txs=200 (usual) vs --cfg.accounts=40 --cfg.txs=1000 (large)
 */
import type { PwElectronApp, ScenarioIterInfo, ScenarioModule, SessionIterRecord } from '../../rig/schemas.ts';

interface PerfBackendState {
    calls: Record<string, number>;
    wrapped: string[];
    scan: () => void;
    timer: NodeJS.Timeout;
}

declare global {
    var __perfBackend: PerfBackendState | undefined;
}

const RICH = 4;
const pair = (it: ScenarioIterInfo): [number, number] => [(2 * it.n) % RICH, (2 * it.n + 1) % RICH];
const menu = (i: number): string => `[data-testid="@account-menu/btc/normal/${i}"]`;
const AMOUNT = '[data-testid="outputs.0.amount"]';
const amountOf = (it: ScenarioIterInfo): string => `0.0${String(1000 + (it.n % 9000))}`;
const field = (rec: SessionIterRecord, name: string, key: string): unknown => rec.phases[name]?.[key];
const numField = (rec: SessionIterRecord, name: string, key: string): number => {
    const v = field(rec, name, key);

    return typeof v === 'number' ? v : 0;
};
const textVal = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined
        ? String(v)
        : JSON.stringify(v);

/**
 * Desktop: the stand-in backend lives in the main process, where the renderer's connect calls
 * arrive as `TrezorConnect/<instance>/request` IPC messages ([responseEvent, method, args]) and are
 * answered with reply(responseEvent, { success, payload }) — the same on June and on 26.12. The
 * calls page.js replaces on web are answered here after the same 25 ms; every other call goes to
 * the app's own handler. A timer keeps looking for new instances (a renderer reload creates one).
 */
const FAILING = [
    'getAccountInfo',
    'blockchainGetFiatRatesForTimestamps',
    'blockchainGetAccountBalanceHistory',
    'blockchainSubscribe',
    'blockchainEstimateFee',
];
const mainProcessBackend = async (app: PwElectronApp): Promise<void> => {
    const wrapped = await app.evaluate(
        ({ ipcMain }, { failing, delayMs }) => {
            if (!globalThis.__perfBackend) {
                const calls: Record<string, number> = {};
                const wrappedChannels: string[] = [];
                const wrap = (name: string): void => {
                    const originals = ipcMain.listeners(name);
                    ipcMain.removeAllListeners(name);
                    ipcMain.on(name, (event, message) => {
                        if (!Array.isArray(message)) {
                            for (const listener of originals) listener(event, message);

                            return;
                        }
                        const responseEvent: unknown = message[0];
                        const method: unknown = message[1];
                        const args: unknown = message[2];
                        if (typeof responseEvent !== 'string' || typeof method !== 'string') {
                            for (const listener of originals) listener(event, message);

                            return;
                        }
                        const answer = (payload: unknown): void => {
                            setTimeout(() => event.reply(responseEvent, { success: true, payload }), delayMs);
                        };
                        if (failing.includes(method)) {
                            calls[method] = (calls[method] ?? 0) + 1;
                            answer({ success: false, payload: { error: 'perf: offline' } });
                        } else if (method === 'blockchainGetCurrentFiatRates') {
                            const arg0: unknown = Array.isArray(args) ? args[0] : null;
                            const currencies =
                                typeof arg0 === 'object' &&
                                arg0 !== null &&
                                'currencies' in arg0 &&
                                Array.isArray(arg0.currencies)
                                    ? arg0.currencies
                                    : null;
                            const currency =
                                currencies && typeof currencies[0] === 'string' && currencies[0]
                                    ? currencies[0]
                                    : 'usd';
                            event.reply(responseEvent, {
                                success: true,
                                payload: {
                                    success: true,
                                    payload: {
                                        ts: Math.floor(Date.now() / 1000),
                                        rates: { [currency]: 61000 },
                                    },
                                },
                            });
                        } else {
                            for (const listener of originals) listener(event, message);
                        }
                    });
                    wrappedChannels.push(name);
                };
                const scan = (): void => {
                    for (const name of ipcMain.eventNames()) {
                        if (
                            typeof name === 'string' &&
                            /^TrezorConnect\/.+\/request$/.test(name) &&
                            !wrappedChannels.includes(name)
                        )
                            wrap(name);
                    }
                };
                const timer = setInterval(scan, 500);
                timer.unref();
                globalThis.__perfBackend = { calls, wrapped: wrappedChannels, scan, timer };
            }
            globalThis.__perfBackend.scan();

            return globalThis.__perfBackend.wrapped;
        },
        { failing: FAILING, delayMs: 25 },
    );
    console.log(
        `[everyday-clicks] main-process stand-in backend on ${wrapped.length ? wrapped.join(', ') : 'no TrezorConnect channel yet (the timer keeps looking)'}`,
    );
};

const scenario: ScenarioModule = {
    name: 'everyday-clicks',
    description:
        'Open an account, switch to another, open Send, type an amount, open Settings and go back to the dashboard (trusted clicks and keystrokes).',
    page: 'page.js',
    cfg: { accounts: 6, rich: RICH, txs: 200 },
    k: 8,
    rates: [4, 1],
    warmup: 2,
    route: 'suite-index',
    nodeSetup: async ({ app, target }) => {
        if (target === 'desktop' && app) await mainProcessBackend(app);
    },
    phases: [
        {
            name: 'open',
            node: async ({ page, ev, it }) => {
                const [a] = pair(it);
                await page.click(menu(a));

                return ev(`window.__A.accountShown(${JSON.stringify(a)})`);
            },
        },
        {
            name: 'switch',
            node: async ({ page, ev, it }) => {
                const [, b] = pair(it);
                await page.click(menu(b));

                return ev(`window.__A.accountShown(${JSON.stringify(b)})`);
            },
        },
        {
            name: 'send',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@wallet/menu/wallet-send"]');

                return ev('window.__A.sendShown()');
            },
        },
        {
            name: 'type',
            node: async ({ page, ev, it }) => {
                const text = amountOf(it);
                await page.click(AMOUNT);
                await page.keyboard.type(text, { delay: 40 });

                return ev(`window.__A.typed(${JSON.stringify(text)})`);
            },
        },
        {
            name: 'settings',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@suite/menu/settings"]');

                return ev('window.__A.settingsShown()');
            },
        },
        {
            name: 'back',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@suite/menu/suite-index"]');

                return ev('window.__A.dashboardShown()');
            },
        },
    ],
    headline: [
        { key: 'open.ms', label: 'Open an account, until its list is on screen', unit: 'ms', dir: 'lower' },
        { key: 'open.taskMs', label: 'Main-thread CPU, open an account', unit: 'ms', dir: 'lower' },
        { key: 'open.inpMs', label: 'Click to next paint, open an account', unit: 'ms', dir: 'lower' },
        { key: 'switch.ms', label: 'Switch to another account', unit: 'ms', dir: 'lower' },
        { key: 'switch.taskMs', label: 'Main-thread CPU, switch account', unit: 'ms', dir: 'lower' },
        { key: 'send.ms', label: 'Open Send, until the form is on screen', unit: 'ms', dir: 'lower' },
        { key: 'send.taskMs', label: 'Main-thread CPU, open Send', unit: 'ms', dir: 'lower' },
        { key: 'type.inpMs', label: 'Slowest keystroke to next paint, typing an amount', unit: 'ms', dir: 'lower' },
        { key: 'type.taskMs', label: 'Main-thread CPU, typing an amount', unit: 'ms', dir: 'lower' },
        { key: 'settings.ms', label: 'Open Settings', unit: 'ms', dir: 'lower' },
        { key: 'settings.taskMs', label: 'Main-thread CPU, open Settings', unit: 'ms', dir: 'lower' },
        { key: 'back.ms', label: 'Back to the dashboard', unit: 'ms', dir: 'lower' },
        { key: 'back.taskMs', label: 'Main-thread CPU, back to the dashboard', unit: 'ms', dir: 'lower' },
    ],
    valid: rec => {
        if (!(numField(rec, 'open', 'rows') > 0)) return 'open: transaction list did not render';
        if (!(numField(rec, 'switch', 'rows') > 0)) return 'switch: transaction list did not render';
        if (!field(rec, 'send', 'form')) return 'send: form did not render';
        if (!field(rec, 'type', 'typed')) return 'type: amount not in the field';
        if (!field(rec, 'settings', 'shown')) return 'settings: page did not render';
        if (!field(rec, 'back', 'shown')) return 'back: dashboard did not render';

        return true;
    },
    line: rec =>
        `rows ${textVal(field(rec, 'open', 'rows'))}/${textVal(field(rec, 'switch', 'rows'))} inp ${textVal(field(rec, 'open', 'inpMs'))}/${textVal(field(rec, 'type', 'inpMs'))}`,
};

export default scenario;
