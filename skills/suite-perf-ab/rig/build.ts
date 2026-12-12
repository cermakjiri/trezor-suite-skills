/**
 * Production builds of every side of a run, each in its own copy-on-write clone of the checkout,
 * cached by commit, variant and build profile: a second run against the same base reuses its build.
 *
 *   node build.ts --run=<name|dir> [--targets=web|desktop|web,desktop] [--sides=A,B]
 *        [--profile=release|preview] [--rebuild] [--network-install] [--repo=<checkout>]
 *
 * First the revisions: run.json `base` (revs.ts) must say the feature branch is up to date with its
 * target branch, or that being behind was accepted. Without a `base` (sides written by hand: an A/A
 * run, a variant) it says so and goes on.
 *
 * Per side, CI's recipe (.github/workflows/build-suite-web.yml, build-suite-desktop-e2e.yml) in a
 * clone of the main checkout, by the build cache every skill shares (shared/builds.ts):
 *   clone         clonefile.py (suite-skills shared/): APFS clonefile of the nearest built clone (the same
 *                 yarn.lock, else the fewest lines of it changed), else of the main checkout, ~20 s
 *   bridge port   run.json `bridgePort` (21338): each side is built as a variant with the desktop app's bridge
 *                 moved off 21328, where tenv's Docker publishes its own (shared/builds.ts bridgePortVariant: the
 *                 places found by their text, checked); its main bundle must keep no 21328
 *   checkout      git checkout --force --detach <sha>. A `patch` (a variant: a reverted hunk, a tweaked
 *                 constant) is first committed in the main checkout with a fixed author, message and date,
 *                 so the variant has a deterministic commit of its own, and that is what its bundle
 *                 carries. .env.local
 *                 (inherited from the checkout, read by the webpack config through dotenv) is set
 *                 aside: a build sees the rig's environment only
 *   yarn install  offline, --immutable --mode=skip-build, ~3 s (--network-install lets yarn fetch)
 *   prep          what CI regenerates before every build, instead of whatever the checkout had when it
 *                 was cloned: the message-system config (sign-config, development key),
 *                 @suite/app-assets browser-detection + favicon, and for desktop @trezor/transport-bridge
 *                 build:lib. The guide content (guide-pull-content clones a repo over the network) stays
 *                 as inherited; its hash is recorded and preflight compares the sides
 *   web           yarn workspace @suite-app/web-app build (@suite/web-app before 2026-11)  (~35-60 s)
 *   desktop       yarn workspace @suite-app/desktop-app clean, build:ui, build:app   (~80 s)
 *   fingerprint   the bundle must carry the clone's HEAD commit, the profile's codesign flag and no
 *                 coverage (rig/fingerprint.ts); its React Compiler coverage is recorded
 * with SENTRY_AUTH_TOKEN='', every knob a shell or .env.local could leak scrubbed (INSTRUMENT_CODE,
 * NODE_ENV, IS_CODESIGN_BUILD, TANSTACK_REACT_QUERY_DEV_TOOLS, TRANSPORT_BROWSER_PING, ASSET_PREFIX,
 * TEST_BUILD, …), the profile's variables set (shared/builds.ts PROFILES: release = IS_CODESIGN_BUILD=true,
 * the default; preview, which the shared cache calls plain = unset), by the Node the revision's .nvmrc
 * pins when nvm has it (else the newest installed Node of its major; preflight.ts warns).
 *
 * Parallel runs: one build per clone at a time (another run that needs the same commit waits, then
 * finds it built), and every yarn step, the install included, holds the machine slot (shared/lock.ts), so
 * no install or build runs next to another run's page session. A build that is not cached refuses a clone
 * that a live session, exploration or recording is serving.
 *
 * Writes sha, buildSha, profile, clone, web, desktop, fingerprint and guide into run.json's sides —
 * a merge-write: the file is read again right before writing and nothing else changes, so edits
 * made while it builds (title, pr, device, scenario, cfg, …) survive; a side re-pinned meanwhile gets
 * no record of the old build. Then, for every target both sides have built, the bundle comparison
 * (rig/bundlediff.ts): code-identical apart from mangled names, hashes, commit and signed config,
 * or the differing files — run.json `bundles`; a code-identical target is unaffected by the change.
 * --profile with --sides builds just those sides another way: a build-config A/B (the same commit in
 * two profiles); run.json's build.profile then stays the run's, and preflight and the report say the
 * sides differ.
 * Clones live in $PERF_AB_HOME/clones/<sha12 of the build commit>.<release|plain>, next to the other skills'
 * clones, each copied from the nearest built clone (~1.3 GiB of real disk; 6–9.5 GiB from the
 * main checkout); cleanup.mjs --auto removes stale ones.
 *
 * Progress: steps are numbered per side ("[A 3/7] web build … (last 0:52)", then "… done in 0:53"),
 * a heartbeat line every 30 s of a step (every step's output goes to its log file, never to stdout).
 * $PERF_AB_HOME/timings.json keeps the last durations of every step for the estimates;
 * <run dir>/build-status.json has the side, step, its estimate, any wait and the state for status.ts.
 *
 * Adding a target (suite-native later): its prep, yarn steps and outputs in shared/builds.ts (TARGET_STEPS,
 * outputsOf), its output dir and check in TARGET below, a fingerprint part (fingerprint.ts partsOf) and a
 * launcher (launch.ts).
 *
 * Runs inside the Bash sandbox (the clone dir is under ~/.local/share).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
    bridgePortLeftIn,
    bridgePortVariant,
    build,
    cloneName,
    clonesRoot,
    plannedSteps,
    readRecord,
    variantCommit,
} from '../../../shared/builds.ts';
import { errorMessage } from '../../../shared/errors.ts';
import { type Target, TargetSchema, tryReadJsonFile } from '../../../shared/parse.ts';
import { appPackage } from '../../../shared/worktree.ts';
import { compareRun } from './bundlediff.ts';
import { FP_VERSION, fingerprint, fingerprintText } from './fingerprint.ts';
import {
    PROFILES,
    clock,
    dur,
    exists,
    git,
    home,
    list,
    loadRun,
    log,
    mainCheckout,
    median,
    parseArgs,
    profileOf,
    repoRoot,
    resolveIn,
    strArg,
    updateRun,
    writeJson,
    writeJsonSafe,
} from './lib.ts';
import {
    type BuildStatus,
    type CloneBuildState,
    CloneBuildStateSchema,
    type Fingerprint,
    type LoadedRun,
    type RunSide,
    TimingsFileSchema,
} from './schemas.ts';

const USAGE =
    'usage: node build.ts --run=<name|dir> [--targets=web|desktop|web,desktop] [--sides=A,B] [--profile=release|preview] [--rebuild] [--network-install] [--repo=<checkout>]';

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

let run: LoadedRun = loadRun(strArg(args['run']));
const rawTargets = list(strArg(args['targets']) ?? run.target ?? 'web');
const TARGETS: Target[] = rawTargets.map(t => {
    const parsed = TargetSchema.safeParse(t);
    if (!parsed.success) throw new Error(`unknown target ${t} (${TargetSchema.options.join(', ')})`);

    return parsed.data;
});
const sideFlags = list(args['sides']);
const sides = sideFlags.length ? sideFlags : Object.keys(run.sides);
// the checkout to clone: the main one has node_modules, .yarn/cache and every fetched object
const baseRoot = repoRoot(strArg(args['repo']) ?? run.repo);
const repo = mainCheckout(baseRoot) || baseRoot;
const PROFILE = profileOf(run, strArg(args['profile']));
// the shared builds hold the machine for every yarn step and pick the revision's .nvmrc Node themselves
for (const [flag, why] of [
    ['slot', 'builds always hold the machine'],
    ['node', "builds use the revision's .nvmrc Node (or its newest installed major)"],
] as const)
    if (args[flag] !== undefined) throw new Error(`--${flag} is gone: ${why} (shared/builds.ts)`);
const short = (s: string | null | undefined): string => (s ? s.slice(0, 10) : '–');

// ------------------------------------------------------------------ what a target is
// Where its output is and what it must hold (the build itself is shared/builds.ts's). `@app/<app>` names an app
// workspace at the revision's layout (shared/worktree.ts appPackage).
const jsFiles = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.js')) out.push(p);
        }
    };
    if (exists(dir)) walk(dir);

    return out;
};
const TARGET_SPEC: Record<Target, { out: (clone: string) => string; check: (dir: string) => number }> = {
    web: {
        out: clone => path.join(appPackage(clone, 'web-app').dir, 'build'),
        check: dir => {
            const js = jsFiles(path.join(dir, 'js'));
            if (!js.some(f => /\/main\.[0-9a-f]{8,}\.js$/.test(f)))
                throw new Error(`web build in ${dir} has no hashed js/main.<hash>.js — a dev build?`);

            return js.length;
        },
    },
    desktop: {
        out: clone => appPackage(clone, 'desktop-app').dir,
        check: dir => {
            if (!exists(path.join(dir, 'dist', 'app.js')) || !exists(path.join(dir, 'build', 'index.html')))
                throw new Error(`desktop build in ${dir} lacks dist/app.js or build/index.html`);

            return jsFiles(path.join(dir, 'build')).length;
        },
    },
};
const TARGET_KEYS: readonly Target[] = TargetSchema.options;
// run.json bridgePort: every side built with the desktop app's bridge moved off 21328 (tenv's, published by Docker)
const BRIDGE_PORT = run.bridgePort === undefined || run.bridgePort === null ? null : Number(run.bridgePort);
if (BRIDGE_PORT !== null && !(Number.isInteger(BRIDGE_PORT) && BRIDGE_PORT >= 1024 && BRIDGE_PORT <= 65535))
    throw new Error(`run.json bridgePort is a port number (21338), not ${JSON.stringify(run.bridgePort)}`);

const fileHash = (f: string): string | null =>
    exists(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12) : null;
// what run.json keeps of a fingerprint (the clone's state file has all of it)
const compact = (fp: Fingerprint): Fingerprint => ({
    v: fp.v,
    commit: fp.commit,
    verified: fp.verified,
    release: fp.release,
    files: fp.files,
    coverageFiles: fp.coverageFiles,
    mixed: fp.mixed,
    at: fp.at,
    compiler: {
        ...fp.compiler,
        areas: fp.compiler.areas.slice(0, 15),
        moreAreas: Math.max(0, fp.compiler.areas.length - 15),
    },
    parts: Object.fromEntries(
        Object.entries(fp.parts).map(([k, p]) => [
            k,
            { commit: p.commit, files: p.files, bytes: p.bytes, sentinels: p.sentinels },
        ]),
    ),
});

// ------------------------------------------------------------------ the revisions
const b = run.base;
if (!b) {
    log(
        'note: the revisions were not pinned by revs.ts — no up-to-date check (fine for an A/A run or hand-picked SHAs)',
    );
} else if (b.state === 'behind') {
    throw new Error(
        `the feature branch is ${b.behind} commits behind origin/${b.branch} (revs.ts, ${b.checkedAt}): rebase it and pin again, or pin with --accept-behind=replay|merge-base|merge-ref`,
    );
} else {
    log(
        `revisions: ${b.state === 'up-to-date' ? `B up to date with origin/${b.branch}` : `B ${b.behind} commits behind origin/${b.branch}, accepted as ${b.mode ?? '–'}`} (pinned ${b.checkedAt.slice(0, 16).replace('T', ' ')})`,
    );
}

// ------------------------------------------------------------------ progress
const TIMINGS = path.join(home(), 'timings.json');
const timings: Record<string, number[]> = { ...tryReadJsonFile(TimingsFileSchema, TIMINGS)?.steps };
const typical = (name: string): number | null => {
    const vals = timings[name];

    return vals?.length ? median(vals) : null;
};
const estOf = (names: readonly string[]): number | null =>
    names.reduce<number | null>((t, n) => {
        const typ = typical(n);

        return t === null || typ === null ? null : t + typ;
    }, 0);
const record = (name: string, ms: number): void => {
    // re-read: a build of another run may have written meanwhile
    const steps: Record<string, number[]> = { ...tryReadJsonFile(TimingsFileSchema, TIMINGS)?.steps };
    steps[name] = [...(steps[name] ?? []), Math.round(ms)].slice(-5);
    timings[name] = steps[name];
    // timings and status never fail a build
    writeJsonSafe(TIMINGS, { steps, updatedAt: new Date().toISOString() });
};
const sideStates: Record<string, string> = {};
const status: BuildStatus = {
    pid: process.pid,
    state: 'running',
    startedAt: new Date().toISOString(),
    updatedAt: null,
    targets: TARGETS,
    profile: PROFILE,
    sides: sideStates,
    side: null,
    step: null,
    waiting: null,
    etaMs: null,
    etaAt: null,
    error: null,
};
const saveStatus = (): void => {
    status.updatedAt = new Date().toISOString();
    writeJsonSafe(path.join(run.dir, 'build-status.json'), status);
};
for (const [sig, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
] as const) {
    process.once(sig, () => {
        status.state = 'interrupted';
        status.error = sig;
        saveStatus();
        log(
            `build interrupted by ${sig}${status.step ? ` in [${status.side ?? '?'} ${status.step.i ?? '?'}/${status.step.n ?? '?'}] ${status.step.name}` : ''} — run it again; finished targets are cached`,
        );
        // the exit handlers drop this process's lock tickets
        process.exit(code);
    });
}

// targets this invocation built: another side on the same clone (an A/A run) reuses them, --rebuild or not
const builtNow = new Set<string>();
// the shared cache (shared/builds.ts) calls the rig's preview profile plain
const SHARED_PROFILE = PROFILES[PROFILE].shared;

interface PreviewJob {
    preview: true;
    key: string;
    side: RunSide;
    steps: string[];
}

interface BuildJob {
    preview: false;
    key: string;
    side: RunSide;
    sha: string;
    buildSha: string;
    patch: string | null;
    patchHash: string | null;
    variant: string | null;
    name: string;
    clone: string;
    stateFile: string;
    todo: Target[];
    steps: string[];
}

type Job = PreviewJob | BuildJob;

// what a side needs: computed up front for the estimate, and again when its turn comes
const jobOf = (key: string): Job => {
    const side = run.sides[key];
    if (!side) throw new Error(`run.json has no side ${key}`);
    if (side.url && !side.rev) return { preview: true, key, side, steps: [] };
    if (!side.rev || side.rev.startsWith('<'))
        throw new Error(`side ${key} has no revision yet — pin the sides with revs.ts first`);
    let sha: string;
    try {
        sha = git(['rev-parse', '--verify', `${side.rev}^{commit}`], repo);
    } catch {
        throw new Error(
            `side ${key}: ${side.rev} is not in ${repo} — pin it with revs.ts (or git fetch origin <branch> / pull/<n>/head)`,
        );
    }
    const patch = side.patch ? resolveIn(run.dir, side.patch) : null;
    const patchHash = patch
        ? crypto.createHash('sha256').update(fs.readFileSync(patch)).digest('hex').slice(0, 8)
        : null;
    const variant = side.variant || (patchHash ? `patch-${patchHash}` : null);
    // a variant is a commit of its own (deterministic, made in the main checkout): its bundle names it. The bridge
    // port moves on top of it: a variant of the variant
    const patched = patch && variant ? variantCommit(repo, sha, patch, variant) : sha;
    const buildSha = BRIDGE_PORT ? bridgePortVariant(repo, patched, BRIDGE_PORT) : patched;
    const name = cloneName(buildSha, SHARED_PROFILE);
    const clone = path.join(clonesRoot(), name);
    const rec = readRecord(clone);
    const todo = TARGETS.filter(
        t => (Boolean(args['rebuild']) && !builtNow.has(`${clone}:${t}`)) || !(rec?.sha === buildSha && rec.targets[t]),
    );

    return {
        preview: false,
        key,
        side,
        sha,
        buildSha,
        patch,
        patchHash,
        variant,
        name,
        clone,
        stateFile: path.join(clone, '.perf-ab-build.json'),
        todo,
        steps: todo.length ? plannedSteps(todo, { cloned: exists(clone) }) : [],
    };
};

const buildSide = async (job: BuildJob, later: readonly string[]): Promise<void> => {
    const { key, side, sha, buildSha, patch, patchHash, variant, clone, stateFile, todo } = job;
    log(
        `${key} ${short(side.rev)} = ${sha.slice(0, 12)}${variant ? ` + ${variant} (${short(buildSha)})` : ''} · ${PROFILE}: ${todo.length ? `build ${todo.join(', ')}` : 'cached'} (${clone})`,
    );
    sideStates[key] = todo.length ? 'building' : 'cached';
    let i = 0;
    // one numbered step of shared/builds.ts: "[A 2/7] yarn install … (last 0:03)" … "[A 2/7] yarn install done in 0:03"
    const step = async <T>(stepName: string, fn: () => Promise<T>): Promise<T> => {
        i += 1;
        const n = Math.max(job.steps.length, i);
        const tag = `[${key} ${i}/${n}]`;
        const t0 = Date.now();
        const est = typical(stepName);
        const rest = estOf(job.steps.slice(i).concat(later));
        const eta = (): number | null => {
            const left = est === null || rest === null ? null : Math.max(0, est - (Date.now() - t0)) + rest;
            status.etaMs = left;
            status.etaAt = left === null ? null : new Date(Date.now() + left).toISOString();
            saveStatus();

            return left;
        };
        status.side = key;
        status.step = { i, n, name: stepName, startedAt: new Date(t0).toISOString(), estMs: est };
        eta();
        const lastHist = timings[stepName]?.at(-1);
        log(`${tag} ${stepName} …${lastHist !== undefined ? ` (last ${dur(lastHist)})` : ''}`);
        const beat = setInterval(() => {
            const left = eta();
            log(
                `${tag} ${stepName} · ${dur(Date.now() - t0)}${est === null ? '' : ` of ≈ ${dur(est)}`}${left === null ? '' : ` · build ETA ${dur(left)} ≈ ${clock(Date.now() + left)}`}`,
            );
        }, 30000);
        try {
            const r = await fn();
            record(stepName, Date.now() - t0);
            log(`${tag} ${stepName} done in ${dur(Date.now() - t0)}`);

            return r;
        } catch (e) {
            log(`${tag} ${stepName} failed after ${dur(Date.now() - t0)}`);
            throw e;
        } finally {
            clearInterval(beat);
        }
    };
    const stateBox: { value: CloneBuildState | null } = { value: null };
    // the clone, the install and the builds are shared/builds.ts's (the build cache every skill uses); the rig adds
    // its fingerprints, under the same clone lock
    await build({
        repo,
        sha: buildSha,
        targets: TARGETS,
        profile: SHARED_PROFILE,
        rebuild: Boolean(args['rebuild']) && todo.length > 0,
        // a side replayed onto a newer base (revs.ts --accept-behind=replay, --also-pr): the cleanup judges it by its head
        ...(side.rebased ? { rebased: side.rebased } : {}),
        networkInstall: Boolean(args['networkInstall']),
        log: line => log(`   ${line}`),
        step,
        afterBuild: async built => {
            const prev = tryReadJsonFile(CloneBuildStateSchema, stateFile);
            const targetsState = { ...prev?.targets };
            stateBox.value = {
                ...prev,
                sha,
                buildSha,
                variant,
                patch,
                patchHash,
                profile: PROFILE,
                node: built.node,
                guide: fileHash(path.join(appPackage(clone, 'app-assets').dir, 'files', 'guide', 'index.json')),
                targets: targetsState,
            };
            for (const t of TARGET_KEYS) {
                const b = built.targets[t];
                if (!b) {
                    delete targetsState[t];
                    continue;
                }
                const st = targetsState[t];
                // fingerprinted already: this very build (its time), by this rig's fingerprint version
                if (st?.ok && st.at === b.at && st.fingerprint?.v === FP_VERSION) continue;
                const dir = TARGET_SPEC[t].out(clone);
                const files = TARGET_SPEC[t].check(dir);
                // the bundle proves the build: its commit is the clone's HEAD, its release string the profile's
                const fp = await fingerprint({ target: t, dir, expect: buildSha, repo: clone, rev: buildSha });
                // a port variant's main bundle keeps no 21328: the app would still reach tenv's bridge there
                const left = t === 'desktop' && BRIDGE_PORT ? bridgePortLeftIn(dir) : [];
                if (left.length)
                    throw new Error(
                        `the desktop main bundle still names 21328 (${left.map(f => path.relative(dir, f)).join(', ')}): the bridge port variant missed a place — see shared/builds.ts BRIDGE_PLACES`,
                    );
                log(`   ${t} fingerprint: ${fingerprintText(fp)}`);
                if (fp.verified !== true)
                    throw new Error(
                        `${t} bundle carries ${fp.mixed ? `several commits (${fp.mixed.map(short).join(', ')})` : fp.commit ? short(fp.commit) : 'no commit'}, but the clone is at ${short(buildSha)} — not this revision's build`,
                    );
                if (!fp.release || fp.release.codesign !== PROFILES[PROFILE].codesign)
                    throw new Error(
                        `${t} bundle is ${fp.release?.codesign ? '' : 'not '}a codesign build, the ${PROFILE} profile wants ${PROFILES[PROFILE].codesign ? 'one' : 'none'} — the build did not get its environment`,
                    );
                if (fp.coverageFiles)
                    throw new Error(
                        `${t} bundle is coverage-instrumented (${fp.coverageFiles} files) — INSTRUMENT_CODE leaked into the build`,
                    );
                targetsState[t] = { ok: true, dir, s: b.seconds, jsFiles: files, at: b.at, fingerprint: fp };
            }
            writeJson(stateFile, stateBox.value);
        },
    });
    const builtState: CloneBuildState = stateBox.value ?? {};
    for (const t of todo) builtNow.add(`${clone}:${t}`);
    if (todo.length) sideStates[key] = 'built';
    // run.json: this profile's clone only — a target this clone has not built is not taken from another profile
    const fpByTarget: Record<string, Fingerprint> = {};
    const targetDirs: Partial<Record<Target, string>> = {};
    for (const t of TARGET_KEYS) {
        const st = builtState.targets?.[t];
        if (!st?.ok || !st.dir) continue;
        targetDirs[t] = st.dir;
        if (st.fingerprint) fpByTarget[t] = compact(st.fingerprint);
    }
    // the run's profile follows a build of every side; --profile with --sides builds those sides another
    // way on purpose (a build-config A/B: the same commit in two profiles)
    const setProfile = !sideFlags.length || !run.build?.profile;
    // merge-write: run.json is read again right before writing and only what the build owns changes, so
    // edits made while it built (title, pr, device, scenario, cfg, …) survive. A side re-pinned meanwhile
    // keeps its new revision and gets no build record: this build is of the old one
    const skipBox: { value: string | null } = { value: null };
    const fresh = updateRun(run, r => {
        const s = r.sides[key];
        if (!s || s.rev !== side.rev) {
            skipBox.value = !s
                ? `side ${key} is no longer in run.json`
                : `side ${key} was re-pinned while it built (${short(side.rev)} → ${short(s.rev)})`;

            return false;
        }
        s.sha = sha;
        if (buildSha !== sha) s.buildSha = buildSha;
        else delete s.buildSha;
        s.profile = PROFILE;
        s.clone = clone;
        if (targetDirs.web) s.web = targetDirs.web;
        else delete s.web;
        if (targetDirs.desktop) s.desktop = targetDirs.desktop;
        else delete s.desktop;
        s.fingerprint = fpByTarget;
        s.guide = builtState.guide ?? null;
        if (BRIDGE_PORT) s.bridgePort = BRIDGE_PORT;
        else delete s.bridgePort;
        if (setProfile) r.build = { ...r.build, profile: PROFILE };

        return true;
    });
    if (skipBox.value)
        log(`   ${skipBox.value} — this build is not recorded in run.json; run build.ts again for the new revision`);
    run = fresh;
};

try {
    const jobs = sides.map(jobOf);
    const all = jobs.flatMap(j => j.steps);
    const total = estOf(all);
    log(
        `build ${TARGETS.join(',')} · ${PROFILE} · ${jobs.map(j => `${j.key} ${j.preview ? 'preview' : j.steps.length ? `${j.steps.length} steps` : 'cached'}`).join(', ')}${all.length ? ` · ${total === null ? 'no estimate yet (a step has never run here)' : `est ${dur(total)}, ≈ ${clock(Date.now() + total)}`}` : ''}`,
    );
    saveStatus();
    for (const [ji, planned] of jobs.entries()) {
        if (planned.preview) {
            log(planned.key, 'deployed preview, nothing to build:', planned.side.url);
            sideStates[planned.key] = 'preview';
            continue;
        }
        // read again: an earlier job (an A/A run) or another run may have built this very clone. One build per clone:
        // shared/builds.ts waits for a parallel run that builds the same commit, then finds it built
        const nextJob = jobOf(planned.key);
        if (nextJob.preview) continue;
        await buildSide(
            nextJob,
            jobs.slice(ji + 1).flatMap(j => j.steps),
        );
    }
    // both sides of a target built: is their code the same? (masked JS comparison, rig/bundlediff.ts)
    status.step = { name: 'bundle comparison' };
    saveStatus();
    const t0 = Date.now();
    const compared = compareRun(run, TARGETS);
    for (const l of compared) log(l);
    if (compared.length)
        log(
            `   bundle comparison in ${dur(Date.now() - t0)} → run.json bundles${compared.some(l => / code-identical between sides/.test(l)) ? ' · a code-identical target is unaffected by the change: report it so, do not time it' : ''}`,
        );
    status.state = 'finished';
    status.side = null;
    status.step = null;
    status.waiting = null;
    status.etaMs = 0;
    status.etaAt = new Date().toISOString();
    saveStatus();
} catch (e) {
    status.state = 'failed';
    status.error = errorMessage(e).slice(0, 2000);
    saveStatus();
    throw e;
}
log(
    'run.json updated:',
    Object.entries(run.sides)
        .map(([k, s]) => `${k}=${short(s.buildSha || s.sha)}${s.web ? ' web' : ''}${s.desktop ? ' desktop' : ''}`)
        .join(', '),
);
