/**
 * Shared pieces of the loading-speed part: strict flags, the sides (the release-profile web builds
 * ab.sh --load kept), page specs read from each build's stats, the production-like HTTP server and
 * the in-page instrumentation.
 *
 * The suite-perf-ab rig beside this skill in the suite-skills repo provides playwright-core resolution, the power gate
 * and the statistics; the machine lock (one timed session per machine, shared with every perf-ab run and the other
 * skills' heavy work) is the repo's shared/lock.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { z } from 'zod';

import { errorCode, errorMessage } from '../../../../shared/errors.ts';
import * as locks from '../../../../shared/lock.ts';
import { formatZodError, readJsonFile } from '../../../../shared/parse.ts';
import { noteUse } from '../../../../shared/session.ts';
import { connect as tenvConnect } from '../../../../shared/tenv.ts';
import {
    type BundleSummary,
    BundleSummarySchema,
    type CommitProof,
    type EmulatorMeta,
    type PowerState,
    PowerStateSchema,
} from '../schemas.ts';

// ------------------------------------------------------------------ Playwright structural interfaces
export interface PwLocator {
    waitFor: (options?: { state?: string; timeout?: number }) => Promise<void>;
    click: (options?: { timeout?: number }) => Promise<void>;
    count: () => Promise<number>;
    first: () => PwLocator;
    or: (other: PwLocator) => PwLocator;
}

export interface PwRequest {
    failure: () => { errorText?: string } | null;
    url: () => string;
}

export interface PwCdpSession {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}

export interface PwPage {
    goto: (url: string, options?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
    locator: (selector: string) => PwLocator;
    getByRole: (role: string, options?: { name?: string }) => PwLocator;
    getByText: (text: string) => PwLocator;
    evaluate: (expression: string) => Promise<unknown>;
    waitForFunction: (
        expression: string,
        arg?: unknown,
        options?: { timeout?: number; polling?: number },
    ) => Promise<unknown>;
    waitForTimeout: (ms: number) => Promise<void>;
    screenshot: (options: { path: string }) => Promise<unknown>;
}

export interface PwContext {
    pages: () => PwPage[];
    newPage: () => Promise<PwPage>;
    addInitScript: (script: string) => Promise<void>;
    newCDPSession: (page: PwPage) => Promise<PwCdpSession>;
    on: (event: 'requestfailed', listener: (req: PwRequest) => void) => void;
    close: () => Promise<void>;
}

export interface PwChromium {
    executablePath: () => string;
    launchPersistentContext: (userDataDir: string, options?: Record<string, unknown>) => Promise<PwContext>;
}

export interface PwElectronApp {
    firstWindow: (options?: { timeout?: number }) => Promise<PwPage>;
    close: () => Promise<void>;
}

export interface PwElectron {
    launch: (options: Record<string, unknown>) => Promise<PwElectronApp>;
}

export interface PlaywrightModule {
    chromium: PwChromium;
    _electron: PwElectron;
}

const isPwChromium = (v: unknown): v is PwChromium =>
    typeof v === 'object' &&
    v !== null &&
    'executablePath' in v &&
    typeof v.executablePath === 'function' &&
    'launchPersistentContext' in v &&
    typeof v.launchPersistentContext === 'function';

const isPwElectron = (v: unknown): v is PwElectron =>
    typeof v === 'object' && v !== null && 'launch' in v && typeof v.launch === 'function';

const isPlaywrightModule = (v: unknown): v is PlaywrightModule =>
    typeof v === 'object' &&
    v !== null &&
    'chromium' in v &&
    isPwChromium(v.chromium) &&
    '_electron' in v &&
    isPwElectron(v._electron);

// ------------------------------------------------------------------ suite-perf-ab rig bridge
export const SeparationSchema = z.enum(['B lower', 'B higher', 'overlap']);
export type Separation = z.infer<typeof SeparationSchema>;

export interface RigLib {
    playwright: (repo: string) => Promise<PlaywrightModule>;
    powerState: () => PowerState;
    writeJsonAtomic: (file: string, obj: unknown) => void;
    median: (values: readonly number[]) => number | null;
    permutationP: (a: readonly number[], b: readonly number[]) => number | null;
    separated: (a: readonly number[], b: readonly number[]) => Separation | null;
    called: (d: { separated: string | null; p: number | null }) => boolean;
    LANDED_PCT: readonly [number, number];
}

const RawRigSchema = z.object({
    playwright: z.custom<(repo: string) => Promise<unknown>>(v => typeof v === 'function'),
    powerState: z.custom<() => unknown>(v => typeof v === 'function'),
    writeJsonAtomic: z.custom<(file: string, obj: unknown) => void>(v => typeof v === 'function'),
    median: z.custom<(values: readonly number[]) => number | null>(v => typeof v === 'function'),
    permutationP: z.custom<(a: readonly number[], b: readonly number[]) => number | null>(v => typeof v === 'function'),
    separated: z.custom<(a: readonly number[], b: readonly number[]) => unknown>(v => typeof v === 'function'),
    called: z.custom<(d: { separated: string | null; p: number | null }) => boolean>(v => typeof v === 'function'),
    LANDED_PCT: z.tuple([z.number(), z.number()]),
});

// import.meta.url is this file's real path, so the sibling skill is found however this one was reached
export const RIG = fileURLToPath(new URL('../../../suite-perf-ab/rig', import.meta.url));
const rigLibFile = fs.existsSync(path.join(RIG, 'lib.ts')) ? path.join(RIG, 'lib.ts') : path.join(RIG, 'lib.mjs');
if (!fs.existsSync(rigLibFile)) {
    console.error(`the suite-perf-ab rig is missing (${RIG}): the loading part uses its power gate and statistics`);
    process.exit(2);
}
const rawRigModule: unknown = await import(pathToFileURL(rigLibFile).href);
const parsedRig = RawRigSchema.safeParse(rawRigModule);
if (!parsedRig.success) {
    console.error(`invalid suite-perf-ab rig (${rigLibFile}): ${formatZodError(parsedRig.error)}`);
    process.exit(2);
}
const rawRig = parsedRig.data;

export const rig: RigLib = {
    playwright: async (repo: string): Promise<PlaywrightModule> => {
        const pw = await rawRig.playwright(repo);
        if (!isPlaywrightModule(pw))
            throw new Error(`playwright-core from ${repo} lacks chromium or _electron exports`);

        return pw;
    },
    powerState: (): PowerState => PowerStateSchema.parse(rawRig.powerState()),
    writeJsonAtomic: rawRig.writeJsonAtomic,
    median: rawRig.median,
    permutationP: rawRig.permutationP,
    separated: (a: readonly number[], b: readonly number[]): Separation | null => {
        const s = rawRig.separated(a, b);
        if (s === null) return null;

        return SeparationSchema.parse(s);
    },
    called: rawRig.called,
    LANDED_PCT: rawRig.LANDED_PCT,
};
export { locks };

export const log = (...a: unknown[]): void => console.log(new Date().toTimeString().slice(0, 8), ...a);

// ------------------------------------------------------------------ flags
export interface CliOptionSpec {
    type?: 'string' | 'boolean';
    default?: string | boolean;
    number?: boolean;
    required?: boolean;
}

const toCamel = (k: string): string => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * Strict flags: every option is declared with its exact spelling and read back under a camelCase
 * key derived from it; an undeclared flag aborts. The rig's parseArgs camel-cases silently, so a
 * script reading `args['inject-ms']` got undefined and measured a control with nothing injected.
 * Here a flag is either declared (and found) or the run refuses to start.
 */
