/**
 * The build cache: production Suite builds of one commit, web and desktop, kept for reuse by every session.
 *
 * A build lives in an APFS clone of the main checkout, `$PERF_AB_HOME/clones/<sha12>.<profile>`, checked out at the
 * commit and built in place with CI's recipe (the same steps as suite-perf-ab's rig/build.mjs): the drivers in
 * shared/e2e/ serve and run a build from inside its clone, and the desktop app needs the clone's node_modules anyway.
 * `<clone>/.suite-build/build.json` is the provenance: the commit, the profile and its environment, the Node, and per
 * target the commit the bundle itself names and the automation tools version the revision ships.
 *
 * Profiles (the environment a build gets on top of a scrubbed one):
 *   e2e      what suite/e2e runs against: desktop with TEST_BUILD=true (the bundled message-system config is mocked),
 *            web as CI's web e2e build
 *   plain    no test knobs at all: what CI previews (suite-perf-ab's `preview`)
 *   release  IS_CODESIGN_BUILD=true, as released (suite-perf-ab's timing builds): no redux-logger, production
 *            endpoints, and no automation tools (a codesign build never has them)
 * e2e and plain ship the automation tools behind their runtime gate.
 *
 * A variant (suite-perf-ab: a reverted hunk, a tweaked constant) is a commit of its own, made by variantCommit in the
 * main checkout, and built like any other.
 *
 * CLI:
 *   node builds.ts build <rev> [--target web|desktop|web,desktop] [--profile e2e|plain|release] [--repo DIR]
 *                  [--network-install] [--rebuild] [--json]
 *   node builds.ts pr <number> [--repo DIR] [--rebased] [--json]     the base, head (and rebased) commits of a PR
 *   node builds.ts list [--json]
 *   node builds.ts path <sha|clone name> [--profile …]               the clone of a build, exit 1 when there is none
 *   node builds.ts rm <clone name>                                    refuses while an app serves the clone
 * Exit codes: 0 ok, 1 failed (see the log it names), 2 usage, 4/5 lock problems (shared/lock.ts).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { isObj } from './guards.ts';
import { type AcquireOptions, cloneUsers, holderText, perfAbHome, withLock } from './lock.ts';
import {
    PREP,
    PrepError,
    appPackage,
    cloneCheckout,
    git,
    gitFetch,
    hasScript,
    mainCheckout,
    nvmrcNode,
    proxyEnv,
    resolveAppArgv,
    resolveAppDir,
    spawnStep,
    yarnInstall,
    yarnPathOf,
} from './worktree.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
/** A lock wait said once per holder (the queue is polled every 400 ms). */
const waitLog = (what: string, log: Log): AcquireOptions => {
    let last = '';

    return {
        onWait: w => {
            const holder = holderText(w.holder);
            if (holder !== last) log(`[lock] waiting for ${what}: ${holder}`);
            last = holder;
        },
    };
};

export type Target = 'web' | 'desktop';
export const TARGETS: readonly Target[] = ['web', 'desktop'];
export type Profile = 'e2e' | 'plain' | 'release';
export const PROFILES: Record<
    Profile,
    { about: string; env: Record<Target, Record<string, string>>; codesign: boolean }
> = {
    e2e: {
        about: 'what suite/e2e runs against (desktop TEST_BUILD=true)',
        env: { web: {}, desktop: { TEST_BUILD: 'true' } },
        codesign: false,
    },
    plain: { about: 'no test knobs, as CI previews', env: { web: {}, desktop: {} }, codesign: false },
    release: {
        about: 'IS_CODESIGN_BUILD=true, as released: no redux-logger, production endpoints, no automation tools',
        env: { web: { IS_CODESIGN_BUILD: 'true' }, desktop: { IS_CODESIGN_BUILD: 'true' } },
        codesign: true,
    },
};
const isTarget = (t: string): t is Target => (TARGETS as readonly string[]).includes(t);
const isProfile = (p: string): p is Profile => p in PROFILES;

/** Knobs a developer shell or .env.local can carry that change what gets built (rig/build.mjs's list). */
export const SCRUB = [
    'INSTRUMENT_CODE',
    'NODE_ENV',
    'IS_CODESIGN_BUILD',
    'TANSTACK_REACT_QUERY_DEV_TOOLS',
    'TRANSPORT_BROWSER_PING',
    'ASSET_PREFIX',
    'TEST_BUILD',
    'LAUNCH_ELECTRON',
    'ANALYZE',
    'JWS_PRIVATE_KEY_ENV',
    'DESKTOP_APP_NAME',
];

export const clonesRoot = (): string => path.join(perfAbHome(), 'clones');
export const cloneName = (sha: string, profile: Profile): string => `${sha.slice(0, 12)}.${profile}`;
const META = '.suite-build';
const recordFile = (clone: string): string => path.join(clone, META, 'build.json');
const logsDir = (clone: string): string => path.join(clone, META, 'logs');
/** Packages a revision locks that the main checkout's cache lacks, fetched once for every clone (rig/build.mjs's). */
const sharedYarnCache = (): string => path.join(perfAbHome(), 'yarn-cache');

