/**
 * Machine-wide locks shared by every skill, so several sessions running any mix of the skills can share one machine
 * without measuring each other, building into the same tree or wiping the emulator under each other.
 *
 * Two mechanisms, one per kind of hold:
 *
 *   queue lock  $PERF_AB_HOME/locks/<name>/ (default ~/.local/share/suite-perf-ab/locks) with one ticket file per
 *               holder or waiter, named by the time it was requested: the oldest live ticket holds the lock, the rest
 *               wait in that order (FIFO). A ticket is live while its pid runs and its heartbeat (refreshed every
 *               20 s) is younger than 3 min, so a killed process never wedges the queue. For holds inside a process.
 *               A ticket is named before it is written, so a process that asked first can show up just after another
 *               has seen the line empty: the turn is decided under a short mkdir gate (<lock dir>/.gate), and
 *               tickets marked acquiredAt (inside) come first in line whatever their time (older copies decide
 *               without the gate but mark their ticket as soon as they get in).
 *   lease       a directory taken with mkdir (atomic) whose `owner` file names the holder: line 1 the key, line 2
 *               "<label> since HH:MM:SS", line 3 `pid= start= host= mode= wt= since=` (older copies of the bash lock
 *               read lines 1-2 only). The same key takes it again without waiting, so one hold can span several
 *               commands (build → serve → quit). mode=lease is broken once nothing refreshed it for
 *               PERF_HEAVY_STALE_MIN (45) minutes; mode=process as soon as its process is gone. Refreshing only ever
 *               touches a directory this key holds, so it can never create anything at the path, and a non-directory
 *               found there is reported, never removed.
 *
 * The resources, in the order a holder of several takes them:
 *   clone-<name>, tree-<hash>  one build or revision switch per clone or checkout (queue)
 *   machine    one heavy job at a time: production builds, the installs of the measuring pipelines (suite-perf-ab
 *              build.mjs, suite-bundle-ab's clones and checkout mode), timed sessions, load boots, recordings (a
 *              worktree's setup, perf-code-splitting's prepare-worktree.sh, installs without it). The
 *              lease /private/tmp/claude/perf-heavy.lock (PERF_HEAVY_LOCK) is the authority, the `machine` queue its
 *              waiting room; acquire('machine') holds both.
 *   emulator   the trezor-user-env emulator, its bridge and the regtest chains beside it: every wipe, re-seed, chain
 *              reset or container removal, and every session relying on the seeded state. The lease
 *              /private/tmp/claude/tenv-emulator.lock (TENV_EMULATOR_LOCK) with the `emulator` queue as waiting room.
 *   cdp        CDP port 9222, the one the MCPs (chrome-devtools-electron, playwright) and record-changes attach to:
 *              held for an app's whole life by the app it launches (web-e2e.sh serve, desktop-e2e.sh run, open.mjs),
 *              so a second launcher never leaves its agent's MCP on another session's app. The
 *              lease /private/tmp/claude/cdp-9222.lock (CDP_PORT_LOCK), bound to the launcher's process, with the
 *              `cdp` queue as waiting room. Taken last, after the device is up (the desktop app starts its own bridge
 *              when tenv's is not answering yet); wait-free lets a launcher that holds nothing wait for it before
 *              taking the machine, and one that already holds the machine takes it with --no-wait or stops.
 *   others     (tenv-up, …) short mutexes that never wait for anything while held (tenv up pulls its image
 *              before it takes tenv-up)
 * A wait out of that order is refused (LockOrderError) instead of risking two sessions waiting for each other.
 * A child process runs inside its parent's lease when PERF_HEAVY_KEY / TENV_EMULATOR_KEY / CDP_PORT_KEY names the
 * holding key.
 *
 * Clone users: a session, exploration or recording that serves a clone's build registers in
 * <clone>/.perf-ab-users/<pid>.json (with the process's start time: pids are reused); a build that is not cached
 * (shared/builds.ts), builds rm and shared/cleanup.ts refuse the clone while a live one is there. The folder's time is
 * the last registration or release (cleanup.ts ages clones by it).
 *
 * CLI (the bash scripts reach it through shared/heavy-lock.sh):
 *   node lock.ts acquire <key> <label> [--lock machine|emulator|cdp] [--mode lease|process] [--pid N] [--wt DIR]
 *                        [--no-wait]
 *   node lock.ts wait-free <key> [--lock …]   returns once the lease is free (or <key>'s), taking nothing
 *   node lock.ts release <key> [--lock …]      node lock.ts holds <key> [--lock …]      node lock.ts owner [--lock …]
 *   node lock.ts keepalive <key> --parent <pid> [--lock …]
 *   node lock.ts hold <queue name> --parent <pid> [--label TEXT]   holds a queue lock until <pid> exits; prints HELD
 *   node lock.ts clone-user <clone> --pid N [--label TEXT] [--run TEXT] [--drop]   registers <pid> as serving the
 *                        clone's build (--drop: removes it)
 *   node lock.ts status [--json]
 * Exit codes: 0 ok, 1 not held / busy with --no-wait / lost / the --pid process died while waiting, 2 usage,
 * 4 a non-directory blocks the lock path, 5 the wait would break the lock order.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { errorCode, errorMessage } from './errors.ts';
import { tryReadJsonFile } from './parse.ts';
import { noteUse } from './session.ts';

// ------------------------------------------------------------------ environment
export const perfAbHome = (): string =>
    process.env.PERF_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-perf-ab');
/** @deprecated the old name (rig/lib.mjs `home`), kept for callers of rig/locks.mjs */
export const home = perfAbHome;

const exists = (p: string): boolean => fs.existsSync(p);
const rand = (): string => Math.random().toString(36).slice(2, 8);
const hhmmss = (t: number): string => new Date(t).toTimeString().slice(0, 8);
const article = (word: string): string => (/^[aeiou]/.test(word) ? 'an' : 'a');

