// Lock tests: every one runs against temporary lock paths (PERF_HEAVY_LOCK, TENV_EMULATOR_LOCK, PERF_AB_HOME), never
// the real /private/tmp/claude/perf-heavy.lock other sessions use. The concurrency tests start real processes: the
// shared lock in-process (TS), the bash adapter (heavy-lock.sh), and verbatim copies of the locks it replaces, which
// sessions started before the switch may still run (fixtures/legacy-*).
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const SHARED = path.resolve(import.meta.dirname, '..');
const LOCK_TS = path.join(SHARED, 'lock.ts');
const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const STALE_MIN = 45;

interface Box {
    dir: string;
    env: NodeJS.ProcessEnv;
    heavy: string;
    emulator: string;
    cdp: string;
    log: string;
}
const boxes: string[] = [];
after(() => {
    for (const dir of boxes) fs.rmSync(dir, { recursive: true, force: true });
});
const box = (): Box => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-lock-test-'));
    boxes.push(dir);
    const heavy = path.join(dir, 'locks', 'perf-heavy.lock');
    const emulator = path.join(dir, 'locks', 'tenv-emulator.lock');
    const cdp = path.join(dir, 'locks', 'cdp-9222.lock');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PERF_HEAVY_LOCK: heavy,
        TENV_EMULATOR_LOCK: emulator,
        CDP_PORT_LOCK: cdp,
        PERF_AB_HOME: path.join(dir, 'home'),
        PERF_HEAVY_STALE_MIN: String(STALE_MIN),
        PERF_HEAVY_POLL_MS: '100',
        PERF_HEAVY_KEEPALIVE_MS: '200',
    };
    delete env.PERF_HEAVY_KEY;
    delete env.TENV_EMULATOR_KEY;
    delete env.CDP_PORT_KEY;

    return { dir, env, heavy, emulator, cdp, log: path.join(dir, 'critical.log') };
};
const lockCli = (b: Box, ...args: string[]) =>
    spawnSync(process.execPath, [LOCK_TS, ...args], { env: b.env, encoding: 'utf8' });
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess =>
    spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
const finished = (child: ChildProcess): Promise<{ code: number | null; out: string }> =>
    new Promise(resolve => {
        let out = '';
        child.stdout?.on('data', d => (out += d));
        child.stderr?.on('data', d => (out += d));
        child.on('close', code => resolve({ code, out }));
    });
const waitFor = async (what: string, check: () => boolean, ms = 10000): Promise<void> => {
    const t0 = Date.now();
    while (!check()) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
};
/** Workers started at once write the same script while others already run it: never truncate a file in use. */
const write = (file: string, text: string): string => {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return file;
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);

    return file;
};
/** A process-mode lease whose holder is gone: taken for a live process, which is then killed. */
const deadHold = async (b: Box, key: string, ...args: string[]): Promise<void> => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    await waitFor('the child', () => !!child.pid);
    const r = lockCli(b, 'acquire', key, 'gone', '--mode', 'process', '--pid', String(child.pid), ...args);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
};
const age = (p: string, minutes: number): void => {
    const t = new Date(Date.now() - minutes * 60000);
    fs.utimesSync(p, t, t);
};

// ------------------------------------------------------------------ workers: enter, hold, leave, logged in order
/** The shared lock in-process, as perf-ab and bundle-ab take it (machine = queue ticket + lease). */
const tsWorker = (b: Box): string =>
    write(
        path.join(b.dir, 'ts-worker.mjs'),
        `import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquire } from ${JSON.stringify(pathToFileURL(LOCK_TS).href)};
const [log, id, holdMs, name = 'machine'] = process.argv.slice(2);
const h = await acquire(name, { kind: 'test', label: id }, { pollMs: 50 });
fs.appendFileSync(log, 'enter ' + id + '\\n');
await sleep(Number(holdMs));
fs.appendFileSync(log, 'exit ' + id + '\\n');
h.release();
`,
    );
/** The bash adapter, as the e2e drivers take it: acquire, keepalive, work, release. */
const bashWorker = (b: Box): string =>
    write(
        path.join(b.dir, 'bash-worker.sh'),
        `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
LOG="$1"; ID="$2"; HOLD="$3"
heavy_acquire "w:$ID" "worker $ID"
heavy_keepalive "w:$ID"
echo "enter $ID" >> "$LOG"
sleep "$HOLD"
echo "exit $ID" >> "$LOG"
heavy_keepalive_stop
heavy_release "w:$ID" >/dev/null
`,
    );