export interface TargetRecord {
    at: string;
    seconds: number;
    /** the commit the bundle's release strings name: always the build's sha (checked) */
    commit: string;
    jsFiles: number;
    /** AUTOMATION_TOOLS_VERSION at this revision, null before the tools existed */
    toolsVersion: number | null;
}
export interface BuildRecord {
    v: 1;
    name: string;
    sha: string;
    profile: Profile;
    /** environment the profile adds, per target */
    env: Record<Target, Record<string, string>>;
    repo: string;
    clone: string;
    node: string | null;
    /** a commit made here: a PR's head replayed onto a newer base */
    rebased?: { head: string; onto: string };
    /** when its install finished (records written before this field have it only by having a target built) */
    installedAt?: string;
    targets: Partial<Record<Target, TargetRecord>>;
}

const readJson = (f: string): unknown => {
    try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
        return null;
    }
};
const isTargetRecord = (v: unknown): v is TargetRecord =>
    isObj(v) &&
    typeof v.commit === 'string' &&
    typeof v.at === 'string' &&
    typeof v.seconds === 'number' &&
    typeof v.jsFiles === 'number' &&
    (v.toolsVersion === null || typeof v.toolsVersion === 'number');
/** A build record as this file writes it; a damaged or foreign one counts as no build (it is rebuilt). */
const isRecord = (v: unknown): v is BuildRecord =>
    isObj(v) &&
    v.v === 1 &&
    typeof v.name === 'string' &&
    typeof v.sha === 'string' &&
    /^[0-9a-f]{40}$/.test(v.sha) &&
    typeof v.profile === 'string' &&
    isProfile(v.profile) &&
    typeof v.clone === 'string' &&
    typeof v.repo === 'string' &&
    (v.node === null || typeof v.node === 'string') &&
    isObj(v.env) &&
    TARGETS.every(t => isObj((v.env as Record<string, unknown>)[t])) &&
    (v.installedAt === undefined || typeof v.installedAt === 'string') &&
    isObj(v.targets) &&
    Object.entries(v.targets).every(([t, r]) => isTarget(t) && isTargetRecord(r));
export const readRecord = (clone: string): BuildRecord | null => {
    const r = readJson(recordFile(clone));

    return isRecord(r) ? r : null;
};
const writeRecord = (r: BuildRecord): void => {
    fs.mkdirSync(path.dirname(recordFile(r.clone)), { recursive: true });
    const tmp = `${recordFile(r.clone)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(r, null, 2)}\n`);
    fs.renameSync(tmp, recordFile(r.clone));
};

/** Every clone with a build record. */
export const list = (): BuildRecord[] => {
    const root = clonesRoot();
    if (!exists(root)) return [];

    return fs
        .readdirSync(root)
        .map(n => readRecord(path.join(root, n)))
        .filter((r): r is BuildRecord => r !== null);
};

/** A clone of a sha (or a clone name) with the given targets built, or null. */
export const find = (ref: string, profile: Profile, targets: readonly Target[] = []): BuildRecord | null => {
    const byName = readRecord(path.join(clonesRoot(), ref));
    const r =
        byName ??
        (/^[0-9a-f]{7,40}$/.test(ref)
            ? (list().find(b => b.profile === profile && b.sha.startsWith(ref)) ?? null)
            : null);
    if (!r) return null;

    return targets.every(t => r.targets[t]) ? r : null;
};

// ------------------------------------------------------------------ revisions
/** The commit a revision names in the main checkout, fetching origin once when it is unknown there. */
export const resolveRev = async (repo: string, rev: string, log: Log = say): Promise<string> => {
    const parse = (r: string): string | null => {
        const out = spawnSync(
            'git',
            ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', `${r}^{commit}`],
            {
                cwd: repo,
                encoding: 'utf8',
            },
        );

        return out.status === 0 ? out.stdout.trim() : null;
    };
    const known = parse(rev);
    if (known) return known;
    log(`${rev} is not known in ${repo}: fetching origin`);
    await gitFetch(repo, ['--quiet', 'origin'], { log });
    // a bare branch name only resolves on origin
    const fetched = parse(rev) ?? parse(`origin/${rev}`);
    if (!fetched) throw new PrepError(`no commit for ${rev} in ${repo}, even after fetching origin`, 2);

    return fetched;
};

export interface PrRevisions {
    pr: number;
    head: string;
    baseRef: string;
    /** the base the PR branched from: the PR's diff and nothing else separates it from head */
    base: string;
    /** the target branch's tip now */
    baseTip: string;
    /** commits the target branch has that the PR lacks */
    behind: number;
    /** head replayed onto baseTip (only when asked, and when the PR is behind) */
    rebased?: string | null;
    rebaseError?: string;
}

