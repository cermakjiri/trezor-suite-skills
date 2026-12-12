/**
 * Preparing a trezor-suite checkout (a worktree, a per-revision clone, the working tree) for production builds — the
 * parts every skill did its own way, with each skill's policy as options:
 *
 *   layout      where an app lives at a revision: suite-app/<app> (@suite-app/<app>, from 2026-11), suite/<app>
 *               (@suite/<app>), or before the per-app layout of 2026-09-20 packages/suite-web|suite-desktop|suite-data
 *               (@trezor/…)
 *   node        the Node a revision builds with: its .nvmrc version when nvm has it, optionally the newest installed
 *               one of the same major (what `nvm use 24` did), else the running Node
 *   clonefile   APFS copies of a checkout, of missing build inputs, of yarn cache zips (clonefile.py)
 *   install     `yarn install --immutable --mode=skip-build`: offline first or not, retries on the transient network
 *               errors an agent sandbox's proxy causes, the proxy handed to yarn explicitly, cache zips shared between
 *               clones, and the manifests yarn only reformats put back; `--link` links a worktree's node_modules files
 *               to the worktrees' store instead of writing them (yarn's hardlinks-global, worktreesHome below)
 *   generate    what CI regenerates before a build: the message-system config, app-assets, transport-bridge
 *   fetch       git fetch that waits out another session's ref lock in the shared object store
 *
 * CLI (bash callers):
 *   node worktree.ts layout --repo DIR --app web-app|desktop-app|app-assets [--sh]
 *   node worktree.ts node --repo DIR [--same-major]
 *   node worktree.ts install --repo DIR [--link] [--offline-first] [--fallback yn0080|any] [--attempts N]
 *        [--retry transient|any] [--repair-manifests] [--log FILE] [--global-folder DIR] [--registry URL]
 *        [--proxy auto|always] [--concurrency N] [--seed DIR] [--keep-fetched DIR] [--dry-run]
 *   node worktree.ts message-system --repo DIR [--script sign-config|build:lib] [--log FILE] [--dry-run]
 *   node worktree.ts linked --repo DIR      exit 0 when an install there links node_modules (now or by its settings)
 *   node worktree.ts seed-worktree --from MAIN --to WORKTREE [--dry-run]
 *   node worktree.ts clone --from CHECKOUT --to DEST
 *   node worktree.ts fetch --repo DIR -- <git fetch arguments>
 */
import { type ChildProcess, type SpawnOptions, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { errorMessage } from './errors.ts';
import { perfAbHome } from './lock.ts';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const exists = (p: string): boolean => fs.existsSync(p);
export const CLONEFILE = path.join(import.meta.dirname, 'clonefile.py');

export class PrepError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode = 1) {
        super(message);
        this.exitCode = exitCode;
    }
}

// ------------------------------------------------------------------ layout
/** Before the per-app layout (2026-09-20) the apps were packages/suite-web and packages/suite-desktop. */
const LEGACY_APP: Record<string, string> = {
    'web-app': 'suite-web',
    'desktop-app': 'suite-desktop',
    'app-assets': 'suite-data',
};
export interface AppPackage {
    name: string;
    dir: string;
}
/** The workspace an app is at this checkout's revision. */
export const appPackage = (repo: string, app: string): AppPackage => {
    if (exists(path.join(repo, 'suite-app', app, 'package.json'))) {
        return { name: `@suite-app/${app}`, dir: path.join(repo, 'suite-app', app) };
    }
    const legacy = LEGACY_APP[app];
    if (
        legacy &&
        !exists(path.join(repo, 'suite', app, 'package.json')) &&
        exists(path.join(repo, 'packages', legacy, 'package.json'))
    ) {
        return { name: `@trezor/${legacy}`, dir: path.join(repo, 'packages', legacy) };
    }

    return { name: `@suite/${app}`, dir: path.join(repo, 'suite', app) };
};
/** The name a checkout's package.json gives its workspace (the layout guess, checked). */
export const packageName = (dir: string): string | null => {
    try {
        return (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string }).name ?? null;
    } catch {
        return null;
    }
};

// ------------------------------------------------------------------ the checkout
export const git = (args: string[], cwd: string): string =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1 << 28,
    }).trim();