export const cli = <S extends z.ZodType>(
    options: Record<string, CliOptionSpec>,
    schema: S,
    usage: string,
): z.infer<S> => {
    const declared: Record<string, { type: 'string' | 'boolean'; default?: string | boolean }> = {
        help: { type: 'boolean' },
    };
    for (const [k, v] of Object.entries(options)) {
        declared[k] = {
            type: v.type ?? 'string',
            ...(v.default !== undefined ? { default: v.default } : {}),
        };
    }
    let values: Record<string, string | boolean | (string | boolean)[] | undefined>;
    try {
        ({ values } = parseArgs({
            args: process.argv.slice(2),
            options: declared,
            strict: true,
            allowPositionals: false,
        }));
    } catch (e) {
        console.error(`${errorMessage(e)}\n\n${usage}`);
        process.exit(2);
    }
    if (values.help) {
        console.log(usage);
        process.exit(0);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) {
        if (k === 'help' || v === undefined) continue;
        out[toCamel(k)] = v;
    }
    for (const [k, spec] of Object.entries(options)) {
        const key = toCamel(k);
        if (spec.number && out[key] !== undefined) {
            const raw = out[key];
            const n = Number(raw);
            if (!Number.isFinite(n)) {
                console.error(
                    `--${k} must be a number, not ${typeof raw === 'string' ? raw : JSON.stringify(raw)}\n\n${usage}`,
                );
                process.exit(2);
            }
            out[key] = n;
        }
        if (spec.required && out[key] === undefined) {
            console.error(`--${k} is required\n\n${usage}`);
            process.exit(2);
        }
    }
    // the run's uses, for a session's share of the shared homes (shared/cleanup.ts --session)
    if (typeof out.out === 'string') noteUse(path.resolve(out.out));
    const parsed = schema.safeParse(out);
    if (!parsed.success) {
        console.error(`${formatZodError(parsed.error)}\n\n${usage}`);
        process.exit(2);
    }

    return parsed.data;
};

