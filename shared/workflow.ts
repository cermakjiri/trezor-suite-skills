/**
 * pr-e2e-workflow: a PR from its diff to e2e tests that show its effect, verified against its base and delivered,
 * as a chain of the other skills' steps with a checkpoint in WORK/work.json after each, so a session killed mid-run
 * goes on from the step it was in.
 *
 *   pr-e2e-workflow start <pr> --work W --from <checkout> [--target web,desktop] [--model T3W1,T3T1] [--repeat 3]
 *                   [--suite <states checkout>] [--push] [--comment --agent "<Model> <Version>"]
 *   pr-e2e-workflow next --work W [--json]     where it stands and what comes next: a step `run` does, or the agent's
 *   pr-e2e-workflow run --work W               runs the steps from the first one not done until one needs the agent
 *   pr-e2e-workflow tests --work W -- <test files, relative to suite/e2e>     the tests the agent wrote
 *
 * `start` again on the same WORK changes the options and keeps the checkpoints; --push and --comment say the user
 * asked for those GitHub writes, and nothing is pushed or commented without them.
 *
 *   step       by     done when
 *   env        run    suite-env variant: base and PR builds of each target, for the PR's head on GitHub now
 *   context    run    pr-scenarios context: WORK/scenarios/context.md
 *   scenarios  agent  WORK/scenarios/scenarios.json passes pr-scenarios check
 *   confirm    agent  each scenario confirmed (pr-scenarios explore, record, compare) as expected on its targets
 *   tests      agent  the tests are written in --from (suite-e2e-author) and named with `tests`
 *   gate       run    suite-e2e gate: lint, type-check, each model × --repeat on each target
 *   verify     run    suite-ab-verify run: the new tests and the scenarios' existing e2e tests on base and PR
 *   check      run    pr-deliver check: HEAD (the tests committed) against the base's tip, type-check, unit tests, lint
 *   push       run    pr-deliver push, when started with --push
 *   comment    run    pr-deliver comment with the results, when started with --comment (else skipped)
 *   ci         run    pr-deliver ci --wait: the PR's checks pass
 *
 * A step's checkpoint holds a fingerprint of what it ran on (the PR's head, the scenarios, the test files, the options)
 * chained with the step before it, so a change upstream (new commits on the PR, an edited test) makes the steps after
 * it run again. `run` marks the step it is in; when a later `next` or `run` finds the mark of a process that is gone,
 * it says the run was killed there, and that step runs again: each step is safe to repeat.
 * One run of a WORK at a time: a second `run` waits for the first.
 * Exit codes: 0 done or waiting for the agent, 1 a step failed, 2 usage or a refusal, 3 CI still pending.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { errorMessage } from './errors.ts';
import { isObj, isStr, isStrs } from './guards.ts';
import { main as abMain } from './abverify.ts';
import { type Target, find, parseTargets } from './builds.ts';
import { isAgentName, main as deliverMain } from './deliver.ts';
import { MODELS, main as e2eMain, testFiles } from './e2e-run.ts';
import { type Scenario, check as checkScenarios, main as scenariosMain, readScenarios } from './scenarios.ts';
import { withLock } from './lock.ts';
import { main as envMain, checkWork, isAlive, readWork, updateWork } from './suite-env.ts';
import { PrepError, git, mainCheckout } from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const quiet: Log = () => undefined;

// ------------------------------------------------------------------ state (work.json's `workflow`)
export interface WorkflowState {
    v: 1;
    pr: number;
    from: string;
    suite?: string;
    targets: Target[];
    models: string[];
    repeat: number;
    /** the user asked for these GitHub writes */
    push: boolean;
    comment: boolean;
    agent?: string;
    tests: string[];
    steps: Record<string, { at: string; fingerprint: string }>;
    running?: { step: string; pid: number; at: string };
}
const isState = (v: unknown): v is WorkflowState =>
    isObj(v) &&
    v.v === 1 &&
    Number.isInteger(v.pr) &&
    isStr(v.from) &&
    (v.suite === undefined || isStr(v.suite)) &&
    isStrs(v.targets) &&
    v.targets.every(t => t === 'web' || t === 'desktop') &&
    isStrs(v.models) &&
    Number.isInteger(v.repeat) &&
    typeof v.push === 'boolean' &&
    typeof v.comment === 'boolean' &&
    (v.agent === undefined || isStr(v.agent)) &&
    isStrs(v.tests) &&
    isObj(v.steps) &&
    Object.values(v.steps).every(c => isObj(c) && isStr(c.at) && isStr(c.fingerprint)) &&
    (v.running === undefined ||
        (isObj(v.running) && isStr(v.running.step) && Number.isInteger(v.running.pid) && isStr(v.running.at)));
