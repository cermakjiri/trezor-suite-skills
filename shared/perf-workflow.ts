/**
 * perf-task-workflow: structured per-issue state and stale-evidence detection for multi-issue runtime perf PRs, stored
 * under `perf` in WORK/work.json so suite-env, pr-deliver, record-changes and perf-task-workflow share one WORK.
 *
 *   perf-task-workflow init   --work W [--from DIR] --issues 31123,31124 [--branch NAME] [--base develop]
 *                             [--pr N] [--pr-url URL] [--prep] [--dry-run]
 *                             [--decision TEXT ...] [--pending TEXT ...] [--clear-pending TEXT ...]
 *   perf-task-workflow issue  <N> --work W [--verdict pending|relevant|already-fixed|changed] [--fixed-by PR]
 *                             [--commit SHA] [--subject TEXT] [--behaviour-diff TEXT]
 *                             [--profile-tool TOOL] [--profile-run ID] [--profile-rev-a SHA] [--profile-rev-b SHA]
 *                             [--profile-status ok|stale|skipped]
 *                             [--pair NAME] [--flow NAME ...] [--record-rev-a SHA] [--record-rev-b SHA]
 *                             [--record-verdict TEXT] [--record-status ok|stale|skipped]
 *                             [--decision TEXT ...] [--pending TEXT ...] [--clear-pending TEXT ...]
 *   perf-task-workflow sync   --work W [--from DIR]
 *   perf-task-workflow status --work W [--md | --json]
 *
 * init    Create or update WORK/work.json's `perf` entry (preserving existing issues when adding more). With --prep,
 *         fetches origin/<base> (lock-safe) and prepares the checkout when node_modules or the generated message-system
 *         config/types are missing, linking node_modules via shared/worktree.ts install --link (~/.local/share/yarn-worktrees).
 * issue   Record an issue's triage verdict, commit SHA (auto-resolving full SHA and subject from git), profiling run,
 *         or UI recording pair (auto-filling revA=<commit>~1 and revB=<commit> when omitted).
 * sync    After an autosquash or rebase, re-resolve each issue's commit SHA from `git log <base>..HEAD` (by exact SHA,
 *         `#<N>` reference, or matching subject) and mark any profiling run or recording pair tied to a superseded or
 *         missing commit as `stale` so outdated numbers or "identical" verdicts are never posted over rewritten code.
 * status  Render the summary table combining work.json (`perf`) and live WORK/deliver/state.json, including any stale
 *         evidence warnings.
 *
 * Exit codes: 0 ok, 1 error, 2 usage or invalid state.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { DEFAULT_COMMENT_KEY, type DeliverState, readState as readDeliverState } from './deliver.ts';
import { checkoutHere } from './e2e-run.ts';
import { isObj, isStr, isStrs } from './guards.ts';
import { checkWork, readWork, updateWork } from './suite-env.ts';
import {
    PrepError,
    gitFetch,
    linkEnv,
    mainCheckout,
    messageSystem,
    proxyEnv,
    seedMirror,
    seedWorktree,
    worktreesYarnGlobal,
    worktreesZips,
    yarnInstall,
} from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const short = (sha: string | undefined): string => (sha ? sha.slice(0, 10) : '–');

// ------------------------------------------------------------------ state (work.json's `perf`)
export type IssueVerdict = 'pending' | 'relevant' | 'already-fixed' | 'changed';
export type EvidenceStatus = 'ok' | 'stale' | 'skipped';

export interface ProfileState {
    tool?: string;
    run?: string;
    revA?: string;
    revB?: string;
    status: EvidenceStatus;
    staleReason?: string;
}

export interface RecordState {
    pair?: string;
    flows: string[];
    revA?: string;
    revB?: string;
    verdict?: string;
    status: EvidenceStatus;
    staleReason?: string;
}

export interface IssueState {
    number: number;
    verdict: IssueVerdict;
    fixedBy?: string;
    commit?: string;
    subject?: string;
    behaviourDiff?: string;
    profile?: ProfileState;
    record?: RecordState;
}

export interface PerfWorkflowState {
    v: 1;
    from: string;
    base: string;
    branch: string;
    pr?: number;
    prUrl?: string;
    issues: IssueState[];
    decisions: string[];
    pending: string[];
}

const VERDICTS = new Set<string>(['pending', 'relevant', 'already-fixed', 'changed']);
const EVIDENCE_STATUSES = new Set<string>(['ok', 'stale', 'skipped']);
const optStr = (v: unknown): boolean => v === undefined || isStr(v);
const isVerdict = (v: unknown): v is IssueVerdict => isStr(v) && VERDICTS.has(v);
const isEvidenceStatus = (v: unknown): v is EvidenceStatus => isStr(v) && EVIDENCE_STATUSES.has(v);

const isProfile = (v: unknown): v is ProfileState =>
    isObj(v) &&
    optStr(v.tool) &&
    optStr(v.run) &&
    optStr(v.revA) &&
    optStr(v.revB) &&
    isEvidenceStatus(v.status) &&
    optStr(v.staleReason);

const isRecord = (v: unknown): v is RecordState =>
    isObj(v) &&
    optStr(v.pair) &&
    isStrs(v.flows) &&
    optStr(v.revA) &&
    optStr(v.revB) &&
    optStr(v.verdict) &&
    isEvidenceStatus(v.status) &&
    optStr(v.staleReason);

const isIssue = (v: unknown): v is IssueState =>
    isObj(v) &&
    Number.isInteger(v.number) &&
    (v.number as number) > 0 &&
    isVerdict(v.verdict) &&
    optStr(v.fixedBy) &&
    optStr(v.commit) &&
    optStr(v.subject) &&
    optStr(v.behaviourDiff) &&
    (v.profile === undefined || isProfile(v.profile)) &&
    (v.record === undefined || isRecord(v.record));

export const isPerfState = (v: unknown): v is PerfWorkflowState =>
    isObj(v) &&
    v.v === 1 &&
    isStr(v.from) &&
    isStr(v.base) &&
    isStr(v.branch) &&
    (v.pr === undefined || (Number.isInteger(v.pr) && (v.pr as number) > 0)) &&
    optStr(v.prUrl) &&
    Array.isArray(v.issues) &&
    v.issues.every(isIssue) &&
    isStrs(v.decisions) &&
    isStrs(v.pending);

export const readPerfState = (work: string): PerfWorkflowState => {
    const w = readWork(work);
    if (w?.perf === undefined) throw new PrepError(`no perf state in ${work}: perf-task-workflow init first`, 2);
    if (!isPerfState(w.perf)) throw new PrepError(`${work}/work.json has a perf entry this file did not write`, 1);

    return w.perf;
};

const savePerfState = (work: string, repo: string, fn: (s: PerfWorkflowState) => void): PerfWorkflowState => {
    let out: PerfWorkflowState | undefined;
    updateWork(work, repo, w => {
        if (!isPerfState(w.perf)) throw new PrepError(`${work}/work.json lost its perf state`, 1);
        fn(w.perf);
        out = w.perf;
    });

    return out as PerfWorkflowState;
};

const parseIssues = (raw: string): number[] => {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const part of raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)) {
        const cleaned = part.startsWith('#') ? part.slice(1) : part;
        const n = Number(cleaned);
        if (!Number.isInteger(n) || n <= 0) throw new PrepError(`invalid issue number: ${part}`, 2);
        if (!seen.has(n)) {
            seen.add(n);
            out.push(n);
        }
    }

    return out;
};

const mergeUnique = (existing: string[], additions: readonly string[], removals: readonly string[] = []): string[] => {
    const drop = new Set(removals);
    const out = existing.filter(x => !drop.has(x));
    for (const item of additions) {
        const trimmed = item.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }

    return out;
};

// ------------------------------------------------------------------ git helpers
const gitTry = (args: string[], cwd: string): string | null => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });

    return r.status === 0 ? r.stdout.trim() : null;
};

const currentBranch = (from: string): string => {
    const b = gitTry(['rev-parse', '--abbrev-ref', 'HEAD'], from);

    return b && b !== 'HEAD' ? b : 'HEAD';
};

const hasOrigin = (from: string): boolean => gitTry(['remote', 'get-url', 'origin'], from) !== null;

const resolveBaseRef = (from: string, base: string): string | null => {
    for (const ref of [`origin/${base}`, base]) {
        if (gitTry(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], from)) return ref;
    }

    return null;
};

export interface CommitInfo {
    sha: string;
    parent: string | null;
    subject: string;
    body: string;
}

export const readBranchCommits = (from: string, base: string): CommitInfo[] => {
    const baseRef = resolveBaseRef(from, base);
    const range = baseRef ? `${baseRef}..HEAD` : 'HEAD';
    const raw = gitTry(['log', '--reverse', '--format=%H%x1f%P%x1f%s%x1f%B%x1e', range], from);
    if (!raw) return [];
    const out: CommitInfo[] = [];
    for (const entry of raw.split('\x1e')) {
        const trimmed = entry.replace(/^\n+/, '');
        if (!trimmed) continue;
        const [sha = '', parents = '', subject = '', body = ''] = trimmed.split('\x1f');
        if (!sha) continue;
        const firstParent = parents.trim().split(/\s+/).filter(Boolean)[0] ?? null;
        out.push({ sha: sha.trim(), parent: firstParent, subject: subject.trim(), body: body.trim() });
    }

    return out;
};

// ------------------------------------------------------------------ sync (pure + I/O)
export interface SyncChange {
    issue: number;
    kind: 'commit-updated' | 'commit-missing' | 'profile-stale' | 'record-stale';
    detail: string;
}

const stripFixup = (s: string): string => s.replace(/^(?:(?:fixup|amend|squash)!\s+)+/, '').trim();

const mentionsIssue = (text: string, n: number): boolean => new RegExp(`(?:^|[^\\d])#${n}(?!\\d)`).test(text);

const matchCommit = (issue: IssueState, commits: readonly CommitInfo[]): CommitInfo | null => {
    if (issue.commit) {
        const exact = commits.find(c => c.sha === issue.commit);
        if (exact) return exact;
    }
    const byIssue = commits.filter(c => mentionsIssue(c.subject, issue.number) || mentionsIssue(c.body, issue.number));
    if (byIssue.length === 1) return byIssue[0] ?? null;
    if (byIssue.length > 1 && issue.subject) {
        const target = stripFixup(issue.subject);
        const narrow = byIssue.filter(c => stripFixup(c.subject) === target);
        if (narrow.length === 1) return narrow[0] ?? null;
    }
    if (issue.subject) {
        const target = stripFixup(issue.subject);
        const bySubject = commits.filter(c => stripFixup(c.subject) === target);
        if (bySubject.length === 1) return bySubject[0] ?? null;
    }

    return null;
};

/**
 * Re-resolve each issue's commit SHA against the current `<base>..HEAD` commit list and flip any profiling or
 * recording entry whose `revA`/`revB` no longer matches `<commit>~1`/`<commit>` (or whose commit vanished) to `stale`.
 */