// ------------------------------------------------------------------ sides
export const loadDir = (out: string): string => path.join(path.resolve(out), 'load');

export interface WebSide {
    label: string;
    name: string;
    sha: string;
    summary: BundleSummary;
    buildDir: string;
    brDir: string;
}

/**
 * A side of the loading A/B: the release-profile web build ab.sh --load kept for <label>, its
 * build-one.ts summary (chunks, boot set, page map) and the commit it must carry.
 */
export const sideOf = (out: string, label: string, { allowPreview = false } = {}): WebSide => {
    const base = path.resolve(out);
    const name = label.endsWith('-release') ? label : `${label}-release`;
    const summaryFile = path.join(base, `${name}-web.json`);
    const buildDir = path.join(base, `${name}-web-build`);
    if (!fs.existsSync(summaryFile) || !fs.existsSync(path.join(buildDir, 'index.html'))) {
        throw new Error(
            `no kept release web build for "${label}" in ${base} (${path.basename(summaryFile)} + ${path.basename(buildDir)}/) — run ab.sh with --load`,
        );
    }
    const summary = readJsonFile(BundleSummarySchema, summaryFile);
    if (summary.profile !== 'release' && !allowPreview) {
        throw new Error(
            `${name} is a ${summary.profile ?? 'preview'} build: it runs redux-logger on every dispatch and talks to develop endpoints, so its boot is not what users get`,
        );
    }

    return { label, name, sha: summary.revision, summary, buildDir, brDir: path.join(loadDir(base), 'brcache', name) };
};

/** Which builds' JS carries a commit (first 10 hex): the per-session proof of which side is served. */
export const commitProof = (buildDir: string, own: string, other?: string): CommitProof => {
    const js = path.join(buildDir, 'js');
    const files = fs.readdirSync(js).filter(f => f.endsWith('.js'));
    const count = (needle: string): number =>
        files.filter(f => fs.readFileSync(path.join(js, f), 'utf8').includes(needle)).length;

    return { own: count(own.slice(0, 10)), other: other ? count(other.slice(0, 10)) : 0 };
};

// ------------------------------------------------------------------ page specs
const TESTID = /"data-testid":"([^"\\]+)"/g;
const testidsIn = (files: readonly string[]): Set<string> => {
    const out = new Set<string>();
    for (const f of files) {
        if (!fs.existsSync(f)) continue;
        for (const m of fs.readFileSync(f, 'utf8').matchAll(TESTID)) {
            if (m[1]) out.add(m[1]);
        }
    }

    return out;
};

export interface PageSpec {
    route: string;
    routeName: string | null;
    page: string | null;
    group: string;
    chunkIds: string[];
    chunkNames: Record<string, string | null>;
    chunkFiles: string[];
    pageChunk: string;
    pageFiles: string[];
    content: string;
    testids: string[];
    testidsTotal: number;
}

/**
 * What a route loads and when it counts as shown, from the side's own build:
 *   route → page (the route table the build bundled; a nested route renders its parent's page; an
 *   unknown page falls back to suite-index like AppRouter) → the lazy chunk group that page imports
 *   → its chunks outside the boot set and its page chunk (the one named after the group, holding the
 *   page module). The page counts as shown when the first element whose data-testid only that page
 *   chunk defines (no boot file has it) is in the DOM, unless --content names a testid.
 */
