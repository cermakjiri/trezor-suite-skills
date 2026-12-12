/**
 * pr-deliver: a PR's branch pushed and reported on, safely. GitHub writes (push, comment, patch-body) happen only when
 * the user asked for them; the commands refuse what would lose work or push unchecked code.
 *
 *   pr-deliver check      --work W [--from <checkout>] (--pr N | --branch NAME [--base develop])
 *   pr-deliver push       --work W [--from …] (--pr N | --branch NAME) [--rebase] [--force-with-lease] [--dry-run]
 *   pr-deliver comment    --work W --pr N --agent "<Model> <Version>" [--key ID] [--body-file F] [--dry-run]
 *   pr-deliver patch-body --work W --pr N --heading "## Description" --body-file F [--agent "<Model> <Version>"] [--dry-run]
 *   pr-deliver ci         --work W --pr N [--wait] [--minutes N]
 *   pr-deliver status     --work W
 *
 * check      The checkout's HEAD, committed (a tree with changes is refused: they would not be pushed), against the
 *            base branch's tip now. When the base moved on, HEAD is replayed onto its tip (merged into it, as CI does,
 *            when HEAD has merge commits; a conflict stops here) and the checks run on that commit. In a clone of it
 *            (shared/builds.ts: installed, no app build): the prerequisites (message-system's build:lib, app-assets
 *            and transport-bridge as builds.ts prepares them; the guide only when the clone has none), then per changed
 *            package its type-check and the unit tests related to its changed files, then Prettier on changed files,
 *            ESLint with ESLINT_RULE_SET=all on changed code, and yarn react-compiler:check when changed files touch
 *            React (.tsx/.jsx or a directory in REACT_COMPILER_PATHS). Every check runs even after one failed, so one
 *            run lists all failures; changed files under no package (the lockfile, root configs) are listed as not
 *            covered.
 * push       HEAD to the branch, after a passing check of this HEAD and while the branch is where the check saw it:
 *            fast-forward only. --force-with-lease (only when the user asked) for a branch HEAD does not contain,
 *            leased on the commit the check saw. --rebase first rebases HEAD onto the tip the check ran against and
 *            pushes only when the result is the tree the check passed; a push it would refuse is refused before the
 *            rebase, and a push that fails after it puts HEAD back.
 * comment    The PR comment, starting with the agent's prefix (`🤖 Agent <Model> <Version>:`), from --body-file or by
 *            default (for the default key `pr-deliver`) from WORK/abverify/results.md. A keyed marker
 *            (`<!-- suite-skills:<key> -->`) lets one PR maintain separate auto-updated comments (e.g. `profiling`,
 *            `ui-check`, `pr-deliver`) without overwriting each other.
 * patch-body Fetch the live PR description, replace one exact heading section (matching once outside fenced code
 *            blocks), keep CRLF and every `<!-- ...:START -->` bot section onward untouched, edit, and re-fetch to
 *            verify.
 * ci         The PR's checks for its current head, once that head contains the last push; --wait polls until none
 *            is pending.
 *
 * State: WORK/deliver/state.json; logs: WORK/deliver/*.log. Exit codes: 0 ok, 1 failed (a check, the push, a CI job),
 * 2 usage or a refusal, 3 CI still pending when --wait ran out.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type BuildRecord, build, buildEnv, find, replayOnto, runLogged } from './builds.ts';
import { checkoutHere } from './e2e-run.ts';
import { errorMessage } from './errors.ts';
import { withLock } from './lock.ts';
import { PackageJsonSchema, parseJson, readJsonFile, tryReadJsonFile } from './parse.ts';
import { noteUse } from './session.ts';
import { checkWork } from './suite-env.ts';
import {
    PREP,
    PrepError,
    appPackage,
    git,
    gitFetch,
    hasScript,
    mainCheckout,
    nvmrcNode,
    resolveAppArgv,
    resolveAppDir,
    yarnPathOf,
} from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const short = (sha: string | null): string => (sha ? sha.slice(0, 10) : 'none');

// ------------------------------------------------------------------ state
export const CiStateSchema = z.enum(['pass', 'fail', 'pending']);
export type CiState = z.infer<typeof CiStateSchema>;

export const CiRunSchema = z.object({
    name: z.string(),
    bucket: z.string(),
    link: z.string(),
});
export type CiRun = z.infer<typeof CiRunSchema>;

export const StepResultSchema = z.object({
    label: z.string(),
    code: z.int(),
    log: z.string(),
    seconds: z.number(),
});
export type StepResult = z.infer<typeof StepResultSchema>;

export const CheckStateSchema = z.object({
    at: z.string(),
    from: z.string(),
    branch: z.string(),
    baseRef: z.string(),
    head: z.string(),
    /** the branch on origin when the check ran, or null for a new branch */
    remote: z.string().nullable(),
    tip: z.string(),
    behind: z.int(),
    /** HEAD on the tip when it was behind: replayed onto it, or merged into it (`merged`) when it has merges */
    replayed: z.string().nullable(),
    merged: z.exactOptional(z.boolean()),
    /** changed files under no package (the lockfile, root configs): no check covers them */
    uncovered: z.exactOptional(z.array(z.string())),
    /** the commit the checks ran on, and its tree */
    checked: z.string(),
    checkedTree: z.string(),
    clone: z.string().nullable(),
    packages: z.array(z.string()),
    steps: z.array(StepResultSchema),
    ok: z.boolean(),
    problem: z.exactOptional(z.string()),
});
export type CheckState = z.infer<typeof CheckStateSchema>;

export const CommentStateSchema = z.object({
    at: z.string(),
    id: z.number(),
    url: z.string(),
    action: z.enum(['created', 'updated']),
});
export type CommentState = z.infer<typeof CommentStateSchema>;