export const syncIssues = (issues: IssueState[], commits: readonly CommitInfo[]): SyncChange[] => {
    const changes: SyncChange[] = [];
    for (const issue of issues) {
        if (!issue.commit && issue.verdict !== 'relevant') continue;
        const matched = matchCommit(issue, commits);
        if (!matched) {
            if (issue.commit) {
                changes.push({
                    issue: issue.number,
                    kind: 'commit-missing',
                    detail: `commit ${short(issue.commit)} not found in branch history`,
                });
                const reason = `commit ${short(issue.commit)} is no longer in branch history`;
                if (issue.profile && issue.profile.status !== 'skipped') {
                    if (issue.profile.status !== 'stale' || issue.profile.staleReason !== reason) {
                        issue.profile.status = 'stale';
                        issue.profile.staleReason = reason;
                        changes.push({ issue: issue.number, kind: 'profile-stale', detail: reason });
                    }
                }
                if (issue.record && issue.record.status !== 'skipped') {
                    if (issue.record.status !== 'stale' || issue.record.staleReason !== reason) {
                        issue.record.status = 'stale';
                        issue.record.staleReason = reason;
                        changes.push({ issue: issue.number, kind: 'record-stale', detail: reason });
                    }
                }
            }
            continue;
        }
        if (matched.sha !== issue.commit) {
            const prev = issue.commit;
            issue.commit = matched.sha;
            issue.subject = matched.subject;
            changes.push({
                issue: issue.number,
                kind: 'commit-updated',
                detail: `${short(prev)} → ${short(matched.sha)} (${matched.subject})`,
            });
        } else if (issue.subject !== matched.subject) {
            issue.subject = matched.subject;
        }

        const expectedA = matched.parent;
        const expectedB = matched.sha;
        const checkEvidence = (
            ev: { revA?: string; revB?: string; status: EvidenceStatus; staleReason?: string } | undefined,
            kind: 'profile-stale' | 'record-stale',
        ): void => {
            if (!ev || ev.status === 'skipped') return;
            const reasons: string[] = [];
            if (ev.revB && ev.revB !== expectedB) reasons.push(`revB ${short(ev.revB)} ≠ ${short(expectedB)}`);
            if (ev.revA && expectedA && ev.revA !== expectedA)
                reasons.push(`revA ${short(ev.revA)} ≠ ${short(expectedA)}`);
            if (reasons.length) {
                const reason = reasons.join(', ');
                if (ev.status !== 'stale' || ev.staleReason !== reason) {
                    ev.status = 'stale';
                    ev.staleReason = reason;
                    changes.push({ issue: issue.number, kind, detail: reason });
                }
            }
        };
        checkEvidence(issue.profile, 'profile-stale');
        checkEvidence(issue.record, 'record-stale');
    }

    return changes;
};