/**
 * Replays base..head onto `onto` without a working tree (`git replay`), as a fixed identity with head's committer date,
 * so the same inputs always give the same commit. Throws on a conflict.
 */
export const replayOnto = (repo: string, base: string, head: string, onto: string): string => {
    const date = git(['show', '-s', '--format=%cI', head], repo);
    const r = spawnSync(
        'git',
        [
            '-c',
            'core.fsmonitor=false',
            'replay',
            // print instead of moving a ref: the range is named by commits, which have no branch to move
            '--ref-action=print',
            '--ref=refs/suite-env/replaying',
            '--onto',
            onto,
            `${base}..${head}`,
        ],
        {
            cwd: repo,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_COMMITTER_NAME: 'suite-env',
                GIT_COMMITTER_EMAIL: 'suite-env@localhost',
                GIT_COMMITTER_DATE: date,
            },
        },
    );
    if (r.status !== 0)
        throw new PrepError(
            `replaying ${base.slice(0, 10)}..${head.slice(0, 10)} onto ${onto.slice(0, 10)} failed: ${r.stderr.trim()}`,
            1,
        );
    // `update <ref> <new> <old>`
    const m = r.stdout.match(/^update \S+ ([0-9a-f]{40}) /m);
    if (!m?.[1]) throw new PrepError(`git replay printed no commit: ${r.stdout.trim() || r.stderr.trim()}`, 1);
    // a ref keeps the commit from gc and lets a clone made earlier fetch it
    git(['update-ref', `refs/suite-env/replayed/${m[1]}`, m[1]], repo);

    return m[1];
};

/**
 * A variant of a commit: a patch applied on it and committed in the main checkout (a temporary index, the working tree
 * untouched) with a fixed identity and the commit's own date, so the same patch on the same commit is always the same
 * commit, the one its bundle names. Kept under refs/suite-env/variants/ (from gc, and for clones made earlier).
 */
/** The ref that keeps a variant commit: its label made safe for a ref name. */
export const variantRef = (sha: string, name: string): string => {
    let safe = name.replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.');
    // until nothing changes: stripping a trailing dot can uncover a `.lock`, and the other way round
    for (let before = ''; before !== safe;) {
        before = safe;
        safe = safe.replace(/^[.-]+|\.+$/g, '').replace(/\.lock$/, '');
    }

    return `refs/suite-env/variants/${sha.slice(0, 12)}-${safe || 'variant'}`;
};
export const variantCommit = (repo: string, sha: string, patch: string, name: string): string => {
    const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-variant-')), 'index');
    const date = git(['show', '-s', '--format=%cI', sha], repo);
    const env = {
        ...process.env,
        GIT_INDEX_FILE: index,
        GIT_AUTHOR_NAME: 'suite-perf-ab',
        GIT_AUTHOR_EMAIL: 'perf-ab@localhost',
        GIT_COMMITTER_NAME: 'suite-perf-ab',
        GIT_COMMITTER_EMAIL: 'perf-ab@localhost',
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
    };
    const run = (args: string[]): string => {
        const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: repo, env, encoding: 'utf8' });
        if (r.status !== 0)
            throw new PrepError(`variant ${name} of ${sha.slice(0, 12)}: git ${args[0]} failed: ${r.stderr.trim()}`, 1);

        return r.stdout.trim();
    };
    try {
        run(['read-tree', sha]);
        run(['apply', '--cached', '--whitespace=nowarn', patch]);
        // the message names no label: the same patch makes the same commit (and clone) whatever it is called
        const commit = run(['commit-tree', run(['write-tree']), '-p', sha, '-m', `variant of ${sha.slice(0, 12)}`]);
        git(['update-ref', variantRef(sha, name), commit], repo);

        return commit;
    } finally {
        fs.rmSync(path.dirname(index), { recursive: true, force: true });
    }
};

