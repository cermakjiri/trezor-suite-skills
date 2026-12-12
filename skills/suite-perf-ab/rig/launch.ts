/**
 * Launch one side of a run, for measurement (run.mjs) or exploration (open.mjs).
 *
 *  web      Playwright Chromium. A local production build is served from disk through routes at
 *           http://suite.localhost/ (no server, nothing to bind); a deployed preview (side.url) is
 *           loaded as is. Every other host is unresolvable unless network=live.
 *  desktop  Electron on the side's built suite/desktop-app dir with its own --user-data-dir under
 *           $PERF_AB_HOME/apps (wiped at start). One Electron binary (the checkout's) serves both sides.
 *
 * Both need the Bash sandbox off: Chromium's and Electron's Mach-port rendezvous is denied inside it.
 * With cdpPort set (open.mjs) the browser listens on that port, so the playwright MCP
 * (--cdp-endpoint) and the chrome-devtools-electron MCP (--browserUrl) can attach.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { errorMessage } from '../../../shared/errors.ts';
import { home, importFromRepo, playwright } from './lib.ts';
import type { PwBrowser, PwCdpSession, PwContext, PwElectronApp, PwPage, ResolvedSide } from './schemas.ts';

declare global {
    // Installed by rig/desktop-gate.cjs inside Electron's main process.
    var __perfAbRelease: (() => Promise<boolean> | boolean) | undefined;
}

export const BASE = 'http://suite.localhost/';
const DESKTOP_GATE = path.join(import.meta.dirname, 'desktop-gate.cjs');
export const VIEWPORT: Readonly<{ width: number; height: number }> = { width: 1440, height: 900 };
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.map': 'application/json',
};
// analytics and Sentry never leave the machine; answered 200 so the app logs no errors
const TELEMETRY = /^https:\/\/(data\.trezor\.io\/suite\/log\/|[\w.-]+\.sentry\.io\/)/;

const BrowserContextsSchema = z.object({
    browserContextIds: z.array(z.string()),
});

export interface RouteHits {
    served: number;
    bytes: number;
    missing: string[];
    definitions: number;
    telemetry: number;
    aborted: Record<string, number>;
}

const routeCommon = async (
    context: PwContext,
    { device, network, hits }: { device: string; network: string; hits: RouteHits },
): Promise<void> => {
    await context.route(TELEMETRY, route => {
        hits.telemetry += 1;

        return route.fulfill({ status: 200, body: '', headers: { 'access-control-allow-origin': '*' } });
    });
    if (network === 'live') return;
    // token definitions are plain JSON; a stalled request would hang Suite's init
    await context.route('https://data.trezor.io/suite/definitions/**', route => {
        hits.definitions += 1;

        return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: '[]',
            headers: { 'access-control-allow-origin': '*' },
        });
    });
    if (device === 'synthetic') {
        // no bridge, no local backends: fail fast instead of waiting for a socket
        await context.route(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//, route => {
            const h = route.request().url().split('/').slice(0, 3).join('/');
            hits.aborted[h] = (hits.aborted[h] ?? 0) + 1;

            return route.abort();
        });
    }
};

const serveBuild = async (context: PwContext, buildDir: string, hits: RouteHits, base = BASE): Promise<void> => {
    const root = path.resolve(buildDir);
    await context.route(`${base}**`, route => {
        const stripped = route.request().url().slice(base.length).split('?')[0]?.split('#')[0] ?? '';
        let rel = decodeURIComponent(stripped);
        if (rel === '' || rel.endsWith('/')) rel += 'index.html';
        let file = path.join(root, rel);
        if (!file.startsWith(root)) return route.fulfill({ status: 403, body: '' });
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        if (!fs.existsSync(file)) {
            if (hits.missing.length < 50) hits.missing.push(rel);

            return route.fulfill({ status: 404, body: 'not found' });
        }
        hits.served += 1;
        hits.bytes += fs.statSync(file).size;

        return route.fulfill({
            status: 200,
            headers: {
                'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
                'cache-control': 'no-cache',
            },
            body: fs.readFileSync(file),
        });
    });
};

let chromiumMajor: string | null = null;
// Suite's browser detection rejects the "HeadlessChrome" token, so headless runs present a normal UA
const userAgent = (executable: string): string => {
    if (!chromiumMajor) {
        const v = execFileSync(executable, ['--version'], { encoding: 'utf8' });
        chromiumMajor = /(\d+)\.\d+\.\d+/.exec(v)?.[1] ?? '151';
    }

    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromiumMajor}.0.0.0 Safari/537.36`;
};

export interface LaunchWebOptions {
    repo: string;
    side: ResolvedSide;
    initScript?: string | null;
    headed?: boolean;
    cdpPort?: number | null;
    device?: string;
    network?: string;
    userDataDir?: string | null;
    viewport?: { width: number; height: number };
    webBase?: string | null;
}

export interface WebLaunch {
    kind: 'web';
    base: string;
    page: PwPage;
    context: PwContext;
    cdp: PwCdpSession;
    hits: RouteHits;
    version: string;
    open: () => Promise<unknown>;
    close: () => Promise<void>;
}

export const launchWeb = async ({
    repo,
    side,
    initScript,
    headed = false,
    cdpPort = null,
    device = 'synthetic',
    network = 'none',
    userDataDir = null,
    viewport = VIEWPORT,
    webBase = null,
}: LaunchWebOptions): Promise<WebLaunch> => {
    const { chromium } = await playwright(repo);
    const sideWeb = side.web ?? null;
    const sideUrl = side.url ?? null;
    if (!sideWeb && !sideUrl)
        throw new Error(`side ${side.key} has neither a web build nor a url — run build.mjs first`);
    // run.json `webBase`: another origin for the local build (still served through routes, nothing
    // binds), e.g. "http://localhost:8000/" — the only local origin earn.trezor.io answers CORS for
    const local = webBase ? webBase.replace(/\/*$/, '/') : BASE;
    const base = sideWeb ? local : (sideUrl ?? BASE);
    // precise memory info: without it performance.memory is bucketed and refreshed rarely (read 45.2 MiB
    // in every iteration of every session while 26 MiB was retained), so every heap probe was dead
    const args = [
        '--js-flags=--expose-gc',
        '--enable-precise-memory-info',
        '--disable-features=LocalNetworkAccessChecks',
    ];
    if (sideWeb && network !== 'live') {
        const keep = [...new Set(['suite.localhost', new URL(local).hostname])].concat(
            device === 'synthetic' ? [] : ['localhost', '127.0.0.1'],
        );
        args.push(`--host-resolver-rules=MAP * ~NOTFOUND, ${keep.map(h => `EXCLUDE ${h}`).join(', ')}`);
    }
    if (cdpPort) args.push(`--remote-debugging-port=${cdpPort}`);
    const executable = chromium.executablePath();
    const ctxOpts = {
        viewport,
        deviceScaleFactor: 2,
        locale: 'en-US',
        colorScheme: 'light',
        userAgent: userAgent(executable),
    };
    let browser: PwBrowser | null = null;
    let context: PwContext;
    if (cdpPort) {
        // a persistent context is the browser's default context — the only one CDP clients (the MCPs) see
        const dir = userDataDir || path.join(home(), 'profiles', `web-${side.key}`);
        fs.rmSync(dir, { recursive: true, force: true });
        // the exploration session handles its own signals (open.mjs closes the context, logs why)
        context = await chromium.launchPersistentContext(dir, {
            headless: !headed,
            args,
            handleSIGINT: false,
            handleSIGTERM: false,
            handleSIGHUP: false,
            ...ctxOpts,
        });
    } else {
        browser = await chromium.launch({ headless: !headed, args });
        if (headed) {
            // the page's window is a CDP background target: it opens inactive, so a measuring session
            // does not take the focus from someone working on the machine
            const s = await browser.newBrowserCDPSession();
            const before = BrowserContextsSchema.parse(await s.send('Target.getBrowserContexts')).browserContextIds;
            context = await browser.newContext(ctxOpts);
            const after = BrowserContextsSchema.parse(await s.send('Target.getBrowserContexts')).browserContextIds;
            const id = after.find(x => !before.includes(x));
            const opened = context.waitForEvent('page', { timeout: 30000 });
            await s.send('Target.createTarget', {
                url: 'about:blank',
                browserContextId: id,
                newWindow: true,
                background: true,
            });
            await opened;
            await s.detach();
        } else {
            context = await browser.newContext(ctxOpts);
        }
    }
    const hits: RouteHits = { served: 0, bytes: 0, missing: [], definitions: 0, telemetry: 0, aborted: {} };
    await routeCommon(context, { device, network: sideWeb ? network : 'live', hits });
    if (sideWeb) await serveBuild(context, sideWeb, hits, local);
    if (initScript) await context.addInitScript(initScript);
    const page = context.pages()[0] ?? (await context.newPage());
    const cdp = await context.newCDPSession(page);
    const version = browser ? browser.version() : (chromiumMajor ?? '151');

    return {
        kind: 'web',
        base,
        page,
        context,
        cdp,
        hits,
        version,
        open: (): Promise<unknown> => page.goto(base, { waitUntil: 'load', timeout: 120000 }),
        close: async (): Promise<void> => {
            await context.close().catch(() => {});
            if (browser) await browser.close().catch(() => {});
        },
    };
};

/** The side's built suite/desktop-app dir, checked. */
export const desktopApp = (side: ResolvedSide): string => {
    const appDir = side.desktop;
    if (
        !appDir ||
        !fs.existsSync(path.join(appDir, 'dist', 'app.js')) ||
        !fs.existsSync(path.join(appDir, 'build', 'index.html'))
    ) {
        throw new Error(
            `side ${side.key}: ${appDir ?? '(none)'} is not a built suite/desktop-app (dist/app.js + build/index.html) — run build.mjs --targets=desktop`,
        );
    }

    return appDir;
};