export const pageSpec = (
    side: WebSide,
    { route = '/', content = 'auto', group = null }: { route?: string; content?: string; group?: string | null } = {},
): PageSpec => {
    const s = side.summary;
    const pm = s.pageMap;
    if (!pm)
        throw new Error(
            `${side.name}: the summary has no page map (written before build-one.ts recorded one) — rebuild with ab.sh --load`,
        );
    const boot = new Set(s.chunks.filter(c => c.inBoot).map(c => c.id));
    const byId = new Map(s.chunks.map(c => [c.id, c]));
    let page: string | null = null;
    let groupName: string | null | undefined = group;
    let routeName: string | null = null;
    if (!groupName) {
        if (!pm.routes)
            throw new Error(
                `${side.name}: no route table in the build (${String(pm.routesError)}); pass --group=<webpackChunkName>`,
            );
        const clean = route.length > 1 ? route.replace(/\/$/, '') : route;
        const r = pm.routes.find(x => x.pattern === clean);
        if (!r)
            throw new Error(
                `${side.name}: no route has the pattern ${clean} (an unknown URL renders the error page, not a lazy page)`,
            );
        routeName = r.name;
        const has = (n: string | null | undefined): n is string =>
            typeof n === 'string' && n.length > 0 && Object.prototype.hasOwnProperty.call(pm.pages, n);
        page = has(r.name)
            ? r.name
            : r.nested
              ? (pm.routes.find(p => p.hasNested && r.pattern.startsWith(`${p.pattern}/`))?.name ?? null)
              : null;
        if (!has(page)) page = 'suite-index';
        groupName = pm.pages[page];
        if (!groupName)
            throw new Error(`${side.name}: page ${page} has no lazy chunk group in ${pm.mapModule ?? 'the page map'}`);
    }
    const g = pm.groups.find(x => x.name === groupName);
    if (!g) throw new Error(`${side.name}: no async chunk group named ${groupName}`);
    const chunkIds = g.chunks.filter(id => !boot.has(id));
    if (!chunkIds.length)
        throw new Error(
            `${side.name}: every chunk of ${groupName} is in the boot set — nothing loads lazily for ${route}`,
        );
    const bySize = [...chunkIds].sort((a, b) => (byId.get(b)?.raw ?? 0) - (byId.get(a)?.raw ?? 0));
    const largest = bySize[0];
    if (!largest) throw new Error(`${side.name}: no non-boot chunks in ${groupName}`);
    const pageChunk = g.pageChunk && !boot.has(g.pageChunk) ? g.pageChunk : largest;
    const filesOf = (ids: readonly string[]): string[] => ids.flatMap(id => byId.get(id)?.files ?? []);
    const chunkFiles = filesOf(chunkIds);
    const pageFiles = filesOf([pageChunk]);
    let testids: string[];
    if (content && content !== 'auto') testids = [content];
    else {
        const bootIds = testidsIn(s.boot.files.map(f => path.join(side.buildDir, f)));
        testids = [...testidsIn(pageFiles.map(f => path.join(side.buildDir, f)))].filter(t => !bootIds.has(t)).sort();
        if (!testids.length)
            throw new Error(
                `${side.name}: page chunk ${pageChunk} defines no data-testid of its own; pass --content=<testid>`,
            );
    }
    const names = Object.fromEntries(
        chunkIds.map(id => [id, byId.get(id)?.name || (byId.get(id)?.groups ?? []).join('+') || null]),
    );

    return {
        route,
        routeName,
        page,
        group: groupName,
        chunkIds,
        chunkNames: names,
        chunkFiles,
        pageChunk,
        pageFiles,
        content: content && content !== 'auto' ? content : 'auto',
        testids,
        testidsTotal: testids.length,
    };
};

// ------------------------------------------------------------------ server
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.map': 'application/json',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
};
const COMPRESS = new Set(['.html', '.js', '.css', '.json', '.svg', '.md', '.txt', '.wasm', '.ttf', '.otf']);

export interface LoadServer {
    server: http.Server;
    served: { requests: number; bytes: number; injected: number };
    precompress: () => { files: number; ms: number };
    setInject: (ms: number) => void;
    listen: (port: number) => Promise<void>;
    close: () => Promise<void>;
}

