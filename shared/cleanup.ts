/**
 * Disk housekeeping for the shared home ($PERF_AB_HOME, ~/.local/share/suite-perf-ab), one implementation for every
 * skill (suite-perf-ab's rig/cleanup.mjs is a wrapper). Every skill writes there: suite-env, record-changes,
 * suite-bundle-ab, suite-e2e, pr-deliver and the rig build into `clones/`, the rig keeps `runs/`, `apps/`, `profiles/`.
 *
 * The rule (decided 2026-12-12, docs/plans/boot-ab-skill-fixes.md phase 7): runs stay, clones are cache.
 *   runs/       never removed: the history of every measurement. The only exception is a checkout hidden in a run
 *               (a folder with its own .git, e.g. a script's `cp -cR` of a clone), a copy no build reuses (below).
 *   KEEP        a file `runs/<id>/KEEP` protects the run's apps/ and profiles/ folders, the clones it names and the
 *               checkouts hidden in it (`--keep=<id>` writes one).
 *   clones/     removed unless one of these holds (in this order; the first one named is the reason shown):
 *                 in use: an app serves it (.perf-ab-users), a build or copy holds its `clone-<name>` lock
 *                 a KEEP run names it
 *                 a run active within a day names it (or a live one: an open-*.json, a plan or build running, the
 *                   holder of the machine or emulator lease)
 *                 it was used within a day: built, fingerprinted or served an app
 *                 its branch is alive: its commit (a replay's or variant's head) is the head of an open PR, or the
 *                   tip of a branch on origin that has no closed or merged PR at that tip (develop's tip counts as
 *                   alive until develop moves; a closed PR's branch left on origin does not)
 *                 the branch state is unknown (gh or the network failed): unknown means keep
 *   copies no build reuses (checkouts hidden in runs, suite-bundle-ab's clones from before the shared cache): the
 *               clone rule up to the use within a day (age from their newest file), then kept only for work found
 *               nowhere else: uncommitted changes, another repository, or a commit any of their refs or reflogs
 *               reaches (stashes too) that neither a remote branch nor the main checkout has (variants live in the
 *               main checkout), GitHub does not have, and that is no replay of a commit on a remote branch (the same
 *               change, author, author time and subject). Their branch keeps nothing: a live branch's commits are on
 *               origin.
 *   apps/, profiles/  desktop user-data and browser profile folders (`<run>-…`): removed when unused for a day, not
 *               in use (a live process has the folder on its command line, or its run is live) and their run has no
 *               KEEP.
 *   yarn-global/store, and ~/.local/share/yarn-worktrees/global/store ($YARN_WORKTREES_HOME)
 *               yarn's hardlinks stores, which every clone's (shared/builds.ts) and every linked worktree's or
 *               checkout's (worktree.ts worktreesHome) node_modules files link to: a content file nothing links (link
 *               count 1) and whose links did not change for a day goes, under the machine lease taken without waiting;
 *               packages' indexes stay. A clone or worktree removed now frees its store files a day later.
 *   never       yarn-cache, the rest of yarn-global and of yarn-worktrees, timings.json, machine.json, bin/, locks/,
 *               and runs/ apart from hidden checkouts.
 *   suite-bundle-ab ($BUNDLE_AB_HOME, ~/.local/share/suite-bundle-ab): its runs stay too, a run's scratch (load/apps,
 *               load/profiles, load/brcache, babel-cache) follows the apps/ rule (KEEP in the run protects it), its
 *               clones/ are copies no build reuses (above); electron/ and logs/ stay.
 * A session's share (--session, at the end of a task): the clones it made, kept only while in use, named by a KEEP or
 *   live run, used within a day by another session or a process with no session id (shared/session.ts records it as
 *   `-`), used after the session's last use by something that recorded no use, named by a run active within a day that
 *   another session used within a day (or that records no use), or at develop's tip (the base other sessions start
 *   from); asked again under the clone's lock before it goes. The app and profile
 *   folders of the runs it used and their suite-bundle-ab scratch go unless KEEP, a use or another session keeps them.
 *   Its runs stay (outside its total); a clone another session made, and a folder made before the session used its
 *   run, are left to the rule above.
 * Every removal goes to $PERF_AB_HOME/cleanup.log: time, kind, path, the free space it gave back, the reason.
 *
 * CLI:
 *   node cleanup.ts [--du]                        list: clones with their recorded real cost (--du: du's apparent size,
 *                                                 slow, and it counts blocks a clone shares again), runs, folders, locks
 *   node cleanup.ts --auto [--yes] [--repo DIR]   the rule: lists what it would remove and why; --yes removes it
 *   node cleanup.ts --session [--session-id ID] [--yes]   what this agent session added (shared/session.ts): its total,
 *                                                 and per clone, run and folder whether it goes and why; --yes removes
 *                                                 what goes. A skill's final step shows it and suggests the removal
 *   node cleanup.ts --keep=<run> [--reason TEXT]  write runs/<run>/KEEP (suite-perf-ab's run, else suite-bundle-ab's)
 *   node cleanup.ts --clone=<name> [--run=<id>] [--force]       remove one clone
 *   node cleanup.ts --clones --older-than=<days> [--run=<id>] [--force]   remove clones unused for that long
 *   node cleanup.ts --apps                        remove the desktop user-data folders nobody uses
 *   node cleanup.ts --refs [--repo DIR]           drop the refs/perf-ab/* revs.mjs fetched into the checkout
 * --clone and --clones keep a clone another run pins, or the tip of a local branch other local branches are based on,
 * unless --force: the next run on that base would rebuild it. Exit codes: 0 ok, 1 failed, 2 usage.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type BuildRecord, cloneCost, gib, hardlinksStore, readRecord, repoOf, variantRef } from './builds.ts';
import { errorMessage } from './errors.ts';
import {
    type CloneUser,
    LEASES,
    LockBusyError,
    type Ticket,
    acquireLease,
    alive,
    cloneUsers,
    holderText,
    inspectLease,
    perfAbHome,
    queue,
    releaseLease,
    staleReason,
    tryAcquire,
} from './lock.ts';
import { tryReadJsonFile } from './parse.ts';
import { ANONYMOUS, SESSION_ENV, type SessionUses, sessionId, usesOf } from './session.ts';
import { mainCheckout, worktreesYarnGlobal } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
/** The path with links resolved (macOS /tmp is /private/tmp), or as given when it does not exist. */
const realPath = (p: string): string => {
    try {
        return fs.realpathSync(p);
    } catch {
        return path.resolve(p);
    }
};
export const DAY_MS = 86400000;
const RIG = path.join(import.meta.dirname, '..', 'skills', 'suite-perf-ab');
/** suite-perf-ab's build profiles by the shared cache's name for them (rig/lib.mjs PROFILES). */
const RIG_PROFILES: Record<string, string> = { release: 'release', preview: 'plain' };

// ------------------------------------------------------------------ the decisions (pure)
export type BranchState = { state: 'alive' | 'dead' | 'unknown'; why: string };
export interface Decision {
    keep: boolean;
    why: string;
}
export interface CloneFacts {
    lastUsedMs: number;
    /** who uses it now, or null */
    inUse: string | null;
    /** KEEP runs that name it (or, for a hidden checkout, its own KEEP run) */
    keptBy: string[];
    /** runs active within a day, or live, that name it */
    namedByActive: string[];
    /** asked only when nothing cheaper keeps the clone (it may call gh) */
    branch: () => BranchState;
    /**
     * Set for a copy no build reuses (a checkout hidden in a run, a suite-bundle-ab clone from before the shared
     * cache): what it holds that exists nowhere else (uncommitted changes, commits only it has, another repository),
     * or null. Such a copy is kept for that alone, not for its branch: a live branch's commits are on origin already.
     */
    unique?: () => string | null;
}
const ago = (ms: number): string => (ms < DAY_MS ? `${(ms / 3600000).toFixed(1)} h` : `${(ms / DAY_MS).toFixed(1)} d`);
/** The clone rule; a copy no build reuses follows it too, with its own work in place of its branch. */
export const decideClone = (f: CloneFacts, now: number): Decision => {
    if (f.inUse) return { keep: true, why: `in use: ${f.inUse}` };
    if (f.keptBy.length) return { keep: true, why: `KEEP in ${f.keptBy.join(', ')}` };
    if (f.namedByActive.length)
        return { keep: true, why: `named by ${f.namedByActive.join(', ')}, active within a day` };
    const age = now - f.lastUsedMs;
    if (age < DAY_MS) return { keep: true, why: `used ${ago(age)} ago` };
    if (f.unique) {
        const u = f.unique();

        return u
            ? { keep: true, why: `kept: ${u}` }
            : { keep: false, why: `last used ${ago(age)} ago; nothing in it exists only here` };
    }
    const b = f.branch();
    if (b.state === 'alive') return { keep: true, why: b.why };
    if (b.state === 'unknown') return { keep: true, why: `branch state unknown (${b.why}): kept` };

    return { keep: false, why: `last used ${ago(age)} ago; ${b.why}` };
};
export interface FolderFacts {
    lastUsedMs: number;
    inUse: string | null;
    /** the KEEP run it belongs to, or null */
    keptBy: string | null;
}
/** apps/ and profiles/ folders. */
export const decideFolder = (f: FolderFacts, now: number): Decision => {
    if (f.keptBy) return { keep: true, why: `KEEP in ${f.keptBy}` };
    if (f.inUse) return { keep: true, why: `in use: ${f.inUse}` };
    const age = now - f.lastUsedMs;

    return age < DAY_MS ? { keep: true, why: `used ${ago(age)} ago` } : { keep: false, why: `unused for ${ago(age)}` };
};

