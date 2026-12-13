// e2e-run.ts and scenarios.ts: the report summary, the launcher patch, the scenarios file and the comparison. Runs and
// explorations are exercised for real against PR 36028's builds, not here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-e2e-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(dir, 'home');

const e2e = await import('../e2e-run.ts');
const scenarios = await import('../scenarios.ts');

describe('regtest', () => {
    test('a run brings regtest up only for a test file that uses it', () => {
        const from = path.join(dir, 'checkout');
        fs.mkdirSync(path.join(from, 'suite', 'e2e', 'tests'), { recursive: true });
        fs.writeFileSync(
            path.join(from, 'suite', 'e2e', 'tests', 'a.test.ts'),
            "const s = asNetworkSymbol('regtest');",
        );
        fs.writeFileSync(path.join(from, 'suite', 'e2e', 'tests', 'b.test.ts'), "const s = asNetworkSymbol('eth');");
        assert.equal(e2e.usesRegtest(from, ['tests/b.test.ts', 'tests/a.test.ts']), true);
        assert.equal(e2e.usesRegtest(from, ['tests/b.test.ts', 'tests/missing.test.ts']), false);
    });
});

describe('what a killed run left', () => {
    test('ends the recorded groups still running from the clone, never a group of somebody else', async () => {
        const clone = path.join(dir, 'clones', 'aaaaaaaaaaaa.e2e');
        fs.mkdirSync(path.join(clone, '.suite-build'), { recursive: true });
        // as a killed run leaves them: the group's leader gone, a member adopted by launchd, its command naming its dir
        const start = async (where: string): Promise<{ group: number; pid: number }> => {
            const sh = spawn(
                '/bin/sh',
                ['-c', '"$0" -e "setTimeout(() => {}, 60000)" "$1" >/dev/null 2>&1 & echo $!', process.execPath, where],
                { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
            );
            let out = '';
            sh.stdout.on('data', (d: Buffer) => (out += d.toString()));
            await once(sh, 'exit');

            return { group: sh.pid ?? 0, pid: Number(out.trim()) };
        };
        const alive = (pid: number): boolean => {
            try {
                process.kill(pid, 0);

                return true;
            } catch {
                return false;
            }
        };
        const left = await start(path.join(clone, 'node_modules', 'playwright'));
        const foreign = await start(path.join(dir, 'elsewhere'));
        try {
            fs.writeFileSync(
                path.join(clone, '.suite-build', 'e2e-groups.json'),
                JSON.stringify([left.group, foreign.group]),
            );
            const lines: string[] = [];
            e2e.endLeftGroups(clone, l => lines.push(l));
            assert.equal(alive(left.pid), false);
            assert.equal(alive(foreign.pid), true, 'a group not running from the clone is left alone');
            assert.equal(lines.length, 1);
            assert.equal(fs.existsSync(path.join(clone, '.suite-build', 'e2e-groups.json')), false);
        } finally {
            for (const x of [left, foreign]) if (alive(x.pid)) process.kill(x.pid, 'SIGKILL');
        }
    });
});

describe('the Playwright report', () => {
    const result = (status: string, extra: object = {}) => ({ status, errors: [], steps: [], ...extra });
    const report = {
        suites: [
            {
                file: 'wallet/a.test.ts',
                suites: [
                    {
                        specs: [
                            {
                                title: 'syncs once',
                                tests: [
                                    {
                                        projectName: 'T3W1',
                                        results: [
                                            result('passed'),
                                            result('failed', {
                                                errors: [
                                                    { message: '\u001b[31mError: expect(received)\u001b[39m\n  more' },
                                                ],
                                                steps: [
                                                    { title: 'setup' },
                                                    {
                                                        title: 'The account was fetched once',
                                                        error: { message: 'x' },
                                                        steps: [{ title: 'expect.toEqual', error: { message: 'x' } }],
                                                    },
                                                ],
                                            }),
                                        ],
                                    },
                                    { projectName: 'T3T1', results: [result('skipped')] },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
        errors: [],
    };

    test('folds repeats per test and project, with the first error line and the deepest failed step', () => {
        const { tests, setupError } = e2e.summarizeReport(report);
        assert.equal(setupError, undefined);
        const w = tests.find(t => t.project === 'T3W1');
        assert.deepEqual(
            { runs: w?.runs, passed: w?.passed, failed: w?.failed, file: w?.file },
            { runs: 2, passed: 1, failed: 1, file: 'wallet/a.test.ts' },
        );
        assert.deepEqual(w?.errors, [{ message: 'Error: expect(received)', step: 'expect.toEqual', at: null }]);
        assert.equal(tests.find(t => t.project === 'T3T1')?.skipped, 1);
    });
    test('a failure in a hook has its step from the steps reporter, with where it was thrown and what it waited for', () => {
        const startTime = '2026-12-11T07:29:58.065Z';
        const hooked = {
            suites: [
                {
                    file: 'wallet/a.test.ts',
                    specs: [
                        {
                            title: 'syncs once',
                            tests: [
                                {
                                    projectName: 'T3W1',
                                    results: [
                                        result('failed', {
                                            startTime,
                                            workerIndex: 1,
                                            errors: [
                                                {
                                                    message:
                                                        "TimeoutError: locator.click: Timeout 300ms exceeded.\nCall log:\n\u001b[2m  - waiting for getByTestId('@settings-coins/discovery-button')\u001b[22m\n",
                                                    location: {
                                                        file: '/clones/b2c8.e2e/suite/e2e/support/pageObjects/settings/settingsPage.ts',
                                                        line: 331,
                                                        column: 9,
                                                    },
                                                },
                                            ],
                                        }),
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
            errors: [],
        };
        const stepsFile = path.join(dir, 'a.steps.jsonl');
        const line = (workerIndex: number, step: string) =>
            JSON.stringify({ project: 'T3W1', title: 'syncs once', startTime, workerIndex, step });
        // another worker's run that started in the same millisecond, and a line a killed run cut off
        fs.writeFileSync(stepsFile, `${line(0, 'other')}\n${line(1, 'DevicePrompt.allowAutoconnect()')}\n{"proj`);
        const [t] = e2e.summarizeReport(hooked, e2e.readFailedSteps(stepsFile)).tests;
        assert.deepEqual(t?.errors, [
            {
                message:
                    "TimeoutError: locator.click: Timeout 300ms exceeded. (waiting for getByTestId('@settings-coins/discovery-button'))",
                step: 'DevicePrompt.allowAutoconnect()',
                at: 'support/pageObjects/settings/settingsPage.ts:331',
            },
        ]);
    });
    test('a run that failed before any test says why', () => {
        const r = e2e.summarizeReport({ suites: [], errors: [{ message: 'SyntaxError: x\n at y' }] });
        assert.equal(r.setupError, 'SyntaxError: x');
    });
});

test('test files are named one way, and only files run', () => {
    const from = path.join(dir, 'checkout');
    fs.mkdirSync(path.join(from, 'suite', 'e2e', 'tests', 'wallet'), { recursive: true });
    fs.writeFileSync(path.join(from, 'suite', 'e2e', 'tests', 'wallet', 'a.test.ts'), '');
    assert.deepEqual(e2e.testFiles(from, ['./tests/wallet/a.test.ts', 'tests//wallet/a.test.ts']), [
        'tests/wallet/a.test.ts',
        'tests/wallet/a.test.ts',
    ]);
    assert.throws(() => e2e.testFiles(from, ['tests/wallet']), /not a test file/);
    assert.throws(() => e2e.testFiles(from, ['../e2e/tests/wallet/a.test.ts']), /not a test file/);
});

describe('the desktop launcher patch', () => {
    const clone = path.join(dir, 'clone');
    const file = path.join(clone, 'suite', 'e2e', 'support', 'electron.ts');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const launcher = `const removeUserDataArgument = '--remove-user-data-on-start';\nconst buildArgs = () => {\n    const args = [\n        appDir,\n\n        exposeStoreArgument,\n    ];\n};\n`;

    test('puts a --user-data-dir right after the app', () => {
        fs.writeFileSync(file, launcher);
        e2e.patchElectronLauncher(clone, '/private/tmp/claude/w/e2e/ud');
        assert.match(
            fs.readFileSync(file, 'utf8'),
            /appDir,\n\s+"--user-data-dir=\/private\/tmp\/claude\/w\/e2e\/ud",\n/,
        );
    });
    test('refuses a launcher it does not know, rather than run against the developer profile', () => {
        fs.writeFileSync(file, 'export const launch = () => electron.launch({ args: [dir] });\n');
        assert.throws(() => e2e.patchElectronLauncher(clone, '/x'), /desktop runs are refused/);
    });
});

describe('scenarios', () => {
    const one = {
        id: 'evm-reconnect',
        title: 't',
        covers: ['blockchainThunks.ts'],
        state: 'remembered-evm-wallet',
        mode: 'seed',
        targets: ['web'],
        steps: ['drop'],
        observe: { mock: ['getAccountInfo'], actions: ['@common/wallet-core/accounts/'] },
        expect: { base: 'twice', pr: 'once' },
    };

    test('a valid file parses; a scenario without anything to observe, or a duplicate id, does not', () => {
        assert.equal(
            scenarios.parseScenarios(JSON.stringify({ v: 1, pr: 1, scenarios: [one] }), 'f').scenarios.length,
            1,
        );
        assert.throws(
            () => scenarios.parseScenarios(JSON.stringify({ v: 1, pr: 1, scenarios: [{ ...one, observe: {} }] }), 'f'),
            /observe: at least one/,
        );
        assert.throws(
            () => scenarios.parseScenarios(JSON.stringify({ v: 1, pr: 1, scenarios: [one, one] }), 'f'),
            /evm-reconnect twice/,
        );
        assert.throws(
            () =>
                scenarios.parseScenarios(
                    JSON.stringify({ v: 1, pr: 1, scenarios: [{ ...one, confirmed: { web: { at: 123 } } }] }),
                    'f',
                ),
            /confirmed\.web/,
        );
    });
    test('the names a diff touches: exports it changes and the functions its hunks are in', () => {
        const patch = [
            '@@ -10,3 +10,4 @@ export const syncAccountsWithBlockchainThunk = createThunk(',
            '-export const oldName = 1;',
            '+export async function newName() {}',
            '+const local = 2;',
        ].join('\n');
        assert.deepEqual(scenarios.touchedNames(patch).sort(), [
            'newName',
            'oldName',
            'syncAccountsWithBlockchainThunk',
        ]);
    });
    test('counts what the scenario watches, and what differs between base and PR', () => {
        const summary = (accounts: number, calls: number) => ({
            window: { from: null, to: null },
            actions: { '@common/wallet-core/accounts/fetch/pending': accounts, 'other/x': 9 },
            state: {},
            ws: {},
            mock: { getAccountInfo: calls },
            console: [],
            notes: [],
        });
        const base = scenarios.watchedCounts(summary(2, 6), one.observe);
        const pr = scenarios.watchedCounts(summary(1, 2), one.observe);
        assert.deepEqual(scenarios.diffCounts(base, pr), {
            'action @common/wallet-core/accounts/fetch/pending': [2, 1],
            'action @common/wallet-core/accounts/*': [2, 1],
            'mock getAccountInfo': [6, 2],
        });
        assert.deepEqual(scenarios.diffCounts(base, base), {});
    });
    test('finds the e2e tests of the flows the changed files name, by stem, outside the by-hand dirs', () => {
        const words = scenarios.flowWords([
            'packages/suite/src/actions/wallet/stakeActions.ts',
            'suite-common/wallet-core/src/send/sendFormThunks.ts',
            'packages/suite/src/views/wallet/send/SendRaw.tsx',
        ]);
        assert.deepEqual(words, ['stake', 'send']);
        assert.deepEqual(
            scenarios.e2eTestsOf(
                [
                    'suite/e2e/tests/staking/eth/unstake.test.ts',
                    'suite/e2e/tests/wallet/send-doge.test.ts',
                    'suite/e2e/tests/manual/account/send.test.ts',
                    'suite/e2e/tests/wallet/receive.test.ts',
                ],
                words,
            ),
            ['suite/e2e/tests/staking/eth/unstake.test.ts', 'suite/e2e/tests/wallet/send-doge.test.ts'],
        );
    });
    test('shows only the words two texts differ in, with a little context', () => {
        assert.deepEqual(
            scenarios.textDelta(
                'Account type Learn more Default (BIP44, P2PKH, Base58) Derivation path m/44',
                'Account type Learn more Default (BIP44, Hex) Derivation path m/44',
            ),
            ['… Default (BIP44, P2PKH, Base58) Derivation path …', '… Default (BIP44, Hex) Derivation path …'],
        );
        assert.deepEqual(scenarios.textDelta('a b', 'a b c'), ['a b', 'a b c']);
        assert.deepEqual(scenarios.textDelta('x', 'y'), ['x', 'y']);
    });
    test('compares the watched texts, one never read on a side included', () => {
        const summary = (text: Record<string, string>) => ({
            window: { from: null, to: null },
            actions: {},
            state: {},
            ws: {},
            mock: {},
            console: [],
            notes: [],
            text,
        });
        assert.deepEqual(
            scenarios.diffTexts(
                summary({ '@type': 'BIP44, P2PKH, Base58', '@same': 'x' }),
                summary({ '@type': 'BIP44, Hex', '@same': 'x' }),
                ['@type', '@same', '@missing'],
            ),
            { '@type': ['BIP44, P2PKH, Base58', 'BIP44, Hex'] },
        );
        assert.deepEqual(scenarios.diffTexts(summary({ '@a': 'x' }), summary({}), ['@a']), {
            '@a': ['x', '(not read)'],
        });
    });
    test('flags wide blast-radius diffs (compiler/bundler configs, shared primitives, wide fan-out) and leaves localized diffs alone', () => {
        const localized = scenarios.blastRadiusSignals([
            'suite/send/src/components/SendForm.tsx',
            'suite/send/src/components/SendForm.test.tsx',
            'suite/referrals/src/invite.ts',
        ]);
        assert.equal(localized.wide, false);
        assert.deepEqual(localized.crossCuttingFiles, []);
        assert.deepEqual(localized.wideFanout, []);

        const compilerPr = scenarios.blastRadiusSignals(
            [
                'suite-app/app/webpack/reactCompiler.ts',
                'suite-app/web-app/vite.config.mts',
                'suite-app/web-app/preview.vite.config.mts',
                'suite-app/web-app/viteShared.ts',
                'packages/components/src/components/Markdown/Markdown.tsx',
                'packages/components/src/components/Markdown/Markdown.test.tsx',
                'suite/send/src/components/SendForm.tsx',
            ],
            [
                { name: 'QrCode', file: 'packages/product-components/src/QrCode.tsx', callers: 12 },
                { name: 'LoadingContent', file: 'packages/components/src/LoadingContent.tsx', callers: 47 },
            ],
        );
        assert.equal(compilerPr.wide, true);
        assert.deepEqual(compilerPr.crossCuttingFiles, [
            'suite-app/app/webpack/reactCompiler.ts',
            'suite-app/web-app/vite.config.mts',
            'suite-app/web-app/preview.vite.config.mts',
            'suite-app/web-app/viteShared.ts',
            'packages/components/src/components/Markdown/Markdown.tsx',
        ]);
        assert.deepEqual(
            compilerPr.wideFanout.map(w => w.name),
            ['LoadingContent', 'QrCode'],
        );

        // wide fan-out alone (without a config/shared-layer path) still flags wide blast radius
        const fanoutOnly = scenarios.blastRadiusSignals(
            ['suite-common/wallet-core/src/accounts/selectors.ts'],
            [{ name: 'selectAccounts', file: 'suite-common/wallet-core/src/accounts/selectors.ts', callers: 80 }],
        );
        assert.equal(fanoutOnly.wide, true);
        assert.deepEqual(fanoutOnly.crossCuttingFiles, []);
    });
});