/** The bash lock before shared/, polling every 0.1 s instead of 10 s so the test is quick. */
const legacyBashWorker = (b: Box): string => {
    const legacy = fs
        .readFileSync(path.join(FIXTURES, 'legacy-heavy-lock.sh'), 'utf8')
        .replace('sleep 10', 'sleep 0.1')
        .replace('waited + 10', 'waited + 1');
    const lib = write(path.join(b.dir, 'legacy-heavy-lock.sh'), legacy);

    return write(
        path.join(b.dir, 'legacy-bash-worker.sh'),
        `source ${JSON.stringify(lib)}
LOG="$1"; ID="$2"; HOLD="$3"
heavy_acquire "l:$ID" "legacy $ID" >/dev/null
echo "enter $ID" >> "$LOG"
sleep "$HOLD"
echo "exit $ID" >> "$LOG"
heavy_release "l:$ID" >/dev/null
`,
    );
};
/** perf-ab's queue-only lock before shared/ (rig/locks.mjs). */
const legacyQueueWorker = (b: Box): string =>
    write(
        path.join(b.dir, 'legacy-queue-worker.mjs'),
        `import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquire } from ${JSON.stringify(pathToFileURL(path.join(FIXTURES, 'legacy-locks.mjs')).href)};
const [log, id, holdMs] = process.argv.slice(2);
const h = await acquire('machine', { kind: 'legacy', label: id }, { pollMs: 50 });
fs.appendFileSync(log, 'enter ' + id + '\\n');
await sleep(Number(holdMs));
fs.appendFileSync(log, 'exit ' + id + '\\n');
h.release();
`,
    );

/**
 * The critical-section log must alternate enter X / exit X: any overlap shows as two enters in a row. `tolerated(a, b)`
 * names overlaps this code cannot prevent (two copies of the old queue-only lock started in the same instant).
 */
const assertExclusive = (log: string, ids: string[], tolerated = (_a: string, _b: string): boolean => false): void => {
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    const inside = new Set<string>();
    for (const line of lines) {
        const [what, id = ''] = line.split(' ');
        if (what === 'enter') {
            for (const other of inside) {
                assert.ok(tolerated(other, id), `${id} entered while ${other} was inside:\n${lines.join('\n')}`);
            }
            inside.add(id);
        } else {
            assert.ok(inside.delete(id), `${id} left without being inside:\n${lines.join('\n')}`);
        }
    }
    assert.equal(inside.size, 0, 'a worker never left');
    assert.deepEqual(
        lines
            .filter(l => l.startsWith('enter'))
            .map(l => l.split(' ')[1] ?? '')
            .sort(),
        [...ids].sort(),
        'every worker got in exactly once',
    );
};
type Kind = 'ts' | 'bash' | 'legacy-bash' | 'legacy-queue';
const startWorker = (b: Box, kind: Kind, id: string, holdMs: number): ChildProcess => {
    switch (kind) {
        case 'ts':
            return run(process.execPath, [tsWorker(b), b.log, id, String(holdMs)], b.env);
        case 'legacy-queue':
            return run(process.execPath, [legacyQueueWorker(b), b.log, id, String(holdMs)], b.env);
        case 'bash':
            return run('bash', [bashWorker(b), b.log, id, String(holdMs / 1000)], b.env);
        case 'legacy-bash':
            return run('bash', [legacyBashWorker(b), b.log, id, String(holdMs / 1000)], b.env);
    }
};
const stress = async (
    b: Box,
    kinds: Kind[],
    perKind: number,
    tolerated?: (a: string, b: string) => boolean,
): Promise<void> => {
    const ids: string[] = [];
    const children: Promise<{ code: number | null; out: string }>[] = [];
    for (let i = 0; i < perKind; i++) {
        for (const kind of kinds) {
            const id = `${kind}-${i}`;
            ids.push(id);
            children.push(finished(startWorker(b, kind, id, 80 + ((i * 37) % 120))));
        }
    }
    const results = await Promise.all(children);
    for (const r of results) assert.equal(r.code, 0, r.out);
    assertExclusive(b.log, ids, tolerated);
};