/** What origin knows: branch tips, the open PRs' heads, and the PRs of a branch (null: the query failed). */
export interface Remote {
    /** commit → branches on origin whose tip it is; null when ls-remote failed */
    tips: Map<string, string[]> | null;
    /** commit → open PR numbers whose head it is; null when gh failed */
    openHeads: Map<string, number[]> | null;
    prsOf: (branch: string) => { number: number; state: string; headRefOid: string }[] | null;
    /** whether GitHub has the commit (a PR head force-pushed since included); null when gh failed */
    onGitHub: OnGitHub;
}
export type OnGitHub = (sha: string) => boolean | null;
/**
 * Whether a commit's branch is alive: the head of an open PR (a fork's too), or the tip of a branch on origin with no
 * closed or merged PR at that very tip. PR state comes before the branch: closed PRs often leave their branch on origin.
 */
export const branchState = (head: string | null, remote: Remote): BranchState => {
    if (!head) return { state: 'unknown', why: 'no commit' };
    const open = remote.openHeads?.get(head);
    if (open?.length) return { state: 'alive', why: `head of open PR ${open.map(n => `#${n}`).join(', ')}` };
    if (!remote.tips) return { state: 'unknown', why: 'origin unreachable' };
    const branches = remote.tips.get(head) ?? [];
    if (!branches.length) {
        // a fork's PR head is no branch on origin: without the open PRs it cannot be told from a dead commit
        return remote.openHeads
            ? { state: 'dead', why: `${head.slice(0, 10)} is no branch tip on origin and no open PR's head` }
            : { state: 'unknown', why: 'the open PRs could not be listed' };
    }
    const dead: string[] = [];
    for (const b of branches) {
        const prs = remote.prsOf(b);
        if (!prs) return { state: 'unknown', why: `the PRs of ${b} could not be listed` };
        const here = prs.filter(p => p.headRefOid === head);
        if (here.some(p => p.state === 'OPEN')) return { state: 'alive', why: `tip of ${b}, its PR is open` };
        if (!here.length) return { state: 'alive', why: `tip of ${b} on origin (no PR at this tip)` };
        dead.push(`${b} (PR ${here.map(p => `#${p.number} ${p.state.toLowerCase()}`).join(', ')})`);
    }

    return { state: 'dead', why: `tip of ${dead.join(', ')}` };
};

// ------------------------------------------------------------------ facts
const home = (): string => perfAbHome();
const ls = (d: string): string[] =>
    exists(d)
        ? fs
              .readdirSync(d)
              .filter(n => !n.startsWith('.'))
              .map(n => path.join(d, n))
        : [];
const RunSideSchema = z.object({
    clone: z.exactOptional(z.string()),
    web: z.exactOptional(z.string()),
    desktop: z.exactOptional(z.string()),
    sha: z.exactOptional(z.string()),
    rev: z.exactOptional(z.string()),
    profile: z.exactOptional(z.string()),
    patch: z.exactOptional(z.string()),
    variant: z.exactOptional(z.string()),
});
const RunJsonSchema = z.object({
    build: z.exactOptional(z.object({ profile: z.exactOptional(z.string()) })),
    sides: z.exactOptional(z.record(z.string(), RunSideSchema)),
    bridgePort: z.exactOptional(z.union([z.number(), z.string()])),
});
type RunJson = z.infer<typeof RunJsonSchema>;
const OpenSessionSchema = z.object({ pid: z.exactOptional(z.number()) });
const StatusFileSchema = z.object({ state: z.exactOptional(z.string()), pid: z.exactOptional(z.number()) });
const PerfAbBuildSchema = z.object({ sha: z.exactOptional(z.string()), buildSha: z.exactOptional(z.string()) });
const GhOpenPrListSchema = z.array(z.object({ number: z.number(), headRefOid: z.string() }));
const GhBranchPrListSchema = z.array(z.object({ number: z.number(), state: z.string(), headRefOid: z.string() }));
const mtime = (p: string): number | null => {
    try {
        return fs.lstatSync(p).mtimeMs;
    } catch {
        return null;
    }
};
const newest = (paths: string[]): number => Math.max(0, ...paths.map(mtime).filter((t): t is number => t !== null));
/** The newest mtime under a folder, `depth` levels down (Infinity: all), node_modules and .git/objects skipped. */
const newestUnder = (dir: string, depth: number): number => {
    let best = mtime(dir) ?? 0;
    const walk = (d: string, left: number): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.name === 'node_modules' || (e.name === 'objects' && path.basename(d) === '.git')) continue;
            const p = path.join(d, e.name);
            best = Math.max(best, mtime(p) ?? 0);
            if (e.isDirectory() && left > 1) walk(p, left - 1);
        }
    };
    walk(dir, depth);

    return best;
};
const du = (p: string): number | null => {
    const r = spawnSync('du', ['-sk', p], { encoding: 'utf8' });

    return r.status === 0 ? Number(r.stdout.split(/\s+/)[0]) * 1024 : null;
};
const freeBytes = (p: string): number => {
    const { bavail, bsize } = fs.statfsSync(p);

    return bavail * bsize;
};
const gitIn = (cwd: string, args: string[], timeout = 30000): string | null => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', timeout });

    return r.status === 0 ? r.stdout.trim() : null;
};
/** Command lines of every process, for "is a folder in use" (a desktop app's --user-data-dir, a browser profile). */
const commandLines = (): string[] => {
    const r = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 1 << 26 });

    return r.status === 0 ? r.stdout.split('\n') : [];
};
const usedOnCommandLine = (dir: string, lines: string[]): boolean =>
    lines.some(l => l.includes(`${dir}/`) || l.includes(`${dir} `) || l.endsWith(dir) || l.includes(`${dir}"`));

