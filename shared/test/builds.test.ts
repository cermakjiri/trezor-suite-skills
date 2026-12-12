// shared/builds.ts: which clone a new one is copied from, and the free space a build is projected to need.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { type BuildRecord, type SourceCandidate, projectNeed, rankSources, repoOf } from '../builds.ts';

const GiB = 2 ** 30;
const target = { lockBlob: 'L', yarnPath: '.yarn/releases/yarn-4.18.0.cjs', nodeMajor: 24 };
const cand = (name: string, c: Partial<SourceCandidate>): SourceCandidate => ({
    ...target,
    name,
    clone: `/clones/${name}`,
    sha: 'f'.repeat(40),
    installedAt: '2026-12-11T10:00:00Z',
    lockLines: 0,
    ...c,
});

describe('rankSources', () => {
    test('the same yarn.lock first, then the fewest lines changed, then the newest install', () => {
        const ranked = rankSources(target, [
            cand('far', { lockBlob: 'X', lockLines: 700 }),
            cand('near', { lockBlob: 'Y', lockLines: 7 }),
            cand('same-old', {}),
            cand('same-new', { installedAt: '2026-12-11T18:00:00Z' }),
        ]);
        assert.deepEqual(
            ranked.map(c => c.name),
            ['same-new', 'same-old', 'near', 'far'],
        );
    });
    test('another yarnPath or Node major, or an unknown lockfile, is never a source', () => {
        const ranked = rankSources(target, [
            cand('yarn', { yarnPath: '.yarn/releases/yarn-4.17.0.cjs' }),
            cand('node', { nodeMajor: 22 }),
            cand('unknown', { lockBlob: 'X', lockLines: null }),
            cand('no-blob', { lockBlob: null }),
        ]);
        assert.deepEqual(ranked, []);
    });
    test('a target whose yarn.lock or Node is unknown is copied from the main checkout', () => {
        assert.deepEqual(rankSources({ ...target, lockBlob: null }, [cand('same', {})]), []);
    });
});

describe('projectNeed', () => {
    const rec = (kind: 'main' | 'clone', lockLines: number, bytes: number, at: string): BuildRecord =>
        ({
            installedAt: at,
            source: { kind, from: 'x', lockLines },
            diskBytes: { 'yarn install': bytes },
        }) as unknown as BuildRecord;
    test('the most a recent clone of the same kind took, +25 %, never under 10 GiB', () => {
        const records = [
            rec('main', 300, 9 * GiB, '2026-12-11T10:00:00Z'),
            rec('main', 4, 6 * GiB, '2026-12-11T11:00:00Z'),
            rec('clone', 0, 1.2 * GiB, '2026-12-11T12:00:00Z'),
        ];
        assert.equal(projectNeed({ kind: 'main', from: '/repo', lockLines: 10 }, records).bytes, 9 * GiB * 1.25);
        const same = projectNeed({ kind: 'clone', from: 'c', lockLines: 0 }, records);
        assert.equal(same.bytes, 10 * GiB);
        assert.match(same.why, /took up to 1\.2 GiB here \(last 1 recorded\)/);
    });
    test('no record of a kind: the measured default; an existing clone: the floor', () => {
        assert.match(projectNeed({ kind: 'clone', from: 'c', lockLines: 40 }, []).why, /measured 2026-12-11/);
        assert.equal(projectNeed(null, []).bytes, 10 * GiB);
    });
});

describe('repoOf', () => {
    const checkout = (name: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoof-'));
        assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));

        return fs.realpathSync(dir);
    };
    test('a checkout that is not trezor-suite is refused (exit 2), with --repo and SUITE_REPO named', () => {
        const dir = checkout('suite-skills');
        try {
            assert.throws(
                () => repoOf(dir),
                (e: Error & { exitCode?: number }) => {
                    assert.equal(e.exitCode, 2);
                    assert.match(e.message, /not a trezor-suite checkout .*"?suite-skills"?.*--repo or set SUITE_REPO/);

                    return true;
                },
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
    test('SUITE_REPO is the default checkout', () => {
        const dir = checkout('trezor-suite');
        const before = process.env.SUITE_REPO;
        process.env.SUITE_REPO = dir;
        try {
            assert.equal(repoOf(undefined), dir);
        } finally {
            if (before === undefined) delete process.env.SUITE_REPO;
            else process.env.SUITE_REPO = before;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
