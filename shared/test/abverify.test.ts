// abverify.ts: sorting a test's base and PR results, which tests the PR adds or changes, the flake catalogue and the
// report. The runs themselves are exercised for real against PR 36028's builds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-abverify-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ab = await import('../abverify.ts');

type Err = { step: string | null; message: string; at?: string | null };
const result = (passed: number, failed: number, error?: Err) => ({
    file: 'wallet/a.test.ts',
    title: 't',
    project: 'T3W1',
    runs: passed + failed,
    passed,
    failed,
    skipped: 0,
    errors: error ? [error] : [],
});
const atCount: Err = {
    step: 'The account was fetched once',
    message: 'Error: expect(received).toEqual(expected)',
    at: 'tests/wallet/a.test.ts:100',
};
const autoconnect: Err = {
    step: 'DevicePrompt.allowAutoconnect()',
    message: "Error: expected 'confirm on device' prompt to be visible",
    at: 'support/pageObjects/devicePrompt.ts:110',
};
const flakes = ab.loadFlakes();
const isFlake = (t: ReturnType<typeof result>): boolean =>
    ab.matchFlake(flakes, {
        model: t.project,
        target: 'web',
        step: t.errors[0]?.step ?? null,
        message: t.errors[0]?.message ?? '',
    }) !== null;
const sort = (o: {
    changed: boolean;
    base?: ReturnType<typeof result>;
    pr?: ReturnType<typeof result>;
    baseRerun?: ReturnType<typeof result>;
    prRerun?: ReturnType<typeof result>;
}) => ab.sortOutcome({ base: undefined, pr: undefined, ...o, isFlake });

describe('sorting a test', () => {
    test('a new test failing on base and passing on the PR shows the change; passing on both it does not', () => {
        assert.equal(sort({ changed: true, base: result(0, 1, atCount), pr: result(1, 0) }), 'pr-effect');
        assert.equal(sort({ changed: true, base: result(1, 0), pr: result(1, 0) }), 'no-effect');
    });
    test('an existing test failing on both in the same step at the same line is not the PR’s', () => {
        assert.equal(
            sort({ changed: false, base: result(0, 1, atCount), pr: result(0, 1, atCount) }),
            'already-failing',
        );
    });
    test('the same step failing at another line, or two failures with no step or line, are not the same failure', () => {
        const elsewhere = { ...atCount, at: 'tests/wallet/a.test.ts:120' };
        assert.equal(
            sort({ changed: false, base: result(0, 1, atCount), pr: result(0, 1, elsewhere) }),
            'caused-by-pr',
        );
        const nowhere: Err = { step: null, message: 'Error: x', at: null };
        assert.equal(sort({ changed: false, base: result(0, 1, nowhere), pr: result(0, 1, nowhere) }), 'caused-by-pr');
    });
    test('a PR failure that passes when run once more is flaky; one that fails again is the PR’s', () => {
        const pr = result(0, 1, atCount);
        assert.equal(sort({ changed: false, base: result(1, 0), pr, prRerun: result(1, 0) }), 'flaky');
        assert.equal(sort({ changed: false, base: result(1, 0), pr, prRerun: result(0, 1, atCount) }), 'caused-by-pr');
    });
    test('a known flake on the PR is labelled once it passes when run once more, and is the PR’s when it fails again', () => {
        const pr = result(0, 1, autoconnect);
        assert.equal(sort({ changed: true, base: result(1, 0), pr, prRerun: result(1, 0) }), 'known-flake');
        assert.equal(
            sort({ changed: true, base: result(1, 0), pr, prRerun: result(0, 1, autoconnect) }),
            'caused-by-pr',
        );
    });
    test('a known flake on base says nothing about the change until base runs once more', () => {
        const flaked = result(0, 1, autoconnect);
        assert.equal(sort({ changed: true, base: flaked, pr: result(1, 0) }), 'known-flake');
        assert.equal(sort({ changed: false, base: flaked, pr: result(1, 0) }), 'known-flake');
        assert.equal(sort({ changed: true, base: flaked, baseRerun: result(1, 0), pr: result(1, 0) }), 'no-effect');
        assert.equal(
            sort({ changed: true, base: flaked, baseRerun: result(0, 1, atCount), pr: result(1, 0) }),
            'pr-effect',
        );
    });
    test('an existing test failing on base and passing on the PR is fixed by it', () => {
        assert.equal(sort({ changed: false, base: result(0, 1, atCount), pr: result(1, 0) }), 'fixed-by-pr');
    });
    test('a PR pass without a base result is no evidence either way', () => {
        assert.equal(sort({ changed: true, pr: result(1, 0) }), 'no-base');
        assert.equal(
            sort({ changed: false, base: { ...result(0, 0), runs: 1, skipped: 1 }, pr: result(1, 0) }),
            'no-base',
        );
    });
    test('a test that neither passed nor failed on the PR is skipped', () => {
        const skipped = { ...result(0, 0), runs: 1, skipped: 1 };
        assert.equal(sort({ changed: true, base: skipped, pr: skipped }), 'skipped');
    });
});

