#!/usr/bin/env node
/**
 * One production webpack build of a Suite app, measured from the bytes on disk.
 *
 * Usage: node build-one.js <repoRoot> <web|desktop> <label> <outDir> <expectedSha> <babelCacheDir>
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
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { createRequire } = require('module');
const { execSync } = require('child_process');

const { findStale } = require('./deps');

const [, , repoRoot, platform, label, outDir, expectedSha, babelCacheDir] = process.argv;
if (!repoRoot || !['web', 'desktop'].includes(platform) || !label || !outDir || !expectedSha || !babelCacheDir) {
    console.error('usage: build-one.js <repoRoot> <web|desktop> <label> <outDir> <expectedSha> <babelCacheDir>');
    process.exit(2);
}

const fail = message => {
    console.error(`FATAL ${message}`);
    process.exit(1);
};

const allowDirty = !!process.env.ALLOW_DIRTY;
const variant = process.env.NO_REACT_COMPILER ? 'no-react-compiler' : 'as-configured';
const profile = process.env.CODESIGN ? 'release' : 'preview';
const keepBuild = !!process.env.KEEP_BUILD;

const git = args =>
    execSync(`git ${args}`, { cwd: repoRoot, maxBuffer: 1 << 28 })
        .toString()
        .trim();
/** Identifies the uncommitted state, so a working-tree build can prove nothing moved under it. */
const worktreeState = () =>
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
const assertRevision = when => {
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
const appDir = isLegacyLayout ? legacyDir : path.join(repoRoot, appRoot, appName);
// The renderer emits into its sibling desktop-app package, which packages it.
const buildDir = isLegacyLayout
    ? path.join(repoRoot, 'packages', platform === 'web' ? 'suite-web/build' : 'suite-desktop/build')
    : path.join(repoRoot, appRoot, platform === 'web' ? 'web-app/build' : 'desktop-app/build');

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
localRequire('tsx/cjs');
const webpack = localRequire('webpack');
const loaded = localRequire(path.join(appDir, 'webpack.config.ts'));
const config = loaded.default || loaded;

if (config.mode !== 'production') fail(`resolved config mode is "${config.mode}"`);
if (config.devtool !== 'source-map') fail(`resolved devtool is "${config.devtool}"`);
if (path.resolve(config.output.path) !== buildDir) fail(`output.path ${config.output.path} is not ${buildDir}`);

/** Calls `visit(use)` for every loader entry in the rule tree. */
const forEachUse = (rules, visit) => {
    for (const rule of rules || []) {
        if (!rule || typeof rule !== 'object') continue;
        const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
        for (const use of uses) if (use && typeof use === 'object') visit(use);
        forEachUse(rule.oneOf, visit);
        forEachUse(rule.rules, visit);
    }
};

// babel-loader's cache key never sees a plugin's version, so after an install that bumps e.g.
// babel-plugin-styled-components the default cache would serve stale transforms. A private cache
// is shared by every build of one run, which all use the same dependency tree.
let babelRules = 0;
forEachUse(config.module.rules, use => {
    if (/babel-loader/.test(use.loader || '')) {
        use.options = { ...use.options, cacheDirectory: babelCacheDir };
        babelRules++;
    }
});
if (babelRules !== 1) fail(`expected exactly one babel-loader rule, found ${babelRules}`);

if (variant === 'no-react-compiler') {
    // Drop the override that adds the compiler, and the coverage plugin that fails a build in which
    // no configured path was compiled.
    let removedOverrides = 0;
    forEachUse(config.module.rules, use => {
        if (Array.isArray(use.options?.overrides)) {
            const before = use.options.overrides.length;
            use.options.overrides = use.options.overrides.filter(
                o => !JSON.stringify(o.plugins || []).includes('babel-plugin-react-compiler'),
            );
            removedOverrides += before - use.options.overrides.length;
        }
    });
    const pluginsBefore = config.plugins.length;
    config.plugins = config.plugins.filter(
        p => !(p && typeof p.apply === 'function' && String(p.apply).includes('ReactCompilerCoverage')),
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
const readPackage = file => {
    try {
        const { name, version } = JSON.parse(fs.readFileSync(file, 'utf8'));
        return name && version ? { name, version } : null;
    } catch {
        return null;
    }
};
const toolchain = [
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
    .filter(Boolean);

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
                entries: Object.keys(config.entry),
                plugins: config.plugins.map(p => p.constructor.name),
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
const normalisePath = resource => {
    if (!resource) return null;
    const clean = resource.split('?')[0];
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
const packageRootOf = resource => {
    const clean = resource.split('?')[0];
    const marker = `${path.sep}node_modules${path.sep}`;
    const index = clean.lastIndexOf(marker);
    if (index < 0) return null;
    const parts = clean.slice(index + marker.length).split(path.sep);
    const nameParts = parts[0].startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1);
    return clean.slice(0, index + marker.length) + nameParts.join(path.sep);
};

// The desktop build never cleans its output; stale chunks would mix two builds.
fs.rmSync(buildDir, { recursive: true, force: true });

const t0 = Date.now();
const compiler = webpack(config);
compiler.run((err, stats) => {
    if (err) fail(err.stack || String(err));
    if (stats.hasErrors()) {
        console.error(stats.toString({ all: false, errors: true }));
        fail('compilation has errors');
    }
    const buildSeconds = (Date.now() - t0) / 1000;
    const { compilation } = stats;
    const { chunkGraph } = compilation;

    // --- production proofs -----------------------------------------------------------------------
    const allFiles = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) allFiles.push(path.relative(buildDir, full).split(path.sep).join('/'));
        }
    };
    walk(buildDir);
    const proofs = {
        mode: compilation.options.mode,
        minimize: !!compilation.options.optimization.minimize,
        devtool: compilation.options.devtool,
        hmrAssets: allFiles.filter(f => /hmr/i.test(f)).length,
        unhashedAppJs: allFiles.includes('js/app.js'),
        unhashedJsChunks: allFiles.filter(f => /^js\/[^/]+\.js$/.test(f) && !/\.[0-9a-f]{8}\.js$/.test(f)).length,
    };
    if (proofs.mode !== 'production' || !proofs.minimize || proofs.hmrAssets || proofs.unhashedAppJs) {
        fail(`not a production build: ${JSON.stringify(proofs)}`);
    }

    // --- sizes from disk -------------------------------------------------------------------------
    const sizes = new Map();
    const sizeOf = file => {
        if (!sizes.has(file)) {
            const buffer = fs.readFileSync(path.join(buildDir, file));
            sizes.set(file, { raw: buffer.length, gzip: zlib.gzipSync(buffer, { level: 9 }).length });
        }
        return sizes.get(file);
    };
    const isJs = file => file.endsWith('.js');
    const sum = files =>
        files.reduce(
            (acc, file) => {
                const size = sizeOf(file);
                return { raw: acc.raw + size.raw, gzip: acc.gzip + size.gzip, count: acc.count + 1 };
            },
            { raw: 0, gzip: 0, count: 0 },
        );

    // Boot set: web's `main` is a shim that import()s the `app` chunk group; desktop's entry is
    // synchronous, so its initial chunks are the whole boot set. Read both from the compilation.
    const entryFiles = [...compilation.entrypoints.get('main').getFiles()].filter(isJs);
    const appGroup = compilation.namedChunkGroups.get('app');
    const appFiles = appGroup ? [...appGroup.getFiles()].filter(isJs) : [];
    const bootFiles = [...new Set([...entryFiles, ...appFiles])].sort();
    const bootSet = new Set(bootFiles);

    // --- chunks + module attribution -------------------------------------------------------------
    // stats.toJson() leaves the leaves of a ConcatenatedModule nameless, which silently rolls every
    // scope-hoisted group into "(other)"; the chunk graph keeps each leaf's real resource.
    const flatten = (module, out) => {
        const inner = module.modules ? [...module.modules] : [];
        if (inner.length) for (const m of inner) flatten(m, out);
        else out.push(module);
    };
    const importsCompilerRuntime = module =>
        (module.dependencies || []).some(d => d && d.request === 'react/compiler-runtime');

    const chunks = [];
    const modules = new Map(); // path -> { s, c: Set<chunkId>, rc }
    const packageRoots = new Set();
    let leaves = 0;
    let unnamedLeaves = 0;
    for (const chunk of compilation.chunks) {
        const files = [...chunk.files].filter(isJs).sort();
        if (!files.length) continue;
        const id = String(chunk.id);
        const groups = [...chunk.groupsIterable];
        const origins = [];
        for (const group of groups) {
            for (const origin of group.origins || []) {
                const from = origin.module
                    ? normalisePath(origin.module.resource || origin.module.rootModule?.resource)
                    : null;
                origins.push(`${from || '(entry)'} → ${origin.request || group.name || ''}`);
            }
        }
        const record = {
            id,
            name: chunk.name || null,
            files,
            ...sum(files),
            initial: chunk.canBeInitial(),
            inBoot: files.some(f => bootSet.has(f)),
            groups: [...new Set(groups.map(g => g.name).filter(Boolean))],
            origins: [...new Set(origins)].slice(0, 5),
            src: 0,
        };
        delete record.count;
        for (const module of chunkGraph.getChunkModulesIterable(chunk)) {
            const flat = [];
            flatten(module, flat);
            for (const leaf of flat) {
                leaves++;
                if (!leaf.resource) unnamedLeaves++;
                else {
                    const root = packageRootOf(leaf.resource);
                    if (root) packageRoots.add(root);
                }
                const modulePath = normalisePath(leaf.resource) || `(webpack:${leaf.constructor.name})`;
                const size = typeof leaf.size === 'function' ? leaf.size() : 0;
                record.src += size;
                const entry = modules.get(modulePath) || { s: size, c: new Set(), rc: false };
                entry.s = Math.max(entry.s, size);
                entry.c.add(id);
                entry.rc = entry.rc || importsCompilerRuntime(leaf);
                modules.set(modulePath, entry);
            }
        }
        chunks.push(record);
    }

    // Every bundled npm package must be a version this revision's lockfile resolves.
    const bundledPackages = [...packageRoots].map(root => readPackage(path.join(root, 'package.json'))).filter(Boolean);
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

    // --- page map (web): route → page → lazy chunk group, read by scripts/load/lib.mjs -------------
    // Chunk ids change with every build, so the loading part looks them up here instead of
    // hard-coding them. The route table is evaluated from the bundled routeConfig.ts (it imports
    // types only); the page a lazy group renders is the object key right before its import() in
    // the page map module (webComponents.ts). Origin locations point into the code webpack parsed,
    // after babel, so the key is read from that code, not from the file on disk.
    const pageMap = (() => {
        if (platform !== 'web') return null;
        const parsed = new Map();
        const keyBefore = (module, loc) => {
            if (!module || !loc || !loc.start) return null;
            if (!parsed.has(module)) {
                let code = '';
                try {
                    code = String(module.originalSource()?.source() ?? '');
                } catch {
                    // no source kept: the page stays unknown
                }
                const starts = [0];
                for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1);
                parsed.set(module, { code, starts });
            }
            const { code, starts } = parsed.get(module);
            const offset = (starts[loc.start.line - 1] ?? code.length) + (loc.start.column || 0);
            // `'suite-index': lazyWithPreload(() => import(` — the last `key:` before the import()
            // babel marks React's lazy() `/*#__PURE__*/` between the key and the call
            const keys = [
                ...code
                    .slice(Math.max(0, offset - 400), offset)
                    .matchAll(/(?:^|[{,\s])['"]?([\w-]+)['"]?\s*:\s*(?:\/\*[^]*?\*\/\s*)*(?=[\w.$(])/g),
            ];
            return keys.length ? keys[keys.length - 1][1] : null;
        };
        const groups = [];
        for (const group of compilation.chunkGroups) {
            if (!group.name || group.isInitial()) continue;
            const pageChunk = group.chunks.find(c => c.name === group.name);
            groups.push({
                name: group.name,
                chunks: group.chunks.map(c => String(c.id)),
                pageChunk: pageChunk ? String(pageChunk.id) : null,
                origins: (group.origins || []).map(o => ({
                    from: o.module ? normalisePath(o.module.resource || o.module.rootModule?.resource) : null,
                    request: o.request || null,
                    // a scope-hoisted page map is a ConcatenatedModule: the loc is in its root's own code
                    key: o.module ? keyBefore(o.module.rootModule || o.module, o.loc) : null,
                })),
            });
        }
        let routes = null;
        let routesError = null;
        const routeModule = [...modules.keys()].find(p => /(^|\/)router-config\/src\/routeConfig\.ts$/.test(p));
        if (routeModule) {
            try {
                const loadedRoutes = localRequire(path.join(repoRoot, routeModule)).routes;
                routes = loadedRoutes.map(r => ({
                    name: r.name,
                    pattern: r.pattern,
                    nested: !!r.isNestedRoute,
                    hasNested: !!r.hasNestedRoutes,
                }));
            } catch (e) {
                routesError = `${routeModule}: ${e.message}`;
            }
        } else routesError = 'no router-config/src/routeConfig.ts in the bundle';
        const maps = {};
        for (const g of groups) {
            for (const o of g.origins) {
                if (o.from && o.key && !o.from.startsWith('node_modules/')) (maps[o.from] ||= {})[o.key] = g.name;
            }
        }
        const routeNames = new Set((routes || []).map(r => r.name));
        const [mapModule, pages] = Object.entries(maps)
            .map(([from, keys]) => [from, keys, Object.keys(keys).filter(k => routeNames.has(k)).length])
            .sort((a, b) => b[2] - a[2])
            .map(([from, keys]) => [from, keys])[0] || [null, {}];

        return { groups, routes, routesError, mapModule, pages };
    })();

    // Chunk files only: copied static JS (favicon.js, the bridge UI) is not webpack output.
    const jsFiles = [...new Set(chunks.flatMap(c => c.files))].sort();
    const copiedJs = allFiles.filter(f => isJs(f) && !jsFiles.includes(f));
    const summary = {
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
        if (closeErr) fail(String(closeErr));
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
