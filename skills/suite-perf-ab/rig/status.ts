/**
 * Where a run stands, at once: what is running (pass, session, side, stage and how long it has
 * run, rate, iteration, phase), sessions done, failed and to go, elapsed time, ETA and finish
 * time, the last finished session, and the build while one is going. It flags a plan or session
 * whose pid is gone while its state says running (crashed or killed) and a session snapshot older
 * than 2 min (stuck: run.mjs writes one at least every 30 s while it lives). With no plan running:
 * the last plan's final state and whether summary.json is newer than the last session; sessions
 * run without a plan: their records and the newest progress file. A plan-status.json from before
 * pids were recorded reads as finished or unknown, never running.
 *
 *   node status.ts --run=<name|dir> [--json] [--watch[=<s>]] [--events [--every=30]]
 *
 * Reads run.json, out/plan-status.json, out/progress/<session>.json, build-status.json and the
 * machine slot's queue ($PERF_AB_HOME/locks/machine: which run's session or build has the machine,
 * how many wait — other runs included), prints at most 9 lines and exits. --watch re-prints every <s> seconds (default 5) until the plan ends:
 * for the user's terminal tab (run it there, not with ! in the Claude prompt: a ! check re-enters the
 * conversation and the agent's reply re-reads the whole context), never as an agent's foreground wait.
 * Both wait up to a minute for a plan that is about to start.
 *
 * --events: for an agent's Monitor tool. Polls every --every seconds (30) and prints one line per
 * event: a pass starting (with the pass that ended, its outcome, every pass's state and expected
 * finish for the checklist), a power-wait starting and passing 10 minutes (ask the user), and every
 * end state — finished, failed, interrupted, stalled (no update for 2 min), plan process gone — after
 * which it exits. Each line wakes the agent: one model call, ~6-10 a run. Runs inside the sandbox.
 */
import fs from 'node:fs';
import path from 'node:path';

import { type Ticket, bridgedQueue, holderText } from '../../../shared/lock.ts';
import { tryReadJsonFile } from '../../../shared/parse.ts';
import {
    SESSION_FILE,
    alive,
    clock,
    dur,
    estText,
    exists,
    loadRun,
    parseArgs,
    progressText,
    sleep,
    strArg,
} from './lib.ts';
import {
    type BuildStatus,
    BuildStatusSchema,
    type FailedPass,
    type LoadedRun,
    type PlanCurrent,
    type PlanPassRow,
    type PlanSessionEntry,
    PlanStatusSchema,
    type PlanTotals,
    type SessionProgress,
    SessionProgressSchema,
    SessionRecordBriefSchema,
} from './schemas.ts';

const USAGE = 'usage: node status.ts --run=<name|dir> [--json] [--watch[=<s>]] [--events [--every=30]]';
const STALE_MS = 120000;
const ENDED = ['done', 'failed', 'interrupted'];

const at = (isoStr: string | null | undefined): number | null => {
    if (!isoStr) return null;
    const t = Date.parse(isoStr);

    return Number.isFinite(t) ? t : null;
};
const atMs = (isoStr: string | null | undefined): number => at(isoStr) ?? 0;
const mtime = (f: string): number | null => {
    try {
        return fs.statSync(f).mtimeMs;
    } catch {
        return null;
    }
};
const iso = (t: number | null): string | null => (t !== null ? new Date(t).toISOString() : null);

interface PlanSnapshot {
    state: string;
    file: string | undefined;
    pid: number | null;
    alive: boolean | null;
    startedAt: string | null;
    updatedAt: string | null;
    finishedAt: string | null;
    elapsedMs: number | null;
    totals: PlanTotals;
    total: number;
    toGo: number;
    failed: string[];
    passes: PlanPassRow[];
    failedPasses: Record<string, FailedPass>;
    powerWaitMs: number;
    log: string | null;
    interrupted: string[];
    discards: number;
    gateWaitMs: number;
    etaMs: number | null;
    etaAt: string | null;
    etaRough: boolean;
}

type StatusCurrent = PlanCurrent &
    SessionProgress & {
        elapsedMs?: number | null;
    };

type StatusBuild = BuildStatus & {
    running: boolean;
};

