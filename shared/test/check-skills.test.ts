// tools/check-skills.ts: the front matter reader agrees with a YAML parser on the block scalars SKILL.md files use,
// and the spec's limits are enforced.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkSkill, parseFrontMatter } from '../../tools/check-skills.ts';

const doc = (fm: string): string => `---\n${fm}\n---\n\n# Body\n`;

describe('parseFrontMatter', () => {
    test('a folded description joins its lines and keeps one final newline', () => {
        const fm = parseFrontMatter(doc('name: x\ndescription: >\n  one two\n  three\n\n  four\nother: y'));
        assert.deepEqual(fm, { name: 'x', description: 'one two three\nfour\n', other: 'y' });
    });
    test('literal and stripped blocks, quoted scalars', () => {
        assert.equal(parseFrontMatter(doc('d: |-\n  a\n  b'))?.d, 'a\nb');
        assert.equal(parseFrontMatter(doc("d: 'it''s'"))?.d, "it's");
        assert.equal(parseFrontMatter(doc('d: "a\\"b"'))?.d, 'a"b');
    });
    test('a plain or quoted scalar continued over indented lines is folded, as YAML reads it', () => {
        assert.equal(parseFrontMatter(doc('d: one\n  two\n\n  three\nx: y'))?.d, 'one two\nthree');
        assert.equal(parseFrontMatter(doc('d: "one\n  two"'))?.d, 'one two');
    });
    test('no front matter', () => {
        assert.equal(parseFrontMatter('# Title\n'), null);
    });
});

describe('checkSkill', () => {
    test('the name must match the directory and the spec', () => {
        assert.deepEqual(checkSkill('a-b', doc('name: a-b\ndescription: ok')), []);
        assert.match(checkSkill('a-b', doc('name: a-c\ndescription: ok')).join(), /does not match/);
        assert.match(checkSkill('a--b', doc('name: a--b\ndescription: ok')).join(), /single hyphens/);
    });
    test('the description counts as parsed, final newline included, up to 1,024 characters', () => {
        const words = (n: number): string => 'x'.repeat(n);
        assert.deepEqual(checkSkill('s', doc(`name: s\ndescription: >\n  ${words(1023)}`)), []);
        assert.match(checkSkill('s', doc(`name: s\ndescription: >\n  ${words(1024)}`)).join(), /1025 characters/);
        assert.match(checkSkill('s', doc('name: s\ndescription: ""')).join(), /missing or empty/);
    });
});