// ------------------------------------------------------------------ commands
const needsMessageSystem = (repo: string): boolean => {
    const msDir = path.join(repo, 'suite-common', 'message-system');
    if (!fs.existsSync(path.join(msDir, 'package.json'))) return false;
    const filesDir = path.join(msDir, 'files');
    const hasFiles = fs.existsSync(filesDir) && fs.readdirSync(filesDir).length > 0;
    const hasTypes = fs.existsSync(path.join(repo, 'suite-common', 'suite-types', 'src', 'messageSystem.ts'));

    return !(hasFiles && hasTypes);
};

export const prepWorktree = async (o: {
    work: string;
    from: string;
    base: string;
    dryRun: boolean;
    log?: Log;
}): Promise<void> => {
    const log = o.log ?? say;
    if (hasOrigin(o.from)) {
        if (o.dryRun) log(`would fetch origin ${o.base} in ${o.from}`);
        else await gitFetch(o.from, ['--quiet', 'origin', o.base], { log });
    }
    const main = mainCheckout(o.from);
    if (!fs.existsSync(path.join(o.from, 'node_modules'))) {
        if (main && main !== o.from) seedWorktree(main, o.from, log, o.dryRun);
        const globalFolder = worktreesYarnGlobal();
        const zipsFolder = worktreesZips();
        if (!o.dryRun) {
            const mirrored = seedMirror(globalFolder);
            if (mirrored) log(`${mirrored} zips of ~/.yarn/berry/cache cloned into ${globalFolder}/cache`);
        } else {
            log(`would link node_modules to ${path.join(globalFolder, 'store')}, zips in ${zipsFolder}`);
        }
        const logFile = path.join(o.work, 'prep-install.log');
        const r = await yarnInstall({
            repo: o.from,
            env: linkEnv(globalFolder, zipsFolder),
            cacheDir: zipsFolder,
            seedFrom: main ? [path.join(main, '.yarn', 'cache')] : [],
            offlineFirst: true,
            fallback: 'any',
            attempts: 6,
            retry: 'any',
            online: proxyEnv('auto'),
            repairManifests: true,
            logFile: on => (on ? logFile.replace(/\.log$/, '-network.log') : logFile),
            log,
            dryRun: o.dryRun,
        });
        if (!r.ok) throw new PrepError(`yarn install failed${r.logFile ? `, see ${r.logFile}` : ''}`, 3);
    } else {
        log(`node_modules present in ${o.from}`);
    }
    if (needsMessageSystem(o.from)) {
        await messageSystem({
            repo: o.from,
            script: 'build:lib',
            logFile: path.join(o.work, 'prep-message-system.log'),
            dryRun: o.dryRun,
            log,
        });
    }
};

