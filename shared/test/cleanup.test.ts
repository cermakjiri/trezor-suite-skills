// shared/cleanup.ts: the rule's decisions, the branch state from origin's answers, and one --auto --yes pass over a
// temporary home (PERF_AB_HOME, YARN_WORKTREES_HOME), so the real clones, runs, stores and locks are never touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { errorCode } from '../errors.ts';
import {
    DAY_MS,
    type CloneFacts,
    type Remote,
    autoCleanup,
    branchState,
    decideClone,
    decideFolder,
    decideMine,
    removePath,
    runOfFolder,
    sessionCleanup,
    storeOrphans,
    uniqueWork,
} from '../cleanup.ts';
import { LEASES, releaseLease, takeLease } from '../lock.ts';
import { noteUse } from '../session.ts';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const H = 'a'.repeat(40);
const facts = (f: Partial<CloneFacts>): CloneFacts => ({
    lastUsedMs: NOW - 3 * DAY_MS,
    inUse: null,
    keptBy: [],
    namedByActive: [],
    branch: () => ({ state: 'dead', why: 'gone' }),
    ...f,
});
const remote = (r: Partial<Remote>): Remote => ({
    tips: new Map(),
    openHeads: new Map(),
    prsOf: () => [],
    onGitHub: () => false,
    ...r,
});

describe('decideClone', () => {
    test('in use, KEEP, a run active within a day and a use within a day keep it, without asking origin', () => {
        const asked = (): never => assert.fail('origin asked');
        for (const f of [
            { inUse: 'suite-env launch (pid 1)' },
            { keptBy: ['retro-26-12-device'] },
            { namedByActive: ['evm-sync-36028'] },
            { lastUsedMs: NOW - DAY_MS + 60000 },
        ])
            assert.equal(decideClone(facts({ ...f, branch: asked }), NOW).keep, true);
    });
    test('older than a day: the branch decides, unknown keeps', () => {
        assert.deepEqual(decideClone(facts({ branch: () => ({ state: 'alive', why: 'tip of develop' }) }), NOW), {
            keep: true,
            why: 'tip of develop',
        });
        assert.equal(decideClone(facts({ branch: () => ({ state: 'unknown', why: 'gh failed' }) }), NOW).keep, true);
        const gone = decideClone(facts({}), NOW);
        assert.equal(gone.keep, false);
        assert.match(gone.why, /last used 3\.0 d ago; gone/);
    });
    test('a copy no build reuses: its own work keeps it, its branch does not', () => {
        const alive = (): never => assert.fail('branch asked');
        const copy = decideClone(facts({ branch: alive, unique: () => null }), NOW);
        assert.deepEqual(copy, { keep: false, why: 'last used 3.0 d ago; nothing in it exists only here' });
        assert.deepEqual(decideClone(facts({ branch: alive, unique: () => 'uncommitted changes in 2 paths' }), NOW), {
            keep: true,
            why: 'kept: uncommitted changes in 2 paths',
        });
        assert.equal(decideClone(facts({ lastUsedMs: NOW - 3600000, unique: () => null }), NOW).keep, true);
    });
});

