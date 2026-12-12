// states.ts and observe.ts: loading states from a checkout, the seed payload, and the observer's pure parts. Applying a
// state to an app is exercised for real by `suite-states apply`, not here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { SuiteState } from '../states.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-states-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(dir, 'home');

const states = await import('../states.ts');
const observe = await import('../observe.ts');

const STATE: SuiteState = {
    name: 'two-wallets',
    description: 'd',
    model: 'T3W1',
    deviceSetup: { mnemonic: 'mnemonic_all', passphrase_protection: true },
    walletPassphrases: ['', 'p'],
    networks: ['eth'],
    backend: { kind: 'mock', symbol: 'eth' },
    seedAccounts: [
        { wallet: 0, symbol: 'eth', descriptor: '0xabc', path: "m/44'/60'/0'/0/0", index: 0, accountType: 'normal' },
        { wallet: 1, symbol: 'eth', descriptor: '0xdef', path: "m/44'/60'/0'/0/0", index: 0, accountType: 'normal' },
    ],
    syntheticAccounts: { symbol: 'eth', count: 3 },
};

describe('states from a checkout', () => {
    const checkout = path.join(dir, 'checkout');
    const statesDir = path.join(checkout, states.STATES_DIR);
    fs.mkdirSync(statesDir, { recursive: true });
    fs.writeFileSync(path.join(statesDir, 'suiteState.ts'), 'export type SuiteState = { name: string };\n');
    // the import lines are built, so the link check does not take them for this file's own imports
    const from = (spec: string): string => `from '${spec}'`;
    fs.writeFileSync(path.join(statesDir, 'index.ts'), `import { a } ${from('./a')};\nexport const all = [a];\n`);
    fs.writeFileSync(
        path.join(statesDir, 'twoWallets.ts'),
        `import type { SuiteState } ${from('./suiteState')};\n\nexport const twoWallets: SuiteState = ${JSON.stringify(STATE)};\n`,
    );

    test('loads every state file with type stripping, without the index or the type', async () => {
        const all = await states.loadStates(checkout);
        assert.deepEqual(
            all.map(s => s.name),
            ['two-wallets'],
        );
        const [first] = all;
        assert.ok(first);
        assert.deepEqual(states.modesOf(first), ['seed', 'device']);
    });
    test('refuses a file that exports no readable state, and a checkout without states', async () => {
        fs.writeFileSync(path.join(statesDir, 'broken.ts'), "export const broken = { name: 'Bad Name' };\n");
        await assert.rejects(states.loadStates(checkout), /broken\.ts exports no state/);
        fs.rmSync(path.join(statesDir, 'broken.ts'));
        await assert.rejects(states.loadStates(dir), /test\/e2e-named-states/);
    });
    test('says which field makes a value no state: a dash in a descriptor, a wallet the state lacks', () => {
        const firstAcc = STATE.seedAccounts?.[0];
        assert.ok(firstAcc);
        const dash = { ...STATE, seedAccounts: [{ ...firstAcc, descriptor: '0x-a' }] };
        const wallet = { ...STATE, seedAccounts: [{ ...firstAcc, wallet: -1 }] };
        assert.equal(states.stateProblem(STATE), null);
        assert.match(String(states.stateProblem(dash)), /seedAccounts\[0\]\.descriptor: a descriptor holds no dash/);
        assert.match(String(states.stateProblem(wallet)), /seedAccounts\[0\]\.wallet: 0 to 1/);
    });
});

describe('the seed payload', () => {
    test('one remembered device per wallet, the accounts on their wallet, synthetic ones after the given', () => {
        const { storage, selectedDevice } = states.seedPayload(STATE);
        const { devices, accounts } = storage;
        assert.equal(devices.length, 2);
        assert.ok(devices.every(d => d.remember));
        assert.equal(devices[1]?.instance, 1);
        assert.equal(selectedDevice, devices[0]);
        assert.equal(accounts.length, 5);
        assert.equal(accounts[1]?.deviceState, devices[1]?.state.staticSessionId);
        assert.deepEqual(
            accounts.slice(2).map(a => a.index),
            [1, 2, 3],
        );
        assert.ok(accounts.every(a => a.key === `${a.descriptor}-eth-${a.deviceState}`));
        // createAccountKey throws on a dash inside a part
        assert.ok(accounts.every(a => !a.deviceState.includes('-') && !a.descriptor.includes('-')));
    });
    test('synthetic accounts are the same every time and distinct', () => {
        const a = states.syntheticAccounts('eth', 50, 0);
        assert.deepEqual(a, states.syntheticAccounts('eth', 50, 0));
        assert.equal(new Set(a.map(x => x.descriptor)).size, 50);
        assert.ok(a.every(x => /^0x[0-9a-f]{40}$/.test(x.descriptor)));
    });
});