// ------------------------------------------------------------------ tests
describe('lease basics (CLI)', () => {
    test('acquire, re-enter, busy, owner, release', () => {
        const b = box();
        let r = lockCli(b, 'acquire', 'k1', 'first', '--pid', String(process.pid));
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^\[lock\] acquired after 0s/m);
        const owner = fs.readFileSync(path.join(b.heavy, 'owner'), 'utf8').split('\n');
        assert.equal(owner[0], 'k1', 'line 1 is the key, as the bash lock reads it');
        assert.match(owner[1] ?? '', /^first since \d\d:\d\d:\d\d$/);
        r = lockCli(b, 'acquire', 'k1', 'again');
        assert.match(r.stdout, /already held for this run/);
        r = lockCli(b, 'acquire', 'k2', 'other', '--no-wait');
        assert.equal(r.status, 1);
        assert.match(r.stderr, /BUSY: the heavy-work lock is held by: k1 first/);
        assert.equal(lockCli(b, 'holds', 'k1').status, 0);
        assert.equal(lockCli(b, 'holds', 'k2').status, 1);
        r = lockCli(b, 'release', 'k2');
        assert.ok(fs.existsSync(b.heavy), 'a key that does not hold it cannot release it');
        r = lockCli(b, 'release', 'k1');
        assert.match(r.stdout, /\[lock\] released/);
        assert.ok(!fs.existsSync(b.heavy));
    });

    test('the bash lock and the shared one read each other', () => {
        const b = box();
        const legacy = path.join(FIXTURES, 'legacy-heavy-lock.sh');
        let r = spawnSync('bash', ['-c', `source "${legacy}"; heavy_acquire old "legacy label"`], {
            env: b.env,
            encoding: 'utf8',
        });
        assert.equal(r.status, 0);
        assert.equal(lockCli(b, 'holds', 'old').status, 0);
        assert.match(lockCli(b, 'owner').stdout, /^old legacy label since/);
        assert.equal(lockCli(b, 'release', 'old').status, 0);
        assert.equal(lockCli(b, 'acquire', 'new', 'shared label').status, 0);
        r = spawnSync('bash', ['-c', `source "${legacy}"; heavy_holds new && heavy_owner`], {
            env: b.env,
            encoding: 'utf8',
        });
        assert.equal(r.status, 0);
        assert.match(String(r.stdout), /^new shared label since/);
    });

    test('lib.sh finds shared/ from its real path when reached through a symlink', () => {
        const b = box();
        const link = path.join(b.dir, 'skill-link');
        fs.symlinkSync(SHARED, link);
        const r = spawnSync('bash', ['-c', `source "${link}/lib.sh"; echo "$SHARED"`], {
            env: b.env,
            encoding: 'utf8',
        });
        assert.equal(r.stdout.trim(), fs.realpathSync(SHARED));
    });
});

describe('a non-directory at the lock path', () => {
    for (const kind of ['empty file', 'file', 'symlink'] as const) {
        test(`${kind}: reported with exit 4, never removed or changed`, async () => {
            const b = box();
            fs.mkdirSync(path.dirname(b.heavy), { recursive: true });
            if (kind === 'symlink') fs.symlinkSync(b.dir, b.heavy);
            else fs.writeFileSync(b.heavy, kind === 'file' ? 'something\n' : '');
            const before = fs.lstatSync(b.heavy);
            age(path.dirname(b.heavy), 0);
            if (kind !== 'symlink') age(b.heavy, STALE_MIN + 10);
            const mtime = fs.lstatSync(b.heavy).mtimeMs;
            const r = lockCli(b, 'acquire', 'k', 'label');
            assert.equal(r.status, 4, r.stdout + r.stderr);
            assert.match(r.stderr, /not a lock directory.*remove it by hand/s);
            const now = fs.lstatSync(b.heavy);
            assert.equal(now.isSymbolicLink(), before.isSymbolicLink());
            assert.equal(now.mtimeMs, mtime, 'untouched');
            if (kind === 'file') assert.equal(fs.readFileSync(b.heavy, 'utf8'), 'something\n');
            const { acquire, LockBlockedError } = await import(pathToFileURL(LOCK_TS).href);
            const saved = { ...process.env };
            Object.assign(process.env, b.env);
            try {
                await assert.rejects(acquire('machine', { label: 'in-process' }), LockBlockedError);
            } finally {
                for (const k of Object.keys(b.env)) if (!(k in saved)) delete process.env[k];
                Object.assign(process.env, saved);
            }
        });
    }
});