/**
 * A real HTTP/1.1 server for one side's build, so the browser's own cache, connection limits and
 * CDP throttling apply (a Playwright route.fulfill turns the HTTP cache off and never touches the
 * network stack, so throttling misses it). Production's cache headers (index.html 1 h, assets 4 h),
 * brotli q11 cached on disk. `mode: 'no-store'` (profile prep) sends no-store and no compression.
 * setInject(ms) holds every response for the inject files that long (the positive control).
 */
export const createServer = ({
    root,
    brDir,
    injectFiles = [],
    mode = 'production',
}: {
    root: string;
    brDir: string;
    injectFiles?: readonly string[];
    mode?: 'production' | 'no-store';
}): LoadServer => {
    const resolvedRoot = path.resolve(root);
    const brMem = new Map<string, Buffer>();
    const brotli = (rel: string, file: string): Buffer => {
        const mem = brMem.get(rel);
        if (mem) return mem;
        const cached = path.join(brDir, `${rel}.br`);
        let buf: Buffer;
        if (fs.existsSync(cached) && fs.statSync(cached).mtimeMs >= fs.statSync(file).mtimeMs)
            buf = fs.readFileSync(cached);
        else {
            buf = zlib.brotliCompressSync(fs.readFileSync(file), {
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
            });
            fs.mkdirSync(path.dirname(cached), { recursive: true });
            fs.writeFileSync(cached, buf);
        }
        brMem.set(rel, buf);

        return buf;
    };
    const resolveFile = (urlPath: string): { rel: string; file: string } | null => {
        let rel = decodeURIComponent((urlPath.split('?')[0] ?? '').split('#')[0] ?? '').replace(/^\/+/, '');
        if (rel === '' || rel.endsWith('/')) rel += 'index.html';
        let file = path.join(resolvedRoot, rel);
        if (!file.startsWith(resolvedRoot)) return null;
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
            rel = path.join(rel, 'index.html');
            file = path.join(resolvedRoot, rel);
        }
        // the SPA fallback: an extensionless path is a route
        if (!fs.existsSync(file) && !path.extname(rel)) {
            rel = 'index.html';
            file = path.join(resolvedRoot, rel);
        }

        return fs.existsSync(file) ? { rel, file } : null;
    };
    const inject = new Set(injectFiles);
    let injectMs = 0;
    const served = { requests: 0, bytes: 0, injected: 0 };
    const server = http.createServer((req, res) => {
        const url = req.url ?? '/';
        if (url.startsWith('/__blank')) {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
            res.end('<!doctype html><title>blank</title>');

            return;
        }
        const hit = resolveFile(url);
        if (!hit) {
            res.writeHead(404, { 'cache-control': 'no-store' });
            res.end('not found');

            return;
        }
        const ext = path.extname(hit.file);
        const headers: http.OutgoingHttpHeaders = { 'content-type': TYPES[ext] ?? 'application/octet-stream' };
        let body: Buffer;
        if (mode === 'no-store') {
            headers['cache-control'] = 'no-store';
            body = fs.readFileSync(hit.file);
        } else {
            headers['cache-control'] = ext === '.html' ? 'public, max-age=3600' : 'public, max-age=14400';
            headers.vary = 'accept-encoding';
            const rawAe = req.headers['accept-encoding'];
            const ae = Array.isArray(rawAe) ? rawAe.join(',') : (rawAe ?? '');
            if (COMPRESS.has(ext) && /\bbr\b/.test(ae)) {
                body = brotli(hit.rel, hit.file);
                headers['content-encoding'] = 'br';
            } else body = fs.readFileSync(hit.file);
        }
        headers['content-length'] = body.length;
        served.requests += 1;
        served.bytes += body.length;
        const send = (): void => {
            res.writeHead(200, headers);
            res.end(req.method === 'HEAD' ? undefined : body);
        };
        if (injectMs > 0 && inject.has(hit.rel)) {
            served.injected += 1;
            setTimeout(send, injectMs);
        } else send();
    });
    /** Compress every file before timing anything (and keep it on disk for the next session). */
    const precompress = (): { files: number; ms: number } => {
        const t0 = Date.now();
        let n = 0;
        const walk = (dir: string): void => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const f = path.join(dir, e.name);
                if (e.isDirectory()) walk(f);
                else if (COMPRESS.has(path.extname(e.name)) && !e.name.endsWith('.map')) {
                    brotli(path.relative(resolvedRoot, f), f);
                    n += 1;
                }
            }
        };
        walk(resolvedRoot);

        return { files: n, ms: Date.now() - t0 };
    };

    return {
        server,
        served,
        precompress,
        setInject: (ms: number): void => {
            injectMs = ms;
        },
        listen: (port: number): Promise<void> =>
            new Promise((resolve, reject) => {
                server.once('error', (e: unknown) =>
                    reject(
                        errorCode(e) === 'EADDRINUSE'
                            ? new Error(
                                  `port ${port} is taken (a Suite dev server? another load session or prep?): free it rather than moving — http://localhost:8000 is the only local origin earn.trezor.io accepts`,
                              )
                            : e instanceof Error
                              ? e
                              : new Error(errorMessage(e)),
                    ),
                );
                server.listen(port, '127.0.0.1', () => resolve());
            }),
        close: (): Promise<void> => new Promise(resolve => server.close(() => resolve())),
    };
};

