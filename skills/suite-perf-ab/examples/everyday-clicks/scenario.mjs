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
const RICH = 4;
const pair = it => [(2 * it.n) % RICH, (2 * it.n + 1) % RICH];
const menu = i => `[data-testid="@account-menu/btc/normal/${i}"]`;
const AMOUNT = '[data-testid="outputs.0.amount"]';
const amountOf = it => `0.0${String(1000 + (it.n % 9000))}`;
const ok = (rec, name, key) => rec.phases[name] && rec.phases[name][key];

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
const mainProcessBackend = async app => {
    const wrapped = await app.evaluate(
        ({ ipcMain }, { failing, delayMs }) => {
            if (!globalThis.__perfBackend) {
                const state = (globalThis.__perfBackend = { calls: {}, wrapped: [] });
                const wrap = name => {
                    const originals = ipcMain.listeners(name);
                    ipcMain.removeAllListeners(name);
                    ipcMain.on(name, (event, message) => {
                        const [responseEvent, method, args] = message;
                        const answer = payload =>
                            setTimeout(() => event.reply(responseEvent, { success: true, payload }), delayMs);
                        if (failing.includes(method)) {
                            state.calls[method] = (state.calls[method] || 0) + 1;
                            answer({ success: false, payload: { error: 'perf: offline' } });
                        } else if (method === 'blockchainGetCurrentFiatRates') {
                            const currencies = args && args[0] && args[0].currencies;
                            event.reply(responseEvent, {
                                success: true,
                                payload: {
                                    success: true,
                                    payload: {
                                        ts: Math.floor(Date.now() / 1000),
                                        rates: { [(currencies && currencies[0]) || 'usd']: 61000 },
                                    },
                                },
                            });
                        } else {
                            for (const listener of originals) listener(event, message);
                        }
                    });
                    state.wrapped.push(name);
                };
                state.scan = () => {
                    for (const name of ipcMain.eventNames()) {
                        if (
                            typeof name === 'string' &&
                            /^TrezorConnect\/.+\/request$/.test(name) &&
                            !state.wrapped.includes(name)
                        )
                            wrap(name);
                    }
                };
                state.timer = setInterval(state.scan, 500);
                if (state.timer.unref) state.timer.unref();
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

export default {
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

                return ev(i => window.__A.accountShown(i), a);
            },
        },
        {
            name: 'switch',
            node: async ({ page, ev, it }) => {
                const [, b] = pair(it);
                await page.click(menu(b));

                return ev(i => window.__A.accountShown(i), b);
            },
        },
        {
            name: 'send',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@wallet/menu/wallet-send"]');

                return ev(() => window.__A.sendShown());
            },
        },
        {
            name: 'type',
            node: async ({ page, ev, it }) => {
                const text = amountOf(it);
                await page.click(AMOUNT);
                await page.keyboard.type(text, { delay: 40 });

                return ev(t => window.__A.typed(t), text);
            },
        },
        {
            name: 'settings',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@suite/menu/settings"]');

                return ev(() => window.__A.settingsShown());
            },
        },
        {
            name: 'back',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@suite/menu/suite-index"]');

                return ev(() => window.__A.dashboardShown());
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
        if (!(ok(rec, 'open', 'rows') > 0)) return 'open: transaction list did not render';
        if (!(ok(rec, 'switch', 'rows') > 0)) return 'switch: transaction list did not render';
        if (!ok(rec, 'send', 'form')) return 'send: form did not render';
        if (!ok(rec, 'type', 'typed')) return 'type: amount not in the field';
        if (!ok(rec, 'settings', 'shown')) return 'settings: page did not render';
        if (!ok(rec, 'back', 'shown')) return 'back: dashboard did not render';

        return true;
    },
    line: rec =>
        `rows ${ok(rec, 'open', 'rows')}/${ok(rec, 'switch', 'rows')} inp ${ok(rec, 'open', 'inpMs')}/${ok(rec, 'type', 'inpMs')}`,
};
