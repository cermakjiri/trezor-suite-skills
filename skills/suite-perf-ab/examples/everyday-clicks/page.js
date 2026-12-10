/**
 * everyday-clicks — in-page part (web and desktop), adapted from examples/account-switch.
 *
 * Seeded (store only, byte-identical on both sides): CFG.accounts BTC accounts in the menu, the
 * first CFG.rich of them with CFG.txs stored transactions each, plus three accounts of other kinds.
 * The phases are driven from Node with trusted clicks and keystrokes (scenario.mjs); this file
 * seeds, mocks the backend, answers "is it on screen yet" and clears the send-form draft after
 * every iteration, so the form opens blank each time.
 */
(() => {
    const H = window.__H;
    const CFG = Object.assign({ accounts: 6, rich: 4, txs: 200, remember: true }, H.CFG);
    const RICH = Math.min(Number(CFG.rich) || 4, Number(CFG.accounts));
    const DS = '1stTestnetAddress@device_id:0';
    const TX_PER_PAGE = 25;
    const st = () => H.state();
    const dispatch = a => H.dispatch(a);
    const { settle } = H;

    const features = {
        vendor: 'trezor.io',
        major_version: 2,
        minor_version: 8,
        patch_version: 7,
        bootloader_mode: null,
        device_id: 'device_id',
        pin_protection: true,
        passphrase_protection: false,
        language: 'en-US',
        label: 'Perf Trezor',
        initialized: true,
        revision: 'df0963ec',
        bootloader_hash: null,
        imported: null,
        unlocked: true,
        firmware_present: null,
        backup_availability: 'NotAvailable',
        flags: 0,
        model: 'T',
        internal_model: 'T2T1',
        fw_major: null,
        fw_minor: null,
        fw_patch: null,
        fw_vendor: null,
        unfinished_backup: false,
        no_backup: false,
        recovery_status: 'Nothing',
        capabilities: [
            'Capability_Bitcoin',
            'Capability_Bitcoin_like',
            'Capability_Binance',
            'Capability_Cardano',
            'Capability_Crypto',
            'Capability_EOS',
            'Capability_Ethereum',
            'Capability_Monero',
            'Capability_NEM',
            'Capability_Ripple',
            'Capability_Stellar',
            'Capability_Tezos',
            'Capability_U2F',
            'Capability_Shamir',
            'Capability_ShamirGroups',
            'Capability_PassphraseEntry',
            'Capability_Solana',
            'Capability_Translations',
        ],
        backup_type: 'Bip39',
        sd_card_present: false,
        sd_protection: false,
        wipe_code_protection: false,
        session_id: 'session_id',
        passphrase_always_on_device: false,
        safety_checks: 'Strict',
        auto_lock_delay_ms: 60000,
        display_rotation: 'North',
        experimental_features: false,
    };
    const device = {
        descriptor: { apiType: 'usb', id: 'device_id' },
        id: 'device_id',
        path: '',
        label: 'Perf Trezor',
        firmware: 'valid',
        status: 'available',
        mode: 'normal',
        type: 'acquired',
        state: { staticSessionId: DS, sessionId: 'session_id', useEmptyPassphrase: true },
        features,
        unavailableCapabilities: {},
        firmwareType: 'Universal',
        name: 'Trezor Model T',
        availableTranslations: [],
        useEmptyPassphrase: true,
        remember: !!CFG.remember,
        connected: false,
        available: false,
        instance: undefined,
        ts: 1,
        buttonRequests: [],
        metadata: { status: 'disabled' },
        authenticityChecks: { firmwareRevision: { success: true }, firmwareHash: { success: true } },
        error: undefined,
        passwords: {},
    };

    const RATES = { btc: 61000, eth: 3100, ltc: 85 };
    // An account key is `${descriptor}-${symbol}-${deviceState}`: no dashes in the parts.
    const descriptorOf = (symbol, accountType, i) =>
        symbol + accountType + 'xpubDESCRIPTOR' + String(i).padStart(4, '0');
    const addr = (tag, i) => ('bc1q' + tag + String(i).padStart(6, '0') + 'perfaddressxxxxxxxxxxxxxxx').slice(0, 42);
    const hex = (prefix, i, len) => (prefix + String(i).padStart(len - prefix.length, '0')).slice(0, len);

    const mkAccount = (symbol, networkType, accountType, pathPrefix, i, txTotal) => {
        const d = descriptorOf(symbol, accountType, i);
        const b = 100000 + i * 137;
        const path = pathPrefix + i + "'";

        return {
            deviceState: DS,
            key: d + '-' + symbol + '-' + DS,
            index: i,
            path,
            descriptor: d,
            accountType,
            symbol,
            empty: false,
            visible: true,
            balance: String(b * 1000),
            availableBalance: String(b * 1000),
            formattedBalance: ((b * 1000) / 1e8).toFixed(8),
            tokens: [],
            utxo: [],
            addresses:
                networkType === 'bitcoin'
                    ? {
                          change: [{ address: addr('chg', i), path: path + '/1/0', transfers: 3 }],
                          used: [{ address: addr('rcv', i), path: path + '/0/0', transfers: 4 }],
                          unused: [{ address: addr('new', i), path: path + '/0/1', transfers: 0 }],
                      }
                    : undefined,
            history: { total: txTotal, unconfirmed: 0, tokens: 0 },
            metadata: { key: d },
            page: { index: 1, size: TX_PER_PAGE, total: Math.max(1, Math.ceil(txTotal / TX_PER_PAGE)) },
            marker: undefined,
            stellarCursor: undefined,
            misc: networkType === 'ethereum' ? { nonce: '3' } : undefined,
            networkType,
            accountLabel: undefined,
        };
    };
    // CFG.accounts BTC native segwit accounts, the first RICH with CFG.txs transactions each, plus a few unrelated ones
    const makeAccounts = () => {
        const out = [];
        for (let i = 0; i < CFG.accounts; i++)
            out.push(mkAccount('btc', 'bitcoin', 'normal', "m/84'/0'/", i, i < RICH ? CFG.txs : 3));
        out.push(mkAccount('btc', 'bitcoin', 'segwit', "m/49'/0'/", 0, 4));
        out.push(mkAccount('eth', 'ethereum', 'normal', "m/44'/60'/0'/0/", 0, 6));
        out.push(mkAccount('ltc', 'bitcoin', 'normal', "m/84'/2'/", 0, 5));

        return out;
    };
    // Every account has days of its own (12 h apart, one block per account): Suite keys historic fiat
    // rates by the rounded hour in one map, and timestamps shared between accounts would let one
    // account's rates answer another's. The spacing keeps the transaction list's day groups.
    const STEP = 43200;
    const T0 = 1759000000 - (1759000000 % 3600);
    const blockTimeOf = (acc, i) => T0 - (acc * CFG.txs + i) * STEP;
    // a realistic BTC transaction as connect returns it: 2 inputs, 2 outputs, ~1.3 KB of JSON
    // 10,001 sat plus 11 sat per account: the newest row (a received one) of account n reads 0.000100xx, different for every account
    const amountOf = (acc, i) => 10001 + acc * 11 + ((i * 7919) % 900000);
    const firstAmount = acc => String(Number((amountOf(acc, 0) / 1e8).toFixed(8)));
    const ROW = '[data-testid="@wallet/transaction-item"]';
    const AMOUNT = '[data-testid="outputs.0.amount"]';
    const mkTx = (acc, i) => {
        const recv = i % 3 !== 1;
        const amount = amountOf(acc, i);
        const fee = 141 + (i % 50) * 3;
        const prevValue = amount + fee + 54321 + (i % 1000);
        const change = prevValue - amount - fee;
        const own = addr('rcv', acc);
        const other = addr('ext', i);
        const outOwn = recv ? [true, false] : [false, true];

        return {
            type: recv ? 'recv' : 'sent',
            txid: hex('a' + String(acc).padStart(3, '0') + 'f', i, 64),
            blockTime: blockTimeOf(acc, i),
            blockHeight: 915000 - i,
            blockHash: hex('00000000000000000001b', i, 64),
            lockTime: 914999 - i,
            amount: String(amount),
            fee: String(fee),
            totalSpent: String(recv ? amount : amount + fee),
            targets: [
                {
                    n: 0,
                    addresses: [recv ? own : other],
                    isAddress: true,
                    amount: String(amount),
                    isAccountTarget: recv ? true : undefined,
                },
            ],
            tokens: [],
            internalTransfers: [],
            rbf: false,
            feeRate: (fee / 141).toFixed(2),
            size: 222,
            vsize: 141,
            details: {
                vin: [
                    {
                        txid: hex('b' + String(acc).padStart(3, '0') + 'e', i, 64),
                        vout: 1,
                        sequence: 4294967293,
                        n: 0,
                        addresses: [recv ? other : own],
                        isAddress: true,
                        isOwn: recv ? undefined : true,
                        value: String(prevValue - 20000),
                    },
                    {
                        txid: hex('c' + String(acc).padStart(3, '0') + 'd', i, 64),
                        vout: 0,
                        sequence: 4294967293,
                        n: 1,
                        addresses: [recv ? other : own],
                        isAddress: true,
                        isOwn: recv ? undefined : true,
                        value: '20000',
                    },
                ],
                vout: [
                    {
                        value: String(amount),
                        n: 0,
                        hex: '0014' + hex('d', i, 40),
                        addresses: [recv ? own : other],
                        isAddress: true,
                        isOwn: outOwn[0] || undefined,
                    },
                    {
                        value: String(change),
                        n: 1,
                        hex: '0014' + hex('e', i, 40),
                        addresses: [recv ? other : addr('chg', acc)],
                        isAddress: true,
                        isOwn: outOwn[1] || undefined,
                    },
                ],
                size: 222,
                totalInput: String(prevValue),
                totalOutput: String(amount + change),
            },
        };
    };
    // balance history in the stored (formatted) shape, so the dashboard graph renders from the seed
    const mkGraph = accounts =>
        accounts.map((a, idx) => {
            const now = new Date();
            const data = [];
            let balance = 0;
            for (let m = 11; m >= 0; m--) {
                const time = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m, 1) / 1000;
                const received = ((idx % 5) + 1) * ((m % 3) + 1) * 0.02;
                const sent = m % 2 ? 0.01 * ((idx % 3) + 1) : 0;
                balance += received - sent;
                const rate = RATES[a.symbol] * (1 + 0.15 * Math.sin(m / 2));
                data.push({
                    time,
                    txs: 1 + (m % 3),
                    received: received.toFixed(8),
                    sent: sent.toFixed(8),
                    sentToSelf: '0',
                    rates: { usd: rate, eur: rate * 0.92 },
                    balance: balance.toFixed(8),
                });
            }

            return {
                account: { descriptor: a.descriptor, deviceState: DS, symbol: a.symbol },
                isLoading: false,
                error: false,
                data,
            };
        });
    // Keys follow packages/suite/src/storage/loadStoragePayload.ts. supportedNetworks, earnOnboarding,
    // stellarContractTokens and language 'en-US' are required, or a storage-load reducer throws inside
    // createMiddleware's try/catch and the whole seed silently no-ops. Re-check against the
    // revisions under test: a new slice in the payload means a new key here.
    const basePayload = accounts => ({
        supportedNetworks: ['btc', 'ltc', 'eth'],
        suiteSettings: {
            settings: { language: 'en-US', theme: { variant: 'light' }, autodetect: { language: false, theme: false } },
            flags: { initialRun: false, discreetModeCompleted: true, securityStepsHidden: true },
            evmSettings: undefined,
            seenDisconnectNotificationForDeviceIds: [],
        },
        devices: [device],
        thp: undefined,
        bluetooth: undefined,
        accounts,
        walletSettings: { enabledNetworks: ['btc', 'eth', 'ltc'] },
        tradingTrades: [],
        historicRates: [],
        graph: mkGraph(accounts),
        analytics: { enabled: false, confirmed: true, instanceId: 'perf', sessionId: 'perf', sessionStart: 1 },
        metadata: undefined,
        txs: storedTxs(accounts),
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

    // stored rows as the txs object store holds them: { tx: <WalletAccountTransaction>, order }
    const storedTxs = accounts =>
        accounts
            .filter(a => a.symbol === 'btc' && a.accountType === 'normal')
            .flatMap(a => {
                const rows = [];
                for (let i = 0; i < (a.index < RICH ? CFG.txs : 3); i++)
                    rows.push({
                        order: i,
                        tx: Object.assign(mkTx(a.index, i), {
                            descriptor: a.descriptor,
                            symbol: a.symbol,
                            deviceState: DS,
                        }),
                    });

                return rows;
            });

    const calls = {};
    // Desktop: the June build keeps its connect object inside the bundle, out of reach, so on desktop
    // both sides get the same stand-in backend one layer lower, in the main process (scenario.mjs
    // nodeSetup), and this page leaves the connect object alone.
    const isDesktop = () => !!(H.RUN && H.RUN.target === 'desktop');
    const pageConnect = () => (isDesktop() ? null : H.connect());
    // no backend: every connect call answers the same way on both sides
    const installConnectMocks = () => {
        if (isDesktop()) return 'main process';
        const tc = pageConnect();
        if (!tc || tc.__perfMocked) return false;
        const offline = name => async () => {
            calls[name] = (calls[name] || 0) + 1;
            // a backend never answers within the same tick: the June build freezes its main thread when
            // a failed call resolves at once (seen in the smoke run), so every stand-in answer takes 25 ms
            await new Promise(r => setTimeout(r, 25));

            return { success: false, payload: { error: 'perf: offline' } };
        };
        for (const m of [
            'getAccountInfo',
            'blockchainGetFiatRatesForTimestamps',
            'blockchainGetAccountBalanceHistory',
            'blockchainSubscribe',
            'blockchainEstimateFee',
        ])
            tc[m] = offline(m);
        tc.blockchainGetCurrentFiatRates = async ({ currencies }) => ({
            success: true,
            payload: { ts: Math.floor(Date.now() / 1000), rates: { [(currencies && currencies[0]) || 'usd']: 61000 } },
        });
        tc.__perfMocked = true;

        return true;
    };
    let transportFrozen = false;
    const fakeTransport = () => {
        const tc = pageConnect();
        if (!transportFrozen && tc && typeof tc.removeAllListeners === 'function') {
            try {
                tc.removeAllListeners('TRANSPORT_EVENT');
            } catch {
                // desktop: the IPC proxy may not be up yet; the dispatch below is what matters
            }
            transportFrozen = true;
        }
        const t = st().suite.transport;
        if (t && t.transports && t.transports.length) return false;
        dispatch({ type: 'transport-start', payload: { apiType: 'usb', type: 'BridgeTransport', version: '3.0.0' } });

        return true;
    };

    window.__A = {
        name: 'everyday-clicks',
        ready: () => !!H.store() && (isDesktop() || !!H.connect()),

        async seed() {
            const accounts = makeAccounts();
            dispatch({ type: '@storage/load', payload: basePayload(accounts) });
            dispatch({ type: '@suite/device/updateSelectedDevice', payload: device });
            await settle(200);

            return { accounts: st().wallet.accounts.length, txsPerAccount: CFG.txs };
        },

        async postInit() {
            fakeTransport();

            return {
                mocks: installConnectMocks(),
                stored: Object.values(st().wallet.transactions.transactions || {}).map(a => a.length),
            };
        },

        /**
         * Called from scenario.mjs after the click: resolves when the account's own list is on screen.
         * Amounts differ per account (mkTx), so the first row's text tells this account's list from
         * the previous one's, which stays on screen until React has rendered the new one.
         */
        async accountShown(index) {
            H.injectCost(); // the rig control: a known cost per interaction
            const want = firstAmount(index);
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
                        p.symbol === 'btc'
                    ))
                        return 0;
                    const list = document.querySelectorAll(ROW);
                    if (!list.length || !list[0].textContent.includes(want)) return 0;

                    return list.length;
                },
                { timeout: 20000, label: `account ${index} transactions (${want})` },
            );
            await H.settle(0);

            return { rows, domNodes: document.getElementsByTagName('*').length };
        },

        async sendShown() {
            H.injectCost();
            await H.waitFor(() => H.routeName() === 'wallet-send' && !!document.querySelector(AMOUNT), {
                timeout: 20000,
                label: 'send form',
            });
            await H.settle(0);

            return { form: true, domNodes: document.getElementsByTagName('*').length };
        },

        /** The amount is in the field; the form then validates and composes, which the 300 ms keep in the window. */
        async typed(text) {
            H.injectCost();
            await H.waitFor(
                () => {
                    const el = document.querySelector(AMOUNT);

                    return !!el && el.value === text;
                },
                { timeout: 20000, label: `amount ${text}` },
            );
            await H.settle(300);

            return { typed: true };
        },

        async settingsShown() {
            H.injectCost();
            await H.waitFor(
                () => H.routeName() === 'settings-index' && !!document.querySelector('[data-testid^="@settings/"]'),
                { timeout: 20000, label: 'settings' },
            );
            await H.settle(0);

            return { shown: true, domNodes: document.getElementsByTagName('*').length };
        },

        async dashboardShown() {
            H.injectCost();
            await H.waitFor(
                () => H.routeName() === 'suite-index' && !!document.querySelector('[data-testid^="@dashboard/"]'),
                { timeout: 20000, label: 'dashboard' },
            );
            await H.settle(0);

            return { shown: true, domNodes: document.getElementsByTagName('*').length };
        },

        /** The typed amount became a send-form draft: remove it, so the form opens blank next time. */
        async after() {
            const drafts = Object.keys((st().wallet.send && st().wallet.send.drafts) || {});
            for (const accountKey of drafts)
                dispatch({ type: '@common/wallet-core/send/remove-draft', payload: { accountKey } });
            await H.settle(0);

            return {
                draftsRemoved: drafts.length,
                draftsLeft: Object.keys((st().wallet.send && st().wallet.send.drafts) || {}).length,
            };
        },

        // after a discarded attempt the app may be left anywhere: every iteration starts on the dashboard
        async reset() {
            await this.after();
            if (H.routeName() !== 'suite-index') await H.goto('suite-index');
            await H.waitFor(() => H.routeName() === 'suite-index', { timeout: 20000, label: 'dashboard' });
            await H.settle(0);

            return H.routeName() === 'suite-index';
        },

        verify() {
            const s = st();

            return {
                accounts: s.wallet.accounts.length,
                route: H.routeName(),
                drafts: Object.keys((s.wallet.send && s.wallet.send.drafts) || {}).length,
                calls: Object.assign({}, calls),
            };
        },
    };
})();