// ------------------------------------------------------------------ browser
/**
 * The page origin. earn.trezor.io answers CORS only for https://suite.trezor.io, *.sldev.cz and
 * http://localhost:8000: on any other local origin (the old http://suite.localhost:8790) 32 staking
 * requests fail on every boot. A profile belongs to the origin it was prepared on.
 */
export const ORIGIN_HOST = 'localhost';
export const ORIGIN_PORT = 8000;
export const originOf = (port = ORIGIN_PORT, host = ORIGIN_HOST): string => `http://${host}:${port}`;

/** The checkout whose playwright-core (and its Chromium) drives the boots. */
export const repoFor = (explicit?: string): string => {
    const candidates: string[] = [];
    if (explicit) candidates.push(path.resolve(explicit));
    if (process.env.SUITE_REPO) candidates.push(process.env.SUITE_REPO);
    try {
        const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        candidates.push(top);
        const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        candidates.push(path.dirname(common));
    } catch {
        // not inside a checkout
    }
    const hit = candidates.find(c => fs.existsSync(path.join(c, 'node_modules', 'playwright-core', 'package.json')));
    if (!hit)
        throw new Error(
            `no trezor-suite checkout with node_modules/playwright-core (tried ${candidates.join(', ') || 'nothing'}); pass --repo`,
        );

    return hit;
};

export interface ChromiumInfo {
    chromium: PwChromium;
    executable: string;
    version: string;
    userAgent: string;
}

export const chromiumOf = async (repo: string): Promise<ChromiumInfo> => {
    const { chromium } = await rig.playwright(repo);
    const executable = chromium.executablePath();
    const version =
        execFileSync(executable, ['--version'], { encoding: 'utf8' }).match(
            /(\d+)\.\d+\.\d+\.\d+|(\d+)\.\d+\.\d+/,
        )?.[0] ?? '';
    const major = version.split('.')[0] || '151';
    const userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

    return { chromium, executable, version, userAgent };
};

/** Where Suite web looks for Trezor Bridge (packages/transport-common/src/transports/bridge.ts). */
export const BRIDGE = '127.0.0.1:21328';

/**
 * Chromium flags. `localhost` is pinned to 127.0.0.1, where the server listens (Chromium tries ::1
 * first otherwise: ~20 ms on a new connection).
 *
 * `bridge: false` (every boot without --device) sends the page's Bridge calls to a closed port:
 * connection refused in 1 ms, what a machine without Trezor Bridge answers, so Suite starts WebUSB
 * with no device. Never boot against a reachable Bridge whose emulator is stopped: its /enumerate
 * answers after 4 s (the ping timeout of the emulator's UDP transport, not USB behaviour), and the
 * loading screen waits for the first transport event, so every boot's spinner lasts ~4.5 s instead
 * of ~1.1 s. `bridge: true` is for a boot with the emulator connected (ensureDevice first).
 */
export const launchArgs = ({ bridge = false } = {}): string[] => [
    '--disable-features=LocalNetworkAccessChecks',
    `--host-resolver-rules=${['MAP *.sentry.io ~NOTFOUND', 'MAP localhost 127.0.0.1', ...(bridge ? [] : [`MAP ${BRIDGE} 127.0.0.1:1`])].join(', ')}`,
    '--enable-precise-memory-info',
];
/** The flags with the Bridge reachable, for scripts that manage the emulator themselves. */
export const LAUNCH_ARGS: readonly string[] = launchArgs({ bridge: true });

