#!/usr/bin/env node
/**
 * One production webpack build of a Suite app, measured from the bytes on disk.
 *
 * Usage: node build-one.ts <repoRoot> <web|desktop> <label> <outDir> <expectedSha> <babelCacheDir>
 *
 * Writes <outDir>/<label>-<platform>.json and copies the emitted chunk files (no maps) to
 * <outDir>/<label>-<platform>-js/ for forensics. Environment switches:
 *   ALLOW_DIRTY=1        build the uncommitted working tree (it must not change during the build)
 *   NO_REACT_COMPILER=1  same tree with the React Compiler switched off (a same-revision control)
 *   ALLOW_STALE_DEPS=1   measure even if node_modules does not match this revision's yarn.lock
 *   CODESIGN=1           IS_CODESIGN_BUILD=true, the release profile users get: no redux-logger,
 *                        production endpoints. Default: unset, the preview profile CI previews use
 *   KEEP_BUILD=1         also keep the whole build dir as <outDir>/<label>-<platform>-build/
 *                        (copy-on-write), for the loading-speed part (scripts/load) to serve
 *   DRY_RUN=1            load and patch the config, print it, and exit without building
 *
 * Web summaries also carry the page map the loading part reads: the named async chunk groups with
 * their origins, the route table the build bundled and which lazy group renders which page.
 *
 * Driven programmatically because the app configs are TypeScript with `export default`, and
 * because extra CLI arguments have been silently dropped by the nested yarn script chain before.
 * The config object is the one webpack-cli would load; it sets `mode: 'production'` itself.
 */
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { z } from 'zod';

import { errorMessage } from '../../../shared/errors.ts';
import { tryReadJsonFile } from '../../../shared/parse.ts';
import { type PackageVersion, findStale } from './deps.ts';
import {
    type BuildProfile,
    type BuildProofs,
    type BuildVariant,
    type BundleSummary,
    type ChunkRecord,
    type PageMap,
    type PageMapGroup,
    type Platform,
    PlatformSchema,
    type RouteEntry,
    type SizeCount,
} from './schemas.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

interface WebpackLoc {
    start?: { line: number; column?: number };
}
interface WebpackDep {
    request?: string;
}
interface WebpackSource {
    source?: () => unknown;
}
interface WebpackMod {
    resource?: string;
    rootModule?: WebpackMod;
    modules?: Iterable<WebpackMod>;
    dependencies?: (WebpackDep | null | undefined)[];
    size?: () => number;
    originalSource?: () => WebpackSource | null | undefined;
    constructor: { name: string };
}
interface WebpackGroupOrigin {
    module?: WebpackMod | null;
    request?: string;
    loc?: WebpackLoc | null;
}
interface WebpackChunk {
    id: string | number | null;
    name?: string | null;
    files: Iterable<string>;
    groupsIterable: Iterable<WebpackChunkGroup>;
    canBeInitial: () => boolean;
}
interface WebpackChunkGroup {
    name?: string | null;
    chunks: WebpackChunk[];
    origins?: WebpackGroupOrigin[];
    isInitial: () => boolean;
    getFiles: () => Iterable<string>;
}
interface WebpackCompilation {
    options: {
        mode?: string;
        devtool?: string | boolean;
        optimization?: { minimize?: boolean };
    };
    warnings: unknown[];
    entrypoints: Map<string, { getFiles: () => Iterable<string> }>;
    namedChunkGroups: Map<string, { getFiles: () => Iterable<string> }>;
    chunks: Iterable<WebpackChunk>;
    chunkGroups: Iterable<WebpackChunkGroup>;
    chunkGraph: {
        getChunkModulesIterable: (chunk: WebpackChunk) => Iterable<WebpackMod>;
    };
}
interface WebpackStats {
    hasErrors: () => boolean;
    toString: (opts: { all: boolean; errors: boolean }) => string;
    compilation: WebpackCompilation;
}
interface WebpackCompiler {
    run: (cb: (err: Error | null | undefined, stats: WebpackStats | undefined) => void) => void;
    close: (cb: (err: Error | null | undefined) => void) => void;
}
interface WebpackConfig {
    mode?: string;
    devtool?: string | boolean;
    output: { path: string };
    entry?: Record<string, unknown>;
    module: { rules?: unknown[] };
    plugins: unknown[];
}
interface WebpackFn {
    (config: WebpackConfig): WebpackCompiler;
    ProgressPlugin: abstract new (...args: never[]) => unknown;
}

