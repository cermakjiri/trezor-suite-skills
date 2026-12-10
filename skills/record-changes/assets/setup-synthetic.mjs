// Setup, not recorded, no device: run with RC_DEVICE=none. A fresh profile seeded through Suite's automation tools
// (`suite.seed`) with a remembered Trezor and the accounts below, then Home. Use it when the change is Suite's own
// rendering or state and the device adds nothing, or when other sessions keep taking the shared emulator.
// The account backend stays live: a public address loads its real history, and an account sync can overwrite what a
// flow sets, so flows re-apply their inputs with `hold()` (lib.mjs) before reading.
import { APP, connect, enableAutomationTools, pinExperimentVariant, sleep, state, suiteTool } from './lib.mjs';

const { browser, context, page } = await connect();
await enableAutomationTools(context);
await page.goto(APP);

const build = await suiteTool(page, 'suite.build');
for (let i = 0; i < 150 && !(await suiteTool(page, 'suite.ready')).ready; i++) await sleep(200);

// The device: a remembered (view-only) Trezor, disconnected. An account key is `${descriptor}-${symbol}-${deviceState}`.
const DS = 'rcStaticSessionId@device_id:0';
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
    label: 'My Trezor',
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
        'Capability_Crypto',
        'Capability_Ethereum',
        'Capability_PassphraseEntry',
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
    label: 'My Trezor',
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
    remember: true,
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

// One Ethereum account on the all-all seed's first address. Add more in the same shape (bitcoin accounts also need
// `addresses` and `utxo`; see suite-perf-ab's examples/everyday-clicks/page.js for a full set with transactions).
const descriptor = '0x73d0385F4d8E00C5e6504C6030F47BF6212736A8';
const accounts = [
    {
        deviceState: DS,
        key: `${descriptor}-eth-${DS}`,
        index: 0,
        path: "m/44'/60'/0'/0/0",
        descriptor,
        accountType: 'normal',
        symbol: 'eth',
        networkType: 'ethereum',
        empty: false,
        visible: true,
        balance: '0',
        availableBalance: '0',
        formattedBalance: '0',
        tokens: [],
        utxo: undefined,
        addresses: undefined,
        history: { total: 0, unconfirmed: 0, tokens: 0 },
        metadata: { key: descriptor },
        page: { index: 1, size: 25, total: 1 },
        marker: undefined,
        misc: { nonce: '0' },
        accountLabel: undefined,
    },
];
const networks = [...new Set(accounts.map(a => a.symbol))];

// suite.seed fills every storage key left out from suite.storageDefaults and dispatches one @storage/load.
const seeded = await suiteTool(page, 'suite.seed', {
    storage: {
        supportedNetworks: networks,
        walletSettings: { enabledNetworks: networks },
        suiteSettings: {
            settings: { language: 'en-US', theme: { variant: 'light' }, autodetect: { language: false, theme: false } },
            flags: { initialRun: false, discreetModeCompleted: true, securityStepsHidden: true },
            seenDisconnectNotificationForDeviceIds: ['device_id'],
        },
        analytics: { enabled: false, confirmed: true, instanceId: 'rc', sessionId: 'rc', sessionStart: 1 },
        devices: [device],
        accounts,
    },
    selectedDevice: device,
});
if (!seeded.selectedDevice || seeded.unknownKeys.length) throw new Error(`seed: ${JSON.stringify(seeded)}`);

// Home is an A/B experiment keyed by the random instance id: pin it so both builds show the same Home.
// Only the asset-first variant (B) links to the asset detail page.
const home = await pinExperimentVariant(page, 'da21537c-d393-4292-9908-cba1eabdb651', 'B');

await suiteTool(page, 'suite.goto', { routeName: 'suite-index' });
await page.getByTestId('@dashboard/index').waitFor({ timeout: 60_000 });

console.log(
    'setup done:',
    JSON.stringify({
        build,
        accounts: await state(page, s => s.wallet.accounts.map(a => `${a.symbol}/${a.accountType}/${a.index}`)),
        device: seeded.selectedDevice,
        home: home.inclusion,
    }),
);
await browser.close();