export interface RunInfo {
    id: string;
    dir: string;
    keep: boolean;
    lastActiveMs: number;
    /** what keeps it live now, or null */
    live: string | null;
    /** clone names its run.json names (built or only pinned) */
    clones: Set<string>;
}
const tokens = (s: string): string[] => s.split(/[^\w.-]+/).filter(Boolean);
/** The runs the machine and emulator leases' holders name. */
const leaseRuns = (): Map<string, string> => {
    const out = new Map<string, string>();
    for (const spec of [LEASES.machine, LEASES.emulator]) {
        const s = inspectLease(spec.path());
        if (s.state !== 'held' || !s.owner || staleReason(s)) continue;
        for (const t of tokens(s.owner.label)) out.set(t, `holds the ${spec.name}`);
    }

    return out;
};
const pidAlive = (pid: number | undefined): boolean => pid !== undefined && alive(pid) === true;
/** The clones a run.json names: its sides' clone and build dirs, and the clones a pinned side will build into. */
const clonesOfRun = (dir: string, run: RunJson, repo: string | null): Set<string> => {
    const out = new Set<string>();
    const profile = run.build?.profile || 'release';
    const sides = run.sides ? Object.values(run.sides) : [];
    for (const s of sides) {
        for (const p of [s.clone, s.web, s.desktop]) {
            const m = p?.match(/clones\/([^/]+)/);
            if (m?.[1]) out.add(m[1]);
        }
        const sha = [s.sha, s.rev].find((x): x is string => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x));
        const shared = RIG_PROFILES[s.profile ?? profile];
        if (!sha || !shared) continue;
        // a variant's clone is named by its commit, which exists once build.mjs has made it
        let commit: string | null = sha;
        if (s.patch !== undefined) {
            const f = s.patch.startsWith('skill:')
                ? path.join(RIG, s.patch.slice(6))
                : path.isAbsolute(s.patch)
                  ? s.patch
                  : path.join(dir, s.patch);
            const variant =
                s.variant !== undefined
                    ? s.variant
                    : exists(f)
                      ? `patch-${createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 8)}`
                      : null;
            commit = variant && repo ? gitIn(repo, ['rev-parse', '--verify', '-q', variantRef(sha, variant)]) : null;
        }
        // run.json bridgePort: the port moves on top (shared/builds.ts bridgePortVariant)
        const port = Number(run.bridgePort);
        if (commit && Number.isInteger(port) && port > 0)
            commit = repo ? gitIn(repo, ['rev-parse', '--verify', '-q', variantRef(commit, `bridge-${port}`)]) : null;
        if (commit) out.add(`${commit.slice(0, 12)}.${shared}`);
    }

    return out;
};
export const runs = (repo: string | null): RunInfo[] => {
    const leases = leaseRuns();

    return ls(path.join(home(), 'runs'))
        .filter(d => fs.statSync(d).isDirectory())
        .map(dir => {
            const id = path.basename(dir);
            const run = tryReadJsonFile(RunJsonSchema, path.join(dir, 'run.json'));
            const live: string[] = [];
            for (const f of fs.readdirSync(dir).filter(n => /^open-.*\.json$/.test(n))) {
                const o = tryReadJsonFile(OpenSessionSchema, path.join(dir, f));
                if (o && pidAlive(o.pid)) live.push(`${f} (pid ${String(o.pid)})`);
            }
            for (const f of [path.join('out', 'plan-status.json'), 'build-status.json']) {
                const s = tryReadJsonFile(StatusFileSchema, path.join(dir, f));
                if (s?.state === 'running' && pidAlive(s.pid))
                    live.push(`${path.basename(f, '.json')} running (pid ${String(s.pid)})`);
            }
            const lease = leases.get(id);
            if (lease) live.push(lease);

            return {
                id,
                dir,
                keep: exists(path.join(dir, 'KEEP')),
                lastActiveMs: newest([dir, ...ls(dir), ...ls(path.join(dir, 'out'))]),
                live: live.length ? live.join(', ') : null,
                clones: run ? clonesOfRun(dir, run, repo) : new Set(),
            };
        });
};

export interface CloneInfo {
    name: string;
    path: string;
    record: BuildRecord | null;
    /** the commit whose branch decides: a replay's or variant's head, else the build's */
    head: string | null;
    lastUsedMs: number;
    inUse: string | null;
    /** the run a hidden checkout sits in */
    hiddenIn?: string;
}
/** The clone's last use: built, fingerprinted, or an app registered or released (not the folder's own time). */
const cloneLastUsed = (c: string): number => {
    const marks = ['.perf-ab-build.json', path.join('.suite-build', 'build.json'), '.perf-ab-users']
        .map(f => mtime(path.join(c, f)))
        .filter((t): t is number => t !== null);

    return marks.length ? Math.max(...marks) : (mtime(c) ?? 0);
};
const inUseText = (users: CloneUser[], holders: Ticket[]): string | null =>
    users.length || holders.length
        ? [...users.map(u => `${u.label || u.kind || 'an app'} (pid ${u.pid})`), ...holders.map(holderText)].join(', ')
        : null;
/** A variant commit (shared/builds.ts variantCommit) stands for its parent, the revision it varies. */
const headOf = (c: string, r: BuildRecord | null, repo: string | null): string | null => {
    if (r?.rebased) return r.rebased.head;
    const st = tryReadJsonFile(PerfAbBuildSchema, path.join(c, '.perf-ab-build.json'));
    const sha = r?.sha ?? st?.buildSha ?? null;
    if (st?.sha !== undefined && st.sha !== sha && /^[0-9a-f]{40}$/.test(st.sha)) return st.sha;
    if (!sha) return st?.sha ?? null;
    // a variant of a variant (a patch, then the bridge port moved): back to the revision both vary
    let head = sha;
    for (let i = 0; repo && i < 3; i++) {
        const meta = gitIn(repo, ['log', '-1', '--format=%P%n%s', head]);
        const [parents, subject] = meta?.split('\n') ?? [];
        if (!subject?.startsWith('variant of ') || !parents || parents.includes(' ')) break;
        head = parents;
    }

    return head;
};
const cloneInfo = (c: string, repo: string | null): CloneInfo => {
    const record = readRecord(c);

    return {
        name: path.basename(c),
        path: c,
        record,
        head: headOf(c, record, repo),
        lastUsedMs: cloneLastUsed(c),
        inUse: inUseText(cloneUsers(c), queue(`clone-${path.basename(c)}`)),
    };
};
export const clones = (repo: string | null): CloneInfo[] =>
    ls(path.join(home(), 'clones'))
        .filter(c => fs.statSync(c).isDirectory())
        .map(c => cloneInfo(c, repo));
/**
 * A commit's change as `git patch-id --verbatim` sums it (line numbers ignored, whitespace not: an amend may change only
 * whitespace); null for a merge, whose resolution a patch id does not see (diff-tree prints nothing for it), and for an
 * empty commit.
 */
const patchId = (cwd: string, sha: string): string | null => {
    const diff = spawnSync(
        'git',
        [
            '-c',
            'core.fsmonitor=false',
            'diff-tree',
            '-p',
            '--no-commit-id',
            '--root',
            '--full-index',
            '--no-color',
            '--no-ext-diff',
            sha,
        ],
        { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28 },
    );
    if (diff.status !== 0 || !diff.stdout) return null;
    const r = spawnSync('git', ['patch-id', '--verbatim'], {
        cwd,
        input: diff.stdout,
        encoding: 'utf8',
        timeout: 60000,
    });

    return r.status === 0 ? r.stdout.split(' ')[0] || null : null;
};
/**
 * Whether a remote branch holds a copy of a commit made elsewhere: a commit with the same author, author time and
 * subject (a rebase, cherry-pick or `git replay` keeps them), and the same change. The change matters: an amend or a
 * fixup keeps the other three too.
 */
const copyOnRemote = (cwd: string, c: { email: string; time: string; subject: string; patch: string }): boolean => {
    const out = gitIn(
        cwd,
        [
            'log',
            '--remotes',
            '--fixed-strings',
            `--author=<${c.email}>`,
            `--grep=${c.subject}`,
            '--format=%H%x00%at%x00%s',
        ],
        120000,
    );

    return (out ?? '')
        .split('\n')
        .map(line => line.split('\0'))
        .some(
            ([sha, time, subject]) =>
                !!sha && time === c.time && subject === c.subject && patchId(cwd, sha) === c.patch,
        );
};
const MAX_OWN_COMMITS = 50;
/** The commits of `shas` that none of the checkouts' object stores has. */
const missingFrom = (checkouts: readonly string[], shas: string[]): string[] | null => {
    let left = shas;
    for (const c of checkouts) {
        if (!left.length) break;
        const r = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
            cwd: c,
            input: `${left.join('\n')}\n`,
            encoding: 'utf8',
            timeout: 120000,
            maxBuffer: 1 << 28,
        });
        if (r.status !== 0) return null;
        const has = new Set(
            r.stdout
                .split('\n')
                .filter(l => l.endsWith(' commit'))
                .map(l => l.split(' ')[0]),
        );
        left = left.filter(s => !has.has(s));
    }

    return left;
};
/**
 * What a copy no build reuses holds that exists nowhere else, or null: an agent's copy, unlike a clone, may have
 * uncommitted changes, commits never pushed, or be another repository altogether. Its own commits are the ones any of
 * its refs or reflogs reaches (other branches, stashes, a detached HEAD's past) that neither origin's branches nor a
 * main checkout has (`checkouts`: a copy carries its checkout's refs, variants included). Such a commit is still
 * elsewhere when GitHub has it (a PR head force-pushed since) or when a remote branch has a replay of it (the same
 * change, author, author time and subject). A commit amended or reset away keeps the copy too: that is the price of
 * seeing a detached HEAD's past.
 */