const EmulatorFeaturesSchema = z.object({
    device_id: z.string().min(1),
    initialized: z.exactOptional(z.boolean()),
    internal_model: z.exactOptional(z.string().nullable()),
    model: z.exactOptional(z.string().nullable()),
    major_version: z.exactOptional(z.number()),
    minor_version: z.exactOptional(z.number()),
    patch_version: z.exactOptional(z.number()),
});

/**
 * For a boot with a device: the emulator answering as the device the profile remembers, and the
 * Bridge enumerating it at once. Hold the rig's `emulator` lock around it and the boots. A stopped
 * emulator is started without a wipe (its storage, so its device id, survives); a different device
 * id means it was wiped since the prep, and the remembered wallet is not this device's.
 */
export const ensureDevice = async ({
    deviceId = null,
    model = 'T3T1',
    version = '2-latest',
}: {
    deviceId?: string | null;
    model?: string;
    version?: string;
} = {}): Promise<EmulatorMeta> => {
    const c = await tenvConnect();
    try {
        const features = async (): Promise<z.infer<typeof EmulatorFeaturesSchema> | null> => {
            const raw = await c.request('emulator-get-features', {}, 30000).catch(() => null);
            const parsed = EmulatorFeaturesSchema.safeParse(raw);

            return parsed.success ? parsed.data : null;
        };
        let f = await features();
        let started = false;
        if (!f) {
            await c.request('emulator-start', { model, version, wipe: false });
            started = true;
            f = await features();
        }
        if (!f)
            throw new Error(
                'the emulator does not answer after a start without wipe (tenv.mjs up; prep.ts --device seeds it)',
            );
        if (deviceId && f.device_id !== deviceId)
            throw new Error(
                `the emulator is device ${f.device_id}, the profile remembers ${deviceId}: it was wiped since the prep — prepare the profile again (prep.ts --device)`,
            );
        const enumerate = async (): Promise<{ devices: number; ms: number }> => {
            const t0 = Date.now();
            const r = await fetch(`http://${BRIDGE}/enumerate`, {
                method: 'POST',
                headers: { Origin: originOf() },
                signal: AbortSignal.timeout(10000),
            });
            const list = z.array(z.unknown()).parse(await r.json());

            return { devices: list.length, ms: Date.now() - t0 };
        };
        let e = await enumerate().catch(() => null);
        if (!e) {
            await c.request('bridge-start', { version: 'node-bridge' });
            e = await enumerate();
        }
        if (e.devices !== 1 || e.ms > 1000)
            throw new Error(
                `the Bridge enumerates ${e.devices} devices in ${e.ms} ms (one, at once, is expected): boots against it would time the Bridge, not Suite`,
            );
        const resolvedModel = f.internal_model ?? f.model;

        return {
            deviceId: f.device_id,
            ...(f.initialized !== undefined ? { initialized: f.initialized } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
            fw: [f.major_version, f.minor_version, f.patch_version].join('.'),
            started,
            enumerateMs: e.ms,
        };
    } finally {
        c.close();
    }
};

export const contextOptions = (userAgent: string): Record<string, unknown> => ({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    locale: 'en-US',
    colorScheme: 'light',
    userAgent,
});

/** Chrome DevTools' "Fast 4G" preset. */
export const NET = {
    fast4g: {
        offline: false,
        latency: 165,
        downloadThroughput: 1012500,
        uploadThroughput: 168750,
        connectionType: 'cellular4g',
    },
} as const;
export type NetPreset = keyof typeof NET;

/**
 * Installed before any app script: a MutationObserver timestamps @suite/loading (InitialLoading)
 * intervals, @suite/bundle-loader intervals with its opacity every frame (it fades in, so "shown"
 * and "visible" differ), and the first element of the page's own testids; a fixed busy loop
 * calibrates the core the boot ran on; long tasks are buffered.
 */
export const initScript = (testids: readonly string[]): string => `(() => {
  if (location.pathname.startsWith('/__blank')) return;
  const now = () => performance.now();
  const T = window.__bootAB = { loading: [], bundle: [], content: null, contentTestid: null, contentFrame: null, longtasks: [], calibMs: null, bundleOpacity: [] };
  const c0 = now(); let x = 0; for (let i = 0; i < 3e6; i++) x = (x + i * 7) % 1000003; T.calibMs = now() - c0; T.calibX = x;
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) T.longtasks.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); } catch (e) {}
  const SEL_L = '[data-testid="@suite/loading"]', SEL_B = '[data-testid="@suite/bundle-loader"]';
  const PAGE = new Set(${JSON.stringify(testids)});
  // the page's testids: only added or re-tagged subtrees are searched, one attribute selector each
  const findPage = roots => {
    for (const r of roots) {
      if (!r || r.nodeType !== 1) continue;
      const own = r.getAttribute('data-testid');
      if (own && PAGE.has(own)) return own;
      for (const el of r.querySelectorAll('[data-testid]')) {
        const id = el.getAttribute('data-testid');
        if (PAGE.has(id)) return id;
      }
    }
    return null;
  };
  let onL = false, onB = false;
  const check = records => {
    const t = now();
    const l = !!document.querySelector(SEL_L);
    if (l && !onL) { T.loading.push([t, null]); onL = true; }
    else if (!l && onL) { T.loading[T.loading.length - 1][1] = t; onL = false; }
    const b = !!document.querySelector(SEL_B);
    if (b && !onB) {
      T.bundle.push([t, null]); onB = true;
      const sample = () => {
        const el = document.querySelector(SEL_B);
        if (!el) return;
        if (T.bundleOpacity.length < 400) T.bundleOpacity.push([now(), +getComputedStyle(el).opacity]);
        requestAnimationFrame(sample);
      };
      sample();
    }
    else if (!b && onB) { T.bundle[T.bundle.length - 1][1] = t; onB = false; }
    if (T.content === null) {
      const roots = records ? records.flatMap(m => (m.type === 'attributes' ? [m.target] : [...m.addedNodes])) : [document.documentElement];
      const id = findPage(roots);
      if (id) {
        T.content = t;
        T.contentTestid = id;
        requestAnimationFrame(() => { T.contentFrame = now(); });
      }
    }
  };
  // the final read closes open intervals; a page that never showed stays null
  T.check = () => check([]);
  new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid'] });
})();`;

/** Directories a boot's profile copy loses, so the HTTP and code caches start cold. */
export const CACHE_DIRS: readonly string[] = [
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
];
export const clearCaches = (dir: string): void => {
    for (const d of CACHE_DIRS) fs.rmSync(path.join(dir, 'Default', d), { recursive: true, force: true });
    fs.rmSync(path.join(dir, 'Default', 'Service Worker', 'CacheStorage'), { recursive: true, force: true });
};

/**
 * The payload `@wallet-settings/change-networks` takes in a build: `{ enabledNetworks,
 * supportedNetworks }`, or the bare symbol list that builds of mid-2026 took. Read from the bundle,
 * where the action creator keeps its property names right after the type string.
 */
export const changeNetworksPayload = (
    jsDir: string,
    symbols: readonly string[],
): { enabledNetworks: readonly string[]; supportedNetworks: readonly string[] } | readonly string[] => {
    const objectForm = fs
        .readdirSync(jsDir)
        .filter(f => f.endsWith('.js'))
        .some(f => /change-networks["'`].{0,200}supportedNetworks/.test(fs.readFileSync(path.join(jsDir, f), 'utf8')));

    return objectForm ? { enabledNetworks: symbols, supportedNetworks: symbols } : symbols;
};

export const profileDir = (out: string, profile: string): string =>
    profile.includes('/') ? path.resolve(profile) : path.join(loadDir(out), 'profiles', profile);

/**
 * The profile a side boots from: `<profile>.<label>` when prep made one for that side
 * (`prep.ts --label new --name wallet.new`), else the shared `<profile>`. Sides whose storage
 * schema differs need their own, or one of them migrates the other's database in every boot.
 */
export const sideProfileDir = (out: string, profile: string, label: string): string => {
    if (profile.includes('/')) return path.resolve(profile);
    const own = path.join(loadDir(out), 'profiles', `${profile}.${label}`);

    return fs.existsSync(own) ? own : profileDir(out, profile);
};