describe('stale and dead holders', () => {
    test(`a lease untouched for ${STALE_MIN} min is broken`, () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'old', 'abandoned').status, 0);
        age(b.heavy, STALE_MIN + 1);
        const r = lockCli(b, 'acquire', 'new', 'fresh');
        assert.equal(r.status, 0);
        assert.match(r.stdout, /\[lock\] breaking a lock untouched for 45 min: old abandoned/);
        assert.equal(lockCli(b, 'holds', 'new').status, 0);
    });

    test('a process-mode lease whose process is gone is broken at once', async () => {
        const b = box();
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
        await waitFor('the child', () => !!child.pid);
        assert.equal(
            lockCli(b, 'acquire', 'p', 'process hold', '--mode', 'process', '--pid', String(child.pid)).status,
            0,
        );
        assert.equal(lockCli(b, 'acquire', 'q', 'x', '--no-wait').status, 1, 'held while the process runs');
        child.kill('SIGKILL');
        await finished(child);
        const r = lockCli(b, 'acquire', 'q', 'x', '--no-wait');
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /whose holder is gone \(pid \d+\)/);
    });

    test('a lease handed to another process is held while it runs and broken once it is gone', async () => {
        const b = box();
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
        await waitFor('the child', () => !!child.pid);
        // taken as an e2e run takes it: a lease its taker keeps fresh, which outlives the taker for 45 min
        assert.equal(lockCli(b, 'acquire', 'run', 'e2e run').status, 0);
        const rebind = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { LEASES, rebindLease } from ${JSON.stringify(pathToFileURL(LOCK_TS).href)}; console.log(rebindLease(LEASES.machine.path(), 'run', ${String(child.pid)}), rebindLease(LEASES.machine.path(), 'other', ${String(child.pid)}))`,
            ],
            { env: b.env, encoding: 'utf8' },
        );
        assert.equal(rebind.stdout.trim(), 'true false', rebind.stderr);
        assert.equal(lockCli(b, 'acquire', 'q', 'x', '--no-wait').status, 1, 'held while the child runs');
        child.kill('SIGKILL');
        await finished(child);
        const r = lockCli(b, 'acquire', 'q', 'x', '--no-wait');
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /whose holder is gone \(pid \d+\)/);
    });

    test('a hold whose process is gone keeps nothing busy (busyWith, which tenv down asks)', async () => {
        const b = box();
        const busy = (): string =>
            spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `import { busyWith } from ${JSON.stringify(pathToFileURL(LOCK_TS).href)}; console.log(String(busyWith('emulator')))`,
                ],
                { env: b.env, encoding: 'utf8' },
            ).stdout.trim();
        const hold = (key: string, pid: number): void =>
            assert.equal(
                lockCli(b, 'acquire', key, 'reset', '--lock', 'emulator', '--mode', 'process', '--pid', String(pid))
                    .status,
                0,
            );
        hold('rc-env:live', process.pid);
        assert.match(busy(), /^rc-env:live reset/);
        lockCli(b, 'release', 'rc-env:live', '--lock', 'emulator');
        await deadHold(b, 'rc-env:gone', '--lock', 'emulator');
        assert.equal(busy(), 'null');
    });

    test('an in-process holder killed with SIGKILL frees the machine for the next one in seconds', async () => {
        const b = box();
        const holder = run(process.execPath, [tsWorker(b), b.log, 'victim', '600000'], b.env);
        await waitFor('the victim to enter', () => fs.existsSync(b.log));
        holder.kill('SIGKILL');
        await finished(holder);
        const t0 = Date.now();
        const next = await finished(run(process.execPath, [tsWorker(b), b.log, 'next', '10'], b.env));
        assert.equal(next.code, 0, next.out);
        assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
    });

    test('an acquire whose script was killed while it waited gives up instead of taking the lease', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'holder', 'busy').status, 0);
        const script = write(
            path.join(b.dir, 'orphan.sh'),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
heavy_acquire orphan "killed while waiting"
`,
        );
        // no pipes: the orphaned lock.ts would keep them open
        const child = spawn('bash', [script], { env: b.env, stdio: 'ignore' });
        const room = path.join(b.env.PERF_AB_HOME ?? '', 'locks', 'machine');
        // its waiter's ticket (the holder's own is numbered 0)
        await waitFor(
            'the script in line',
            () => fs.existsSync(room) && fs.readdirSync(room).some(f => !f.startsWith('0000')),
        );
        child.kill('SIGKILL');
        await sleep(1000);
        lockCli(b, 'release', 'holder');
        await sleep(1000);
        assert.equal(lockCli(b, 'owner').stdout.trim(), 'nobody');
        assert.deepEqual(fs.readdirSync(room), [], 'its place in line is gone too');
    });

    test("a breaker's leftover mutex makes waiters poll, not spin", async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'old', 'abandoned').status, 0);
        age(b.heavy, STALE_MIN + 1);
        fs.mkdirSync(`${b.heavy}.break`);
        const waiter = spawn(process.execPath, [LOCK_TS, 'acquire', 'new', 'waiter'], { env: b.env, stdio: 'ignore' });
        await sleep(2000);
        const cpu = spawnSync('ps', ['-o', 'time=', '-p', String(waiter.pid)], { encoding: 'utf8' }).stdout.trim();
        waiter.kill();
        const [min = '0', sec = '0'] = cpu.split(':');
        const seconds = Number(min) * 60 + Number(sec);
        assert.ok(seconds < 0.8, `the waiter used ${cpu} of CPU in 2 s`);
    });

    test('several waiters breaking one stale lease end up one at a time', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'old', 'abandoned').status, 0);
        age(b.heavy, STALE_MIN + 1);
        const outs = await Promise.all(
            ['a', 'b', 'c', 'd', 'e', 'f'].map(id => finished(startWorker(b, 'bash', id, 50))),
        );
        for (const o of outs) assert.equal(o.code, 0, o.out);
        assertExclusive(b.log, ['a', 'b', 'c', 'd', 'e', 'f']);
        assert.equal(outs.filter(o => /\[lock\] breaking/.test(o.out)).length, 1, 'broken exactly once');
    });
});

