// abverify.ts: sorting a test's base and PR results, the flake catalogue and the report. The runs themselves are
// exercised for real against PR 36028's builds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const ab = await import('../abverify.ts');

const result = (passed: number, failed: number, error?: { step: string; message: string }) => ({
    file: 'wallet/a.test.ts',
    title: 't',
    project: 'T3W1',
    runs: passed + failed,
    passed,
    failed,
    skipped: 0,
    errors: error ? [error] : [],
});
const atCount = { step: 'The account was fetched once', message: 'Error: expect(received).toEqual(expected)' };
const flakes = ab.loadFlakes();

describe('sorting a test', () => {
    test('a new test failing on base at its assertion and passing on the PR shows the change', () => {
        assert.equal(
            ab.sortOutcome({ changed: true, base: result(0, 1, atCount), pr: result(1, 0), flake: null }),
            'pr-effect',
        );
    });
    test('a new test passing on base too does not show the change', () => {
        assert.equal(ab.sortOutcome({ changed: true, base: result(1, 0), pr: result(1, 0), flake: null }), 'no-effect');
    });
    test('an existing test failing on both at the same step is not the PR’s', () => {
        assert.equal(
            ab.sortOutcome({ changed: false, base: result(0, 1, atCount), pr: result(0, 1, atCount), flake: null }),
            'already-failing',
        );
    });
    test('a PR failure that passes when run once more is flaky; one that fails again is the PR’s', () => {
        const pr = result(0, 1, atCount);
        assert.equal(
            ab.sortOutcome({ changed: false, base: result(1, 0), pr, rerun: result(1, 0), flake: null }),
            'flaky',
        );
        assert.equal(
            ab.sortOutcome({ changed: false, base: result(1, 0), pr, rerun: result(0, 1), flake: null }),
            'caused-by-pr',
        );
        assert.equal(ab.sortOutcome({ changed: true, base: result(0, 1), pr, flake: null }), 'caused-by-pr');
    });
    test('an existing test failing on base and passing on the PR is fixed by it', () => {
        assert.equal(
            ab.sortOutcome({ changed: false, base: result(0, 1, atCount), pr: result(1, 0), flake: null }),
            'fixed-by-pr',
        );
    });
    test('a test that neither passed nor failed on the PR is skipped, not passing', () => {
        const skipped = { ...result(0, 0), runs: 1, skipped: 1 };
        assert.equal(ab.sortOutcome({ changed: true, base: skipped, pr: skipped, flake: null }), 'skipped');
    });
});

describe('which tests the PR adds or changes', () => {
    test('a reported file (relative to testDir) is the run’s file (relative to suite/e2e)', () => {
        const files = ['tests/wallet/send-doge.test.ts', 'tests/wallet/backend-connect-sync.test.ts'];
        assert.equal(ab.runFileOf(files, 'wallet/send-doge.test.ts'), 'tests/wallet/send-doge.test.ts');
        assert.equal(ab.runFileOf(files, 'doge.test.ts'), null);
    });
    test('a new title is new, a test whose own text changed is changed, an untouched one is neither', () => {
        const base = [
            "import { test } from '@playwright/test';",
            '',
            "test.describe('wallet', () => {",
            "    test('sends', async () => {",
            '        await send();',
            '    });',
            '',
            "    test('syncs', async () => {",
            '        expect(calls).toBe(6);',
            '    });',
            '});',
            '',
        ].join('\n');
        const pr = [
            "import { test, expect } from '@playwright/test';",
            '',
            "test.describe('wallet', () => {",
            "    test('sends', async () => {",
            '        await send();',
            '    });',
            '',
            '    // the count the PR changes',
            "    test('syncs', async () => {",
            '        expect(calls).toBe(2);',
            '    });',
            '',
            '    test(',
            "        'syncs once',",
            '        async () => {',
            '            expect(calls).toBe(1);',
            '        },',
            '    );',
            '});',
            '',
        ].join('\n');
        assert.deepEqual(
            [...ab.changedTests(base, pr, ['sends', 'syncs', 'syncs once'])],
            [
                ['syncs', 'changed'],
                ['syncs once', 'new'],
            ],
        );
        // an untouched last test that gets a new one after it is still untouched
        assert.deepEqual(
            [
                ...ab.changedTests(base, base.replace('});\n});', "});\n\n    test('x', () => {});\n});"), [
                    'syncs',
                    'x',
                ]),
            ],
            [['x', 'new']],
        );
    });
    test('a file base lacks is all new; a title not found as written counts as changed', () => {
        assert.deepEqual([...ab.changedTests(null, "test('a', () => {});", ['a'])], [['a', 'new']]);
        assert.deepEqual(
            [...ab.changedTests("test('it\\'s', () => {});", "test('it\\'s', () => {});", ["it's"])],
            [["it's", 'changed']],
        );
    });
});

describe('known flakes', () => {
    test('the catalogue loads, and a failure with a flake’s signature on its model is labelled', () => {
        const hit = ab.matchFlake(flakes, {
            model: 'T3W1',
            target: 'web',
            step: 'allowAutoconnect',
            message: "Error: 'confirm on device' prompt should be visible",
        });
        assert.equal(hit?.id, 't3w1-autoconnect');
        assert.equal(
            ab.sortOutcome({ changed: false, base: result(1, 0), pr: result(0, 1, atCount), flake: hit }),
            'known-flake',
        );
    });
    test('the same failure on another model, or a count assertion, is no known flake', () => {
        assert.equal(
            ab.matchFlake(flakes, {
                model: 'T3T1',
                target: 'web',
                step: 'allowAutoconnect',
                message: 'Timeout 30000ms',
            }),
            null,
        );
        assert.equal(ab.matchFlake(flakes, { model: 'T3W1', target: 'web', ...atCount }), null);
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
    test('a table row per test with both sides and the outcome, pipes escaped', () => {
        const md = ab.renderResults(
            [
                {
                    target: 'web',
                    model: 'T3W1',
                    file: 'wallet/a.test.ts',
                    title: 'syncs | once',
                    change: 'new',
                    base: { passed: 0, runs: 1, ...atCount },
                    pr: { passed: 1, runs: 1, step: null, message: null },
                    outcome: 'pr-effect',
                },
            ],
            'a'.repeat(40),
            'b'.repeat(40),
        );
        assert.match(md, /shows the change: 1/);
        assert.match(
            md,
            /\| syncs &#124; once \(new\) \| T3W1 \| web \| 0\/1 \| 1\/1 \| shows the change \(base fails at: The account was fetched once\) \|/,
        );
    });
});