interface StatusSnapshot {
    run: string;
    at: string | null;
    plan: PlanSnapshot | null;
    current: StatusCurrent | null;
    last: PlanSessionEntry | null;
    latest: SessionProgress | null;
    build: StatusBuild | null;
    problems: string[];
    planProblems: string[];
    machine: {
        holder: Ticket;
        waiting: Ticket[];
        mine: number;
    } | null;
    summary: {
        at: string | null;
        lastSessionAt: string | null;
        newer: boolean | null;
    };
    records?: {
        total: number;
        complete: number;
    };
}

const makeSnapshot = (run: LoadedRun, outDir: string): StatusSnapshot => {
    const now = Date.now();
    const ps = tryReadJsonFile(PlanStatusSchema, path.join(outDir, 'plan-status.json'));
    const build = tryReadJsonFile(BuildStatusSchema, path.join(run.dir, 'build-status.json'));
    const progDir = path.join(outDir, 'progress');
    const progress = (id: string): SessionProgress | null =>
        tryReadJsonFile(SessionProgressSchema, path.join(progDir, `${id}.json`));
    const newest =
        (exists(progDir)
            ? fs
                  .readdirSync(progDir)
                  .filter(f => f.endsWith('.json'))
                  .map(f => tryReadJsonFile(SessionProgressSchema, path.join(progDir, f)))
                  .filter((p): p is SessionProgress => p !== null)
            : []
        ).toSorted((a, b) => atMs(b.updatedAt) - atMs(a.updatedAt))[0] ?? null;
    const sessionFiles = exists(outDir) ? fs.readdirSync(outDir).filter(f => SESSION_FILE.test(f)) : [];
    const maxSessionMtime = Math.max(0, ...sessionFiles.map(f => mtime(path.join(outDir, f)) ?? 0));
    const lastSessionAt = maxSessionMtime > 0 ? maxSessionMtime : null;
    const summaryAt = mtime(path.join(run.dir, 'summary.json'));
    // the machine slot, all runs: holder first, then the waiting line
    const q = bridgedQueue('machine');
    const runId = run.id || path.basename(run.dir);
    const holder = q[0];
    const s: StatusSnapshot = {
        run: runId,
        at: iso(now),
        plan: null,
        current: null,
        last: null,
        latest: null,
        build: null,
        problems: [],
        planProblems: [],
        machine: holder
            ? {
                  holder,
                  waiting: q.slice(1),
                  mine: q.filter(t => t.run === runId).length,
              }
            : null,
        summary: {
            at: iso(summaryAt),
            lastSessionAt: iso(lastSessionAt),
            newer: summaryAt !== null && lastSessionAt !== null ? summaryAt >= lastSessionAt : null,
        },
    };
    // a session writes its snapshot at least every 30 s while it lives: stuck = stale or its pid gone
    const stale = (t: number | null, what: string): void => {
        if (t !== null && now - t > STALE_MS) s.problems.push(`no update for ${dur(now - t)} (${what}) — stuck?`);
    };
    const checkSession = (p: SessionProgress | null | undefined, what: string): void => {
        if (!p || (p.stage !== undefined && ENDED.includes(p.stage))) return;
        if (alive(p.pid) === false)
            s.problems.push(
                `session ${p.session ?? '?'} pid ${p.pid ?? '?'} is gone at stage ${p.stage ?? '?'} — it crashed or was killed; see out/${p.session ?? '?'}.log`,
            );
        else stale(at(p.updatedAt), what);
    };

    if (ps) {
        // plan-status.json from before pid/state existed: finished, or unknown — never running
        const state = ps.pid
            ? ps.state || 'running'
            : ps.finished
              ? (ps.failed ?? []).length
                  ? 'failed'
                  : 'finished'
              : 'unknown';
        const total = ps.total ?? 0;
        const totals: PlanTotals = ps.totals ?? {
            toRun: total - (ps.skipped ?? 0),
            done: ps.done ?? 0,
            failed: (ps.failed ?? []).length,
            skipped: ps.skipped ?? 0,
        };
        const started = at(ps.startedAt ?? ps.started);
        const finishedMs = at(ps.finished);
        const running = state === 'running';
        const etaMsVal = at(ps.etaAt);
        s.plan = {
            state,
            file: ps.plan,
            pid: ps.pid ?? null,
            alive: alive(ps.pid),
            startedAt: iso(started),
            updatedAt: ps.updatedAt ?? null,
            finishedAt: ps.finished ?? null,
            elapsedMs: running
                ? started !== null
                    ? now - started
                    : null
                : (ps.elapsedMs ?? (finishedMs !== null && started !== null ? finishedMs - started : null)),
            totals,
            total,
            toGo: totals.toRun - totals.done - totals.failed - (totals.notRun ?? 0),
            failed: ps.failed ?? [],
            passes: ps.passes ?? [],
            failedPasses: ps.failedPasses ?? {},
            powerWaitMs: ps.powerWaitMs ?? 0,
            log: ps.log ?? null,
            interrupted: (ps.sessions ?? []).filter(x => x.state === 'interrupted').map(x => x.id),
            // the performance-core gate: discarded iterations and the wait, finished sessions plus the running one
            discards: (ps.discards ?? 0) + (ps.current?.discards ?? 0),
            gateWaitMs: ps.gateWaitMs ?? 0,
            etaMs: running ? (etaMsVal !== null ? Math.max(0, etaMsVal - now) : null) : null,
            etaAt: running ? (ps.etaAt ?? null) : null,
            etaRough: Boolean(ps.etaRough),
        };
        const cur = ps.current;
        if (cur?.id) {
            // the progress file is fresher than the plan's copy of it
            const curStarted = at(cur.startedAt);
            const prog = progress(cur.id);
            s.current = {
                ...cur,
                ...prog,
                elapsedMs: curStarted !== null ? now - curStarted : null,
            };
        } else if (cur?.waiting) {
            s.current = cur;
        }
        const ended = (ps.sessions ?? [])
            .filter(x => Boolean(x.endedAt))
            .toSorted((a, b) => atMs(b.endedAt) - atMs(a.endedAt))[0];
        if (ended) s.last = ended;
        if (running && s.plan.alive === false)
            s.problems.push(
                `plan pid ${ps.pid ?? '?'} is gone but its state says running — it crashed or was killed; run plan.mjs again to resume`,
            );
        else if (running && s.current?.session)
            checkSession(
                s.current,
                `${s.current.id ?? s.current.session} ${progressText(s.current)}; see out/${s.current.log ? path.basename(s.current.log) : `${s.current.id ?? s.current.session}.log`}`,
            );
        else if (running) stale(at(ps.updatedAt), s.current?.id ? `${s.current.id} starting` : 'between sessions');
        // a session run by hand after the plan
        if (!running && newest && atMs(newest.startedAt) > atMs(ps.updatedAt)) s.latest = newest;
    } else {
        s.latest = newest;
        // sessions without a plan: what their records say
        const recs = sessionFiles
            .map(f => tryReadJsonFile(SessionRecordBriefSchema, path.join(outDir, f)))
            .filter((d): d is NonNullable<typeof d> => d !== null);
        s.records = { total: sessionFiles.length, complete: recs.filter(d => d.complete === true).length };
    }
    if (s.latest) checkSession(s.latest, `${s.latest.session ?? '?'} ${progressText(s.latest)}`);
    if (!s.last && !ps?.sessions) {
        // older plans and sessions without a plan: the newest session record
        const f = sessionFiles.toSorted(
            (a, b) => (mtime(path.join(outDir, b)) ?? 0) - (mtime(path.join(outDir, a)) ?? 0),
        )[0];
        if (f) {
            const rec = tryReadJsonFile(SessionRecordBriefSchema, path.join(outDir, f));
            s.last = {
                id: f.slice(0, -5),
                endedAt: iso(mtime(path.join(outDir, f))),
                complete: rec?.complete === true,
            };
        }
    }
    // what --events treats as a stalled or crashed plan: the plan's and its sessions' problems, not a build's
    s.planProblems = s.problems.slice();
    const buildUpdatedMs = at(build?.updatedAt);
    if (build && (build.state !== 'finished' || (buildUpdatedMs !== null && now - buildUpdatedMs < 15 * 60000))) {
        // a build only runs while its pid lives (build.mjs marks Ctrl+C / SIGTERM as interrupted)
        const buildRunning = build.state === 'running' && alive(build.pid) !== false;
        s.build = { ...build, running: buildRunning };
        if (build.state === 'running' && !buildRunning)
            s.problems.push(
                `build pid ${build.pid ?? '?'} is gone but its state says running — it crashed or was killed`,
            );
        else if (buildRunning) stale(buildUpdatedMs, `build ${build.side ?? ''} ${build.step ? build.step.name : ''}`);
    }

    return s;
};

