/**
 * pnpm check:scripts — every script parses: `bash -n` and shellcheck (following sourced files) on each *.sh,
 * `node --check` on each *.mjs, *.cjs and *.js (TypeScript goes through tsc), and Python AST parsing on each *.py
 * (without writing __pycache__). Accepts `--root <dir>` for external skill repos. Exit 1 on any problem.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { parseRoot, SELF_ROOT } from './root.ts';

const run = (cwd: string, cmd: string, args: string[]): Promise<{ code: number; out: string }> =>
    new Promise(resolve => {
        const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', d => (out += d));
        child.stderr.on('data', d => (out += d));
        child.on('error', e => resolve({ code: -1, out: String(e) }));
        child.on('close', code => resolve({ code: code ?? -1, out }));
    });
/** Run jobs with at most `n` at once. */
const pool = async <T>(items: T[], n: number, job: (item: T) => Promise<void>): Promise<void> => {
    const queue = [...items];
    await Promise.all(
        Array.from({ length: n }, async () => {
            for (let item = queue.shift(); item !== undefined; item = queue.shift()) await job(item);
        }),
    );
};

export const main = async (argv: string[]): Promise<number> => {
    const root = parseRoot(argv);
    if (!root) return 2;
    const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
        .split('\n')
        .filter(f => f && !f.startsWith('node_modules/') && fs.existsSync(path.join(root, f)))
        .filter(f => fs.lstatSync(path.join(root, f)).isFile());

    const problems: string[] = [];
    const shells = files.filter(f => f.endsWith('.sh'));
    const scripts = files.filter(f => /\.(mjs|cjs|js)$/.test(f));
    const pythons = files.filter(f => f.endsWith('.py'));

    await pool(shells, 8, async f => {
        const r = await run(root, 'bash', ['-n', f]);
        if (r.code !== 0) problems.push(`bash -n ${f}:\n${r.out.trim()}`);
    });
    if (shells.length) {
        const rootShellcheck = path.join(root, 'node_modules', '.bin', 'shellcheck');
        const shellcheckBin = fs.existsSync(rootShellcheck)
            ? rootShellcheck
            : path.join(SELF_ROOT, 'node_modules', '.bin', 'shellcheck');
        const shellcheck = await run(root, shellcheckBin, ['-x', ...shells]);
        if (shellcheck.code !== 0) problems.push(`shellcheck:\n${shellcheck.out.trim()}`);
    }
    await pool(scripts, 8, async f => {
        const r = await run(root, process.execPath, ['--check', f]);
        if (r.code !== 0) problems.push(`node --check ${f}:\n${r.out.trim()}`);
    });
    await pool(pythons, 8, async f => {
        const r = await run(root, 'python3', [
            '-c',
            'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])',
            f,
        ]);
        if (r.code !== 0) problems.push(`python3 ast ${f}:\n${r.out.trim()}`);
    });

    const pyNote = pythons.length ? `; python3 ast: ${pythons.length} scripts` : '';
    console.log(
        `bash -n and shellcheck: ${shells.length} shell scripts; node --check: ${scripts.length} scripts${pyNote}; ${problems.length} problem(s)`,
    );
    for (const p of problems) console.log(`\n${p}`);
    return problems.length ? 1 : 0;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
