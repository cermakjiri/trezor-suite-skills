// builds.ts and suite-env.ts: the pure parts, and the Q1 take against temporary lock paths (never the real ones other
// sessions use). Builds, apps and devices are exercised for real by `suite-env variant` / `launch`, not here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, describe, test } from 'node:test';

import type { Profile } from '../builds.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-suite-env-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.PERF_AB_HOME = path.join(dir, 'home');
process.env.PERF_HEAVY_LOCK = path.join(dir, 'locks', 'perf-heavy.lock');
process.env.TENV_EMULATOR_LOCK = path.join(dir, 'locks', 'tenv-emulator.lock');
process.env.CDP_PORT_LOCK = path.join(dir, 'locks', 'cdp-9222.lock');
process.env.PERF_HEAVY_POLL_MS = '50';
for (const k of ['PERF_HEAVY_KEY', 'TENV_EMULATOR_KEY', 'CDP_PORT_KEY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])
    delete process.env[k];
fs.mkdirSync(path.join(dir, 'locks'), { recursive: true });

const builds = await import('../builds.ts');
const env = await import('../suite-env.ts');
const lock = await import('../lock.ts');

const sha = (c: string): string => c.repeat(40);

describe('remove', () => {
    test('removes a clone of either profile and refuses anything else', async () => {
        for (const name of ['d01f5ae50196.e2e', '53ab2ccd254d.plain']) {
            fs.mkdirSync(path.join(builds.clonesRoot(), name, 'node_modules'), { recursive: true });
            await builds.remove(name, () => {});
            assert.equal(fs.existsSync(path.join(builds.clonesRoot(), name)), false, name);
        }
        for (const name of ['d01f5ae50196.preview', 'd01f5ae5019.e2e', '../d01f5ae50196.e2e', 'd01f5ae50196.e2e.x'])
            await assert.rejects(
                builds.remove(name, () => {}),
                /not a clone name/,
                name,
            );
    });
});

describe('bundleCommit', () => {
    const write = (name: string, text: string): string => {
        const f = path.join(dir, name);
        fs.writeFileSync(f, text);

        return f;
    };
    test('returns the one commit the target names', () => {
        const a = write('a.js', `x="26.12.0.web.${sha('a')}";y="26.12.0.desktop.${sha('b')}"`);
        const b = write('b.js', `z="26.12.0.web.${sha('a')}"`);
        assert.equal(builds.bundleCommit([a, b], 'web'), sha('a'));
    });
    test('a release build must be a codesign one', () => {
        const signed = write('g.js', `"1.0.0.web.codesign.${sha('a')}"`);
        assert.equal(builds.bundleCommit([signed], 'web', true), sha('a'));
        assert.throws(
            () => builds.bundleCommit([write('h.js', `"1.0.0.web.${sha('a')}"`)], 'web', true),
            /not a codesign build/,
        );
    });
    test('refuses two commits, none, and a codesign build', () => {
        const two = [write('c.js', `"1.0.0.web.${sha('a')}"`), write('d.js', `"1.0.0.web.${sha('c')}"`)];
        assert.throws(() => builds.bundleCommit(two, 'web'), /names aaaaaaaaaa, cccccccccc/);
        assert.throws(() => builds.bundleCommit([write('e.js', 'nothing')], 'web'), /names no commit/);
        assert.throws(
            () => builds.bundleCommit([write('f.js', `"1.0.0.web.codesign.${sha('a')}"`)], 'web'),
            /codesign/,
        );
    });
});

describe('plannedSteps', () => {
    test('lists each prep once, the targets in order, and no clone for a clone that exists', () => {
        const steps = builds.plannedSteps(['web', 'desktop'], { cloned: true });
        assert.equal(steps[0], 'checkout');
        assert.equal(new Set(steps).size, steps.length);
        assert.ok(steps.indexOf('web build') < steps.indexOf('desktop build:ui'));
        assert.equal(builds.plannedSteps(['web'], { cloned: false })[0], 'clone');
    });
});

describe('replayOnto', () => {
    const repo = path.join(dir, 'repo');
    const g = (...args: string[]): string => {
        const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
            cwd: repo,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 't',
                GIT_AUTHOR_EMAIL: 't@t',
                GIT_COMMITTER_NAME: 't',
                GIT_COMMITTER_EMAIL: 't@t',
            },
        });
        assert.equal(r.status, 0, r.stderr);

        return r.stdout.trim();
    };
    const commit = (file: string, text: string): string => {
        fs.writeFileSync(path.join(repo, file), text);
        g('add', file);
        g('commit', '-qm', file);

        return g('rev-parse', 'HEAD');
    };
    fs.mkdirSync(repo);
    g('init', '-q', '-b', 'main');
    const base = commit('a.txt', 'a\n');
    const tip = commit('b.txt', 'b\n');
    g('checkout', '-q', '-b', 'pr', base);
    const head = commit('c.txt', 'c\n');
    g('checkout', '-q', '-b', 'clash', base);
    const clash = commit('b.txt', 'other\n');

    test('replays the range onto the tip, the same commit every time, kept by a ref', () => {
        const one = builds.replayOnto(repo, base, head, tip);
        assert.equal(builds.replayOnto(repo, base, head, tip), one);
        assert.equal(g('rev-parse', `${one}^`), tip);
        assert.equal(g('show', `${one}:c.txt`), 'c');
        assert.equal(g('rev-parse', `refs/suite-env/replayed/${one}`), one);
    });
    test('throws on a conflict', () => {
        assert.throws(() => builds.replayOnto(repo, base, clash, tip), /replaying .* failed/);
    });
    test('a variant is the patch on the commit, the same commit every time, the working tree untouched', () => {
        const patch = path.join(dir, 'variant.patch');
        fs.writeFileSync(patch, '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n');
        g('checkout', '-q', 'main');
        const before = g('status', '--porcelain');
        const one = builds.variantCommit(repo, base, patch, 'upper');
        assert.equal(builds.variantCommit(repo, base, patch, 'upper'), one);
        assert.equal(g('rev-parse', `${one}^`), base);
        assert.equal(g('show', `${one}:a.txt`), 'A');
        assert.equal(g('rev-parse', `refs/suite-env/variants/${base.slice(0, 12)}-upper`), one);
        assert.equal(g('status', '--porcelain'), before);
        assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a\n');
        fs.writeFileSync(patch, '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-nope\n+A\n');
        assert.throws(() => builds.variantCommit(repo, base, patch, 'bad'), /variant bad .* git apply failed/);
    });
});