/** The main checkout behind a worktree: parent of the common .git dir. */
export const mainCheckout = (cwd: string): string | null => {
    try {
        return path.dirname(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd));
    } catch {
        return null;
    }
};
export const yarnPathOf = (repo: string): string => {
    const rc = fs.readFileSync(path.join(repo, '.yarnrc.yml'), 'utf8');
    const m = rc.match(/^yarnPath:\s*["']?([^"'\n]+)["']?/m);
    if (!m?.[1]) throw new PrepError(`${repo}/.yarnrc.yml has no yarnPath`, 2);

    return path.join(repo, m[1].trim());
};

// ------------------------------------------------------------------ node
export interface NodePick {
    version: string;
    bin: string;
    exact: boolean;
    want: string | null;
}
const nvmDir = (): string => process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
/**
 * The Node binary for builds: the version in <dir>/.nvmrc when nvm has it (CI and the repo docs build with it); with
 * sameMajor the newest installed one of that major (what `nvm use 24` picks); else the running Node. `exact` says
 * which, and both sides of an A/B get the same.
 */
export const nvmrcNode = (dir: string, { sameMajor = false } = {}): NodePick => {
    let want: string | null = null;
    try {
        want = fs.readFileSync(path.join(dir, '.nvmrc'), 'utf8').match(/^\s*v?(\d+\.\d+\.\d+)/m)?.[1] ?? null;
    } catch {
        // no .nvmrc
    }
    if (want && process.version === `v${want}`) return { version: want, bin: process.execPath, exact: true, want };
    const versions = path.join(nvmDir(), 'versions', 'node');
    const bin = want && path.join(versions, `v${want}`, 'bin', 'node');
    if (bin && exists(bin)) return { version: want as string, bin, exact: true, want };
    if (want && sameMajor && exists(versions)) {
        const major = want.split('.')[0];
        const newest = fs
            .readdirSync(versions)
            .filter(v => v.startsWith(`v${major}.`) && exists(path.join(versions, v, 'bin', 'node')))
            .sort((a, b) => {
                const pa = a.slice(1).split('.').map(Number);
                const pb = b.slice(1).split('.').map(Number);

                return (pb[0] ?? 0) - (pa[0] ?? 0) || (pb[1] ?? 0) - (pa[1] ?? 0) || (pb[2] ?? 0) - (pa[2] ?? 0);
            })[0];
        if (newest)
            return { version: newest.slice(1), bin: path.join(versions, newest, 'bin', 'node'), exact: false, want };
    }

    return { version: process.versions.node, bin: process.execPath, exact: false, want };
};

// ------------------------------------------------------------------ clonefile
const python = (args: string[], log: Log): void => {
    const r = spawnSync('python3', [CLONEFILE, ...args], { encoding: 'utf8' });
    for (const line of `${r.stdout}`.split('\n').filter(Boolean)) log(line);
    if (r.status !== 0) throw new PrepError(`clonefile failed: ${(r.stderr || r.stdout || '').trim()}`, 1);
};
/** An APFS clone of a whole checkout (minus peer worktrees and .env files). */
export const cloneCheckout = (src: string, dst: string, log: Log = say): void => python([src, dst], log);
/**
 * clonefile the gitignored build inputs a worktree lacks from the main checkout. Not node_modules: `install --link`
 * would relink every cloned file (a seeded worktree took 73 s to link, a bare one 56 s; 2026-12-12). Nor the zips: a
 * linked install reads the shared zips folder, which `install --seed` fills.
 */
export const SEED_PATHS = [
    'suite/app-assets/files/browser-detection',
    'suite/app-assets/files/favicon.js',
    'suite/app-assets/files/guide',
    'packages/transport-bridge/dist',
];
export const seedWorktree = (main: string, wt: string, log: Log = say, dryRun = false): void => {
    if (dryRun) {
        for (const rel of SEED_PATHS) {
            if (exists(path.join(main, rel)) && !exists(path.join(wt, rel))) log(`would clone ${rel}`);
        }

        return;
    }
    python(['--missing', main, wt, ...SEED_PATHS], log);
};