const isWebpackFn = (v: unknown): v is WebpackFn =>
    typeof v === 'function' && 'ProgressPlugin' in v && typeof v.ProgressPlugin === 'function';
const isWebpackConfig = (v: unknown): v is WebpackConfig =>
    isRecord(v) &&
    isRecord(v.output) &&
    typeof v.output.path === 'string' &&
    isRecord(v.module) &&
    Array.isArray(v.plugins);

const PackageNameVersionSchema = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
});

const RawRouteSchema = z.object({
    name: z.string(),
    pattern: z.string(),
    isNestedRoute: z.exactOptional(z.boolean()),
    hasNestedRoutes: z.exactOptional(z.boolean()),
});
const RouteModuleSchema = z.object({
    routes: z.array(RawRouteSchema),
});

const [, , repoRoot, platformArg, label, outDir, expectedSha, babelCacheDir] = process.argv;
const parsedPlatform = PlatformSchema.safeParse(platformArg);
if (!repoRoot || !parsedPlatform.success || !label || !outDir || !expectedSha || !babelCacheDir) {
    console.error('usage: build-one.ts <repoRoot> <web|desktop> <label> <outDir> <expectedSha> <babelCacheDir>');
    process.exit(2);
}
const platform: Platform = parsedPlatform.data;

function fail(message: string): never {
    console.error(`FATAL ${message}`);
    process.exit(1);
}

const allowDirty = Boolean(process.env.ALLOW_DIRTY);
const variant: BuildVariant = process.env.NO_REACT_COMPILER ? 'no-react-compiler' : 'as-configured';
const profile: BuildProfile = process.env.CODESIGN ? 'release' : 'preview';
const keepBuild = Boolean(process.env.KEEP_BUILD);

const git = (args: string): string =>
    execSync(`git ${args}`, { cwd: repoRoot, maxBuffer: 1 << 28 })
        .toString()
        .trim();
/** Identifies the uncommitted state, so a working-tree build can prove nothing moved under it. */
const worktreeState = (): string =>
    crypto
        .createHash('sha1')
        .update(git('diff HEAD --binary'))
        .update('\0')
        .update(git('ls-files --others --exclude-standard'))
        .digest('hex')
        .slice(0, 12);

// Mislabelling which revision produced which bytes silently inverts a report, so the revision is
// sampled before and after the build. A concurrent edit to a file identical in both revisions is
// carried across checkouts unseen, hence the tree-state check as well.
const worktreeAtStart = allowDirty ? worktreeState() : null;
const assertRevision = (when: string): void => {
    const head = git('rev-parse HEAD');
    if (head !== expectedSha) fail(`${when}: expected ${expectedSha.slice(0, 10)} but HEAD is ${head.slice(0, 10)}`);
    if (allowDirty) {
        if (worktreeState() !== worktreeAtStart) fail(`${when}: the working tree changed during the build`);
    } else {
        const dirty = git('status --porcelain --untracked-files=no');
        if (dirty) fail(`${when}: tracked files are modified:\n${dirty}`);
    }
};
assertRevision('before build');