export const init = async (o: {
    work: string;
    from: string;
    issues?: number[];
    branch?: string;
    base?: string;
    pr?: number;
    prUrl?: string;
    prep: boolean;
    dryRun: boolean;
    decisions?: string[];
    pending?: string[];
    clearPending?: string[];
    log?: Log;
}): Promise<PerfWorkflowState> => {
    const log = o.log ?? say;
    const repo = mainCheckout(o.from) ?? o.from;
    const existing = readWork(o.work);
    const prev = existing?.perf !== undefined ? readPerfState(o.work) : null;
    const base = o.base ?? prev?.base ?? 'develop';
    if (o.prep) await prepWorktree({ work: o.work, from: o.from, base, dryRun: o.dryRun, log });

    const branch = o.branch ?? (prev?.branch && prev.branch !== 'HEAD' ? prev.branch : currentBranch(o.from));
    const issues: IssueState[] = prev ? prev.issues.map(i => ({ ...i })) : [];
    for (const n of o.issues ?? []) {
        if (!issues.some(i => i.number === n)) issues.push({ number: n, verdict: 'pending' });
    }
    if (!issues.length) throw new PrepError('--issues <n,n,...> is required on initial init', 2);

    const next: PerfWorkflowState = {
        v: 1,
        from: o.from,
        base,
        branch,
        ...(o.pr !== undefined ? { pr: o.pr } : prev?.pr !== undefined ? { pr: prev.pr } : {}),
        ...(o.prUrl !== undefined ? { prUrl: o.prUrl } : prev?.prUrl !== undefined ? { prUrl: prev.prUrl } : {}),
        issues,
        decisions: mergeUnique(prev?.decisions ?? [], o.decisions ?? []),
        pending: mergeUnique(prev?.pending ?? [], o.pending ?? [], o.clearPending ?? []),
    };
    if (!o.dryRun) {
        updateWork(o.work, repo, w => {
            w.perf = next;
        });
    }
    log(
        `${o.dryRun ? 'would init' : prev ? 'updated' : 'initialized'} perf workflow in ${o.work}: branch ${next.branch} (base ${next.base}), issues ${next.issues.map(i => `#${i.number}`).join(', ')}`,
    );

    return next;
};