export const DeliverStateSchema = z.object({
    v: z.literal(1),
    check: z.exactOptional(CheckStateSchema),
    push: z.exactOptional(
        z.object({
            at: z.string(),
            branch: z.string(),
            sha: z.string(),
            before: z.string().nullable(),
            forced: z.boolean(),
            rebased: z.boolean(),
        }),
    ),
    comment: z.exactOptional(CommentStateSchema),
    comments: z.exactOptional(z.record(z.string(), CommentStateSchema)),
    bodyPatch: z.exactOptional(z.object({ at: z.string(), pr: z.number(), heading: z.string() })),
    ci: z.exactOptional(
        z.object({
            at: z.string(),
            head: z.string(),
            state: CiStateSchema,
            failed: z.array(z.string()),
        }),
    ),
});
export type DeliverState = z.infer<typeof DeliverStateSchema>;

const GhPrDestSchema = z.object({
    headRefName: z.string(),
    baseRefName: z.string(),
    isCrossRepository: z.boolean(),
    state: z.string(),
});
const GhCommentItemSchema = z.object({ id: z.number(), url: z.string() });
const GhCommentAnswerSchema = z.object({ id: z.number(), html_url: z.string() });

const deliverDir = (work: string): string => path.join(work, 'deliver');
const stateFile = (work: string): string => path.join(deliverDir(work), 'state.json');
export const readState = (work: string): DeliverState => {
    const file = stateFile(work);
    if (!fs.existsSync(file)) return { v: 1 };

    return readJsonFile(DeliverStateSchema, file);
};
const writeState = (work: string, fn: (s: DeliverState) => void): DeliverState => {
    const s = readState(work);
    fn(s);
    fs.mkdirSync(deliverDir(work), { recursive: true });
    const tmp = `${stateFile(work)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
    fs.renameSync(tmp, stateFile(work));

    return s;
};

// ------------------------------------------------------------------ the branch
const gh = (cwd: string, args: string[]): string => {
    const r = spawnSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new PrepError(`gh ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim()}`, 1);

    return r.stdout;
};
export interface Destination {
    branch: string;
    baseRef: string;
    pr: number | null;
}
/** Branches a push never goes to, whatever the PR says. */
const PROTECTED = /^(develop|main|master|release\/.*)$/;
export const destinationOf = (from: string, o: { pr?: number; branch?: string; base?: string }): Destination => {
    let d: Destination;
    if (o.pr !== undefined) {
        const v = parseJson(
            GhPrDestSchema,
            gh(from, ['pr', 'view', String(o.pr), '--json', 'headRefName,baseRefName,isCrossRepository,state']),
            `gh pr view ${o.pr}`,
        );
        if (v.isCrossRepository) throw new PrepError(`PR ${o.pr} comes from a fork: not pushed from here`, 2);
        if (v.state !== 'OPEN') throw new PrepError(`PR ${o.pr} is ${v.state.toLowerCase()}`, 2);
        d = { branch: v.headRefName, baseRef: v.baseRefName, pr: o.pr };
    } else if (o.branch) d = { branch: o.branch, baseRef: o.base ?? 'develop', pr: null };
    else throw new PrepError('--pr N or --branch NAME', 2);
    if (spawnSync('git', ['check-ref-format', '--branch', d.branch], { cwd: from }).status !== 0)
        throw new PrepError(`${d.branch}: not a branch name`, 2);
    if (PROTECTED.test(d.branch) || d.branch === d.baseRef)
        throw new PrepError(`${d.branch} is a base branch: pr-deliver pushes only a PR's own branch`, 2);

    return d;
};
const remoteSha = (from: string, branch: string): string | null =>
    git(['ls-remote', 'origin', `refs/heads/${branch}`], from).split(/\s/)[0] || null;
const hasCommit = (from: string, sha: string): boolean =>
    spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: from }).status === 0;
const isAncestor = (from: string, a: string, b: string): boolean =>
    spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: from }).status === 0;
/** Changes a push would leave behind: modified, staged or untracked files. */
const refuseDirty = (from: string): void => {
    const dirt = git(['status', '--porcelain', '--untracked-files=all'], from);
    if (dirt)
        throw new PrepError(`${from} has changes that are not committed, which a push leaves behind:\n${dirt}`, 2);
};

// ------------------------------------------------------------------ check
/** Each changed file under the package whose dir is the longest prefix of its path; files of the root package none. */
export const groupByPackage = (files: string[], packageDirs: string[]): Map<string, string[]> => {
    const dirs = [...packageDirs].filter(Boolean).sort((a, b) => b.length - a.length);
    const groups = new Map<string, string[]>();
    for (const f of files) {
        const dir = dirs.find(d => f.startsWith(`${d}/`));
        if (dir) groups.set(dir, [...(groups.get(dir) ?? []), f]);
    }

    return groups;
};
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
export const PRETTIER_FILES = /\.(ts|tsx|js|jsx|mjs|cjs|json|md)$/;
const REACT_COMPILER_CONFIG = 'suite-app/app/webpack/reactCompiler.ts';
/**
 * Extract the string entries of `REACT_COMPILER_PATHS` from suite-app/app/webpack/reactCompiler.ts without executing it
 * (importing the file pulls babel-plugin-react-compiler and asserts paths against process.cwd()).
 */
export const parseReactCompilerPaths = (source: string): string[] => {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const m = /REACT_COMPILER_PATHS\b[^=]*=\s*\[([\s\S]*?)\]/.exec(stripped);
    if (!m?.[1]) return [];
    const out: string[] = [];
    for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
        if (s[1]) out.push(s[1]);
    }

    return out;
};
/** True when any changed file is JSX/TSX, changes the React Compiler config itself, or is code inside a compiled dir. */
export const needsReactCompilerCheck = (files: readonly string[], compilerPaths: readonly string[]): boolean =>
    files.some(
        f =>
            /\.(tsx|jsx)$/.test(f) ||
            f === REACT_COMPILER_CONFIG ||
            (CODE.test(f) && compilerPaths.some(dir => f.startsWith(`${dir}/`))),
    );
