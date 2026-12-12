// tools/check-skills.ts: the front matter reader agrees with a YAML parser on the block scalars SKILL.md files use,
// and the spec's limits are enforced; tools/check-{skills,links,scripts}.ts accept --root for external skill repos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { checkSkill, parseFrontMatter } from '../../tools/check-skills.ts';

for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
]) {
    delete process.env[k];
}

const TOOLS = path.resolve(import.meta.dirname, '..', '..', 'tools');
const tempDirs: string[] = [];
after(() => {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

const makeRepo = (files: Record<string, string>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-skills-check-root-'));
    tempDirs.push(dir);
    spawnSync('git', ['init', '-q', dir]);
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    return dir;
};

const runTool = (tool: string, args: string[]) =>
    spawnSync(process.execPath, [path.join(TOOLS, tool), ...args], { encoding: 'utf8' });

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

describe('tools --root <dir>', () => {
    test('check-skills checks an external repo root and works via tools/run.mjs', () => {
        const ok = makeRepo({ 'skills/my-skill/SKILL.md': doc('name: my-skill\ndescription: valid skill') });
        const r = runTool('check-skills.ts', ['--root', ok]);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /1 skills OK/);

        const viaRunner = spawnSync(
            process.execPath,
            ['--disable-warning=ExperimentalWarning', path.join(TOOLS, 'run.mjs'), 'check-skills', '--root', ok],
            { encoding: 'utf8' },
        );
        assert.equal(viaRunner.status, 0, viaRunner.stderr);
        assert.match(viaRunner.stdout, /1 skills OK/);

        const bad = makeRepo({ 'skills/bad_skill/SKILL.md': doc('name: bad_skill\ndescription: underscore') });
        const rBad = runTool('check-skills.ts', ['--root', bad]);
        assert.equal(rBad.status, 1);
        assert.match(rBad.stderr, /a-z, 0-9 and single hyphens/);
    });

    test('check-links skips shared/ when absent, ignores external skills, and catches broken internal paths', () => {
        const repo = makeRepo({
            'skills/my-skill/SKILL.md': [
                doc('name: my-skill\ndescription: test'),
                'External: `~/.claude/skills/suite-env/scripts/tenv.sh`',
                'Internal: `~/.claude/skills/my-skill/scripts/ok.sh`',
                'Non-existent shared token when no shared dir: `shared/other.ts`',
            ].join('\n'),
            'skills/my-skill/scripts/ok.sh': '#!/usr/bin/env bash\necho ok\n',
        });
        let r = runTool('check-links.ts', ['--root', repo]);
        assert.equal(r.status, 0, r.stdout + r.stderr);

        // Once shared/ exists, missing shared/ tokens are caught.
        fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
        r = runTool('check-links.ts', ['--root', repo]);
        assert.equal(r.status, 1);
        assert.match(r.stdout, /path shared\/other\.ts does not exist/);

        // Existing shared/ file passes; broken internal skill path fails.
        fs.writeFileSync(path.join(repo, 'shared', 'other.ts'), 'export {};\n');
        assert.equal(runTool('check-links.ts', ['--root', repo]).status, 0);
        fs.appendFileSync(
            path.join(repo, 'skills/my-skill/SKILL.md'),
            '\nBroken: `~/.claude/skills/my-skill/scripts/missing.sh`\n',
        );
        r = runTool('check-links.ts', ['--root', repo]);
        assert.equal(r.status, 1);
        assert.match(r.stdout, /missing\.sh does not exist/);
    });

    test('check-scripts falls back to suite-skills shellcheck and checks *.py AST without __pycache__', () => {
        const repo = makeRepo({
            'skills/my-skill/scripts/ok.sh': '#!/usr/bin/env bash\nset -euo pipefail\necho "hi"\n',
            'skills/my-skill/scripts/ok.py': 'def add(a, b):\n    return a + b\n',
        });
        let r = runTool('check-scripts.ts', ['--root', repo]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /python3 ast: 1 scripts/);
        assert.equal(fs.existsSync(path.join(repo, 'skills/my-skill/scripts/__pycache__')), false);

        fs.writeFileSync(path.join(repo, 'skills/my-skill/scripts/bad.py'), 'def broken(:\n    pass\n');
        r = runTool('check-scripts.ts', ['--root', repo]);
        assert.equal(r.status, 1);
        assert.match(r.stdout, /python3 ast skills\/my-skill\/scripts\/bad\.py/);

        // Repos with no .py files skip Python validation cleanly.
        const noPy = makeRepo({
            'skills/my-skill/scripts/ok.sh': '#!/usr/bin/env bash\necho "ok"\n',
        });
        r = runTool('check-scripts.ts', ['--root', noPy]);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.doesNotMatch(r.stdout, /python3 ast/);
    });
});