describe('the check after applying', () => {
    const check = (accounts: Record<string, number>) => ({
        accounts,
        devices: 2,
        selectedDevice: true,
        route: 'suite-index',
    });
    test('seed mode wants exactly the seeded accounts, synthetic ones included', () => {
        const expected = states.expectedAccounts(STATE, 'seed');
        assert.deepEqual(expected, { exact: true, counts: { '0/eth': 4, '1/eth': 1 } });
        assert.deepEqual(states.mismatches(check({ '0/eth': 4, '1/eth': 1 }), expected), []);
        assert.deepEqual(states.mismatches(check({ '0/eth': 1, '1/eth': 1 }), expected), [
            '0/eth: 1 accounts, 4 expected',
        ]);
        assert.deepEqual(states.mismatches(check({ '0/eth': 4, '1/eth': 1, '?/btc': 2 }), expected), [
            '?/btc: 2 accounts, none expected',
        ]);
    });
    test('device mode wants at least one account per wallet and network', () => {
        const expected = states.expectedAccounts(STATE, 'device');
        assert.deepEqual(states.mismatches(check({ '0/eth': 3, '1/eth': 1 }), expected), []);
        assert.deepEqual(states.mismatches(check({ '0/eth': 3 }), expected), [
            '1/eth: 0 accounts, at least 1 expected',
        ]);
    });
    test('no selected device or no route is a mismatch', () => {
        const expected = states.expectedAccounts(STATE, 'device');
        const none = { accounts: { '0/eth': 1, '1/eth': 1 }, devices: 1, selectedDevice: false, route: null };
        assert.deepEqual(states.mismatches(none, expected), ['no device selected', 'no route']);
    });
});

describe('the observer', () => {
    test('keeps the method of a backend request, not of a reply', () => {
        assert.equal(
            observe.methodOf('{"id":"1","method":"getAccountInfo","params":{"descriptor":"0xabc"}}'),
            'getAccountInfo',
        );
        assert.equal(observe.methodOf('{"command":"subscribe"}'), 'subscribe');
        assert.equal(observe.methodOf('{"id":"1","data":{}}'), null);
        assert.equal(observe.methodOf('not json'), null);
    });
    test('redacts addresses and ids from console text', () => {
        assert.equal(
            observe.redact('sync failed for 0xcb6139253d4fa49712C08BF0Cb4F6ea6c2007bF5 on eth'),
            'sync failed for <redacted> on eth',
        );
        assert.match(observe.redact('x'.repeat(500)), /^<redacted>$/);
    });
    test('counts between two marks, the mock calls of the same window included', () => {
        const lines = [
            { t: 1, kind: 'action' as const, type: 'a/early' },
            { t: 10, kind: 'mark' as const, label: 'go' },
            { t: 11, kind: 'action' as const, type: 'a/sync' },
            { t: 12, kind: 'action' as const, type: 'a/sync' },
            { t: 13, kind: 'state' as const, path: 'wallet.accounts', size: 2 },
            { t: 20, kind: 'mark' as const, label: 'done' },
            { t: 21, kind: 'action' as const, type: 'a/late' },
        ];
        const s = observe.summarize(
            lines,
            [
                { t: 5, method: 'getInfo' },
                { t: 15, method: 'getAccountInfo' },
            ],
            'go',
            'done',
        );
        assert.deepEqual(s.actions, { 'a/sync': 2 });
        assert.deepEqual(s.state, { 'wallet.accounts': 1 });
        assert.deepEqual(s.mock, { getAccountInfo: 1 });
        assert.throws(() => observe.summarize(lines, [], 'nope'), /no mark "nope"/);
    });
    test('keeps the last text read of each selector inside the window, numbers and long tokens redacted', () => {
        const lines = [
            { t: 1, kind: 'text' as const, path: '@type', text: 'before' },
            { t: 10, kind: 'mark' as const, label: 'go' },
            { t: 11, kind: 'text' as const, path: '@type', text: 'first' },
            { t: 12, kind: 'text' as const, path: '@type', text: 'BIP44, Hex' },
            { t: 20, kind: 'mark' as const, label: 'done' },
            { t: 21, kind: 'text' as const, path: '@type', text: 'after' },
        ];
        assert.deepEqual(observe.summarize(lines, [], 'go', 'done').text, { '@type': 'BIP44, Hex' });
        assert.equal(
            observe.redactText(' Balance\n 0.123 ETH  to 0xcb6139253d4fa49712C08BF0Cb4F6ea6c2007bF5 '),
            'Balance <n> ETH to <redacted>',
        );
        assert.equal(observe.selectorOf('@wallet/account-details'), '[data-testid="@wallet/account-details"]');
        assert.equal(observe.selectorOf('h2.title'), 'h2.title');
    });
    test('without --from, the window starts with the observer: earlier mock calls belong to another run', () => {
        const lines = [
            { t: 100, kind: 'info' as const, text: 'actions from suite.actions' },
            { t: 110, kind: 'action' as const, type: 'a/sync' },
        ];
        const s = observe.summarize(lines, [
            { t: 50, method: 'getAccountInfo' },
            { t: 120, method: 'getInfo' },
        ]);
        assert.deepEqual(s.mock, { getInfo: 1 });
        assert.deepEqual(s.actions, { 'a/sync': 1 });
    });
    test('readObservedLines skips malformed lines missing discriminated-union fields', () => {
        const f = path.join(dir, 'obs.jsonl');
        fs.writeFileSync(
            f,
            [
                JSON.stringify({ t: 1, kind: 'action', type: 'a/ok' }),
                JSON.stringify({ t: 2, kind: 'action' }), // missing type
                JSON.stringify({ t: 3, kind: 'unknown-kind', text: 'x' }),
                JSON.stringify({ t: 4, kind: 'mark', label: 'done' }),
                '{"t":5',
            ].join('\n'),
        );
        assert.deepEqual(observe.readObservedLines(f), [
            { t: 1, kind: 'action', type: 'a/ok' },
            { t: 4, kind: 'mark', label: 'done' },
        ]);
    });
});