const readReactCompilerPaths = (clone: string): string[] => {
    const file = path.join(clone, REACT_COMPILER_CONFIG);

    return fs.existsSync(file) ? parseReactCompilerPaths(fs.readFileSync(file, 'utf8')) : [];
};
const slug = (s: string): string => s.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '');
const readyClone = (r: BuildRecord | null): BuildRecord | null =>
    r && (r.installedAt || Object.keys(r.targets).length) ? r : null;
/**
 * What type-checks and unit tests read that a fresh install lacks: message-system's build:lib (its types too), and
 * app-assets and transport-bridge as builds.ts prepares them. The guide is cloned over the network, so only once.
 */
const prereqs = (clone: string): [string, string[], string][] => [
    [
        'message-system build:lib',
        ['workspace', '@suite-common/message-system', 'build:lib'],
        'suite-common/message-system',
    ],
    ...PREP['app-assets'].map(([label, argv, , dir]): [string, string[], string] => [label, argv, dir]),
    ...(fs.existsSync(path.join(appPackage(clone, 'app-assets').dir, 'files', 'guide', 'index.json'))
        ? []
        : [
              ['prep app-assets guide', ['workspace', '@app/app-assets', 'guide-pull-content'], '@app/app-assets'] as [
                  string,
                  string[],
                  string,
              ],
          ]),
    ...PREP['transport-bridge'].map(([label, argv, , dir]): [string, string[], string] => [label, argv, dir]),
];

/**
 * HEAD merged into the tip, as CI merges a PR (git replay takes no merge commits), as a fixed identity with HEAD's
 * committer date so the same inputs give the same commit; null on a conflict.
 */
export const mergeInto = (from: string, head: string, tip: string): string | null => {
    const tree = spawnSync('git', ['-c', 'core.fsmonitor=false', 'merge-tree', '--write-tree', tip, head], {
        cwd: from,
        encoding: 'utf8',
    });
    if (tree.status === 1) return null;
    if (tree.status !== 0) throw new PrepError(`git merge-tree failed: ${tree.stderr.trim()}`, 1);
    const date = git(['show', '-s', '--format=%cI', head], from);
    const who = { NAME: 'pr-deliver', EMAIL: 'pr-deliver@localhost', DATE: date };
    const c = spawnSync(
        'git',
        ['commit-tree', tree.stdout.split('\n')[0] ?? '', '-p', tip, '-p', head, '-m', `merge ${head} into ${tip}`],
        {
            cwd: from,
            encoding: 'utf8',
            env: {
                ...process.env,
                ...Object.fromEntries(
                    Object.entries(who).flatMap(([k, v]) => [
                        [`GIT_AUTHOR_${k}`, v],
                        [`GIT_COMMITTER_${k}`, v],
                    ]),
                ),
            },
        },
    );
    if (c.status !== 0) throw new PrepError(`git commit-tree failed: ${c.stderr.trim()}`, 1);
    const sha = c.stdout.trim();
    // a ref keeps it from gc and lets a clone fetch it, as builds.ts's replays
    git(['update-ref', `refs/suite-env/replayed/${sha}`, sha], from);

    return sha;
};

