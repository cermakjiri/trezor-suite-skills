/**
 * The desktop half of the loading part: a side is the release-profile desktop app ab.sh --load kept
 * (renderer from build-one.ts, main process from build-main.ts), assembled into one unpacked app
 * dir; a boot is a plain `electron -r desktop-hook.cjs <app dir>` launch on a copy of a prepared
 * profile, timed from the spawn by the hook (desktop-hook.cjs).
 *
 * No Playwright in a timed launch: Playwright's Electron loader holds the `ready` event until it has
 * connected, which puts its own latency into the launch being measured. Prep uses it (not timed).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { errorCode } from '../../../../shared/errors.ts';
import { readJsonFile, tryReadJsonFile } from '../../../../shared/parse.ts';
import { profileOf as tenvProfileOf, status as tenvStatus } from '../../../../shared/tenv.ts';
import {
    type BundleSummary,
    BundleSummarySchema,
    type CommitProof,
    type DesktopHookResult,
    DesktopHookResultSchema,
    type DesktopTransport,
    type MainSummary,
    MainSummarySchema,
} from '../schemas.ts';
import { BRIDGE, type WebSide, initScript, loadDir, originOf, sideOf } from './lib.ts';

export const BUNDLE_HOME = process.env.BUNDLE_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-bundle-ab');
export const HOOK = path.join(import.meta.dirname, 'desktop-hook.cjs');

/**
 * Chromium switches every desktop launch gets, prep and boots alike. The language is pinned as on
 * web (en-US): desktop Suite otherwise takes the system language, which changes the profile, the
 * strings prep looks for and the translations the boot loads. Sentry never leaves the machine
 * (desktop initializes it in main and renderer, whatever the profile). The window can be covered
 * by whatever the person at the machine is doing: occluded windows would otherwise be throttled,
 * and the boot would time the screen layout. A visible window behaves the same with or without them.
 */
export const DESKTOP_SWITCHES: readonly string[] = [
    '--lang=en-US',
    '--host-resolver-rules=MAP *.sentry.io ~NOTFOUND',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--enable-precise-memory-info',
];

/** The environment of a launched app: nothing of this shell's Node or test setup leaks in. */
export const appEnv = (extra?: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const k of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'PLAYWRIGHT_RUN', 'ELECTRON_ENABLE_LOGGING', 'NODE_ENV'])
        delete env[k];

    return env;
};

export interface DesktopSide {
    label: string;
    name: string;
    sha: string;
    summary: BundleSummary;
    main: MainSummary;
    web: WebSide;
    appDir: string;
    electron: string;
}

/**
 * A desktop side: <label>-release-desktop.json + -desktop-build/ (renderer) and
 * -desktop-main.json + -desktop-main/ (main process, runtime modules, package.json), both release,
 * both of the same commit, assembled (copy-on-write) into <out>/load/apps/<name>/ — dist/ and
 * build/ side by side, as the app's IPC check requires (main accepts a sender only at
 * ../build/index.html from dist/app.js, so no symlinked layout works). `web` is the side's web
 * release build, whose page map names the page testids (the same source renders the same page).
 */
export const desktopSideOf = (out: string, label: string): DesktopSide => {
    const base = path.resolve(out);
    const name = label.endsWith('-release') ? label : `${label}-release`;
    const files = {
        renderer: path.join(base, `${name}-desktop.json`),
        build: path.join(base, `${name}-desktop-build`),
        main: path.join(base, `${name}-desktop-main.json`),
        mainDir: path.join(base, `${name}-desktop-main`),
    };
    if (
        !fs.existsSync(files.renderer) ||
        !fs.existsSync(path.join(files.build, 'index.html')) ||
        !fs.existsSync(files.main) ||
        !fs.existsSync(path.join(files.mainDir, 'dist', 'app.js'))
    ) {
        throw new Error(
            `no kept release desktop app for "${label}" in ${base} (${path.basename(files.renderer)}, ${path.basename(files.build)}/, ${path.basename(files.main)}, ${path.basename(files.mainDir)}/) — run ab.sh --load with --platform desktop or both`,
        );
    }
    const summary = readJsonFile(BundleSummarySchema, files.renderer);
    const main = readJsonFile(MainSummarySchema, files.main);
    for (const [what, s] of [
        ['renderer', summary],
        ['main process', main],
    ] as const) {
        if (s.profile !== 'release')
            throw new Error(
                `${name}: the ${what} is a ${s.profile ?? 'preview'} build; the loading part launches the release profile users get`,
            );
    }
    if (main.revision !== summary.revision)
        throw new Error(
            `${name}: renderer ${summary.revision.slice(0, 10)} and main process ${main.revision.slice(0, 10)} are different commits`,
        );
    const web = sideOf(out, label);
    if (web.sha !== summary.revision)
        throw new Error(
            `${name}: the web build is ${web.sha.slice(0, 10)}, the desktop app ${summary.revision.slice(0, 10)}`,
        );
    const appDir = path.join(loadDir(base), 'apps', name);
    const stampFile = path.join(appDir, '.assembled.json');
    const stamp = JSON.stringify({ renderer: summary.builtAt, main: main.builtAt, sha: summary.revision });
    if (!fs.existsSync(stampFile) || fs.readFileSync(stampFile, 'utf8') !== stamp) {
        fs.rmSync(appDir, { recursive: true, force: true });
        fs.mkdirSync(appDir, { recursive: true });
        for (const entry of fs.readdirSync(files.mainDir))
            execFileSync('cp', ['-cR', path.join(files.mainDir, entry), path.join(appDir, entry)]);
        execFileSync('cp', ['-cR', files.build, path.join(appDir, 'build')]);
        fs.writeFileSync(stampFile, stamp);
    }

    return { label, name, sha: summary.revision, summary, main, web, appDir, electron: main.electron };
};