/** Whether a pid still runs: null without a pid; EPERM means it runs but the sandbox may not signal it. */
export const alive = (pid: number | null | undefined): boolean | null => {
    if (!pid) return null;
    try {
        process.kill(pid, 0);

        return true;
    } catch (e) {
        return errorCode(e) === 'EPERM';
    }
};
/** A process's start time in epoch seconds (ps), or null when ps cannot tell. */
export const startTimeOf = (pid: number): number | null => {
    try {
        const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C' },
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        const t = Date.parse(out);

        return Number.isFinite(t) ? Math.round(t / 1000) : null;
    } catch {
        return null;
    }
};
/** Whether the process that took a hold still runs: the pid, and its start time when recorded (pids are reused). */
const holderRuns = (pid: number | undefined, start: number | undefined): boolean => {
    if (!pid) return true;
    if (alive(pid) === false) return false;
    if (start) {
        const now = startTimeOf(pid);
        if (now !== null && Math.abs(now - start) > 1) return false;
    }

    return true;
};

export class LockBlockedError extends Error {
    readonly exitCode = 4;
}
export class LockOrderError extends Error {
    readonly exitCode = 5;
}
export class LockBusyError extends Error {
    readonly exitCode = 1;
}
/** The process a lease was being taken for died while it waited: taking it now would hold it for nobody. */
export class LockCallerGoneError extends Error {
    readonly exitCode = 1;
}

// ------------------------------------------------------------------ lock order
export type Bridged = 'machine' | 'emulator' | 'cdp';
const isBridged = (name: string): name is Bridged => name === 'machine' || name === 'emulator' || name === 'cdp';
const rankOf = (name: string): number | null => {
    if (name.startsWith('clone-') || name.startsWith('tree-')) return 0;
    if (name === 'machine') return 1;
    if (name === 'emulator') return 2;
    if (name === 'cdp') return 3;

    return null;
};
/** Locks this process holds (name → count), for the order check. */
const heldHere = new Map<string, number>();
const noteHeld = (name: string, delta: 1 | -1): void => {
    const n = (heldHere.get(name) ?? 0) + delta;
    if (n > 0) heldHere.set(name, n);
    else heldHere.delete(name);
};
/** Leases a parent passed down (PERF_HEAVY_KEY, …) that its key still holds: this process runs inside them. */
const inheritedHolds = (): string[] =>
    Object.values(LEASES)
        .filter(spec => {
            const key = process.env[spec.envKey];

            return !!key && leaseHeldBy(spec.path(), key);
        })
        .map(spec => spec.name);
/** The lock this process holds, or runs inside, that `name` must not be waited for under, or null. */
export const outOfOrder = (name: string): string | null => {
    const r = rankOf(name);
    if (r === null) return null;
    for (const h of [...heldHere.keys(), ...inheritedHolds()]) {
        const hr = rankOf(h);
        if (hr !== null && hr > r) return h;
    }

    return null;
};
const orderText = (want: string, holding: string): string =>
    `cannot wait for "${want}" while holding "${holding}": a session holding "${want}" may be waiting for ` +
    `"${holding}". Take the locks in the order clone/tree → machine → emulator → cdp, or release "${holding}" first`;

// ------------------------------------------------------------------ queue locks
const HEARTBEAT_MS = 20000;
const TICKET_STALE_MS = 180000;

export const TicketDataSchema = z.looseObject({
    pid: z.number(),
    kind: z.exactOptional(z.string()),
    run: z.exactOptional(z.string()),
    label: z.exactOptional(z.string()),
    requestedAt: z.exactOptional(z.string()),
    heartbeatAt: z.exactOptional(z.string()),
    acquiredAt: z.exactOptional(z.string()),
    leaseKey: z.exactOptional(z.string()),
});
export type TicketData = z.infer<typeof TicketDataSchema>;
export type Ticket = TicketData & { id: string };

export const CloneUserSchema = z.looseObject({
    pid: z.number(),
    start: z.exactOptional(z.number()),
    since: z.exactOptional(z.string()),
    kind: z.exactOptional(z.string()),
    label: z.exactOptional(z.string()),
    run: z.exactOptional(z.string()),
    work: z.exactOptional(z.string()),
});
export type CloneUser = z.infer<typeof CloneUserSchema>;
export interface CloneUserInfo {
    kind?: string;
    label?: string;
    run?: string;
    work?: string;
    [key: string]: unknown;
}
export interface WaitInfo {
    ahead: number;
    holder: Partial<Ticket> | null;
    waitedMs: number;
}
export interface AcquireOptions {
    onWait?: (w: WaitInfo) => void;
    pollMs?: number;
}
export interface Held {
    name: string;
    waitedMs: number;
    release(): void;
}

export const lockDir = (name: string): string => path.join(perfAbHome(), 'locks', name);
const ticketTime = (id: string): number => Number(id.split('-')[0]);

/** Live tickets of a lock, those inside (acquiredAt) first, then oldest first; dead and frozen tickets are removed. */
export const queue = (name: string): Ticket[] => {
    const dir = lockDir(name);
    if (!exists(dir)) return [];
    const now = Date.now();
    const live: Ticket[] = [];
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
        const file = path.join(dir, f);
        const t = tryReadJsonFile(TicketDataSchema, file);
        // a ticket being written reads as null for an instant: young files are kept
        const young = (() => {
            try {
                return now - fs.statSync(file).mtimeMs < 5000;
            } catch {
                return false;
            }
        })();
        if (!t) {
            if (!young) fs.rmSync(file, { force: true });
            continue;
        }
        const beat = Date.parse(String(t.heartbeatAt || t.requestedAt));
        // a bash hold's ticket counts only while its key still holds the lease (it may have been broken or released)
        const orphan =
            typeof t.leaseKey === 'string' && isBridged(name) && !leaseHeldBy(LEASES[name].path(), t.leaseKey);
        if (orphan || alive(t.pid) === false || (Number.isFinite(beat) && now - beat > TICKET_STALE_MS)) {
            fs.rmSync(file, { force: true });
            continue;
        }
        live.push({ ...t, id: f.slice(0, -5) });
    }

    return live.sort(
        (a, b) =>
            Number(!a.acquiredAt) - Number(!b.acquiredAt) ||
            ticketTime(a.id) - ticketTime(b.id) ||
            a.id.localeCompare(b.id),
    );
};

/** "main-2-A of pr32496-dash (pid 4242) since 16:02" */
export const holderText = (t: Partial<Ticket> | null | undefined): string =>
    t
        ? `${t.label || t.kind || 'a process'}${t.run ? ` of ${t.run}` : ''} (pid ${t.pid}) since ${new Date(String(t.acquiredAt || t.requestedAt)).toTimeString().slice(0, 5)}`
        : 'nobody';