export const check = async (o: { work: string; from: string; dest: Destination; log?: Log }): Promise<CheckState> => {
    const log = o.log ?? say;
    const { from, dest } = o;
    refuseDirty(from);
    await gitFetch(from, ['--quiet', 'origin', `+refs/heads/${dest.baseRef}:refs/remotes/origin/${dest.baseRef}`], {
        log,
    });
    const remote = remoteSha(from, dest.branch);
    if (remote && !hasCommit(from, remote))
        await gitFetch(from, ['--quiet', 'origin', `+refs/heads/${dest.branch}:refs/remotes/origin/${dest.branch}`], {
            log,
        });
    const head = git(['rev-parse', 'HEAD'], from);
    const tip = git(['rev-parse', `origin/${dest.baseRef}`], from);
    const behind = Number(git(['rev-list', '--count', `${head}..${tip}`], from));
    const state: CheckState = {
        at: new Date().toISOString(),
        from,
        branch: dest.branch,
        baseRef: dest.baseRef,
        head,
        remote,
        tip,
        behind,
        replayed: null,
        checked: head,
        checkedTree: git(['rev-parse', `${head}^{tree}`], from),
        clone: null,
        packages: [],
        steps: [],
        ok: false,
    };
    const save = (): CheckState => {
        state.at = new Date().toISOString();
        writeState(o.work, s => {
            s.check = state;
        });

        return state;
    };
    log(
        `HEAD ${short(head)}, origin/${dest.branch} ${short(remote)}, ${dest.baseRef} ${short(tip)} (${behind} behind)`,
    );
    if (behind > 0) {
        const mergeBase = git(['merge-base', head, tip], from);
        state.merged = git(['rev-list', '--merges', '--count', `${mergeBase}..${head}`], from) !== '0';
        try {
            state.replayed = state.merged ? mergeInto(from, head, tip) : replayOnto(from, mergeBase, head, tip);
        } catch (e) {
            state.problem = `HEAD does not rebase onto ${dest.baseRef} without conflicts: ${errorMessage(e)}`;
        }
        if (!state.replayed) {
            state.problem ??= `HEAD does not merge into ${dest.baseRef} without conflicts`;
            log(state.problem);

            return save();
        }
        state.checked = state.replayed;
        state.checkedTree = git(['rev-parse', `${state.replayed}^{tree}`], from);
        log(
            `checking HEAD ${state.merged ? 'merged into' : 'replayed onto'} ${dest.baseRef}: ${short(state.replayed)}`,
        );
    }
    const changed = git(['diff', '--name-only', tip, state.checked], from).split('\n').filter(Boolean);
    const present = new Set(
        git(['diff', '--name-only', '--diff-filter=ACMR', tip, state.checked], from).split('\n').filter(Boolean),
    );
    const repo = mainCheckout(from) ?? from;
    const record =
        readyClone(find(state.checked, 'e2e', [])) ??
        readyClone(find(state.checked, 'plain', [])) ??
        (await build({
            repo,
            sha: state.checked,
            targets: [],
            profile: 'plain',
            ...(state.replayed ? { rebased: { head, onto: tip } } : {}),
            log,
        }));
    const clone = record.clone;
    noteUse(clone);
    state.clone = clone;
    const dir = deliverDir(o.work);
    fs.mkdirSync(dir, { recursive: true });

    return withLock(
        `clone-${record.name}`,
        { kind: 'deliver', label: `pr-deliver check ${record.name}` },
        {},
        async () => {
            if (git(['rev-parse', 'HEAD'], clone) !== state.checked)
                throw new PrepError(`${clone} is not at ${short(state.checked)}: pr-deliver check again`, 1);
            const node = nvmrcNode(clone, { sameMajor: true }).bin;
            const yarn = yarnPathOf(clone);
            const step = (label: string, argv: string[], extra: Record<string, string> = {}): Promise<StepResult> =>
                withLock('machine', { kind: 'deliver', label: `pr-deliver ${label}` }, {}, async () => {
                    const t0 = Date.now();
                    const logFile = path.join(dir, `${slug(label)}.log`);
                    log(`${label} …`);
                    const r = await runLogged(node, argv, { cwd: clone, env: buildEnv(extra), logFile });
                    const s = { label, code: r.code, log: logFile, seconds: Math.round((Date.now() - t0) / 1000) };
                    log(
                        `${label}: ${r.code === 0 ? `ok (${s.seconds} s)` : `FAILED (exit ${r.code}), see ${logFile}`}`,
                    );
                    state.steps.push(s);
                    save();

                    return s;
                });
            for (const [label, argv, wsDir] of prereqs(clone)) {
                if (!hasScript(clone, resolveAppDir(clone, wsDir), argv.at(-1) ?? '')) continue;
                const s = await step(label, [yarn, ...resolveAppArgv(clone, argv)]);
                if (s.code !== 0) {
                    state.problem = `${label} failed: the checks need it`;

                    return save();
                }
            }
            const packageDirs = git(['ls-files', '--', 'package.json', '*/package.json'], clone)
                .split('\n')
                .filter(f => f && !f.includes('node_modules/'))
                .map(f => path.dirname(f))
                .filter(d => d !== '.');
            const groups = groupByPackage(changed, packageDirs);
            const grouped = new Set([...groups.values()].flat());
            state.uncovered = changed.filter(f => !grouped.has(f));
            if (state.uncovered.length)
                log(`not covered by any check (under no package): ${state.uncovered.join(', ')}`);
            for (const [pkgDir, files] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
                const pkg = tryReadJsonFile(PackageJsonSchema, path.join(clone, pkgDir, 'package.json'));
                if (!pkg?.name) continue;
                state.packages.push(pkg.name);
                if (hasScript(clone, pkgDir, 'type-check'))
                    await step(`${pkg.name} type-check`, [yarn, 'workspace', pkg.name, 'type-check'], {
                        NODE_OPTIONS: '--max-old-space-size=6144',
                    });
                const code = files.filter(f => present.has(f) && CODE.test(f));
                const testScript = pkg.scripts?.['test:unit'];
                if (!code.length || !testScript) continue;
                // only the tests that import what changed; a partial run must not trip the package's coverage thresholds
                const related = /\bjest\b/.test(testScript)
                    ? [
                          '--findRelatedTests',
                          ...code.map(f => path.join(clone, f)),
                          '--passWithNoTests',
                          '--coverageThreshold={}',
                      ]
                    : [];
                await step(`${pkg.name} test:unit`, [yarn, 'workspace', pkg.name, 'test:unit', ...related]);
            }
            const formattable = changed.filter(f => present.has(f) && PRETTIER_FILES.test(f));
            if (formattable.length && fs.existsSync(path.join(clone, 'node_modules', '.bin', 'prettier')))
                await step('prettier --check', [
                    yarn,
                    'prettier',
                    '--check',
                    '--no-error-on-unmatched-pattern',
                    ...formattable,
                ]);
            const lintable = changed.filter(f => present.has(f) && CODE.test(f));
            const eslint = path.join(clone, 'packages', 'eslint', 'bin', 'eslint.mjs');
            if (lintable.length && fs.existsSync(eslint))
                await step('eslint (ESLINT_RULE_SET=all)', [eslint, ...lintable], { ESLINT_RULE_SET: 'all' });
            const presentChanged = changed.filter(f => present.has(f));
            if (
                hasScript(clone, '.', 'react-compiler:check') &&
                needsReactCompilerCheck(presentChanged, readReactCompilerPaths(clone))
            )
                await step('react-compiler:check', [yarn, 'react-compiler:check']);
            state.ok = state.steps.every(s => s.code === 0);
            log(state.ok ? 'CHECK PASSED' : 'CHECK FAILED');

            return save();
        },
    );
};

// ------------------------------------------------------------------ push
export type PushPlan = 'nothing' | 'fast-forward' | 'force' | 'refuse';
/** How HEAD goes to a branch: nothing when it is there, fast-forward when it contains the branch, else only forced. */
export const pushPlan = (o: { remote: string | null; head: string; contains: boolean; force: boolean }): PushPlan => {
    if (o.remote === o.head) return 'nothing';
    if (o.remote === null || o.contains) return 'fast-forward';

    return o.force ? 'force' : 'refuse';
};