const lines = (s: StatusSnapshot): string[] => {
    const out: string[] = [];
    const P = s.plan;
    const c = s.current;
    if (P) {
        const name = path.basename(P.file || 'plan.json');
        if (P.state === 'running') {
            out.push(
                `plan ${s.run} · running · pid ${P.pid ?? '?'} · ${name} · started ${P.startedAt ? clock(P.startedAt) : '?'}`,
            );
            if (c?.id) {
                const stageMs = at(c.stageAt);
                const estObj =
                    c.estMs === null || c.estMs === undefined
                        ? null
                        : { ms: c.estMs, ...(c.estRough !== undefined ? { rough: c.estRough } : {}) };
                out.push(
                    `now  ${c.pass ?? ''} · ${c.id} (${c.side ?? '?'}) · ${progressText(c)}${stageMs !== null && !c.gate ? ` · stage ${dur(Date.now() - stageMs)}` : ''} · ${dur(c.elapsedMs)} of est ${estText(estObj)}${c.discards ? ` · ${c.discards} discarded` : ''}`,
                );
            } else if (c?.waiting === 'power') {
                const sinceMs = at(c.since);
                const waitedMs = sinceMs !== null ? Date.now() - sinceMs : null;
                out.push(
                    `now  power-wait before ${c.next ?? '?'} (${c.pass ?? '?'}): ${c.power?.text || 'not on AC'} since ${c.since ? clock(c.since) : '?'} · ${dur(waitedMs)}${waitedMs !== null && waitedMs >= 600000 ? ' — over 10 min: plug in, or tell the agent' : ''}`,
                );
            } else if (c?.waiting)
                out.push(
                    `now  waiting for load ${c.load ?? '?'} ≤ ${c.maxLoad ?? '?'} since ${c.since ? clock(c.since) : '?'}`,
                );
            else out.push('now  between sessions');
            out.push(
                `sessions ${P.totals.done} done, ${P.totals.failed} failed, ${P.toGo} to go (of ${P.totals.toRun}; ${P.totals.skipped} complete before${P.totals.notRun ? `; ${P.totals.notRun} not run: failed passes` : ''})${P.discards ? ` · ${P.discards} iteration${P.discards === 1 ? '' : 's'} discarded` : ''}`,
            );
            out.push(
                `time ${dur(P.elapsedMs, true)} elapsed · ${P.etaMs === null ? 'ETA after the first session' : `ETA ${estText({ ms: P.etaMs, rough: P.etaRough }, true)} · finish ≈ ${P.etaAt ? clock(P.etaAt) : '?'}`}`,
            );
        } else if (P.state === 'unknown') {
            out.push(
                `plan ${s.run} · state unknown (plan-status.json from an older rig, no pid) · started ${P.startedAt ? clock(P.startedAt) : '?'} · ${name}`,
            );
        } else {
            const endedAt = P.finishedAt || P.updatedAt;
            out.push(
                `plan ${s.run} · ${P.state}${endedAt ? ` ${clock(endedAt)}` : ''} · took ${dur(P.elapsedMs, true)} · ${name}`,
            );
            out.push(
                `sessions ${P.totals.done} done, ${P.totals.failed} failed${P.failed.length ? ` (${P.failed.join(', ')})` : ''}, ${P.totals.skipped} complete before${P.toGo > 0 || P.totals.notRun ? `, ${P.toGo + (P.totals.notRun ?? 0)} not run` : ''}${P.interrupted.length ? ` (interrupted in ${P.interrupted.join(', ')}: run the plan again to resume)` : ''}${P.discards || P.gateWaitMs >= 1000 ? ` · ${P.discards} discarded, waited ${dur(P.gateWaitMs)} for performance cores` : ''}`,
            );
        }
        const fp = Object.entries(P.failedPasses);
        if (fp.length)
            out.push(`failed passes: ${fp.map(([n, f]) => `${n} — ${f.reason} (${f.session})`).join(' · ')}`);
    } else if (s.records?.total) {
        out.push(
            `run ${s.run} · no plan has run here · ${s.records.total} session records, ${s.records.complete} complete`,
        );
    } else {
        out.push(`run ${s.run} · ${s.latest ? 'no plan and no session record yet' : 'nothing has run here yet'}`);
    }
    if (s.last)
        out.push(
            `last ${s.last.id}${s.last.exit !== undefined && s.last.exit !== null ? ` exit ${s.last.exit} in ${dur(s.last.durationMs)}${s.last.iterations !== undefined ? ` · ${s.last.iterations} iterations` : ''}` : s.last.complete ? ' complete' : ' incomplete'} · ${s.last.endedAt ? clock(s.last.endedAt) : '?'}`,
        );
    if (s.latest) {
        const l = s.latest;
        const stageMs = at(l.stageAt);
        const live =
            (l.stage === undefined || !ENDED.includes(l.stage)) && stageMs !== null
                ? ` · stage ${dur(Date.now() - stageMs)}`
                : '';
        out.push(
            `${P ? 'since the plan' : 'session'} ${l.session ?? '?'} (${l.side ?? '?'}) · ${progressText(l)}${live} · ${l.unitsDone ?? 0}/${l.unitsTotal ?? 0} iterations${l.discards ? `, ${l.discards} discarded` : ''} · updated ${l.updatedAt ? clock(l.updatedAt) : '?'}`,
        );
    }
    const lastSessionAt = s.summary.lastSessionAt;
    if (P?.state !== 'running' && lastSessionAt) {
        const m = s.summary;
        out.push(
            !m.at
                ? 'summary.json missing — run aggregate.mjs'
                : m.newer === false
                  ? `summary.json ${clock(m.at)} is older than the last session (${clock(lastSessionAt)}) — run aggregate.mjs`
                  : `summary.json ${clock(m.at)}, newer than the last session`,
        );
    }
    const b = s.build;
    if (b) {
        const stepStarted = at(b.step?.startedAt);
        const errFirst = b.error ? (b.error.split('\n')[0] ?? '').slice(0, 120) : '';
        out.push(
            b.running && b.step
                ? `build ${b.side ?? ''} ${b.step.i}/${b.step.n} ${b.step.name} · ${dur(stepStarted !== null ? Date.now() - stepStarted : null)}${b.step.estMs ? ` of ≈ ${dur(b.step.estMs)}` : ''}${b.etaMs !== null && b.etaMs !== undefined && b.etaAt ? ` · build ETA ≈ ${clock(b.etaAt)}` : ''}`
                : `build ${b.state === 'running' ? 'stopped (pid gone)' : b.state}${b.updatedAt ? ` ${clock(b.updatedAt)}` : ''}${errFirst ? `: ${errFirst}` : ''}`,
        );
    }
    const m = s.machine;
    if (m && (m.waiting.length || m.holder.run !== s.run)) {
        out.push(
            `machine ${holderText(m.holder)}${
                m.waiting.length
                    ? ` · ${m.waiting.length} waiting (${m.waiting
                          .slice(0, 3)
                          .map(t => `${t.label || t.kind || 'job'}${t.run && t.run !== s.run ? ` of ${t.run}` : ''}`)
                          .join(', ')}${m.waiting.length > 3 ? ', …' : ''})`
                    : ''
            }`,
        );
    }
    if (b?.waiting)
        out.push(
            `build waiting for ${b.waiting.lock === 'machine' ? 'the machine' : 'the clone'} · ${b.waiting.holder} · since ${b.waiting.since ? clock(b.waiting.since) : '?'}`,
        );
    for (const p of s.problems) out.push(`! ${p}`);

    return out.slice(0, 9);
};