/** Which files of a side carry a commit: renderer JS (build/js) and the main process (dist/app.js). */
export const desktopCommitProof = (side: DesktopSide, other?: DesktopSide): CommitProof => {
    const js = path.join(side.appDir, 'build', 'js');
    const rendererFiles = fs.readdirSync(js).filter(f => f.endsWith('.js'));
    const appJs = fs.readFileSync(path.join(side.appDir, 'dist', 'app.js'), 'utf8');
    const count = (needle: string): number =>
        rendererFiles.filter(f => fs.readFileSync(path.join(js, f), 'utf8').includes(needle)).length;

    return {
        own: count(side.sha.slice(0, 10)),
        other: other ? count(other.sha.slice(0, 10)) : 0,
        mainOwn: appJs.includes(side.sha.slice(0, 10)),
        mainOther: other ? appJs.includes(other.sha.slice(0, 10)) : false,
    };
};

/**
 * The Electron binary of a version, extracted once into $BUNDLE_AB_HOME/electron from Electron's
 * download cache (~/Library/Caches/electron, where `electron/install.js` and electron-builder put
 * the zip). Clones are installed with --mode=skip-build, so none of them has node_modules/electron/dist.
 */
export const electronBinary = (version: string): string => {
    if (process.platform !== 'darwin') throw new Error('the desktop loading part runs on macOS only');
    const arch = process.arch;
    const dir = path.join(BUNDLE_HOME, 'electron', `v${version}-darwin-${arch}`);
    const exe = path.join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron');
    if (fs.existsSync(exe)) return exe;
    const zipName = `electron-v${version}-darwin-${arch}.zip`;
    const roots = [process.env.electron_config_cache, path.join(os.homedir(), 'Library', 'Caches', 'electron')].filter(
        (r): r is string => typeof r === 'string' && r.length > 0 && fs.existsSync(r),
    );
    let zip: string | null = null;
    for (const root of roots) {
        for (const d of [root, ...fs.readdirSync(root).map(x => path.join(root, x))]) {
            if (fs.existsSync(path.join(d, zipName))) {
                zip = path.join(d, zipName);
                break;
            }
        }
        if (zip) break;
    }
    if (!zip)
        throw new Error(
            `Electron ${version} (${zipName}) is not in Electron's download cache (${roots.join(', ') || '~/Library/Caches/electron'}): run \`node node_modules/electron/install.js\` in a checkout that locks electron@${version} (it downloads into that cache), then retry`,
        );
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    // ditto keeps the app bundle's symlinks and signature intact
    execFileSync('ditto', ['-x', '-k', zip, tmp]);
    if (!fs.existsSync(path.join(tmp, 'Electron.app', 'Contents', 'MacOS', 'Electron')))
        throw new Error(`${zip} holds no Electron.app`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);

    return exe;
};

const BridgeVersionSchema = z.object({ version: z.exactOptional(z.string()) });

const fetchErrCode = (e: unknown): string => {
    if (typeof e === 'object' && e !== null && 'cause' in e) {
        const c = errorCode(e.cause);
        if (c) return c;
    }

    return errorCode(e) ?? (e instanceof Error ? e.name : String(e));
};

export type BridgeProbe =
    | { answering: true; status: number; version: string | null }
    | { answering: false; error: string };

export interface BridgeStateResult {
    state: DesktopTransport;
    probe: BridgeProbe;
    controllerUp: boolean;
}