// ------------------------------------------------------------------ yarn cache zips
export const zipsIn = (dir: string): Set<string> =>
    new Set(exists(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.zip')) : []);
/**
 * Copies files of `from` into `to` as APFS clones, which share their blocks until one changes. Node cannot clone on
 * macOS: `COPYFILE_FICLONE` copies every byte there (a clone's 3,500 zips took 1.3 GiB, 2026-12-12) and
 * `COPYFILE_FICLONE_FORCE` fails with ENOSYS, so `cp -c` clones in batches; elsewhere, or when it fails (not APFS),
 * copyFileSync, which clones where the system can.
 */
export const cloneFiles = (from: string, to: string, names: readonly string[]): void => {
    const BATCH = 256;
    for (let i = 0; i < names.length; i += BATCH) {
        const batch = names.slice(i, i + BATCH);
        const cloned =
            process.platform === 'darwin' &&
            spawnSync('cp', ['-c', ...batch.map(f => path.join(from, f)), to], { stdio: 'ignore' }).status === 0;
        if (cloned) continue;
        for (const f of batch) fs.copyFileSync(path.join(from, f), path.join(to, f), fs.constants.COPYFILE_FICLONE);
    }
};
/** A checkout's own yarn cache folder (trezor-suite: `enableGlobalCache: false`). */
export const projectCache = (repo: string): string => path.join(repo, '.yarn', 'cache');
/**
 * Copy (APFS clone) the zips `from` has and the cache folder an install uses (`own`, the checkout's unless a linked
 * install's shared one) lacks; yarn's cache files are content-addressed.
 */
export const seedCache = (repo: string, from: string, own = projectCache(repo)): number => {
    // a checkout without an offline cache (fresh clone, cache cleaned) has no .yarn/cache: a copy into it would throw
    fs.mkdirSync(own, { recursive: true });
    const have = zipsIn(own);
    const missing = [...zipsIn(from)].filter(f => !have.has(f));
    cloneFiles(from, own, missing);

    return missing.length;
};
/** Keep the zips an install fetched into `own` (not in `except`, not yet in `to`) for the next clones. */
export const keepFetched = (repo: string, to: string, except: Set<string>, own = projectCache(repo)): number => {
    fs.mkdirSync(to, { recursive: true });
    const there = zipsIn(to);
    const fetched = [...zipsIn(own)].filter(f => !except.has(f) && !there.has(f));
    cloneFiles(own, to, fetched);

    return fetched.length;
};
/** Zips a checkout's lock needs that the main checkout's cache lacks, kept for every clone of the build cache. */
export const sharedYarnCache = (): string => path.join(perfAbHome(), 'yarn-cache');
/**
 * Where linked worktrees and checkouts keep what yarn shares between them (`install --link`, or a parent .yarnrc.yml
 * that sets the same): not a skill's, so its own home, `~/.local/share/yarn-worktrees` ($YARN_WORKTREES_HOME).
 * Never the build cache's store (builds.ts yarnGlobalFolder): a worktree's node_modules files are written in place now
 * and then, by a debugging edit (vim, for one, saves a linked file in place) or detox's postinstall, which rewrites its
 * gradle wrapper in place whenever it runs (2026-12-12). Through a shared store either would reach every clone's build;
 * the clones' own store never sees an install script or an edit.
 */
export const worktreesHome = (): string =>
    process.env.YARN_WORKTREES_HOME || path.join(os.homedir(), '.local', 'share', 'yarn-worktrees');
/** Their yarn global folder: the store their node_modules files link to (`store/`), and its mirror (`cache/`). */
export const worktreesYarnGlobal = (): string => path.join(worktreesHome(), 'global');
/** Their yarn cache folder: zips named as in a project cache, which yarn never cleans outside a project. */
export const worktreesZips = (): string => path.join(worktreesHome(), 'zips');
/**
 * yarn's own mirror (`~/.yarn/berry/cache`, every zip any install on this machine fetched) seeds the mirror of another
 * global folder, so an install with it (offline attempt included) finds what a checkout without zips (the main
 * checkout's .yarn/cache is empty) installs from instead of going online for ~3,100 packages. Mirror zips are named
 * alike in both; the copies are APFS clones.
 */
export const seedMirror = (globalFolder: string): number => {
    const own = path.join(os.homedir(), '.yarn', 'berry', 'cache');
    const mirror = path.join(globalFolder, 'cache');
    if (path.resolve(own) === path.resolve(mirror) || !exists(own)) return 0;
    fs.mkdirSync(mirror, { recursive: true });
    const have = zipsIn(mirror);
    const missing = [...zipsIn(own)].filter(f => !have.has(f));
    cloneFiles(own, mirror, missing);

    return missing.length;
};
/** What makes yarn link node_modules files to `<globalFolder>/store` rather than write them, and share the zips. */
export const linkEnv = (globalFolder: string, cacheFolder: string): Record<string, string> => ({
    YARN_NM_MODE: 'hardlinks-global',
    YARN_GLOBAL_FOLDER: globalFolder,
    YARN_CACHE_FOLDER: cacheFolder,
});

// ------------------------------------------------------------------ install
const TRANSIENT = /ReadError|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|aborted/;
/** yarn berry ignores HTTP(S)_PROXY (an agent sandbox's egress proxy): hand it over explicitly. */
export const proxyEnv = (mode: 'auto' | 'always' = 'auto'): Record<string, string> => {
    const https = process.env.HTTPS_PROXY || process.env.https_proxy || '';
    const http = process.env.HTTP_PROXY || process.env.http_proxy || '';
    if (mode === 'always') return { YARN_HTTP_PROXY: http, YARN_HTTPS_PROXY: https };
    // one proxy serves both schemes when only one is set (registry downloads are https)
    const out: Record<string, string> = {};
    if ((https || http) && !process.env.YARN_HTTPS_PROXY) out.YARN_HTTPS_PROXY = https || http;
    if ((http || https) && !process.env.YARN_HTTP_PROXY) out.YARN_HTTP_PROXY = http || https;

    return out;
};

export interface InstallOptions {
    repo: string;
    /** the Node that runs yarn (default: this one) */
    node?: string;
    /** the environment yarn starts from (default process.env) */
    baseEnv?: NodeJS.ProcessEnv;
    /** changes to it; null values are removed */
    env?: Record<string, string | null | undefined>;
    /** try with YARN_ENABLE_NETWORK=0 first */
    offlineFirst?: boolean;
    /** when the offline install fails: go online on YN0080 (fetch blocked: the cache lacks a package), or on any error */
    fallback?: 'yn0080' | 'any';
    /** online attempts */
    attempts?: number;
    /** which failed online attempts are retried: transient network errors, or any */
    retry?: 'transient' | 'any';
    /** environment for the online installs */
    online?: Record<string, string>;
    /** caches whose zips seed the checkout's before installing */
    seedFrom?: string[];
    /** the cache folder yarn uses, which seedFrom and keepFetchedIn act on (default: the one yarn's settings name) */
    cacheDir?: string;
    /** where zips an install added to the project's cache are kept (fetched, or written from yarn's mirror) */
    keepFetchedIn?: string | null;
    /** put back the package.json files yarn only reformatted (tracked changes would fail a build's clean-tree check) */
    repairManifests?: boolean;
    /** log file per mode */
    logFile?: (online: boolean) => string;
    log?: Log;
    dryRun?: boolean;
}
export interface InstallResult {
    ok: boolean;
    online: boolean;
    attempts: number;
    seeded: number;
    kept: number;
    repaired: string[];
    changes: string | null;
    ms: number;
    out: string;
    logFile: string | null;
}
// ------------------------------------------------------------------ build steps' processes
/** The process groups of the steps this process runs (yarn, and the webpack under it). */
const stepGroups = new Set<number>();
let signalsWatched = false;
/**
 * A build step in its own process group, ended with this process: a build that is killed (its exit handlers free its
 * clone and machine locks) leaves no webpack writing into the clone or loading the machine. A signal ends this process
 * (and so its steps) unless the caller has a handler of its own, which then decides.
 */
export const spawnStep = (cmd: string, argv: string[], o: SpawnOptions): ChildProcess => {
    if (!signalsWatched) {
        signalsWatched = true;
        process.on('exit', () => {
            for (const pid of stepGroups) {
                try {
                    process.kill(-pid, 'SIGTERM');
                } catch {
                    // the group is gone
                }
            }
        });
        for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
            process.on(s, () => {
                if (process.listenerCount(s) === 1) process.exit(128 + (os.constants.signals[s] ?? 1));
            });
    }
    const child = spawn(cmd, argv, { ...o, detached: true });
    const { pid } = child;
    if (pid) {
        stepGroups.add(pid);
        child.once('exit', () => stepGroups.delete(pid));
    }

    return child;
};

/** Run yarn without blocking the event loop; its output goes to logFile (or is collected) and comes back with the code. */
type YarnRun = Pick<InstallOptions, 'repo' | 'node' | 'baseEnv' | 'env'>;
const yarnEnv = (o: YarnRun, extraEnv: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...(o.baseEnv ?? process.env) };
    for (const [k, v] of Object.entries({ ...o.env, ...extraEnv })) {
        if (v === null || v === undefined) delete env[k];
        else env[k] = v;
    }

    return env;
};
/**
 * A yarn setting as an install in this environment sees it: the checkout's .yarnrc.yml, a parent folder's (e.g.
 * ~/dev/satoshilabs/.yarnrc.yml), YARN_* variables. null when yarn cannot say.
 */
export const yarnConfig = (o: YarnRun, key: string): string | null => {
    try {
        const r = spawnSync(o.node ?? process.execPath, [yarnPathOf(o.repo), 'config', 'get', key], {
            cwd: o.repo,
            env: yarnEnv(o, {}),
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });

        return (r.status === 0 && r.stdout.trim()) || null;
    } catch {
        return null;
    }
};
/** A checkout whose install links node_modules files: it is linked already, or yarn's settings link it. */
export const linkedTree = (repo: string): boolean => {
    try {
        const state = fs.readFileSync(path.join(repo, 'node_modules', '.yarn-state.yml'), 'utf8');
        if (/^\s+nmMode: hardlinks-global$/m.test(state)) return true;
    } catch {
        // not installed
    }

    return yarnConfig({ repo }, 'nmMode') === 'hardlinks-global';
};
const runYarn = (
    o: YarnRun,
    argv: string[],
    extraEnv: Record<string, string>,
    logFile: string | null,
): Promise<{ code: number; out: string }> => {
    const env = yarnEnv(o, extraEnv);

    return new Promise(resolve => {
        let out = '';
        const child = spawnStep(o.node ?? process.execPath, [yarnPathOf(o.repo), ...argv], {
            cwd: o.repo,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.on('data', d => (out += d));
        child.stderr?.on('data', d => (out += d));
        const done = (code: number): void => {
            if (logFile) {
                fs.mkdirSync(path.dirname(logFile), { recursive: true });
                fs.writeFileSync(logFile, out);
            }
            resolve({ code, out });
        };
        child.on('error', e => {
            out += String(e);
            done(-1);
        });
        child.on('close', code => done(code ?? -1));
    });
};
/** The package.json files yarn reformatted without changing their JSON: checked out again. Returns them. */
export const repairManifests = (repo: string): string[] => {
    const repaired: string[] = [];
    for (const f of git(['diff', '--name-only', '--', '*package.json'], repo).split('\n').filter(Boolean)) {
        try {
            const committed = JSON.stringify(JSON.parse(git(['show', `HEAD:${f}`], repo)));
            const current = JSON.stringify(JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8')));
            if (committed === current) {
                git(['checkout', '--', f], repo);
                repaired.push(f);
            }
        } catch {
            // a real change, or unreadable: left for the build's own check to report
        }
    }

    return repaired;
};
/**
 * `yarn install --immutable --mode=skip-build` with the caller's offline, retry, cache and repair policy. Asynchronous
 * on purpose: a caller holding a queue lock keeps its ticket's heartbeat going while yarn runs.
 */
export const yarnInstall = async (o: InstallOptions): Promise<InstallResult> => {
    const log = o.log ?? say;
    const t0 = Date.now();
    const argv = ['install', '--immutable', '--mode=skip-build'];
    const attempts = Math.max(1, o.attempts ?? 1);
    const res: InstallResult = {
        ok: false,
        online: false,
        attempts: 0,
        seeded: 0,
        kept: 0,
        repaired: [],
        changes: null,
        ms: 0,
        out: '',
        logFile: null,
    };
    // a parent .yarnrc.yml or YARN_CACHE_FOLDER can put it outside the checkout: seeds go where yarn reads
    const cache =
        o.cacheDir ??
        (o.seedFrom?.length || o.keepFetchedIn ? yarnConfig(o, 'cacheFolder') : null) ??
        projectCache(o.repo);
    if (o.dryRun) {
        log(
            `would run: ${o.offlineFirst ? `YARN_ENABLE_NETWORK=0 yarn ${argv.join(' ')}, then online on ${o.fallback ?? 'yn0080'}` : `yarn ${argv.join(' ')}`}` +
                ` (${attempts} online attempt${attempts > 1 ? 's' : ''}, retrying ${o.retry ?? 'transient'} failures)` +
                `${o.seedFrom?.length ? `; seed zips from ${o.seedFrom.join(', ')} into ${cache}` : ''}${o.keepFetchedIn ? `; keep fetched zips in ${o.keepFetchedIn}` : ''}` +
                `${o.repairManifests ? '; put back manifests yarn only reformats' : ''}`,
        );

        return { ...res, ok: true };
    }
    for (const from of o.seedFrom ?? []) res.seeded += seedCache(o.repo, from, cache);
    const before = zipsIn(cache);
    let r = { code: -1, out: '' };
    let goOnline = !o.offlineFirst;
    if (o.offlineFirst) {
        res.logFile = o.logFile?.(false) ?? null;
        r = await runYarn(o, argv, { YARN_ENABLE_NETWORK: '0' }, res.logFile);
        if (r.code !== 0 && ((o.fallback ?? 'yn0080') === 'any' || /YN0080/.test(r.out))) {
            log(
                /YN0080/.test(r.out)
                    ? 'the offline cache lacks packages this revision locks: installing with the network (registry.yarnpkg.com must be reachable)'
                    : 'offline install failed, installing with the network',
            );
            goOnline = true;
        }
    }
    if (goOnline) {
        res.online = true;
        res.logFile = o.logFile?.(true) ?? null;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            res.attempts = attempt;
            r = await runYarn(o, argv, o.online ?? {}, res.logFile);
            if (r.code === 0) break;
            const retry = (o.retry ?? 'transient') === 'any' || TRANSIENT.test(r.out);
            if (!retry || attempt === attempts) break;
            log(
                `yarn install attempt ${attempt} failed: ${(r.out.match(/YN\d+[^\n]*|ReadError[^\n]*|Error[^\n]*/) ?? ['network'])[0].slice(0, 160)} — retrying`,
            );
        }
    }
    // offline too: zips yarn took from its mirror are named otherwise there, so it wrote them into the project's cache;
    // kept, the next clone gets them as clones (1.3 GiB a clone of the main checkout, 2026-12-12)
    if (o.keepFetchedIn && (goOnline || r.code === 0)) res.kept = keepFetched(o.repo, o.keepFetchedIn, before, cache);
    res.out = r.out;
    res.ok = r.code === 0;
    if (res.ok && o.repairManifests) res.repaired = repairManifests(o.repo);
    res.changes = (r.out.match(/YN0013.*│ (.*)/) ?? [])[1] ?? null;
    res.ms = Date.now() - t0;

    return res;
};

// ------------------------------------------------------------------ generated build inputs
/**
 * What CI regenerates before a build. A step: [name, yarn argv, env overrides (null deletes), workspace dir whose
 * package.json must have the script]; `@app/<app>` follows the revision's layout.
 */
export type PrepStep = [string, string[], Record<string, string | null>, string];
export const PREP: Record<'message-system' | 'app-assets' | 'transport-bridge', PrepStep[]> = {
    // the production signing key never leaves CI: always the development key (sign-config throws on IS_CODESIGN_BUILD without it)
    'message-system': [
        [
            'prep message-system config',
            ['workspace', '@suite-common/message-system', 'sign-config'],
            { IS_CODESIGN_BUILD: null },
            'suite-common/message-system',
        ],
    ],
    // build:lib minus guide-pull-content, which clones the guide repo over the network
    'app-assets': [
        [
            'prep app-assets browser-detection',
            ['workspace', '@app/app-assets', 'browser-detection'],
            {},
            '@app/app-assets',
        ],
        ['prep app-assets favicon', ['workspace', '@app/app-assets', 'favicon'], {}, '@app/app-assets'],
    ],
    'transport-bridge': [
        [
            'prep transport-bridge',
            ['workspace', '@trezor/transport-bridge', 'build:lib'],
            {},
            'packages/transport-bridge',
        ],
    ],
};
export const resolveAppArgv = (repo: string, argv: string[]): string[] =>
    argv.map(a => (a.startsWith('@app/') ? appPackage(repo, a.slice(5)).name : a));
/** A step's workspace dir, relative to the checkout: `@app/<app>` follows the revision's layout. */
export const resolveAppDir = (repo: string, dir: string): string =>
    dir.startsWith('@app/') ? path.relative(repo, appPackage(repo, dir.slice(5)).dir) : dir;
export const hasScript = (repo: string, dir: string, script: string): boolean => {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(repo, dir, 'package.json'), 'utf8')) as {
            scripts?: Record<string, string>;
        };

        return !!pkg.scripts?.[script];
    } catch {
        return false;
    }
};
/**
 * The message-system config the app bundles is gitignored output generated from the tracked config.v1.json: without
 * this a build ships whatever the last local build produced. sign-config (with the development key, like CI) or the
 * workspace's whole build:lib. 'skipped' at a revision without the script.
 */
