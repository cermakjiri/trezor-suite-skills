// perf-workflow.ts: work.json coexistence, issue tracking, SHA re-resolution across rebase/autosquash, and stale evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { DeliverState } from '../deliver.ts';

const root = fs.mkdtempSync('/private/tmp/claude-perf-workflow-test-');
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(root, 'home');

const perf = await import('../perf-workflow.ts');
const suiteEnv = await import('../suite-env.ts');

const repoAt = (name: string) => {
    const repo = path.join(root, name);
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => {
        const r = spawnSync(
            'git',
            ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.fsmonitor=false', ...args],
            {
                cwd: repo,
                encoding: 'utf8',
            },
        );
        assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);

        return r.stdout.trim();
    };
    git('init', '--quiet', '--initial-branch=develop');
    const commit = (file: string, text: string, msg: string): string => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
        git('add', file);
        git('commit', '--quiet', '-m', msg);

        return git('rev-parse', 'HEAD');
    };
    const base = commit('base.ts', 'export const base = 1;\n', 'chore: init');

    return { repo, git, commit, base };
};

describe('perf-task-workflow state CLI', () => {
    test('coexists with suite-env and pr-e2e-workflow fields in work.json and appends new issues idempotently', async () => {
        const { repo, git } = repoAt('coexist');
        git('checkout', '--quiet', '-b', 'perf/wallet-31123');
        const work = path.join(root, 'work-coexist');
        const log = () => undefined;

        const workflowStub = {
            v: 1 as const,
            pr: 99,
            from: repo,
            targets: ['web' as const],
            models: ['T3W1' as const],
            repeat: 1,
            push: false,
            comment: false,
            tests: [],
            steps: {},
        };
        suiteEnv.updateWork(work, repo, w => {
            w.sides.base = { sha: 'a'.repeat(40), profile: 'plain' };
            w.workflow = workflowStub;
        });

        await perf.init({
            work,
            from: repo,
            issues: [31123, 31124],
            base: 'develop',
            prep: false,
            dryRun: false,
            decisions: ['used synthetic state'],
            log,
        });
        perf.updateIssue({ work, issue: 31123, verdict: 'already-fixed', fixedBy: '#35000', log });
        // adding another issue later preserves existing issue state and other work.json fields
        await perf.init({
            work,
            from: repo,
            issues: [31124, 31125],
            pr: 35504,
            prUrl: 'https://github.com/trezor/trezor-suite/pull/35504',
            prep: false,
            dryRun: false,
            pending: ['force-push approval'],
            log,
        });

        const w = suiteEnv.readWork(work);
        assert.ok(w);
        assert.deepEqual(w.sides.base, { sha: 'a'.repeat(40), profile: 'plain' });
        assert.deepEqual(w.workflow, workflowStub);

        const s = perf.readPerfState(work);
        assert.equal(s.pr, 35504);
        assert.equal(s.branch, 'perf/wallet-31123');
        assert.deepEqual(
            s.issues.map(i => [i.number, i.verdict, i.fixedBy ?? null]),
            [
                [31123, 'already-fixed', '#35000'],
                [31124, 'pending', null],
                [31125, 'pending', null],
            ],
        );
        assert.deepEqual(s.decisions, ['used synthetic state']);
        assert.deepEqual(s.pending, ['force-push approval']);
    });

    test('sync re-resolves SHAs after fixup + non-interactive autosquash and flags stale profiling & recording evidence', async () => {
        const { repo, git, commit, base } = repoAt('autosquash');
        git('checkout', '--quiet', '-b', 'perf/reducers-31123');
        const sha1 = commit('a.ts', 'export const a = 1;\n', 'perf(wallet): avoid spread in reducer\n\nFixes #31123');
        const sha2 = commit('b.ts', 'export const b = 1;\n', 'perf(send): memoize fee selector');

        const work = path.join(root, 'work-autosquash');
        const log = () => undefined;
        await perf.init({ work, from: repo, issues: [31123, 31124], base: 'develop', prep: false, dryRun: false, log });

        // record commits and evidence (revA/revB auto-filled from commit~1 / commit)
        perf.updateIssue({
            work,
            issue: 31123,
            verdict: 'relevant',
            commit: sha1.slice(0, 8),
            profileTool: 'fnbench',
            profileRun: 'reducers-i31123',
            pair: 'i31123',
            flows: ['tx-list'],
            recordVerdict: 'identical',
            log,
        });
        perf.updateIssue({
            work,
            issue: 31124,
            verdict: 'relevant',
            commit: sha2,
            profileTool: 'fnbench',
            profileRun: 'reducers-i31124',
            recordStatus: 'skipped',
            log,
        });

        const before = perf.readPerfState(work);
        assert.equal(before.issues[0]?.commit, sha1);
        assert.equal(before.issues[0].profile?.revA, base);
        assert.equal(before.issues[0].profile.revB, sha1);
        assert.equal(before.issues[0].record?.revA, base);
        assert.equal(before.issues[0].record.revB, sha1);
        assert.equal(before.issues[1]?.profile?.revA, sha1);
        assert.equal(before.issues[1].profile.revB, sha2);

        // clean sync reports nothing changed
        assert.deepEqual(perf.sync({ work, log }), []);

        // fixup commit on sha1, then non-interactive autosquash rewrites both sha1 and sha2
        fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
        git('add', 'a.ts');
        git('commit', '--quiet', `--fixup=${sha1}`);
        git('rebase', '--quiet', '--autosquash', 'develop');

        const commits = perf.readBranchCommits(repo, 'develop');
        assert.equal(commits.length, 2);
        const newSha1 = commits[0]?.sha;
        const newSha2 = commits[1]?.sha;
        assert.ok(newSha1 && newSha1 !== sha1);
        assert.ok(newSha2 && newSha2 !== sha2);

        const changes = perf.sync({ work, log });
        const kinds = changes.map(c => `${c.issue}:${c.kind}`);
        assert.deepEqual(kinds, [
            '31123:commit-updated',
            '31123:profile-stale',
            '31123:record-stale',
            '31124:commit-updated',
            '31124:profile-stale',
        ]);

        const afterSync = perf.readPerfState(work);
        assert.equal(afterSync.issues[0]?.commit, newSha1);
        assert.equal(afterSync.issues[0].profile?.status, 'stale');
        assert.equal(afterSync.issues[0].record?.status, 'stale');
        assert.equal(afterSync.issues[1]?.commit, newSha2);
        assert.equal(afterSync.issues[1].profile?.status, 'stale');
        // skipped evidence stays skipped even when the commit moves
        assert.equal(afterSync.issues[1].record?.status, 'skipped');
        assert.equal(perf.staleEntries(afterSync).length, 3);

        // re-recording fresh evidence refreshes revA/revB to the new commit and clears stale status
        perf.updateIssue({
            work,
            issue: 31123,
            profileRun: 'reducers-i31123-v2',
            profileStatus: 'ok',
            recordStatus: 'ok',
            log,
        });
        assert.deepEqual(perf.sync({ work, log }), []);
        const refreshed = perf.readPerfState(work);
        assert.equal(refreshed.issues[0]?.profile?.status, 'ok');
        assert.equal(refreshed.issues[0].profile.revB, newSha1);
        assert.equal(refreshed.issues[0].profile.revA, base);
        assert.equal(refreshed.issues[0].record?.status, 'ok');
        assert.equal(refreshed.issues[0].record.revB, newSha1);
    });

    test('sync flags evidence stale when an issue commit disappears from branch history', () => {
        const issues = [
            {
                number: 99,
                verdict: 'relevant' as const,
                commit: '1'.repeat(40),
                subject: 'perf(x): vanished',
                profile: { status: 'ok' as const, revA: '0'.repeat(40), revB: '1'.repeat(40) },
                record: { flows: ['f1'], status: 'ok' as const, revA: '0'.repeat(40), revB: '1'.repeat(40) },
            },
        ];
        const changes = perf.syncIssues(issues, []);
        assert.deepEqual(
            changes.map(c => c.kind),
            ['commit-missing', 'profile-stale', 'record-stale'],
        );
        assert.equal(issues[0]?.profile.status, 'stale');
        assert.equal(issues[0].record.status, 'stale');
    });

    test('renderStatusMarkdown combines perf state, keyed deliver comments, and stale warnings', () => {
        const { repo } = repoAt('status');
        const work = path.join(root, 'work-status');
        const state: Awaited<ReturnType<typeof perf.init>> = {
            v: 1,
            from: repo,
            base: 'develop',
            branch: 'perf/demo-10',
            pr: 35504,
            prUrl: 'https://github.com/trezor/trezor-suite/pull/35504',
            issues: [
                {
                    number: 10,
                    verdict: 'relevant',
                    commit: 'a'.repeat(40),
                    subject: 'perf(core): remove quadratic loop',
                    profile: { tool: 'fnbench', run: 'demo-i10', status: 'stale', staleReason: 'revB mismatch' },
                    record: { pair: 'i10', flows: ['wallet'], verdict: 'identical', status: 'ok' },
                },
            ],
            decisions: ['RC_DEVICE=none'],
            pending: ['approve force-push'],
        };
        const deliver: DeliverState = {
            v: 1,
            comments: {
                profiling: { at: '2026-12-12T10:00:00Z', id: 101, url: 'https://gh/c/101', action: 'updated' },
                'ui-check': { at: '2026-12-12T10:05:00Z', id: 102, url: 'https://gh/c/102', action: 'created' },
            },
        };
        const md = perf.renderStatusMarkdown(work, state, deliver);
        assert.match(md, /Branch `perf\/demo-10` · PR https:\/\/github\.com\/trezor\/trezor-suite\/pull\/35504/);
        assert.match(md, /\| #10 \| relevant \| `aaaaaaaaaa` perf\(core\): remove quadratic loop \|/);
        assert.match(md, /comment\[profiling\]: updated https:\/\/gh\/c\/101 \(id 101\)/);
        assert.match(md, /comment\[ui-check\]: created https:\/\/gh\/c\/102 \(id 102\)/);
        assert.match(md, /## Stale evidence[\s\S]*\*\*#10 profile\*\*: revB mismatch/);
        assert.match(md, /Decisions taken: RC_DEVICE=none/);
        assert.match(md, /Pending: approve force-push/);
    });

    test('CLI main handles init, issue, sync, status, and rejects bad usage with exit 2', async () => {
        const { repo, git, commit } = repoAt('cli');
        git('checkout', '--quiet', '-b', 'perf/cli-42');
        const sha = commit('x.ts', '1\n', 'perf(x): fast (#42)');
        const work = path.join(root, 'work-cli');

        assert.equal(
            await perf.main(['init', '--work', work, '--from', repo, '--issues', '#42', '--base', 'develop']),
            0,
        );
        assert.equal(await perf.main(['issue', '42', '--work', work, '--verdict', 'relevant', '--commit', sha]), 0);
        assert.equal(await perf.main(['sync', '--work', work]), 0);
        assert.equal(await perf.main(['status', '--work', work, '--json']), 0);
        assert.equal(await perf.main(['issue', 'bad', '--work', work]), 2);
        assert.equal(await perf.main(['issue', '42', '--work', work, '--verdict', 'nope']), 2);
    });
});
