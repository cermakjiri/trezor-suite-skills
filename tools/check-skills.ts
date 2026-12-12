/**
 * pnpm check:skills — each skills/<name>/SKILL.md front matter follows the Agent Skills spec
 * (https://agentskills.io/specification): `name` matches the directory, is 1–64 characters of a-z, 0-9 and single
 * hyphens, neither first nor last; `description` is non-empty and at most 1,024 characters as a YAML parser reads it.
 * A client drops a skill that breaks these: Copilot answered "Skill not found" for a 1,053-character description.
 * Exit 1 on any problem.
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseRoot } from './root.ts';

const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Length in code points, as the spec counts characters (a surrogate pair is one). */
const chars = (s: string): number => Array.from(s).length;

/**
 * The top-level scalars of a front matter block: plain or quoted (continued over indented lines, folded), or a
 * literal (`|`) or folded (`>`) block with an optional chomping indicator. Enough for SKILL.md headers; nested maps
 * are skipped.
 */
export const parseFrontMatter = (text: string): Record<string, string> | null => {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
    if (!m) return null;
    const lines = (m[1] ?? '').split(/\r?\n/);
    const out: Record<string, string> = {};
    for (let i = 0; i < lines.length; i += 1) {
        const kv = /^([A-Za-z][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i] ?? '');
        if (!kv) continue;
        const key = kv[1] ?? '';
        const raw = (kv[2] ?? '').trim();
        const block = /^([|>])([+-]?)$/.exec(raw);
        if (!block) {
            // a plain or quoted scalar may go on over indented lines: folded, a break a space, an empty line a newline
            const parts = [raw];
            while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1] ?? '')) {
                parts.push((lines[i + 1] ?? '').trim());
                i += 1;
            }
            while (parts.length > 1 && parts.at(-1) === '') parts.pop();
            let text = '';
            parts.forEach((p, n) => {
                if (n === 0) text = p;
                else if (p === '') text += '\n';
                else text += `${text.endsWith('\n') ? '' : ' '}${p}`;
            });
            const quoted = /^(["'])([\s\S]*)\1$/.exec(text);
            if (!quoted) {
                out[key] = text;
            } else if (quoted[1] === "'") {
                out[key] = (quoted[2] ?? '').replaceAll("''", "'");
            } else {
                const parsed: unknown = JSON.parse(`"${(quoted[2] ?? '').replaceAll('\n', '\\n')}"`);
                out[key] = typeof parsed === 'string' ? parsed : '';
            }
            continue;
        }
        const body: string[] = [];
        let indent = -1;
        for (; i + 1 < lines.length; i += 1) {
            const next = lines[i + 1] ?? '';
            if (next.trim() === '') {
                body.push('');
                continue;
            }
            const lead = /^ */.exec(next)?.[0].length ?? 0;
            if (indent < 0) indent = lead;
            if (lead < indent || indent === 0) break;
            body.push(next.slice(indent));
        }
        let trailing = 0;
        while (body.length && body[body.length - 1] === '') {
            body.pop();
            trailing += 1;
        }
        let value = '';
        if (block[1] === '|') value = body.join('\n');
        else {
            // folding: the break between two text lines is a space, k empty lines between them are k newlines; the
            // breaks around a more-indented line stay
            let prev: string | null = null;
            let empties = 0;
            for (const line of body) {
                if (line === '') {
                    empties += 1;
                    continue;
                }
                if (prev === null) value += '\n'.repeat(empties);
                else if (/^\s/.test(line) || /^\s/.test(prev)) value += '\n'.repeat(empties + 1);
                else value += empties ? '\n'.repeat(empties) : ' ';
                value += line;
                prev = line;
                empties = 0;
            }
        }
        // chomping: clip keeps one final newline, strip none, keep all
        if (block[2] === '+') value += '\n'.repeat(trailing + 1);
        else if (block[2] !== '-' && body.length) value += '\n';
        out[key] = value;
    }
    return out;
};

/** The problems with one skill's front matter; `dir` is the skill's directory name. */
export const checkSkill = (dir: string, text: string): string[] => {
    const fm = parseFrontMatter(text);
    if (!fm) return ['no front matter (--- block at the top)'];
    const problems: string[] = [];
    const name = fm.name ?? '';
    if (!name) problems.push('name is missing');
    else {
        if (name !== dir) problems.push(`name "${name}" does not match the directory "${dir}"`);
        if (chars(name) > MAX_NAME) problems.push(`name is longer than ${MAX_NAME} characters`);
        if (!NAME.test(name)) problems.push(`name "${name}" must be a-z, 0-9 and single hyphens, not first or last`);
    }
    const description = fm.description ?? '';
    const length = chars(description);
    if (!description.trim()) problems.push('description is missing or empty');
    else if (length > MAX_DESCRIPTION)
        problems.push(
            `description is ${length} characters, over the ${MAX_DESCRIPTION} limit by ${length - MAX_DESCRIPTION}`,
        );
    return problems;
};

export const main = (argv: string[]): number => {
    const root = parseRoot(argv);
    if (!root) return 2;
    const skillsDir = path.join(root, 'skills');
    if (!fs.existsSync(skillsDir)) {
        console.error(`check:skills: missing skills directory at ${skillsDir}`);
        return 1;
    }
    const skills = fs
        .readdirSync(skillsDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort();
    let failed = 0;
    for (const dir of skills) {
        const file = path.join(skillsDir, dir, 'SKILL.md');
        const problems = fs.existsSync(file) ? checkSkill(dir, fs.readFileSync(file, 'utf8')) : ['SKILL.md is missing'];
        for (const p of problems) console.error(`skills/${dir}/SKILL.md: ${p}`);
        if (problems.length) failed += 1;
    }
    if (failed) {
        console.error(`check:skills: ${failed} of ${skills.length} skills break the Agent Skills spec`);
        return 1;
    }
    console.log(`check:skills: ${skills.length} skills OK`);
    return 0;
};

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