export const push = (o: {
    work: string;
    from: string;
    dest: Destination;
    rebase: boolean;
    force: boolean;
    dryRun: boolean;
    log?: Log;
}): number => {
    const log = o.log ?? say;
    const { from, dest } = o;
    const c = readState(o.work).check;
    if (!c?.ok) throw new PrepError(`no passing check in ${o.work}: pr-deliver check first`, 2);
    if (c.branch !== dest.branch) throw new PrepError(`the check was for ${c.branch}, not ${dest.branch}`, 2);
    refuseDirty(from);
    let head = git(['rev-parse', 'HEAD'], from);
    if (head !== c.head)
        throw new PrepError(`HEAD is ${short(head)}, the check ran for ${short(c.head)}: check again`, 2);
    const remote = remoteSha(from, dest.branch);
    if (remote !== c.remote)
        throw new PrepError(`origin/${dest.branch} moved since the check (${short(c.remote)} → ${short(remote)})`, 2);
    let rebased = false;
    if (o.rebase && c.replayed) {
        if (c.merged) throw new PrepError('HEAD has merge commits: a rebase would flatten them; rebase it by hand', 2);
        // decided before the rebase: a refused push must not leave the branch rewritten
        const would = pushPlan({ remote, head: c.replayed, contains: remote === null, force: o.force });
        if (would === 'refuse')
            throw new PrepError(
                `the rebased HEAD would replace origin/${dest.branch}: that push needs --force-with-lease, only when the user asked`,
                2,
            );
        if (o.dryRun) {
            log(`would rebase HEAD onto ${c.baseRef} ${short(c.tip)} and push it to ${dest.branch} (${would})`);

            return 0;
        }
        const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'rebase', '--quiet', c.tip], {
            cwd: from,
            encoding: 'utf8',
        });
        if (r.status !== 0) {
            spawnSync('git', ['rebase', '--abort'], { cwd: from });
            throw new PrepError(`the rebase onto ${short(c.tip)} stopped, and was undone: ${r.stderr.trim()}`, 1);
        }
        if (git(['rev-parse', 'HEAD^{tree}'], from) !== c.checkedTree) {
            // the tree was clean before the rebase: back to the commit the check ran for loses nothing
            git(['reset', '--quiet', '--hard', c.head], from);
            throw new PrepError('the rebase gave another tree than the check passed; HEAD is back where it was', 1);
        }
        head = git(['rev-parse', 'HEAD'], from);
        rebased = true;
        log(`rebased onto ${c.baseRef}: HEAD ${short(head)}`);
    }
    const plan = pushPlan({
        remote,
        head,
        contains: remote === null || isAncestor(from, remote, head),
        force: o.force,
    });
    if (plan === 'nothing') {
        log(`origin/${dest.branch} is at HEAD ${short(head)} already: nothing to push`);
        if (!o.dryRun)
            writeState(o.work, s => {
                s.push = {
                    at: new Date().toISOString(),
                    branch: dest.branch,
                    sha: head,
                    before: remote,
                    forced: false,
                    rebased,
                };
            });

        return 0;
    }
    if (plan === 'refuse')
        throw new PrepError(
            `HEAD ${short(head)} does not contain origin/${dest.branch} ${short(remote)}: that push replaces commits and needs --force-with-lease, only when the user asked for it`,
            2,
        );
    const argv = [
        'push',
        '--porcelain',
        ...(o.dryRun ? ['--dry-run'] : []),
        ...(plan === 'force' ? [`--force-with-lease=refs/heads/${dest.branch}:${remote}`] : []),
        'origin',
        `HEAD:refs/heads/${dest.branch}`,
    ];
    log(`git ${argv.join(' ')}`);
    const r = spawnSync('git', argv, { cwd: from, encoding: 'utf8' });
    log(`${r.stdout}${r.stderr}`.trim());
    if (r.status !== 0) {
        if (rebased) git(['reset', '--quiet', '--hard', c.head], from);
        throw new PrepError(`the push failed (exit ${r.status})${rebased ? '; HEAD is back where it was' : ''}`, 1);
    }
    if (!o.dryRun)
        writeState(o.work, s => {
            s.push = {
                at: new Date().toISOString(),
                branch: dest.branch,
                sha: head,
                before: remote,
                forced: plan === 'force',
                rebased,
            };
        });

    return 0;
};

// ------------------------------------------------------------------ comment
export const DEFAULT_COMMENT_KEY = 'pr-deliver';
export const COMMENT_KEY = /^[a-z0-9][a-z0-9-]*$/;
/** Marker for one auto-updated PR comment slot (`--key <id>`). */
export const markerFor = (key = DEFAULT_COMMENT_KEY): string => {
    if (!COMMENT_KEY.test(key))
        throw new PrepError(`--key must match ${COMMENT_KEY.source} (e.g. profiling, ui-check), not ${key}`, 2);

    return `<!-- suite-skills:${key} -->`;
};
export const MARKER = markerFor(DEFAULT_COMMENT_KEY);
/** A model name and version as people write it ("Claude Opus 5.5", "GPT-5.3-Codex"), not a model id ("claude-opus-5.5"). */
export const isAgentName = (s: string): boolean => /^[A-Z][\w.-]*( [\w.-]+)*$/.test(s) && /\d/.test(s);
/** The comment: the agent's prefix on its first line (unless the text has one), and the keyed marker at the end. */
export const commentBody = (agent: string, text: string, key = DEFAULT_COMMENT_KEY): string => {
    const marker = markerFor(key);
    const body = text.trim().replaceAll(marker, '').trim();
    const prefixed = body.startsWith('🤖 Agent ')
        ? body
        : /^#{1,6}\s/.test(body)
          ? `🤖 Agent ${agent}:\n\n${body}`
          : `🤖 Agent ${agent}: ${body}`;

    return `${prefixed}\n\n${marker}\n`;
};
/** Update `s.comments[key]` (migrating legacy `s.comment` into `pr-deliver`) and keep `s.comment` current. */
export const recordComment = (s: DeliverState, key: string, entry: CommentState): void => {
    const prev = s.comments ?? (s.comment ? { [DEFAULT_COMMENT_KEY]: s.comment } : {});
    s.comments = { ...prev, [key]: entry };
    if (key === DEFAULT_COMMENT_KEY || !s.comment) s.comment = entry;
};
const resultsText = (work: string): string => {
    const f = path.join(work, 'abverify', 'results.md');
    if (!fs.existsSync(f)) throw new PrepError(`no ${f}: suite-ab-verify run first, or --body-file`, 2);

    return `e2e results: the PR's e2e tests on builds of its base and its head (suite-ab-verify).\n\n${fs.readFileSync(f, 'utf8')}`;
};