export const uniqueWork = (p: string, given: readonly string[], onGitHub: OnGitHub): string | null => {
    // a linked worktree's commits live in its checkout's object store, which outlives the folder only until a prune
    if (fs.statSync(path.join(p, '.git')).isFile()) return 'a linked worktree of another checkout';
    const self = realPath(p);
    const checkouts = given.filter(c => realPath(c) !== self);
    const url = gitIn(p, ['remote', 'get-url', 'origin']);
    if (!url || !/[/:]trezor\/trezor-suite(\.git)?$/.test(url))
        return `its origin is ${url || 'none'}, not trezor-suite`;
    // --no-optional-locks: no index refresh written, which would make it look used. A submodule's pointer (a copy of
    // the main checkout carries its submodule state) is nobody's work
    const dirty = gitIn(p, ['--no-optional-locks', 'status', '--porcelain', '--ignore-submodules=all'], 120000);
    if (dirty === null) return 'git status failed';
    if (dirty) return `uncommitted changes in ${dirty.split('\n').length} paths`;
    const reached = spawnSync(
        'git',
        ['-c', 'core.fsmonitor=false', 'rev-list', '--all', '--reflog', '--not', '--remotes'],
        { cwd: p, encoding: 'utf8', timeout: 300000, maxBuffer: 1 << 28 },
    );
    if (reached.status !== 0) return 'git rev-list failed';
    const out = reached.stdout.trim();
    const shas = missingFrom(checkouts, out ? out.split('\n') : []);
    if (shas === null) return 'git cat-file failed in a main checkout';
    if (shas.length > MAX_OWN_COMMITS) return `${shas.length} commits found nowhere else`;
    for (const sha of shas) {
        const [subject = '', email = '', time = ''] = (
            gitIn(p, ['log', '-1', '--format=%s%x00%ae%x00%at', sha]) ?? ''
        ).split('\0');
        const patch = patchId(p, sha);
        if (patch && [p, ...checkouts].some(c => copyOnRemote(c, { email, time, subject, patch }))) continue;
        const gh = onGitHub(sha);
        if (gh === true) continue;
        if (gh === null) return `GitHub could not be asked whether it has ${sha.slice(0, 10)}`;

        return `commit ${sha.slice(0, 10)} ("${subject}") is on no remote branch and not on GitHub`;
    }

    return null;
};
/** Folders with their own .git inside run folders (not under node_modules), three levels deep at most. */
export const hiddenCheckouts = (rs: readonly RunInfo[], lines: string[], repo: string | null): CloneInfo[] => {
    const out: CloneInfo[] = [];
    const walk = (d: string, run: RunInfo, left: number): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
            const p = path.join(d, e.name);
            if (exists(path.join(p, '.git'))) {
                const record = readRecord(p);
                // before anything runs git in it: the age is its own files'
                const lastUsedMs = Math.max(
                    newestUnder(p, Infinity),
                    newest(['HEAD', 'index', path.join('logs', 'HEAD')].map(f => path.join(p, '.git', f))),
                );
                const own = gitIn(p, ['rev-parse', '--verify', '-q', 'HEAD']);
                const head = record ? headOf(p, record, repo) : own && /^[0-9a-f]{40}$/.test(own) ? own : null;
                out.push({
                    name: path.relative(path.join(home(), 'runs'), p),
                    path: p,
                    record,
                    head,
                    lastUsedMs,
                    inUse: run.live ?? (usedOnCommandLine(p, lines) ? 'a process runs in it' : null),
                    hiddenIn: run.id,
                });
            } else if (left > 1) walk(p, run, left - 1);
        }
    };
    for (const r of rs) walk(r.dir, r, 3);

    return out;
};
export interface FolderInfo {
    kind: 'app' | 'profile';
    path: string;
    run: string | null;
    lastUsedMs: number;
    inUse: string | null;
}
/** The run a folder named `<run>-…` belongs to: the longest run id it starts with. */
export const runOfFolder = (name: string, ids: readonly string[]): string | null =>
    ids.filter(id => name.startsWith(`${id}-`)).sort((a, b) => b.length - a.length)[0] ?? null;
export const folders = (rs: readonly RunInfo[], lines: string[]): FolderInfo[] => {
    const ids = rs.map(r => r.id);
    const byId = new Map(rs.map(r => [r.id, r]));

    return (['app', 'profile'] as const).flatMap(kind =>
        ls(path.join(home(), kind === 'app' ? 'apps' : 'profiles'))
            .filter(p => fs.statSync(p).isDirectory())
            .map(p => {
                const run = runOfFolder(path.basename(p), ids);
                const live = run ? byId.get(run)?.live : null;

                return {
                    kind,
                    path: p,
                    run,
                    // a browser profile writes two levels down (Default/…)
                    lastUsedMs: newestUnder(p, 2),
                    inUse: live ?? (usedOnCommandLine(p, lines) ? 'a process has it open' : null),
                };
            }),
    );
};

// ------------------------------------------------------------------ origin
const ghJson = <S extends z.ZodType>(repo: string, args: string[], schema: S): z.infer<S> | null => {
    const r = spawnSync('gh', args, { cwd: repo, encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 26 });
    if (r.status !== 0) return null;
    try {
        const parsed = schema.safeParse(JSON.parse(r.stdout));

        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
};
/**
 * Whether GitHub has a commit of the repository `repo` pushes to; null when gh failed for another reason than "no
 * such commit" (HTTP 422).
 */
const commitOnGitHub = (repo: string, sha: string): boolean | null => {
    const r = spawnSync('gh', ['api', `repos/{owner}/{repo}/commits/${sha}`, '--jq', '.sha'], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 60000,
    });
    if (r.status === 0) return r.stdout.trim() === sha;

    return /\(HTTP 422\)/.test(r.stderr) ? false : null;
};
/** origin's branch tips and open PRs, each asked once (memoised); a failure leaves its part null. */
export const remoteOf = (repo: string | null): Remote => {
    if (!repo) return { tips: null, openHeads: null, prsOf: () => null, onGitHub: () => null };
    const tips = (() => {
        const out = gitIn(repo, ['ls-remote', '--heads', 'origin'], 60000);
        if (out === null) return null;
        const m = new Map<string, string[]>();
        for (const line of out.split('\n')) {
            const [oid, ref] = line.split('\t');
            if (oid && ref?.startsWith('refs/heads/')) m.set(oid, [...(m.get(oid) ?? []), ref.slice(11)]);
        }

        return m;
    })();
    const open = ghJson(
        repo,
        ['pr', 'list', '--state', 'open', '--limit', '2000', '--json', 'number,headRefOid'],
        GhOpenPrListSchema,
    );
    const openHeads = open
        ? open.reduce((m: Map<string, number[]>, p) => {
              m.set(p.headRefOid, [...(m.get(p.headRefOid) ?? []), p.number]);

              return m;
          }, new Map<string, number[]>())
        : null;
    const prs = new Map<string, ReturnType<Remote['prsOf']>>();
    const commits = new Map<string, boolean | null>();

    return {
        tips,
        openHeads,
        onGitHub: sha => {
            if (!commits.has(sha)) commits.set(sha, commitOnGitHub(repo, sha));

            return commits.get(sha) ?? null;
        },
        prsOf: branch => {
            if (!prs.has(branch)) {
                prs.set(
                    branch,
                    ghJson(
                        repo,
                        [
                            'pr',
                            'list',
                            '--head',
                            branch,
                            '--state',
                            'all',
                            '--limit',
                            '50',
                            '--json',
                            'number,state,headRefOid',
                        ],
                        GhBranchPrListSchema,
                    ),
                );
            }

            return prs.get(branch) ?? null;
        },
    };
};
/**
 * The trezor-suite checkout to ask about branches (and --refs acts on): --repo, else $SUITE_REPO or the one the command
 * runs in, else the one most clones were built from.
 */