/** A ticket file this process keeps fresh until drop(): a waiter's place in line, or a holder's. */
interface OwnTicket {
    id: string;
    /** Rewrite the ticket (a fresh heartbeat; brings it back after it was removed as stale). */
    write(): void;
    /** Rewrite it marked as inside (acquiredAt), which every waiter respects. */
    markAcquired(): void;
    drop(): void;
}
const ownTicket = (name: string, info: Record<string, unknown>, requestedAt: number): OwnTicket => {
    const dir = lockDir(name);
    fs.mkdirSync(dir, { recursive: true });
    const id = `${String(requestedAt).padStart(15, '0')}-${process.pid}-${rand()}`;
    const file = path.join(dir, `${id}.json`);
    const ticket: Record<string, unknown> = {
        pid: process.pid,
        ...info,
        requestedAt: new Date(requestedAt).toISOString(),
        heartbeatAt: new Date().toISOString(),
    };
    let dropped = false;
    const write = (): void => {
        if (dropped) return;
        ticket.heartbeatAt = new Date().toISOString();
        const tmp = `${file}.${rand()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(ticket));
        fs.renameSync(tmp, file);
    };
    write();
    const beat = setInterval(() => {
        try {
            write();
        } catch {
            // the next poll rewrites it
        }
    }, HEARTBEAT_MS);
    beat.unref();
    const drop = (): void => {
        if (dropped) return;
        dropped = true;
        clearInterval(beat);
        process.off('exit', drop);
        fs.rmSync(file, { force: true });
    };
    process.once('exit', drop);

    return {
        id,
        write,
        markAcquired: () => {
            ticket.acquiredAt ??= new Date().toISOString();
            write();
        },
        drop,
    };
};

const GATE_STALE_MS = 10000;
/**
 * Run a short synchronous step (read the line, mark the ticket) while no other copy of this code does the same for
 * this lock: the gate is a directory taken with mkdir, held for a few milliseconds; one left by a killed process is
 * removed after 10 s.
 */
const gated = async <T>(name: string, fn: () => T): Promise<T> => {
    const gate = path.join(lockDir(name), '.gate');
    for (;;) {
        try {
            fs.mkdirSync(gate);
            break;
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                fs.mkdirSync(lockDir(name), { recursive: true });
                continue;
            }
            if (errorCode(e) !== 'EEXIST') throw e;
            try {
                if (Date.now() - fs.statSync(gate).mtimeMs > GATE_STALE_MS)
                    fs.rmSync(gate, { recursive: true, force: true });
            } catch {
                // released meanwhile
            }
            await sleep(2 + Math.random() * 8);
        }
    }
    try {
        return fn();
    } finally {
        fs.rmSync(gate, { recursive: true, force: true });
    }
};

/**
 * Take a lock, waiting in line. info = { kind, run, label, ... } is shown to the others while they wait.
 * onWait({ ahead, holder, waitedMs }) is called on every poll while waiting. Returns { waitedMs, release() }.
 * `machine` and `emulator` also take their lease (and wait for it), so they exclude the bash scripts' holds too.
 */
export const acquire = async (
    name: string,
    info: Record<string, unknown> = {},
    { onWait, pollMs = 400 }: AcquireOptions = {},
): Promise<Held> => {
    const t0 = Date.now();
    const spec = isBridged(name) ? LEASES[name] : null;
    // a child of the lease's holder (PERF_HEAVY_KEY / TENV_EMULATOR_KEY passed down) runs inside that hold
    const inherited = spec && process.env[spec.envKey];
    if (spec && inherited && leaseHeldBy(spec.path(), inherited)) {
        noteHeld(name, 1);
        let done = false;

        return {
            name,
            waitedMs: 0,
            release() {
                if (done) return;
                done = true;
                noteHeld(name, -1);
            },
        };
    }
    const blocker = outOfOrder(name);
    const ticket = ownTicket(name, info, t0);
    try {
        for (;;) {
            const turn = await gated(name, () => {
                // a bash hold's ticket keeps older copies out; this process checks the lease itself below
                const q = queue(name).filter(t => !isHolderTicket(t));
                const pos = q.findIndex(t => t.id === ticket.id);
                if (pos === 0) ticket.markAcquired();

                return { pos, holder: q[0] ?? null };
            });
            // removed as stale (a long freeze): queue again with the same request time
            if (turn.pos < 0) {
                ticket.write();
                continue;
            }
            if (turn.pos === 0) break;
            if (blocker) throw new LockOrderError(`${orderText(name, blocker)} (held by ${holderText(turn.holder)})`);
            onWait?.({ ahead: turn.pos, holder: turn.holder, waitedMs: Date.now() - t0 });
            await sleep(pollMs);
        }
        let lease: { release(): void } | null = null;
        if (spec) {
            const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
            const label =
                (text(info.label) || text(info.kind) || 'a process') + (text(info.run) ? ` of ${text(info.run)}` : '');
            const key = `${name}:${os.hostname()}:${process.pid}:${rand()}`;
            await acquireLease({
                spec,
                key,
                label,
                mode: 'process',
                pid: process.pid,
                refuse: blocker ? orderText(name, blocker) : null,
                onWait: holder => onWait?.({ ahead: 1, holder, waitedMs: Date.now() - t0 }),
            });
            // the ticket's heartbeat interval keeps the lease fresh too (for older copies, which go by its age)
            const p = spec.path();
            const refresh = setInterval(() => refreshLease(p, key), HEARTBEAT_MS);
            refresh.unref();
            const drop = (): void => {
                clearInterval(refresh);
                process.off('exit', drop);
                releaseLease(p, key);
            };
            process.once('exit', drop);
            lease = { release: drop };
        }
        noteHeld(name, 1);
        let released = false;

        return {
            name,
            waitedMs: Date.now() - t0,
            release() {
                if (released) return;
                released = true;
                noteHeld(name, -1);
                lease?.release();
                ticket.drop();
            },
        };
    } catch (e) {
        ticket.drop();
        throw e;
    }
};

class NotNow extends Error {}
/**
 * A queue lock taken only if nobody holds it or waits for it: the hold, or null at once (a clone the build cache would
 * copy from, or the cleanup remove, while another process builds or removes it). Not for the leases.
 */
export const tryAcquire = async (name: string, info: Record<string, unknown> = {}): Promise<Held | null> => {
    if (isBridged(name)) throw new Error(`tryAcquire is for queue locks, not the ${name} lease`);
    try {
        return await acquire(name, info, {
            onWait: () => {
                throw new NotNow();
            },
        });
    } catch (e) {
        if (e instanceof NotNow) return null;
        throw e;
    }
};

/** acquire, run fn, release — also when fn throws. */
export const withLock = async <T>(
    name: string,
    info: Record<string, unknown>,
    opts: AcquireOptions,
    fn: (h: Held) => Promise<T> | T,
): Promise<T> => {
    const h = await acquire(name, info, opts);
    try {
        return await fn(h);
    } finally {
        h.release();
    }
};

/** Whether the machine slot is switched off for this process (--slot=off or PERF_AB_SLOT=off). */
export const slotOff = (flag?: unknown): boolean =>
    flag === false || flag === 'off' || process.env.PERF_AB_SLOT === 'off';

// ------------------------------------------------------------------ leases
export interface LeaseSpec {
    name: Bridged;
    path: () => string;
    /** the variable a parent passes its key down in */
    envKey: string;
    /** "the heavy-work lock": the bash lock's wording, which other scripts grep */
    what: string;
    /** how [lock] lines name it ("" for the heavy-work lock, whose lines other scripts grep as they were) */
    tag: string;
    /** the key a worktree's own scripts hold it under when no parent passes one down (tenv.sh device, the drivers) */
    worktreeKey?: (wt: string) => string;
}
export const LEASES: Record<Bridged, LeaseSpec> = {
    machine: {
        name: 'machine',
        path: () => process.env.PERF_HEAVY_LOCK || '/private/tmp/claude/perf-heavy.lock',
        envKey: 'PERF_HEAVY_KEY',
        what: 'the heavy-work lock',
        tag: '',
    },
    emulator: {
        name: 'emulator',
        path: () => process.env.TENV_EMULATOR_LOCK || '/private/tmp/claude/tenv-emulator.lock',
        envKey: 'TENV_EMULATOR_KEY',
        what: 'the emulator',
        tag: 'the emulator: ',
        worktreeKey: wt => `tenv:${wt}`,
    },
    cdp: {
        name: 'cdp',
        path: () => process.env.CDP_PORT_LOCK || '/private/tmp/claude/cdp-9222.lock',
        envKey: 'CDP_PORT_KEY',
        what: 'CDP port 9222',
        tag: 'CDP :9222: ',
        worktreeKey: wt => `cdp:${wt}`,
    },
};
export const staleMs = (): number => Number(process.env.PERF_HEAVY_STALE_MIN || 45) * 60000;
const leasePollMs = (): number => Number(process.env.PERF_HEAVY_POLL_MS || 2000);
const KEEPALIVE_MS = (): number => Number(process.env.PERF_HEAVY_KEEPALIVE_MS || HEARTBEAT_MS);

export interface LeaseOwner {
    key: string;
    label: string;
    pid?: number;
    start?: number;
    host?: string;
    mode?: 'lease' | 'process';
    wt?: string;
    since?: number;
}
export type LeaseState =
    | { state: 'free' }
    | { state: 'held'; owner: LeaseOwner | null; mtimeMs: number }
    | { state: 'blocked'; kind: string; size: number; mtimeMs: number };

const parseOwner = (text: string): LeaseOwner | null => {
    const lines = text.split('\n');
    if (!lines[0]) return null;
    const meta: Record<string, string> = {};
    for (const kv of (lines[2] ?? '').split(' ')) {
        const i = kv.indexOf('=');
        if (i > 0) meta[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
    }
    const num = (v: string | undefined): number | undefined =>
        v && Number.isFinite(Number(v)) ? Number(v) : undefined;

    const pid = num(meta.pid);
    const start = num(meta.start);
    const mode = meta.mode === 'process' || meta.mode === 'lease' ? meta.mode : undefined;
    const since = num(meta.since);

    return {
        key: lines[0],
        label: (lines[1] ?? '').replace(/ since \d\d:\d\d:\d\d$/, ''),
        ...(pid !== undefined ? { pid } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(meta.host ? { host: meta.host } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(meta.wt ? { wt: meta.wt } : {}),
        ...(since !== undefined ? { since } : {}),
    };
};
const ownerFileText = (o: LeaseOwner): string => {
    const since = o.since ?? Date.now();
    const meta = { pid: o.pid, start: o.start, host: o.host, mode: o.mode, wt: o.wt, since };
    const line3 = Object.entries(meta)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
        .join(' ');

    return `${o.key}\n${o.label} since ${hhmmss(since)}\n${line3}\n`;
};

/** What is at a lease path: nothing, a held lease (owner null while its owner file is being written), or a blocker. */
export const inspectLease = (p: string): LeaseState => {
    let st: fs.Stats;
    try {
        st = fs.lstatSync(p);
    } catch (e) {
        if (errorCode(e) === 'ENOENT') return { state: 'free' };
        throw e;
    }
    if (!st.isDirectory()) {
        const kind = st.isSymbolicLink()
            ? 'symlink'
            : st.isFile()
              ? st.size
                  ? 'file'
                  : 'empty file'
              : 'non-directory';

        return { state: 'blocked', kind, size: st.size, mtimeMs: st.mtimeMs };
    }
    let owner: LeaseOwner | null = null;
    try {
        owner = parseOwner(fs.readFileSync(path.join(p, 'owner'), 'utf8'));
    } catch {
        // just taken, owner file not written yet
    }

    return { state: 'held', owner, mtimeMs: st.mtimeMs };
};
export const leaseHeldBy = (p: string, key: string): boolean => {
    const s = inspectLease(p);

    return s.state === 'held' && s.owner?.key === key;
};
/** Who holds it, on one line (the bash lock printed its owner file the same way). */
export const ownerText = (s: LeaseState): string => {
    if (s.state === 'free') return 'nobody';
    if (s.state === 'blocked') return `${article(s.kind)} ${s.kind}, not a lock directory`;
    if (!s.owner) return '(a holder writing its owner file)';
    const o = s.owner;

    return `${o.key} ${o.label} since ${hhmmss(o.since ?? s.mtimeMs)}${o.mode === 'process' && o.pid ? ` (pid ${o.pid})` : ''}`;
};
/** A lease holder as a queue ticket, for holderText and onWait callers. */
const holderOf = (s: LeaseState): Partial<Ticket> | null =>
    s.state === 'held'
        ? {
              label: s.owner ? `${s.owner.label} [${s.owner.key}]` : 'a holder',
              kind: 'lease',
              pid: s.owner?.pid ?? 0,
              acquiredAt: new Date(s.owner?.since ?? s.mtimeMs).toISOString(),
          }
        : null;
/** Why a held lease may be broken, or null: its process is gone (mode=process), or nobody refreshed it in time. */
export const staleReason = (s: LeaseState, now = Date.now()): string | null => {
    if (s.state !== 'held') return null;
    const o = s.owner;
    if (o?.mode === 'process' && o.pid && (!o.host || o.host === os.hostname())) {
        return holderRuns(o.pid, o.start) ? null : `whose holder is gone (pid ${o.pid})`;
    }
    if (now - s.mtimeMs > staleMs()) return `untouched for ${Math.round(staleMs() / 60000)} min`;

    return null;
};
const blockedText = (p: string, s: Extract<LeaseState, { state: 'blocked' }>, spec: LeaseSpec): string =>
    `${p} is ${article(s.kind)} ${s.kind} (${s.size} bytes, modified ${new Date(s.mtimeMs).toLocaleString()}), not a lock directory, ` +
    `so nobody can take ${spec.what}. An older copy of the scripts creates one when its keepalive \`touch\` outlives ` +
    `the lock directory. Nothing removes it automatically: look at it (ls -l ${p}; cat ${p}), make sure no old ` +
    `script still touches it, then remove it by hand (rm ${p}).`;

/** mkdir the lease and write its owner file; false when the path already exists. */
export const takeLease = (p: string, owner: LeaseOwner): boolean => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    try {
        fs.mkdirSync(p);
    } catch (e) {
        if (errorCode(e) === 'EEXIST') return false;
        throw e;
    }
    const tmp = path.join(p, `.owner.${process.pid}.${rand()}`);
    fs.writeFileSync(tmp, ownerFileText(owner));
    fs.renameSync(tmp, path.join(p, 'owner'));

    return true;
};
/** Refresh a lease this key holds (its mtime); never creates anything. */
export const refreshLease = (p: string, key: string): 'ok' | 'lost' | 'gone' | 'blocked' => {
    const s = inspectLease(p);
    if (s.state === 'free') return 'gone';
    if (s.state === 'blocked') return 'blocked';
    if (s.owner?.key !== key) return 'lost';
    try {
        const now = new Date();
        fs.lutimesSync(p, now, now);
    } catch (e) {
        if (errorCode(e) === 'ENOENT') return 'gone';
        throw e;
    }

    return 'ok';
};
/**
 * Hand a lease this key holds to another process (process mode): it is held while that process runs, and breakable
 * the moment it is gone. For holds a child serves after its parent may be killed (an e2e run's Playwright runner).
 */
export const rebindLease = (p: string, key: string, pid: number): boolean => {
    const s = inspectLease(p);
    if (s.state !== 'held' || s.owner?.key !== key) return false;
    const tmp = path.join(p, `.owner.${process.pid}.${rand()}`);
    try {
        const start = startTimeOf(pid);
        fs.writeFileSync(
            tmp,
            ownerFileText({
                ...s.owner,
                pid,
                ...(start !== null ? { start } : {}),
                mode: 'process',
                host: os.hostname(),
            }),
        );
        fs.renameSync(tmp, path.join(p, 'owner'));
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        if (errorCode(e) === 'ENOENT') return false;
        throw e;
    }

    return true;
};
/** Rename aside, then delete: the path is free at once, and nobody ever sees a half-deleted lease. */
const removeAside = (p: string): void => {
    const aside = `${p}.gone-${process.pid}-${rand()}`;
    fs.renameSync(p, aside);
    fs.rmSync(aside, { recursive: true, force: true });
};
/** Free a lease if this key holds it. */
export const releaseLease = (p: string, key: string): boolean => {
    if (!leaseHeldBy(p, key)) return false;
    try {
        removeAside(p);
    } catch (e) {
        if (errorCode(e) === 'ENOENT') return false;
        throw e;
    }

    return true;
};
/**
 * Break a stale lease, one breaker at a time (a mkdir mutex beside it): the breaker looks again under the mutex,
 * so two waiters that both saw it stale cannot both break it and end up holding it together. Returns whether the
 * lease was removed; when not (another breaker is at it, or it changed meanwhile) the caller polls again later.
 */
const breakStale = (p: string, seen: LeaseState, reason: string, log: (line: string) => void): boolean => {
    const mutex = `${p}.break`;
    try {
        fs.mkdirSync(mutex);
    } catch (e) {
        if (errorCode(e) !== 'EEXIST') throw e;
        // a breaker killed mid-way leaves its mutex behind
        try {
            if (Date.now() - fs.lstatSync(mutex).mtimeMs > 60000) fs.rmSync(mutex, { recursive: true, force: true });
        } catch {
            // gone meanwhile
        }

        return false;
    }
    let broken = false;
    try {
        const now = inspectLease(p);
        const same =
            now.state === 'held' &&
            seen.state === 'held' &&
            (now.owner?.key ?? null) === (seen.owner?.key ?? null) &&
            staleReason(now) !== null;
        if (same) {
            log(`[lock] breaking a lock ${reason}: ${ownerText(now)}`);
            removeAside(p);
            broken = true;
        }
    } catch (e) {
        if (errorCode(e) !== 'ENOENT') throw e;
    } finally {
        fs.rmSync(mutex, { recursive: true, force: true });
    }

    return broken;
};

export interface LeaseAcquireOptions {
    spec: LeaseSpec;
    key: string;
    label: string;
    mode: 'lease' | 'process';
    pid?: number;
    wt?: string;
    /** false: one try, LockBusyError when someone else holds it */
    wait?: boolean;
    /** a reason not to wait (lock order): LockOrderError when the lease is busy */
    refuse?: string | null;
    /** a queue to wait in first (FIFO with everyone else waiting there); null when the caller already is at its head */
    waitingRoom?: string | null;
    log?: (line: string) => void;
    onWait?: (holder: Partial<Ticket> | null) => void;
}
export interface LeaseResult {
    key: string;
    reentered: boolean;
    waitedMs: number;
}
/** Take a lease, waiting for it: re-enters a hold of the same (or the inherited) key, breaks stale ones. */
export const acquireLease = async (o: LeaseAcquireOptions): Promise<LeaseResult> => {
    const p = o.spec.path();
    const t0 = Date.now();
    const log = o.log ?? ((): void => {});
    const start = o.pid ? startTimeOf(o.pid) : null;
    const owner: LeaseOwner = {
        key: o.key,
        label: o.label,
        ...(o.pid !== undefined ? { pid: o.pid } : {}),
        ...(start !== null ? { start } : {}),
        host: os.hostname(),
        mode: o.mode,
        ...(o.wt !== undefined ? { wt: o.wt } : {}),
    };
    const keys = [o.key, process.env[o.spec.envKey]].filter((k): k is string => !!k);
    let ticket: OwnTicket | null = null;
    let lastSaid = -1;
    const say = (holder: string): void => {
        const waited = Date.now() - t0;
        const bucket = Math.floor(waited / 120000);
        if (bucket === lastSaid) return;
        lastSaid = bucket;
        log(`[lock] waiting ${Math.round(waited / 1000)}s for ${o.spec.what}, held by: ${holder}`);
    };
    try {
        for (;;) {
            // a bash script killed while its `lock.ts acquire` waited leaves this process behind: give up rather than
            // take the lease for a dead pid, which would block everyone until the hold goes stale (45 min)
            if (o.pid && o.pid !== process.pid && alive(o.pid) === false) {
                throw new LockCallerGoneError(`the process it was waiting for (pid ${o.pid}) is gone`);
            }
            const s = inspectLease(p);
            if (s.state === 'blocked') throw new LockBlockedError(blockedText(p, s, o.spec));
            const mine = s.state === 'held' && s.owner && keys.includes(s.owner.key) ? s.owner.key : null;
            if (mine) {
                refreshLease(p, mine);
                if (o.waitingRoom && o.mode === 'lease' && o.pid && s.state === 'held') {
                    writeHolderTicket(
                        o.waitingRoom,
                        mine,
                        s.owner?.since ?? s.mtimeMs,
                        o.pid,
                        s.owner?.label ?? o.label,
                    );
                }
                log(`[lock] ${o.spec.tag}already held for this run`);

                return { key: mine, reentered: true, waitedMs: Date.now() - t0 };
            }
            // FIFO: only the head of the waiting room tries the lease (older bash copies poll it directly)
            if (o.waitingRoom) {
                ticket ??= ownTicket(o.waitingRoom, { kind: 'lease', label: o.label, wt: o.wt }, t0);
                const q = queue(o.waitingRoom).filter(t => !isHolderTicket(t));
                const pos = q.findIndex(t => t.id === ticket?.id);
                if (pos < 0) {
                    ticket.write();
                    continue;
                }
                if (pos > 0) {
                    if (o.refuse) throw new LockOrderError(`${o.refuse} (waiting behind ${holderText(q[0])})`);
                    if (o.wait === false) throw new LockBusyError(`${o.spec.what} is busy: ${holderText(q[0])}`);
                    say(holderText(q[0]));
                    o.onWait?.(q[0] ?? null);
                    await sleep(400);
                    continue;
                }
            }
            if (s.state === 'free') {
                owner.since = Date.now();
                if (takeLease(p, owner)) {
                    if (o.waitingRoom && o.mode === 'lease' && o.pid) {
                        writeHolderTicket(o.waitingRoom, o.key, owner.since, o.pid, o.label);
                    }
                    log(`[lock] ${o.spec.tag}acquired after ${Math.round((Date.now() - t0) / 1000)}s`);

                    return { key: o.key, reentered: false, waitedMs: Date.now() - t0 };
                }
                continue;
            }
            const reason = staleReason(s);
            if (reason) {
                // without the sleep, a mutex left by a breaker killed mid-way would spin this loop (and `ps`) for 60 s
                if (!breakStale(p, s, reason, log)) await sleep(leasePollMs());
                continue;
            }
            if (o.refuse) throw new LockOrderError(`${o.refuse} (${o.spec.what} is held by: ${ownerText(s)})`);
            if (o.wait === false) throw new LockBusyError(`${o.spec.what} is held by: ${ownerText(s)}`);
            say(ownerText(s));
            o.onWait?.(holderOf(s));
            await sleep(leasePollMs());
        }
    } finally {
        ticket?.drop();
    }
};

/**
 * A bash hold's ticket in its waiting room, so older copies that only know the queue see the resource as busy while
 * the holding script runs: numbered 0 so it sorts before every waiter (whoever holds the lease is first in line),
 * bound to the script's pid, refreshed by the keepalive, removed on release. One file per key (`-h<hash>` suffix).
 */
const isHolderTicket = (t: TicketData): boolean => typeof t.leaseKey === 'string';
const keyTag = (key: string): string => `h${createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
export const writeHolderTicket = (room: string, key: string, since: number, pid: number, label: string): void => {
    const dir = lockDir(room);
    fs.mkdirSync(dir, { recursive: true });
    const tag = keyTag(key);
    const file = path.join(dir, `${'0'.repeat(15)}-${pid}-${tag}.json`);
    const now = new Date().toISOString();
    const body: TicketData = {
        pid,
        kind: 'lease',
        leaseKey: key,
        label,
        requestedAt: new Date(since).toISOString(),
        acquiredAt: new Date(since).toISOString(),
        heartbeatAt: now,
    };
    const tmp = `${file}.${rand()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body));
    fs.renameSync(tmp, file);
};
export const dropHolderTickets = (room: string, key: string): void => {
    const dir = lockDir(room);
    if (!exists(dir)) return;
    const suffix = `-${keyTag(key)}.json`;
    for (const f of fs.readdirSync(dir)) if (f.endsWith(suffix)) fs.rmSync(path.join(dir, f), { force: true });
};