export const comment = (o: {
    work: string;
    from: string;
    pr: number;
    agent: string;
    key?: string;
    bodyFile?: string;
    dryRun: boolean;
    log?: Log;
}): number => {
    const log = o.log ?? say;
    const key = o.key ?? DEFAULT_COMMENT_KEY;
    const marker = markerFor(key);
    if (!isAgentName(o.agent))
        throw new PrepError(`--agent is the model's name and version ("Claude Opus 5.5"), not ${o.agent}`, 2);
    if (!o.bodyFile && key !== DEFAULT_COMMENT_KEY)
        throw new PrepError(`--body-file is required when --key is ${key}`, 2);
    const body = commentBody(o.agent, o.bodyFile ? fs.readFileSync(o.bodyFile, 'utf8') : resultsText(o.work), key);
    const me = gh(o.from, ['api', 'user', '--jq', '.login']).trim();
    const mine = gh(o.from, [
        'api',
        '--paginate',
        `repos/{owner}/{repo}/issues/${o.pr}/comments`,
        '--jq',
        `.[] | select(.user.login == "${me}") | select(.body | contains("${marker}")) | {id, url: .html_url}`,
    ])
        .split('\n')
        .filter(Boolean)
        .map(l => parseJson(GhCommentItemSchema, l, `gh comments PR ${o.pr}`));
    const existing = mine.at(-1);
    if (o.dryRun) {
        log(
            `${existing ? `would update [${key}] ${existing.url}` : `would comment [${key}] on PR ${o.pr}`}:\n\n${body}`,
        );

        return 0;
    }
    const input = path.join(deliverDir(o.work), `comment-${key}.json`);
    fs.mkdirSync(deliverDir(o.work), { recursive: true });
    fs.writeFileSync(input, JSON.stringify({ body }));
    const answer = parseJson(
        GhCommentAnswerSchema,
        existing
            ? gh(o.from, [
                  'api',
                  '-X',
                  'PATCH',
                  `repos/{owner}/{repo}/issues/comments/${existing.id}`,
                  '--input',
                  input,
              ])
            : gh(o.from, ['api', '-X', 'POST', `repos/{owner}/{repo}/issues/${o.pr}/comments`, '--input', input]),
        'GitHub comment response',
    );
    const action = existing ? 'updated' : 'created';
    writeState(o.work, s => {
        recordComment(s, key, {
            at: new Date().toISOString(),
            id: answer.id,
            url: answer.html_url,
            action,
        });
    });
    log(`${action} [${key}] ${answer.html_url}`);

    return 0;
};

// ------------------------------------------------------------------ patch-body
const BOT_MARKER = /^<!--[^\n]*:START\s*-->(?:\n|$)/m;
const HEADING = /^(#{1,6})\s+\S/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Replace one ATX heading section inside a live PR description while keeping every `<!-- ...:START -->` bot section
 * onward and the original CRLF/LF line endings intact. Throws when the heading matches zero or multiple times outside
 * fenced code blocks.
 */
export const patchPrBody = (live: string, heading: string, content: string, agent?: string): string => {
    const target = heading.trim();
    const hm = HEADING.exec(target);
    if (!hm?.[1])
        throw new PrepError(`--heading must be an ATX Markdown heading (e.g. "## Description"), not ${heading}`, 2);
    if (agent !== undefined && !isAgentName(agent))
        throw new PrepError(`--agent is the model's name and version ("Claude Opus 5.5"), not ${agent}`, 2);
    const level = hm[1].length;
    const eol = live.includes('\r\n') ? '\r\n' : '\n';
    const norm = live.replaceAll('\r\n', '\n');
    const botIdx = norm.search(BOT_MARKER);
    const editable = botIdx === -1 ? norm : norm.slice(0, botIdx);
    const botTail = botIdx === -1 ? '' : norm.slice(botIdx);

    const lines = editable.split('\n');
    const matches: number[] = [];
    const headingLevels = new Map<number, number>();
    let fence: { ch: string; len: number } | null = null;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        const fm = FENCE.exec(line);
        if (fm?.[1]) {
            const ch = fm[1][0] ?? '';
            const len = fm[1].length;
            if (!fence) fence = { ch, len };
            else if (
                fence.ch === ch &&
                len >= fence.len &&
                new RegExp(`^ {0,3}${ch}{${fence.len},}[ \\t]*$`).test(line)
            )
                fence = null;
            continue;
        }
        if (fence) continue;
        const m = HEADING.exec(line.trim());
        if (m?.[1]) {
            headingLevels.set(i, m[1].length);
            if (line.trim() === target) matches.push(i);
        }
    }
    if (matches.length === 0) throw new PrepError(`heading "${target}" not found in PR body`, 2);
    if (matches.length > 1)
        throw new PrepError(
            `heading "${target}" matched ${matches.length} times in PR body: refusing ambiguous patch`,
            2,
        );

    const start = matches[0] as number;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
        const lvl = headingLevels.get(i);
        if (lvl !== undefined && lvl <= level) {
            end = i;
            break;
        }
    }

    const clean = content.replaceAll('\r\n', '\n').trim();
    const before = lines.slice(0, start + 1);
    const after = lines.slice(end);
    let editableOut: string;
    if (after.length > 0) {
        const section = clean ? ['', ...clean.split('\n'), ''] : [''];
        editableOut = [...before, ...section, ...after].join('\n');
    } else if (botTail) {
        const section = clean ? ['', ...clean.split('\n'), '', ''] : ['', ''];
        editableOut = [...before, ...section].join('\n');
    } else {
        const section = clean ? ['', ...clean.split('\n')] : [];
        editableOut = `${[...before, ...section].join('\n')}\n`;
    }

    if (agent && !editableOut.startsWith('🤖 Agent ')) editableOut = `🤖 Agent ${agent}:\n\n${editableOut}`;
    const result = `${editableOut}${botTail}`;

    return eol === '\r\n' ? result.replaceAll('\n', '\r\n') : result;
};