describe('the build cache', () => {
    const clone = (name: string, record: object): void => {
        const d = path.join(builds.clonesRoot(), name, '.suite-build');
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'build.json'), JSON.stringify(record));
    };
    const record = (s: string, profile: Profile, targets: object) => ({
        v: 1,
        name: builds.cloneName(s, profile),
        sha: s,
        profile,
        env: { web: {}, desktop: {} },
        repo: '/r',
        clone: path.join(builds.clonesRoot(), builds.cloneName(s, profile)),
        node: '24.8.0',
        targets,
    });
    const built = (s: string) => ({
        at: '2026-12-10T00:00:00Z',
        seconds: 60,
        commit: s,
        jsFiles: 300,
        toolsVersion: 1,
    });
    clone(builds.cloneName(sha('1'), 'e2e'), record(sha('1'), 'e2e', { web: built(sha('1')) }));
    clone(
        builds.cloneName(sha('2'), 'plain'),
        record(sha('2'), 'plain', { web: built(sha('2')), desktop: built(sha('2')) }),
    );
    // damaged: a target record without its commit
    clone(builds.cloneName(sha('3'), 'e2e'), record(sha('3'), 'e2e', { web: true }));
    fs.mkdirSync(path.join(builds.clonesRoot(), 'aaaaaaaaaaaa.release'), { recursive: true });

    test('lists the clones it built, not perf-ab’s', () => {
        assert.deepEqual(
            builds
                .list()
                .map(r => r.name)
                .sort(),
            ['111111111111.e2e', '222222222222.plain'],
        );
    });
    test('finds a build by sha prefix, profile and targets, or by clone name', () => {
        assert.equal(builds.find('1111111', 'e2e')?.sha, sha('1'));
        assert.equal(builds.find('1111111', 'e2e', ['desktop']), null);
        assert.equal(builds.find('1111111', 'plain'), null);
        assert.equal(builds.find('222222222222.plain', 'e2e', ['web', 'desktop'])?.sha, sha('2'));
    });
});

describe('buildEnv', () => {
    test('scrubs the knobs that change a build and keeps Sentry from uploading', () => {
        process.env.TEST_BUILD = 'true';
        process.env.IS_CODESIGN_BUILD = 'true';
        const e = builds.buildEnv({ TEST_BUILD: 'true' });
        assert.equal(e.TEST_BUILD, 'true');
        assert.equal(e.IS_CODESIGN_BUILD, undefined);
        assert.equal(e.SENTRY_AUTH_TOKEN, '');
        delete process.env.TEST_BUILD;
        delete process.env.IS_CODESIGN_BUILD;
    });
    test(
        'hands build steps a self-contained git under a harness’s bundled one',
        { skip: !fs.existsSync('/usr/bin/git') },
        () => {
            const saved = process.env.GIT_EXEC_PATH;
            process.env.GIT_EXEC_PATH = '/nowhere/libexec/git-core';
            try {
                const e = builds.buildEnv({});
                assert.equal(e.GIT_EXEC_PATH, undefined);
                const first = (e.PATH ?? '').split(':')[0] ?? '';
                assert.match(fs.readlinkSync(path.join(first, 'git')), /\/git$/);
            } finally {
                if (saved === undefined) delete process.env.GIT_EXEC_PATH;
                else process.env.GIT_EXEC_PATH = saved;
            }
        },
    );
});

