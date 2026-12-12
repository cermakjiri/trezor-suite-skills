// shared/worktree.ts: the yarn cache zips a clone is seeded with and keeps, copied as clones where the system can.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { keepFetched, seedCache, zipsIn } from '../worktree.ts';

describe('yarn cache zips', () => {
    let root = '';
    before(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'zips-test-'));
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));
    test('a clone is seeded with the zips it lacks, and keeps the ones it fetched', () => {
        const shared = path.join(root, 'shared');
        const repo = path.join(root, 'repo');
        fs.mkdirSync(shared);
        fs.mkdirSync(path.join(repo, '.yarn', 'cache'), { recursive: true });
        // more than one batch of `cp -c`
        for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(shared, `p${i}.zip`), `zip ${i}`);
        fs.writeFileSync(path.join(shared, 'notes.txt'), 'not a zip');
        fs.writeFileSync(path.join(repo, '.yarn', 'cache', 'p0.zip'), 'own');
        assert.equal(seedCache(repo, shared), 299);
        assert.equal(zipsIn(path.join(repo, '.yarn', 'cache')).size, 300);
        assert.equal(fs.readFileSync(path.join(repo, '.yarn', 'cache', 'p0.zip'), 'utf8'), 'own');
        assert.equal(fs.readFileSync(path.join(repo, '.yarn', 'cache', 'p299.zip'), 'utf8'), 'zip 299');
        const before = zipsIn(path.join(repo, '.yarn', 'cache'));
        fs.writeFileSync(path.join(repo, '.yarn', 'cache', 'fetched.zip'), 'new');
        assert.equal(keepFetched(repo, shared, before), 1);
        assert.equal(fs.readFileSync(path.join(shared, 'fetched.zip'), 'utf8'), 'new');
    });
    test("a linked install's seed and keep act on the cache folder it uses, not the checkout's", () => {
        const from = path.join(root, 'from');
        const repo = path.join(root, 'linked');
        const zips = path.join(root, 'zips');
        const kept = path.join(root, 'kept');
        fs.mkdirSync(from);
        fs.mkdirSync(repo);
        fs.writeFileSync(path.join(from, 'a.zip'), 'a');
        assert.equal(seedCache(repo, from, zips), 1);
        assert.ok(
            fs.existsSync(path.join(zips, 'a.zip')) && !fs.existsSync(path.join(repo, '.yarn', 'cache', 'a.zip')),
        );
        const before = zipsIn(zips);
        fs.writeFileSync(path.join(zips, 'b.zip'), 'b');
        assert.equal(keepFetched(repo, kept, before, zips), 1);
        assert.equal(fs.readFileSync(path.join(kept, 'b.zip'), 'utf8'), 'b');
    });
});
