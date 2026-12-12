#!/usr/bin/env node
/**
 * Builds in per-SHA clones instead of the working tree, for ab.sh --clones: a working tree that
 * other sessions share must never be switched to another revision.
 *
 *   node clones.ts prepare --sha <sha> [--source auto|rig|fresh] [--no-install] [--platforms "web desktop"]
 *       Finds or makes the clone and prints `CLONE=<dir>` as its last line:
 *         rig    a clone of <sha> in the build cache every skill shares (shared/builds.ts,
 *                $PERF_AB_HOME/clones/<sha12>.<profile>: the rig's release, or plain, or e2e), as its
 *                build left it: at <sha>, installed and prepped for it. Nothing in it is changed
 *                except the build dir, which `build` parks and puts back.
 *         fresh  an install-only clone of <sha> in that cache (<sha12>.plain: an APFS clonefile copy of
 *                the main checkout, checked out at <sha>, cleaned of untracked files, installed), its
 *                message-system config regenerated. Reused by later runs and other skills.
 *         auto   rig when the cache has a clone of <sha>, else fresh (the default).
 *   node clones.ts build --clone <dir> --sha <sha> --platform web|desktop|desktop-main --label <label> --out <dir>
 *       Parks the clone's build dir, runs build-one.ts on the clone, and puts the parked dir back,
 *       also when the build fails or is interrupted. build-one.ts empties the build dir, and a rig
 *       clone's build is what that rig serves. Environment switches pass through to build-one.ts
 *       (CODESIGN, KEEP_BUILD, NO_REACT_COMPILER, ALLOW_STALE_DEPS). desktop-main builds the
 *       desktop app's main process with build-main.ts instead (its dist dir parked the same way).
 *   node clones.ts restore --clone <dir>
 *       Puts back a build dir that a killed run left parked (build does this by itself first).
 *
 * Shares the rig's locks ($PERF_AB_HOME/locks, the suite-skills repo's shared/lock.ts): `clone-<name>`
 * around everything that touches a clone (the rig builds into the same clones), `machine` around a clone's
 * preparation (clonefile, install, sign-config) and the webpack build (neither next to a timed session of any
 * run or another skill's heavy work;
 * PERF_AB_SLOT=off skips it). Refuses a rig clone whose build a live suite-perf-ab session is serving.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { readRecord, build as sharedBuild } from '../../../shared/builds.ts';
import { errorMessage } from '../../../shared/errors.ts';
// The rig's clones, locks and clone copy are the suite-skills repo's shared/ (import.meta.url is this file's real path).
import {
    type CloneUser,
    acquire,
    alive,
    cloneUsers,
    holderText,
    perfAbHome as perfHome,
    slotOff,
} from '../../../shared/lock.ts';
import { readJsonFile } from '../../../shared/parse.ts';
import { noteUse } from '../../../shared/session.ts';
import { mainCheckout, messageSystem } from '../../../shared/worktree.ts';
import { type BuildPlatform, BuildPlatformSchema, ParkMarkerSchema } from './schemas.ts';

const SCRIPTS = import.meta.dirname;
const SourceSchema = z.enum(['auto', 'rig', 'fresh']);

const [cmd, ...rest] = process.argv.slice(2);
const parseOpt = () => {
    try {
        return parseArgs({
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
        }).values;
    } catch (e) {
        console.error(`FATAL ${errorMessage(e)}`);
        process.exit(2);
    }
};
const opt = parseOpt();

function fail(m: string): never {
    console.error(`FATAL ${m}`);
    process.exit(1);
}
const say = (m: string): void => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
// a queue wait is polled every 400 ms: say who holds it once per holder, not once per poll
const sayOnce = ((): ((m: string) => void) => {
    let last: string | null = null;

    return (m: string): void => {
        if (m !== last) say(m);
        last = m;
    };
})();
const BUNDLE_HOME = process.env.BUNDLE_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-bundle-ab');
const lockName = (clone: string): string => `clone-${path.basename(clone)}`;
const withCloneLock = async <T>(clone: string, label: string, fn: () => Promise<T>): Promise<T> => {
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

// Every directory any layout builds into (ab.sh build_dirs); build-one.ts empties the one it uses.
// desktop-main is the desktop app's main process (build-main.ts), for the desktop loading part.
const BUILD_DIRS: Record<BuildPlatform, readonly string[]> = {
    web: ['suite-app/web-app/build', 'suite/web-app/build', 'packages/suite-web/build'],
    desktop: ['suite-app/desktop-app/build', 'suite/desktop-app/build', 'packages/suite-desktop/build'],
    'desktop-main': ['suite-app/desktop-app/dist', 'suite/desktop-app/dist', 'packages/suite-desktop/dist'],
};
const PARKED = '.bundle-ab-parked';
const markerOf = (clone: string): string => path.join(clone, '.bundle-ab-park.json');

/** Puts back what a park recorded: our build output goes, the parked dir returns. */
const unpark = (clone: string, why: string): boolean => {
    const file = markerOf(clone);
    if (!fs.existsSync(file)) return false;
    const m = readJsonFile(ParkMarkerSchema, file);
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
const recoverStalePark = (clone: string): void => {
    const file = markerOf(clone);
    if (!fs.existsSync(file)) return;
    const m = readJsonFile(ParkMarkerSchema, file);
    if (m.pid !== process.pid && alive(m.pid)) fail(`${clone} is parked by a running bundle-ab build (pid ${m.pid})`);
    unpark(clone, `a killed run (pid ${m.pid}) left its build parked`);
};

// ------------------------------------------------------------------ prepare
const servingText = (clone: string, users: readonly CloneUser[]): string =>
    `${path.basename(clone)} serves an app (${users.map(u => `${u.label || u.kind || 'a process'} pid ${u.pid}`).join(', ')}): parking its build dir would pull it from under that session`;
/**
 * A clone of the commit in the shared build cache, with its install, that serves no app: the rig's release first,
 * then plain, then e2e. `busy` collects the ones an app has.
 */
const rigCloneOf = (sha: string, busy: string[]): string | null => {
    for (const profile of ['release', 'plain', 'e2e'] as const) {
        const clone = path.join(perfHome(), 'clones', `${sha.slice(0, 12)}.${profile}`);
        const rec = readRecord(clone);
        if (!rec || rec.sha !== sha || !(rec.installedAt || Object.keys(rec.targets).length)) continue;
        const users = cloneUsers(clone);
        if (!users.length) {
            noteUse(clone);

            return clone;
        }
        busy.push(servingText(clone, users));
    }

    return null;
};
const regenMessageSystem = async (clone: string, logDir: string): Promise<void> => {
    // the development key, like CI and the rig: sign-config throws on IS_CODESIGN_BUILD without the production one
    const r = await messageSystem({
        repo: clone,
        script: 'sign-config',
        logFile: path.join(logDir, 'msgsys.log'),
    }).catch((e: unknown) => fail(`${errorMessage(e)} in ${clone}`));
    if (r === 'ok') say("regenerated the message-system config from this revision's config.v1.json");
};

const prepare = async (): Promise<void> => {
    const sha = opt.sha;
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) fail('prepare needs --sha <full sha>');
    const parsedSource = SourceSchema.safeParse(opt.source);
    if (!parsedSource.success) fail(`--source is auto, rig or fresh, not ${opt.source}`);
    const source = parsedSource.data;
    const doInstall = opt.install && !opt['no-install'];
    const platforms = opt.platforms.split(/[\s,]+/).filter(Boolean);
    const busy: string[] = [];
    let clone = source === 'fresh' ? null : rigCloneOf(sha, busy);
    if (!clone && source === 'rig')
        fail(
            busy.length
                ? `${busy.join('; ')} — wait for it to end`
                : `the build cache has no clone of ${sha.slice(0, 12)} in ${path.join(perfHome(), 'clones')} (use --clones fresh)`,
        );
    if (!clone) {
        // an install-only clone of the shared build cache: its clone, checkout, clean and install are
        // shared/builds.ts's (which takes its own clone and machine locks)
        if (!doInstall)
            say('--no-install: ignored, the shared build cache always installs (offline, seconds when unchanged)');
        const baseRepo = opt.repo || process.cwd();
        clone = (
            await sharedBuild({
                repo: mainCheckout(baseRepo) || baseRepo,
                sha,
                targets: [],
                profile: 'plain',
                log: say,
            })
        ).clone;
        const users = cloneUsers(clone);
        if (users.length) fail(`${servingText(clone, users)} — wait for it to end`);
    }
    const logDir = path.join(BUNDLE_HOME, 'logs', sha.slice(0, 12));
    fs.mkdirSync(logDir, { recursive: true });
    await withCloneLock(clone, `bundle-ab prepare ${sha.slice(0, 10)}`, async () => {
        recoverStalePark(clone);
        const rec = readRecord(clone);
        if (!rec || rec.sha !== sha)
            fail(`${clone} carries ${rec ? rec.sha.slice(0, 12) : 'no build record'}, not ${sha.slice(0, 12)}`);
        const built = Object.keys(rec.targets);
        if (built.length) {
            say(`clone ${clone} (${rec.profile}, ${built.join('+')} built, so installed and prepped) — used as is`);

            return;
        }
        // installed only: the message-system config, which a target's build would have regenerated
        const slot = slotOff()
            ? null
            : await acquire(
                  'machine',
                  { kind: 'build', label: `bundle-ab prepare ${sha.slice(0, 10)}` },
                  { onWait: ({ holder }) => sayOnce(`waiting for the machine slot: ${holderText(holder)}`) },
              );
        try {
            await regenMessageSystem(clone, logDir);
        } finally {
            if (slot) slot.release();
        }
    });
    if (platforms.includes('desktop')) {
        for (const d of ['packages/connect-data/files/firmware', 'packages/transport-bridge/dist/ui']) {
            if (!fs.existsSync(path.join(clone, d)))
                fail(`${clone}/${d} is missing (the desktop build copies it) — run yarn build:essential there`);
        }
    }
    console.log(`CLONE=${clone}`);
};