// The apps moved from suite/ to suite-app/ (6a2be617947 web, bec6238e066 desktop) and a run can
// straddle the move, so the checked-out tree says where they live. webpack.config.ts is tracked, so
// a directory left behind by the other layout (ignored node_modules or build output) never matches.
const appName = platform === 'web' ? 'web-app' : 'desktop-app-renderer';
const appRoot = ['suite-app', 'suite'].find(root =>
    fs.existsSync(path.join(repoRoot, root, appName, 'webpack.config.ts')),
);
// Before f7bbb3d9f4 (2026-09-21) one `packages/suite-build/webpack.config.ts` served both apps,
// picked by PROJECT; web emitted into packages/suite-web/build, the renderer into
// packages/suite-desktop/build.
const legacyDir = path.join(repoRoot, 'packages', 'suite-build');
const isLegacyLayout = !appRoot && fs.existsSync(path.join(legacyDir, 'webpack.config.ts'));
if (!appRoot && !isLegacyLayout) {
    fail(`no ${appName}/webpack.config.ts under suite-app/ or suite/, and no packages/suite-build/webpack.config.ts`);
}
const appDir = appRoot ? path.join(repoRoot, appRoot, appName) : legacyDir;
// The renderer emits into its sibling desktop-app package, which packages it.
const buildDir = appRoot
    ? path.join(repoRoot, appRoot, platform === 'web' ? 'web-app/build' : 'desktop-app/build')
    : path.join(repoRoot, 'packages', platform === 'web' ? 'suite-web/build' : 'suite-desktop/build');

// `git.ts` shells out to `git rev-parse` and `env.ts` finds `.env.local` relative to the cwd.
process.chdir(appDir);
process.env.NODE_ENV = 'production';
// Set rather than delete: dotenv's `.env.local` pass uses override:false and would refill it, and a
// token turns on the Sentry plugin, which changes the output and uploads source maps.
process.env.SENTRY_AUTH_TOKEN = '';
for (const key of [
    'ANALYZE',
    'LAUNCH_ELECTRON',
    'ASSET_PREFIX',
    'TEST_BUILD',
    'INSTRUMENT_CODE',
    'TANSTACK_REACT_QUERY_DEV_TOOLS',
    'TRANSPORT_BROWSER_PING',
    'REDUX_LOGGER_ENABLED',
]) {
    delete process.env[key];
}
// Set, never deleted: an `.env.local` IS_CODESIGN_BUILD would otherwise refill it (override:false).
process.env.IS_CODESIGN_BUILD = profile === 'release' ? 'true' : '';
if (isLegacyLayout) {
    // What suite-build's `build:web` / `build:desktop` scripts set; the per-app configs hard-code
    // the desktop asset prefix instead.
    process.env.PROJECT = platform;
    if (platform === 'desktop') process.env.ASSET_PREFIX = '.';
}

const localRequire = createRequire(path.join(appDir, 'package.json'));
const loadCjs = (spec: string): unknown => {
    const mod: unknown = localRequire(spec);

    return mod;
};
loadCjs('tsx/cjs');
const webpackRaw = loadCjs('webpack');
if (!isWebpackFn(webpackRaw)) fail('resolved webpack module is not callable');
const webpack = webpackRaw;
const loaded = loadCjs(path.join(appDir, 'webpack.config.ts'));
const rawConfig = isRecord(loaded) && 'default' in loaded && loaded.default ? loaded.default : loaded;
if (!isWebpackConfig(rawConfig)) fail('resolved webpack config has unexpected shape');
const config = rawConfig;

if (config.mode !== 'production') fail(`resolved config mode is "${String(config.mode)}"`);
if (config.devtool !== 'source-map') fail(`resolved devtool is "${String(config.devtool)}"`);
if (path.resolve(config.output.path) !== buildDir) fail(`output.path ${config.output.path} is not ${buildDir}`);

/** Calls `visit(use)` for every loader entry in the rule tree. */
const forEachUse = (rules: unknown, visit: (use: Record<string, unknown>) => void): void => {
    if (!Array.isArray(rules)) return;
    for (const rule of rules) {
        if (!isRecord(rule)) continue;
        const uses: unknown[] = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
        for (const use of uses) if (isRecord(use)) visit(use);
        forEachUse(rule.oneOf, visit);
        forEachUse(rule.rules, visit);
    }
};