export interface IssueUpdate {
    work: string;
    issue: number;
    verdict?: IssueVerdict;
    fixedBy?: string;
    commit?: string;
    subject?: string;
    behaviourDiff?: string;
    profileTool?: string;
    profileRun?: string;
    profileRevA?: string;
    profileRevB?: string;
    profileStatus?: EvidenceStatus;
    pair?: string;
    flows?: string[];
    recordRevA?: string;
    recordRevB?: string;
    recordVerdict?: string;
    recordStatus?: EvidenceStatus;
    decisions?: string[];
    pending?: string[];
    clearPending?: string[];
    log?: Log;
}

export const updateIssue = (o: IssueUpdate): IssueState => {
    const log = o.log ?? say;
    const cur = readPerfState(o.work);
    const repo = mainCheckout(cur.from) ?? cur.from;
    let updated: IssueState | undefined;
    savePerfState(o.work, repo, s => {
        let item = s.issues.find(i => i.number === o.issue);
        if (!item) {
            item = { number: o.issue, verdict: 'pending' };
            s.issues.push(item);
        }
        if (o.verdict !== undefined) item.verdict = o.verdict;
        if (o.fixedBy !== undefined) item.fixedBy = o.fixedBy;
        if (o.commit !== undefined) {
            const resolved = gitTry(['rev-parse', '--verify', `${o.commit}^{commit}`], s.from);
            item.commit = resolved ?? o.commit;
            if (o.subject === undefined && resolved) {
                const subj = gitTry(['show', '-s', '--format=%s', resolved], s.from);
                if (subj) item.subject = subj;
            }
        }
        if (o.subject !== undefined) item.subject = o.subject;
        if (o.behaviourDiff !== undefined) item.behaviourDiff = o.behaviourDiff;

        const parentOfCommit = (): string | undefined =>
            item?.commit
                ? (gitTry(['rev-parse', '--verify', `${item.commit}~1^{commit}`], s.from) ?? undefined)
                : undefined;

        if (
            o.profileTool !== undefined ||
            o.profileRun !== undefined ||
            o.profileRevA !== undefined ||
            o.profileRevB !== undefined ||
            o.profileStatus !== undefined
        ) {
            const p: ProfileState = item.profile ?? { status: o.profileStatus ?? 'ok' };
            const refreshRevs = o.profileStatus === 'ok' || (p.status === 'stale' && o.profileRun !== undefined);
            if (o.profileTool !== undefined) p.tool = o.profileTool;
            if (o.profileRun !== undefined) p.run = o.profileRun;
            if (o.profileRevB !== undefined)
                p.revB = gitTry(['rev-parse', '--verify', `${o.profileRevB}^{commit}`], s.from) ?? o.profileRevB;
            else if ((!p.revB || refreshRevs) && item.commit) p.revB = item.commit;
            if (o.profileRevA !== undefined)
                p.revA = gitTry(['rev-parse', '--verify', `${o.profileRevA}^{commit}`], s.from) ?? o.profileRevA;
            else if ((!p.revA || refreshRevs) && item.commit) p.revA = parentOfCommit();
            if (o.profileStatus !== undefined) p.status = o.profileStatus;
            else if (refreshRevs) p.status = 'ok';
            if (p.status !== 'stale') delete p.staleReason;
            item.profile = p;
        }

        if (
            o.pair !== undefined ||
            (o.flows && o.flows.length > 0) ||
            o.recordRevA !== undefined ||
            o.recordRevB !== undefined ||
            o.recordVerdict !== undefined ||
            o.recordStatus !== undefined
        ) {
            const r: RecordState = item.record ?? { flows: [], status: o.recordStatus ?? 'ok' };
            const refreshRevs =
                o.recordStatus === 'ok' ||
                (r.status === 'stale' && (o.pair !== undefined || o.recordVerdict !== undefined));
            if (o.pair !== undefined) r.pair = o.pair;
            if (o.flows?.length) r.flows = mergeUnique(r.flows, o.flows);
            if (o.recordRevB !== undefined)
                r.revB = gitTry(['rev-parse', '--verify', `${o.recordRevB}^{commit}`], s.from) ?? o.recordRevB;
            else if ((!r.revB || refreshRevs) && item.commit) r.revB = item.commit;
            if (o.recordRevA !== undefined)
                r.revA = gitTry(['rev-parse', '--verify', `${o.recordRevA}^{commit}`], s.from) ?? o.recordRevA;
            else if ((!r.revA || refreshRevs) && item.commit) r.revA = parentOfCommit();
            if (o.recordVerdict !== undefined) r.verdict = o.recordVerdict;
            if (o.recordStatus !== undefined) r.status = o.recordStatus;
            else if (refreshRevs) r.status = 'ok';
            if (r.status !== 'stale') delete r.staleReason;
            item.record = r;
        }

        if (o.decisions?.length) s.decisions = mergeUnique(s.decisions, o.decisions);
        if (o.pending?.length || o.clearPending?.length)
            s.pending = mergeUnique(s.pending, o.pending ?? [], o.clearPending ?? []);
        updated = item;
    });
    const out = updated as IssueState;
    log(`#${out.number}: verdict=${out.verdict}${out.commit ? ` commit=${short(out.commit)}` : ''}`);

    return out;
};

