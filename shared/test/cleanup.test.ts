// shared/cleanup.ts: the rule's decisions, the branch state from origin's answers, and one --auto --yes pass over a
// temporary home (PERF_AB_HOME), so the real clones, runs and locks are never touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
    DAY_MS,
    type CloneFacts,
    type Remote,
    autoCleanup,
    branchState,
    decideClone,
    decideFolder,
    runOfFolder,
} from '../cleanup.ts';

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
const remote = (r: Partial<Remote>): Remote => ({ tips: new Map(), openHeads: new Map(), prsOf: () => [], ...r });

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
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
        }
        fs.utimesSync(p, t, t);
    };
    const clone = (name: string, sha: string): string => {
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
                repo: '/nonexistent',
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
        });
        const gone = r.removed.map(i => i.name).sort();
        assert.deepEqual(gone, [
            '111111111111.e2e',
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
        assert.match(why('runs/old/verify/local'), /holds work found nowhere else \(HEAD is on no remote branch/);
        const log = fs.readFileSync(path.join(home, 'cleanup.log'), 'utf8').trim().split('\n');
        assert.equal(log.length, 6);
        assert.match(
            log.find(l => l.includes('111111111111.e2e')) ?? '',
            /^\S+\tclone\t\S+\t-?\d+\tlast used 3\.0 d ago/,
        );
    });
});
