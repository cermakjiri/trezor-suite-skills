#!/usr/bin/env node
/**
 * Builds in per-SHA clones instead of the working tree, for ab.sh --clones: a working tree that
 * other sessions share must never be switched to another revision.
 *
 *   node clones.mjs prepare --sha <sha> [--source auto|rig|fresh] [--no-install] [--platforms "web desktop"]
 *       Finds or makes the clone and prints `CLONE=<dir>` as its last line:
 *         rig    the suite-perf-ab rig's $PERF_AB_HOME/clones/<sha12>.release (or .preview), as the
 *                rig built it: at <sha>, installed and prepped for it. Nothing in it is changed
 *                except the build dir, which `build` parks and puts back.
 *         fresh  $BUNDLE_AB_HOME/clones/<sha12> (default ~/.local/share/suite-bundle-ab/clones),
 *                an APFS clonefile copy of the main checkout (the rig's clone.py, ~20 s, no extra
 *                space until files change), checked out at <sha>, cleaned of untracked files,
 *                installed with `yarn install --immutable --mode=skip-build` and its message-system
 *                config regenerated. Reused by later runs.
 *         auto   rig when the rig has a clone of <sha>, else fresh (the default).
 *   node clones.mjs build --clone <dir> --sha <sha> --platform web|desktop|desktop-main --label <label> --out <dir>
 *       Parks the clone's build dir, runs build-one.js on the clone, and puts the parked dir back,
 *       also when the build fails or is interrupted. build-one.js empties the build dir, and a rig
 *       clone's build is what that rig serves. Environment switches pass through to build-one.js
 *       (CODESIGN, KEEP_BUILD, NO_REACT_COMPILER, ALLOW_STALE_DEPS). desktop-main builds the
 *       desktop app's main process with build-main.js instead (its dist dir parked the same way).
 *   node clones.mjs restore --clone <dir>
 *       Puts back a build dir that a killed run left parked (build does this by itself first).
 *
 * Shares the rig's locks ($PERF_AB_HOME/locks): `clone-<name>` around everything that touches a
 * clone (the rig builds into the same clones), `machine` around the webpack build (no build next to
 * a timed session of any run; PERF_AB_SLOT=off skips it). Refuses a rig clone whose build a live
 * suite-perf-ab session is serving.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const SCRIPTS = import.meta.dirname;
const RIG = path.join(os.homedir(), '.claude', 'skills', 'suite-perf-ab', 'rig');
if (!fs.existsSync(path.join(RIG, 'locks.mjs'))) {
    console.error(`FATAL the suite-perf-ab rig is missing (${RIG}); clone mode uses its clones, locks and clone.py`);
    process.exit(2);
}
const { home: perfHome } = await import(path.join(RIG, 'lib.mjs'));
const { acquire, holderText, cloneUsers, slotOff } = await import(path.join(RIG, 'locks.mjs'));

const [cmd, ...rest] = process.argv.slice(2);
const parseOrExit = config => {
    try {
        return parseArgs(config);
    } catch (e) {
        console.error(`FATAL ${e.message}`);
        process.exit(2);
    }
};
const { values: opt } = parseOrExit({
    args: rest,
    strict: true,
    options: {
        sha: { type: 'string' },
        source: { type: 'string', default: 'auto' },
        install: { type: 'boolean', default: true },
        'no-install': { type: 'boolean', default: false },
        platforms: { type: 'string', default: 'web' },
        platform: { type: 'string' },
        clone: { type: 'string' },
        label: { type: 'string' },
        out: { type: 'string' },
        repo: { type: 'string' },
    },
});
const fail = m => {
    console.error(`FATAL ${m}`);
    process.exit(1);
};
const say = m => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
// a queue wait is polled every 400 ms: say who holds it once per holder, not once per poll
const sayOnce = (() => {
    let last = null;
    return m => {
        if (m !== last) say(m);
        last = m;
    };
})();
const git = (args, cwd) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1 << 28,
    }).trim();
const BUNDLE_HOME = process.env.BUNDLE_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-bundle-ab');
const lockName = clone => `clone-${path.basename(clone)}`;
const withCloneLock = async (clone, label, fn) => {
    const h = await acquire(
        lockName(clone),
        { kind: 'bundle-ab', label },
        {
            onWait: ({ holder }) => sayOnce(`waiting for ${path.basename(clone)}: ${holderText(holder)}`),
        },
    );
    try {
        return await fn();
    } finally {
        h.release();
    }
};

// Every directory any layout builds into (ab.sh build_dirs); build-one.js empties the one it uses.
// desktop-main is the desktop app's main process (build-main.js), for the desktop loading part.
const BUILD_DIRS = {
    web: ['suite-app/web-app/build', 'suite/web-app/build', 'packages/suite-web/build'],
    desktop: ['suite-app/desktop-app/build', 'suite/desktop-app/build', 'packages/suite-desktop/build'],
    'desktop-main': ['suite-app/desktop-app/dist', 'suite/desktop-app/dist', 'packages/suite-desktop/dist'],
};
const PARKED = '.bundle-ab-parked';
const markerOf = clone => path.join(clone, '.bundle-ab-park.json');
const alive = pid => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
};

/** Puts back what a park recorded: our build output goes, the parked dir returns. */
const unpark = (clone, why) => {
    const file = markerOf(clone);
    if (!fs.existsSync(file)) return false;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const rel of m.dirs) {
        const dir = path.join(clone, rel);
        fs.rmSync(dir, { recursive: true, force: true });
        if (fs.existsSync(dir + PARKED)) fs.renameSync(dir + PARKED, dir);
    }
    fs.rmSync(file, { force: true });
    say(
        `${why}: put back ${m.dirs.length ? m.dirs.join(', ') : 'nothing (no build dir existed)'} in ${path.basename(clone)}`,
    );
    return true;
};
const recoverStalePark = clone => {
    const file = markerOf(clone);
    if (!fs.existsSync(file)) return;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (m.pid !== process.pid && alive(m.pid)) fail(`${clone} is parked by a running bundle-ab build (pid ${m.pid})`);
    unpark(clone, `a killed run (pid ${m.pid}) left its build parked`);
};

