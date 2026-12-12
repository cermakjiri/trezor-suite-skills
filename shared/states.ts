/**
 * suite-states: named starting states (suite/e2e/support/states in trezor-suite) applied to a Suite app.
 *
 *   suite-states list [--suite <checkout>]
 *   suite-states apply <name> --work W --target web|desktop --mode seed|device [--side <side|rev>] [--suite <checkout>]
 *                      [--minutes N]
 *
 * device: a fresh app on the emulator with the state's seed, onboarded, its networks and backend set, discovery
 *         complete, hidden wallets opened (and regtest funded) the way suite/e2e's page objects do it.
 * seed:   a fresh app kept off the bridge, the state's remembered wallets put in through `suite.seed`: seconds, no
 *         device. Only for a state with seedAccounts.
 * Both end with a check through `suite.state` (accounts per network and wallet, the selected device), written to
 * WORK/work.json as `state`. apply launches the app itself (suite-env launch): quit a running one first.
 *
 * The states are read from a checkout that has them: --suite, SUITE_STATES_CHECKOUT, the --suite an earlier command of
 * the same WORK was given (work.json `suite`), the side's build clone, then the WORK's repo. Until trezor-suite's
 * branch test/e2e-named-states is merged, point --suite at a checkout of it.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type BuildRecord, find, parseTargets, repoOf, resolveRev } from './builds.ts';
import {
    type Page,
    addHiddenWallet,
    connectApp,
    onboard,
    prepareSettings,
    projectState,
    setNetworks,
    suiteTool,
    until,
    waitForDiscovery,
    waitForHydration,
} from './drive.ts';
import { errorMessage } from './errors.ts';
import { KebabIdSchema, formatZodError } from './parse.ts';
import {
    type AppState,
    type Work,
    checkWork,
    isAlive,
    launch,
    readWork,
    startMock,
    stopBackend,
    updateWork,
} from './suite-env.ts';
import { connect as tenvConnect, regtest as tenvRegtest, profileOf, up as tenvUp } from './tenv.ts';
import { PrepError } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);

// ------------------------------------------------------------------ the states
/** trezor-suite's SuiteState (suite/e2e/support/states/suiteState.ts), as this file reads it. */
export const SuiteStateAccountSchema = z.object({
    wallet: z.int(),
    symbol: z.string(),
    // the dash separates an account key's parts (createAccountKey throws on one inside)
    descriptor: z.string().refine(d => !d.includes('-'), 'a descriptor holds no dash'),
    path: z.string(),
    index: z.int(),
    accountType: z.string(),
});
export type SuiteStateAccount = z.infer<typeof SuiteStateAccountSchema>;

export const SuiteStateBackendSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('mock'), symbol: z.string() }),
    z.object({ kind: z.literal('regtest'), fundBtc: z.exactOptional(z.string()) }),
    z.object({ kind: z.literal('real') }),
]);

export const SuiteStateSchema = z
    .object({
        name: KebabIdSchema,
        description: z.string(),
        model: z.string(),
        deviceSetup: z.exactOptional(
            z.object({
                mnemonic: z.exactOptional(z.string()),
                passphrase_protection: z.exactOptional(z.boolean()),
            }),
        ),
        walletPassphrases: z
            .array(z.string())
            .refine(ws => ws[0] === '', "a list starting with '' (the standard wallet)"),
        networks: z.array(z.string()),
        backend: SuiteStateBackendSchema,
        seedAccounts: z.exactOptional(z.array(SuiteStateAccountSchema)),
        syntheticAccounts: z.exactOptional(z.object({ symbol: z.string(), count: z.int().min(0).max(1000) })),
    })
    .superRefine((s, ctx) => {
        const wallets = s.walletPassphrases.length;
        for (const [i, a] of (s.seedAccounts ?? []).entries()) {
            if (a.wallet < 0 || a.wallet >= wallets) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['seedAccounts', i, 'wallet'],
                    message: `0 to ${wallets - 1}`,
                });
            }
        }
    });
export type SuiteState = z.infer<typeof SuiteStateSchema>;

/** Why a value is no state this file can read, or null when it is one. */
export const stateProblem = (v: unknown): string | null => {
    const r = SuiteStateSchema.safeParse(v);

    return r.success ? null : formatZodError(r.error);
};
export const isSuiteState = (v: unknown): v is SuiteState => SuiteStateSchema.safeParse(v).success;