describe('uniqueWork', () => {
    let root = '';
    before(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'unique-work-'));
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));
    type Git = (...a: string[]) => string;
    const gitAt =
        (p: string): Git =>
        (...a) => {
            const r = spawnSync(
                'git',
                ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a],
                { cwd: p, encoding: 'utf8' },
            );
            assert.equal(r.status, 0, r.stderr);

            return r.stdout.trim();
        };
    const commit = (git: Git, p: string, file: string, text: string, subject: string): void => {
        fs.writeFileSync(path.join(p, file), text);
        git('add', '-A');
        git('commit', '-qm', subject);
    };
    /** A trezor-suite checkout whose `develop` commit is on origin; returns it and a git runner in it. */
    const checkout = (name: string): { p: string; git: Git } => {
        const p = path.join(root, name);
        fs.mkdirSync(p);
        const git = gitAt(p);
        git('init', '-q', '-b', 'develop');
        git('remote', 'add', 'origin', 'https://github.com/trezor/trezor-suite.git');
        commit(git, p, 'f', 'base', 'base');
        git('update-ref', 'refs/remotes/origin/develop', 'HEAD');

        return { p, git };
    };
    const notAsked = (): never => assert.fail('GitHub asked');
    const ownCommit = /^commit \w{10} \("(.*)"\) is on no remote branch and not on GitHub$/;
    test('a commit only it has: GitHub decides, and a failed gh keeps it', () => {
        const { p, git } = checkout('own');
        commit(git, p, 'g', 'mine', 'feat: mine');
        assert.equal(
            uniqueWork(p, [], () => true),
            null,
        );
        assert.match(uniqueWork(p, [], () => false) ?? '', ownCommit);
        // a build of that commit may name the copy itself as its checkout
        assert.match(uniqueWork(p, [p, path.join(p, '.')], () => false) ?? '', ownCommit);
        assert.match(uniqueWork(p, [], () => null) ?? '', /^GitHub could not be asked whether it has \w{10}$/);
    });
    test('a replay of a commit on a remote branch is found elsewhere; an amend of it is not', () => {
        const { p, git } = checkout('replay');
        git('checkout', '-qb', 'pr');
        commit(git, p, 'g', 'the change', 'perf: the PR');
        git('update-ref', 'refs/remotes/origin/pr', 'HEAD');
        git('checkout', '-q', 'develop');
        commit(git, p, 'h', 'other', 'chore: develop moved on');
        git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
        git('cherry-pick', 'pr');
        assert.equal(uniqueWork(p, [], notAsked), null);
        // same author, author time and subject; whitespace only, then another change
        fs.writeFileSync(path.join(p, 'g'), 'the  change');
        git('commit', '-qa', '--amend', '--no-edit');
        assert.equal(ownCommit.exec(uniqueWork(p, [], () => false) ?? '')?.[1], 'perf: the PR');
        fs.writeFileSync(path.join(p, 'g'), 'the change, fixed');
        git('commit', '-qa', '--amend', '--no-edit');
        assert.equal(ownCommit.exec(uniqueWork(p, [], () => false) ?? '')?.[1], 'perf: the PR');
    });
    test('an amended merge is no replay of the merge it amends, though both resolved the same conflict', () => {
        const { p, git } = checkout('merge');
        git('checkout', '-qb', 'pr');
        commit(git, p, 'f', 'pr', 'feat: pr');
        git('checkout', '-q', 'develop');
        commit(git, p, 'f', 'dev', 'chore: dev');
        git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
        git('checkout', '-q', 'pr');
        spawnSync('git', ['merge', '-q', 'develop'], { cwd: p });
        commit(git, p, 'f', 'resolved one way', 'Merge develop into pr');
        git('update-ref', 'refs/remotes/origin/pr', 'HEAD');
        assert.equal(uniqueWork(p, [], notAsked), null);
        fs.writeFileSync(path.join(p, 'f'), 'resolved another way');
        git('commit', '-qa', '--amend', '--no-edit');
        assert.equal(ownCommit.exec(uniqueWork(p, [], () => false) ?? '')?.[1], 'Merge develop into pr');
    });
    test('a linked worktree is kept: its commits live in its checkout', () => {
        const { git } = checkout('linked-main');
        const p = path.join(root, 'linked');
        git('worktree', 'add', '-q', '--detach', p);
        assert.equal(uniqueWork(p, [], notAsked), 'a linked worktree of another checkout');
    });
    test('a variant the main checkout has is found elsewhere', () => {
        const main = checkout('main');
        const variant = main.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'variant of 0123456789ab');
        main.git('update-ref', 'refs/suite-env/variants/0123456789ab-x', variant);
        const p = path.join(root, 'variant-copy');
        fs.cpSync(main.p, p, { recursive: true });
        gitAt(p)('reset', '-q', '--hard', variant);
        assert.equal(uniqueWork(p, [main.p], notAsked), null);
        // one of several main checkouts having it is enough
        assert.equal(uniqueWork(p, [checkout('other').p, main.p], notAsked), null);
        assert.match(uniqueWork(p, [], () => false) ?? '', ownCommit);
    });
    test('a stash and a commit on another branch keep it, though HEAD is on origin', () => {
        const { p, git } = checkout('stash');
        fs.writeFileSync(path.join(p, 'f'), 'changed');
        git('stash', '-q');
        assert.match(uniqueWork(p, [], () => false) ?? '', ownCommit);
        git('stash', 'drop', '-q');
        git('reflog', 'expire', '--expire=now', '--all');
        assert.equal(uniqueWork(p, [], notAsked), null);
        git('checkout', '-qb', 'try');
        commit(git, p, 'g', 'tried', 'feat: tried');
        git('checkout', '-q', 'develop');
        assert.equal(ownCommit.exec(uniqueWork(p, [], () => false) ?? '')?.[1], 'feat: tried');
    });
    test('uncommitted changes and another repository keep it, without asking GitHub', () => {
        const { p, git } = checkout('dirty');
        fs.writeFileSync(path.join(p, 'f'), 'changed');
        assert.equal(uniqueWork(p, [], notAsked), 'uncommitted changes in 1 paths');
        git('remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
        assert.match(uniqueWork(p, [], notAsked) ?? '', /^its origin is .*someone\/else\.git, not trezor-suite$/);
    });
});

