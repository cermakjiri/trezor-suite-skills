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
 * The states are read from a checkout that has them: --suite, SUITE_STATES_CHECKOUT, the side's build clone, then
 * the WORK's repo. Until trezor-suite's branch test/e2e-named-states is merged, point --suite at a checkout of it.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { type BuildRecord, find, parseTargets, repoOf, resolveRev } from './builds.ts';
import {
    type Page,
    addHiddenWallet,
    connectApp,
    onboard,
    prepareSettings,
    readState,
    setNetworks,
    suiteTool,
    until,
    waitForDiscovery,
} from './drive.ts';
import { type AppState, type Work, checkWork, launch, readWork, startMock, updateWork } from './suite-env.ts';
import { connect as tenvConnect, regtest as tenvRegtest, profileOf, up as tenvUp } from './tenv.ts';
import { PrepError } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);

// ------------------------------------------------------------------ the states
/** trezor-suite's SuiteState (suite/e2e/support/states/suiteState.ts), as this file reads it. */
export interface SuiteStateAccount {
    wallet: number;
    symbol: string;
    descriptor: string;
    path: string;
    index: number;
    accountType: string;
}
export interface SuiteState {
    name: string;
    description: string;
    model: string;
    deviceSetup?: { mnemonic?: string; passphrase_protection?: boolean };
    walletPassphrases: string[];
    networks: string[];
    backend: { kind: 'mock'; symbol: string } | { kind: 'regtest'; fundBtc?: string } | { kind: 'real' };
    seedAccounts?: SuiteStateAccount[];
    syntheticAccounts?: { symbol: string; count: number };
}
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isAccount = (v: unknown): v is SuiteStateAccount =>
    isObj(v) &&
    Number.isInteger(v.wallet) &&
    isStr(v.symbol) &&
    isStr(v.descriptor) &&
    // the dash separates an account key's parts (createAccountKey throws on one inside)
    !v.descriptor.includes('-') &&
    isStr(v.path) &&
    Number.isInteger(v.index) &&
    isStr(v.accountType);
const isBackend = (v: unknown): v is SuiteState['backend'] =>
    isObj(v) &&
    ((v.kind === 'mock' && isStr(v.symbol)) ||
        (v.kind === 'regtest' && (v.fundBtc === undefined || isStr(v.fundBtc))) ||
        v.kind === 'real');
export const isSuiteState = (v: unknown): v is SuiteState =>
    isObj(v) &&
    isStr(v.name) &&
    /^[a-z0-9-]+$/.test(v.name) &&
    isStr(v.description) &&
    isStr(v.model) &&
    (v.deviceSetup === undefined ||
        (isObj(v.deviceSetup) &&
            (v.deviceSetup.mnemonic === undefined || isStr(v.deviceSetup.mnemonic)) &&
            (v.deviceSetup.passphrase_protection === undefined ||
                typeof v.deviceSetup.passphrase_protection === 'boolean'))) &&
    isStrs(v.walletPassphrases) &&
    v.walletPassphrases.length > 0 &&
    v.walletPassphrases[0] === '' &&
    isStrs(v.networks) &&
    isBackend(v.backend) &&
    (v.seedAccounts === undefined ||
        (Array.isArray(v.seedAccounts) &&
            v.seedAccounts.every(a => isAccount(a) && a.wallet < (v.walletPassphrases as string[]).length))) &&
    (v.syntheticAccounts === undefined ||
        (isObj(v.syntheticAccounts) &&
            isStr(v.syntheticAccounts.symbol) &&
            Number.isInteger(v.syntheticAccounts.count) &&
            (v.syntheticAccounts.count as number) >= 0 &&
            (v.syntheticAccounts.count as number) <= 1000));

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
            const found = isObj(mod) ? Object.values(mod).filter(isSuiteState) : [];
            if (found.length !== 1)
                throw new PrepError(`${STATES_DIR}/${file} exports no state this skill can read`, 1);
            states.push(...found);
        }

        return states;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
};

/** The checkout to read the states from (see the header). */
export const statesCheckout = (o: { suite?: string; clone?: string; repo?: string }): string => {
    const candidates = [o.suite, process.env.SUITE_STATES_CHECKOUT, o.clone, o.repo].filter(isStr);
    const found = candidates.find(c => exists(path.join(c, STATES_DIR)));
    if (!found)
        throw new PrepError(
            `no checkout with ${STATES_DIR} among ${candidates.join(', ') || '(none)'}: pass --suite <a checkout of trezor-suite's ${STATES_BRANCH}>`,
            2,
        );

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

/** A remembered, disconnected Trezor: one per wallet (a hidden wallet is another instance of the same device). */
const deviceOf = (state: SuiteState, wallet: number): Obj => {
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
        instance: wallet === 0 ? undefined : wallet,
        ts: wallet + 1,
        buttonRequests: [],
        metadata: { status: 'disabled' },
        authenticityChecks: { firmwareRevision: { success: true }, firmwareHash: { success: true } },
        passwords: {},
    };
};