export const sync = (o: { work: string; from?: string; log?: Log }): SyncChange[] => {
    const log = o.log ?? say;
    const cur = readPerfState(o.work);
    const from = o.from ? path.resolve(o.from) : cur.from;
    const repo = mainCheckout(from) ?? from;
    const commits = readBranchCommits(from, cur.base);
    let changes: SyncChange[] = [];
    savePerfState(o.work, repo, s => {
        s.from = from;
        const br = currentBranch(from);
        if (br !== 'HEAD') s.branch = br;
        changes = syncIssues(s.issues, commits);
    });
    if (!changes.length) {
        log('sync: all issue commits and evidence SHAs match HEAD');
    } else {
        for (const ch of changes) {
            const prefix = ch.kind === 'commit-updated' ? 'UPDATED' : 'STALE';
            log(`${prefix} #${ch.issue} (${ch.kind}): ${ch.detail}`);
        }
    }

    return changes;
};

export interface StaleEntry {
    issue: number;
    kind: 'profile' | 'record';
    reason: string;
}

export const staleEntries = (s: PerfWorkflowState): StaleEntry[] => {
    const out: StaleEntry[] = [];
    for (const i of s.issues) {
        if (i.profile?.status === 'stale')
            out.push({ issue: i.number, kind: 'profile', reason: i.profile.staleReason ?? 'superseded commit' });
        if (i.record?.status === 'stale')
            out.push({ issue: i.number, kind: 'record', reason: i.record.staleReason ?? 'superseded commit' });
    }

    return out;
};

const formatProfile = (p: ProfileState | undefined): string => {
    if (!p) return '–';
    const parts = [p.status.toUpperCase()];
    if (p.tool) parts.push(p.tool);
    if (p.run) parts.push(`\`${p.run}\``);
    if (p.staleReason) parts.push(`(${p.staleReason})`);

    return parts.join(' ');
};

const formatRecord = (r: RecordState | undefined): string => {
    if (!r) return '–';
    const parts = [r.status.toUpperCase()];
    if (r.pair) parts.push(`pair \`${r.pair}\``);
    if (r.flows.length) parts.push(`flows: ${r.flows.join(', ')}`);
    if (r.verdict) parts.push(r.verdict);
    if (r.staleReason) parts.push(`(${r.staleReason})`);

    return parts.join(' ');
};