const main = async (): Promise<void> => {
    const args = parseArgs();
    if (args['help']) {
        console.log(USAGE);

        return;
    }
    const run = loadRun(strArg(args['run']));
    const OUT = path.join(run.dir, 'out');
    const snapshot = (): StatusSnapshot => makeSnapshot(run, OUT);
    const asJson = Boolean(args['json']);
    const print = (s: StatusSnapshot): void => console.log(asJson ? JSON.stringify(s, null, 1) : lines(s).join('\n'));
    const T0 = Date.now();
    // a watcher started together with the plan: the plan may not have written its status yet
    const GRACE_MS = 60000;
    const going = (s: StatusSnapshot): boolean =>
        (s.plan?.state === 'running' && s.plan.alive !== false) || Boolean(s.build?.running);
    const beforeStart = (s: StatusSnapshot): boolean =>
        Date.now() - T0 < GRACE_MS && !going(s) && !(s.plan && atMs(s.plan.updatedAt) >= T0);

    /** One line per event for the Monitor tool; exits on an end state (see the header). */
    const events = async (): Promise<void> => {
        const rawEvery = args['every'];
        const everyVal =
            typeof rawEvery === 'number' && Number.isFinite(rawEvery) ? rawEvery : Number(strArg(rawEvery) ?? 30);
        const every = Math.max(5, everyVal) * 1000;
        let lastPass: string | null = null;
        let powerSince: number | null = null;
        let powerAsked = false;
        const passList = (P: PlanSnapshot): string =>
            P.passes
                .map(
                    x =>
                        `${x.name} ${x.state === 'done' ? '✓' : x.state === 'failed' ? '✗' : x.state === 'running' ? `▶ ≈${x.finishAt ? clock(x.finishAt) : '?'}` : `≈${x.finishAt ? clock(x.finishAt) : '?'}`}${x.rough ? '~' : ''}`,
                )
                .join(' · ');
        const say = (text: string): void => console.log(`${clock(Date.now())} ${text}`);
        for (;;) {
            const s = snapshot();
            const P = s.plan;
            if (!P || beforeStart(s)) {
                if (Date.now() - T0 >= GRACE_MS) {
                    say(`no plan running on ${s.run} — nothing to watch`);

                    return;
                }
                await sleep(5000);
                continue;
            }
            const eta = P.etaAt ? ` · plan ETA ≈ ${clock(P.etaAt)}${P.etaRough ? ' (rough)' : ''}` : '';
            const done = `${P.totals.done + P.totals.skipped}/${P.total}`;
            if (P.state !== 'running' || P.alive === false || s.planProblems.length) {
                const fp = Object.entries(P.failedPasses)
                    .map(([n, f]) => `${n} — ${f.reason}`)
                    .join('; ');
                if (P.state === 'running')
                    say(
                        `${P.alive === false ? 'plan process gone' : 'stalled'}: ${s.planProblems.join('; ')} · ${done} done · run plan.mjs again to resume`,
                    );
                else
                    say(
                        `plan ${P.state}${P.state === 'interrupted' ? ' — run plan.mjs again to resume' : ''} · ${P.totals.done} run, ${P.totals.failed} failed${P.totals.notRun ? `, ${P.totals.notRun} not run` : ''}, ${P.totals.skipped} before · took ${dur(P.elapsedMs, true)}${fp ? ` · failed passes: ${fp}` : ''} · the brief is at the end of ${P.log ? path.relative(run.dir, P.log) : 'the plan output'}${P.passes.length ? ` · ${passList(P)}` : ''}`,
                    );

                return;
            }
            const c = s.current;
            const pass = c?.pass;
            if (pass && pass !== lastPass) {
                const row = P.passes.find(x => x.name === pass);
                const prev = lastPass ? P.passes.find(x => x.name === lastPass) : undefined;
                say(
                    `pass ${pass}${row ? ` (${row.role ?? '?'}) · ${row.sessions ?? '?'} sessions · ≈ ${row.finishAt ? clock(row.finishAt) : '?'}${row.rough ? ' (rough: another workload)' : ''}` : ''} started${prev ? ` · ${prev.name} ${prev.state}${prev.reason ? ` — ${prev.reason}` : ''}` : ''} · ${done} done${eta} · ${passList(P)}`,
                );
                lastPass = pass;
            }
            if (c?.waiting === 'power') {
                const since = at(c.since);
                if (powerSince !== since) {
                    powerSince = since;
                    powerAsked = false;
                    say(
                        `power-wait before ${c.next ?? '?'}: ${c.power?.text || 'not on AC'} — timing waits for AC power`,
                    );
                } else if (!powerAsked && since !== null && Date.now() - since >= 600000) {
                    powerAsked = true;
                    say(
                        `power-wait over 10 min before ${c.next ?? '?'} (${c.power?.text || 'not on AC'}) — ask the user to plug in`,
                    );
                }
            } else {
                powerSince = null;
            }
            await sleep(every);
        }
    };

    if (args['events'] !== undefined) {
        await events();
    } else if (args['watch'] === undefined) {
        print(snapshot());
    } else {
        const rawWatch = args['watch'];
        const every = (typeof rawWatch === 'number' && rawWatch > 0 ? rawWatch : 5) * 1000;
        for (;;) {
            const s = snapshot();
            if (process.stdout.isTTY && !asJson) process.stdout.write('\x1b[2J\x1b[H');
            print(s);
            if (!going(s) && !beforeStart(s)) break;
            await sleep(every);
        }
    }
};

if (import.meta.main) await main();