// babel-loader's cache key never sees a plugin's version, so after an install that bumps e.g.
// babel-plugin-styled-components the default cache would serve stale transforms. A private cache
// is shared by every build of one run, which all use the same dependency tree.
let babelRules = 0;
forEachUse(config.module.rules, use => {
    if (typeof use.loader === 'string' && /babel-loader/.test(use.loader)) {
        use.options = { ...(isRecord(use.options) ? use.options : {}), cacheDirectory: babelCacheDir };
        babelRules++;
    }
});
if (babelRules !== 1) fail(`expected exactly one babel-loader rule, found ${babelRules}`);

if (variant === 'no-react-compiler') {
    // Drop the override that adds the compiler, and the coverage plugin that fails a build in which
    // no configured path was compiled.
    let removedOverrides = 0;
    forEachUse(config.module.rules, use => {
        if (isRecord(use.options) && Array.isArray(use.options.overrides)) {
            const overrides: unknown[] = use.options.overrides;
            const filtered = overrides.filter(
                o =>
                    !JSON.stringify(isRecord(o) && Array.isArray(o.plugins) ? o.plugins : []).includes(
                        'babel-plugin-react-compiler',
                    ),
            );
            use.options.overrides = filtered;
            removedOverrides += overrides.length - filtered.length;
        }
    });
    const pluginsBefore = config.plugins.length;
    config.plugins = config.plugins.filter(
        p => !(isRecord(p) && typeof p.apply === 'function' && String(p.apply).includes('ReactCompilerCoverage')),
    );
    const removedPlugins = pluginsBefore - config.plugins.length;
    if (removedOverrides !== 1 || removedPlugins > 1) {
        fail(
            `cannot switch the React Compiler off: removed ${removedOverrides} babel overrides and ` +
                `${removedPlugins} coverage plugins (expected 1 and at most 1) — does this revision use it?`,
        );
    }
}

// Progress output only; it never changes emitted bytes.
config.plugins = config.plugins.filter(p => !(p instanceof webpack.ProgressPlugin));

const lockText = fs.readFileSync(path.join(repoRoot, 'yarn.lock'), 'utf8');
const readPackage = (file: string): PackageVersion | null => tryReadJsonFile(PackageNameVersionSchema, file);
const toolchain: PackageVersion[] = [
    'webpack',
    'minimizer-webpack-plugin',
    'terser-webpack-plugin',
    'terser',
    'babel-loader',
    '@babel/core',
    '@babel/preset-env',
    'babel-plugin-react-compiler',
    'babel-plugin-styled-components',
    'core-js',
]
    .map(name => {
        try {
            return readPackage(localRequire.resolve(`${name}/package.json`));
        } catch {
            return null;
        }
    })
    .filter((p): p is PackageVersion => p !== null);

// A node_modules installed for another revision builds plausible bytes for neither.
const staleToolchain = findStale(lockText, toolchain);
if (staleToolchain.length && !process.env.ALLOW_STALE_DEPS) {
    fail(
        `node_modules does not match this revision's yarn.lock: ` +
            `${staleToolchain.map(p => `${p.name}@${p.version}`).join(', ')}. ` +
            `Run \`yarn install --immutable\` (ab.sh does it after every checkout unless --no-install).`,
    );
}

if (process.env.DRY_RUN) {
    console.log(
        JSON.stringify(
            {
                platform,
                variant,
                mode: config.mode,
                devtool: config.devtool,
                babelRules,
                outputPath: config.output.path,
                entries: isRecord(config.entry) ? Object.keys(config.entry) : [],
                plugins: config.plugins.map(p => (isRecord(p) ? p.constructor.name : String(p))),
                toolchain: Object.fromEntries(toolchain.map(p => [p.name, p.version])),
                staleToolchain,
            },
            null,
            1,
        ),
    );
    process.exit(0);
}