const stateOf = (work: string): WorkflowState => {
    const w = readWork(work);
    if (w?.workflow === undefined) throw new PrepError(`no workflow in ${work}: pr-e2e-workflow start first`, 2);
    if (!isState(w.workflow)) throw new PrepError(`${work}/work.json has a workflow this file did not write`, 1);

    return w.workflow;
};
const saveState = (work: string, fn: (s: WorkflowState) => void): void => {
    const s = stateOf(work);
    updateWork(work, mainCheckout(s.from) ?? s.from, w => {
        if (!isState(w.workflow)) throw new PrepError(`${work}/work.json lost its workflow`, 1);
        fn(w.workflow);
    });
};

// ------------------------------------------------------------------ the steps
export interface Ctx {
    work: string;
    s: WorkflowState;
    /** the PR's head on GitHub now, or null offline (then the head the WORK has) */
    head: () => string | null;
}
type StepId =
    | 'env'
    | 'context'
    | 'scenarios'
    | 'confirm'
    | 'tests'
    | 'gate'
    | 'verify'
    | 'check'
    | 'push'
    | 'comment'
    | 'ci';
export interface Step {
    id: StepId;
    by: 'run' | 'agent';
    /** what its checkpoint covers besides the step before it, read now (never what the step itself makes) */
    inputs: (c: Ctx) => string;
    /** a `run` step's outputs are still there (a removed build, a deleted file): else it runs again */
    valid?: (c: Ctx) => boolean;
    /** an agent step's task while it is not done; for a `run` step, what has to happen before it can run */
    blocked?: (c: Ctx) => Promise<string | null>;
    /** why the step does not apply: it then counts as done */
    skip?: (c: Ctx) => string | null;
    /** what it runs, as an agent would type it */
    command?: (c: Ctx) => string;
    run?: (c: Ctx) => Promise<number>;
}

const cli = (skill: string, script: string, args: string): string =>
    `bash ~/.claude/skills/${skill}/scripts/${script}.sh ${args}`;
const hash = (parts: string[]): string => createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
/** Every file under suite/e2e of a checkout, tracked or not (not ignored ones), by path and content. */
const e2eHash = (from: string): string => {
    const files = git(['ls-files', '-c', '-o', '--exclude-standard', '--', 'suite/e2e'], from)
        .split('\n')
        .filter(Boolean)
        .sort();
    const h = createHash('sha256');
    for (const f of files) {
        const p = path.join(from, f);
        h.update(`${f}\u0000`);
        if (fs.existsSync(p)) h.update(fs.readFileSync(p));
    }

    return h.digest('hex').slice(0, 16);
};
const csv = (xs: readonly string[]): string => xs.join(',');
const common = (c: Ctx): string[] => ['--work', c.work];
/** The scenarios' existing e2e tests (relative to suite/e2e) that the checkout has, besides the new ones. */
/**
 * What the scenarios step's checkpoint stands for: the scenarios as written, without what later steps add or read on
 * their own (confirm's results; the existing tests, which verify fingerprints itself), so listing another existing
 * test reruns verify, not the gate.
 */
export const scenariosInput = (scenarios: Scenario[]): string =>
    JSON.stringify(scenarios.map(({ confirmed: _c, existingTests: _e, ...rest }) => rest));

const existingE2e = (c: Ctx): string[] => {
    let listed: string[] = [];
    try {
        listed = readScenarios(c.work).scenarios.flatMap(x => x.existingTests ?? []);
    } catch {
        return [];
    }

    return [
        ...new Set(
            listed
                .filter(f => f.startsWith('suite/e2e/') && fs.existsSync(path.join(c.s.from, f)))
                .map(f => f.slice('suite/e2e/'.length))
                .filter(f => !c.s.tests.includes(f)),
        ),
    ].sort();
};
const dirtOf = (from: string): string => git(['status', '--porcelain', '--untracked-files=all'], from);
const hasCommit = (from: string, sha: string): boolean =>
    spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: from }).status === 0;
/** Files that differ between two states of the checkout outside suite/e2e (null: a commit is not here). */
const appFiles = (from: string, a: string, b?: string): string[] | null =>
    hasCommit(from, a) && (!b || hasCommit(from, b))
        ? git(['diff', '--name-only', a, ...(b ? [b] : [])], from)
              .split('\n')
              .filter(f => f && !f.startsWith('suite/e2e/'))
        : null;