describe('branchState', () => {
    test("an open PR's head is alive, a fork's too (no branch on origin)", () => {
        assert.equal(branchState(H, remote({ openHeads: new Map([[H, [35393]]]) })).state, 'alive');
    });
    test('a branch tip with no PR at that tip is alive (develop)', () => {
        const r = remote({
            tips: new Map([[H, ['develop']]]),
            prsOf: () => [{ number: 1, state: 'MERGED', headRefOid: 'b'.repeat(40) }],
        });
        assert.deepEqual(branchState(H, r), { state: 'alive', why: 'tip of develop on origin (no PR at this tip)' });
    });
    test('a branch whose PR at that tip is closed or merged is dead, though the branch is on origin', () => {
        for (const state of ['CLOSED', 'MERGED']) {
            const r = remote({
                tips: new Map([[H, ['perf/desktop-bluetooth-boot-34958']]]),
                prsOf: () => [{ number: 34961, state, headRefOid: H }],
            });
            const b = branchState(H, r);
            assert.equal(b.state, 'dead');
            assert.match(b.why, new RegExp(`#34961 ${state.toLowerCase()}`));
        }
    });
    test('no branch has it and no open PR: dead', () => {
        assert.equal(branchState(H, remote({})).state, 'dead');
    });
    test('a failed ls-remote, open PR list or PR lookup is unknown', () => {
        assert.equal(branchState(H, remote({ tips: null })).state, 'unknown');
        assert.equal(branchState(H, remote({ openHeads: null })).state, 'unknown');
        assert.equal(branchState(H, remote({ tips: new Map([[H, ['x']]]), prsOf: () => null })).state, 'unknown');
        assert.equal(branchState(null, remote({})).state, 'unknown');
    });
});

describe('app and profile folders', () => {
    test('the longest run id a folder starts with is its run', () => {
        const ids = ['retro-26-12-device', 'retro-26-12-device-live'];
        assert.equal(runOfFolder('retro-26-12-device-live-web-A', ids), 'retro-26-12-device-live');
        assert.equal(runOfFolder('retro-26-12-device-open-A', ids), 'retro-26-12-device');
        assert.equal(runOfFolder('debug-A', ids), null);
    });
    test('KEEP, in use and a use within a day keep a folder', () => {
        const old = NOW - 2 * DAY_MS;
        assert.equal(decideFolder({ lastUsedMs: old, inUse: null, keptBy: 'r' }, NOW).keep, true);
        assert.equal(decideFolder({ lastUsedMs: old, inUse: 'pid 1', keptBy: null }, NOW).keep, true);
        assert.equal(decideFolder({ lastUsedMs: NOW - 3600000, inUse: null, keptBy: null }, NOW).keep, true);
        assert.equal(decideFolder({ lastUsedMs: old, inUse: null, keptBy: null }, NOW).keep, false);
    });
});