describe('which tests the PR adds or changes', () => {
    const file = (...lines: string[]) => `${lines.join('\n')}\n`;
    const base = file(
        "import { test } from '@playwright/test';",
        '',
        "test.describe('wallet', () => {",
        '    test.beforeEach(async () => {',
        '        await setup();',
        '    });',
        '',
        "    test('sends', async () => {",
        '        await send();',
        '    });',
        '',
        "    test('syncs', async () => {",
        '        expect(calls).toBe(6);',
        '    });',
        '});',
        '',
        "test.describe('hidden wallet', () => {",
        '    test.beforeEach(async () => {',
        '        await addHiddenWallet();',
        '    });',
        '',
        "    test('syncs its own', async () => {",
        '        expect(calls).toBe(1);',
        '    });',
        '});',
        '',
        'const helper = () => 1;',
    );
    const titles = ['sends', 'syncs', 'syncs its own'];

    test('a reported file (relative to testDir) is the run’s file (relative to suite/e2e)', () => {
        const files = ['tests/wallet/send-doge.test.ts', 'tests/wallet/backend-connect-sync.test.ts'];
        assert.equal(ab.runFileOf(files, 'wallet/send-doge.test.ts'), 'tests/wallet/send-doge.test.ts');
        assert.equal(ab.runFileOf(files, 'doge.test.ts'), null);
    });
    test('a new title is new, a test whose own text changed is changed, an untouched one is neither', () => {
        const pr = base
            .replace('toBe(6)', 'toBe(2)')
            .replace(
                "    test('syncs its own'",
                "    // a new one\n    test(\n        'syncs once',\n        async () => {\n            expect(calls).toBe(1);\n        },\n    );\n\n    test('syncs its own'",
            );
        assert.deepEqual(
            [...ab.changedTests(base, pr, [...titles, 'syncs once'])],
            [
                ['syncs', 'changed'],
                ['syncs once', 'new'],
            ],
        );
    });
    test('a change to a hook, a helper or a test that did not run leaves the tests around it alone', () => {
        const pr = base
            .replace('addHiddenWallet()', 'addHiddenWallet({ passphrase: "a" })')
            .replace('() => 1', '() => 2')
            .replace(
                "});\n\ntest.describe('hidden",
                "\n    test('desktop only @desktopOnly', async () => {});\n});\n\ntest.describe('hidden",
            );
        assert.deepEqual([...ab.changedTests(base, pr, titles)], []);
    });
    test('a file base lacks is all new; a title not in the file as written is unknown only when the file changed', () => {
        assert.deepEqual([...ab.changedTests(null, base, ['sends'])], [['sends', 'new']]);
        const looped = file('for (const coin of coins) {', '    test(`Enables ${coin}`, async () => {});', '}');
        assert.deepEqual([...ab.changedTests(looped, looped, ['Enables BTC'])], []);
        assert.deepEqual(
            [...ab.changedTests(looped, looped.replace('{});', '{ await x(); });'), ['Enables BTC'])],
            [['Enables BTC', 'unknown']],
        );
    });
});