/**
 * The PR head whose app the builds are: the head GitHub has now, unless it adds only e2e tests to the head the builds
 * were made of (the workflow's own push of the tests, say), which leaves the builds as they are.
 */
export const appHead = (c: Ctx): string => {
    const built = readWork(c.work)?.pr?.head;
    const live = c.head() ?? built ?? '?';

    return built && live !== built && appFiles(c.s.from, built, live)?.length === 0 ? built : live;
};

export const STEPS: Step[] = [
    {
        id: 'env',
        by: 'run',
        inputs: c => `${c.s.pr} ${appHead(c)} ${csv(c.s.targets)}`,
        valid: c => {
            const w = readWork(c.work);

            return ['base', 'pr'].every(side => {
                const s = w?.sides[side];

                return !!s && !!find(s.sha, s.profile, c.s.targets);
            });
        },
        command: c => cli('suite-env', 'suite-env', `variant ${c.s.pr} --work ${c.work} --target ${csv(c.s.targets)}`),
        run: c =>
            envMain([
                'variant',
                String(c.s.pr),
                ...common(c),
                '--target',
                csv(c.s.targets),
                '--repo',
                mainCheckout(c.s.from) ?? c.s.from,
            ]),
    },
    {
        id: 'context',
        by: 'run',
        inputs: () => '',
        valid: c => fs.existsSync(path.join(c.work, 'scenarios', 'context.md')),
        command: c => cli('pr-scenarios', 'pr-scenarios', `context ${c.s.pr} --work ${c.work}`),
        run: c =>
            scenariosMain(['context', String(c.s.pr), ...common(c), ...(c.s.suite ? ['--suite', c.s.suite] : [])]),
    },
    {
        id: 'scenarios',
        by: 'agent',
        inputs: c => {
            try {
                return scenariosInput(readScenarios(c.work).scenarios);
            } catch {
                return 'none';
            }
        },
        blocked: async c => {
            try {
                await checkScenarios({ work: c.work, ...(c.s.suite ? { suite: c.s.suite } : {}), log: quiet });

                return null;
            } catch (e) {
                return `write ${c.work}/scenarios/scenarios.json from context.md (the pr-scenarios skill), then ${cli('pr-scenarios', 'pr-scenarios', `check --work ${c.work}`)}: ${errorMessage(e).split('\n')[0]}`;
            }
        },
    },
    {
        id: 'confirm',
        by: 'agent',
        inputs: c => {
            try {
                return JSON.stringify(
                    readScenarios(c.work).scenarios.map(x => [x.id, x.confirmed ?? {}]),
                    (k, v: unknown) => (k === 'diff' || k === 'at' ? undefined : v),
                );
            } catch {
                return 'none';
            }
        },
        blocked: async c => {
            const missing: string[] = [];
            for (const x of readScenarios(c.work).scenarios)
                for (const t of x.targets.filter(t => c.s.targets.includes(t))) {
                    const conf = x.confirmed?.[t];
                    if (!conf) missing.push(`${x.id} on ${t}: not confirmed`);
                    else if (!conf.asExpected)
                        missing.push(
                            `${x.id} on ${t}: not as expected (${JSON.stringify({ ...conf.diff, ...conf.text })})`,
                        );
                }

            return missing.length
                ? `confirm each scenario on base and PR (pr-scenarios explore, drive it, record, compare); a scenario that is not as expected is fixed or reported to the user: ${missing.join('; ')}`
                : null;
        },
    },
    {
        id: 'tests',
        by: 'agent',
        inputs: c => `${csv(c.s.tests)} ${e2eHash(c.s.from)}`,
        blocked: async c => {
            if (!c.s.tests.length)
                return `write the tests in ${c.s.from}/suite/e2e (the suite-e2e-author skill), then pr-e2e-workflow tests --work ${c.work} -- <files>`;
            try {
                testFiles(c.s.from, c.s.tests);
            } catch (e) {
                return `${errorMessage(e)}: name the tests again with pr-e2e-workflow tests`;
            }
            // the gate and the verification run the builds of the PR's head with this checkout's suite/e2e only
            const built = readWork(c.work)?.pr?.head;
            const changed = built ? appFiles(c.s.from, built) : [];
            if (changed === null) return `${c.s.from} lacks the PR's head ${built}: check out the PR's branch there`;
            if (changed.length)
                return `${c.s.from} differs from the PR's head ${built?.slice(0, 10)} outside suite/e2e (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}), and the builds are of that head: bring the checkout to the PR's head plus the tests (an app change of its own goes to the PR first, with the user's ask), then run`;

            return null;
        },
    },
    {
        id: 'gate',
        by: 'run',
        inputs: c => `${csv(c.s.models)} ${c.s.repeat} ${csv(c.s.targets)}`,
        command: c =>
            cli(
                'suite-e2e-author',
                'suite-e2e',
                `gate --work ${c.work} --side pr --from ${c.s.from} --repeat ${c.s.repeat} --model ${csv(c.s.models)} --target ${csv(c.s.targets)} -- ${c.s.tests.join(' ')}`,
            ),
        run: c =>
            e2eMain([
                'gate',
                ...common(c),
                '--side',
                'pr',
                '--from',
                c.s.from,
                '--repeat',
                String(c.s.repeat),
                '--model',
                csv(c.s.models),
                '--target',
                csv(c.s.targets),
                '--',
                ...c.s.tests,
            ]),
    },
    {
        id: 'verify',
        by: 'run',
        inputs: c => csv(existingE2e(c)),
        command: c =>
            cli(
                'suite-ab-verify',
                'suite-ab-verify',
                `run --work ${c.work} --from ${c.s.from} --model ${csv(c.s.models)} --target ${csv(c.s.targets)} -- ${[...c.s.tests, ...existingE2e(c)].join(' ')}`,
            ),
        run: c =>
            abMain([
                'run',
                ...common(c),
                '--from',
                c.s.from,
                '--model',
                csv(c.s.models),
                '--target',
                csv(c.s.targets),
                '--',
                ...c.s.tests,
                ...existingE2e(c),
            ]),
    },
    {
        id: 'check',
        by: 'run',
        inputs: c => git(['rev-parse', 'HEAD'], c.s.from),
        blocked: async c => {
            const dirt = dirtOf(c.s.from);

            return dirt
                ? `commit the tests in ${c.s.from} (the repo's commit rules), which pr-deliver checks and pushes: ${dirt.split('\n').length} changed files`
                : null;
        },
        command: c => cli('pr-deliver', 'pr-deliver', `check --work ${c.work} --from ${c.s.from} --pr ${c.s.pr}`),
        run: c => deliverMain(['check', ...common(c), '--from', c.s.from, '--pr', String(c.s.pr)]),
    },
    {
        id: 'push',
        by: 'run',
        inputs: () => '',
        blocked: async c =>
            c.s.push
                ? null
                : `ready to push: ask the user whether to push HEAD to PR ${c.s.pr}'s branch (and comment the results); with a yes, pr-e2e-workflow start ${c.s.pr} --work ${c.work} --from ${c.s.from} --push [--comment --agent "<Model> <Version>"], then run`,
        command: c => cli('pr-deliver', 'pr-deliver', `push --work ${c.work} --from ${c.s.from} --pr ${c.s.pr}`),
        run: c => deliverMain(['push', ...common(c), '--from', c.s.from, '--pr', String(c.s.pr)]),
    },
    {
        id: 'comment',
        by: 'run',
        inputs: c => c.s.agent ?? '',
        skip: c => (c.s.comment ? null : 'the user did not ask for a comment'),
        command: c =>
            cli(
                'pr-deliver',
                'pr-deliver',
                `comment --work ${c.work} --from ${c.s.from} --pr ${c.s.pr} --agent "${c.s.agent}"`,
            ),
        run: c =>
            deliverMain([
                'comment',
                ...common(c),
                '--from',
                c.s.from,
                '--pr',
                String(c.s.pr),
                '--agent',
                c.s.agent ?? '',
            ]),
    },
    {
        id: 'ci',
        by: 'run',
        inputs: () => '',
        command: c => cli('pr-deliver', 'pr-deliver', `ci --work ${c.work} --from ${c.s.from} --pr ${c.s.pr} --wait`),
        run: c => deliverMain(['ci', ...common(c), '--from', c.s.from, '--pr', String(c.s.pr), '--wait']),
    },
];