describe('decideMine', () => {
    const mine = { inUse: null, keptBy: [], live: [], others: [], unnamed: null, namedBy: [], base: null };
    test('what only this session needs goes, though it was used just now and its branch is alive', () => {
        assert.deepEqual(decideMine(mine), { keep: false, why: 'only this session needs it' });
    });
    test('use, KEEP, a live run, another session, a use no session recorded, an active run and a base keep it', () => {
        assert.equal(decideMine({ ...mine, inUse: 'pid 1' }).why, 'in use: pid 1');
        assert.equal(decideMine({ ...mine, keptBy: ['retro'] }).why, 'KEEP in retro');
        assert.equal(decideMine({ ...mine, live: ['boot'] }).why, 'named by boot, live');
        assert.equal(decideMine({ ...mine, others: ['b', 'c'] }).why, '2 other sessions used it within a day');
        assert.equal(decideMine({ ...mine, unnamed: 'used by a person' }).why, 'used by a person');
        assert.equal(decideMine({ ...mine, namedBy: ['cmp'] }).why, 'named by cmp, active within a day');
        assert.deepEqual(decideMine({ ...mine, base: "develop's tip" }), { keep: true, why: "develop's tip" });
    });
});

describe('--session on a home', () => {
    let home = '';
    const env = { ...process.env };
    const S = 'session-a';
    const O = 'session-b';
    const GIB = 2 ** 30;
    const HOUR = 3600000;
    const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
    const clone = (n: string, profile: string, madeBy: string, sessions: Record<string, number>): string => {
        const name = `${n.repeat(12)}.${profile}`;
        const dir = path.join(home, 'clones', name);
        fs.mkdirSync(path.join(dir, '.suite-build'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, '.suite-build', 'build.json'),
            JSON.stringify({
                v: 1,
                name,
                sha: n.repeat(40),
                profile,
                env: { web: {}, desktop: {} },
                repo: '/nonexistent',
                clone: dir,
                node: null,
                madeBy,
                sessions: Object.fromEntries(
                    Object.entries(sessions).map(([id, ago]) => [id, { bytes: GIB, first: iso(ago), last: iso(ago) }]),
                ),
                targets: {
                    web: { at: iso(0), seconds: 120, commit: n.repeat(40), jsFiles: 1, toolsVersion: null },
                },
            }),
        );

        return dir;
    };
    const run = (root: string, id: string, by: string[], files: Record<string, string>, at = Date.now()): string => {
        const dir = path.join(root, 'runs', id);
        for (const [f, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
            fs.writeFileSync(path.join(dir, f), text);
        }
        for (const s of by) noteUse(dir, s, at);

        return dir;
    };
    before(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-cleanup-test-'));
        Object.assign(process.env, {
            PERF_AB_HOME: home,
            YARN_WORKTREES_HOME: path.join(home, 'yarn-worktrees'),
            BUNDLE_AB_HOME: path.join(home, 'bundle'),
            PERF_HEAVY_LOCK: path.join(home, 'heavy.lock'),
            TENV_EMULATOR_LOCK: path.join(home, 'emulator.lock'),
        });
    });
    after(() => {
        process.env = env;
        fs.rmSync(home, { recursive: true, force: true });
    });
    test('lists what the session added; --yes removes what only it needs, never its runs or what others use', async () => {
        const alone = clone('1', 'e2e', S, { [S]: 0 });
        clone('2', 'e2e', S, { [S]: 0, [O]: 2 * HOUR });
        clone('3', 'release', S, { [S]: 0 });
        clone('4', 'e2e', O, { [O]: 0, [S]: 0 });
        const kept = clone('5', 'e2e', S, { [S]: 0 });
        clone('6', 'e2e', O, { [O]: 0 });
        // its build.json was written after this session's last recorded use: someone without a session id
        clone('7', 'e2e', S, { [S]: 2 * HOUR });
        const shared = clone('8', 'e2e', S, { [S]: 0 });
        // a person reused it from a terminal
        noteUse(clone('9', 'e2e', S, { [S]: 0 }), null);
        // made for a run another session started two days ago
        const resumed = clone('a', 'e2e', S, { [S]: 0 });
        // the session's own run naming its clone keeps nothing; a run nobody recorded, active now, does
        const mineRun = run(home, 'mine', [S], { 'run.json': JSON.stringify({ sides: { A: { clone: alone } } }) });
        run(home, 'retro', [S], { 'run.json': JSON.stringify({ sides: { A: { clone: kept } } }), KEEP: '' });
        run(home, 'cmp', [], { 'run.json': JSON.stringify({ sides: { A: { clone: shared } } }) });
        const r2 = run(
            home,
            'resumed',
            [O],
            { 'run.json': JSON.stringify({ sides: { A: { clone: resumed } } }) },
            Date.now() - 2 * DAY_MS,
        );
        noteUse(r2, S);
        for (const f of ['apps/mine-A', 'profiles/mine-web-B', 'apps/retro-A', 'apps/cmp-A', 'apps/old-A'])
            fs.mkdirSync(path.join(home, f), { recursive: true });
        // its app folder is older than this session's first use of the run
        run(home, 'old', [S], { 'run.json': '{}' }, Date.now() + 2 * HOUR);
        const bundle = path.join(home, 'bundle');
        const ab = run(bundle, 'mine-ab', [S], { 'report.md': 'r', 'babel-cache/x': 'x'.repeat(4096) });
        run(bundle, 'other-ab', [O], { 'babel-cache/x': 'x' });
        const go = (yes: boolean) =>
            sessionCleanup({ session: S, yes, repo: null, developTip: '3'.repeat(40), log: () => undefined });

        const dry = await go(false);
        assert.deepEqual(dry.removed, []);
        const why = Object.fromEntries(
            dry.items.map(i => [i.name, `${i.decision.keep ? 'keep' : 'remove'}: ${i.decision.why}`]),
        );
        assert.deepEqual(Object.keys(why).sort(), [
            '111111111111.e2e',
            '222222222222.e2e',
            '333333333333.release',
            '444444444444.e2e',
            '555555555555.e2e',
            '777777777777.e2e',
            '888888888888.e2e',
            '999999999999.e2e',
            'aaaaaaaaaaaa.e2e',
            'apps/mine-A',
            'apps/old-A',
            'apps/retro-A',
            'profiles/mine-web-B',
            'runs/mine',
            'runs/old',
            'runs/resumed',
            'runs/retro',
            'suite-bundle-ab/runs/mine-ab',
            'suite-bundle-ab/runs/mine-ab/babel-cache',
        ]);
        assert.equal(why['111111111111.e2e'], 'remove: only this session needs it (its builds took 2.0 min)');
        assert.equal(why['222222222222.e2e'], 'keep: 1 other session used it within a day');
        assert.match(why['333333333333.release'] ?? '', /^keep: develop's tip/);
        assert.match(why['444444444444.e2e'] ?? '', /^keep: another session made it/);
        assert.equal(why['555555555555.e2e'], 'keep: KEEP in retro');
        assert.match(why['777777777777.e2e'] ?? '', /^keep: used 0\.0 h ago, after this session's last use/);
        assert.equal(why['999999999999.e2e'], 'keep: a process that records no session used it within a day');
        assert.match(why['aaaaaaaaaaaa.e2e'] ?? '', /^remove: only this session needs it/);
        assert.equal(why['888888888888.e2e'], 'keep: named by cmp, active within a day');
        assert.equal(why['apps/retro-A'], 'keep: KEEP in retro');
        assert.match(why['apps/old-A'] ?? '', /^keep: made before this session used its run/);
        assert.match(why['runs/mine'] ?? '', /^keep: runs stay/);
        // nine clones' recorded GiB; runs and the folder made before it are not counted
        assert.ok(dry.addedBytes >= 9 * GIB && dry.addedBytes < 10 * GIB, String(dry.addedBytes));

        // a use between the plan and the removal keeps the clone
        assert.equal(
            await removePath(
                { kind: 'clone', path: alone, name: 'x' },
                'test',
                () => undefined,
                () => 'used meanwhile',
            ),
            false,
        );
        assert.ok(fs.existsSync(alone));

        const r = await go(true);
        assert.deepEqual(r.removed.map(i => i.name).sort(), [
            '111111111111.e2e',
            'aaaaaaaaaaaa.e2e',
            'apps/mine-A',
            'profiles/mine-web-B',
            'suite-bundle-ab/runs/mine-ab/babel-cache',
        ]);
        assert.ok(!fs.existsSync(alone) && !fs.existsSync(path.join(ab, 'babel-cache')));
        for (const p of [
            kept,
            shared,
            mineRun,
            path.join(ab, 'report.md'),
            path.join(home, 'apps/retro-A'),
            path.join(home, 'apps/cmp-A'),
            path.join(home, 'apps/old-A'),
            path.join(home, 'clones', `${'6'.repeat(12)}.e2e`),
            path.join(bundle, 'runs', 'other-ab', 'babel-cache'),
        ])
            assert.ok(fs.existsSync(p), p);
    });
});

describe('--auto --yes on a home', () => {
    let home = '';
    const env = { ...process.env };
    const old = (NOW - 3 * DAY_MS) / 1000;
    /** Ages every file and folder under p (the walk follows no links). */
    const age = (p: string, t = old): void => {
        for (const e of fs.readdirSync(p, { withFileTypes: true, recursive: true })) {
            try {
                fs.utimesSync(path.join(e.parentPath, e.name), t, t);
            } catch (err) {
                // a lock file git removed meanwhile
                if (errorCode(err) !== 'ENOENT') throw err;
            }
        }
        fs.utimesSync(p, t, t);
    };
    const clone = (name: string, sha: string, repo = '/nonexistent'): string => {
        const dir = path.join(home, 'clones', name);
        fs.mkdirSync(path.join(dir, '.suite-build'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, '.suite-build', 'build.json'),
            JSON.stringify({
                v: 1,
                name,
                sha,
                profile: name.split('.')[1],
                env: { web: {}, desktop: {} },
                repo,
                clone: dir,
                node: null,
                targets: {},
            }),
        );
        age(dir);

        return dir;
    };
    const run = (id: string, sides: Record<string, unknown>, recent = false): string => {
        const dir = path.join(home, 'runs', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, sides }));
        if (!recent) age(dir);

        return dir;
    };
    before(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-'));
        Object.assign(process.env, {
            PERF_AB_HOME: home,
            YARN_WORKTREES_HOME: path.join(home, 'yarn-worktrees'),
            // never the real one: --yes here removes
            BUNDLE_AB_HOME: path.join(home, 'bundle'),
            PERF_HEAVY_LOCK: path.join(home, 'heavy.lock'),
            TENV_EMULATOR_LOCK: path.join(home, 'emulator.lock'),
        });
    });
    after(() => {
        process.env = env;
        fs.rmSync(home, { recursive: true, force: true });
    });
    test('removes the stale clone, hidden checkout and folders; keeps runs and what KEEP, use and activity protect', async () => {
        const stale = clone(`${'1'.repeat(12)}.e2e`, '1'.repeat(40));
        const kept = clone(`${'2'.repeat(12)}.release`, '2'.repeat(40));
        const served = clone(`${'3'.repeat(12)}.e2e`, '3'.repeat(40));
        fs.mkdirSync(path.join(served, '.perf-ab-users'));
        // a live process serving it: this test's parent
        fs.writeFileSync(
            path.join(served, '.perf-ab-users', `${process.ppid}.json`),
            JSON.stringify({ pid: process.ppid }),
        );
        age(served);
        const recent = clone(`${'4'.repeat(12)}.release`, '4'.repeat(40));
        const keepRun = run('retro', { A: { clone: kept } });
        fs.writeFileSync(path.join(keepRun, 'KEEP'), '');
        run('busy', { A: { sha: '4'.repeat(40) } }, true);
        const oldRun = run('old', { A: { clone: stale } });
        // two copies of a trezor-suite checkout: one whose HEAD is on a remote branch, one with a commit only it has
        const checkout = (dir: string, pushed: boolean, parent = path.join(oldRun, 'verify')): string => {
            const p = path.join(parent, dir);
            fs.mkdirSync(p, { recursive: true });
            const git = (...a: string[]): void => {
                const r = spawnSync(
                    'git',
                    [
                        '-c',
                        'user.name=t',
                        '-c',
                        'user.email=t@t',
                        '-c',
                        'maintenance.auto=false',
                        '-c',
                        'gc.auto=0',
                        ...a,
                    ],
                    { cwd: p },
                );
                assert.equal(r.status, 0, String(r.stderr));
            };
            git('init', '-q');
            git('remote', 'add', 'origin', 'https://github.com/trezor/trezor-suite.git');
            fs.writeFileSync(path.join(p, 'f'), 'x');
            git('add', 'f');
            git('commit', '-qm', 'c');
            if (pushed) git('update-ref', 'refs/remotes/origin/gone', 'HEAD');

            return p;
        };
        const hidden = checkout('copy', true);
        const unpushed = checkout('local', false);
        age(oldRun);
        // built from the copy that has the commit: the build names the copy as its checkout
        clone(`${'5'.repeat(12)}.e2e`, '5'.repeat(40), unpushed);
        // suite-bundle-ab's home: a run's scratch, a KEEP run's, and a clone from before the shared cache
        const bundle = path.join(home, 'bundle');
        const scratch = path.join(bundle, 'runs', 'old-ab', 'babel-cache');
        const keptScratch = path.join(bundle, 'runs', 'retro-ab', 'load', 'apps');
        for (const p of [scratch, keptScratch]) fs.mkdirSync(p, { recursive: true });
        fs.writeFileSync(path.join(bundle, 'runs', 'old-ab', 'report.md'), 'r');
        fs.writeFileSync(path.join(bundle, 'runs', 'retro-ab', 'KEEP'), '');
        const legacy = checkout('aaaaaaaaaaaa', true, path.join(bundle, 'clones'));
        age(bundle);
        for (const f of ['apps/retro-A', 'apps/old-A', 'profiles/old-web-B']) {
            fs.mkdirSync(path.join(home, f), { recursive: true });
            age(path.join(home, f));
        }
        const lines: string[] = [];
        const r = await autoCleanup({
            yes: true,
            repo: null,
            now: NOW,
            remote: remote({}),
            log: l => lines.push(l),
            stores: [path.join(home, 'yarn-global', 'store')],
        });
        const gone = r.removed.map(i => i.name).sort();
        assert.deepEqual(gone, [
            '111111111111.e2e',
            '555555555555.e2e',
            'apps/old-A',
            'profiles/old-web-B',
            'runs/old/verify/copy',
            'suite-bundle-ab/clones/aaaaaaaaaaaa',
            'suite-bundle-ab/runs/old-ab/babel-cache',
        ]);
        assert.ok(!fs.existsSync(scratch) && !fs.existsSync(legacy));
        assert.ok(fs.existsSync(keptScratch) && fs.existsSync(path.join(bundle, 'runs', 'old-ab', 'report.md')));
        for (const p of [
            kept,
            served,
            recent,
            keepRun,
            unpushed,
            path.join(oldRun, 'run.json'),
            path.join(home, 'apps/retro-A'),
        ])
            assert.ok(fs.existsSync(p), p);
        assert.ok(!fs.existsSync(stale) && !fs.existsSync(hidden));
        const why = (name: string): string => r.items.find(i => i.name === name)?.decision.why ?? '';
        assert.match(why('222222222222.release'), /KEEP in retro/);
        assert.match(why('333333333333.e2e'), /in use/);
        assert.match(why('444444444444.release'), /named by busy/);
        assert.match(
            why('runs/old/verify/local'),
            /^kept: commit \w{10} \("c"\) is on no remote branch and not on GitHub$/,
        );
        const log = fs.readFileSync(path.join(home, 'cleanup.log'), 'utf8').trim().split('\n');
        assert.equal(log.length, 7);
        assert.match(
            log.find(l => l.includes('111111111111.e2e')) ?? '',
            /^\S+\tclone\t\S+\t-?\d+\tlast used 3\.0 d ago/,
        );
    });
});