export interface LaunchDesktopOptions {
    repo: string;
    side: ResolvedSide;
    initScript?: string | null;
    cdpPort?: number | null;
    device?: string;
    network?: string;
    tag?: string | null;
    electron?: string | null;
    extraArgs?: readonly string[];
    viewport?: { width: number; height: number };
    lateInject?: boolean;
}

export interface DesktopLaunch {
    kind: 'desktop';
    base: string;
    app: PwElectronApp;
    page: PwPage;
    context: PwContext;
    cdp: PwCdpSession;
    hits: RouteHits;
    appDir: string;
    userData: string;
    version: string;
    executablePath: string;
    open: () => Promise<void>;
    launches: () => number;
    probesLate: () => boolean;
    close: () => Promise<void>;
}

const resolveElectronExecutable = async (
    repo: string,
    explicit: string | null | undefined,
    fromSide: string | null | undefined,
): Promise<string> => {
    if (explicit) return explicit;
    if (fromSide) return fromSide;
    const imported = await importFromRepo(repo, 'electron');
    if (typeof imported !== 'string' || !imported)
        throw new Error(`electron package in ${repo} did not export an executable path`);

    return imported;
};

export const launchDesktop = async ({
    repo,
    side,
    initScript,
    cdpPort = null,
    device = 'synthetic',
    network = 'none',
    tag = null,
    electron = null,
    extraArgs = [],
    viewport = VIEWPORT,
    lateInject = false,
}: LaunchDesktopOptions): Promise<DesktopLaunch> => {
    const { _electron } = await playwright(repo);
    // The real app dir, not a copy or a symlink farm: main validates every IPC sender as
    // relative(__dirname of dist/app.js, page path) === '../build/index.html'. Electron honors
    // --user-data-dir for app.getPath('userData') and Chromium storage (IndexedDB) alike, so each
    // side gets its own profile, wiped at start, and the unpacked-build dir in Application Support
    // (@suite/desktop-app) is never touched.
    const appDir = desktopApp(side);
    const userData = path.join(home(), 'apps', tag || `desktop-${side.key}`);
    // run.json `sides.<key>.electron`: this side's own Electron binary (sides whose Electron versions differ)
    const executablePath = await resolveElectronExecutable(repo, electron, side.electron);
    const args = [
        appDir,
        `--user-data-dir=${userData}`,
        '--expose-store',
        '--js-flags=--expose-gc',
        // as on web: performance.memory is bucketed and nearly frozen without it
        '--enable-precise-memory-info',
        `--width=${viewport.width}`,
        `--height=${viewport.height}`,
        '--remove-user-data-on-start',
        '--host-resolver-rules=MAP *.sentry.io ~NOTFOUND',
    ];
    // offline mode cancels every renderer request but file:// and disables main-process Sentry
    if (device === 'synthetic' && network !== 'live') args.push('--offline-mode');
    // Playwright puts its own --remote-debugging-port=0 first; a later one wins and Playwright follows it
    if (cdpPort) args.push(`--remote-debugging-port=${cdpPort}`);
    args.push(...extraArgs);
    // The init script must be in place before the first window loads (the React hook has to exist
    // before react-dom evaluates). Register it the moment Playwright has the app; if the window still
    // won the race, relaunch rather than reload: a renderer reload re-runs Suite's main-process IPC
    // registration and can leave the app without a store for good ("second handler" race).
    let app: PwElectronApp;
    let page: PwPage;
    let launches = 0;
    let probesLate = false;
    const hits: RouteHits = { served: 0, bytes: 0, missing: [], definitions: 0, telemetry: 0, aborted: {} };
    for (;;) {
        launches += 1;
        app = await _electron.launch({
            executablePath,
            // desktop-gate.cjs holds the window's first load until the init script is registered
            args: initScript ? ['-r', DESKTOP_GATE, ...args] : args,
            cwd: appDir,
            env: { ...process.env, PLAYWRIGHT_RUN: 'true' },
            timeout: 120000,
        });
        if (initScript) {
            await app.context().addInitScript(initScript);
            await app
                .evaluate(() => (globalThis.__perfAbRelease ? globalThis.__perfAbRelease() : false))
                .catch(() => false);
        }
        page = await app.firstWindow({ timeout: 120000 });
        await page.waitForLoadState('domcontentloaded', { timeout: 120000 });
        const has = !initScript || Boolean(await page.evaluate('Boolean(window.__H)').catch(() => false));
        if (has) break;
        // exploration (fixed CDP port) loses this race every time: inject after boot instead
        if (lateInject) {
            await page.waitForFunction('Boolean(window.store)', null, { timeout: 120000 });
            await page.evaluate(initScript);
            probesLate = true;
            break;
        }
        await app.close().catch(() => {});
        if (launches >= 3) throw new Error('desktop: the init script missed the first window load 3 times in a row');
    }
    const context = app.context();
    await routeCommon(context, { device, network: 'live', hits });
    const electronVersion = await app
        .evaluate(({ app: a }) => `${process.versions.electron ?? ''} / ${a.getPath('userData')}`)
        .catch((e: unknown) => errorMessage(e));
    const cdp = await context.newCDPSession(page);

    return {
        kind: 'desktop',
        base: 'file://',
        app,
        page,
        context,
        cdp,
        hits,
        appDir,
        userData,
        version: electronVersion,
        executablePath,
        open: (): Promise<void> => Promise.resolve(),
        launches: (): number => launches,
        // true: the probes were injected after boot — no React hook, commit counts read 0
        probesLate: (): boolean => probesLate,
        close: (): Promise<void> => app.close().catch(() => {}),
    };
};

export type LaunchOptions = LaunchWebOptions & LaunchDesktopOptions;
export type Launched = WebLaunch | DesktopLaunch;

export const launch = (target: string, opts: LaunchOptions): Promise<Launched> =>
    target === 'desktop' ? launchDesktop(opts) : launchWeb(opts);