// ------------------------------------------------------------------ where it stands
export interface Status {
    done: { id: string; skipped?: string }[];
    next: { id: string; by: 'run' | 'agent'; task: string | null; command: string | null; fingerprint: string } | null;
}
/** The steps done in order, and the first that is not: a step is done when its checkpoint matches what it runs on. */
export const evaluate = async (steps: Step[], c: Ctx): Promise<Status> => {
    const done: Status['done'] = [];
    let prev = '';
    for (const step of steps) {
        const skipped = step.skip?.(c) ?? null;
        const fingerprint = hash([prev, step.id, skipped === null ? step.inputs(c) : `skipped: ${skipped}`]);
        prev = fingerprint;
        if (skipped !== null) {
            done.push({ id: step.id, skipped });
            continue;
        }
        if (step.by === 'run' && c.s.steps[step.id]?.fingerprint === fingerprint && (step.valid?.(c) ?? true)) {
            done.push({ id: step.id });
            continue;
        }
        const task = (await step.blocked?.(c)) ?? null;
        if (step.by === 'agent' && task === null) {
            done.push({ id: step.id });
            continue;
        }

        return {
            done,
            next: {
                id: step.id,
                by: task === null ? step.by : 'agent',
                task,
                command: step.command?.(c) ?? null,
                fingerprint,
            },
        };
    }

    return { done, next: null };
};