/** Repo-relative path; anything under node_modules collapses to `node_modules/<pkg>/<rest>`. */
const normalisePath = (resource: string | undefined): string | null => {
    if (!resource) return null;
    const clean = resource.split('?')[0] ?? '';
    const marker = `${path.sep}node_modules${path.sep}`;
    const index = clean.lastIndexOf(marker);
    if (index >= 0)
        return `node_modules/${clean
            .slice(index + marker.length)
            .split(path.sep)
            .join('/')}`;
    const relative = path.relative(repoRoot, clean);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return `(outside)/${path.basename(clean)}`;

    return relative.split(path.sep).join('/');
};

/** The installed package directory a module file belongs to, or null for workspace source. */
const packageRootOf = (resource: string): string | null => {
    const clean = resource.split('?')[0] ?? '';
    const marker = `${path.sep}node_modules${path.sep}`;
    const index = clean.lastIndexOf(marker);
    if (index < 0) return null;
    const parts = clean.slice(index + marker.length).split(path.sep);
    const first = parts[0];
    if (!first) return null;
    const nameParts = first.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1);

    return clean.slice(0, index + marker.length) + nameParts.join(path.sep);
};

// The desktop build never cleans its output; stale chunks would mix two builds.
fs.rmSync(buildDir, { recursive: true, force: true });