/**
 * What answers where desktop Suite looks for a Bridge before it starts its own (127.0.0.1:21328):
 *   own       nothing listens: the app starts its bundled Bridge, which finds no device (unless a
 *             real Trezor is plugged into this Mac — the boots record the devices they saw);
 *   emulator  the suite-perf-ab rig's trezor-user-env answers (its controller is up): the app uses
 *             that Bridge, and the emulator is connected;
 *   external  another Bridge answers (an installed Trezor Suite, trezord): refused;
 *   held      the port is taken but nothing answers there (trezor-user-env with its Bridge stopped).
 */
export const bridgeState = async (): Promise<BridgeStateResult> => {
    const probe: BridgeProbe = await fetch(`http://${BRIDGE}/`, {
        method: 'POST',
        headers: { Origin: originOf() },
        signal: AbortSignal.timeout(3000),
    })
        .then(async (r): Promise<BridgeProbe> => {
            const raw: unknown = await r.json().catch(() => null);
            const parsed = BridgeVersionSchema.safeParse(raw);

            return {
                answering: true,
                status: r.status,
                version: parsed.success ? (parsed.data.version ?? null) : null,
            };
        })
        .catch((e: unknown): BridgeProbe => ({ answering: false, error: fetchErrCode(e) }));
    const s = await tenvStatus(tenvProfileOf('perf-ab')).catch((): { ports: Record<string, boolean> } => ({
        ports: {},
    }));
    const controllerUp = Boolean(s.ports['controller:9001']);
    let state: DesktopTransport;
    if (!probe.answering && probe.error === 'ECONNREFUSED') state = 'own';
    else if (controllerUp) state = probe.answering ? 'emulator' : 'held';
    else state = probe.answering ? 'external' : 'held';

    return { state, probe, controllerUp };
};

/** What an Electron profile loses before a cold launch: caches, crash and Sentry queues. */
export const DESKTOP_CACHE_DIRS: readonly string[] = [
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
    'Shared Dictionary',
    'sentry',
    'Crashpad',
    'logs',
];
export const clearDesktopCaches = (dir: string): void => {
    for (const d of DESKTOP_CACHE_DIRS) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
};

/** Processes a launch left behind (the bluetooth helper is a plain child of main): killed, counted. */
const killLeftovers = (appDir: string): number => {
    const r = spawnSync('pgrep', ['-f', appDir], { encoding: 'utf8' });
    const pids = (r.stdout || '')
        .split('\n')
        .map(Number)
        .filter(p => p && p !== process.pid);
    for (const pid of pids) {
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // already gone
        }
    }

    return pids.length;
};

export interface LaunchBootOptions {
    side: DesktopSide;
    userDataDir: string;
    testids: readonly string[];
    inject?: { file: string; ms: number } | null;
    settleMs?: number;
    timeoutMs?: number;
}

export interface LaunchBootResult {
    r: DesktopHookResult | null;
    spawnEpoch: number;
    exitEpoch: number;
    exit: { code: number | null; signal: NodeJS.Signals | null };
    leftovers: number;
    output: string;
}

/**
 * One launch of a side on `userDataDir`, timed by the hook. Resolves with the hook's record (null if
 * it wrote none), the spawn and exit epochs, the exit code and the leftovers killed. `testids` are
 * the page's (lib.ts pageSpec); `inject` = { file, ms } serves file:// through the control's handler.
 */
export const launchBoot = async ({
    side,
    userDataDir,
    testids,
    inject = null,
    settleMs = 1500,
    timeoutMs = 60000,
}: LaunchBootOptions): Promise<LaunchBootResult> => {
    const exe = electronBinary(side.electron);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-ab-desktop-'));
    const cfgFile = path.join(tmp, 'cfg.json');
    const result = path.join(tmp, 'result.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ result, initScript: initScript(testids), settleMs, timeoutMs, inject }));
    const args = ['-r', HOOK, side.appDir, `--user-data-dir=${userDataDir}`, '--expose-store', ...DESKTOP_SWITCHES];
    const spawnEpoch = performance.timeOrigin + performance.now();
    const child = spawn(exe, args, {
        cwd: side.appDir,
        env: appEnv({ BOOT_AB_CONFIG: cfgFile, BOOT_AB_SPAWN: String(spawnEpoch) }),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const keep = (d: Buffer): void => {
        output = (output + d.toString('utf8')).slice(-20000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        // the hook quits the app itself (and forces it 10 s after will-quit); this is the backstop
        const backstop = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 30000);
        child.on('exit', (code, signal) => {
            clearTimeout(backstop);
            resolve({ code, signal });
        });
    });
    const exitEpoch = performance.timeOrigin + performance.now();
    const leftovers = killLeftovers(side.appDir);
    const r = tryReadJsonFile(DesktopHookResultSchema, result);
    fs.rmSync(tmp, { recursive: true, force: true });

    return { r, spawnEpoch, exitEpoch, exit, leftovers, output };
};