const ctxOf = (work: string): Ctx => {
    const s = stateOf(work);
    let head: string | null | undefined;

    return {
        work,
        s,
        head: () => {
            if (head === undefined) {
                try {
                    head = git(['ls-remote', 'origin', `refs/pull/${s.pr}/head`], s.from).split(/\s/)[0] || null;
                } catch {
                    head = null;
                }
            }

            return head;
        },
    };
};
/** A run of this WORK in another live process, or one that was killed (its process is gone). */
const runningOf = (s: WorkflowState): { live: boolean; text: string } | null =>
    s.running
        ? {
              live: s.running.pid !== process.pid && isAlive(s.running.pid),
              text: `${s.running.step} (pid ${s.running.pid}, since ${s.running.at})`,
          }
        : null;

const statusText = (st: Status, s: WorkflowState, work: string): string => {
    const lines = st.done.map(d => `  done  ${d.id}${d.skipped ? ` (skipped: ${d.skipped})` : ''}`);
    const r = runningOf(s);
    if (r) lines.push(r.live ? `  a run is in ${r.text}` : `  a run was killed in ${r.text}: that step runs again`);
    if (!st.next) lines.push('  ALL DONE');
    else if (st.next.by === 'agent') lines.push(`  NEXT for the agent: ${st.next.id}: ${st.next.task}`);
    else lines.push(`  NEXT: ${st.next.id}, pr-e2e-workflow run --work ${work} runs ${st.next.command}`);

    return `PR ${s.pr} · ${csv(s.targets)} · ${csv(s.models)} × ${s.repeat} · from ${s.from}\n${lines.join('\n')}`;
};

// ------------------------------------------------------------------ run
/**
 * Runs the steps from the first one not done until one needs the agent, a step fails, or all are done. One run of a
 * WORK at a time: a second one waits in line for the first (shared/lock.ts drops the place of a process that died).
 */
