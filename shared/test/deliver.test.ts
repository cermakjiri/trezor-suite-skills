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
        assert.equal(deliver.isAgentName('Claude Opus 5.5'), true);
        assert.equal(deliver.isAgentName('claude-opus-5.5'), false);
        assert.equal(deliver.isAgentName('Claude'), false);
        const body = deliver.commentBody('Claude Opus 5.5', 'Base `a`, PR `b`.\n');
        assert.equal(body, `🤖 Agent Claude Opus 5.5: Base \`a\`, PR \`b\`.\n\n${deliver.MARKER}\n`);
        assert.equal(deliver.commentBody('Claude Opus 5.5', body), body);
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
    ] as unknown as Parameters<typeof workflow.runSteps>[1];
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
    test('a run of the same WORK in a live process is refused', async () => {
        const sleeper = spawnSync('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' });
        const pid = Number(sleeper.stdout.trim());
        try {
            write({ running: { step: 'gate', pid, at: '2026-12-11T08:00:00.000Z' } });
            await assert.rejects(workflow.runSteps(work, steps, log), /another run of .* is in gate/);
        } finally {
            process.kill(pid);
        }
    });
});