describe('keepalive', () => {
    test('never creates anything at the path once the lease is gone, and says LOST', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'k', 'kept').status, 0);
        const keeper = run(process.execPath, [LOCK_TS, 'keepalive', 'k', '--parent', String(process.pid)], b.env);
        const done = finished(keeper);
        await sleep(400);
        fs.rmSync(b.heavy, { recursive: true });
        const r = await done;
        assert.equal(r.code, 1);
        assert.match(r.out, /LOST the heavy-work lock: its directory was removed/);
        await sleep(500);
        assert.ok(!fs.existsSync(b.heavy), 'nothing was created at the lock path');
    });

    test('says LOST when another key took the lease', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'k', 'kept').status, 0);
        const keeper = finished(
            run(process.execPath, [LOCK_TS, 'keepalive', 'k', '--parent', String(process.pid)], b.env),
        );
        // the thief's lease is taken beside the path and swapped in with two renames: removing the lease and then
        // taking it with another process would let the keepalive see the path empty in between ("directory removed")
        const side = `${b.heavy}.thief`;
        assert.equal(
            spawnSync(process.execPath, [LOCK_TS, 'acquire', 'thief', 'someone else'], {
                env: { ...b.env, PERF_HEAVY_LOCK: side },
            }).status,
            0,
        );
        await sleep(300);
        fs.renameSync(b.heavy, `${b.heavy}.gone`);
        fs.renameSync(side, b.heavy);
        const r = await keeper;
        assert.equal(r.code, 1);
        assert.match(r.out, /LOST the heavy-work lock: now held by thief/);
        assert.equal(lockCli(b, 'holds', 'thief').status, 0);
    });

    test('refreshes the lease while its parent runs and stops when the parent is killed', async () => {
        const b = box();
        const script = write(
            path.join(b.dir, 'parent.sh'),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
heavy_acquire parent "parent script"
heavy_keepalive parent
echo "$HEAVY_KEEPALIVE_PID" > "$1"
exec sleep 60
`,
        );
        const pidFile = path.join(b.dir, 'keeper.pid');
        const parent = run('bash', [script, pidFile], b.env);
        await waitFor('the keepalive', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
        const keeper = Number(fs.readFileSync(pidFile, 'utf8'));
        age(b.heavy, 10);
        await waitFor('a refresh', () => Date.now() - fs.statSync(b.heavy).mtimeMs < 60000);
        parent.kill('SIGKILL');
        await finished(parent);
        await waitFor('the orphaned keepalive to exit', () => {
            try {
                process.kill(keeper, 0);

                return false;
            } catch {
                return true;
            }
        });
        assert.ok(fs.statSync(b.heavy).isDirectory(), 'the lease itself stays until it goes stale');
    });
});

describe('lock order and inheritance', () => {
    test('waiting for the machine while the same worktree holds the emulator is refused (exit 5)', () => {
        const b = box();
        const env = { ...b.env, WT: '/some/worktree' };
        assert.equal(
            spawnSync(
                process.execPath,
                [LOCK_TS, 'acquire', `tenv:${env.WT}`, 'device', '--lock', 'emulator', '--wt', env.WT],
                { env },
            ).status,
            0,
        );
        assert.equal(lockCli(b, 'acquire', 'other', 'another session building').status, 0);
        const t0 = Date.now();
        const r = spawnSync(process.execPath, [LOCK_TS, 'acquire', 'web:out', 'build', '--wt', env.WT], {
            env,
            encoding: 'utf8',
        });
        assert.equal(r.status, 5, r.stdout + r.stderr);
        assert.match(r.stderr, /cannot wait for "machine" while holding "emulator/);
        assert.ok(Date.now() - t0 < 5000, 'refused at once, not after a wait');
    });

    test("another WORK's emulator hold in the same worktree does not refuse a machine wait", async () => {
        const b = box();
        const env = { ...b.env, WT: '/some/worktree', TENV_EMULATOR_KEY: 'rc:/work/b' };
        assert.equal(
            spawnSync(
                process.execPath,
                [LOCK_TS, 'acquire', 'rc:/work/a', 'other WORK', '--lock', 'emulator', '--wt', env.WT],
                {
                    env,
                },
            ).status,
            0,
        );
        assert.equal(lockCli(b, 'acquire', 'other', 'another session building').status, 0);
        const waiter = finished(run(process.execPath, [LOCK_TS, 'acquire', 'web:out', 'build', '--wt', env.WT], env));
        await sleep(800);
        lockCli(b, 'release', 'other');
        const r = await waiter;
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /waiting \d+s for the heavy-work lock/);
    });

    test("a killed launcher's port hold in the same worktree does not refuse a machine wait", async () => {
        const b = box();
        const wt = '/some/worktree';
        await deadHold(b, `cdp:${wt}`, '--lock', 'cdp');
        assert.equal(lockCli(b, 'acquire', 'other', 'another session building').status, 0);
        const waiter = finished(run(process.execPath, [LOCK_TS, 'acquire', 'web:out', 'build', '--wt', wt], b.env));
        await sleep(800);
        lockCli(b, 'release', 'other');
        const r = await waiter;
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /waiting \d+s for the heavy-work lock/);
    });

    test('in-process: machine after emulator is refused while the machine is busy, allowed while it is free', async () => {
        const b = box();
        const saved = { ...process.env };
        Object.assign(process.env, b.env);
        const { acquire, LockOrderError } = await import(pathToFileURL(LOCK_TS).href);
        try {
            const emu = await acquire('emulator', { label: 'session' });
            const free = await acquire('machine', { label: 'free machine' });
            free.release();
            assert.equal(lockCli(b, 'acquire', 'busy', 'someone building').status, 0);
            await assert.rejects(acquire('machine', { label: 'out of order' }), LockOrderError);
            emu.release();
            lockCli(b, 'release', 'busy');
        } finally {
            for (const k of Object.keys(b.env)) if (!(k in saved)) delete process.env[k];
            Object.assign(process.env, saved);
        }
    });

    test("a child runs inside its parent's hold (PERF_HEAVY_KEY)", async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'ab:parent', 'bundle A/B').status, 0);
        const child = await finished(
            run(process.execPath, [tsWorker(b), b.log, 'child', '10'], { ...b.env, PERF_HEAVY_KEY: 'ab:parent' }),
        );
        assert.equal(child.code, 0, child.out);
        assert.match(fs.readFileSync(b.log, 'utf8'), /enter child/);
        assert.equal(lockCli(b, 'holds', 'ab:parent').status, 0, "the parent's hold is left alone");
    });

    test("a child inside its parent's machine hold is refused a busy checkout lock instead of waiting (exit 5)", async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'ab:parent', 'bundle A/B').status, 0);
        const holder = finished(run(process.execPath, [tsWorker(b), b.log, 'pair', '3000', 'tree-x'], b.env));
        await waitFor(
            'the checkout hold',
            () => fs.existsSync(b.log) && /enter pair/.test(fs.readFileSync(b.log, 'utf8')),
        );
        const t0 = Date.now();
        const r = spawnSync(process.execPath, [LOCK_TS, 'hold', 'tree-x', '--parent', String(process.pid)], {
            env: { ...b.env, PERF_HEAVY_KEY: 'ab:parent' },
            encoding: 'utf8',
        });
        assert.equal(r.status, 5, r.stdout + r.stderr);
        assert.match(r.stderr, /cannot wait for "tree-x" while holding "machine"/);
        assert.ok(Date.now() - t0 < 5000, 'refused at once, not after a wait');
        assert.equal((await holder).code, 0);
    });
});

describe('CDP port 9222', () => {
    test('the port admits one app at a time, bash launchers and in-process explorations alike', async () => {
        const b = box();
        const launcher = write(
            path.join(b.dir, 'launcher.sh'),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
LOG="$1"; ID="$2"; WT="/wt/$ID"
cdp_wait_free "cdp:$WT"
heavy_acquire "web:$ID" "web check $ID" >/dev/null
trap 'heavy_release "web:$ID" >/dev/null; cdp_release "cdp:$WT" >/dev/null' EXIT
cdp_acquire "cdp:$WT" "web check $ID" >/dev/null
echo "enter $ID" >> "$LOG"; sleep 0.4; echo "exit $ID" >> "$LOG"
`,
        );
        const results = await Promise.all([
            finished(run('bash', [launcher, b.log, 'a'], b.env)),
            finished(run('bash', [launcher, b.log, 'b'], b.env)),
            finished(run(process.execPath, [tsWorker(b), b.log, 'explore', '300', 'cdp'], b.env)),
        ]);
        for (const r of results) assert.equal(r.code, 0, r.out);
        assertExclusive(b.log, ['a', 'b', 'explore']);
        assert.equal(lockCli(b, 'owner', '--lock', 'cdp').stdout.trim(), 'nobody', 'freed as each launcher exited');
    });

    test('a launcher that already holds the machine stops on a busy port at once and frees the machine', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'cdp:/wt/other', 'exploration', '--lock', 'cdp').status, 0);
        const launcher = write(
            path.join(b.dir, 'held-launcher.sh'),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
WT=/wt/x
heavy_acquire web:x "build x" >/dev/null
app_locks_take web:x "web check x" tenv:/wt/x cdp:/wt/x
echo "launched"
`,
        );
        const t0 = Date.now();
        const r = await finished(run('bash', [launcher], b.env));
        assert.equal(r.code, 3, r.out);
        assert.match(r.out, /FATAL: CDP port 9222 is held by cdp:\/wt\/other exploration/);
        assert.ok(Date.now() - t0 < 8000, 'stopped at once, not after a wait');
        assert.equal(lockCli(b, 'owner').stdout.trim(), 'nobody', 'the machine is free again');
    });

    test('wait-free returns once the port is free and takes nothing', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'cdp:/wt/a', 'app a', '--lock', 'cdp').status, 0);
        const waiter = run(process.execPath, [LOCK_TS, 'wait-free', 'cdp:/wt/b', '--lock', 'cdp'], b.env);
        let done = false;
        const r = finished(waiter).then(x => ((done = true), x));
        await sleep(600);
        assert.equal(done, false, 'still waiting while app a has the port');
        assert.equal(lockCli(b, 'wait-free', 'cdp:/wt/a', '--lock', 'cdp').status, 0, "its own key's hold is free");
        lockCli(b, 'release', 'cdp:/wt/a', '--lock', 'cdp');
        assert.equal((await r).code, 0);
        assert.equal(lockCli(b, 'owner', '--lock', 'cdp').stdout.trim(), 'nobody');
    });

    test('wait-free lets one already waiting in line for the port go first', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'cdp:/wt/a', 'app a', '--lock', 'cdp').status, 0);
        const explore = finished(run(process.execPath, [tsWorker(b), b.log, 'explore', '300', 'cdp'], b.env));
        const room = path.join(b.env.PERF_AB_HOME ?? '', 'locks', 'cdp');
        await waitFor('the exploration in line', () => fs.existsSync(room) && fs.readdirSync(room).length > 0);
        const launcher = finished(
            run(
                'bash',
                [
                    '-c',
                    `node ${JSON.stringify(LOCK_TS)} wait-free cdp:/wt/b --lock cdp && echo "free b" >> "$1"`,
                    '-',
                    b.log,
                ],
                b.env,
            ),
        );
        await sleep(300);
        lockCli(b, 'release', 'cdp:/wt/a', '--lock', 'cdp');
        for (const r of await Promise.all([explore, launcher])) assert.equal(r.code, 0, r.out);
        assert.deepEqual(fs.readFileSync(b.log, 'utf8').trim().split('\n'), [
            'enter explore',
            'exit explore',
            'free b',
        ]);
    });

    test("waiting for the emulator while this worktree's app holds the port is refused (exit 5)", () => {
        const b = box();
        const wt = '/some/worktree';
        assert.equal(lockCli(b, 'acquire', `cdp:${wt}`, 'web check', '--lock', 'cdp', '--wt', wt).status, 0);
        assert.equal(
            lockCli(b, 'acquire', `tenv:${wt}`, 'device', '--lock', 'emulator', '--wt', wt).status,
            0,
            'no wait while the emulator is free: no refusal',
        );
        lockCli(b, 'release', `tenv:${wt}`, '--lock', 'emulator');
        assert.equal(lockCli(b, 'acquire', 'rc:/work', 'recording', '--lock', 'emulator').status, 0);
        const r = lockCli(b, 'acquire', `tenv:${wt}`, 'device', '--lock', 'emulator', '--wt', wt);
        assert.equal(r.status, 5, r.stdout + r.stderr);
        assert.match(r.stderr, /cannot wait for "emulator" while holding "cdp/);
    });
});

describe('heavy_hold (a script holding the machine to its end)', () => {
    const holdScript = (b: Box, body: string): string =>
        write(
            path.join(b.dir, `hold-${Math.random().toString(36).slice(2, 8)}.sh`),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
heavy_hold "ab:$$" "bundle A/B"
trap 'heavy_keepalive_stop; heavy_release "ab:$$" >/dev/null' EXIT
${body}
`,
        );

    test("its children's machine locks run inside the hold instead of waiting for it", async () => {
        const b = box();
        const script = holdScript(b, `node ${JSON.stringify(tsWorker(b))} ${JSON.stringify(b.log)} boot 10`);
        const t0 = Date.now();
        const r = await finished(run('bash', [script], b.env));
        assert.equal(r.code, 0, r.out);
        assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
        assert.match(fs.readFileSync(b.log, 'utf8'), /enter boot/);
        assert.ok(!fs.existsSync(b.heavy), 'released at the end');
    });

    test('a holder killed with SIGKILL frees the machine at once', async () => {
        const b = box();
        const script = holdScript(b, 'echo held; exec sleep 60');
        const child = run('bash', [script], b.env);
        await waitFor('the hold', () => fs.existsSync(path.join(b.heavy, 'owner')));
        assert.equal(lockCli(b, 'acquire', 'next', 'x', '--no-wait').status, 1);
        child.kill('SIGKILL');
        await finished(child);
        const r = lockCli(b, 'acquire', 'next', 'x', '--no-wait');
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /whose holder is gone/);
    });
});