export const runSteps = (work: string, steps: Step[] = STEPS, log: Log = say): Promise<number> => {
    let waiting = false;

    return withLock(
        `workflow-${hash([work])}`,
        { kind: 'workflow', label: `pr-e2e-workflow run ${work}` },
        {
            onWait: () => {
                if (!waiting) log(`waiting for another run of ${work} to end`);
                waiting = true;
            },
        },
        async () => {
            for (let first = true; ; first = false) {
                const c = ctxOf(work);
                // under the lock, another process's mark is one that was killed
                if (first && c.s.running) log(`the last run was killed in ${runningOf(c.s)?.text}: it runs again`);
                const st = await evaluate(steps, c);
                if (!st.next || st.next.by === 'agent') {
                    saveState(work, s => {
                        delete s.running;
                    });
                    log(st.next ? `NEXT for the agent: ${st.next.id}: ${st.next.task}` : 'ALL DONE');

                    return 0;
                }
                const step = steps.find(x => x.id === st.next?.id);
                if (!step?.run) throw new PrepError(`step ${st.next.id} has nothing to run`, 1);
                const { id, fingerprint } = st.next;
                saveState(work, s => {
                    s.running = { step: id, pid: process.pid, at: new Date().toISOString() };
                });
                log(`== ${id}: ${st.next.command ?? ''}`);
                let code: number;
                try {
                    code = await step.run(c);
                } finally {
                    // a process killed here leaves the mark, which is how the next run knows
                    saveState(work, s => {
                        if (s.running?.pid === process.pid) delete s.running;
                    });
                }
                if (id === 'ci' && code === 3) {
                    log(`ci is still pending: pr-e2e-workflow run --work ${work} again later`);

                    return 3;
                }
                if (code !== 0) {
                    log(
                        `${id} FAILED (exit ${code}): fix it (or ask the user), then pr-e2e-workflow run --work ${work}`,
                    );

                    return code === 2 ? 2 : 1;
                }
                saveState(work, s => {
                    s.steps[id] = { at: new Date().toISOString(), fingerprint };
                });
            }
        },
    );
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: pr-e2e-workflow <command> (see the header of shared/workflow.ts)
  start <pr> --work W --from <checkout> [--target web,desktop] [--model T3W1,T3T1] [--repeat 3] [--suite DIR]
             [--push] [--comment --agent "<Model> <Version>"]
  next --work W [--json]
  run --work W
  tests --work W -- <test files, relative to suite/e2e>`;

const start = (o: {
    work: string;
    pr: number;
    from: string;
    targets: Target[];
    models: string[];
    repeat: number;
    suite?: string;
    push: boolean;
    comment: boolean;
    agent?: string;
}): void => {
    const from = git(['rev-parse', '--show-toplevel'], o.from);
    for (const m of o.models)
        if (!(MODELS as readonly string[]).includes(m)) throw new PrepError(`unknown model ${m}`, 2);
    if (!Number.isInteger(o.repeat) || o.repeat < 1 || o.repeat > 20) throw new PrepError('--repeat is 1 to 20', 2);
    if (o.comment && !(o.agent && isAgentName(o.agent)))
        throw new PrepError('--comment needs --agent "<Model> <Version>", the name the comment starts with', 2);
    const w = readWork(o.work);
    const before = w?.workflow;
    if (before !== undefined && !isState(before)) throw new PrepError(`${o.work}/work.json has a foreign workflow`, 1);
    if (before && before.pr !== o.pr)
        throw new PrepError(`${o.work} is PR ${before.pr}'s workflow: use another WORK`, 2);
    updateWork(o.work, mainCheckout(from) ?? from, wk => {
        if (o.suite) wk.suite = path.resolve(o.suite);
        wk.workflow = {
            v: 1,
            pr: o.pr,
            from,
            ...(o.suite ? { suite: path.resolve(o.suite) } : {}),
            targets: o.targets,
            models: o.models,
            repeat: o.repeat,
            push: o.push,
            comment: o.comment,
            ...(o.agent ? { agent: o.agent } : {}),
            tests: before?.tests ?? [],
            steps: before?.steps ?? {},
            ...(before?.running ? { running: before.running } : {}),
        } satisfies WorkflowState;
    });
};

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                from: { type: 'string' },
                target: { type: 'string' },
                model: { type: 'string' },
                repeat: { type: 'string' },
                suite: { type: 'string' },
                push: { type: 'boolean', default: false },
                comment: { type: 'boolean', default: false },
                agent: { type: 'string' },
                json: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    const [cmd, ...rest] = positionals;
    try {
        const work = checkWork(o.work);
        switch (cmd ?? '') {
            case 'start': {
                const pr = Number(rest[0]);
                if (!Number.isInteger(pr) || pr <= 0 || !o.from) break;
                start({
                    work,
                    pr,
                    from: path.resolve(o.from),
                    targets: parseTargets(o.target ?? 'web,desktop'),
                    models: (o.model ?? 'T3W1,T3T1').split(',').filter(Boolean),
                    repeat: Number(o.repeat ?? 3),
                    ...(o.suite ? { suite: o.suite } : {}),
                    push: o.push,
                    comment: o.comment,
                    ...(o.agent ? { agent: o.agent } : {}),
                });
                const c = ctxOf(work);
                say(statusText(await evaluate(STEPS, c), c.s, work));

                return 0;
            }
            case 'next': {
                const c = ctxOf(work);
                const st = await evaluate(STEPS, c);
                say(
                    o.json
                        ? JSON.stringify({ ...st, running: c.s.running ?? null }, null, 2)
                        : statusText(st, c.s, work),
                );

                return 0;
            }
            case 'run':
                return await runSteps(work);
            case 'tests': {
                if (!rest.length) break;
                const s = stateOf(work);
                const files = testFiles(s.from, rest);
                saveState(work, x => {
                    x.tests = files;
                });
                say(`tests: ${files.join(' ')}`);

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
