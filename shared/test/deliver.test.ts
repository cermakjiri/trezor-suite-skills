// deliver.ts and workflow.ts: what is pure or local. The check, the push and CI ran for real on PR 36028 (a push that
// had nothing to push, dry runs of the rest); a killed workflow run was resumed for real too.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { DeliverState } from '../deliver.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-deliver-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(dir, 'home');

/** A repo with an `app` file and suite/e2e, committed as `base`; `commit` adds a commit and returns its sha. */
const repoAt = (name: string) => {
    const repo = path.join(dir, name);
    fs.mkdirSync(path.join(repo, 'suite', 'e2e'), { recursive: true });
    const git = (...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
            cwd: repo,
            encoding: 'utf8',
        });
        assert.equal(r.status, 0, r.stderr);

        return r.stdout.trim();
    };
    git('init', '--quiet', '--initial-branch=main');
    const commit = (file: string, text: string): string => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
        git('add', '-A');
        git('commit', '--quiet', '-m', file);

        return git('rev-parse', 'HEAD');
    };
    commit('app.ts', 'a\n');

    return { repo, git, commit };
};

const deliver = await import('../deliver.ts');
const workflow = await import('../workflow.ts');

describe('pr-deliver', () => {
    test('changed files go to the package whose dir is their longest prefix; root files to none', () => {
        const groups = deliver.groupByPackage(
            [
                'suite-common/wallet-core/src/a.ts',
                'suite/e2e/tests/wallet/x.test.ts',
                'suite/e2e/support/y.ts',
                'package.json',
                'docs/z.md',
            ],
            ['suite-common/wallet-core', 'suite/e2e', 'suite', 'packages/suite'],
        );
        assert.deepEqual(Object.fromEntries(groups), {
            'suite-common/wallet-core': ['suite-common/wallet-core/src/a.ts'],
            'suite/e2e': ['suite/e2e/tests/wallet/x.test.ts', 'suite/e2e/support/y.ts'],
        });
    });
    test('a push is nothing, a fast-forward, forced only when asked, else refused', () => {
        const plan = (remote: string | null, contains: boolean, force = false) =>
            deliver.pushPlan({ remote, head: 'h', contains, force });
        assert.equal(plan('h', true), 'nothing');
        assert.equal(plan(null, false), 'fast-forward');
        assert.equal(plan('r', true), 'fast-forward');
        assert.equal(plan('r', false), 'refuse');
        assert.equal(plan('r', false, true), 'force');
    });
    test('the comment starts with the agent’s name and version, once, and ends with the marker', () => {
        for (const name of ['Claude Opus 5.5', 'GPT-6.2 Sol', 'GPT-5.3-Codex', 'Gemini 3.8 Flash', 'MAI Code 2 Flash'])
            assert.equal(deliver.isAgentName(name), true, name);
        for (const name of ['claude-opus-5.5', 'Claude', 'Claude "5"'])
            assert.equal(deliver.isAgentName(name), false, name);
        const body = deliver.commentBody('Claude Opus 5.5', 'Base `a`, PR `b`.\n');
        assert.equal(body, `🤖 Agent Claude Opus 5.5: Base \`a\`, PR \`b\`.\n\n${deliver.MARKER}\n`);
        assert.equal(deliver.commentBody('Claude Opus 5.5', body), body);
        // keyed markers isolate independent comments and keep ATX headings on their own line
        assert.equal(deliver.markerFor('profiling'), '<!-- suite-skills:profiling -->');
        assert.equal(deliver.markerFor('ui-check'), '<!-- suite-skills:ui-check -->');
        for (const bad of ['', '-bad', 'Bad', 'has space', 'a/b'])
            assert.throws(() => deliver.markerFor(bad), { message: /--key/ });
        const headingBody = deliver.commentBody('Claude Opus 5.5', '## Profiling\n\nTable\n', 'profiling');
        assert.equal(
            headingBody,
            '🤖 Agent Claude Opus 5.5:\n\n## Profiling\n\nTable\n\n<!-- suite-skills:profiling -->\n',
        );
        assert.equal(deliver.commentBody('Claude Opus 5.5', headingBody, 'profiling'), headingBody);
    });
    test('keyed comments migrate legacy single-comment state and keep slots independent', () => {
        const legacy = { at: '2026-12-10T00:00:00Z', id: 1, url: 'https://u/1', action: 'created' as const };
        const prof = { at: '2026-12-12T00:00:00Z', id: 2, url: 'https://u/2', action: 'created' as const };
        const ui = { at: '2026-12-12T01:00:00Z', id: 3, url: 'https://u/3', action: 'updated' as const };
        const s: DeliverState = { v: 1, comment: legacy };
        deliver.recordComment(s, 'profiling', prof);
        assert.deepEqual(s.comments, { 'pr-deliver': legacy, profiling: prof });
        assert.deepEqual(s.comment, legacy);
        deliver.recordComment(s, 'ui-check', ui);
        assert.deepEqual(s.comments, { 'pr-deliver': legacy, profiling: prof, 'ui-check': ui });
        const fresh: DeliverState = { v: 1 };
        deliver.recordComment(fresh, 'profiling', prof);
        assert.deepEqual(fresh.comment, prof);
    });
    test('React Compiler check triggers on .tsx/.jsx, compiler config, or code under REACT_COMPILER_PATHS', () => {
        const paths = deliver.parseReactCompilerPaths(`
            // comment mentioning 'ignored/path'
            export const REACT_COMPILER_PATHS: readonly string[] = [
                'suite-common',
                /* block 'also-ignored' */
                "packages/suite/src/hooks",
            ];
        `);
        assert.deepEqual(paths, ['suite-common', 'packages/suite/src/hooks']);
        assert.equal(deliver.needsReactCompilerCheck(['suite-app/web-app/src/Foo.tsx'], paths), true);
        assert.equal(deliver.needsReactCompilerCheck(['packages/suite/src/hooks/useX.ts'], paths), true);
        assert.equal(deliver.needsReactCompilerCheck(['suite-common/wallet-core/src/a.ts'], paths), true);
        assert.equal(deliver.needsReactCompilerCheck(['suite-app/app/webpack/reactCompiler.ts'], paths), true);
        assert.equal(deliver.needsReactCompilerCheck(['packages/utils/src/array.ts'], paths), false);
        assert.equal(deliver.needsReactCompilerCheck(['suite-common/README.md'], paths), false);
        assert.equal(deliver.needsReactCompilerCheck(['suite-common-extra/src/a.ts'], paths), false);
    });
    test('patchPrBody replaces one heading section, preserves CRLF and bot markers, and rejects ambiguous targets', () => {
        const bot = '<!-- linear:START -->\r\nLinear block\r\n<!-- linear:END -->\r\n';
        const live =
            [
                '🤖 Agent Claude Opus 5.5:',
                '',
                '## Description',
                '',
                '- old bullet',
                '',
                '### Details',
                '',
                '```md',
                '## Description',
                '```',
                '',
                '## Notes for QA',
                '',
                '## Related Issue',
                '',
                'Resolve #1',
                '',
                '## Screenshots:',
                '',
                '',
            ].join('\r\n') + bot;
        const patched = deliver.patchPrBody(live, '## Description', '- new bullet\n- second bullet');
        assert.equal(patched.endsWith(bot), true);
        assert.equal(patched.includes('\r\n'), true);
        assert.equal(patched.includes('- old bullet'), false);
        assert.equal(patched.includes('### Details'), false);
        assert.equal(
            patched.includes('## Description\r\n\r\n- new bullet\r\n- second bullet\r\n\r\n## Notes for QA'),
            true,
        );
        // patching the last section before botTail preserves blank separation and the bot tail
        const patchedLast = deliver.patchPrBody(live, '## Screenshots:', '![shot](https://example/a.png)');
        assert.equal(
            patchedLast.endsWith(`\r\n## Screenshots:\r\n\r\n![shot](https://example/a.png)\r\n\r\n${bot}`),
            true,
        );
        // optional agent prefix is added once when missing and not duplicated when present
        const unprefixed = '## Description\n\nold\n\n## Notes for QA\n';
        const withAgent = deliver.patchPrBody(unprefixed, '## Description', 'new', 'Gemini 4 Neon');
        assert.equal(withAgent, '🤖 Agent Gemini 4 Neon:\n\n## Description\n\nnew\n\n## Notes for QA\n');
        assert.equal(deliver.patchPrBody(withAgent, '## Description', 'new', 'Gemini 4 Neon'), withAgent);
        // missing or duplicated headings are refused
        assert.throws(() => deliver.patchPrBody(unprefixed, '## Missing', 'x'), { message: /not found/ });
        assert.throws(
            () => deliver.patchPrBody('## Description\n\na\n\n## Description\n\nb\n', '## Description', 'x'),
            { message: /matched 2 times/ },
        );
        // fenced heading outside target does not trigger duplicate error
        const withFence = '## Description\n\nold\n\n## Notes for QA\n\n~~~\n## Description\n~~~\n';
        assert.match(
            deliver.patchPrBody(withFence, '## Description', 'fresh'),
            /^## Description\n\nfresh\n\n## Notes for QA/,
        );
    });
    test('a branch with a merge commit is checked merged into the tip, which git replay refuses', () => {
        const { repo, git, commit } = repoAt('merges');
        git('checkout', '--quiet', '-b', 'pr');
        commit('feature.ts', 'f\n');
        git('checkout', '--quiet', 'main');
        commit('develop1.ts', '1\n');
        git('checkout', '--quiet', 'pr');
        git('merge', '--quiet', '--no-edit', 'main');
        const head = git('rev-parse', 'HEAD');
        git('checkout', '--quiet', 'main');
        const tip = commit('develop2.ts', '2\n');
        const replay = spawnSync('git', ['replay', '--ref-action=print', '--onto', tip, `${tip}~1..${head}`], {
            cwd: repo,
            encoding: 'utf8',
        });
        assert.notEqual(replay.status, 0);
        const merged = deliver.mergeInto(repo, head, tip);
        assert.ok(merged);
        assert.equal(git('rev-parse', `${merged}^1`), tip);
        assert.equal(git('rev-parse', `${merged}^2`), head);
        assert.equal(git('ls-tree', '--name-only', merged), 'app.ts\ndevelop1.ts\ndevelop2.ts\nfeature.ts');
        // the same inputs give the same commit, which a ref keeps for the clone that checks it
        assert.equal(deliver.mergeInto(repo, head, tip), merged);
        assert.equal(git('rev-parse', `refs/suite-env/replayed/${merged}`), merged);
        git('checkout', '--quiet', '-b', 'clash', `${tip}~2`);
        commit('develop2.ts', 'other\n');
        assert.equal(deliver.mergeInto(repo, git('rev-parse', 'HEAD'), tip), null);
    });
    test('CI fails on a failed or cancelled job, is pending while one runs or none reported, else passes', () => {
        const run = (bucket: string) => ({ name: bucket, bucket, link: 'https://github.com/o/r/actions/runs/1/job/2' });
        assert.equal(deliver.ciSummary([run('pass'), run('skipping')]).state, 'pass');
        assert.equal(deliver.ciSummary([run('pass'), run('pending')]).state, 'pending');
        assert.equal(deliver.ciSummary([]).state, 'pending');
        const failed = deliver.ciSummary([run('pending'), run('cancel'), run('fail')]);
        assert.equal(failed.state, 'fail');
        assert.deepEqual(
            failed.failed.map(r => r.bucket),
            ['cancel', 'fail'],
        );
    });
    test('readState rejects malformed deliver state fields instead of trusting v: 1', () => {
        const badWork = path.join(dir, 'bad-deliver');
        fs.mkdirSync(path.join(badWork, 'deliver'), { recursive: true });
        fs.writeFileSync(path.join(badWork, 'deliver', 'state.json'), JSON.stringify({ v: 1, push: { sha: 123 } }));
        assert.throws(() => deliver.readState(badWork), /push\./);
    });
});

