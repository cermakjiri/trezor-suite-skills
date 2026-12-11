// states.ts and observe.ts: loading states from a checkout, the seed payload, and the observer's pure parts. Applying a
// state to an app is exercised for real by `suite-states apply`, not here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-states-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(dir, 'home');

const states = await import('../states.ts');
const observe = await import('../observe.ts');

const STATE = {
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
        assert.deepEqual(states.modesOf(all[0] as never), ['seed', 'device']);
    });
    test('refuses a file that exports no readable state, and a checkout without states', async () => {
        fs.writeFileSync(path.join(statesDir, 'broken.ts'), "export const broken = { name: 'Bad Name' };\n");
        await assert.rejects(states.loadStates(checkout), /broken\.ts exports no state/);
        fs.rmSync(path.join(statesDir, 'broken.ts'));
        await assert.rejects(states.loadStates(dir), /test\/e2e-named-states/);
    });
    test('a descriptor with a dash, or an account of a wallet the state lacks, is no state', () => {
        const dash = { ...STATE, seedAccounts: [{ ...STATE.seedAccounts[0], descriptor: '0x-a' }] };
        const wallet = { ...STATE, seedAccounts: [{ ...STATE.seedAccounts[0], wallet: 2 }] };
        assert.equal(states.isSuiteState(STATE), true);
        assert.equal(states.isSuiteState(dash), false);
        assert.equal(states.isSuiteState(wallet), false);
    });
});

describe('the seed payload', () => {
    test('one remembered device per wallet, the accounts on their wallet, synthetic ones after the given', () => {
        const { storage, selectedDevice } = states.seedPayload(STATE as never);
        const devices = storage.devices as {
            state: { staticSessionId: string };
            instance?: number;
            remember: boolean;
        }[];
        const accounts = storage.accounts as { deviceState: string; key: string; index: number; descriptor: string }[];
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
    test('the size of a sampled value, never the value', () => {
        assert.equal(observe.sizeOf([1, 2]), 2);
        assert.equal(observe.sizeOf({ a: 1 }), 1);
        assert.equal(observe.sizeOf(null), null);
    });
});