export const repoFor = (flag: string | undefined): string | null => {
    if (flag) return mainCheckout(path.resolve(flag)) ?? path.resolve(flag);
    try {
        return repoOf(undefined);
    } catch {
        // not run inside a trezor-suite checkout, and no SUITE_REPO
    }
    const counts = new Map<string, number>();
    for (const c of ls(path.join(home(), 'clones'))) {
        const r = readRecord(c);
        if (r && exists(r.repo)) counts.set(r.repo, (counts.get(r.repo) ?? 0) + 1);
    }

    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

// ------------------------------------------------------------------ the plan and its removal
export interface Item {
    /** a run is never removed: one is listed only in a session's share */
    kind: 'clone' | 'hidden checkout' | 'app' | 'profile' | 'bundle clone' | 'run scratch' | 'run';
    path: string;
    name: string;
    decision: Decision;
    /** recorded real cost, when known */
    cost: number | null;
}
/** What the rule keeps and removes, without touching anything. Branch states are asked only when needed. */
export const plan = (o: { repo?: string | null; now?: number; remote?: Remote } = {}): Item[] => {
    const now = o.now ?? Date.now();
    const repo = o.repo === undefined ? repoFor(undefined) : o.repo;
    const rs = runs(repo);
    const lines = commandLines();
    let remote: Remote | null = o.remote ?? null;
    const branch = (head: string | null) => (): BranchState => branchState(head, (remote ??= remoteOf(repo)));
    const cs = clones(repo);
    const hidden = hiddenCheckouts(rs, lines, repo);
    // every main checkout a copy may come from: the one asked about, $SUITE_REPO, and the builds' own. A build's repo
    // may be a copy itself (an unpushed commit is built from the copy that has it): nothing under the homes counts
    const homes = [home(), bundleHome()].map(realPath);
    const checkouts = [
        ...new Set(
            [
                repo,
                process.env.SUITE_REPO && path.resolve(process.env.SUITE_REPO),
                ...[...cs, ...hidden].map(c => c.record?.repo),
            ]
                .filter((r): r is string => !!r && exists(path.join(r, '.git')))
                .map(realPath)
                .filter(r => !homes.some(h => r === h || r.startsWith(h + path.sep))),
        ),
    ];
    const unique = (p: string) => (): string | null =>
        uniqueWork(p, checkouts, sha => (remote ??= remoteOf(repo)).onGitHub(sha));
    const active = (r: RunInfo): boolean => !!r.live || now - r.lastActiveMs < DAY_MS;
    const items: Item[] = [];
    for (const c of cs) {
        const named = rs.filter(r => r.clones.has(c.name));
        items.push({
            kind: 'clone',
            path: c.path,
            name: c.name,
            cost: c.record ? cloneCost(c.record) : null,
            decision: decideClone(
                {
                    lastUsedMs: c.lastUsedMs,
                    inUse: c.inUse,
                    keptBy: named.filter(r => r.keep).map(r => r.id),
                    namedByActive: named.filter(active).map(r => r.id),
                    branch: branch(c.head),
                },
                now,
            ),
        });
    }
    const byId = new Map(rs.map(r => [r.id, r]));
    for (const h of hidden) {
        const run = h.hiddenIn ? byId.get(h.hiddenIn) : undefined;
        items.push({
            kind: 'hidden checkout',
            path: h.path,
            name: `runs/${h.name}`,
            cost: null,
            decision: decideClone(
                {
                    lastUsedMs: h.lastUsedMs,
                    inUse: h.inUse,
                    keptBy: run?.keep ? [run.id] : [],
                    namedByActive: [],
                    branch: branch(h.head),
                    unique: unique(h.path),
                },
                now,
            ),
        });
    }
    for (const f of folders(rs, lines)) {
        items.push({
            kind: f.kind,
            path: f.path,
            name: `${f.kind === 'app' ? 'apps' : 'profiles'}/${path.basename(f.path)}`,
            cost: null,
            decision: decideFolder(
                { lastUsedMs: f.lastUsedMs, inUse: f.inUse, keptBy: f.run && byId.get(f.run)?.keep ? f.run : null },
                now,
            ),
        });
    }
    items.push(...bundleItems(lines, branch, unique, now));

    return items;
};

// ------------------------------------------------------------------ suite-bundle-ab's home
/** suite-bundle-ab's own home ($BUNDLE_AB_HOME): its runs, Electron binaries, and clones from before the shared cache. */
export const bundleHome = (): string =>
    process.env.BUNDLE_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-bundle-ab');
/** A suite-bundle-ab run's scratch: app copies, browser profiles and per-run caches its next run makes again. */
const BUNDLE_SCRATCH = [
    path.join('load', 'apps'),
    path.join('load', 'profiles'),
    path.join('load', 'brcache'),
    'babel-cache',
];
/**
 * The same rule in suite-bundle-ab's home: its runs stay (reports, summaries, the emitted JS it compared); a run's
 * scratch goes after a day unless the run has a KEEP file or a process uses it; `clones/`, which nothing has written
 * since the skill builds in the shared cache (2026-12-11), follows the clone rule, kept when it holds work found nowhere
 * else; `electron/` (downloaded binaries) and `logs/` stay.
 */
const bundleItems = (
    lines: string[],
    branch: (head: string | null) => () => BranchState,
    unique: (p: string) => () => string | null,
    now: number,
): Item[] => {
    const root = bundleHome();
    const items: Item[] = [];
    for (const run of ls(path.join(root, 'runs')).filter(d => fs.statSync(d).isDirectory())) {
        const keep = exists(path.join(run, 'KEEP'));
        const busy = usedOnCommandLine(run, lines);
        for (const rel of BUNDLE_SCRATCH) {
            const p = path.join(run, rel);
            if (!exists(p)) continue;
            items.push({
                kind: 'run scratch',
                path: p,
                name: `suite-bundle-ab/runs/${path.basename(run)}/${rel}`,
                cost: null,
                decision: decideFolder(
                    {
                        lastUsedMs: newestUnder(p, 2),
                        inUse: busy ? 'a process uses its run' : null,
                        keptBy: keep ? `suite-bundle-ab/runs/${path.basename(run)}` : null,
                    },
                    now,
                ),
            });
        }
    }
    for (const p of ls(path.join(root, 'clones')).filter(d => exists(path.join(d, '.git')))) {
        const lastUsedMs = Math.max(
            newestUnder(p, Infinity),
            newest(['HEAD', 'index', path.join('logs', 'HEAD')].map(f => path.join(p, '.git', f))),
        );
        const head = gitIn(p, ['rev-parse', '--verify', '-q', 'HEAD']);
        items.push({
            kind: 'bundle clone',
            path: p,
            name: `suite-bundle-ab/clones/${path.basename(p)}`,
            cost: null,
            decision: decideClone(
                {
                    lastUsedMs,
                    inUse: usedOnCommandLine(p, lines) ? 'a process runs in it' : null,
                    keptBy: [],
                    namedByActive: [],
                    branch: branch(head && /^[0-9a-f]{40}$/.test(head) ? head : null),
                    unique: unique(p),
                },
                now,
            ),
        });
    }

    return items;
};
const logFile = (): string => path.join(home(), 'cleanup.log');
/**
 * Removes one path and logs it with the free space it gave back. A clone is removed under its `clone-<name>` lock,
 * taken without waiting, only while no app serves it and `recheck` (asked under the lock) finds no reason to keep it;
 * returns false when it was kept.
 */
export const removePath = async (
    item: Pick<Item, 'kind' | 'path' | 'name'>,
    why: string,
    log: Log,
    recheck?: () => string | null,
): Promise<boolean> => {
    // asynchronous: a clone's node_modules takes 10-15 s to remove, and the lock's heartbeat must keep beating
    const doIt = async (): Promise<void> => {
        const before = freeBytes(home());
        await fs.promises.rm(item.path, { recursive: true, force: true });
        const freed = freeBytes(home()) - before;
        fs.appendFileSync(
            logFile(),
            `${new Date().toISOString()}\t${item.kind}\t${item.path}\t${freed}\t${why.replace(/\s+/g, ' ')}\n`,
        );
        log(`removed ${item.name} (${gib(freed)} freed): ${why}`);
    };
    if (item.kind !== 'clone') {
        await doIt();

        return true;
    }
    const held = await tryAcquire(`clone-${path.basename(item.path)}`, { kind: 'rm', label: `cleanup ${item.name}` });
    if (!held) {
        log(`kept ${item.name}: a build or copy holds it`);

        return false;
    }
    try {
        const users = cloneUsers(item.path);
        if (users.length) {
            log(`kept ${item.name}: in use by ${users.map(u => `pid ${u.pid}`).join(', ')}`);

            return false;
        }
        const now = recheck?.();
        if (now) {
            log(`kept ${item.name}: ${now}`);

            return false;
        }
        await doIt();

        return true;
    } finally {
        held.release();
    }
};
// ------------------------------------------------------------------ yarn's hardlinks stores
/** The stores node_modules files link to: the clones' (shared/builds.ts) and the linked worktrees' (worktree.ts). */
export const hardlinksStores = (): string[] => [hardlinksStore(), path.join(worktreesYarnGlobal(), 'store')];
/**
 * Files of a yarn hardlinks store that nothing links any more: content files (`*.dat`, and `*.tmp` an interrupted
 * write left) with one link, the store's own, and no link added or removed for a day (`ctime`: an install links a file
 * it writes at once). Removing one never touches a clone or worktree, whose own link keeps the data; the next install
 * that needs it writes it again. A package's index (`*.json`, one link by design) stays: without it yarn hashes every
 * file of the package again before it links them.
 */
export const storeOrphans = (store: string, now: number): { paths: string[]; bytes: number } => {
    const out = { paths: [] as string[], bytes: 0 };
    if (!exists(store)) return out;
    for (const e of fs.readdirSync(store, { withFileTypes: true, recursive: true })) {
        if (!e.isFile() || !/\.(dat|tmp)$/.test(e.name)) continue;
        const p = path.join(e.parentPath, e.name);
        const st = fs.lstatSync(p);
        if (st.nlink !== 1 || now - st.ctimeMs < DAY_MS) continue;
        out.paths.push(p);
        out.bytes += st.size;
    }

    return out;
};
/**
 * Removes the stores' orphans under the machine lease, taken without waiting: a clone's install, which holds it, may be
 * about to link a file the scan saw unlinked. Another holder means the stores wait for the next cleanup. A worktree's
 * install runs without the lease: a file it links just as it goes stays the worktree's own copy, and a store file
 * gone before it links is written again.
 */
const pruneStores = async (stores: string[], o: { yes: boolean; now: number; log: Log }): Promise<number> => {
    let lease: { key: string; reentered: boolean };
    try {
        lease = await acquireLease({
            spec: LEASES.machine,
            key: `cleanup-store-${process.pid}`,
            label: 'cleanup: the yarn stores',
            mode: 'process',
            pid: process.pid,
            wait: false,
        });
    } catch (e) {
        if (!(e instanceof LockBusyError)) throw e;
        for (const store of stores) o.log(`keep ${store}: ${e.message}`);

        return 0;
    }
    try {
        let removed = 0;
        for (const store of stores) {
            const { paths, bytes } = storeOrphans(store, o.now);
            if (!paths.length) continue;
            if (!o.yes) {
                o.log(`would remove ${paths.length} files of ${store} nothing links (${gib(bytes)})`);
                continue;
            }
            const before = freeBytes(home());
            for (const p of paths) fs.rmSync(p, { force: true });
            const freed = freeBytes(home()) - before;
            fs.appendFileSync(
                logFile(),
                `${new Date().toISOString()}\tstore\t${store}\t${freed}\t${paths.length} files nothing links\n`,
            );
            o.log(`removed ${paths.length} files of ${store} nothing links (${gib(freed)} freed)`);
            removed += paths.length;
        }

        return removed;
    } finally {
        if (!lease.reentered) releaseLease(LEASES.machine.path(), lease.key);
    }
};
export interface AutoResult {
    items: Item[];
    removed: Item[];
    freedBytes: number;
    /** files of yarn's hardlinks stores removed (none in a dry run, or while another holds the machine) */
    storeFiles: number;
}
/**
 * The rule: lists every clone, hidden checkout and app/profile folder with what happens to it and why; with yes,
 * removes what it does not keep. Called by builds.ts when a build lacks space, and by each skill's final cleanup step.
 */
export const autoCleanup = async (
    o: { yes?: boolean; repo?: string | null; log?: Log; now?: number; remote?: Remote; stores?: string[] } = {},
): Promise<AutoResult> => {
    const log = o.log ?? say;
    const before = exists(home()) ? freeBytes(home()) : 0;
    const items = plan({
        ...(o.repo !== undefined ? { repo: o.repo } : {}),
        ...(o.now !== undefined ? { now: o.now } : {}),
        ...(o.remote !== undefined ? { remote: o.remote } : {}),
    });
    const removed: Item[] = [];
    for (const it of items.filter(i => !i.decision.keep)) {
        if (!o.yes) {
            log(`would remove ${it.name}${it.cost !== null ? ` (${gib(it.cost)})` : ''}: ${it.decision.why}`);
            continue;
        }
        if (await removePath(it, it.decision.why, log)) removed.push(it);
    }
    // after the clones: the files only they linked are orphans now
    const storeFiles = await pruneStores(o.stores ?? hardlinksStores(), {
        yes: !!o.yes,
        now: o.now ?? Date.now(),
        log,
    });
    const kept = items.filter(i => i.decision.keep);
    for (const it of kept.filter(i => ['clone', 'hidden checkout', 'bundle clone'].includes(i.kind)))
        log(`keep ${it.name}${it.cost !== null ? ` (${gib(it.cost)})` : ''}: ${it.decision.why}`);
    const folders = kept.filter(i => ['app', 'profile', 'run scratch'].includes(i.kind));
    if (folders.length)
        log(`keep ${folders.length} app, profile and run scratch folders (KEEP, in use or used within a day)`);
    const freedBytes = exists(home()) ? freeBytes(home()) - before : 0;
    log(
        o.yes
            ? `removed ${removed.length} of ${items.length}, ${gib(freedBytes)} freed (${gib(freeBytes(home()))} free); log: ${logFile()}`
            : `${items.length - kept.length} of ${items.length} would go; --yes removes them`,
    );

    return { items, removed, freedBytes, storeFiles };
};

// ------------------------------------------------------------------ one session's share
export interface MineFacts {
    inUse: string | null;
    keptBy: string[];
    /** live runs that name it: an app open, a plan or build running, a lease holder */
    live: string[];
    /** other sessions that used it within a day (ANONYMOUS: a process that records no session) */
    others: string[];
    /** a use after this session's last that nothing recorded, or null */
    unnamed: string | null;
    /** runs active within a day that name it and that not only this session used */
    namedBy: string[];
    /** why other work starts from it (develop's tip), or null */
    base: string | null;
}
/**
 * What a session made, at its end: removed unless something else still needs it. Unlike the automatic rule it keeps
 * nothing for this session's own use within a day or for its branch: a session's clone of a PR head, a replay or a
 * variant serves that session, and rebuilds in minutes.
 */
export const decideMine = (f: MineFacts): Decision => {
    if (f.inUse) return { keep: true, why: `in use: ${f.inUse}` };
    if (f.keptBy.length) return { keep: true, why: `KEEP in ${f.keptBy.join(', ')}` };
    if (f.live.length) return { keep: true, why: `named by ${f.live.join(', ')}, live` };
    if (f.others.length) {
        const named = f.others.filter(id => id !== ANONYMOUS).length;
        const who = [
            named ? `${named} other session${named === 1 ? '' : 's'}` : '',
            f.others.includes(ANONYMOUS) ? 'a process that records no session' : '',
        ];

        return { keep: true, why: `${who.filter(Boolean).join(' and ')} used it within a day` };
    }
    if (f.unnamed) return { keep: true, why: f.unnamed };
    if (f.namedBy.length) return { keep: true, why: `named by ${f.namedBy.join(', ')}, active within a day` };
    if (f.base) return { keep: true, why: f.base };

    return { keep: false, why: 'only this session needs it' };
};
export interface ShareItem extends Item {
    /** a clone: the real disk this session's steps took, as shared/builds.ts recorded it; a folder: du's size */
    bytes: number | null;
    /** whether bytes count toward the session's total: not for runs, nor for folders made before it used their run */
    counted: boolean;
    /** asked again under the clone's lock right before removing it: a reason to keep it now, or null */
    recheck?: () => string | null;
}
const DEVELOP_TIP =
    "develop's tip: other sessions' A/Bs start from it (the automatic rule removes it once develop moves and nobody used it for a day)";
const MADE_BEFORE = 'made before this session used its run: the automatic rule decides';
/** A use this close after a session's last recorded one is its own: every use is recorded within a minute. */
const OWN_USE_SLACK_MS = 5 * 60000;
const otherSessions = (uses: Map<string, SessionUses>, session: string, now: number): string[] =>
    [...uses].filter(([id, u]) => id !== session && now - u.last < DAY_MS).map(([id]) => id);
/** A clone's uses by session: its sessions file, and its build.json's record of each session's builds. */
const cloneUses = (c: CloneInfo): Map<string, SessionUses> => {
    const out = usesOf(c.path);
    for (const [id, u] of Object.entries(c.record?.sessions ?? {})) {
        const first = Date.parse(u.first);
        const last = Date.parse(u.last);
        if (Number.isNaN(first) || Number.isNaN(last)) continue;
        const had = out.get(id);
        out.set(id, had ? { first: Math.min(had.first, first), last: Math.max(had.last, last) } : { first, last });
    }

    return out;
};
/** Whether another session used a run within a day; a run that records no use at all may be anyone's. */
const othersUse = (dir: string, session: string, now: number): boolean => {
    const uses = usesOf(dir);

    return !uses.size || otherSessions(uses, session, now).length > 0;
};
const mineCloneFacts = (
    c: CloneInfo,
    o: { session: string; rs: readonly RunInfo[]; now: number; tip: string | null },
): MineFacts => {
    const uses = cloneUses(c);
    const mine = uses.get(o.session)?.last ?? 0;
    const named = o.rs.filter(r => r.clones.has(c.name));

    return {
        inUse: c.inUse,
        keptBy: named.filter(r => r.keep).map(r => r.id),
        live: named.filter(r => r.live).map(r => r.id),
        others: otherSessions(uses, o.session, o.now),
        unnamed:
            c.lastUsedMs > mine + OWN_USE_SLACK_MS
                ? `used ${ago(o.now - c.lastUsedMs)} ago, after this session's last use, by something that recorded no use`
                : null,
        namedBy: named
            .filter(r => o.now - r.lastActiveMs < DAY_MS && othersUse(r.dir, o.session, o.now))
            .map(r => r.id),
        base: c.head && c.head === o.tip ? DEVELOP_TIP : null,
    };
};
/** When a folder was made (macOS records it; elsewhere its inode's last change). */
const bornMs = (p: string): number => {
    const st = fs.statSync(p);

    return st.birthtimeMs || st.ctimeMs;
};
/**
 * What one session added to the shared homes: the clones it made or built in (shared/builds.ts records each session's
 * real disk), and the runs it used (shared/session.ts) with their app and profile folders and suite-bundle-ab's run
 * scratch. What it made goes unless decideMine keeps it; runs stay, a clone another session made and a folder made
 * before the session used its run are left to the automatic rule.
 */
export const sessionShare = (o: {
    session: string;
    repo: string | null;
    now?: number;
    /** origin/develop's commit; undefined: asked of the checkout */
    developTip?: string | null;
}): ShareItem[] => {
    const now = o.now ?? Date.now();
    const tip =
        o.developTip !== undefined
            ? o.developTip
            : o.repo
              ? gitIn(o.repo, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/develop'])
              : null;
    const rs = runs(o.repo);
    const lines = commandLines();
    const facts = { session: o.session, rs, now, tip };
    const items: ShareItem[] = [];
    for (const c of clones(o.repo)) {
        const use = c.record?.sessions?.[o.session];
        if (!c.record || !use) continue;
        const seconds = Object.values(c.record.targets).reduce((sum, t) => sum + t.seconds, 0);
        const d = decideMine(mineCloneFacts(c, facts));
        items.push({
            kind: 'clone',
            path: c.path,
            name: c.name,
            cost: cloneCost(c.record),
            bytes: use.bytes,
            counted: true,
            decision:
                c.record.madeBy !== o.session
                    ? { keep: true, why: 'another session made it: the automatic rule decides' }
                    : d.keep
                      ? d
                      : { keep: false, why: `${d.why} (its builds took ${(seconds / 60).toFixed(1)} min)` },
            // the lock is ours then, and the users were checked: whether a use came meanwhile
            recheck: () => {
                const d2 = decideMine({ ...mineCloneFacts(cloneInfo(c.path, o.repo), facts), inUse: null });

                return d2.keep ? d2.why : null;
            },
        });
    }
    const mine = new Map(rs.filter(r => usesOf(r.dir).has(o.session)).map(r => [r.id, r]));
    for (const f of folders(rs, lines)) {
        const r = f.run ? mine.get(f.run) : undefined;
        if (!r) continue;
        const uses = usesOf(r.dir);
        const others = otherSessions(uses, o.session, now);
        const before = bornMs(f.path) < (uses.get(o.session)?.first ?? now) - OWN_USE_SLACK_MS;
        items.push({
            kind: f.kind,
            path: f.path,
            name: `${f.kind === 'app' ? 'apps' : 'profiles'}/${path.basename(f.path)}`,
            cost: null,
            bytes: du(f.path),
            // made since this session used the run, but maybe by another that used it too
            counted: !before && !others.length,
            decision: before
                ? { keep: true, why: MADE_BEFORE }
                : decideMine({
                      inUse: f.inUse,
                      keptBy: r.keep ? [r.id] : [],
                      live: r.live ? [r.id] : [],
                      others,
                      unnamed: null,
                      namedBy: [],
                      base: null,
                  }),
        });
    }
    for (const r of mine.values())
        items.push({
            kind: 'run',
            path: r.dir,
            name: `runs/${r.id}`,
            cost: null,
            bytes: du(r.dir),
            counted: false,
            decision: { keep: true, why: 'runs stay: its measurements (a checkout hidden in it: the automatic rule)' },
        });
    for (const run of ls(path.join(bundleHome(), 'runs')).filter(d => usesOf(d).has(o.session))) {
        const id = path.basename(run);
        const uses = usesOf(run);
        const others = otherSessions(uses, o.session, now);
        const first = uses.get(o.session)?.first ?? now;
        const keep = exists(path.join(run, 'KEEP'));
        const busy = usedOnCommandLine(run, lines);
        let scratch = 0;
        for (const rel of BUNDLE_SCRATCH) {
            const p = path.join(run, rel);
            if (!exists(p)) continue;
            const bytes = du(p);
            scratch += bytes ?? 0;
            const before = bornMs(p) < first - OWN_USE_SLACK_MS;
            items.push({
                kind: 'run scratch',
                path: p,
                name: `suite-bundle-ab/runs/${id}/${rel}`,
                cost: null,
                bytes,
                counted: !before && !others.length,
                decision: before
                    ? { keep: true, why: MADE_BEFORE }
                    : decideMine({
                          inUse: busy ? 'a process uses its run' : null,
                          keptBy: keep ? [`suite-bundle-ab/runs/${id}`] : [],
                          live: [],
                          others,
                          unnamed: null,
                          namedBy: [],
                          base: null,
                      }),
            });
        }
        const total = du(run);
        items.push({
            kind: 'run',
            path: run,
            name: `suite-bundle-ab/runs/${id}`,
            cost: null,
            bytes: total === null ? null : total - scratch,
            counted: false,
            decision: { keep: true, why: 'runs stay: its reports and the JS it compared' },
        });
    }

    return items;
};
const size = (bytes: number | null): string =>
    bytes === null ? '?' : Math.abs(bytes) < 2 ** 30 ? `${Math.round(bytes / 2 ** 20)} MiB` : gib(bytes);
export interface SessionResult {
    session: string;
    items: ShareItem[];
    removed: ShareItem[];
    /** the real disk of its clones' steps, and du of the folders it made */
    addedBytes: number;
    freedBytes: number;
}
/**
 * The end of a session: what it added to the shared homes, what of it goes and why; with yes, removes that. Every
 * skill's final step shows this to the user and suggests the removal.
 */
export const sessionCleanup = async (o: {
    session: string;
    yes?: boolean;
    repo?: string | null;
    log?: Log;
    now?: number;
    developTip?: string | null;
}): Promise<SessionResult> => {
    const log = o.log ?? say;
    const before = exists(home()) ? freeBytes(home()) : 0;
    const items = sessionShare({
        session: o.session,
        repo: o.repo === undefined ? repoFor(undefined) : o.repo,
        ...(o.now !== undefined ? { now: o.now } : {}),
        ...(o.developTip !== undefined ? { developTip: o.developTip } : {}),
    });
    const sum = (xs: ShareItem[]): number => xs.reduce((total, i) => total + (i.bytes ?? 0), 0);
    const addedBytes = sum(items.filter(i => i.counted));
    const removed: ShareItem[] = [];
    const result = (freedBytes: number): SessionResult => ({
        session: o.session,
        items,
        removed,
        addedBytes,
        freedBytes,
    });
    if (!items.length) {
        log(`session ${o.session} added nothing the shared homes record`);

        return result(0);
    }
    const runBytes = sum(items.filter(i => i.kind === 'run'));
    log(
        `session ${o.session} added ${size(addedBytes)} to the shared homes (a clone: the real disk its steps took; a folder: du)${runBytes ? `, besides ${size(runBytes)} in the runs it used, which stay` : ''}:`,
    );
    for (const i of items)
        log(
            `  ${i.decision.keep ? 'keep  ' : 'remove'}  ${i.kind.padEnd(11)} ${i.name.padEnd(48)} ${size(i.bytes).padStart(9)}${i.counted ? ' ' : '*'} ${i.decision.why}`,
        );
    if (items.some(i => !i.counted && i.kind !== 'run'))
        log('  * not in the total: made before this session used its run, or its run is shared with another');
    const gone = items.filter(i => !i.decision.keep);
    if (!gone.length) {
        log('nothing to remove');

        return result(0);
    }
    if (!o.yes) {
        log(`removing the ${gone.length} marked remove frees about ${size(sum(gone))}: --session --yes`);

        return result(0);
    }
    for (const i of gone)
        if (await removePath(i, `session ${o.session}: ${i.decision.why}`, log, i.recheck)) removed.push(i);
    const freedBytes = exists(home()) ? freeBytes(home()) - before : 0;
    log(
        `removed ${removed.length} of ${gone.length}, ${size(freedBytes)} freed${removed.some(i => i.kind === 'clone') ? '; the yarn store files only they linked go with the automatic rule a day later' : ''}`,
    );

    return result(freedBytes);
};

// ------------------------------------------------------------------ the older, explicit modes
/** Why a clone is kept by --clone/--clones without --force: another run pins it, or local branches are based on it. */
const sharedWhy = (
    c: CloneInfo,
    rs: readonly RunInfo[],
    run: string | undefined,
    repo: string | null,
): string | null => {
    const by = rs.filter(r => r.clones.has(c.name)).map(r => r.id);
    const others = run ? by.filter(r => r !== run) : by.length > 1 ? by : [];
    const why: string[] = [];
    if (others.length)
        why.push(
            `pinned by ${others.length === by.length && !run ? `${by.length} runs` : 'other runs'} (${others.join(', ')})`,
        );
    const sha = c.record?.sha;
    if (repo && sha) {
        const refs = (args: string[]): string[][] =>
            (gitIn(repo, ['for-each-ref', ...args, '--format=%(objectname) %(refname:short)', 'refs/heads/']) ?? '')
                .split('\n')
                .filter(Boolean)
                .map(l => l.split(' '));
        const tips = refs([])
            .filter(([o]) => o === sha)
            .map(([, n]) => n ?? '');
        const on = tips.length
            ? refs(['--contains', sha])
                  .filter(([o]) => o !== sha)
                  .map(([, n]) => n ?? '')
            : [];
        if (on.length)
            why.push(
                `the tip of ${tips.slice(0, 3).join(', ')}, which ${on.length} other local branch${on.length === 1 ? ' is' : 'es are'} based on (${on.slice(0, 3).join(', ')}${on.length > 3 ? ', …' : ''})`,
            );
    }

    return why.length ? why.join('; ') : null;
};
const removeClone = async (
    c: CloneInfo,
    why: string,
    o: { rs: RunInfo[]; run?: string; force: boolean; repo: string | null },
    log: Log,
): Promise<void> => {
    if (c.inUse) return log(`kept ${c.name}: in use: ${c.inUse}`);
    const shared = o.force ? null : sharedWhy(c, o.rs, o.run, o.repo);
    if (shared)
        return log(
            `kept ${c.name}: shared: ${shared}. The next run on this base would rebuild it (~2.5 min); --force removes it anyway`,
        );
    await removePath({ kind: 'clone', path: c.path, name: c.name }, why, log);
};

const list = (o: { du: boolean; repo: string | null }): void => {
    const now = Date.now();
    const rs = runs(o.repo);
    const lines = commandLines();
    console.log(
        `shared home ${home()} · ${gib(freeBytes(exists(home()) ? home() : '/'))} free\n\nclones (real cost as recorded by shared/builds.ts${o.du ? '; du: apparent size, counting blocks a clone shares again' : '; --du adds du, slow'}):`,
    );
    for (const c of clones(o.repo)) {
        const r = c.record;
        const by = rs.filter(x => x.clones.has(c.name)).map(x => x.id);
        console.log(
            `  ${c.name.padEnd(22)} ${(r ? gib(cloneCost(r)) : 'no record').padStart(9)}${o.du ? ` ${gib(du(c.path)).padStart(9)} du` : ''}  ${r ? Object.keys(r.targets).join('+') || 'no build' : ''}  used ${ago(now - c.lastUsedMs)} ago${r?.source ? `  from ${r.source.kind === 'main' ? 'main' : r.source.from}` : ''}${by.length ? `  · runs: ${by.join(', ')}` : ''}${c.inUse ? `  · IN USE: ${c.inUse}` : ''}`,
        );
    }
    const hidden = hiddenCheckouts(rs, lines, o.repo);
    if (hidden.length) {
        console.log('\ncheckouts hidden in runs (follow the clone rule):');
        for (const h of hidden)
            console.log(
                `  runs/${h.name}${o.du ? `  ${gib(du(h.path))} du` : ''}  at ${h.head?.slice(0, 10) ?? '?'}, newest file ${ago(now - h.lastUsedMs)} ago`,
            );
    }
    console.log('\nruns (never removed; KEEP protects their apps, profiles and clones):');
    for (const r of rs)
        console.log(
            `  ${r.id.padEnd(34)}${r.keep ? ' KEEP' : '     '}  active ${ago(now - r.lastActiveMs)} ago${r.live ? `  · LIVE: ${r.live}` : ''}`,
        );
    const fl = folders(rs, lines);
    if (fl.length)
        console.log(
            `\napp and profile folders: ${fl.length} (${fl.filter(f => f.inUse).length} in use); --auto says which go`,
        );
    const locks = ls(path.join(home(), 'locks'))
        .map(d => [path.basename(d), queue(path.basename(d))] as const)
        .filter(([, q]) => q.length);
    if (locks.length)
        console.log(
            `\nlocks:\n${locks.map(([n, q]) => `  ${n.padEnd(38)} ${holderText(q[0])}${q.length > 1 ? ` · ${q.length - 1} waiting` : ''}`).join('\n')}`,
        );
};

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            options: {
                auto: { type: 'boolean', default: false },
                session: { type: 'boolean', default: false },
                'session-id': { type: 'string' },
                yes: { type: 'boolean', default: false },
                du: { type: 'boolean', default: false },
                keep: { type: 'string' },
                reason: { type: 'string' },
                clone: { type: 'string' },
                clones: { type: 'boolean', default: false },
                'older-than': { type: 'string' },
                run: { type: 'string' },
                force: { type: 'boolean', default: false },
                apps: { type: 'boolean', default: false },
                refs: { type: 'boolean', default: false },
                repo: { type: 'string' },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)} (see the header of shared/cleanup.ts)`);

        return 2;
    }
    const o = parsed.values;
    const repo = repoFor(o.repo);
    if (o.session || o['session-id'] !== undefined) {
        const session = o['session-id'] ?? sessionId();
        if (!session) {
            console.error(`no session id: none of ${SESSION_ENV.join(', ')} is set; pass --session-id=<id>`);

            return 2;
        }
        await sessionCleanup({ session, yes: o.yes, repo });

        return 0;
    }
    if (o.auto) {
        await autoCleanup({ yes: o.yes, repo });

        return 0;
    }
    if (o.keep !== undefined) {
        const dir = [path.join(home(), 'runs', o.keep), path.join(bundleHome(), 'runs', o.keep)].find(exists) ?? '';
        if (o.keep.includes('/') || !dir) {
            console.error(
                `--keep takes the id of a run in ${path.join(home(), 'runs')} or ${path.join(bundleHome(), 'runs')}, not ${o.keep}`,
            );

            return 2;
        }
        fs.writeFileSync(path.join(dir, 'KEEP'), `${new Date().toISOString()} ${o.reason ?? ''}`.trim() + '\n');
        console.log(`${dir}/KEEP written: its apps, profiles and clones stay`);

        return 0;
    }
    const rs = runs(repo);
    if (o.clone !== undefined) {
        const c = clones(repo).find(x => x.name === o.clone);
        if (!c || o.clone.includes('/') || o.clone.startsWith('.')) {
            console.error(`--clone takes the name of a clone in ${path.join(home(), 'clones')}, not ${o.clone}`);

            return 2;
        }
        await removeClone(
            c,
            '(--clone)',
            { rs, ...(o.run !== undefined ? { run: o.run } : {}), force: o.force, repo },
            say,
        );

        return 0;
    }
    if (o.clones) {
        const days = Number(o['older-than'] ?? 0);
        if (!Number.isFinite(days) || days < 0) {
            console.error(`--older-than takes days, not ${o['older-than']}`);

            return 2;
        }
        for (const c of clones(repo)) {
            const age = (Date.now() - c.lastUsedMs) / DAY_MS;
            if (age >= days)
                await removeClone(
                    c,
                    `(${age.toFixed(1)} days)`,
                    { rs, ...(o.run !== undefined ? { run: o.run } : {}), force: o.force, repo },
                    say,
                );
        }

        return 0;
    }
    if (o.apps) {
        const lines = commandLines();
        for (const f of folders(rs, lines).filter(x => x.kind === 'app')) {
            const keep = f.run && rs.find(r => r.id === f.run)?.keep;
            if (keep || f.inUse)
                say(`kept apps/${path.basename(f.path)}: ${keep ? `KEEP in ${f.run}` : `in use: ${f.inUse}`}`);
            else
                await removePath({ kind: 'app', path: f.path, name: `apps/${path.basename(f.path)}` }, '(--apps)', say);
        }

        return 0;
    }
    if (o.refs) {
        if (!repo) {
            console.error('no trezor-suite checkout: pass --repo');

            return 2;
        }
        const refs = (gitIn(repo, ['for-each-ref', '--format=%(refname)', 'refs/perf-ab/']) ?? '')
            .split('\n')
            .filter(Boolean);
        for (const r of refs) gitIn(repo, ['update-ref', '-d', r]);
        say(`dropped ${refs.length} refs/perf-ab/* refs from ${repo}`);

        return 0;
    }
    list({ du: o.du, repo });

    return 0;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