describe('several sessions at once', () => {
    test('FIFO: waiters get the lock in the order they asked', async () => {
        const b = box();
        assert.equal(lockCli(b, 'acquire', 'first', 'holder').status, 0);
        const children = [];
        for (const id of ['w1', 'w2', 'w3', 'w4']) {
            children.push(finished(startWorker(b, 'bash', id, 30)));
            await sleep(400);
        }
        lockCli(b, 'release', 'first');
        for (const r of await Promise.all(children)) assert.equal(r.code, 0, r.out);
        const order = fs
            .readFileSync(b.log, 'utf8')
            .trim()
            .split('\n')
            .filter(l => l.startsWith('enter'))
            .map(l => l.split(' ')[1]);
        assert.deepEqual(order, ['w1', 'w2', 'w3', 'w4']);
    });

    test('new in-process, bash adapter and legacy bash holders exclude each other', async () => {
        await stress(box(), ['ts', 'bash', 'legacy-bash'], 4);
    });

    test('new in-process, bash adapter and legacy perf-ab queue holders exclude each other', async () => {
        // two old copies started in the same instant can both get in (their own race, unchanged): only that is let pass
        const legacy = (id: string): boolean => id.startsWith('legacy-queue-');
        await stress(box(), ['ts', 'bash', 'legacy-queue'], 4, (x, y) => legacy(x) && legacy(y));
    });

    test('queue-only locks started at once never admit two holders (cold start)', async () => {
        // a ticket is named before it is visible: without the gate, one asking first could get in beside a later one
        for (let round = 0; round < 6; round++) {
            const b = box();
            const ids = Array.from({ length: 8 }, (_, i) => `cold-${i}`);
            const results = await Promise.all(
                ids.map(id => finished(run(process.execPath, [tsWorker(b), b.log, id, '30', 'tree-cold'], b.env))),
            );
            for (const r of results) assert.equal(r.code, 0, r.out);
            assertExclusive(b.log, ids);
        }
    });

    test('the emulator lease excludes in-process holders and bash holders alike', async () => {
        const b = box();
        const ids = ['e0', 'e1', 'e2', 'e3'];
        const bash = write(
            path.join(b.dir, 'emu-worker.sh'),
            `source ${JSON.stringify(path.join(SHARED, 'lib.sh'))}
source ${JSON.stringify(path.join(SHARED, 'heavy-lock.sh'))}
emulator_acquire "rc:$2" "device $2"
echo "enter $2" >> "$1"; sleep 0.1; echo "exit $2" >> "$1"
emulator_release "rc:$2" >/dev/null
`,
        );
        const results = await Promise.all([
            finished(run('bash', [bash, b.log, 'e0'], b.env)),
            finished(run(process.execPath, [tsWorker(b), b.log, 'e1', '100', 'emulator'], b.env)),
            finished(run('bash', [bash, b.log, 'e2'], b.env)),
            finished(run(process.execPath, [tsWorker(b), b.log, 'e3', '100', 'emulator'], b.env)),
        ]);
        for (const r of results) assert.equal(r.code, 0, r.out);
        assertExclusive(b.log, ids);
    });
});