export const patchBody = (o: {
    work: string;
    from: string;
    pr: number;
    heading: string;
    bodyFile: string;
    agent?: string;
    dryRun: boolean;
    log?: Log;
}): number => {
    const log = o.log ?? say;
    const live = gh(o.from, ['pr', 'view', String(o.pr), '--json', 'body', '--jq', '.body']);
    const next = patchPrBody(live, o.heading, fs.readFileSync(o.bodyFile, 'utf8'), o.agent);
    if (o.dryRun) {
        log(
            `${next === live ? `PR #${o.pr} ${o.heading} already matches` : `would patch PR #${o.pr} ${o.heading}`}:\n\n${next}`,
        );

        return 0;
    }
    if (next === live) {
        log(`PR #${o.pr} ${o.heading} is already up to date`);

        return 0;
    }
    const dir = deliverDir(o.work);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'pr-body.md');
    fs.writeFileSync(file, next);
    gh(o.from, ['pr', 'edit', String(o.pr), '--body-file', file]);
    const verified = gh(o.from, ['pr', 'view', String(o.pr), '--json', 'body', '--jq', '.body']);
    if (verified.replaceAll('\r\n', '\n').trimEnd() !== next.replaceAll('\r\n', '\n').trimEnd())
        throw new PrepError(`PR #${o.pr} body after edit did not match the patched text: inspect it on GitHub`, 1);
    writeState(o.work, s => {
        s.bodyPatch = { at: new Date().toISOString(), pr: o.pr, heading: o.heading.trim() };
    });
    log(`patched PR #${o.pr} ${o.heading.trim()}`);

    return 0;
};

// ------------------------------------------------------------------ CI
/** Failed or cancelled fails, then anything pending (or nothing reported yet) is pending, else it passed. */
export const ciSummary = (runs: CiRun[]): { state: CiState; counts: Record<string, number>; failed: CiRun[] } => {
    const counts: Record<string, number> = {};
    for (const r of runs) counts[r.bucket] = (counts[r.bucket] ?? 0) + 1;
    const failed = runs.filter(r => r.bucket === 'fail' || r.bucket === 'cancel');
    const state: CiState = failed.length ? 'fail' : !runs.length || counts.pending ? 'pending' : 'pass';

    return { state, counts, failed };
};
const ciRuns = (from: string, pr: number): CiRun[] => {
    const r = spawnSync('gh', ['pr', 'checks', String(pr), '--json', 'name,bucket,link'], {
        cwd: from,
        encoding: 'utf8',
    });
    // it exits 1 when a check failed and 8 while one is pending, with the list all the same; none yet is no list
    let v: unknown = [];
    try {
        v = JSON.parse(r.stdout);
    } catch {
        if (!/no checks reported/i.test(r.stderr))
            throw new PrepError(`gh pr checks ${pr} failed (exit ${r.status}): ${r.stderr.trim()}`, 1);
    }
    const parsed = z.array(CiRunSchema).safeParse(v);

    return parsed.success ? parsed.data : [];
};