export const renderStatusMarkdown = (work: string, s: PerfWorkflowState, deliver: DeliverState): string => {
    const prText = s.prUrl ?? (s.pr ? `#${s.pr}` : 'not opened');
    const lines: string[] = [
        `# perf-task-workflow state`,
        '',
        `Branch \`${s.branch}\` · PR ${prText} · base \`${s.base}\` · WORK \`${work}\``,
        '',
        '| issue | verdict | commit | profiled | recorded |',
        '| --- | --- | --- | --- | --- |',
    ];
    for (const i of s.issues) {
        const verdict = i.fixedBy ? `${i.verdict} (${i.fixedBy})` : i.verdict;
        const commit = i.commit
            ? `\`${short(i.commit)}\`${i.subject ? ` ${i.subject.replaceAll('|', '\\|')}` : ''}`
            : '–';
        lines.push(
            `| #${i.number} | ${verdict} | ${commit} | ${formatProfile(i.profile)} | ${formatRecord(i.record)} |`,
        );
    }

    const deliverLines: string[] = [];
    if (deliver.check) {
        deliverLines.push(
            `check: ${deliver.check.ok ? 'PASSED' : 'FAILED'} for \`${short(deliver.check.head)}\` (${deliver.check.behind} behind ${deliver.check.baseRef})`,
        );
    }
    if (deliver.push) {
        deliverLines.push(
            `push: \`${short(deliver.push.sha)}\` to \`${deliver.push.branch}\`${deliver.push.forced ? ' (forced)' : ''}`,
        );
    }
    const comments = deliver.comments ?? (deliver.comment ? { [DEFAULT_COMMENT_KEY]: deliver.comment } : undefined);
    if (comments) {
        for (const [k, c] of Object.entries(comments).sort(([a], [b]) => a.localeCompare(b)))
            deliverLines.push(`comment[${k}]: ${c.action} ${c.url} (id ${c.id})`);
    }
    if (deliver.ci) {
        deliverLines.push(
            `ci: ${deliver.ci.state} for \`${short(deliver.ci.head)}\`${deliver.ci.failed.length ? ` (failed: ${deliver.ci.failed.join(', ')})` : ''}`,
        );
    }
    if (deliverLines.length) {
        lines.push('', '## Delivery (`pr-deliver`)', '', ...deliverLines.map(l => `- ${l}`));
    }

    const stale = staleEntries(s);
    if (stale.length) {
        lines.push('', '## Stale evidence', '', ...stale.map(st => `- **#${st.issue} ${st.kind}**: ${st.reason}`));
    }
    if (s.decisions.length) lines.push('', `Decisions taken: ${s.decisions.join('; ')}`);
    if (s.pending.length) lines.push('', `Pending: ${s.pending.join('; ')}`);

    return `${lines.join('\n')}\n`;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: perf-task-workflow <command> (see the header of shared/perf-workflow.ts)
  init   --work W [--from DIR] --issues 31123,31124 [--branch NAME] [--base develop] [--pr N] [--pr-url URL] [--prep] [--dry-run]
  issue  <N> --work W [--verdict …] [--fixed-by …] [--commit SHA] [--subject …] [--behaviour-diff …]
         [--profile-tool …] [--profile-run …] [--profile-rev-a SHA] [--profile-rev-b SHA] [--profile-status ok|stale|skipped]
         [--pair …] [--flow …] [--record-rev-a SHA] [--record-rev-b SHA] [--record-verdict …] [--record-status ok|stale|skipped]
  sync   --work W [--from DIR]
  status --work W [--md | --json]`;

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                from: { type: 'string' },
                issues: { type: 'string' },
                branch: { type: 'string' },
                base: { type: 'string' },
                pr: { type: 'string' },
                'pr-url': { type: 'string' },
                prep: { type: 'boolean', default: false },
                'dry-run': { type: 'boolean', default: false },
                verdict: { type: 'string' },
                'fixed-by': { type: 'string' },
                commit: { type: 'string' },
                subject: { type: 'string' },
                'behaviour-diff': { type: 'string' },
                'profile-tool': { type: 'string' },
                'profile-run': { type: 'string' },
                'profile-rev-a': { type: 'string' },
                'profile-rev-b': { type: 'string' },
                'profile-status': { type: 'string' },
                pair: { type: 'string' },
                flow: { type: 'string', multiple: true },
                'record-rev-a': { type: 'string' },
                'record-rev-b': { type: 'string' },
                'record-verdict': { type: 'string' },
                'record-status': { type: 'string' },
                decision: { type: 'string', multiple: true },
                pending: { type: 'string', multiple: true },
                'clear-pending': { type: 'string', multiple: true },
                md: { type: 'boolean', default: false },
                json: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${(e as Error).message}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    try {
        const work = checkWork(o.work);
        switch (positionals[0]) {
            case 'init': {
                const from = o.from ? path.resolve(o.from) : checkoutHere();
                const pr = o.pr === undefined ? undefined : Number(o.pr);
                if (pr !== undefined && !(Number.isInteger(pr) && pr > 0))
                    throw new PrepError('--pr is a PR number', 2);
                await init({
                    work,
                    from,
                    ...(o.issues ? { issues: parseIssues(o.issues) } : {}),
                    ...(o.branch ? { branch: o.branch } : {}),
                    ...(o.base ? { base: o.base } : {}),
                    ...(pr !== undefined ? { pr } : {}),
                    ...(o['pr-url'] ? { prUrl: o['pr-url'] } : {}),
                    prep: o.prep,
                    dryRun: o['dry-run'],
                    ...(o.decision ? { decisions: o.decision } : {}),
                    ...(o.pending ? { pending: o.pending } : {}),
                    ...(o['clear-pending'] ? { clearPending: o['clear-pending'] } : {}),
                });

                return 0;
            }
            case 'issue': {
                const rawNum = positionals[1]?.replace(/^#/, '');
                const num = Number(rawNum);
                if (!rawNum || !Number.isInteger(num) || num <= 0)
                    throw new PrepError(`issue <N> requires a positive issue number, not ${positionals[1] ?? ''}`, 2);
                if (o.verdict !== undefined && !isVerdict(o.verdict))
                    throw new PrepError(
                        `--verdict must be pending|relevant|already-fixed|changed, not ${o.verdict}`,
                        2,
                    );
                if (o['profile-status'] !== undefined && !isEvidenceStatus(o['profile-status']))
                    throw new PrepError(`--profile-status must be ok|stale|skipped, not ${o['profile-status']}`, 2);
                if (o['record-status'] !== undefined && !isEvidenceStatus(o['record-status']))
                    throw new PrepError(`--record-status must be ok|stale|skipped, not ${o['record-status']}`, 2);
                updateIssue({
                    work,
                    issue: num,
                    ...(o.verdict ? { verdict: o.verdict } : {}),
                    ...(o['fixed-by'] ? { fixedBy: o['fixed-by'] } : {}),
                    ...(o.commit ? { commit: o.commit } : {}),
                    ...(o.subject ? { subject: o.subject } : {}),
                    ...(o['behaviour-diff'] ? { behaviourDiff: o['behaviour-diff'] } : {}),
                    ...(o['profile-tool'] ? { profileTool: o['profile-tool'] } : {}),
                    ...(o['profile-run'] ? { profileRun: o['profile-run'] } : {}),
                    ...(o['profile-rev-a'] ? { profileRevA: o['profile-rev-a'] } : {}),
                    ...(o['profile-rev-b'] ? { profileRevB: o['profile-rev-b'] } : {}),
                    ...(o['profile-status'] ? { profileStatus: o['profile-status'] } : {}),
                    ...(o.pair ? { pair: o.pair } : {}),
                    ...(o.flow ? { flows: o.flow } : {}),
                    ...(o['record-rev-a'] ? { recordRevA: o['record-rev-a'] } : {}),
                    ...(o['record-rev-b'] ? { recordRevB: o['record-rev-b'] } : {}),
                    ...(o['record-verdict'] ? { recordVerdict: o['record-verdict'] } : {}),
                    ...(o['record-status'] ? { recordStatus: o['record-status'] } : {}),
                    ...(o.decision ? { decisions: o.decision } : {}),
                    ...(o.pending ? { pending: o.pending } : {}),
                    ...(o['clear-pending'] ? { clearPending: o['clear-pending'] } : {}),
                });

                return 0;
            }
            case 'sync': {
                sync({ work, ...(o.from ? { from: o.from } : {}) });

                return 0;
            }
            case 'status': {
                const s = readPerfState(work);
                const deliver = readDeliverState(work);
                if (o.json) {
                    say(JSON.stringify({ perf: s, deliver, stale: staleEntries(s) }, null, 2));
                } else {
                    process.stdout.write(renderStatusMarkdown(work, s, deliver));
                }

                return 0;
            }
        }
    } catch (e) {
        if (e instanceof PrepError) {
            console.error(`FATAL: ${e.message}`);

            return e.exitCode;
        }
        throw e;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