export const messageSystem = async (o: {
    repo: string;
    script?: 'sign-config' | 'build:lib';
    node?: string;
    logFile?: string;
    dryRun?: boolean;
    log?: Log;
}): Promise<'ok' | 'skipped'> => {
    const script = o.script ?? 'sign-config';
    const dir = 'suite-common/message-system';
    if (!hasScript(o.repo, dir, script)) return 'skipped';
    const argv = ['workspace', '@suite-common/message-system', script];
    if (o.dryRun) {
        (o.log ?? say)(
            `would run: yarn ${argv.join(' ')}${script === 'sign-config' ? ' (IS_CODESIGN_BUILD unset)' : ''}`,
        );

        return 'ok';
    }
    const r = await runYarn(
        { repo: o.repo, node: o.node, env: { IS_CODESIGN_BUILD: null } },
        argv,
        {},
        o.logFile ?? null,
    );
    if (r.code !== 0)
        throw new PrepError(`message-system ${script} failed${o.logFile ? ` — see ${o.logFile}` : ''}`, 3);

    return 'ok';
};

// ------------------------------------------------------------------ git
/** git fetch, retried while another session's fetch into the same object store holds a ref or shallow lock. */
export const gitFetch = async (repo: string, args: string[], { attempts = 6, log = say } = {}): Promise<void> => {
    for (let i = 1; ; i++) {
        const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'fetch', ...args], { cwd: repo, encoding: 'utf8' });
        if (r.status === 0) return;
        const err = `${r.stderr ?? ''}`.trim();
        if (
            i >= attempts ||
            !/cannot lock ref|Unable to create '.*\.lock'|unable to update local ref|shallow\.lock/i.test(err)
        ) {
            throw new PrepError(`git fetch ${args.join(' ')} failed: ${err}`, 2);
        }
        log(`git fetch: another fetch holds a lock in the shared .git (attempt ${i}); retrying`);
        await sleep(1000 * i);
    }
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: node worktree.ts <command> (see the header of shared/worktree.ts)
  layout --repo DIR --app web-app|desktop-app|app-assets [--sh]
  node --repo DIR [--same-major]
  install --repo DIR [--link] [--offline-first] [--fallback yn0080|any] [--attempts N] [--retry transient|any]
          [--repair-manifests] [--log FILE] [--global-folder DIR] [--registry URL] [--proxy auto|always]
          [--concurrency N] [--seed DIR] [--keep-fetched DIR] [--dry-run]
          --link: node_modules files link to the worktrees' store and the zips are shared, as a parent .yarnrc.yml
          sets them (--global-folder, default ~/.local/share/yarn-worktrees/global; zips in …/zips)
  message-system --repo DIR [--script sign-config|build:lib] [--log FILE] [--dry-run]
  linked --repo DIR                 exit 0 when an install there links node_modules files (now or by its settings)
  seed-worktree --from MAIN --to WORKTREE [--dry-run]
  clone --from CHECKOUT --to DEST
  fetch --repo DIR -- <git fetch arguments>`;
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const main = async (argv: string[]): Promise<number> => {
    const [cmd, ...rest] = argv;
    let parsed;
    try {
        parsed = parseArgs({
            args: rest,
            allowPositionals: true,
            options: {
                repo: { type: 'string' },
                app: { type: 'string' },
                sh: { type: 'boolean', default: false },
                'same-major': { type: 'boolean', default: false },
                link: { type: 'boolean', default: false },
                'offline-first': { type: 'boolean', default: false },
                fallback: { type: 'string', default: 'yn0080' },
                attempts: { type: 'string', default: '1' },
                retry: { type: 'string', default: 'transient' },
                'repair-manifests': { type: 'boolean', default: false },
                log: { type: 'string' },
                'global-folder': { type: 'string' },
                registry: { type: 'string' },
                proxy: { type: 'string', default: 'auto' },
                concurrency: { type: 'string' },
                seed: { type: 'string', multiple: true },
                'keep-fetched': { type: 'string' },
                'dry-run': { type: 'boolean', default: false },
                script: { type: 'string', default: 'sign-config' },
                from: { type: 'string' },
                to: { type: 'string' },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const { values: v, positionals } = parsed;
    const repo = path.resolve(v.repo ?? '.');
    try {
        switch (cmd ?? '') {
            case 'layout': {
                if (!v.app) break;
                const a = appPackage(repo, v.app);
                const name = packageName(a.dir) ?? a.name;
                say(v.sh ? `APP=${shQuote(a.dir)}\nAPP_PKG=${shQuote(name)}` : JSON.stringify({ dir: a.dir, name }));

                return 0;
            }
            case 'node': {
                const n = nvmrcNode(repo, { sameMajor: v['same-major'] });
                if (!n.exact) {
                    console.error(
                        `note: .nvmrc wants ${n.want ?? 'no version'}, not installed (nvm install ${n.want ?? ''}); using Node ${n.version}`,
                    );
                }
                say(n.bin);

                return 0;
            }
            case 'install': {
                const attempts = Number(v.attempts);
                if (!Number.isInteger(attempts) || attempts < 1) {
                    console.error(`--attempts is a whole number of at least 1, not ${v.attempts}\n${USAGE}`);

                    return 2;
                }
                const online: Record<string, string> = { ...proxyEnv(v.proxy === 'always' ? 'always' : 'auto') };
                // --link: every attempt, the offline one too, links to one store
                const linkFolder = v.link ? (v['global-folder'] ?? worktreesYarnGlobal()) : null;
                const globalFolder = linkFolder ?? v['global-folder'];
                if (globalFolder) online.YARN_GLOBAL_FOLDER = globalFolder;
                if (v.registry) online.YARN_NPM_REGISTRY_SERVER = v.registry;
                if (v.concurrency) online.YARN_NETWORK_CONCURRENCY = v.concurrency;
                if (linkFolder) {
                    if (v['dry-run'])
                        say(
                            `would link node_modules files to ${path.join(linkFolder, 'store')}, zips in ${worktreesZips()}`,
                        );
                    else {
                        const mirrored = seedMirror(linkFolder);
                        if (mirrored) say(`${mirrored} zips of ~/.yarn/berry/cache cloned into ${linkFolder}/cache`);
                    }
                }
                const log = v.log;
                const r = await yarnInstall({
                    repo,
                    env: linkFolder ? linkEnv(linkFolder, worktreesZips()) : undefined,
                    // linked, yarn reads and writes the shared zips folder: --seed fills that one
                    cacheDir: linkFolder ? worktreesZips() : undefined,
                    offlineFirst: v['offline-first'],
                    fallback: v.fallback === 'any' ? 'any' : 'yn0080',
                    attempts,
                    retry: v.retry === 'any' ? 'any' : 'transient',
                    online,
                    seedFrom: v.seed,
                    keepFetchedIn: v['keep-fetched'] ?? null,
                    repairManifests: v['repair-manifests'],
                    logFile: log
                        ? on => (on && v['offline-first'] ? log.replace(/(\.log)?$/, '-network.log') : log)
                        : undefined,
                    dryRun: v['dry-run'],
                });
                if (v['dry-run']) return 0;
                if (r.repaired.length) say(`put back manifests yarn only reformatted: ${r.repaired.join(' ')}`);
                if (!r.ok) {
                    console.error(`FATAL: yarn install failed${r.logFile ? `, see ${r.logFile}` : ''}`);
                    for (const line of r.out
                        .split('\n')
                        .filter(l => /YN0001|YN0018|YN0028|Error/.test(l))
                        .slice(0, 3)) {
                        console.error(line);
                    }

                    return 3;
                }
                if (r.seeded) say(`seeded the yarn cache with ${r.seeded} zips from ${(v.seed ?? []).join(', ')}`);
                if (r.kept) say(`kept ${r.kept} zips it added in ${v['keep-fetched']}`);
                if (linkFolder)
                    say(`node_modules files link to ${path.join(linkFolder, 'store')}, zips in ${worktreesZips()}`);
                say(
                    `yarn install done in ${Math.round(r.ms / 1000)}s${r.attempts > 1 ? ` after ${r.attempts} attempts` : ''}: ${r.changes ?? 'no package changes'}`,
                );

                return 0;
            }
            case 'message-system': {
                const r = await messageSystem({
                    repo,
                    script: v.script === 'build:lib' ? 'build:lib' : 'sign-config',
                    logFile: v.log,
                    dryRun: v['dry-run'],
                });
                if (r === 'skipped') say(`no ${v.script} script at this revision: skipped`);

                return 0;
            }
            case 'linked': {
                const linked = linkedTree(repo);
                say(linked ? 'linked' : 'classic');

                return linked ? 0 : 1;
            }
            case 'seed-worktree':
                if (!v.from || !v.to) break;
                seedWorktree(path.resolve(v.from), path.resolve(v.to), say, v['dry-run']);

                return 0;
            case 'clone':
                if (!v.from || !v.to) break;
                cloneCheckout(path.resolve(v.from), path.resolve(v.to));

                return 0;
            case 'fetch':
                await gitFetch(repo, positionals);

                return 0;
            default:
                break;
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