// ------------------------------------------------------------------ build
const build = async (): Promise<void> => {
    const { clone, sha, label, out } = opt;
    const parsedPlatform = BuildPlatformSchema.safeParse(opt.platform);
    if (!clone || !sha || !parsedPlatform.success || !label || !out)
        fail('build needs --clone --sha --platform web|desktop|desktop-main --label --out');
    const platform = parsedPlatform.data;
    const outDir = path.resolve(out);
    // before waiting for the clone and the machine, and again right before parking: an app may have started meanwhile
    const refuseServed = (): void => {
        const users = cloneUsers(clone);
        if (users.length) fail(`${servingText(clone, users)} — wait for it to end, then run again`);
    };
    refuseServed();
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
        // fail() exits: the exit handlers drop the slot and the clone lock
        refuseServed();
        const runState: { child: ChildProcess | null; interrupted: NodeJS.Signals | null } = {
            child: null,
            interrupted: null,
        };
        // On a signal the build is stopped first, then the parked dir comes back (finally below).
        const onSignal = (sig: NodeJS.Signals): void => {
            runState.interrupted = sig;
            if (runState.child) runState.child.kill(sig);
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
            if (!runState.interrupted) {
                const argv =
                    platform === 'desktop-main'
                        ? [path.join(SCRIPTS, 'build-main.ts'), clone, label, outDir, sha]
                        : [
                              path.join(SCRIPTS, 'build-one.ts'),
                              clone,
                              platform,
                              label,
                              outDir,
                              sha,
                              path.join(outDir, 'babel-cache'),
                          ];
                const code = await new Promise<number>(resolve => {
                    const spawned = spawn(process.execPath, argv, {
                        stdio: ['ignore', 'inherit', 'inherit'],
                        env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' },
                    });
                    runState.child = spawned;
                    spawned.on('exit', c => resolve(c ?? 1));
                });
                runState.child = null;
                if (code !== 0) process.exitCode = code;
            }
        } finally {
            unpark(clone, runState.interrupted ? `interrupted (${runState.interrupted})` : 'build finished');
            if (slot) slot.release();
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
        }
        if (runState.interrupted) process.exitCode = 130;
    });
};

if (cmd === 'prepare') await prepare();
else if (cmd === 'build') await build();
else if (cmd === 'restore') {
    const cloneDir = opt.clone;
    if (!cloneDir) fail('restore needs --clone');
    await withCloneLock(cloneDir, 'bundle-ab restore', () => {
        recoverStalePark(cloneDir);

        return Promise.resolve();
    });
} else fail('usage: clones.ts prepare|build|restore …');