export const STATES_DIR = path.join('suite', 'e2e', 'support', 'states');
export const STATES_BRANCH = 'test/e2e-named-states';
/** Files of the states dir that are not states. */
const NOT_STATES = new Set(['index.ts', 'suiteState.ts']);

/**
 * Every state of a checkout. A state file imports types only, so Node's type stripping loads it; it is copied to a
 * .mts first, which Node takes for an ES module without asking the checkout's package.json.
 */
export const loadStates = async (checkout: string): Promise<SuiteState[]> => {
    const dir = path.join(checkout, STATES_DIR);
    if (!exists(dir))
        throw new PrepError(
            `${checkout} has no ${STATES_DIR}: use a checkout of trezor-suite's ${STATES_BRANCH} (--suite)`,
            2,
        );
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-states-'));
    try {
        const states: SuiteState[] = [];
        for (const file of fs
            .readdirSync(dir)
            .filter(f => f.endsWith('.ts') && !NOT_STATES.has(f))
            .sort()) {
            const copy = path.join(tmp, file.replace(/\.ts$/, '.mts'));
            fs.copyFileSync(path.join(dir, file), copy);
            const mod: unknown = await import(pathToFileURL(copy).href);
            const exported = typeof mod === 'object' && mod !== null ? Object.values(mod) : [];
            const found = exported.filter(isSuiteState);
            if (found.length !== 1) {
                const why = exported.map(stateProblem).find(p => p !== null) ?? 'no export';
                throw new PrepError(`${STATES_DIR}/${file} exports no state this skill can read (${why})`, 1);
            }
            states.push(...found);
        }

        return states;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
};

/**
 * The checkout to read the states from (see the header). With a WORK, a --suite that has the states is kept in its
 * work.json, so the WORK's later commands find it without --suite.
 */
export const statesCheckout = (o: { suite?: string; work?: string; clone?: string; repo?: string }): string => {
    const w = o.work ? readWork(o.work) : null;
    const suite = o.suite ? path.resolve(o.suite) : undefined;
    const candidates = [suite, process.env.SUITE_STATES_CHECKOUT, w?.suite, o.clone, o.repo].filter(
        (c): c is string => typeof c === 'string',
    );
    const found = candidates.find(c => exists(path.join(c, STATES_DIR)));
    if (!found)
        throw new PrepError(
            `no checkout with ${STATES_DIR} among ${candidates.join(', ') || '(none)'}: pass --suite <a checkout of trezor-suite's ${STATES_BRANCH}>`,
            2,
        );
    if (o.work && w && found === suite && w.suite !== suite)
        updateWork(o.work, w.repo, ww => {
            ww.suite = suite;
        });

    return found;
};

export const modesOf = (s: SuiteState): ('seed' | 'device')[] => [
    ...(s.seedAccounts?.length || s.syntheticAccounts?.count ? (['seed'] as const) : []),
    ...(s.deviceSetup ? (['device'] as const) : []),
];

// ------------------------------------------------------------------ seed mode: the storage payload
const EVM = new Set(['eth', 'pol', 'bsc', 'base', 'op', 'arb', 'etc', 'tsep', 'thol']);
const networkTypeOf = (symbol: string): 'ethereum' | 'bitcoin' => (EVM.has(symbol) ? 'ethereum' : 'bitcoin');
const MODEL_NAMES: Record<string, [string, string]> = {
    T1B1: ['1', 'Trezor Model One'],
    T2T1: ['T', 'Trezor Model T'],
    T2B1: ['Safe 3', 'Trezor Safe 3'],
    T3B1: ['Safe 3', 'Trezor Safe 3'],
    T3T1: ['Safe 5', 'Trezor Safe 5'],
    T3W1: ['Safe 7', 'Trezor Safe 7'],
};
const DEVICE_ID = 'suiteStatesDevice';
/** `<first address>@<device id>:<instance>` in the real format; no dash, which would break account keys. */
export const staticSessionIdOf = (wallet: number): string => `seedWallet${wallet}@${DEVICE_ID}:${wallet}`;

export interface SeedDevice {
    descriptor: { apiType: 'usb'; id: string };
    id: string;
    path: string;
    label: string;
    firmware: 'valid';
    status: 'available';
    mode: 'normal';
    type: 'acquired';
    state: { staticSessionId: string; sessionId: string; useEmptyPassphrase: boolean };
    features: Record<string, unknown>;
    unavailableCapabilities: Record<string, never>;
    firmwareType: 'Universal';
    name: string;
    availableTranslations: never[];
    useEmptyPassphrase: boolean;
    remember: boolean;
    connected: boolean;
    available: boolean;
    instance?: number;
    ts: number;
    buttonRequests: never[];
    metadata: { status: 'disabled' };
    authenticityChecks: { firmwareRevision: { success: true }; firmwareHash: { success: true } };
    passwords: Record<string, never>;
}

export interface SeedAccount {
    deviceState: string;
    key: string;
    index: number;
    path: string;
    descriptor: string;
    accountType: string;
    symbol: string;
    networkType: 'ethereum' | 'bitcoin';
    empty: false;
    visible: true;
    balance: string;
    availableBalance: string;
    formattedBalance: string;
    tokens: never[];
    history: { total: number; unconfirmed: number; tokens: number };
    metadata: { key: string };
    page: { index: number; size: number; total: number };
    misc?: { nonce: string };
    addresses?: { change: never[]; used: never[]; unused: never[] };
    utxo?: never[];
}

export interface SeedStorage {
    supportedNetworks: string[];
    walletSettings: { enabledNetworks: string[] };
    suiteSettings: {
        settings: {
            language: string;
            theme: { variant: string };
            autodetect: { language: boolean; theme: boolean };
        };
        flags: { initialRun: boolean; discreetModeCompleted: boolean; securityStepsHidden: boolean };
        seenDisconnectNotificationForDeviceIds: string[];
    };
    analytics: {
        enabled: boolean;
        confirmed: boolean;
        instanceId: string;
        sessionId: string;
        sessionStart: number;
    };
    devices: SeedDevice[];
    accounts: SeedAccount[];
}

export interface SeedPayload {
    storage: SeedStorage;
    selectedDevice: SeedDevice | Record<string, never>;
}

/** A remembered, disconnected Trezor: one per wallet (a hidden wallet is another instance of the same device). */
const deviceOf = (state: SuiteState, wallet: number): SeedDevice => {
    const [model, name] = MODEL_NAMES[state.model] ?? ['T', 'Trezor'];
    const useEmptyPassphrase = wallet === 0;

    return {
        descriptor: { apiType: 'usb', id: DEVICE_ID },
        id: DEVICE_ID,
        path: '',
        label: 'suite-states',
        firmware: 'valid',
        status: 'available',
        mode: 'normal',
        type: 'acquired',
        state: { staticSessionId: staticSessionIdOf(wallet), sessionId: 'session_id', useEmptyPassphrase },
        features: {
            vendor: 'trezor.io',
            major_version: 2,
            minor_version: 9,
            patch_version: 0,
            device_id: DEVICE_ID,
            pin_protection: false,
            passphrase_protection: state.walletPassphrases.length > 1,
            language: 'en-US',
            label: 'suite-states',
            initialized: true,
            unlocked: true,
            backup_availability: 'NotAvailable',
            model,
            internal_model: state.model,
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
            safety_checks: 'Strict',
            passphrase_always_on_device: false,
        },
        unavailableCapabilities: {},
        firmwareType: 'Universal',
        name,
        availableTranslations: [],
        useEmptyPassphrase,
        remember: true,
        connected: false,
        available: false,
        ...(wallet === 0 ? {} : { instance: wallet }),
        ts: wallet + 1,
        buttonRequests: [],
        metadata: { status: 'disabled' },
        authenticityChecks: { firmwareRevision: { success: true }, firmwareHash: { success: true } },
        passwords: {},
    };
};

const accountOf = (a: SuiteStateAccount): SeedAccount => {
    const deviceState = staticSessionIdOf(a.wallet);
    const networkType = networkTypeOf(a.symbol);

    return {
        deviceState,
        key: `${a.descriptor}-${a.symbol}-${deviceState}`,
        index: a.index,
        path: a.path,
        descriptor: a.descriptor,
        accountType: a.accountType,
        symbol: a.symbol,
        networkType,
        empty: false,
        visible: true,
        balance: '0',
        availableBalance: '0',
        formattedBalance: '0',
        tokens: [],
        history: { total: 0, unconfirmed: 0, tokens: 0 },
        metadata: { key: a.descriptor },
        page: { index: 1, size: 25, total: 1 },
        ...(networkType === 'ethereum'
            ? { misc: { nonce: '0' } }
            : { addresses: { change: [], used: [], unused: [] }, utxo: [] }),
    };
};

/** Generated accounts: deterministic EVM addresses with no history anywhere (the mock answers them as empty). */
export const syntheticAccounts = (symbol: string, count: number, from: number): SuiteStateAccount[] =>
    Array.from({ length: count }, (_, i) => ({
        wallet: 0,
        symbol,
        descriptor: `0x${createHash('sha256').update(`suite-states ${symbol} ${i}`).digest('hex').slice(0, 40)}`,
        path: `m/44'/60'/0'/0/${from + i}`,
        index: from + i,
        accountType: 'normal',
    }));

/** A state's seeded accounts, the generated ones included. */
export const seedAccountsOf = (state: SuiteState): SuiteStateAccount[] => {
    const accounts = [...(state.seedAccounts ?? [])];
    if (state.syntheticAccounts) {
        const s = state.syntheticAccounts;
        // they belong to the standard wallet: its own accounts of the network come first
        const own = accounts.filter(a => a.wallet === 0 && a.symbol === s.symbol).length;
        accounts.push(...syntheticAccounts(s.symbol, s.count, own));
    }

    return accounts;
};

/** What `suite.seed` takes for a state: its remembered devices and accounts over an onboarded profile. */
export const seedPayload = (state: SuiteState): SeedPayload => {
    const accounts = seedAccountsOf(state);
    const devices = state.walletPassphrases.map((_, wallet) => deviceOf(state, wallet));

    return {
        storage: {
            supportedNetworks: state.networks,
            walletSettings: { enabledNetworks: state.networks },
            suiteSettings: {
                settings: {
                    language: 'en-US',
                    theme: { variant: 'light' },
                    autodetect: { language: false, theme: false },
                },
                flags: { initialRun: false, discreetModeCompleted: true, securityStepsHidden: true },
                seenDisconnectNotificationForDeviceIds: [DEVICE_ID],
            },
            analytics: {
                enabled: false,
                confirmed: true,
                instanceId: 'suiteStates',
                sessionId: 'suiteStates',
                sessionStart: 1,
            },
            devices,
            accounts: accounts.map(accountOf),
        },
        selectedDevice: devices[0] ?? {},
    };
};

// ------------------------------------------------------------------ applying
export const StateCheckSchema = z.object({
    /** accounts per wallet and network, e.g. { "0/eth": 1 } */
    accounts: z.record(z.string(), z.number()),
    devices: z.number(),
    selectedDevice: z.boolean(),
    route: z.string().nullable(),
});
export type StateCheck = z.infer<typeof StateCheckSchema>;
/** What the app holds after applying, counted in the page: counts only, never descriptors or balances. */
export const checkApplied = (page: Page): Promise<StateCheck> =>
    projectState(
        page,
        `const sessions = (state.device.devices ?? []).map(d => d.state?.staticSessionId);
        const accounts = {};
        for (const a of state.wallet.accounts ?? []) {
            if (a.visible !== true) continue;
            const wallet = sessions.indexOf(a.deviceState);
            const key = (wallet < 0 ? '?' : wallet) + '/' + a.symbol;
            accounts[key] = (accounts[key] ?? 0) + 1;
        }
        const name = state.router?.route?.name;
        return {
            accounts,
            devices: sessions.length,
            selectedDevice: !!state.device.selectedDevice,
            route: typeof name === 'string' ? name : null,
        };`,
        StateCheckSchema,
    );

export interface ExpectedAccounts {
    /** seed mode knows every account; device mode only that discovery opens at least one */
    exact: boolean;
    /** per `<wallet>/<network>` */
    counts: Record<string, number>;
}
/**
 * The accounts a state gives: exactly its seeded ones in seed mode; in device mode at least one per wallet and network,
 * as discovery opens the first account of each and finds more where there is history.
 */
export const expectedAccounts = (state: SuiteState, mode: 'seed' | 'device'): ExpectedAccounts => {
    const counts: Record<string, number> = {};
    if (mode === 'device') {
        for (const network of state.networks)
            for (const wallet of state.walletPassphrases.keys()) counts[`${wallet}/${network}`] = 1;

        return { exact: false, counts };
    }
    for (const a of seedAccountsOf(state)) {
        const key = `${a.wallet}/${a.symbol}`;
        counts[key] = (counts[key] ?? 0) + 1;
    }

    return { exact: true, counts };
};
/** How the app differs from what the state gives; empty when it matches. */
export const mismatches = (check: StateCheck, expected: ExpectedAccounts): string[] => {
    const out: string[] = [];
    if (!check.selectedDevice) out.push('no device selected');
    if (check.route === null) out.push('no route');
    for (const [key, want] of Object.entries(expected.counts)) {
        const got = check.accounts[key] ?? 0;
        if (expected.exact ? got !== want : got < want)
            out.push(`${key}: ${got} accounts, ${expected.exact ? '' : 'at least '}${want} expected`);
    }
    if (expected.exact)
        for (const [key, got] of Object.entries(check.accounts))
            if (!(key in expected.counts)) out.push(`${key}: ${got} accounts, none expected`);

    return out;
};

/** Which of the state's networks get the backend this WORK started, and its URL. */
const backendFor = (state: SuiteState, w: Work | null): { symbols: string[]; url: string } | null => {
    if (state.backend.kind !== 'mock' || w?.backend?.kind !== 'mock') return null;

    return { symbols: [state.backend.symbol], url: w.backend.url };
};

const fundRegtest = async (page: Page, btc: string, log: Log): Promise<void> => {
    // the address is a public regtest one; it goes to the chain's controller and nowhere else
    const address = await projectState(
        page,
        `return (state.wallet.accounts ?? []).find(a => a.symbol === 'regtest')?.addresses?.unused?.[0]?.address ?? null;`,
    );
    if (typeof address !== 'string') throw new PrepError('no regtest account with a fresh address to fund', 1);
    const c = await tenvConnect(30000, () => {});
    try {
        await c.request('regtest-send-to-address', { address, btc_amount: Number(btc) });
    } finally {
        c.close();
    }
    log(`regtest: ${btc} BTC sent to the first account`);
};

export interface ApplyOptions {
    work: string;
    name: string;
    target: 'web' | 'desktop';
    mode: 'seed' | 'device';
    side: string;
    suite?: string;
    minutes: number;
    log?: Log;
}

/** The state's backend, up before the app starts: discovery and account syncs must never reach the defaults. */
const prepareBackend = async (o: ApplyOptions, w: Work, state: SuiteState, clone: string, log: Log): Promise<void> => {
    if (state.backend.kind === 'mock') {
        // a mock that exited (its cap) or exits before this app's cap is replaced: the app is not up yet
        const mock = w.backend?.kind === 'mock' ? w.backend : null;
        const outlives = !!mock?.endsAt && Date.parse(mock.endsAt) > Date.now() + o.minutes * 60000;
        // another network's mock is replaced when no app of this WORK uses it
        const otherSymbol = !!mock && mock.symbol !== state.backend.symbol && !Object.keys(w.apps).length;
        if (mock && (!isAlive(mock.pid) || !outlives || otherSymbol)) {
            log(
                otherSymbol
                    ? `the WORK's mock serves ${String(mock.symbol)}, the state needs ${state.backend.symbol}: replacing it`
                    : "the WORK's mock is gone or ends before this app would: starting a new one",
            );
            stopBackend(o.work, () => {});
            delete w.backend;
        }
        if (w.backend?.kind !== 'mock')
            await startMock({
                work: o.work,
                repo: w.repo,
                checkout: clone,
                symbol: state.backend.symbol,
                // the app quits after o.minutes; the mock must answer it all that time
                minutes: o.minutes + 5,
                log,
            });
        else if (w.backend.symbol !== state.backend.symbol)
            throw new PrepError(
                `this WORK's mock serves ${String(w.backend.symbol)} to its running app, the state needs ${state.backend.symbol}: quit that app first`,
                1,
            );
    }
    if (state.backend.kind === 'regtest') {
        await tenvUp({ profile: profileOf('e2e'), repo: w.repo, log });
        await tenvRegtest({ profile: profileOf('e2e'), fresh: false, log });
    }
};

const SeedResultSchema = z.object({ selectedDevice: z.boolean(), unknownKeys: z.array(z.string()) });

/** Seed mode: the networks and their backend, then the remembered wallets through suite.seed, then Home. */
const seedInto = async (
    page: Page,
    state: SuiteState,
    backend: { symbols: string[]; url: string } | null,
): Promise<void> => {
    await waitForHydration(page);
    await setNetworks(page, state.networks, backend);
    const seeded = await suiteTool(page, 'suite.seed', seedPayload(state), SeedResultSchema);
    if (!seeded.selectedDevice || seeded.unknownKeys.length)
        throw new PrepError(
            `suite.seed: selected ${seeded.selectedDevice}, unknown keys ${seeded.unknownKeys.join(', ')}`,
            1,
        );
    await suiteTool(page, 'suite.goto', { routeName: 'suite-index' });
};

/**
 * Seeds a named state into an app that is already up (record-changes' setup: its rig launched the app): the state's
 * remembered wallets through suite.seed, its networks on their default backends, then Home. A state's mock backend
 * is not started: its accounts sync with the live backends (as record-changes' synthetic wallets always have). The page
 * needs the automation tools on; the app should be kept off the bridge (RC_DEVICE=none).
 */
export const seedNamed = async (
    page: Page,
    name: string,
    o: { suite?: string; clone?: string; repo?: string } = {},
): Promise<SuiteState> => {
    const states = await loadStates(statesCheckout(o));
    const state = states.find(s => s.name === name);
    if (!state) throw new PrepError(`no state ${name}; there are ${states.map(s => s.name).join(', ')}`, 2);
    if (!modesOf(state).includes('seed'))
        throw new PrepError(`${name} has no seed mode (no seedAccounts): it needs a device`, 2);
    await seedInto(page, state, null);

    return state;
};

/** Device mode: settings, networks, onboarding, discovery, hidden wallets, funding. */
const onboardInto = async (
    page: Page,
    state: SuiteState,
    backend: { symbols: string[]; url: string } | null,
    log: Log,
): Promise<void> => {
    await prepareSettings(page, state.model);
    await setNetworks(page, state.networks, backend);
    await onboard(page, state.model, log);
    await waitForDiscovery(page);
    for (const passphrase of state.walletPassphrases.slice(1)) {
        await addHiddenWallet(page, passphrase, log);
        await waitForDiscovery(page);
    }
    if (state.backend.kind === 'regtest' && state.backend.fundBtc) await fundRegtest(page, state.backend.fundBtc, log);
};

export const apply = async (o: ApplyOptions): Promise<StateCheck> => {
    const log = o.log ?? say;
    const w = readWork(o.work);
    if (!w) throw new PrepError(`nothing in ${o.work}: suite-env variant <pr> (or build) first`, 2);
    if (w.apps[o.target])
        throw new PrepError(
            `a ${o.target} app runs for this WORK: suite-env quit --work ${o.work} --target ${o.target} first (a state needs a fresh app)`,
            1,
        );
    // a side of the WORK, or any built revision (as suite-env launch takes)
    const side = w.sides[o.side] ?? { sha: await resolveRev(w.repo, o.side), profile: 'e2e' as const };
    const record: BuildRecord | null = find(side.sha, side.profile, [o.target]);
    if (!record)
        throw new PrepError(`no ${o.target} build of ${o.side}: suite-env build ${o.side} --target ${o.target}`, 2);
    const states = await loadStates(
        statesCheckout({
            ...(o.suite !== undefined ? { suite: o.suite } : {}),
            work: o.work,
            clone: record.clone,
            repo: w.repo,
        }),
    );
    const state = states.find(s => s.name === o.name);
    if (!state) throw new PrepError(`no state ${o.name}; there are ${states.map(s => s.name).join(', ')}`, 2);
    if (!modesOf(state).includes(o.mode))
        throw new PrepError(`${state.name} has no ${o.mode} mode (it has: ${modesOf(state).join(', ')})`, 2);
    await prepareBackend(o, w, state, record.clone, log);
    const setup = state.deviceSetup;
    const app: AppState = await launch({
        work: o.work,
        repo: w.repo,
        ref: o.side,
        target: o.target,
        profile: side.profile,
        device:
            o.mode === 'device' && setup?.mnemonic
                ? { model: state.model, seed: setup.mnemonic, passphrase: !!setup.passphrase_protection }
                : null,
        isolate: o.mode === 'seed',
        minutes: o.minutes,
        keepProfile: false,
        log,
    });
    const { browser, page } = await connectApp(app.clone, app.url);
    try {
        const backend = backendFor(state, readWork(o.work));
        if (o.mode === 'seed') await seedInto(page, state, backend);
        else await onboardInto(page, state, backend, log);
        const expected = expectedAccounts(state, o.mode);
        // the store has a seeded wallet at once and routes a moment later; discovery is already complete
        let check = await checkApplied(page);
        await until(async () => {
            check = await checkApplied(page);

            return mismatches(check, expected).length === 0;
        }, 15000);
        const problems = mismatches(check, expected);
        updateWork(o.work, w.repo, ww => {
            ww.state = {
                name: state.name,
                mode: o.mode,
                target: o.target,
                appliedAt: new Date().toISOString(),
                ok: problems.length === 0,
                check,
            };
        });
        if (problems.length) throw new PrepError(`${state.name} did not apply as expected: ${problems.join('; ')}`, 1);

        return check;
    } finally {
        await browser.close();
    }
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: suite-states <command> (see the header of shared/states.ts)
  list [--suite <checkout>] [--json]
  apply <name> --work W --target web|desktop --mode seed|device [--side <side>] [--suite <checkout>] [--minutes N]`;

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                suite: { type: 'string' },
                work: { type: 'string' },
                target: { type: 'string' },
                mode: { type: 'string' },
                side: { type: 'string' },
                minutes: { type: 'string' },
                repo: { type: 'string' },
                json: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg],
    } = parsed;
    try {
        switch (cmd ?? '') {
            case 'list': {
                const w = o.work ? readWork(checkWork(o.work)) : null;
                const workArg = o.work ? checkWork(o.work) : undefined;
                const repoArg = w?.repo ?? (o.repo ? repoOf(o.repo) : undefined);
                const states = await loadStates(
                    statesCheckout({
                        ...(o.suite !== undefined ? { suite: o.suite } : {}),
                        ...(workArg !== undefined ? { work: workArg } : {}),
                        ...(repoArg !== undefined ? { repo: repoArg } : {}),
                    }),
                );
                if (o.json) say(JSON.stringify(states, null, 2));
                else
                    for (const s of states)
                        say(
                            `${s.name.padEnd(26)} ${modesOf(s).join('+').padEnd(12)} ${s.model} ${s.networks.join(',')} · ${s.backend.kind}${s.backend.kind === 'mock' ? ` ${s.backend.symbol}` : ''} · ${s.description}`,
                        );

                return 0;
            }
            case 'apply': {
                if (!arg) break;
                const mode = o.mode;
                if (mode !== 'seed' && mode !== 'device') throw new PrepError('--mode is seed or device', 2);
                const targets = parseTargets(o.target);
                const [target] = targets;
                if (!target || targets.length !== 1) throw new PrepError('--target is web or desktop', 2);
                const minutes = Number(o.minutes ?? 90);
                if (!Number.isInteger(minutes) || minutes < 1 || minutes > 720)
                    throw new PrepError('--minutes is 1 to 720', 2);
                const check = await apply({
                    work: checkWork(o.work),
                    name: arg,
                    target,
                    mode,
                    side: o.side ?? 'pr',
                    ...(o.suite !== undefined ? { suite: o.suite } : {}),
                    minutes,
                });
                say(
                    `APPLIED ${arg} (${mode}) · ${Object.entries(check.accounts)
                        .map(([k, n]) => `${k}: ${n}`)
                        .join(', ')} · devices ${check.devices} · route ${String(check.route)}`,
                );

                return 0;
            }
        }
    } catch (e) {
        if (e instanceof PrepError) {
            console.error(`FATAL: ${e.message}`);

            return e.exitCode;
        }
        // a step in the app timed out (Playwright) or the device refused: the app stays up for a look
        const first = (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';
        console.error(
            `FATAL: ${first}\nThe app stays up for a look (suite-drive); suite-env quit --work <W> when done.`,
        );

        return 1;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
