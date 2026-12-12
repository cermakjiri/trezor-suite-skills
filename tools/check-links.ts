/**
 * pnpm check:links — every path the skills point at exists:
 *   - relative Markdown links (outside code fences), anchors stripped
 *   - ~/.claude/skills/<name>/<path> and ~/.copilot/skills/<name>/<path> (also as '.claude/skills/…' in code) for the
 *     skills this repo holds, checked against skills/<name>/<path>
 *   - backticked paths in a skill's Markdown that start with one of its folders (`scripts/…`, `rig/…`,
 *     `references/…`, …), checked from the skill's root, and `shared/…` from the repo's root
 *   - relative module specifiers (import, require, new URL(…, import.meta.url)) in scripts
 * and that a skill's relative Markdown links stay inside the skill as written: an agent opens them through
 * ~/.claude/skills/<name>/…, and a `..` out of the skill resolves textually to a path that does not exist there
 * (shared docs are reached through each skill's references/shared link). shared/docs/ links stay in shared/docs/.
 * Exit 1 on any missing target.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { parseRoot } from './root.ts';

const SKILL_DIRS = /^(scripts|rig|references|assets|examples|evals|plans)\//;
const exists = (p: string): boolean => fs.existsSync(p);
// trailing punctuation a sentence puts after a path
const trim = (p: string): string => p.replace(/[.,:;)]+$/, '');
// placeholders and globs are not paths to check
const placeholder = (p: string): boolean => /[<>*{}$…]|\.\.\.$/.test(p);
// a `shared/…` token is a path of this repo only when it looks like one (`shared/earn~wallet` is a chunk name)
const SHARED_PATH = /^shared\/[A-Za-z0-9_./-]+(\.(sh|ts|mjs|cjs|js|py|swift|md|json)|\/)$/;
// Flow templates rc.sh init copies into a work folder beside the lib.mjs it writes there: their imports resolve there.
const COPIED = ['skills/record-changes/assets/'];
// Paths that live in the trezor-suite checkout, not in this repo.
const IN_SUITE: Record<string, string[]> = {
    'skills/suite-perf-ab/plans/suite-devtools-discovery.md': ['plans/desktop-testability-improvements.md'],
};
/** A module specifier as Node resolves it: as written, or a CommonJS require's implied extension or index. */
const resolves = (dir: string, spec: string, cjs: boolean): boolean =>
    (cjs ? ['', '.js', '.cjs', '.json', '/index.js'] : ['']).some(ext => exists(path.resolve(dir, spec + ext)));
const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;
/** Markdown without its fenced code blocks (kept as blank lines, so line numbers stay right). */
const proseOf = (md: string): string =>
    md.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\s*\2[ \t]*$/gm, block => block.replace(/[^\n]/g, ''));

export const main = (argv: string[]): number => {
    const root = parseRoot(argv);
    if (!root) return 2;
    const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
        .split('\n')
        // files only: a skill's references/shared is a link to a directory
        .filter(f => f && !f.startsWith('node_modules/') && fs.existsSync(path.join(root, f)))
        .filter(f => fs.lstatSync(path.join(root, f)).isFile());
    const skillsDir = path.join(root, 'skills');
    const skills = new Set(
        fs.existsSync(skillsDir)
            ? fs
                  .readdirSync(skillsDir, { withFileTypes: true })
                  .filter(d => d.isDirectory())
                  .map(d => d.name)
            : [],
    );
    const hasShared = fs.existsSync(path.join(root, 'shared'));

    const problems: string[] = [];
    const report = (file: string, line: number, what: string): void => {
        problems.push(`${file}:${line}: ${what}`);
    };

    let checked = 0;
    for (const file of files) {
        const abs = path.join(root, file);
        const text = fs.readFileSync(abs, 'utf8');
        const dir = path.dirname(abs);
        const skill = file.startsWith('skills/') ? file.split('/')[1] : null;

        if (file.endsWith('.md')) {
            const prose = proseOf(text);
            for (const m of prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
                const target = m[1] ?? '';
                if (/^(https?:|mailto:|#)/.test(target) || placeholder(target)) continue;
                checked += 1;
                const raw = target.split('#')[0] ?? '';
                // a bare % (not an escape) is a file name character: decodeURI would throw on it
                const rel = (() => {
                    try {
                        return decodeURI(raw);
                    } catch {
                        return raw;
                    }
                })();
                if (!exists(path.resolve(dir, rel))) {
                    report(file, lineOf(prose, m.index), `link target ${target} does not exist`);
                }
                // as an agent reads it: textually from where the skill is linked in, without following symlinks
                const home = skill ? `skills/${skill}/` : file.startsWith('shared/docs/') ? 'shared/docs/' : null;
                const textual = path.posix.normalize(path.posix.join(path.posix.dirname(file), rel));
                if (home && rel && !`${textual}/`.startsWith(home)) {
                    report(
                        file,
                        lineOf(prose, m.index),
                        `link ${target} leaves ${home} (reach shared docs via references/shared/)`,
                    );
                }
            }
            if (skill) {
                for (const span of text.matchAll(/`([^`\n]+)`/g)) {
                    for (const token of (span[1] ?? '').split(/\s+/)) {
                        const p = trim(token.replace(/^["']|["']$/g, ''));
                        if (placeholder(p) || p.includes('//')) continue;
                        let base: string | null = null;
                        if (SKILL_DIRS.test(p)) base = path.join(root, 'skills', skill);
                        else if (hasShared && SHARED_PATH.test(p)) base = root;
                        if (!base || IN_SUITE[file]?.includes(p)) continue;
                        checked += 1;
                        if (!exists(path.join(base, p)))
                            report(file, lineOf(text, span.index), `path ${p} does not exist`);
                    }
                }
            }
        }

        if (/\.(md|sh|mjs|cjs|js|ts|mts|cts|json|py)$/.test(file)) {
            for (const m of text.matchAll(/\.(?:claude|copilot)\/skills\/([a-z0-9-]+)\/([A-Za-z0-9_./-]*)/g)) {
                const name = m[1] ?? '';
                const rest = trim(m[2] ?? '');
                // External skills (e.g. suite-env referenced from another skills repo) are not in this repo's skills/.
                if (!skills.has(name) || placeholder(rest)) continue;
                checked += 1;
                if (!exists(path.join(root, 'skills', name, rest))) {
                    report(
                        file,
                        lineOf(text, m.index),
                        `~/.claude/skills/${name}/${rest} does not exist in skills/${name}/`,
                    );
                }
            }
        }

        if (
            /\.(mjs|cjs|js|ts|mts|cts)$/.test(file) &&
            !file.startsWith('shared/test/fixtures/') &&
            !COPIED.some(c => file.startsWith(c))
        ) {
            const imports = text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g);
            const requires = text.matchAll(/\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]/g);
            const urls = text.matchAll(/new URL\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*,\s*import\.meta\.url/g);
            for (const [list, cjs] of [
                [imports, false],
                [requires, true],
                [urls, false],
            ] as const) {
                for (const m of list) {
                    const spec = m[1] ?? '';
                    checked += 1;
                    if (!resolves(dir, spec, cjs)) report(file, lineOf(text, m.index), `module ${spec} does not exist`);
                }
            }
        }
    }

    console.log(`${checked} paths checked in ${files.length} files; ${problems.length} missing`);
    for (const p of problems) console.log(p);
    return problems.length ? 1 : 0;
};

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