describe('known flakes', () => {
    test('the catalogue loads, and a failure with a flake’s signature on its model matches it', () => {
        assert.equal(ab.matchFlake(flakes, { model: 'T3W1', target: 'web', ...autoconnect })?.id, 't3w1-autoconnect');
        assert.equal(
            ab.matchFlake(flakes, {
                model: 'T2T1',
                target: 'desktop',
                step: 'SettingsPage.changeNetworks({"enableNetworks":["eth"]})',
                message:
                    "TimeoutError: locator.click: Timeout 15000ms exceeded. (waiting for getByTestId('@settings-coins/discovery-button'))",
            })?.id,
            'first-discovery-race',
        );
    });
    test('the same failure on another model, a count assertion or another activation step matches none', () => {
        assert.equal(ab.matchFlake(flakes, { model: 'T3T1', target: 'web', ...autoconnect }), null);
        assert.equal(
            ab.matchFlake(flakes, { model: 'T3W1', target: 'web', ...atCount, message: atCount.message }),
            null,
        );
        for (const f of [
            {
                step: 'ReceiveAccount.activateNetworkForReceiveAccount({"symbol":"eth"})',
                message: 'Error: expect(locator).toBeVisible() failed',
            },
            {
                step: 'SettingsPage.changeNetworks({"enableNetworks":["eth"]})',
                message: 'TimeoutError: locator.click: Timeout 15000ms exceeded.',
            },
        ])
            assert.equal(ab.matchFlake(flakes, { model: 'T2T1', target: 'desktop', ...f }), null);
    });
    test('a pattern that is no regular expression stops the catalogue from loading', () => {
        const bad = path.join(dir, 'flakes.json');
        fs.writeFileSync(bad, JSON.stringify({ v: 1, flakes: [{ id: 'x', title: 'x', doc: 'x', step: '[' }] }));
        assert.throws(() => ab.loadFlakes(bad), /x: a pattern is no regular expression/);
    });
});

test('every known flake points at its section in shared/docs/flakes.md', () => {
    const doc = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'flakes.md'), 'utf8');
    const anchors = [...doc.matchAll(/^## (.+)$/gm)].map(m =>
        (m[1] ?? '')
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, '')
            .replaceAll(' ', '-'),
    );
    for (const f of flakes) assert.ok(anchors.includes(f.doc.split('#')[1] ?? ''), `${f.id}: ${f.doc}`);
});

describe('the report', () => {
    const side = (passed: number, runs: number, e: Err | null = null) => ({
        passed,
        runs,
        step: e?.step ?? null,
        message: e?.message ?? null,
        at: e?.at ?? null,
    });
    const results = {
        v: 1 as const,
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        setup: [{ target: 'desktop' as const, run: 'ab-base-desktop', error: 'Error: Cannot find module x' }],
        verdicts: [
            {
                target: 'web' as const,
                model: 'T3W1',
                file: 'wallet/a.test.ts',
                title: 'syncs | once',
                change: 'new' as const,
                base: side(0, 1, atCount),
                pr: side(1, 1),
                outcome: 'pr-effect' as const,
            },
            {
                target: 'web' as const,
                model: 'T3W1',
                file: 'wallet/a.test.ts',
                title: 'sends',
                change: null,
                base: side(0, 1, autoconnect),
                baseRerun: side(0, 1, autoconnect),
                pr: side(1, 1),
                outcome: 'known-flake' as const,
                flake: { id: 't3w1-autoconnect', side: 'base' as const },
            },
        ],
    };

    test('a row per test with both sides, their reruns and the outcome, pipes escaped, and the runs that did not start', () => {
        const md = ab.renderResults(results);
        assert.match(md, /- \*\*desktop, ab-base-desktop did not run its tests:\*\* Error: Cannot find module x/);
        assert.match(md, /shows the change: 1 · known flake: 1/);
        assert.match(
            md,
            /\| syncs &#124; once \(new\) \| T3W1 \| web \| 0\/1 \| 1\/1 \| shows the change \(base fails at: The account was fetched once\) \|/,
        );
        assert.match(
            md,
            /\| sends \| T3W1 \| web \| 0\/1, rerun 0\/1 \| 1\/1 \| known flake \(t3w1-autoconnect, on base\) \|/,
        );
    });
    test('the command fails for a failure on the PR or a PR run that did not start, not for base’s', () => {
        assert.equal(ab.failsOnPr(results), false);
        assert.equal(ab.failsOnPr({ ...results, setup: [{ target: 'web', run: 'ab-pr-web', error: 'x' }] }), true);
        const [first] = results.verdicts;
        assert.ok(first);
        assert.equal(ab.failsOnPr({ ...results, verdicts: [{ ...first, outcome: 'caused-by-pr' }] }), true);
    });
});