// ------------------------------------------------------------------ prepare
const mainCheckout = repo => {
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo);
    return path.dirname(common);
};
const rigCloneOf = sha => {
    const dir = path.join(perfHome(), 'clones');
    if (!fs.existsSync(dir)) return null;
    // the plain build of the commit: a variant clone (<sha12>-<variant>.<profile>) carries other code
    const names = fs
        .readdirSync(dir)
        .filter(n => n === `${sha.slice(0, 12)}.release` || n === `${sha.slice(0, 12)}.preview`)
        .sort();
    for (const name of names) {
        const clone = path.join(dir, name);
        try {
            if (git(['rev-parse', 'HEAD'], clone) === sha) return clone;
        } catch {
            // a half-made clone
        }
    }
    return null;
};
const yarnPathOf = clone => {
    const rc = fs.readFileSync(path.join(clone, '.yarnrc.yml'), 'utf8');
    const m = rc.match(/^yarnPath:\s*["']?([^"'\n]+)["']?/m);
    if (!m) fail(`no yarnPath in ${clone}/.yarnrc.yml`);
    return path.join(clone, m[1].trim());
};
const run = (argv, { cwd, env, logFile }) => {
    const r = spawnSync(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (logFile) fs.writeFileSync(logFile, out);
    return { code: r.status, out };
};
// Yarn's cache zips are content-addressed, so packages the rig fetched for its own clones
// ($PERF_AB_HOME/yarn-cache) serve these too, and what this install fetches goes back there.
const zipsIn = dir => new Set(fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.zip')) : []);
const sharedCache = () => path.join(perfHome(), 'yarn-cache');
const seedCache = clone => {
    const own = path.join(clone, '.yarn', 'cache');
    const have = zipsIn(own);
    let n = 0;
    for (const f of zipsIn(sharedCache())) {
        if (have.has(f)) continue;
        fs.copyFileSync(path.join(sharedCache(), f), path.join(own, f), fs.constants.COPYFILE_FICLONE);
        n += 1;
    }
    return n;
};
const keepFetched = (clone, before) => {
    fs.mkdirSync(sharedCache(), { recursive: true });
    const shared = zipsIn(sharedCache());
    let n = 0;
    for (const f of zipsIn(path.join(clone, '.yarn', 'cache'))) {
        if (before.has(f) || shared.has(f)) continue;
        fs.copyFileSync(
            path.join(clone, '.yarn', 'cache', f),
            path.join(sharedCache(), f),
            fs.constants.COPYFILE_FICLONE,
        );
        n += 1;
    }
    return n;
};
const install = (clone, logDir) => {
    const yarn = yarnPathOf(clone);
    const seeded = seedCache(clone);
    if (seeded) say(`${seeded} packages from $PERF_AB_HOME/yarn-cache (fetched by earlier rig or bundle-ab installs)`);
    const before = zipsIn(path.join(clone, '.yarn', 'cache'));
    // The rig's recipe: offline first; yarn berry ignores HTTP(S)_PROXY, so hand a sandbox's proxy
    // over explicitly, 8 downloads at a time; the global folder (mirror) under $PERF_AB_HOME because
    // ~/.yarn is not writable from the sandbox.
    const base = { YARN_GLOBAL_FOLDER: process.env.YARN_GLOBAL_FOLDER || path.join(perfHome(), 'yarn-global') };
    const proxy = Object.fromEntries(
        [
            ['YARN_HTTPS_PROXY', process.env.HTTPS_PROXY || process.env.https_proxy],
            ['YARN_HTTP_PROXY', process.env.HTTP_PROXY || process.env.http_proxy],
        ].filter(([k, v]) => v && !process.env[k]),
    );
    const t0 = Date.now();
    let r = run([process.execPath, yarn, 'install', '--immutable', '--mode=skip-build'], {
        cwd: clone,
        env: { ...base, YARN_ENABLE_NETWORK: '0' },
        logFile: path.join(logDir, 'install.log'),
    });
    if (r.code !== 0 && /YN0080/.test(r.out)) {
        say(
            'the offline cache lacks packages this revision locks: installing with the network (registry.yarnpkg.com must be allowed in the sandbox)',
        );
        for (let attempt = 1; attempt <= 5; attempt++) {
            r = run([process.execPath, yarn, 'install', '--immutable', '--mode=skip-build'], {
                cwd: clone,
                env: { ...base, ...proxy, YARN_NETWORK_CONCURRENCY: '8' },
                logFile: path.join(logDir, 'install-network.log'),
            });
            if (r.code === 0 || !/ReadError|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|aborted/.test(r.out)) break;
            say(`the network aborted a download (attempt ${attempt}), retrying`);
        }
        const kept = keepFetched(clone, before);
        if (kept) say(`kept ${kept} fetched packages in $PERF_AB_HOME/yarn-cache for the next clones`);
    }
    if (r.code !== 0) fail(`yarn install in ${clone} exited ${r.code} — see ${logDir}`);
    // yarn reformats some manifests without changing them; build-one.js refuses modified tracked files
    const reformatted = [];
    for (const f of git(['diff', '--name-only', '--', '*package.json'], clone).split('\n').filter(Boolean)) {
        try {
            const committed = JSON.stringify(JSON.parse(git(['show', `HEAD:${f}`], clone)));
            const current = JSON.stringify(JSON.parse(fs.readFileSync(path.join(clone, f), 'utf8')));
            if (committed === current) {
                git(['checkout', '--', f], clone);
                reformatted.push(f);
            }
        } catch {
            // left for build-one.js to report
        }
    }
    const changes = (r.out.match(/YN0013.*│ (.*)/) || [])[1];
    say(
        `yarn install done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${changes || 'no package changes'}${reformatted.length ? ` · put back ${reformatted.length} manifests yarn only reformatted` : ''}`,
    );
};
const regenMessageSystem = (clone, logDir) => {
    if (!fs.existsSync(path.join(clone, 'suite-common/message-system/scripts/sign-config.ts'))) return;
    // the development key, like CI and the rig: sign-config throws on IS_CODESIGN_BUILD without the production one
    const r = run([process.execPath, yarnPathOf(clone), 'workspace', '@suite-common/message-system', 'sign-config'], {
        cwd: clone,
        env: { IS_CODESIGN_BUILD: '' },
        logFile: path.join(logDir, 'msgsys.log'),
    });
    if (r.code !== 0) fail(`message-system sign-config in ${clone} failed — see ${logDir}/msgsys.log`);
    say("regenerated the message-system config from this revision's config.v1.json");
};

const prepare = async () => {
    const sha = opt.sha;
    if (!/^[0-9a-f]{40}$/.test(sha || '')) fail('prepare needs --sha <full sha>');
    const source = opt.source;
    if (!['auto', 'rig', 'fresh'].includes(source)) fail(`--source is auto, rig or fresh, not ${source}`);
    const doInstall = opt.install && !opt['no-install'];
    const platforms = opt.platforms.split(/[\s,]+/).filter(Boolean);
    let clone = source === 'fresh' ? null : rigCloneOf(sha);
    if (!clone && source === 'rig')
        fail(`the rig has no clone of ${sha.slice(0, 12)} in ${path.join(perfHome(), 'clones')} (use --clones fresh)`);
    if (clone) {
        // used as the rig left it: installed and prepped for this commit by build.mjs
        await withCloneLock(clone, `bundle-ab prepare ${sha.slice(0, 10)}`, async () => {
            recoverStalePark(clone);
            const state = JSON.parse(fs.readFileSync(path.join(clone, '.perf-ab-build.json'), 'utf8'));
            if (state.buildSha && state.buildSha !== sha)
                fail(`${clone} carries ${state.buildSha.slice(0, 12)}, not ${sha.slice(0, 12)}`);
            if (!(state.install && state.prep && state.prep['message-system'] && state.prep['message-system'].ok)) {
                fail(`${clone} was never installed and prepped by the rig; use --clones fresh`);
            }
            say(`rig clone ${clone} (installed ${state.install.at}, message-system prepped) — used as is`);
        });
    } else {
        clone = path.join(BUNDLE_HOME, 'clones', sha.slice(0, 12));
        const logDir = path.join(BUNDLE_HOME, 'logs', sha.slice(0, 12));
        fs.mkdirSync(logDir, { recursive: true });
        await withCloneLock(clone, `bundle-ab prepare ${sha.slice(0, 10)}`, async () => {
            // clonefile, install and sign-config load the disk and cores: not beside a timed session
            const slot = slotOff()
                ? null
                : await acquire(
                      'machine',
                      { kind: 'build', label: `bundle-ab prepare ${sha.slice(0, 10)}` },
                      {
                          onWait: ({ holder }) => sayOnce(`waiting for the machine slot: ${holderText(holder)}`),
                      },
                  );
            try {
                await prepareFresh(clone, sha, doInstall, logDir);
            } finally {
                if (slot) slot.release();
            }
        });
    }
    if (platforms.includes('desktop')) {
        for (const d of ['packages/connect-data/files/firmware', 'packages/transport-bridge/dist/ui']) {
            if (!fs.existsSync(path.join(clone, d)))
                fail(`${clone}/${d} is missing (the desktop build copies it) — run yarn build:essential there`);
        }
    }
    console.log(`CLONE=${clone}`);
};

/** A clonefile copy of the main checkout at <sha>, installed for its own lockfile. */
const prepareFresh = async (clone, sha, doInstall, logDir) => {
    if (!fs.existsSync(clone)) {
        const repo = mainCheckout(opt.repo || process.cwd());
        fs.mkdirSync(path.dirname(clone), { recursive: true });
        const r = run(['python3', path.join(RIG, 'clone.py'), repo, clone], {});
        if (r.code !== 0) {
            fs.rmSync(clone, { recursive: true, force: true });
            fail(`clonefile copy of ${repo} failed: ${r.out}`);
        }
        say(r.out.trim());
        git(['config', 'core.fsmonitor', 'false'], clone);
    } else {
        say(`fresh clone ${clone} exists — reused`);
    }
    recoverStalePark(clone);
    git(['checkout', '--quiet', '--force', '--detach', sha], clone);
    if (git(['rev-parse', 'HEAD'], clone) !== sha) fail(`checkout of ${sha} did not land in ${clone}`);
    // untracked files inherited from the main checkout can reach a bundle or break the install
    const stray = git(['clean', '-fd', '-e', '.bundle-ab-*', '-e', '.env.local*'], clone).split('\n').filter(Boolean);
    if (stray.length) say(`removed ${stray.length} untracked paths inherited from the checkout`);
    if (doInstall) install(clone, logDir);
    else say('--no-install: node_modules as found (build-one.js still checks it against yarn.lock)');
    regenMessageSystem(clone, logDir);
};

// ------------------------------------------------------------------ build
const build = async () => {
    const { clone, sha, platform, label, out } = opt;
    if (!clone || !sha || !BUILD_DIRS[platform] || !label || !out)
        fail('build needs --clone --sha --platform web|desktop|desktop-main --label --out');
    const users = cloneUsers(clone);
    if (users.length)
        fail(
            `a suite-perf-ab session is serving ${clone}'s build (pids ${users.map(u => u.pid).join(', ')}); parking it would pull it from under that session — wait, or use --clones fresh`,
        );
    const outDir = path.resolve(out);
    await withCloneLock(clone, `bundle-ab build ${label}/${platform}`, async () => {
        recoverStalePark(clone);
        // the slot before parking: a rig clone's build stays in place while this waits its turn
        const slot = slotOff()
            ? null
            : await acquire(
                  'machine',
                  { kind: 'build', label: `bundle-ab ${label}/${platform}` },
                  {
                      onWait: ({ holder }) => sayOnce(`waiting for the machine slot: ${holderText(holder)}`),
                  },
              );
        let child = null;
        let interrupted = null;
        // On a signal the build is stopped first, then the parked dir comes back (finally below).
        const onSignal = sig => {
            interrupted = sig;
            if (child) child.kill(sig);
        };
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        try {
            const dirs = BUILD_DIRS[platform].filter(rel => fs.existsSync(path.join(clone, rel)));
            // The marker first: a kill between it and the renames still knows what to put back.
            fs.writeFileSync(
                markerOf(clone),
                JSON.stringify({
                    pid: process.pid,
                    label,
                    platform,
                    dirs: BUILD_DIRS[platform],
                    at: new Date().toISOString(),
                }),
            );
            for (const rel of dirs) fs.renameSync(path.join(clone, rel), path.join(clone, rel) + PARKED);
            say(`parked ${dirs.length ? dirs.join(', ') : 'nothing (no build dir yet)'} in ${path.basename(clone)}`);
            if (!interrupted) {
                const argv =
                    platform === 'desktop-main'
                        ? [path.join(SCRIPTS, 'build-main.js'), clone, label, outDir, sha]
                        : [
                              path.join(SCRIPTS, 'build-one.js'),
                              clone,
                              platform,
                              label,
                              outDir,
                              sha,
                              path.join(outDir, 'babel-cache'),
                          ];
                const code = await new Promise(resolve => {
                    child = spawn(process.execPath, argv, {
                        stdio: ['ignore', 'inherit', 'inherit'],
                        env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' },
                    });
                    child.on('exit', c => resolve(c ?? 1));
                });
                child = null;
                if (code !== 0) process.exitCode = code;
            }
        } finally {
            unpark(clone, interrupted ? `interrupted (${interrupted})` : 'build finished');
            if (slot) slot.release();
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
        }
        if (interrupted) process.exitCode = 130;
    });
};

if (cmd === 'prepare') await prepare();
else if (cmd === 'build') await build();
else if (cmd === 'restore') {
    if (!opt.clone) fail('restore needs --clone');
    await withCloneLock(opt.clone, 'bundle-ab restore', async () => recoverStalePark(opt.clone));
} else fail('usage: clones.mjs prepare|build|restore …');
