/**
 * device-flows — in-page part (web and desktop). A Trezor emulator from trezor-user-env (wiped and
 * seeded with <passphrase> before every session) is connected through the bridge; Suite runs
 * its own connect → authorize → discovery. The seed is settings only: devices, accounts and
 * transactions come from the device and the backend, like for a user.
 *
 * cfg.networks decides the backend: ['regtest'] is the local chain of trezor-user-env (identical
 * for every session, no internet in the measured path), ['btc', 'eth'] are the production servers.
 *
 * The clicks, the keystrokes and the presses on the emulator are driven from Node (scenario.mjs);
 * this file seeds, answers "is it on screen yet" and cleans up after an iteration.
 */
(() => {
    const H = window.__H;
    const CFG = Object.assign({ networks: ['regtest'], symbol: 'regtest', stableMs: 3000 }, H.CFG);
    const st = () => H.state();
    const dispatch = a => H.dispatch(a);
    const t0 = performance.now();
    const tid = id => document.querySelector(`[data-testid="${id}"]`);
    const pre = id => document.querySelector(`[data-testid^="${id}"]`);
    const enabled = el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true';

    const settingsPayload = () => ({
        supportedNetworks: CFG.networks,
        suiteSettings: {
            settings: {
                language: 'en-US',
                theme: { variant: 'light' },
                autodetect: { language: false, theme: false },
                debug: {},
            },
            flags: {
                initialRun: false,
                discreetModeCompleted: true,
                securityStepsHidden: true,
                hasSeenDisconnectTooltip: true,
            },
            evmSettings: undefined,
            seenDisconnectNotificationForDeviceIds: [],
        },
        devices: [],
        thp: undefined,
        bluetooth: undefined,
        accounts: [],
        walletSettings: { enabledNetworks: CFG.networks },
        tradingTrades: [],
        historicRates: [],
        graph: [],
        analytics: { enabled: false, confirmed: true, instanceId: 'perf', sessionId: 'perf', sessionStart: 1 },
        metadata: undefined,
        txs: [],
        phishing: [],
        phishingMetadata: undefined,
        messageSystem: undefined,
        backendSettings: [],
        sendFormDrafts: [],
        receive: [],
        formDrafts: [],
        coinjoinAccounts: [],
        coinjoinDebugSettings: undefined,
        tokenManagement: [],
        stellarContractTokens: [],
        persistentDeviceData: [],
        connect: undefined,
        explorer: [],
        bioAuth: undefined,
        firmware: undefined,
        suiteSyncSettings: undefined,
        suiteSyncOwners: [],
        suiteSyncQuotaManager: undefined,
        featureFeedback: undefined,
        discreetMode: { isActive: false },
        debug: undefined,
        earnOnboarding: [],
        tradeApiInstallSalt: undefined,
        referAFriend: undefined,
    });

    const device = () => st().device.selectedDevice;
    const deviceReady = () => {
        const d = device();

        return !!(d && d.connected && d.type === 'acquired' && d.state);
    };
    const discovery = () => Object.values(st().wallet.discovery || {});
    const discoveryDone = () => {
        const disc = discovery();

        return disc.length > 0 && disc.every(x => x.status === 'complete');
    };
    // June keeps a call's button requests on the device object, 26.12 in a map by device path
    const buttonRequests = () => {
        const s = st().device;
        const d = s.selectedDevice;
        if (!d) return [];
        if (s.buttonRequestsByPath) return s.buttonRequestsByPath[d.path] || [];

        return d.buttonRequests || [];
    };
    const account = (index = 0) =>
        st().wallet.accounts.find(a => a.symbol === CFG.symbol && a.accountType === 'normal' && a.index === index);
    const walletSynced = () =>
        deviceReady() && discoveryDone() && !!account(0) && !tid('@wallet/discovery-progress-bar');

    // marks of the first sync of the session: device acquired, discovery started, discovery complete
    const marks = {};
    const mark = name => {
        if (marks[name] === undefined) marks[name] = Math.round(performance.now() - t0);
    };
    const watch = () => {
        const d = device();
        if (d && d.connected && d.type === 'acquired') mark('acquired');
        if (d && d.state) mark('authorized');
        if (discovery().length) mark('discoveryStart');
        if (discoveryDone() && st().wallet.accounts.length) mark('discoveryDone');
    };
    // 26.12 asks about a Trezor it sees for the first time: answer like a returning user
    let deviceCheck = 0;
    const answerDeviceCheck = () => {
        const boxes = [...document.querySelectorAll('[data-testid^="@onboarding/device-check/checkbox/"]')];
        if (!boxes.length) return;
        mark('deviceCheckShown');
        for (const b of boxes) {
            const input = b.querySelector('input');
            if (!(input ? input.checked : b.getAttribute('aria-checked') === 'true')) b.click();
        }
        const go = tid('@onboarding/complete-onboarding');
        if (enabled(go)) {
            go.click();
            deviceCheck += 1;
            mark('deviceCheckAnswered');
        }
    };
    // a yearly rate such as "~2.95%" in the page content: it only appears once the staking server has answered
    const rateOnScreen = () => {
        const c = tid('@app/content');
        const m = c && c.innerText.match(/\d+(\.\d+)?\s?%/);

        return m ? parseFloat(m[0]) : null;
    };
    let flavor = null; // 'reveal' (June: the address appears with the device prompt) | 'verify' (26.12: shown at once, checked on demand)

    window.__A = {
        name: 'device-flows',
        ready: () => !!H.store(),

        async seed() {
            dispatch({ type: '@storage/load', payload: settingsPayload() });
            for (const t of [
                'suiteSettings/toggleFirmwareHashCheck',
                'suiteSettings/toggleFirmwareRevisionCheck',
                'suiteSettings/toggleDeviceAuthenticityCheck',
                'suiteSettings/toggleEntropyCheck',
            ])
                dispatch({ type: t, payload: false });
            H.store().subscribe(watch);

            return { networks: CFG.networks };
        },

        isReady() {
            if (!H.suiteReady()) return false;
            answerDeviceCheck();
            watch();

            return walletSynced();
        },

        async postInit() {
            const d = device();

            return {
                device: d && d.features && d.features.internal_model,
                firmware:
                    d &&
                    d.features &&
                    [d.features.major_version, d.features.minor_version, d.features.patch_version].join('.'),
                accounts: st().wallet.accounts.map(
                    a => `${a.symbol}/${a.accountType}/${a.index}:${a.history && a.history.total}`,
                ),
                deviceCheck,
                marks: Object.assign({}, marks),
                firstSyncMs:
                    marks.discoveryDone !== undefined && marks.discoveryStart !== undefined
                        ? marks.discoveryDone - marks.discoveryStart
                        : null,
            };
        },

        async accountShown(index, inject = true) {
            if (inject) H.injectCost();
            const rows = await H.waitFor(
                () => {
                    const r = st().router;
                    const p = r && r.params;
                    if (!(
                        r &&
                        r.route &&
                        r.route.name === 'wallet-index' &&
                        p &&
                        Number(p.accountIndex) === index &&
                        p.symbol === CFG.symbol
                    ))
                        return 0;

                    return document.querySelectorAll('[data-testid="@wallet/transaction-item"]').length;
                },
                { timeout: 30000, label: `account ${index} transactions` },
            );
            await H.settle(0);

            return { rows, domNodes: document.getElementsByTagName('*').length };
        },

        /** Receive is open: June offers "Show full address", 26.12 shows the address and offers to check it on the Trezor. */
        async receiveShown() {
            H.injectCost();
            flavor = await H.waitFor(
                () => {
                    if (H.routeName() !== 'wallet-receive') return null;
                    if (enabled(tid('@wallet/receive/reveal-address-button'))) return 'reveal';
                    if (tid('@wallet/receive/address') && enabled(tid('@wallet/receive/verify-address-button')))
                        return 'verify';

                    return null;
                },
                { timeout: 30000, label: 'receive page' },
            );
            await H.settle(0);

            return { flavor, addressOnScreen: tid('@wallet/receive/address') ? 1 : 0 };
        },

        /** Suite shows that the Trezor is waiting for a confirmation (n = requests already handled). */
        async devicePrompt(n = 0) {
            H.injectCost();
            const requests = await H.waitFor(
                () =>
                    buttonRequests().length > n && !!pre('@prompts/confirm-on-device') ? buttonRequests().length : 0,
                { timeout: 45000, label: 'device prompt' },
            );
            await H.settle(0);

            return {
                requests,
                codes: buttonRequests()
                    .map(r => r.code)
                    .join(','),
            };
        },

        /** The address was confirmed on the Trezor: June shows it as confirmed in the dialog, 26.12 closes the dialog. */
        async addressConfirmed() {
            H.injectCost();
            await H.waitFor(
                () => {
                    const m = st().modal;
                    if (flavor === 'reveal')
                        return !!(m && m.payload && m.payload.type === 'address' && m.payload.isConfirmed);

                    return m && m.context === '@modal/context-none' && !tid('@suite/modal/confirm-action-on-device');
                },
                { timeout: 45000, label: 'address confirmed' },
            );
            await H.settle(0);

            return { flavor, dialogOpen: tid('@modal/close-button') ? 1 : 0 };
        },

        async dialogClosed() {
            await H.waitFor(() => st().modal.context === '@modal/context-none' && !tid('@modal'), {
                timeout: 20000,
                label: 'dialog closed',
            });
            await H.settle(0);

            return { closed: 1 };
        },

        async sendShown() {
            H.injectCost();
            await H.waitFor(
                () => H.routeName() === 'wallet-send' && !!tid('outputs.0.amount') && !!tid('outputs.0.address'),
                { timeout: 30000, label: 'send form' },
            );
            await H.settle(0);

            return { form: 1, domNodes: document.getElementsByTagName('*').length };
        },

        /** Address and amount are in and the transaction is composed: the total is shown and "Review & send" can be clicked. */
        async filled(amount) {
            H.injectCost();
            const total = await H.waitFor(
                () => {
                    const el = tid('outputs.0.amount');
                    const sum = tid('@wallet/send/total-sent');
                    if (!(el && el.value === amount && enabled(tid('@send/review-button')) && sum)) return null;
                    const text = sum.textContent.replace(/[^0-9.]/g, '');

                    return Number(text) > Number(amount) ? text : null;
                },
                { timeout: 45000, label: `amount ${amount} composed` },
            );
            await H.settle(0);

            return { composed: 1, total: Number(total) };
        },

        /** After a press on the Trezor: the next prompt, or the signed transaction. */
        async nextPromptOrSigned(n) {
            const r = await H.waitFor(
                () => {
                    if (st().wallet.send.serializedTx && enabled(tid('@modal/send')))
                        return { signed: 1, requests: buttonRequests().length };
                    if (buttonRequests().length > n) return { signed: 0, requests: buttonRequests().length };

                    return null;
                },
                { timeout: 60000, label: 'next device prompt or signed transaction' },
            );
            if (r.signed) {
                H.injectCost();
                await H.settle(0);
            }

            return r;
        },

        async reviewClosed() {
            H.injectCost();
            await H.waitFor(
                () => !tid('@modal') && st().modal.context === '@modal/context-none' && !st().wallet.send.serializedTx,
                { timeout: 30000, label: 'review closed' },
            );
            await H.settle(0);

            return { closed: 1 };
        },

        async dashboardShown() {
            H.injectCost();
            await H.waitFor(() => H.routeName() === 'suite-index' && !!pre('@dashboard/'), {
                timeout: 30000,
                label: 'dashboard',
            });
            await H.settle(0);

            return { shown: 1 };
        },

        async switcherShown() {
            await H.waitFor(() => !!pre('@switch-device/wallet-on-index/0'), {
                timeout: 20000,
                label: 'device switcher',
            });
            await H.settle(0);

            return { shown: 1 };
        },

        /** The wallet is gone from Suite: no accounts, the switcher offers to add it again. */
        async ejected() {
            H.injectCost();
            await H.waitFor(
                () => st().wallet.accounts.length === 0 && enabled(tid('@switch-device/add-wallet-button')),
                { timeout: 30000, label: 'wallet ejected' },
            );
            await H.settle(0);

            return { accounts: st().wallet.accounts.length };
        },

        /** The wallet is back: authorized, every account found and loaded, the dashboard shows it. */
        async synced() {
            H.injectCost();
            await H.waitFor(
                () =>
                    walletSynced() &&
                    H.routeName() === 'suite-index' &&
                    !!pre('@dashboard/') &&
                    !pre('@switch-device/wallet-on-index/'),
                { timeout: 120000, label: 'wallet synced' },
            );
            await H.settle(0);
            const acc = st().wallet.accounts;

            return { accounts: acc.length, txs: acc.reduce((n, a) => n + ((a.history && a.history.total) || 0), 0) };
        },

        // ---- flows that need the production servers (cfg.networks btc + eth) ----
        /** Buy is open: the form is there and the list of providers and currencies has arrived. */
        async buyShown() {
            H.injectCost();
            await H.waitFor(
                () =>
                    H.routeName() === 'wallet-trading-buy' &&
                    !!tid('@trading/form/fiat-input') &&
                    !!(st().wallet.trading && st().wallet.trading.buy && st().wallet.trading.buy.buyInfo),
                { timeout: 60000, label: 'buy form' },
            );
            await H.settle(0);
            const b = st().wallet.trading.buy;

            return { form: 1, quotesAtOpen: (b.quotes || []).length };
        },

        /** Offers for the typed amount have arrived and the best one is on screen. */
        async quotesShown(amount) {
            H.injectCost();
            const n = await H.waitFor(
                () => {
                    const b = st().wallet.trading.buy;
                    const el = tid('@trading/form/fiat-input');
                    if (!(el && el.value === amount && !b.isLoading && b.quotes && b.quotes.length)) return 0;
                    const req = b.quotesRequest;
                    if (req && String(req.fiatStringAmount) !== amount) return 0;

                    return enabled(tid('@trading/form/buy-button')) ? b.quotes.length : 0;
                },
                { timeout: 60000, label: `offers for ${amount}` },
            );
            await H.settle(0);

            return { quotes: n };
        },

        async ethShown() {
            H.injectCost();
            await H.waitFor(
                () => {
                    const r = st().router;
                    const p = r && r.params;

                    return !!(
                        r &&
                        r.route &&
                        r.route.name === 'wallet-index' &&
                        p &&
                        p.symbol === 'eth' &&
                        Number(p.accountIndex) === 0 &&
                        tid('@wallet/menu/staking')
                    );
                },
                { timeout: 30000, label: 'eth account' },
            );
            await H.settle(0);

            return { rows: document.querySelectorAll('[data-testid="@wallet/transaction-item"]').length };
        },

        /** The staking page of the account with its yearly rate loaded from the staking server. */
        async stakingShown() {
            H.injectCost();
            const kind = await H.waitFor(
                () => {
                    if (H.routeName() !== 'wallet-staking' || !rateOnScreen()) return null;
                    if (tid('@wallet/staking/card')) return 'active';
                    if (enabled(tid('@wallet/staking/empty-card/start-staking-button'))) return 'empty';

                    return null;
                },
                { timeout: 60000, label: 'staking page' },
            );
            await H.settle(0);

            return { kind, rate: rateOnScreen() };
        },

        /** The Earn section with the staking rates loaded from the staking server. */
        async earnShown() {
            H.injectCost();
            const rate = await H.waitFor(() => (H.routeName() === 'suite-earn' ? rateOnScreen() : null), {
                timeout: 60000,
                label: 'earn section',
            });
            await H.settle(0);

            return { rate };
        },

        /** The typed amount became a send-form draft: remove it, so the form opens blank next time. */
        async after() {
            const drafts = Object.keys((st().wallet.send && st().wallet.send.drafts) || {});
            for (const accountKey of drafts)
                dispatch({ type: '@common/wallet-core/send/remove-draft', payload: { accountKey } });
            await H.settle(0);

            return {
                draftsRemoved: drafts.length,
                signedLeft: st().wallet.send.serializedTx ? 1 : 0,
                requestsLeft: buttonRequests().length,
            };
        },

        async reset() {
            await this.after();
            if (H.routeName() !== 'suite-index') await H.goto('suite-index');
            await H.waitFor(() => H.routeName() === 'suite-index', { timeout: 20000, label: 'dashboard' });
            await H.settle(0);

            return H.routeName() === 'suite-index' && walletSynced();
        },

        verify() {
            const d = device();
            const a = account(0);

            return {
                device: d && d.features && d.features.internal_model,
                connected: !!(d && d.connected),
                accounts: st().wallet.accounts.length,
                txs0: a && a.history && a.history.total,
                balance0: a && a.formattedBalance,
                route: H.routeName(),
                flavor,
                signedLeft: st().wallet.send.serializedTx ? 1 : 0,
            };
        },
        // exploration helpers
        debug: () => ({
            route: H.routeName(),
            requests: buttonRequests(),
            modal: st().modal,
            marks,
            flavor,
            synced: walletSynced(),
            send: Object.keys(st().wallet.send || {}),
            serializedTx: !!st().wallet.send.serializedTx,
        }),
    };
})();