/**
 * Keep a lease fresh while `parentPid` runs (a bash script's hold across a long command), with its holder ticket.
 * Never creates anything at the lease path: when the lease is gone or taken by another key it says LOST and returns 1.
 */
export const keepLease = async (
    spec: LeaseSpec,
    key: string,
    parentPid: number,
    log: (line: string) => void,
): Promise<number> => {
    const p = spec.path();
    let last = 0;
    while (alive(parentPid) !== false) {
        if (Date.now() - last >= KEEPALIVE_MS()) {
            const r = refreshLease(p, key);
            const now = inspectLease(p);
            if (r !== 'ok') {
                dropHolderTickets(spec.name, key);
                log(
                    `[lock] LOST ${spec.what}: ${r === 'lost' ? `now held by ${ownerText(now)}` : r === 'gone' ? 'its directory was removed' : `${p} is no longer a directory`}`,
                );

                return 1;
            }
            if (now.state === 'held') {
                writeHolderTicket(spec.name, key, now.owner?.since ?? now.mtimeMs, parentPid, now.owner?.label ?? key);
            }
            last = Date.now();
        }
        await sleep(500);
    }

    return 0;
};

// ------------------------------------------------------------------ status
export interface LockStatus {
    leases: Record<Bridged, { path: string; state: LeaseState; holder: string; stale: string | null }>;
    queues: Record<string, Ticket[]>;
}
export const lockStatus = (): LockStatus => {
    const leaseEntry = (name: Bridged): LockStatus['leases'][Bridged] => {
        const spec = LEASES[name];
        const s = inspectLease(spec.path());

        return { path: spec.path(), state: s, holder: ownerText(s), stale: staleReason(s) };
    };
    const leases: LockStatus['leases'] = {
        machine: leaseEntry('machine'),
        emulator: leaseEntry('emulator'),
        cdp: leaseEntry('cdp'),
    };
    const queues: Record<string, Ticket[]> = {};
    const root = path.join(perfAbHome(), 'locks');
    if (exists(root)) {
        for (const name of fs.readdirSync(root).sort()) {
            const q = queue(name);
            if (q.length) queues[name] = q;
        }
    }

    return { leases, queues };
};
/** Who keeps a bridged resource busy: the lease holder, else the head of its queue; null when free. */
export const busyWith = (name: Bridged): string | null => {
    const s = inspectLease(LEASES[name].path());
    // a hold whose holder is gone (a command that exited without releasing it) or that went stale is nobody's
    if (s.state !== 'free' && !staleReason(s)) return ownerText(s);
    const head = queue(name)[0];

    return head ? holderText(head) : null;
};
/**
 * A bridged resource's queue as its users see it: a lease held with no ticket right now (a bash script's hold between
 * its commands) is shown first, as the holder it is.
 */