describe("yarn's hardlinks store", () => {
    let home = '';
    const env = { ...process.env };
    const later = Date.now() + 2 * DAY_MS;
    /** A store with a file a clone still links and one nobody links. */
    const store = (name: string): { dir: string; linked: string; orphan: string; clone: string } => {
        const dir = path.join(home, name, 'store', 'v1', 'ab');
        fs.mkdirSync(dir, { recursive: true });
        const linked = path.join(dir, 'linked.dat');
        const orphan = path.join(dir, 'orphan.dat');
        fs.writeFileSync(linked, 'kept');
        fs.writeFileSync(orphan, 'gone');
        // a package's index: one link by design
        fs.writeFileSync(path.join(dir, 'package.json'), '{}');
        const clone = path.join(home, name, 'clone');
        fs.mkdirSync(clone);
        fs.linkSync(linked, path.join(clone, 'file.js'));

        return { dir: path.join(home, name, 'store'), linked, orphan, clone };
    };
    before(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
        Object.assign(process.env, {
            PERF_AB_HOME: home,
            YARN_WORKTREES_HOME: path.join(home, 'yarn-worktrees'),
            BUNDLE_AB_HOME: path.join(home, 'bundle'),
            PERF_HEAVY_LOCK: path.join(home, 'heavy.lock'),
            TENV_EMULATOR_LOCK: path.join(home, 'emulator.lock'),
        });
    });
    after(() => {
        process.env = env;
        fs.rmSync(home, { recursive: true, force: true });
    });
    test('an orphan is a file with one link whose links did not change for a day', () => {
        const s = store('orphans');
        assert.deepEqual(storeOrphans(s.dir, later).paths, [s.orphan]);
        assert.deepEqual(storeOrphans(s.dir, Date.now()).paths, []);
        assert.deepEqual(storeOrphans(path.join(home, 'none'), later), { paths: [], bytes: 0 });
    });
    test('--auto removes the orphans, but not while another holds the machine', async () => {
        const s = store('auto');
        const run = async (): Promise<string[]> => {
            const lines: string[] = [];
            const r = await autoCleanup({
                yes: true,
                repo: null,
                now: later,
                remote: remote({}),
                stores: [s.dir],
                log: l => lines.push(l),
            });
            assert.equal(r.storeFiles, lines.some(l => l.startsWith('removed 1 files')) ? 1 : 0);

            return lines;
        };
        assert.ok(takeLease(LEASES.machine.path(), { key: 'other', label: 'a build', mode: 'lease' }));
        assert.ok((await run()).some(l => /^keep .*store: the heavy-work lock is held by: other/.test(l)));
        assert.ok(fs.existsSync(s.orphan));
        releaseLease(LEASES.machine.path(), 'other');
        assert.ok((await run()).some(l => l.startsWith('removed 1 files')));
        assert.ok(!fs.existsSync(s.orphan) && fs.existsSync(s.linked));
        assert.ok(fs.existsSync(path.join(path.dirname(s.orphan), 'package.json')));
        assert.equal(fs.readFileSync(path.join(s.clone, 'file.js'), 'utf8'), 'kept');
    });
    test("by default the linked worktrees' store is pruned too", async () => {
        // the defaults follow $PERF_AB_HOME and $YARN_WORKTREES_HOME only
        delete process.env.YARN_GLOBAL_FOLDER;
        const s = store('yarn-worktrees/global');
        const lines: string[] = [];
        const r = await autoCleanup({ yes: true, repo: null, now: later, remote: remote({}), log: l => lines.push(l) });
        assert.equal(r.storeFiles, 1, lines.join('\n'));
        assert.ok(!fs.existsSync(s.orphan) && fs.existsSync(s.linked));
    });
});
