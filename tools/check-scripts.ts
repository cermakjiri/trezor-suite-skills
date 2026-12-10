/**
 * pnpm check:scripts — every script parses: `bash -n` and shellcheck (following sourced files) on each *.sh,
 * `node --check` on each *.mjs, *.cjs and *.js (TypeScript goes through tsc). Exit 1 on any problem.
 */
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(f => f && !f.startsWith('node_modules/'));

const run = (cmd: string, args: string[]): Promise<{ code: number; out: string }> =>
    new Promise(resolve => {
        const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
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

const problems: string[] = [];
const shells = files.filter(f => f.endsWith('.sh'));
const scripts = files.filter(f => /\.(mjs|cjs|js)$/.test(f));

await pool(shells, 8, async f => {
    const r = await run('bash', ['-n', f]);
    if (r.code !== 0) problems.push(`bash -n ${f}:\n${r.out.trim()}`);
});
const shellcheck = await run(path.join(ROOT, 'node_modules', '.bin', 'shellcheck'), ['-x', ...shells]);
if (shellcheck.code !== 0) problems.push(`shellcheck:\n${shellcheck.out.trim()}`);
await pool(scripts, 8, async f => {
    const r = await run(process.execPath, ['--check', f]);
    if (r.code !== 0) problems.push(`node --check ${f}:\n${r.out.trim()}`);
});

console.log(
    `bash -n and shellcheck: ${shells.length} shell scripts; node --check: ${scripts.length} scripts; ${problems.length} problem(s)`,
);
for (const p of problems) console.log(`\n${p}`);
process.exitCode = problems.length ? 1 : 0;