const accountOf = (a: SuiteStateAccount): Obj => {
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
            ? { misc: { nonce: '0' }, addresses: undefined, utxo: undefined }
            : { misc: undefined, addresses: { change: [], used: [], unused: [] }, utxo: [] }),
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

/** What `suite.seed` takes for a state: its remembered devices and accounts over an onboarded profile. */
export const seedPayload = (state: SuiteState): { storage: Obj; selectedDevice: Obj } => {
    const accounts = [...(state.seedAccounts ?? [])];
    if (state.syntheticAccounts) {
        const s = state.syntheticAccounts;
        // they belong to the standard wallet: its own accounts of the network come first
        const own = accounts.filter(a => a.wallet === 0 && a.symbol === s.symbol).length;
        accounts.push(...syntheticAccounts(s.symbol, s.count, own));
    }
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
export interface StateCheck {
    /** accounts per wallet and network, e.g. { "0/eth": 1 } */
    accounts: Record<string, number>;
    devices: number;
    selectedDevice: boolean;
    route: string | null;
}
interface AccountLike {
    symbol?: unknown;
    deviceState?: unknown;
    visible?: unknown;
}
/** What the app holds after applying: counts only, never descriptors or balances. */
export const checkApplied = async (page: Page): Promise<StateCheck> => {
    const accounts = (await readState<AccountLike[]>(page, 'wallet.accounts')) ?? [];
    const devices = (await readState<{ state?: { staticSessionId?: unknown } }[]>(page, 'device.devices')) ?? [];
    const sessions = devices.map(d => d.state?.staticSessionId);
    const counts: Record<string, number> = {};
    for (const a of accounts) {
        if (a.visible !== true) continue;
        const wallet = sessions.indexOf(a.deviceState);
        const k = `${wallet < 0 ? '?' : wallet}/${String(a.symbol)}`;
        counts[k] = (counts[k] ?? 0) + 1;
    }
    const selected = await readState<unknown>(page, 'device.selectedDevice');
    const route = await readState<{ name?: unknown } | null>(page, 'router.route');

    return {
        accounts: counts,
        devices: devices.length,
        selectedDevice: !!selected,
        route: route && isStr(route.name) ? route.name : null,
    };
};

/** Which of the state's networks get the backend this WORK started, and its URL. */
const backendFor = (state: SuiteState, w: Work | null): { symbols: string[]; url: string } | null => {
    if (state.backend.kind !== 'mock' || !w?.backend?.url) return null;

    return { symbols: [state.backend.symbol], url: w.backend.url };
};

const fundRegtest = async (page: Page, btc: string, log: Log): Promise<void> => {
    const accounts =
        (await readState<{ symbol?: unknown; addresses?: { unused?: { address?: unknown }[] } }[]>(
            page,
            'wallet.accounts',
        )) ?? [];
    const address = accounts.find(a => a.symbol === 'regtest')?.addresses?.unused?.[0]?.address;
    if (!isStr(address)) throw new PrepError('no regtest account with a fresh address to fund', 1);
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
export const apply = async (o: ApplyOptions): Promise<StateCheck> => {
    const log = o.log ?? say;
    let w = readWork(o.work);
    if (!w) throw new PrepError(`nothing in ${o.work}: suite-env variant <pr> (or build) first`, 2);
    const running = w.apps[o.target];
    if (running)
        throw new PrepError(
            `a ${o.target} app runs for this WORK: suite-env quit --work ${o.work} --target ${o.target} first (a state needs a fresh app)`,
            1,
        );
    // a side of the WORK, or any built revision (as suite-env launch takes)
    const side = w.sides[o.side] ?? { sha: await resolveRev(w.repo, o.side), profile: 'e2e' as const };
    const record: BuildRecord | null = find(side.sha, side.profile, [o.target]);
    if (!record)
        throw new PrepError(`no ${o.target} build of ${o.side}: suite-env build ${o.side} --target ${o.target}`, 2);
    const states = await loadStates(statesCheckout({ suite: o.suite, clone: record.clone, repo: w.repo }));
    const state = states.find(s => s.name === o.name);
    if (!state) throw new PrepError(`no state ${o.name}; there are ${states.map(s => s.name).join(', ')}`, 2);
    if (!modesOf(state).includes(o.mode))
        throw new PrepError(`${state.name} has no ${o.mode} mode (it has: ${modesOf(state).join(', ')})`, 2);
    // the backend first: discovery and account syncs must reach the mock, never the defaults
    if (state.backend.kind === 'mock' && w.backend?.kind !== 'mock') {
        await startMock({
            work: o.work,
            repo: w.repo,
            checkout: record.clone,
            symbol: state.backend.symbol,
            minutes: o.minutes,
            log,
        });
    } else if (state.backend.kind === 'mock' && w.backend?.symbol !== state.backend.symbol) {
        throw new PrepError(
            `this WORK's mock serves ${String(w.backend?.symbol)}, the state needs ${state.backend.symbol}: suite-env backend stop first`,
            1,
        );
    }
    if (state.backend.kind === 'regtest') {
        await tenvUp({ profile: profileOf('e2e'), repo: w.repo, log });
        await tenvRegtest({ profile: profileOf('e2e'), fresh: false, log });
    }
    w = readWork(o.work);
    const app: AppState = await launch({
        work: o.work,
        repo: w?.repo ?? '',
        ref: o.side,
        target: o.target,
        profile: side.profile,
        device:
            o.mode === 'device' && state.deviceSetup?.mnemonic
                ? {
                      model: state.model,
                      seed: state.deviceSetup.mnemonic,
                      passphrase: !!state.deviceSetup.passphrase_protection,
                  }
                : null,
        isolate: o.mode === 'seed',
        minutes: o.minutes,
        keepProfile: false,
        log,
    });
    const { browser, page } = await connectApp(app.clone, app.url);
    try {
        const backend = backendFor(state, readWork(o.work));
        if (o.mode === 'seed') {
            await until(
                async () => (await suiteTool<{ route: unknown }>(page, 'suite.ready')).route !== undefined,
                60000,
            );
            await setNetworks(page, state.networks, backend);
            const payload = seedPayload(state);
            const seeded = await suiteTool<{ selectedDevice: boolean; unknownKeys: string[] }>(
                page,
                'suite.seed',
                payload,
            );
            if (!seeded.selectedDevice || seeded.unknownKeys.length)
                throw new PrepError(
                    `suite.seed: selected ${seeded.selectedDevice}, unknown keys ${seeded.unknownKeys.join(', ')}`,
                    1,
                );
            await suiteTool(page, 'suite.goto', { routeName: 'suite-index' });
        } else {
            await prepareSettings(page, state.model);
            await setNetworks(page, state.networks, backend);
            await onboard(page, state.model, log);
            await waitForDiscovery(page);
            for (const passphrase of state.walletPassphrases.slice(1)) {
                await addHiddenWallet(page, passphrase, log);
                await waitForDiscovery(page);
            }
            if (state.backend.kind === 'regtest' && state.backend.fundBtc)
                await fundRegtest(page, state.backend.fundBtc, log);
        }
        const expected = o.mode === 'seed' ? (seedPayload(state).storage.accounts as unknown[]) : [];
        let check = await checkApplied(page);
        // a seeded wallet's accounts are in the store at once; give a slow app a moment
        if (o.mode === 'seed')
            await until(async () => {
                check = await checkApplied(page);

                return Object.values(check.accounts).reduce((n, c) => n + c, 0) >= expected.length;
            }, 30000);
        await until(async () => {
            check = await checkApplied(page);

            return check.route !== null;
        }, 15000);
        const ok =
            check.selectedDevice &&
            state.networks.every(n =>
                state.walletPassphrases.every(
                    (_, i) => (check.accounts[`${i}/${n}`] ?? 0) > 0 || !accountsExpected(state, i, n, o.mode),
                ),
            );
        updateWork(o.work, w?.repo ?? '', ww => {
            ww.state = {
                name: state.name,
                mode: o.mode,
                target: o.target,
                appliedAt: new Date().toISOString(),
                ok,
                check,
            };
        });
        if (!ok) throw new PrepError(`${state.name} did not apply as expected: ${JSON.stringify(check)}`, 1);

        return check;
    } finally {
        await browser.close();
    }
};

/** Whether wallet `i` should have an account of `network` once the state is applied. */
const accountsExpected = (state: SuiteState, wallet: number, network: string, mode: 'seed' | 'device'): boolean =>
    mode === 'device'
        ? // discovery opens the first account of every enabled network in every wallet
          true
        : (state.seedAccounts ?? []).some(a => a.wallet === wallet && a.symbol === network) ||
          (wallet === 0 && state.syntheticAccounts?.symbol === network && state.syntheticAccounts.count > 0);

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
        console.error(`${(e as Error).message}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg],
    } = parsed;
    try {
        switch (cmd) {
            case 'list': {
                const w = o.work ? readWork(checkWork(o.work)) : null;
                const states = await loadStates(
                    statesCheckout({ suite: o.suite, repo: w?.repo ?? (o.repo ? repoOf(o.repo) : undefined) }),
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
                if (targets.length !== 1) throw new PrepError('--target is web or desktop', 2);
                const minutes = Number(o.minutes ?? 90);
                if (!Number.isInteger(minutes) || minutes < 1 || minutes > 720)
                    throw new PrepError('--minutes is 1 to 720', 2);
                const check = await apply({
                    work: checkWork(o.work),
                    name: arg,
                    target: targets[0] as 'web' | 'desktop',
                    mode,
                    side: o.side ?? 'pr',
                    suite: o.suite,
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
