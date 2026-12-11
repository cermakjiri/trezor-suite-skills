// deliver.ts and workflow.ts: what is pure or local. The check, the push and CI ran for real on PR 36028 (a push that
// had nothing to push, dry runs of the rest); a killed workflow run was resumed for real too.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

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
        const slow = steps.map(x =>
            x.id === 'gate' ? { ...x, run: async () => (ran.push('gate'), await held, 0) } : x,
        ) as typeof steps;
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
            JSON.stringify({ v: 1, repo, sides: {}, apps: {}, pr: { pr: 1, head: built, base: built } }),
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