describe('WORK', () => {
    test('is a scratch dir under /private/tmp/claude…, also once its symlinks are resolved', () => {
        const scratch = fs.mkdtempSync('/private/tmp/claude-suite-env-test-');
        try {
            fs.symlinkSync(dir, path.join(scratch, 'elsewhere'));
            assert.throws(() => env.checkWork(path.join(scratch, 'elsewhere')), /outside the scratch dirs/);
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
        assert.equal(env.checkWork('/private/tmp/claude/pr-1'), '/private/tmp/claude/pr-1');
        assert.equal(env.checkWork('/tmp/claude-501/x'), '/tmp/claude-501/x');
        assert.throws(() => env.checkWork('/tmp/other/x'), /scratch dir/);
        assert.throws(() => env.checkWork('/private/tmp/claude'), /scratch dir/);
        assert.throws(() => env.checkWork(undefined), /required/);
    });
    test('work.json updates keep each other’s fields', () => {
        const w = path.join(dir, 'work');
        env.updateWork(w, '/r', x => {
            x.sides.base = { sha: sha('1'), profile: 'e2e' };
        });
        env.updateWork(w, '/r', x => {
            x.backend = { kind: 'regtest', url: 'http://localhost:19121/' };
        });
        const got = env.readWork(w);
        assert.equal(got?.sides.base?.sha, sha('1'));
        assert.equal(got.backend?.kind, 'regtest');
    });
    test('seeds are names or phrases, and only their names are kept', () => {
        assert.equal(env.resolveSeed(undefined), 'mnemonic_all');
        assert.equal(env.resolveSeed('a b c'), 'a b c');
        assert.throws(() => env.resolveSeed('mnemonic_nope'), /--seed is/);
        assert.equal(env.seedLabel('a b c'), 'custom phrase');
        assert.equal(env.seedLabel('mnemonic_all'), 'mnemonic_all');
    });
    test('a damaged work.json stops the command instead of being overwritten', () => {
        assert.throws(() => env.parseWork('{', 'w.json'), /not JSON/);
        assert.throws(() => env.parseWork('{"v":1,"repo":"/r","sides":{"pr":{}},"apps":{}}', 'w.json'), /sides/);
        assert.throws(
            () => env.parseWork('{"v":1,"repo":"/r","sides":{},"apps":{"web":{"side":"pr"}}}', 'w.json'),
            /apps/,
        );
        // release profile is valid; partial pr / state / mock backend missing required fields are rejected
        assert.equal(
            env.parseWork('{"v":1,"repo":"/r","sides":{"pr":{"sha":"abc","profile":"release"}},"apps":{}}', 'w.json')
                .sides.pr?.profile,
            'release',
        );
        assert.throws(
            () => env.parseWork('{"v":1,"repo":"/r","sides":{},"apps":{},"pr":{"head":"a","base":"b"}}', 'w.json'),
            /pr\./,
        );
        assert.throws(
            () => env.parseWork('{"v":1,"repo":"/r","sides":{},"apps":{},"backend":{"kind":"mock"}}', 'w.json'),
            /backend\./,
        );
        assert.equal(env.parseWork('{"v":1,"repo":"/r","sides":{},"apps":{}}', 'w.json').repo, '/r');
    });
});

describe('takeResources (issue #1 Q1)', () => {
    const { LEASES, acquireLease, leaseHeldBy, releaseLease } = lock;
    const held = (spec: 'machine' | 'emulator' | 'cdp', key: string): boolean => leaseHeldBy(LEASES[spec].path(), key);
    const other = (spec: 'machine' | 'emulator' | 'cdp'): Promise<unknown> =>
        acquireLease({ spec: LEASES[spec], key: 'other', label: 'another session', mode: 'lease', pid: process.pid });
    const free = (): void => {
        for (const s of ['machine', 'emulator', 'cdp'] as const)
            for (const k of ['m', 'e', 'other']) releaseLease(LEASES[s].path(), k);
    };

    test('takes the machine, then the emulator', async () => {
        await env.takeResources({ machineKey: 'm', emuKey: 'e', cdpKey: 'c', label: 't', wt: dir, log: () => {} });
        assert.ok(held('machine', 'm') && held('emulator', 'e'));
        free();
    });
    test('gives the machine back while the emulator stays busy, and takes both once it is free', async () => {
        await other('emulator');
        const lines: string[] = [];
        let machineFreedWhileWaiting = false;
        const take = env.takeResources({
            machineKey: 'm',
            emuKey: 'e',
            cdpKey: 'c',
            label: 't',
            wt: dir,
            holdWaitMs: 200,
            log: l => lines.push(l),
        });
        for (let i = 0; i < 20; i++) {
            await sleep(50);
            if (lines.some(l => l.includes('goes back')) && !held('machine', 'm')) machineFreedWhileWaiting = true;
        }
        releaseLease(LEASES.emulator.path(), 'other');
        await take;
        assert.ok(machineFreedWhileWaiting, lines.join('\n'));
        assert.ok(held('machine', 'm') && held('emulator', 'e'));
        free();
    });
    test('waits for a busy CDP port while holding nothing', async () => {
        await other('cdp');
        const take = env.takeResources({
            machineKey: 'm',
            emuKey: null,
            cdpKey: 'c',
            label: 't',
            wt: dir,
            log: () => {},
        });
        await sleep(300);
        assert.equal(held('machine', 'm'), false);
        releaseLease(LEASES.cdp.path(), 'other');
        await take;
        assert.ok(held('machine', 'm'));
        free();
    });
});