/** A PR's commits: head, the base it branched from, the target branch's tip, and optionally head rebased onto it. */
export const prRevisions = async (
    repo: string,
    pr: number,
    { rebased = false, log = say } = {},
): Promise<PrRevisions> => {
    const view = spawnSync('gh', ['pr', 'view', String(pr), '--json', 'headRefOid,baseRefName'], {
        cwd: repo,
        encoding: 'utf8',
    });
    if (view.status !== 0) throw new PrepError(`gh pr view ${pr} failed: ${view.stderr.trim()}`, 2);
    const info = JSON.parse(view.stdout) as { headRefOid?: unknown; baseRefName?: unknown };
    if (
        typeof info.headRefOid !== 'string' ||
        !/^[0-9a-f]{40}$/.test(info.headRefOid) ||
        typeof info.baseRefName !== 'string'
    )
        throw new PrepError(`gh pr view ${pr} answered without headRefOid/baseRefName`, 2);
    const baseRef = info.baseRefName;
    // the head may live in a fork: pull/<n>/head always resolves
    await gitFetch(
        repo,
        [
            '--quiet',
            'origin',
            `+refs/pull/${pr}/head:refs/remotes/origin/pr/${pr}`,
            `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
        ],
        { log },
    );
    const head = info.headRefOid;
    if (git(['rev-parse', `origin/pr/${pr}`], repo) !== head)
        throw new PrepError(`PR ${pr} moved while fetching (gh says ${head.slice(0, 10)}); run again`, 1);
    const baseTip = git(['rev-parse', `origin/${baseRef}`], repo);
    const base = git(['merge-base', head, baseTip], repo);
    const behind = Number(git(['rev-list', '--count', `${head}..${baseTip}`], repo));
    const out: PrRevisions = { pr, head, baseRef, base, baseTip, behind };
    if (rebased) {
        if (behind === 0) out.rebased = null;
        else
            try {
                out.rebased = replayOnto(repo, base, head, baseTip);
            } catch (e) {
                out.rebased = null;
                out.rebaseError = (e as Error).message;
            }
    }

    return out;
};

// ------------------------------------------------------------------ building
/** A command with its output in a log file; resolves with the exit code and the log's last lines. */
export const runLogged = (
    cmd: string,
    argv: string[],
    o: { cwd: string; env: NodeJS.ProcessEnv; logFile: string },
): Promise<{ code: number; tail: string }> =>
    new Promise(resolve => {
        fs.mkdirSync(path.dirname(o.logFile), { recursive: true });
        const fd = fs.openSync(o.logFile, 'w');
        const child = spawnStep(cmd, argv, { cwd: o.cwd, env: o.env, stdio: ['ignore', fd, fd] });
        const done = (code: number): void => {
            fs.closeSync(fd);
            const text = fs.readFileSync(o.logFile, 'utf8');
            resolve({ code, tail: text.split('\n').slice(-25).join('\n') });
        };
        child.on('error', e => {
            fs.appendFileSync(o.logFile, String(e));
            done(-1);
        });
        child.on('close', code => done(code ?? -1));
    });

/** What a git bundled with an agent harness needs from the environment to find its own parts. */
const BUNDLED_GIT_ENV = ['GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_CONFIG_SYSTEM'];
const SYSTEM_GITS = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
/**
 * A dir whose `git` is a self-contained one, for build steps. An agent harness's bundled git works only with its
 * GIT_EXEC_PATH and friends set, and a build step that runs git with an environment of its own (the guide pull's
 * simple-git) gets "git: 'remote-https' is not a git command". Null outside such a harness.
 */
const systemGitDir = (): string | null => {
    if (!process.env.GIT_EXEC_PATH) return null;
    const env = { ...process.env };
    for (const k of BUNDLED_GIT_ENV) delete env[k];
    const git = SYSTEM_GITS.find(
        g => exists(g) && spawnSync(g, ['--exec-path'], { env, encoding: 'utf8' }).status === 0,
    );
    if (!git) return null;
    const dir = path.join(perfAbHome(), 'bin', 'system-git');
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, 'git');
    if (!exists(link) || fs.readlinkSync(link) !== git) {
        fs.rmSync(link, { force: true });
        fs.symlinkSync(git, link);
    }

    return dir;
};

export const buildEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, SENTRY_AUTH_TOKEN: '' };
    for (const k of SCRUB) delete env[k];
    const gitDir = systemGitDir();
    if (gitDir) {
        for (const k of BUNDLED_GIT_ENV) delete env[k];
        env.PATH = `${gitDir}:${env.PATH ?? ''}`;
    }

    return { ...env, ...extra };
};

const jsFilesUnder = (dir: string): string[] => {
    if (!exists(dir)) return [];

    return fs
        .readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter(f => f.endsWith('.js'))
        .map(f => path.join(dir, f));
};
const outputsOf = (clone: string, target: Target): { dirs: string[]; check: () => void } => {
    if (target === 'web') {
        const out = path.join(appPackage(clone, 'web-app').dir, 'build');

        return {
            dirs: [path.join(out, 'js')],
            check: () => {
                if (!exists(path.join(out, 'index.html'))) throw new PrepError(`web build has no ${out}/index.html`, 1);
            },
        };
    }
    const app = appPackage(clone, 'desktop-app').dir;

    return {
        dirs: [path.join(app, 'build', 'js'), path.join(app, 'dist')],
        check: () => {
            if (!exists(path.join(app, 'dist', 'app.js')) || !exists(path.join(app, 'build', 'index.html')))
                throw new PrepError(`desktop build in ${app} lacks dist/app.js or build/index.html`, 1);
        },
    };
};
/** <version>.<web|desktop>[.codesign].<sha>: the release string DefinePlugin inlines in every build. */
const RELEASE = /(\d+\.\d+\.\d+)\.(web|desktop)(\.codesign)?\.([0-9a-f]{40})(?![0-9a-f])/g;
/** The commit the bundle names; throws when it names several or none, or is (not) the codesign build it should be. */
export const bundleCommit = (files: string[], target: Target, codesign = false): string => {
    const commits = new Set<string>();
    for (const f of files) {
        for (const m of fs.readFileSync(f, 'utf8').matchAll(RELEASE)) {
            if (m[2] !== target) continue;
            if (!!m[3] !== codesign)
                throw new PrepError(
                    codesign
                        ? `${path.basename(f)} is not a codesign build: IS_CODESIGN_BUILD did not reach it`
                        : `${path.basename(f)} is a codesign build: the automation tools are off in it`,
                    1,
                );
            commits.add(m[4] ?? '');
        }
    }
    if (commits.size !== 1)
        throw new PrepError(
            `the ${target} bundle names ${commits.size ? [...commits].map(c => c.slice(0, 10)).join(', ') : 'no commit'}`,
            1,
        );

    return [...commits][0] ?? '';
};
export const toolsVersionAt = (clone: string): number | null => {
    const src = path.join(clone, 'suite', 'automation-tools', 'src', 'createAutomationTools.ts');
    const m = exists(src) ? fs.readFileSync(src, 'utf8').match(/AUTOMATION_TOOLS_VERSION\s*=\s*(\d+)/) : null;

    return m?.[1] ? Number(m[1]) : null;
};

const TARGET_STEPS: Record<Target, { prep: (keyof typeof PREP)[]; steps: [string, string[]][] }> = {
    web: { prep: ['message-system', 'app-assets'], steps: [['web build', ['workspace', '@app/web-app', 'build']]] },
    desktop: {
        prep: ['message-system', 'app-assets', 'transport-bridge'],
        // the desktop build never cleans its own output: stale chunks with other hashes would mix two builds
        steps: [
            ['desktop clean', ['workspace', '@app/desktop-app', 'clean']],
            ['desktop build:ui', ['workspace', '@app/desktop-app', 'build:ui']],
            ['desktop build:app', ['workspace', '@app/desktop-app', 'build:app']],
        ],
    },
};

export const electronBinary = (clone: string): string =>
    path.join(clone, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
/**
 * The desktop app runs on the Electron binary electron's postinstall downloads, which `--mode=skip-build` skips: fetch
 * it (from ~/Library/Caches/electron when an earlier install cached it). A cached build gets it too.
 */
const ensureElectron = async (clone: string, node: string, logFile: string, log: Log): Promise<void> => {
    if (exists(electronBinary(clone))) return;
    const install = path.join(clone, 'node_modules', 'electron', 'install.js');
    if (!exists(install)) throw new PrepError(`${clone} has no node_modules/electron: install first`, 1);
    const r = await runLogged(node, [install], { cwd: path.dirname(install), env: buildEnv({}), logFile });
    if (r.code !== 0 || !exists(electronBinary(clone)))
        throw new PrepError(`the Electron binary did not install (see ${logFile}):\n${r.tail}`, 1);
    log(`${path.basename(clone)}: Electron binary installed`);
};

export interface BuildOptions {
    repo: string;
    sha: string;
    targets: readonly Target[];
    profile?: Profile;
    rebased?: { head: string; onto: string };
    networkInstall?: boolean;
    rebuild?: boolean;
    log?: Log;
    /**
     * Runs each step (clone, checkout, yarn install, every yarn step): a caller's progress display wraps them
     * (suite-perf-ab numbers them with an estimate). The default logs the step and its duration.
     */
    step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
    /** Runs under the clone's lock once the targets are built or found cached: a caller's own checks of the output. */
    afterBuild?: (record: BuildRecord) => Promise<void> | void;
}

/** The steps a build of these targets runs, in order (a clone that exists skips `clone`): for a caller's estimate. */
export const plannedSteps = (targets: readonly Target[], o: { cloned: boolean }): string[] => {
    const prep = [...new Set(targets.flatMap(t => TARGET_STEPS[t].prep))];

    return [
        ...(o.cloned ? [] : ['clone']),
        'checkout',
        'yarn install',
        ...prep.flatMap(p => PREP[p].map(([label]) => label)),
        ...targets.flatMap(t => TARGET_STEPS[t].steps.map(([label]) => label)),
    ];
};

const minutes = (ms: number): string => `${(ms / 60000).toFixed(1)} min`;

/** A clone with its install and both builds takes about 7 GB; a build that runs out of disk halfway leaves a broken one. */
const MIN_FREE_BYTES = 10 * 2 ** 30;
const checkFreeSpace = (log: Log): void => {
    fs.mkdirSync(clonesRoot(), { recursive: true });
    const { bavail, bsize } = fs.statfsSync(clonesRoot());
    const free = bavail * bsize;
    if (free >= MIN_FREE_BYTES) return;
    const clones = fs.readdirSync(clonesRoot()).filter(n => exists(recordFile(path.join(clonesRoot(), n))));
    log(`clones: ${clones.join(', ') || 'none'}`);
    throw new PrepError(
        `${(free / 2 ** 30).toFixed(1)} GB free, a build needs ${MIN_FREE_BYTES / 2 ** 30}: free space first (builds rm <clone> for one no longer needed; suite-perf-ab/rig/cleanup.mjs --clones --older-than=<days> also removes old ones of every naming)`,
        1,
    );
};

/**
 * Builds the targets of one commit into its clone, unless they are cached. One build per clone at a time
 * (queue `clone-<name>`); the install and every yarn step hold the machine. No targets: the clone, checked out and
 * installed (pr-deliver's checks run there).
 */
export const build = async (o: BuildOptions): Promise<BuildRecord> => {
    const log = o.log ?? say;
    const profile = o.profile ?? 'e2e';
    const repo = mainCheckout(o.repo) ?? o.repo;
    const name = cloneName(o.sha, profile);
    const clone = path.join(clonesRoot(), name);
    const step =
        o.step ??
        (async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
            const t0 = Date.now();
            log(`${name}: ${label} …`);
            const r = await fn();
            log(`${name}: ${label} done in ${minutes(Date.now() - t0)}`);

            return r;
        });

    return withLock(
        `clone-${name}`,
        { kind: 'build', label: `build ${name}` },
        waitLog(`the clone ${name}`, log),
        async () => {
            const previous = readRecord(clone);
            // the Node the drivers run the app with too (lib.sh shared_build_node): .nvmrc's, or its newest installed major
            const nodeOf = (): ReturnType<typeof nvmrcNode> => nvmrcNode(clone, { sameMajor: true });
            const fresh = (t: Target): boolean =>
                !o.rebuild &&
                previous?.sha === o.sha &&
                !!previous.targets[t] &&
                previous.node === nodeOf().version &&
                JSON.stringify(previous.env[t]) === JSON.stringify(PROFILES[profile].env[t]);
            const todo = o.targets.filter(t => !fresh(t));
            const installed =
                !o.rebuild &&
                previous?.sha === o.sha &&
                previous.node === nodeOf().version &&
                (!!previous.installedAt || Object.keys(previous.targets).length > 0);
            if (!todo.length && installed && previous) {
                log(`${name}: ${o.targets.length ? o.targets.join(' and ') : 'install'} cached`);
                if (o.targets.includes('desktop'))
                    await ensureElectron(clone, nodeOf().bin, path.join(logsDir(clone), 'electron-install.log'), log);
                await o.afterBuild?.(previous);

                return previous;
            }
            const users = cloneUsers(clone);
            if (users.length)
                throw new PrepError(
                    `${name} is serving an app (pid ${users.map(u => u.pid).join(', ')}): quit it before building there`,
                    1,
                );
            checkFreeSpace(log);
            if (!exists(clone))
                await step('clone', async () => {
                    log(`${name}: cloning ${repo}`);
                    fs.mkdirSync(clonesRoot(), { recursive: true });
                    cloneCheckout(repo, clone, log);
                });
            await step('checkout', async () => {
                // an older clone predates commits fetched or replayed in the main checkout since: fetch them from there
                if (spawnSync('git', ['cat-file', '-e', `${o.sha}^{commit}`], { cwd: clone }).status !== 0)
                    await gitFetch(
                        clone,
                        [
                            '--quiet',
                            repo,
                            '+refs/remotes/origin/*:refs/remotes/origin/*',
                            '+refs/suite-env/*:refs/suite-env/*',
                        ],
                        { log },
                    );
                git(['checkout', '--quiet', '--force', '--detach', o.sha], clone);
                if (git(['rev-parse', 'HEAD'], clone) !== o.sha)
                    throw new PrepError(`checkout of ${o.sha} did not land in ${clone}`, 1);
                // untracked files the clone copied from the checkout (a stray workspace breaks the locked install, stray
                // sources can reach the bundle); ignored ones stay (node_modules, caches, generated assets)
                git(['clean', '-fdq', '-e', META, '-e', '.perf-ab-*', '-e', '.env.local*'], clone);
                const exclude = path.join(clone, '.git', 'info', 'exclude');
                if (
                    exists(path.dirname(exclude)) &&
                    !fs.readFileSync(exclude, { encoding: 'utf8', flag: 'a+' }).includes(`/${META}/`)
                )
                    fs.appendFileSync(exclude, `\n/${META}/\n`);
                // dotenv in the webpack config reads <repo>/.env.local: the developer's settings must not reach a build
                const envLocal = path.join(clone, '.env.local');
                if (exists(envLocal)) fs.renameSync(envLocal, `${envLocal}.suite-build-ignored`);
            });
            const node = nodeOf();
            log(
                `${name}: node ${node.version}${node.exact ? '' : ` (.nvmrc wants ${node.want}, which is not installed)`}`,
            );
            const record: BuildRecord = {
                v: 1,
                name,
                sha: o.sha,
                profile,
                env: PROFILES[profile].env,
                repo,
                clone,
                node: node.version,
                ...(o.rebased ? { rebased: o.rebased } : {}),
                // a rebuild redoes the targets asked for; the clone's others stay built
                targets: previous?.sha === o.sha && previous.node === node.version ? previous.targets : {},
            };
            for (const t of todo) delete record.targets[t];
            writeRecord(record);
            const logs = logsDir(clone);
            const machine = async <T>(label: string, fn: () => Promise<T>): Promise<T> =>
                withLock('machine', { kind: 'build', label: `${name} · ${label}` }, waitLog('the machine', log), fn);

            await machine('yarn install', () =>
                step('yarn install', async () => {
                    const inst = await yarnInstall({
                        repo: clone,
                        node: node.bin,
                        baseEnv: buildEnv({}),
                        offlineFirst: !o.networkInstall,
                        fallback: 'yn0080',
                        attempts: 3,
                        retry: 'transient',
                        repairManifests: true,
                        online: {
                            YARN_GLOBAL_FOLDER:
                                process.env.YARN_GLOBAL_FOLDER || path.join(perfAbHome(), 'yarn-global'),
                            YARN_NETWORK_CONCURRENCY: process.env.YARN_NETWORK_CONCURRENCY || '8',
                            ...proxyEnv(),
                        },
                        seedFrom: [sharedYarnCache()],
                        keepFetchedIn: sharedYarnCache(),
                        logFile: online => path.join(logs, online ? 'install-network.log' : 'install.log'),
                        log: line => log(`   ${line}`),
                    });
                    if (!inst.ok) throw new PrepError(`yarn install failed, see ${inst.logFile}`, 1);
                }),
            );
            record.installedAt = new Date().toISOString();
            writeRecord(record);
            const yarn = yarnPathOf(clone);
            const yarnStep = async (
                label: string,
                argv: string[],
                env: Record<string, string | null>,
                wsDir?: string,
            ): Promise<void> => {
                const script = argv.at(-1) ?? '';
                if (wsDir && !hasScript(clone, resolveAppDir(clone, wsDir), script)) {
                    log(`${name}: ${label}: no "${script}" script at this revision, skipped`);

                    return;
                }
                await machine(label, () =>
                    step(label, async () => {
                        const logFile = path.join(logs, `${label.replace(/[^\w.-]+/g, '-')}.log`);
                        const stepEnv = buildEnv({});
                        for (const [k, v] of Object.entries(env)) {
                            if (v === null) delete stepEnv[k];
                            else stepEnv[k] = v;
                        }
                        const r = await runLogged(node.bin, [yarn, ...resolveAppArgv(clone, argv)], {
                            cwd: clone,
                            env: stepEnv,
                            logFile,
                        });
                        if (r.code !== 0)
                            throw new PrepError(`${label} failed (exit ${r.code}, see ${logFile}):\n${r.tail}`, 1);
                    }),
                );
            };
            const prepped = new Set<string>();
            for (const t of todo) {
                const t0 = Date.now();
                for (const p of TARGET_STEPS[t].prep) {
                    if (prepped.has(p)) continue;
                    for (const [label, argv, env, wsDir] of PREP[p]) await yarnStep(label, argv, env, wsDir);
                    // PREP leaves out the guide (it clones the guide repo over the network), but a checkout that never
                    // ran build:essential has none and the bundle imports it
                    if (
                        p === 'app-assets' &&
                        !exists(path.join(appPackage(clone, 'app-assets').dir, 'files', 'guide', 'index.json'))
                    )
                        await yarnStep(
                            'prep app-assets guide',
                            ['workspace', '@app/app-assets', 'guide-pull-content'],
                            {},
                            '@app/app-assets',
                        );
                    prepped.add(p);
                }
                for (const [label, argv] of TARGET_STEPS[t].steps)
                    await yarnStep(label, argv, PROFILES[profile].env[t]);
                if (t === 'desktop')
                    await ensureElectron(clone, node.bin, path.join(logs, 'electron-install.log'), log);
                const out = outputsOf(clone, t);
                out.check();
                const files = out.dirs.flatMap(jsFilesUnder);
                const commit = bundleCommit(files, t, PROFILES[profile].codesign);
                if (commit !== o.sha)
                    throw new PrepError(
                        `the ${t} bundle names ${commit.slice(0, 10)}, but the clone is at ${o.sha.slice(0, 10)}`,
                        1,
                    );
                record.targets[t] = {
                    at: new Date().toISOString(),
                    seconds: Math.round((Date.now() - t0) / 1000),
                    commit,
                    jsFiles: files.length,
                    // a codesign build never has the automation tools
                    toolsVersion: PROFILES[profile].codesign ? null : toolsVersionAt(clone),
                };
                writeRecord(record);
                log(`${name}: ${t} built in ${minutes(Date.now() - t0)}, bundle commit ${commit.slice(0, 10)}`);
            }
            await o.afterBuild?.(record);

            return record;
        },
    );
};

/** Removes a clone; refuses while an app serves it or another build holds it. */
export const remove = async (name: string, log: Log = say): Promise<void> => {
    const [sha, profile] = name.split('.');
    if (!/^[0-9a-f]{12}$/.test(sha ?? '') || !isProfile(profile ?? '') || name.split('.').length !== 2)
        throw new PrepError(`not a clone name: ${name}`, 2);
    const clone = path.join(clonesRoot(), name);
    if (!exists(clone)) throw new PrepError(`no clone ${name}`, 1);
    await withLock(`clone-${name}`, { kind: 'rm', label: `rm ${name}` }, {}, async () => {
        const users = cloneUsers(clone);
        if (users.length) throw new PrepError(`${name} is serving an app (pid ${users.map(u => u.pid).join(', ')})`, 1);
        fs.rmSync(clone, { recursive: true, force: true });
        log(`removed ${clone}`);
    });
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: node builds.ts <command> (see the header of shared/builds.ts)
  build <rev> [--target web|desktop|web,desktop] [--profile e2e|plain|release] [--repo DIR] [--network-install] [--rebuild] [--json]
  pr <number> [--repo DIR] [--rebased] [--json]
  list [--json]
  path <sha|clone name> [--profile e2e|plain|release] [--target …]
  rm <clone name>`;

export const parseTargets = (v: string | undefined): Target[] => {
    const ts = (v ?? 'web').split(',').filter(Boolean);
    for (const t of ts) if (!isTarget(t)) throw new PrepError(`--target is web, desktop or both, not ${t}`, 2);

    return ts as Target[];
};
export const parseProfile = (v: string | undefined): Profile => {
    const p = v ?? 'e2e';
    if (!isProfile(p)) throw new PrepError(`--profile is ${Object.keys(PROFILES).join(' or ')}, not ${p}`, 2);

    return p;
};
/** The repo to build from: --repo, or the checkout the command runs in. */
export const repoOf = (v: string | undefined): string => {
    const dir = path.resolve(v ?? process.cwd());
    const top = spawnSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], {
        cwd: dir,
        encoding: 'utf8',
    });
    if (top.status !== 0) throw new PrepError(`${dir} is not in a trezor-suite checkout (pass --repo)`, 2);

    return mainCheckout(top.stdout.trim()) ?? top.stdout.trim();
};
export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                target: { type: 'string' },
                profile: { type: 'string' },
                repo: { type: 'string' },
                'network-install': { type: 'boolean', default: false },
                rebuild: { type: 'boolean', default: false },
                rebased: { type: 'boolean', default: false },
                json: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${(e as Error).message}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [cmd, arg],
    } = parsed;
    const print = (v: unknown, text: string): void => console.log(o.json ? JSON.stringify(v, null, 2) : text);
    try {
        switch (cmd) {
            case 'build': {
                if (!arg) break;
                const repo = repoOf(o.repo);
                const sha = await resolveRev(repo, arg);
                const r = await build({
                    repo,
                    sha,
                    targets: parseTargets(o.target),
                    profile: parseProfile(o.profile),
                    networkInstall: o['network-install'],
                    rebuild: o.rebuild,
                });
                print(r, r.clone);

                return 0;
            }
            case 'pr': {
                if (!arg || !/^\d+$/.test(arg)) break;
                const r = await prRevisions(repoOf(o.repo), Number(arg), { rebased: o.rebased });
                print(
                    r,
                    `PR ${r.pr}: head ${r.head.slice(0, 10)}, base ${r.base.slice(0, 10)} (${r.baseRef} is ${r.behind} commits ahead, tip ${r.baseTip.slice(0, 10)})${r.rebased ? `, rebased ${r.rebased.slice(0, 10)}` : ''}${r.rebaseError ? `\nrebase failed: ${r.rebaseError}` : ''}`,
                );

                return 0;
            }
            case 'list': {
                const all = list();
                print(
                    all,
                    all.length
                        ? all
                              .map(
                                  r =>
                                      `${r.name}  ${Object.keys(r.targets).join(',') || '(nothing built)'}${r.rebased ? `  rebased ${r.rebased.head.slice(0, 10)} onto ${r.rebased.onto.slice(0, 10)}` : ''}`,
                              )
                              .join('\n')
                        : `no builds in ${clonesRoot()}`,
                );

                return 0;
            }
            case 'path': {
                if (!arg) break;
                const r = find(arg, parseProfile(o.profile), o.target ? parseTargets(o.target) : []);
                if (!r) {
                    console.error(`no build of ${arg}${o.target ? ` with ${o.target}` : ''}`);

                    return 1;
                }
                print(r, r.clone);

                return 0;
            }
            case 'rm':
                if (!arg) break;
                await remove(arg);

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