const t0 = Date.now();
const compiler = webpack(config);
compiler.run((err, stats) => {
    if (err) fail(err.stack ?? String(err));
    if (!stats) fail('webpack returned no stats');
    if (stats.hasErrors()) {
        console.error(stats.toString({ all: false, errors: true }));
        fail('compilation has errors');
    }
    const buildSeconds = (Date.now() - t0) / 1000;
    const { compilation } = stats;
    const { chunkGraph } = compilation;

    // --- production proofs -----------------------------------------------------------------------
    const allFiles: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) allFiles.push(path.relative(buildDir, full).split(path.sep).join('/'));
        }
    };
    walk(buildDir);
    const proofs: BuildProofs = {
        mode: compilation.options.mode ?? null,
        minimize: Boolean(compilation.options.optimization?.minimize),
        ...(compilation.options.devtool !== undefined ? { devtool: compilation.options.devtool } : {}),
        hmrAssets: allFiles.filter(f => /hmr/i.test(f)).length,
        unhashedAppJs: allFiles.includes('js/app.js'),
        unhashedJsChunks: allFiles.filter(f => /^js\/[^/]+\.js$/.test(f) && !/\.[0-9a-f]{8}\.js$/.test(f)).length,
    };
    if (proofs.mode !== 'production' || !proofs.minimize || proofs.hmrAssets || proofs.unhashedAppJs) {
        fail(`not a production build: ${JSON.stringify(proofs)}`);
    }

    // --- sizes from disk -------------------------------------------------------------------------
    const sizes = new Map<string, { raw: number; gzip: number }>();
    const sizeOf = (file: string): { raw: number; gzip: number } => {
        const cached = sizes.get(file);
        if (cached) return cached;
        const buffer = fs.readFileSync(path.join(buildDir, file));
        const computed = { raw: buffer.length, gzip: zlib.gzipSync(buffer, { level: 9 }).length };
        sizes.set(file, computed);

        return computed;
    };
    const isJs = (file: string): boolean => file.endsWith('.js');
    const sum = (files: readonly string[]): SizeCount =>
        files.reduce<SizeCount>(
            (acc, file) => {
                const size = sizeOf(file);

                return { raw: acc.raw + size.raw, gzip: acc.gzip + size.gzip, count: acc.count + 1 };
            },
            { raw: 0, gzip: 0, count: 0 },
        );

    // Boot set: web's `main` is a shim that import()s the `app` chunk group; desktop's entry is
    // synchronous, so its initial chunks are the whole boot set. Read both from the compilation.
    const mainEntry = compilation.entrypoints.get('main');
    if (!mainEntry) fail('compilation has no "main" entrypoint');
    const entryFiles = [...mainEntry.getFiles()].filter(isJs);
    const appGroup = compilation.namedChunkGroups.get('app');
    const appFiles = appGroup ? [...appGroup.getFiles()].filter(isJs) : [];
    const bootFiles = [...new Set([...entryFiles, ...appFiles])].sort();
    const bootSet = new Set(bootFiles);

    // --- chunks + module attribution -------------------------------------------------------------
    // stats.toJson() leaves the leaves of a ConcatenatedModule nameless, which silently rolls every
    // scope-hoisted group into "(other)"; the chunk graph keeps each leaf's real resource.
    const flatten = (module: WebpackMod, out: WebpackMod[]): void => {
        const inner = module.modules ? [...module.modules] : [];
        if (inner.length) for (const m of inner) flatten(m, out);
        else out.push(module);
    };
    const importsCompilerRuntime = (module: WebpackMod): boolean =>
        (module.dependencies ?? []).some(d => d?.request === 'react/compiler-runtime');

    const chunks: ChunkRecord[] = [];
    const modules = new Map<string, { s: number; c: Set<string>; rc: boolean }>();
    const packageRoots = new Set<string>();
    let leaves = 0;
    let unnamedLeaves = 0;
    for (const chunk of compilation.chunks) {
        const files = [...chunk.files].filter(isJs).sort();
        if (!files.length) continue;
        const id = String(chunk.id);
        const groups = [...chunk.groupsIterable];
        const origins: string[] = [];
        for (const group of groups) {
            for (const origin of group.origins ?? []) {
                const from = origin.module
                    ? normalisePath(origin.module.resource ?? origin.module.rootModule?.resource)
                    : null;
                origins.push(`${from ?? '(entry)'} → ${origin.request ?? group.name ?? ''}`);
            }
        }
        const { raw, gzip } = sum(files);
        const record: ChunkRecord = {
            id,
            name: chunk.name ?? null,
            files,
            raw,
            gzip,
            initial: chunk.canBeInitial(),
            inBoot: files.some(f => bootSet.has(f)),
            groups: [...new Set(groups.map(g => g.name).filter((n): n is string => Boolean(n)))],
            origins: [...new Set(origins)].slice(0, 5),
            src: 0,
        };
        for (const module of chunkGraph.getChunkModulesIterable(chunk)) {
            const flat: WebpackMod[] = [];
            flatten(module, flat);
            for (const leaf of flat) {
                leaves++;
                if (!leaf.resource) unnamedLeaves++;
                else {
                    const root = packageRootOf(leaf.resource);
                    if (root) packageRoots.add(root);
                }
                const modulePath = normalisePath(leaf.resource) ?? `(webpack:${leaf.constructor.name})`;
                const size = typeof leaf.size === 'function' ? leaf.size() : 0;
                record.src += size;
                const entry = modules.get(modulePath) ?? { s: size, c: new Set<string>(), rc: false };
                entry.s = Math.max(entry.s, size);
                entry.c.add(id);
                entry.rc = entry.rc || importsCompilerRuntime(leaf);
                modules.set(modulePath, entry);
            }
        }
        chunks.push(record);
    }

    // Every bundled npm package must be a version this revision's lockfile resolves.
    const bundledPackages = [...packageRoots]
        .map(root => readPackage(path.join(root, 'package.json')))
        .filter((p): p is PackageVersion => p !== null);
    const staleBundled = findStale(lockText, bundledPackages);
    if (staleBundled.length && !process.env.ALLOW_STALE_DEPS) {
        fail(
            `bundled packages do not match this revision's yarn.lock: ` +
                `${staleBundled
                    .slice(0, 8)
                    .map(p => `${p.name}@${p.version}`)
                    .join(', ')}` +
                `${staleBundled.length > 8 ? ` (+${staleBundled.length - 8} more)` : ''}. ` +
                `Run \`yarn install --immutable\` (ab.sh does it after every checkout unless --no-install).`,
        );
    }

    // --- page map (web): route → page → lazy chunk group, read by scripts/load/lib.ts -------------
    // Chunk ids change with every build, so the loading part looks them up here instead of
    // hard-coding them. The route table is evaluated from the bundled routeConfig.ts (it imports
    // types only); the page a lazy group renders is the object key right before its import() in
    // the page map module (webComponents.ts). Origin locations point into the code webpack parsed,
    // after babel, so the key is read from that code, not from the file on disk.
    const pageMap: PageMap | null = (() => {
        if (platform !== 'web') return null;
        const parsed = new Map<WebpackMod, { code: string; starts: number[] }>();
        const keyBefore = (
            module: WebpackMod | null | undefined,
            loc: WebpackLoc | null | undefined,
        ): string | null => {
            if (!module || !loc?.start) return null;
            let entry = parsed.get(module);
            if (!entry) {
                let code = '';
                try {
                    const src = module.originalSource?.()?.source?.();
                    code =
                        typeof src === 'string'
                            ? src
                            : src instanceof Uint8Array
                              ? Buffer.from(src).toString('utf8')
                              : '';
                } catch {
                    // no source kept: the page stays unknown
                }
                const starts = [0];
                for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1);
                entry = { code, starts };
                parsed.set(module, entry);
            }
            const { code, starts } = entry;
            const offset = (starts[loc.start.line - 1] ?? code.length) + (loc.start.column ?? 0);
            // `'suite-index': lazyWithPreload(() => import(` — the last `key:` before the import()
            // babel marks React's lazy() `/*#__PURE__*/` between the key and the call
            const keys = [
                ...code
                    .slice(Math.max(0, offset - 400), offset)
                    .matchAll(/(?:^|[{,\s])['"]?([\w-]+)['"]?\s*:\s*(?:\/\*[^]*?\*\/\s*)*(?=[\w.$(])/g),
            ];

            return keys.at(-1)?.[1] ?? null;
        };
        const groups: PageMapGroup[] = [];
        for (const group of compilation.chunkGroups) {
            if (!group.name || group.isInitial()) continue;
            const pageChunk = group.chunks.find(c => c.name === group.name);
            groups.push({
                name: group.name,
                chunks: group.chunks.map(c => String(c.id)),
                pageChunk: pageChunk ? String(pageChunk.id) : null,
                origins: (group.origins ?? []).map(o => ({
                    from: o.module ? normalisePath(o.module.resource ?? o.module.rootModule?.resource) : null,
                    request: o.request ?? null,
                    // a scope-hoisted page map is a ConcatenatedModule: the loc is in its root's own code
                    key: o.module ? keyBefore(o.module.rootModule ?? o.module, o.loc) : null,
                })),
            });
        }
        let routes: RouteEntry[] | null = null;
        let routesError: string | null = null;
        const routeModule = [...modules.keys()].find(p => /(^|\/)router-config\/src\/routeConfig\.ts$/.test(p));
        if (routeModule) {
            try {
                const parsedRoutes = RouteModuleSchema.parse(loadCjs(path.join(repoRoot, routeModule)));
                routes = parsedRoutes.routes.map(r => ({
                    name: r.name,
                    pattern: r.pattern,
                    nested: Boolean(r.isNestedRoute),
                    hasNested: Boolean(r.hasNestedRoutes),
                }));
            } catch (e) {
                routesError = `${routeModule}: ${errorMessage(e)}`;
            }
        } else routesError = 'no router-config/src/routeConfig.ts in the bundle';
        const maps: Record<string, Record<string, string>> = {};
        for (const g of groups) {
            for (const o of g.origins) {
                if (o.from && o.key && !o.from.startsWith('node_modules/')) {
                    const bucket = (maps[o.from] ??= {});
                    bucket[o.key] = g.name;
                }
            }
        }
        const routeNames = new Set((routes ?? []).map(r => r.name));
        const bestMap = Object.entries(maps)
            .map(([from, keys]) => ({
                from,
                keys,
                score: Object.keys(keys).filter(k => routeNames.has(k)).length,
            }))
            .sort((a, b) => b.score - a.score)[0];

        return {
            groups,
            routes,
            routesError,
            mapModule: bestMap?.from ?? null,
            pages: bestMap?.keys ?? {},
        };
    })();

    // Chunk files only: copied static JS (favicon.js, the bridge UI) is not webpack output.
    const jsFiles = [...new Set(chunks.flatMap(c => c.files))].sort();
    const copiedJs = allFiles.filter(f => isJs(f) && !jsFiles.includes(f));
    const summary: BundleSummary = {
        platform,
        label,
        variant,
        profile,
        revision: expectedSha,
        worktree: allowDirty ? worktreeAtStart : null,
        appDir: path.relative(repoRoot, appDir).split(path.sep).join('/'),
        buildDir: path.relative(repoRoot, buildDir).split(path.sep).join('/'),
        builtAt: new Date(t0).toISOString(),
        buildSeconds,
        toolchain: Object.fromEntries(toolchain.map(p => [p.name, p.version])),
        deps: {
            bundledPackages: bundledPackages.length,
            stale: [...staleToolchain, ...staleBundled].map(p => `${p.name}@${p.version}`),
        },
        proofs,
        warnings: compilation.warnings.length,
        boot: { files: bootFiles, ...sum(bootFiles), entryFiles, appGroupFiles: appFiles },
        totalJs: sum(jsFiles),
        copiedJs: { count: copiedJs.length, raw: copiedJs.reduce((a, f) => a + sizeOf(f).raw, 0) },
        totalEmitted: {
            raw: allFiles.reduce((a, f) => a + fs.statSync(path.join(buildDir, f)).size, 0),
            count: allFiles.length,
        },
        attributionHealth: { leaves, unnamedLeaves },
        compiledModules: [...modules.values()].filter(m => m.rc).length,
        chunks,
        modules: Object.fromEntries([...modules].map(([p, m]) => [p, { s: m.s, c: [...m.c], rc: m.rc }])),
        pageMap,
    };

    compiler.close(closeErr => {
        if (closeErr) fail(errorMessage(closeErr));
        assertRevision('after build');

        const jsOut = path.join(outDir, `${label}-${platform}-js`);
        fs.rmSync(jsOut, { recursive: true, force: true });
        for (const file of jsFiles) {
            fs.mkdirSync(path.dirname(path.join(jsOut, file)), { recursive: true });
            fs.copyFileSync(path.join(buildDir, file), path.join(jsOut, file));
        }
        if (keepBuild) {
            // Every file, index.html and static assets included: the loading part serves this tree.
            const keep = path.join(outDir, `${label}-${platform}-build`);
            fs.rmSync(keep, { recursive: true, force: true });
            fs.cpSync(buildDir, keep, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
        }
        fs.writeFileSync(path.join(outDir, `${label}-${platform}.json`), JSON.stringify(summary));
        console.log(
            `OK ${label}/${platform} rev=${expectedSha.slice(0, 10)}${allowDirty ? '+worktree' : ''}` +
                `${variant === 'no-react-compiler' ? ' compiler=off' : ''}${profile === 'release' ? ' profile=release' : ''}` +
                `${keepBuild ? ' kept' : ''} ${buildSeconds.toFixed(0)}s ` +
                `boot=${bootFiles.length} files ${summary.boot.raw}/${summary.boot.gzip} ` +
                `js=${summary.totalJs.count} files ${summary.totalJs.raw}/${summary.totalJs.gzip} ` +
                `compiled=${summary.compiledModules} deps=${bundledPackages.length} ok`,
        );
    });
});