export const ci = async (o: {
    work: string;
    from: string;
    pr: number;
    wait: boolean;
    minutes: number;
    log?: Log;
}): Promise<number> => {
    const log = o.log ?? say;
    const pushed = readState(o.work).push?.sha;
    const until = Date.now() + o.minutes * 60000;
    let last = '';
    // the PR's head contains the last push (someone may have pushed on top, or updated the branch from its base)
    const seen = async (head: string): Promise<boolean> => {
        if (!pushed || head === pushed) return true;
        if (!hasCommit(o.from, head))
            await gitFetch(o.from, ['--quiet', 'origin', `+refs/pull/${o.pr}/head:refs/remotes/origin/pr/${o.pr}`], {
                log,
            }).catch(() => undefined);

        return hasCommit(o.from, head) && isAncestor(o.from, pushed, head);
    };
    for (;;) {
        const head = gh(o.from, ['pr', 'view', String(o.pr), '--json', 'headRefOid', '--jq', '.headRefOid']).trim();
        const hasPush = await seen(head);
        const s = hasPush ? ciSummary(ciRuns(o.from, o.pr)) : { state: 'pending' as const, counts: {}, failed: [] };
        const line = `${short(head)}: ${s.state} ${JSON.stringify(s.counts)}${hasPush ? '' : ` (GitHub has not seen ${short(pushed ?? null)} yet)`}`;
        if (line !== last) log(line);
        last = line;
        if (s.state !== 'pending' || !o.wait || Date.now() > until) {
            for (const f of s.failed) {
                const run = /\/runs\/(\d+)/.exec(f.link)?.[1];
                log(`  FAILED ${f.name}: ${f.link}${run ? `\n    gh run view ${run} --log-failed` : ''}`);
            }
            writeState(o.work, st => {
                st.ci = { at: new Date().toISOString(), head, state: s.state, failed: s.failed.map(f => f.name) };
            });

            return s.state === 'pass' ? 0 : s.state === 'fail' ? 1 : 3;
        }
        await sleep(60000);
    }
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: pr-deliver <command> (see the header of shared/deliver.ts)
  check      --work W [--from DIR] (--pr N | --branch NAME [--base develop])
  push       --work W [--from DIR] (--pr N | --branch NAME) [--rebase] [--force-with-lease] [--dry-run]
  comment    --work W --pr N --agent "<Model> <Version>" [--key ID] [--body-file F] [--dry-run]
  patch-body --work W --pr N --heading "## Description" --body-file F [--agent "<Model> <Version>"] [--dry-run]
  ci         --work W --pr N [--wait] [--minutes N]
  status     --work W`;

const statusText = (s: DeliverState): string => {
    const lines: string[] = [];
    const c = s.check;
    if (c) {
        lines.push(
            `check ${c.ok ? 'PASSED' : 'FAILED'} ${c.at}: HEAD ${short(c.head)} → ${c.branch} (origin ${short(c.remote)}), ${c.baseRef} ${short(c.tip)}, ${c.behind} behind${c.replayed ? `, checked replayed ${short(c.replayed)}` : ''}`,
        );
        if (c.problem) lines.push(`  ${c.problem}`);
        for (const st of c.steps)
            lines.push(`  ${st.code === 0 ? 'ok  ' : 'FAIL'} ${st.label} (${st.seconds} s) ${st.log}`);
    }
    if (s.push)
        lines.push(
            `push ${s.push.at}: ${s.push.branch} ${short(s.push.before)} → ${short(s.push.sha)}${s.push.forced ? ' (forced)' : ''}${s.push.rebased ? ' (rebased)' : ''}`,
        );
    const comments = s.comments ?? (s.comment ? { [DEFAULT_COMMENT_KEY]: s.comment } : undefined);
    if (comments) {
        for (const [k, cmt] of Object.entries(comments).sort(([a], [b]) => a.localeCompare(b)))
            lines.push(`comment[${k}] ${cmt.action} ${cmt.at}: ${cmt.url}`);
    }
    if (s.bodyPatch) lines.push(`patch-body ${s.bodyPatch.at}: PR #${s.bodyPatch.pr} ${s.bodyPatch.heading}`);
    if (s.ci)
        lines.push(
            `ci ${s.ci.state} ${s.ci.at} for ${short(s.ci.head)}${s.ci.failed.length ? `: ${s.ci.failed.join(', ')}` : ''}`,
        );

    return lines.join('\n') || 'nothing delivered yet';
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
                pr: { type: 'string' },
                branch: { type: 'string' },
                base: { type: 'string' },
                rebase: { type: 'boolean', default: false },
                'force-with-lease': { type: 'boolean', default: false },
                'dry-run': { type: 'boolean', default: false },
                agent: { type: 'string' },
                key: { type: 'string' },
                heading: { type: 'string' },
                'body-file': { type: 'string' },
                wait: { type: 'boolean', default: false },
                minutes: { type: 'string' },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const { values: o, positionals } = parsed;
    try {
        const work = checkWork(o.work);
        const from = o.from ? path.resolve(o.from) : positionals[0] === 'status' ? '' : checkoutHere();
        const pr = o.pr === undefined ? undefined : Number(o.pr);
        if (pr !== undefined && !(Number.isInteger(pr) && pr > 0)) throw new PrepError('--pr is a PR number', 2);
        switch (positionals[0] ?? '') {
            case 'check': {
                const s = await check({
                    work,
                    from,
                    dest: destinationOf(from, {
                        ...(pr !== undefined ? { pr } : {}),
                        ...(o.branch !== undefined ? { branch: o.branch } : {}),
                        ...(o.base !== undefined ? { base: o.base } : {}),
                    }),
                });

                return s.ok ? 0 : 1;
            }
            case 'push':
                return push({
                    work,
                    from,
                    dest: destinationOf(from, {
                        ...(pr !== undefined ? { pr } : {}),
                        ...(o.branch !== undefined ? { branch: o.branch } : {}),
                        ...(o.base !== undefined ? { base: o.base } : {}),
                    }),
                    rebase: o.rebase,
                    force: o['force-with-lease'],
                    dryRun: o['dry-run'],
                });
            case 'comment':
                if (pr === undefined || !o.agent) break;

                return comment({
                    work,
                    from,
                    pr,
                    agent: o.agent,
                    ...(o.key ? { key: o.key } : {}),
                    ...(o['body-file'] ? { bodyFile: path.resolve(o['body-file']) } : {}),
                    dryRun: o['dry-run'],
                });
            case 'patch-body':
                if (pr === undefined || !o.heading || !o['body-file']) break;

                return patchBody({
                    work,
                    from,
                    pr,
                    heading: o.heading,
                    bodyFile: path.resolve(o['body-file']),
                    ...(o.agent ? { agent: o.agent } : {}),
                    dryRun: o['dry-run'],
                });
            case 'ci': {
                if (pr === undefined) break;
                const minutes = Number(o.minutes ?? 90);
                if (!(minutes > 0 && minutes <= 600)) throw new PrepError('--minutes is 1 to 600', 2);

                return await ci({ work, from, pr, wait: o.wait, minutes });
            }
            case 'status':
                say(statusText(readState(work)));

                return 0;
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