describe('pr-e2e-workflow', () => {
    const inputs: Record<string, string> = { a: '1', b: '1' };
    const ran: string[] = [];
    let agentDone = false;
    let built = false;
    let failB = false;
    const steps = [
        {
            id: 'env',
            by: 'run',
            inputs: () => inputs.a,
            valid: () => built,
            run: async () => {
                ran.push('env');
                built = true;

                return 0;
            },
        },
        {
            id: 'scenarios',
            by: 'agent',
            inputs: () => '',
            blocked: async () => (agentDone ? null : 'write the scenarios'),
        },
        { id: 'gate', by: 'run', inputs: () => inputs.b, run: async () => (ran.push('gate'), failB ? 1 : 0) },
    ] as unknown as NonNullable<Parameters<typeof workflow.runSteps>[1]>;
    const work = path.join(dir, 'work');
    const state = () => JSON.parse(fs.readFileSync(path.join(work, 'work.json'), 'utf8')).workflow;
    const write = (extra: object = {}) => {
        fs.mkdirSync(work, { recursive: true });
        const w = fs.existsSync(path.join(work, 'work.json'))
            ? JSON.parse(fs.readFileSync(path.join(work, 'work.json'), 'utf8'))
            : {
                  v: 1,
                  repo: dir,
                  sides: {},
                  apps: {},
                  workflow: {
                      v: 1,
                      pr: 1,
                      from: dir,
                      targets: ['web'],
                      models: ['T3W1'],
                      repeat: 1,
                      push: false,
                      comment: false,
                      tests: [],
                      steps: {},
                  },
              };
        Object.assign(w.workflow, extra);
        fs.writeFileSync(path.join(work, 'work.json'), JSON.stringify(w));
    };
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);

    test('run does the steps it can, stops at the agent’s, and goes on from there once it is done', async () => {
        write();
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        // once: the step's own output (built) is no input of its checkpoint
        assert.deepEqual(ran, ['env']);
        assert.match(lines.at(-1) ?? '', /NEXT for the agent: scenarios: write the scenarios/);
        agentDone = true;
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        assert.deepEqual(ran, ['env', 'gate']);
        assert.equal(lines.at(-1), 'ALL DONE');
        assert.deepEqual(Object.keys(state().steps), ['env', 'gate']);
    });
    test('a step whose output is gone runs again, once', async () => {
        ran.length = 0;
        built = false;
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        assert.deepEqual(ran, ['env']);
    });
    test('a changed input reruns its step and the steps after it, not the ones before', async () => {
        ran.length = 0;
        inputs.a = '2';
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        assert.deepEqual(ran, ['env', 'gate']);
        ran.length = 0;
        inputs.b = '2';
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        assert.deepEqual(ran, ['gate']);
    });
    test('a failed step keeps no checkpoint; a run killed in a step is reported and the step runs again', async () => {
        ran.length = 0;
        inputs.b = '3';
        failB = true;
        assert.equal(await workflow.runSteps(work, steps, log), 1);
        assert.equal(state().running, undefined);
        failB = false;
        const gone = spawnSync('true').pid;
        write({ running: { step: 'gate', pid: gone, at: '2026-12-11T08:00:00.000Z' } });
        ran.length = 0;
        lines.length = 0;
        assert.equal(await workflow.runSteps(work, steps, log), 0);
        assert.match(lines[0] ?? '', /the last run was killed in gate \(pid \d+, since 2026-12-11T08:00:00.000Z\)/);
        assert.deepEqual(ran, ['gate']);
        assert.equal(state().running, undefined);
    });
    test('a second run of the same WORK waits for the first, and then finds its steps done', async () => {
        ran.length = 0;
        inputs.b = '4';
        let release = (): void => undefined;
        const held = new Promise<void>(resolve => {
            release = resolve;
        });
        const slow = steps.map((x): (typeof steps)[number] =>
            x.id === 'gate' ? { ...x, run: async () => (ran.push('gate'), await held, 0) } : x,
        );
        const first = workflow.runSteps(work, slow, log);
        await new Promise(resolve => setTimeout(resolve, 300));
        lines.length = 0;
        const second = workflow.runSteps(work, slow, log);
        await new Promise(resolve => setTimeout(resolve, 600));
        assert.deepEqual(ran, ['gate']);
        assert.match(lines.join('\n'), /waiting for another run of .* to end/);
        release();
        assert.deepEqual(await Promise.all([first, second]), [0, 0]);
        assert.deepEqual(ran, ['gate']);
    });
    test('another existing test or a confirmation leaves the scenarios checkpoint, and with it the gate, as it is', () => {
        const scenario = {
            id: 's',
            title: 't',
            covers: ['x'],
            state: 'st',
            mode: 'seed' as const,
            targets: ['web' as const],
            steps: ['a'],
            observe: { mock: ['getAccountInfo'] },
            expect: { base: 'b', pr: 'p' },
        };
        const input = workflow.scenariosInput([scenario]);
        assert.equal(
            workflow.scenariosInput([
                {
                    ...scenario,
                    existingTests: ['suite/e2e/tests/wallet/send-doge.test.ts'],
                    confirmed: { web: { at: 'now', differs: true, asExpected: true, diff: {} } },
                },
            ]),
            input,
        );
        assert.notEqual(workflow.scenariosInput([{ ...scenario, steps: ['a', 'b'] }]), input);
    });
    test('a push of tests only leaves the builds as they are; a change to the app does not', () => {
        const { repo, commit } = repoAt('pushed');
        const built = commit('suite/e2e/tests/a.test.ts', 'a\n');
        const tests = commit('suite/e2e/tests/b.test.ts', 'b\n');
        const app = commit('app.ts', 'b\n');
        const prWork = path.join(dir, 'pr-work');
        fs.mkdirSync(prWork, { recursive: true });
        fs.writeFileSync(
            path.join(prWork, 'work.json'),
            JSON.stringify({
                v: 1,
                repo,
                sides: {},
                apps: {},
                pr: { pr: 1, head: built, baseRef: 'develop', base: built, baseTip: built, behind: 0 },
            }),
        );
        const ctx = (live: string) =>
            ({ work: prWork, s: { from: repo }, head: () => live }) as unknown as Parameters<
                typeof workflow.appHead
            >[0];
        assert.equal(workflow.appHead(ctx(tests)), built);
        assert.equal(workflow.appHead(ctx(app)), app);
        assert.equal(workflow.appHead(ctx('f'.repeat(40))), 'f'.repeat(40));
    });
});