export const bridgedQueue = (name: Bridged): Ticket[] => {
    const q = queue(name);
    const s = inspectLease(LEASES[name].path());
    if (s.state !== 'held') return q;
    const o = s.owner;
    const ticketed = q.some(t => (o && t.leaseKey === o.key) || (o?.mode === 'process' && t.pid === o.pid));
    const holder = holderOf(s);

    return ticketed || !holder ? q : [{ ...holder, id: `${'0'.repeat(15)}-lease`, pid: holder.pid ?? 0 }, ...q];
};

// ------------------------------------------------------------------ clone users
/** The clone a build path lives in ($PERF_AB_HOME/clones/<name>/…), or null. */
export const cloneOf = (p: string | null | undefined): string | null => {
    if (!p) return null;
    const root = path.join(perfAbHome(), 'clones') + path.sep;
    const abs = path.resolve(p);
    if (!abs.startsWith(root)) return null;

    return path.join(root, abs.slice(root.length).split(path.sep)[0] ?? '');
};
const usersDir = (clone: string): string => path.join(clone, '.perf-ab-users');
/** Registers `pid` as serving a clone's build, with its start time (a reused pid is nobody's). */
export const markCloneUser = (clone: string, pid: number, info: CloneUserInfo = {}): void => {
    fs.mkdirSync(usersDir(clone), { recursive: true });
    const start = startTimeOf(pid);
    fs.writeFileSync(
        path.join(usersDir(clone), `${pid}.json`),
        JSON.stringify({ pid, ...(start !== null ? { start } : {}), since: new Date().toISOString(), ...info }),
    );
    noteUse(clone);
};
export const unmarkCloneUser = (clone: string, pid: number): void => {
    fs.rmSync(path.join(usersDir(clone), `${pid}.json`), { force: true });
    noteUse(clone);
};
/** Register this process as serving a clone's build; returns release(). */
export const useClone = (clone: string | null | undefined, info: CloneUserInfo = {}): (() => void) => {
    if (!clone) return () => {};
    markCloneUser(clone, process.pid, info);
    const drop = (): void => unmarkCloneUser(clone, process.pid);
    process.once('exit', drop);

    return () => {
        process.off('exit', drop);
        drop();
    };
};
/** Live processes serving a clone's build (dead entries are removed). */
export const cloneUsers = (clone: string | null | undefined): CloneUser[] => {
    const dir = clone && usersDir(clone);
    if (!dir || !exists(dir)) return [];
    const { atime, mtime } = fs.statSync(dir);
    let purged = false;
    const out: CloneUser[] = [];
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
        const u = tryReadJsonFile(CloneUserSchema, path.join(dir, f));
        if (u?.pid === process.pid) continue;
        if (!u || !holderRuns(u.pid, u.start)) {
            fs.rmSync(path.join(dir, f), { force: true });
            purged = true;
            continue;
        }
        out.push(u);
    }
    // removing a dead entry is no use of the clone: the folder keeps the time of the last registration or release
    if (purged) fs.utimesSync(dir, atime, mtime);

    return out;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: node lock.ts <command> … (see the header of shared/lock.ts)
  acquire <key> <label> [--lock machine|emulator|cdp] [--mode lease|process] [--pid N] [--wt DIR] [--no-wait]
  wait-free <key> [--lock …]
  release <key> [--lock …]   holds <key> [--lock …]   owner [--lock …]
  keepalive <key> --parent <pid> [--lock …]
  hold <queue name> --parent <pid> [--label TEXT]
  clone-user <clone> --pid N [--label TEXT] [--run TEXT] [--drop]
  status [--json]`;

/**
 * A lease taken after `name` in the lock order that this session holds: waiting for `name` under it would break the
 * order (the emulator while this worktree's app holds the CDP port, the machine while this session holds the
 * emulator). "This session" is the key it passes down (TENV_EMULATOR_KEY, CDP_PORT_KEY) or the one its worktree's
 * scripts take (tenv:<worktree>, cdp:<worktree>).
 */
const sameTreeAbove = (name: Bridged, wt: string | undefined): string | null => {
    const r = rankOf(name) ?? 0;
    for (const spec of Object.values(LEASES)) {
        if ((rankOf(spec.name) ?? 0) <= r) continue;
        const s = inspectLease(spec.path());
        // a hold whose holder is gone (a launcher killed before its trap ran) or that went stale is nobody's
        if (s.state !== 'held' || !s.owner || staleReason(s)) continue;
        const mine = [process.env[spec.envKey], wt && spec.worktreeKey ? spec.worktreeKey(wt) : undefined];
        if (mine.includes(s.owner.key)) return spec.name;
    }

    return null;
};

/**
 * Wait, taking nothing, until a lease is held by `key`, or is free (or stale) with nobody in its waiting room: a
 * launcher's wait before the machine lock. One already waiting in line (open.mjs for the port) gets it first; returning
 * before it does would only have the launcher take the machine and then lose the port to it.
 */
export const waitFree = async (spec: LeaseSpec, key: string, log: (line: string) => void): Promise<void> => {
    const keys = [key, process.env[spec.envKey]].filter(Boolean);
    const t0 = Date.now();
    let lastSaid = -1;
    for (;;) {
        const s = inspectLease(spec.path());
        if (s.state === 'blocked') throw new LockBlockedError(blockedText(spec.path(), s, spec));
        if (s.state === 'held' && s.owner && keys.includes(s.owner.key)) return;
        const free = s.state !== 'held' || staleReason(s) !== null;
        const waiting = queue(spec.name).find(t => !isHolderTicket(t));
        if (free && !waiting) return;
        const bucket = Math.floor((Date.now() - t0) / 120000);
        if (bucket !== lastSaid) {
            lastSaid = bucket;
            log(
                `[lock] waiting ${Math.round((Date.now() - t0) / 1000)}s for ${spec.what}, ${free ? `first in line: ${holderText(waiting)}` : `held by: ${ownerText(s)}`}`,
            );
        }
        await sleep(leasePollMs());
    }
};

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                lock: { type: 'string', default: 'machine' },
                mode: { type: 'string', default: 'lease' },
                pid: { type: 'string' },
                wt: { type: 'string' },
                parent: { type: 'string' },
                label: { type: 'string' },
                run: { type: 'string' },
                drop: { type: 'boolean', default: false },
                'no-wait': { type: 'boolean', default: false },
                json: { type: 'boolean', default: false },
                help: { type: 'boolean', short: 'h', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg1, arg2],
    } = parsed;
    if (o.help || !cmd) {
        console.log(USAGE);

        return cmd ? 0 : 2;
    }
    const lockName = o.lock;
    if (!isBridged(lockName)) {
        console.error(`--lock is machine, emulator or cdp, not ${lockName}`);

        return 2;
    }
    const spec = LEASES[lockName];
    const p = spec.path();
    const log = (line: string): void => console.log(line);
    try {
        switch (cmd) {
            case 'clone-user': {
                const pid = Number(o.pid);
                if (!arg1 || !Number.isInteger(pid) || pid <= 0) break;
                if (o.drop) unmarkCloneUser(arg1, pid);
                else
                    markCloneUser(arg1, pid, {
                        kind: 'record',
                        ...(o.label !== undefined ? { label: o.label } : {}),
                        ...(o.run !== undefined ? { run: o.run } : {}),
                    });

                return 0;
            }
            case 'acquire': {
                if (!arg1 || !arg2) break;
                const mode = o.mode === 'process' ? 'process' : 'lease';
                const above = sameTreeAbove(lockName, o.wt);
                await acquireLease({
                    spec,
                    key: arg1,
                    label: arg2,
                    mode,
                    pid: o.pid ? Number(o.pid) : process.ppid,
                    ...(o.wt !== undefined ? { wt: o.wt } : {}),
                    wait: !o['no-wait'],
                    refuse: above ? orderText(lockName, `${above} (held by this session)`) : null,
                    waitingRoom: lockName,
                    log,
                });

                return 0;
            }
            case 'wait-free':
                if (!arg1) break;
                await waitFree(spec, arg1, log);

                return 0;
            case 'release':
                if (!arg1) break;
                dropHolderTickets(lockName, arg1);
                if (releaseLease(p, arg1)) log(`[lock] ${spec.tag}released`);

                return 0;
            case 'holds':
                if (!arg1) break;

                return leaseHeldBy(p, arg1) ? 0 : 1;
            case 'owner':
                log(ownerText(inspectLease(p)));

                return 0;
            case 'keepalive':
                if (!arg1 || !o.parent) break;

                return await keepLease(spec, arg1, Number(o.parent), log);
            case 'hold': {
                if (!arg1 || !o.parent) break;
                const parent = Number(o.parent);
                const h = await acquire(arg1, { kind: 'hold', label: o.label ?? arg1 }, {});
                log('HELD');
                while (alive(parent) !== false) await sleep(500);
                h.release();

                return 0;
            }
            case 'status': {
                const st = lockStatus();
                if (o.json) {
                    log(JSON.stringify(st, null, 1));

                    return 0;
                }
                for (const [name, l] of Object.entries(st.leases))
                    log(`${name}: ${l.holder}${l.stale ? ` — stale (${l.stale})` : ''}  [${l.path}]`);
                for (const [name, q] of Object.entries(st.queues))
                    log(`queue ${name}: ${q.map((t, i) => `${i ? 'waiting' : 'head'} ${holderText(t)}`).join('; ')}`);

                return 0;
            }
            default:
                console.error(`unknown command ${cmd}\n${USAGE}`);

                return 2;
        }
    } catch (e) {
        if (e instanceof LockCallerGoneError) {
            console.error(`[lock] GAVE UP: ${e.message}`);

            return e.exitCode;
        }
        if (e instanceof LockBlockedError || e instanceof LockOrderError || e instanceof LockBusyError) {
            console.error(`[lock] ${e instanceof LockBusyError ? 'BUSY' : 'FATAL'}: ${e.message}`);

            return e.exitCode;
        }
        throw e;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
