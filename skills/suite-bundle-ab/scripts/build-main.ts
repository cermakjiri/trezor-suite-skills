#!/usr/bin/env node
/**
 * The desktop app's main process (main, preload, utility threads) as a production build, plus
 * what an unpacked app needs beside it, for the desktop loading part (scripts/load).
 *
 * Usage: node build-main.ts <repoRoot> <label> <outDir> <expectedSha>
 *
 * Builds suite-app/desktop-app-main with its own webpack config (what `build:app` runs:
 * NODE_ENV=production), into suite-app/desktop-app/dist, and keeps a copy-on-write copy as
 * <outDir>/<label>-desktop-main/:
 *   dist/          the main-process build (no source maps)
 *   node_modules/  the runtime externals (desktop-app/package.json "dependencies": usb, node-hid,
 *                  openpgp, …) with their own dependencies, copied from the tree they were installed in,
 *                  so the app runs after that tree changes (a checkout run reinstalls it at the end)
 *   package.json   desktop-app's, with the version and name electron-builder writes into a
 *                  packaged app (extraMetadata), so app.getVersion() is the Suite version
 * and writes <outDir>/<label>-desktop-main.json (files, sizes, the commit proof, the Electron
 * version the tree locks). The renderer comes from build-one.ts (desktop, KEEP_BUILD); the load
 * scripts put the two together into one app dir.
 *
 * Environment: CODESIGN=1 for the release profile (IS_CODESIGN_BUILD=true), as for build-one.ts.
 * The caller parks and restores the dist dir (ab.sh, clones.ts); this script empties it first.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { z } from 'zod';

import { PackageJsonSchema, readJsonFile, tryReadJsonFile } from '../../../shared/parse.ts';
import type { BuildProfile, MainExternal, MainFile, MainSummary } from './schemas.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

interface MainWebpackStats {
    hasErrors: () => boolean;
    toString: (opts: { all: boolean; errors: boolean }) => string;
    compilation: {
        options: {
            optimization?: { minimize?: boolean };
        };
    };
}
interface MainWebpackConfig {
    mode?: string;
    output: { path: string };
    plugins: unknown[];
}
interface MainWebpackFn {
    (config: MainWebpackConfig): {
        run: (cb: (err: Error | null | undefined, stats: MainWebpackStats | undefined) => void) => void;
    };
    ProgressPlugin: abstract new (...args: never[]) => unknown;
}

const isWebpackFn = (v: unknown): v is MainWebpackFn =>
    typeof v === 'function' && 'ProgressPlugin' in v && typeof v.ProgressPlugin === 'function';
const isMainWebpackConfig = (v: unknown): v is MainWebpackConfig =>
    isRecord(v) && isRecord(v.output) && typeof v.output.path === 'string' && Array.isArray(v.plugins);

const AppPkgSchema = z.looseObject({
    name: z.exactOptional(z.string()),
    version: z.exactOptional(z.string()),
    dependencies: z.exactOptional(z.record(z.string(), z.string())),
    devDependencies: z.exactOptional(z.unknown()),
    scripts: z.exactOptional(z.unknown()),
});
const SuitePkgSchema = z.object({
    suiteVersion: z.exactOptional(z.string()),
});
const ExternalPkgSchema = z.object({
    version: z.exactOptional(z.string()),
    dependencies: z.exactOptional(z.record(z.string(), z.string())),
    optionalDependencies: z.exactOptional(z.record(z.string(), z.string())),
});

const [, , repoRoot, label, outDir, expectedSha] = process.argv;
if (!repoRoot || !label || !outDir || !expectedSha) {
    console.error('usage: build-main.ts <repoRoot> <label> <outDir> <expectedSha>');
    process.exit(2);
}
function fail(message: string): never {
    console.error(`FATAL ${message}`);
    process.exit(1);
}
const profile: BuildProfile = process.env.CODESIGN ? 'release' : 'preview';
const allowDirty = Boolean(process.env.ALLOW_DIRTY);

const git = (args: string): string =>
    execSync(`git ${args}`, { cwd: repoRoot, maxBuffer: 1 << 28 })
        .toString()
        .trim();
// ALLOW_DIRTY (ab.sh --worktree): the uncommitted tree is the side, it must only not change
const treeState = (): string => git('diff HEAD --binary');
const treeAtStart = allowDirty ? treeState() : null;
const assertRevision = (when: string): void => {
    const head = git('rev-parse HEAD');
    if (head !== expectedSha) fail(`${when}: expected ${expectedSha.slice(0, 10)} but HEAD is ${head.slice(0, 10)}`);
    if (allowDirty) {
        if (treeState() !== treeAtStart) fail(`${when}: the working tree changed during the build`);

        return;
    }
    const dirty = git('status --porcelain --untracked-files=no');
    if (dirty) fail(`${when}: tracked files are modified:\n${dirty}`);
};
assertRevision('before build');

const appRoot = ['suite-app', 'suite'].find(root =>
    fs.existsSync(path.join(repoRoot, root, 'desktop-app-main', 'webpack', 'core.webpack.config.ts')),
);
// Before f7bbb3d9f4 (2026-09-21) the main process lived in packages/suite-desktop-core and built
// into packages/suite-desktop/dist, with the same config shape.
const legacyMainDir = path.join(repoRoot, 'packages', 'suite-desktop-core');
const isLegacyLayout = !appRoot && fs.existsSync(path.join(legacyMainDir, 'webpack', 'core.webpack.config.ts'));
if (!appRoot && !isLegacyLayout)
    fail(
        'no desktop-app-main/webpack/core.webpack.config.ts under suite-app/ or suite/, and no packages/suite-desktop-core/webpack/core.webpack.config.ts',
    );
const mainDir = appRoot ? path.join(repoRoot, appRoot, 'desktop-app-main') : legacyMainDir;
const appDir = appRoot ? path.join(repoRoot, appRoot, 'desktop-app') : path.join(repoRoot, 'packages', 'suite-desktop');
const distDir = path.join(appDir, 'dist');

// The config reads these when it loads, and `git rev-parse HEAD` from the cwd.
process.chdir(mainDir);
process.env.NODE_ENV = 'production';
process.env.IS_CODESIGN_BUILD = profile === 'release' ? 'true' : '';
// set, never deleted: a .env.local token would turn on the Sentry upload plugin
process.env.SENTRY_AUTH_TOKEN = '';
process.env.TS_NODE_PROJECT = 'tsconfig.json';

const localRequire = createRequire(path.join(mainDir, 'package.json'));
const loadCjs = (spec: string): unknown => {
    const mod: unknown = localRequire(spec);

    return mod;
};
loadCjs('tsx/cjs');
const webpackRaw = loadCjs('webpack');
if (!isWebpackFn(webpackRaw)) fail('resolved webpack module is not callable');
const webpack = webpackRaw;
const loaded = loadCjs(path.join(mainDir, 'webpack', 'core.webpack.config.ts'));
const rawConfig = isRecord(loaded) && 'default' in loaded && loaded.default ? loaded.default : loaded;
if (!isMainWebpackConfig(rawConfig)) fail('resolved main webpack config has unexpected shape');
const config = rawConfig;
if (config.mode !== 'production') fail(`resolved config mode is "${String(config.mode)}"`);
if (path.resolve(config.output.path) !== distDir) fail(`output.path ${config.output.path} is not ${distDir}`);
config.plugins = config.plugins.filter(p => !(p instanceof webpack.ProgressPlugin));

const appPkg = readJsonFile(AppPkgSchema, path.join(appDir, 'package.json'));
const suiteVersion = readJsonFile(
    SuitePkgSchema,
    path.join(repoRoot, 'packages', 'suite', 'package.json'),
).suiteVersion;
const appRequire = createRequire(path.join(appDir, 'package.json'));
const electronVersion = ((): string | null => {
    try {
        return tryReadJsonFile(PackageJsonSchema, appRequire.resolve('electron/package.json'))?.version ?? null;
    } catch {
        return null;
    }
})();
if (!electronVersion) fail(`electron is not installed for ${path.relative(repoRoot, appDir)} (yarn install)`);

fs.rmSync(distDir, { recursive: true, force: true });
const t0 = Date.now();
webpack(config).run((err, stats) => {
    if (err) fail(err.stack ?? String(err));
    if (!stats) fail('webpack returned no stats');
    if (stats.hasErrors()) {
        console.error(stats.toString({ all: false, errors: true }));
        fail('compilation has errors');
    }
    const buildSeconds = (Date.now() - t0) / 1000;
    if (!stats.compilation.options.optimization?.minimize) fail('not minified: not a production build');
    if (!fs.existsSync(path.join(distDir, 'app.js')) || !fs.existsSync(path.join(distDir, 'preload.js')))
        fail('dist lacks app.js or preload.js');
    assertRevision('after build');

    const files: string[] = [];
    const walk = (dir: string): void => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (!e.name.endsWith('.map')) files.push(path.relative(distDir, full).split(path.sep).join('/'));
        }
    };
    walk(distDir);
    files.sort();
    const sized: MainFile[] = files.map(f => {
        const buf = fs.readFileSync(path.join(distDir, f));

        return { file: f, raw: buf.length, gzip: f.endsWith('.js') ? zlib.gzipSync(buf, { level: 9 }).length : null };
    });
    const commitIn = sized
        .filter(
            f =>
                f.file.endsWith('.js') &&
                fs.readFileSync(path.join(distDir, f.file), 'utf8').includes(expectedSha.slice(0, 10)),
        )
        .map(f => f.file);
    if (!commitIn.includes('app.js')) fail(`dist/app.js does not carry ${expectedSha.slice(0, 10)}`);

    const keep = path.join(outDir, `${label}-desktop-main`);
    fs.rmSync(keep, { recursive: true, force: true });
    fs.mkdirSync(path.join(keep, 'dist'), { recursive: true });
    for (const f of files) {
        fs.mkdirSync(path.dirname(path.join(keep, 'dist', f)), { recursive: true });
        fs.copyFileSync(path.join(distDir, f), path.join(keep, 'dist', f), fs.constants.COPYFILE_FICLONE);
    }

    // The runtime externals and what they require, resolved the way Node will resolve them from
    // the copy: a package goes to the top level the first time, a second version under its parent.
    const externals: MainExternal[] = [];
    const placed = new Map<string, string>(); // name → real dir at the top level
    // Node's own lookup (node_modules of each parent directory), not require.resolve: a package
    // whose "exports" map leaves out ./package.json (openpgp) cannot be resolved that way
    const findPackage = (name: string, fromDir: string): string | null => {
        for (let dir = fromDir; ; dir = path.dirname(dir)) {
            const candidate = path.join(dir, 'node_modules', name, 'package.json');
            if (fs.existsSync(candidate)) return candidate;
            if (path.dirname(dir) === dir) return null;
        }
    };
    const copyPackage = (name: string, fromDir: string, destParent: string): string | null => {
        const pkgFile = findPackage(name, fromDir);
        if (!pkgFile) return null; // an optional dependency that is not installed
        const real = fs.realpathSync(path.dirname(pkgFile));
        const pkg = readJsonFile(ExternalPkgSchema, path.join(real, 'package.json'));
        let dest: string;
        if (!placed.has(name)) {
            placed.set(name, real);
            dest = path.join(keep, 'node_modules', name);
        } else if (placed.get(name) === real) {
            return null; // already at the top level, and Node finds it there
        } else {
            dest = path.join(destParent, 'node_modules', name);
            if (fs.existsSync(dest)) return null;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(real, dest, {
            recursive: true,
            dereference: true,
            mode: fs.constants.COPYFILE_FICLONE,
            filter: src =>
                !src.slice(real.length).includes(`${path.sep}node_modules${path.sep}`) &&
                path.basename(src) !== 'node_modules',
        });
        externals.push({
            name,
            ...(pkg.version !== undefined ? { version: pkg.version } : {}),
            nested: dest !== path.join(keep, 'node_modules', name),
        });
        for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }))
            copyPackage(dep, real, dest);

        return dest;
    };
    for (const dep of Object.keys(appPkg.dependencies ?? {})) {
        if (!copyPackage(dep, appDir, keep) && !placed.has(dep))
            fail(`runtime dependency ${dep} is not installed for ${path.relative(repoRoot, appDir)}`);
    }
    // electron-builder's extraMetadata: the packaged app's version and on-disk identity
    const pkgOut: Record<string, unknown> = {
        ...appPkg,
        ...(suiteVersion !== undefined ? { version: suiteVersion } : {}),
        name: `@trezor/suite-desktop${profile === 'release' ? '' : '-dev'}`,
    };
    delete pkgOut.devDependencies;
    delete pkgOut.scripts;
    fs.writeFileSync(path.join(keep, 'package.json'), `${JSON.stringify(pkgOut, null, 2)}\n`);

    const js = sized.filter(f => f.file.endsWith('.js'));
    const summary: MainSummary = {
        platform: 'desktop-main',
        label,
        profile,
        revision: expectedSha,
        appDir: path.relative(repoRoot, appDir).split(path.sep).join('/'),
        builtAt: new Date(t0).toISOString(),
        buildSeconds,
        ...(suiteVersion !== undefined ? { suiteVersion } : {}),
        electron: electronVersion,
        commitIn,
        files: sized,
        totalJs: {
            raw: js.reduce((s, f) => s + f.raw, 0),
            gzip: js.reduce((s, f) => s + (f.gzip ?? 0), 0),
            count: js.length,
        },
        externals,
    };
    fs.writeFileSync(path.join(outDir, `${label}-desktop-main.json`), JSON.stringify(summary));
    const appJsRaw = sized.find(f => f.file === 'app.js')?.raw;
    console.log(
        `OK ${label}/desktop-main rev=${expectedSha.slice(0, 10)}${profile === 'release' ? ' profile=release' : ''} kept ${buildSeconds.toFixed(0)}s ` +
            `js=${js.length} files ${summary.totalJs.raw}/${summary.totalJs.gzip} app.js=${String(appJsRaw)} ` +
            `externals=${externals.length} electron=${electronVersion} ok`,
    );
});
