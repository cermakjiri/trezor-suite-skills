/**
 * Shared helpers for the rig: arguments, the run home, the trezor-suite checkout that provides
 * playwright-core and Electron, run/side resolution, statistics and logging.
 * ES modules written for Node >= 22.18 (native TypeScript); builds use the checkout's .nvmrc Node.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseArgv } from 'node:util';

import { errorMessage } from '../../../shared/errors.ts';
// the run home, process liveness, the main checkout and the build Node are the suite-skills repo's shared/ helpers
import { alive, perfAbHome as home } from '../../../shared/lock.ts';
import { formatZodError, readJsonFile, tryReadJsonFile } from '../../../shared/parse.ts';
import { noteUse } from '../../../shared/session.ts';
import { mainCheckout, nvmrcNode } from '../../../shared/worktree.ts';
import {
    type BuildProfileName,
    BuildProfileNameSchema,
    type LoadedRun,
    type PlanPass,
    type PlaywrightModule,
    type PowerSource,
    type PowerState,
    type ResolvedSide,
    type Role,
    RoleSchema,
    type RunFile,
    RunFileSchema,
    type RunSide,
    type ScenarioModule,
    ScenarioModuleSchema,
    type Separation,
    type SessionMetaRecord,
    type SessionProgress,
    type SessionRecordBrief,
    SessionRecordBriefSchema,
    type SessionTiming,
    type SummaryMetric,
    type SummaryStats,
    isPlaywrightModule,
    metricSide,
} from './schemas.ts';

export { home, alive, mainCheckout, nvmrcNode };

export const RIG: string = import.meta.dirname;
export const SKILL: string = path.dirname(RIG);

// ------------------------------------------------------------------ arguments
export type ArgValue = string | number | boolean | (string | boolean)[] | Record<string, unknown> | undefined;
export interface ParsedArgs {
    _: string[];
    [key: string]: ArgValue;
}

// --k=8 --rates=1,4 --cfg.pages=40 --alt-inject=10 --headed
//   -> { k: 8, rates: '1,4', cfg: { pages: 40 }, altInject: 10, headed: true, _: [] }
const camel = (s: string): string => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const coerce = (v: string): string | number | boolean => {
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);

    return v;
};
export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

export const parseArgs = (args: readonly string[] = process.argv.slice(2)): ParsedArgs => {
    const { values, positionals } = parseArgv({ args: [...args], strict: false, allowPositionals: true });
    const out: ParsedArgs = { _: positionals };
    for (const [key, raw] of Object.entries(values)) {
        const val: ArgValue = typeof raw === 'string' ? coerce(raw) : raw;
        const parts = key.split('.');
        const last = parts.at(-1);
        if (!last) continue;
        if (parts.length === 1) {
            out[camel(key)] = val;
            continue;
        }
        const head = parts[0];
        if (!head) continue;
        let cur: Record<string, unknown>;
        const existingHead = out[head];
        if (isPlainRecord(existingHead)) {
            cur = existingHead;
        } else {
            cur = {};
            out[head] = cur;
        }
        for (const p of parts.slice(1, -1)) {
            const next = cur[p];
            if (isPlainRecord(next)) {
                cur = next;
            } else {
                const fresh: Record<string, unknown> = {};
                cur[p] = fresh;
                cur = fresh;
            }
        }
        // scenario cfg keys stay as written, rig flags become camelCase
        cur[last] = val;
    }

    return out;
};

/** Extract a CLI flag as a non-empty string (preserving numeric flags like `--run=12345`). */
export const strArg = (v: ArgValue): string | undefined =>
    typeof v === 'string' ? (v.length > 0 ? v : undefined) : typeof v === 'number' ? String(v) : undefined;

/** Extract a CLI flag as a finite number, or undefined when absent / non-numeric. */
export const numArg = (v: ArgValue): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.length > 0) {
        const n = Number(v);

        return Number.isFinite(n) ? n : undefined;
    }

    return undefined;
};

/** Extract a nested CLI flag group (e.g. `--cfg.pages=40`) as a plain record. */
export const recordArg = (v: ArgValue): Record<string, unknown> | undefined => (isPlainRecord(v) ? v : undefined);

export const list = (v: unknown): string[] => {
    if (v === undefined || v === null || v === '') return [];
    const text =
        typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
            ? String(v)
            : Array.isArray(v)
              ? v.map(String).join(',')
              : '';

    return text
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
};
export const numbers = (v: unknown): number[] => list(v).map(Number);

// ------------------------------------------------------------------ files
export const readJson = (f: string): unknown => JSON.parse(fs.readFileSync(f, 'utf8'));
export const writeJson = (f: string, o: unknown): void => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(o, null, 1) + '\n');
};
/** For files other processes poll (progress, status): a tmp file of this writer's own, then rename. */
export const writeJsonAtomic = (f: string, o: unknown): void => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(o, null, 1) + '\n');
        fs.renameSync(tmp, f);
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
    }
};
const unwritable = new Set<string>();
/** writeJsonAtomic for progress, status and timings: never throws, warns once per file. */
export const writeJsonSafe = (f: string, o: unknown): boolean => {
    try {
        writeJsonAtomic(f, o);

        return true;
    } catch (e) {
        if (!unwritable.has(f)) console.warn(`warning: cannot write ${f} (${errorMessage(e)}); carrying on without it`);
        unwritable.add(f);

        return false;
    }
};
/** JSON of a file, or null when it is missing or unreadable. */
export const tryJson = (f: string): unknown => {
    try {
        return readJson(f);
    } catch {
        return null;
    }
};
export const exists = (f: string): boolean => fs.existsSync(f);

// ------------------------------------------------------------------ run home
// Runs and clones live outside every worktree, so a worktree cleanup cannot take them.
// ~/.local/share is writable from the Claude Bash sandbox; override with PERF_AB_HOME.
export const runDir = (ref: string | null | undefined): string => {
    if (!ref) throw new Error('--run=<name|dir> is required');
    if (path.isAbsolute(ref) || ref.startsWith('.')) return path.resolve(ref);

    return path.join(home(), 'runs', ref);
};
export const loadRun = (ref: string | null | undefined): LoadedRun => {
    const dir = runDir(ref);
    const file = path.join(dir, 'run.json');
    if (!exists(file))
        throw new Error(`no run.json in ${dir} — copy ${path.join(RIG, 'templates', 'run.json')} there first`);
    // the session's share of the shared home (shared/cleanup.ts --session) counts the runs it used
    noteUse(dir);

    return { ...readJsonFile(RunFileSchema, file), dir, file };
};
export const saveRun = (run: LoadedRun): void => {
    const { dir: _dir, file, ...rest } = run;
    writeJson(file, rest);
};
/**
 * Merge-write run.json for a long-running writer (build.ts): read the file again right before
 * writing and let `mutate(fresh)` change only what that writer owns, so edits made meanwhile (title,
 * scenario, cfg, …) survive. Returns the fresh run (with dir and file).
 */
export const updateRun = (run: LoadedRun, mutate: (fresh: LoadedRun) => boolean | void): LoadedRun => {
    const fresh: LoadedRun = { ...readJsonFile(RunFileSchema, run.file), dir: run.dir, file: run.file };
    // false: nothing to write
    if (mutate(fresh) === false) return fresh;
    const { dir: _dir, file, ...rest } = fresh;
    writeJsonAtomic(file, rest);

    return fresh;
};
// relative paths in run.json resolve against the run dir, `skill:` against the skill folder
export function resolveIn(dir: string, p: string): string;
export function resolveIn(dir: string, p: string | null | undefined): string | null | undefined;
export function resolveIn(dir: string, p: string | null | undefined): string | null | undefined {
    if (!p) return p;
    if (p.startsWith('skill:')) return path.join(SKILL, p.slice(6));

    return path.isAbsolute(p) ? p : path.join(dir, p);
}
/**
 * Resolve a scenario path from run.json: accepts either `.ts` or `.mjs` when the written extension
 * moved during migration, and throws if `run.scenario` is missing.
 */
export const resolveScenarioFile = (dir: string, p: string | null | undefined): string => {
    const resolved = resolveIn(dir, p);
    if (!resolved) throw new Error(`run.json in ${dir} has no scenario path`);
    if (exists(resolved)) return resolved;
    const alt = resolved.endsWith('.mjs')
        ? `${resolved.slice(0, -4)}.ts`
        : resolved.endsWith('.ts')
          ? `${resolved.slice(0, -3)}.mjs`
          : null;
    if (alt && exists(alt)) return alt;

    return resolved;
};

/** A scenario module's default export (`scenario.mjs` or `scenario.ts`), validated with ScenarioModuleSchema. */
export const importScenario = async (file: string): Promise<ScenarioModule> => {
    const mod: unknown = await import(pathToFileURL(file).href);
    const def = typeof mod === 'object' && mod !== null && 'default' in mod ? mod.default : undefined;
    const parsed = ScenarioModuleSchema.safeParse(def);
    if (!parsed.success) throw new Error(`${file}: invalid scenario module (${formatZodError(parsed.error)})`);

    return parsed.data;
};

// ------------------------------------------------------------------ the checkout
export const git = (args: readonly string[], cwd?: string): string =>
    execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hasPlaywright = (dir: string | null | undefined): dir is string =>
    typeof dir === 'string' &&
    dir.length > 0 &&
    exists(path.join(dir, 'node_modules', 'playwright-core', 'package.json'));
/**
 * The trezor-suite checkout whose node_modules provide playwright-core and Electron and whose
 * .git has the revisions to build: --repo, $SUITE_REPO, the current checkout, then the main
 * checkout behind the current worktree (app-created worktrees often have no node_modules).
 */
export const repoRoot = (explicit?: string | null, cwd: string = process.cwd()): string => {
    const candidates: (string | null | undefined)[] = [explicit, process.env.SUITE_REPO];
    try {
        candidates.push(git(['rev-parse', '--show-toplevel'], cwd));
    } catch {
        // not inside a checkout
    }
    candidates.push(mainCheckout(cwd));
    for (const c of candidates) if (hasPlaywright(c)) return path.resolve(c);
    throw new Error(
        `no trezor-suite checkout with node_modules/playwright-core (tried ${candidates.filter(Boolean).join(', ') || 'nothing'}); pass --repo or set SUITE_REPO`,
    );
};
/** Resolve a package file from the checkout's node_modules (resolution only, nothing is executed). */
export const resolveFromRepo = (repo: string, specifier: string): string =>
    createRequire(path.join(repo, 'package.json')).resolve(specifier);
/** Import a package from the checkout (playwright-core, electron, source-map): its default export or namespace. */
export const importFromRepo = async (repo: string, specifier: string): Promise<unknown> => {
    const mod: unknown = await import(pathToFileURL(resolveFromRepo(repo, specifier)).href);

    return typeof mod === 'object' && mod !== null && 'default' in mod && mod.default !== undefined ? mod.default : mod;
};
export const playwright = async (repo: string): Promise<PlaywrightModule> => {
    const pw = await importFromRepo(repo, 'playwright-core');
    if (!isPlaywrightModule(pw)) throw new Error(`playwright-core from ${repo} lacks chromium or _electron exports`);

    return pw;
};

// ------------------------------------------------------------------ build profiles
/**
 * How a side is built: run.json `build.profile` for every side, or build.ts --profile (with --sides,
 * for some sides only: a build-config A/B of one commit). Each profile builds in its own clone, so
 * both can sit in the cache side by side.
 *   release  IS_CODESIGN_BUILD=true — what users install: no redux-logger (which logs every
 *            dispatch, and with CDP's Runtime domain on, previews the logged states and keeps them
 *            reachable), production endpoints, analytics and logger isDev off. The bundled
 *            message-system config is signed with the development key (the production key never
 *            leaves CI), so its codesign check rejects it: no message-system banners on either side.
 *   preview  IS_CODESIGN_BUILD unset — what CI previews (dev.suite.sldev.cz) and the e2e builds are.
 */
// `shared`: the profile of shared/builds.ts that builds it (which sets the variables), and names its clones
export const PROFILES: Record<BuildProfileName, { codesign: boolean; shared: 'release' | 'plain' }> = {
    release: { codesign: true, shared: 'release' },
    preview: { codesign: false, shared: 'plain' },
};
export const DEFAULT_PROFILE: BuildProfileName = 'release';
/** The run's build profile: --profile, run.json build.profile, else release. */
export const profileOf = (run: RunFile | null | undefined, flag?: string | null): BuildProfileName => {
    const raw = flag || run?.build?.profile || DEFAULT_PROFILE;
    const parsed = BuildProfileNameSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`unknown build profile ${raw} (${Object.keys(PROFILES).join(' | ')})`);

    return parsed.data;
};

// ------------------------------------------------------------------ sides
/**
 * A side is { label, rev, sha, buildSha, profile, clone, web, desktop, fingerprint, url, variant,
 * patch, markers }: `web` is a production web build dir, `desktop` a built suite/desktop-app dir,
 * `url` a deployed preview. revs.ts pins rev; build.ts fills sha, buildSha (the commit the bundle
 * carries: sha, or the variant's own commit), profile, clone, web, desktop and fingerprint.
 */
export const sideOf = (run: LoadedRun, key: string | null | undefined): ResolvedSide => {
    const s = key ? run.sides[key] : undefined;
    if (!key || !s)
        throw new Error(`run.json has no side "${key ?? ''}" (sides: ${Object.keys(run.sides).join(', ')})`);
    const web = resolveIn(run.dir, s.web);
    const desktop = resolveIn(run.dir, s.desktop);

    return {
        ...s,
        key,
        ...(web !== undefined ? { web } : {}),
        ...(desktop !== undefined ? { desktop } : {}),
    };
};

/** The commit a side's bundle carries: build.ts's buildSha (a variant's own commit) or sha; null for a preview. */
export const sideCommit = (s: RunSide | null | undefined): string | null => (s ? s.buildSha || s.sha || null : null);
/**
 * Desktop sides built with another bridge port than run.json `bridgePort` asks for (build.ts records it per side):
 * ["A 21328", …]. Adding or removing bridgePort after building leaves the old builds on disk until build.ts runs.
 */
export const bridgePortMismatch = (run: RunFile, keys: readonly string[] = Object.keys(run.sides)): string[] => {
    const want = Number(run.bridgePort) || null;
    const out: string[] = [];
    for (const k of keys) {
        const s = run.sides[k];
        if (s?.desktop && (Number(s.bridgePort) || null) !== want) {
            out.push(`${k} ${s.bridgePort || 21328}`);
        }
    }

    return out;
};
/** The commit a session ran: what the page reported (env.build), else what the runner was told. */
export const sessionCommit = (d: SessionRecordBrief | null | undefined): string | null =>
    d?.env?.build?.commit || d?.meta?.buildSha || d?.meta?.sha || null;

// ------------------------------------------------------------------ statistics
export type { SummaryStats };

export const finite = (a: readonly unknown[]): number[] =>
    a.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
const nearestRank = (sorted: readonly number[], p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? 0;
export const summarize = (values: readonly unknown[]): SummaryStats | null => {
    const v = finite(values).toSorted((a, b) => a - b);
    const min = v[0];
    const max = v.at(-1);
    if (min === undefined || max === undefined) return null;
    const avg = v.reduce((s, x) => s + x, 0) / v.length;

    return {
        n: v.length,
        p50: nearestRank(v, 50),
        p75: nearestRank(v, 75),
        p90: nearestRank(v, 90),
        min,
        max,
        mean: +avg.toFixed(3),
    };
};
export const median = (values: readonly unknown[]): number | null => {
    const v = finite(values).toSorted((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    const hi = v[m];
    if (hi === undefined) return null;
    if (v.length % 2) return hi;
    const lo = v[m - 1];

    return lo === undefined ? null : (lo + hi) / 2;
};
export const mean = (v: readonly number[]): number | null =>
    v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
/** Least-squares line through the points: { slope, intercept }, or null under two distinct x. */
export const linearFit = (
    xs: readonly number[],
    ys: readonly number[],
): { slope: number; intercept: number } | null => {
    if (xs.length < 2 || xs.length !== ys.length) return null;
    const mx = mean(xs);
    const my = mean(ys);
    if (mx === null || my === null) return null;
    let sxx = 0;
    let sxy = 0;
    for (const [i, x] of xs.entries()) {
        const y = ys[i];
        if (y === undefined) return null;
        sxx += (x - mx) ** 2;
        sxy += (x - mx) * (y - my);
    }
    if (!sxx) return null;
    const slope = sxy / sxx;

    return { slope, intercept: my - slope * mx };
};
const binom = (n: number, k: number): number => {
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;

    return Math.round(r);
};
/**
 * Two-sided permutation p-value for the difference of means of two small samples (here: one
 * value per page session). Exact up to 200k splits, Monte Carlo (fixed seed) beyond.
 */
export const permutationP = (a: readonly unknown[], b: readonly unknown[]): number | null => {
    const fa = finite(a);
    const fb = finite(b);
    if (fa.length < 2 || fb.length < 2) return null;
    const mA = mean(fa);
    const mB = mean(fb);
    if (mA === null || mB === null) return null;
    const all = fa.concat(fb);
    const n = all.length;
    const k = fa.length;
    const total = all.reduce((s, x) => s + x, 0);
    const obs = Math.abs(mA - mB);
    const diff = (s: number): number => Math.abs(s / k - (total - s) / (n - k));
    let extreme = 0;
    let count = 0;
    if (binom(n, k) <= 200000) {
        const idx = Array.from({ length: k }, (_, i) => i);
        for (;;) {
            const s = idx.reduce((t, i) => t + (all[i] ?? 0), 0);
            if (diff(s) >= obs - 1e-9) extreme += 1;
            count += 1;
            let i = k - 1;
            while (i >= 0 && idx[i] === n - k + i) i -= 1;
            if (i < 0) break;
            const nextVal = (idx[i] ?? 0) + 1;
            idx[i] = nextVal;
            for (let j = i + 1; j < k; j++) idx[j] = (idx[j - 1] ?? 0) + 1;
        }
    } else {
        let seed = 12345;
        const rnd = (): number => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;

            return seed / 0x7fffffff;
        };
        for (; count < 20000; count++) {
            const pool = all.slice();
            let s = 0;
            for (let j = 0; j < k; j++) {
                const r = j + Math.floor(rnd() * (n - j));
                const pj = pool[j] ?? 0;
                const pr = pool[r] ?? 0;
                pool[j] = pr;
                pool[r] = pj;
                s += pr;
            }
            if (diff(s) >= obs - 1e-9) extreme += 1;
        }
    }

    return +(extreme / count).toFixed(4);
};
/** The p-quantile of the finite values (linear interpolation), null when there are none. */
export const quantile = (values: readonly unknown[], p: number): number | null => {
    const s = finite(values).toSorted((x, y) => x - y);
    if (!s.length) return null;
    const i = (s.length - 1) * p;
    const lo = Math.floor(i);
    const vLo = s[lo];
    const vHi = s[Math.ceil(i)];
    if (vLo === undefined || vHi === undefined) return null;

    return vLo + (vHi - vLo) * (i - lo);
};
/**
 * A 95 % bootstrap interval of median(b) − median(a): both sides resampled with replacement, seeded so the same data
 * always gives the same interval. Null below 3 values a side.
 */
export const bootstrapCI = (a: readonly unknown[], b: readonly unknown[], n = 4000): [number, number] | null => {
    const fa = finite(a);
    const fb = finite(b);
    if (fa.length < 3 || fb.length < 3) return null;
    let seed = 7;
    const rnd = (): number => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;

        return seed / 0x7fffffff;
    };
    const d: number[] = [];
    for (let i = 0; i < n; i++) {
        const ra = fa.map(() => fa[Math.floor(rnd() * fa.length)] ?? 0);
        const rb = fb.map(() => fb[Math.floor(rnd() * fb.length)] ?? 0);
        const ma = median(ra);
        const mb = median(rb);
        if (ma !== null && mb !== null) d.push(mb - ma);
    }
    const lo = quantile(d, 0.025);
    const hi = quantile(d, 0.975);

    return lo !== null && hi !== null ? [lo, hi] : null;
};
// every session median of one side beyond every session median of the other (needs >= 2 a side)
export const separated = (a: readonly unknown[], b: readonly unknown[]): Separation | null => {
    const fa = finite(a);
    const fb = finite(b);
    if (fa.length < 2 || fb.length < 2) return null;
    if (Math.max(...fb) < Math.min(...fa)) return 'B lower';
    if (Math.min(...fb) > Math.max(...fa)) return 'B higher';

    return 'overlap';
};
// a direction is called only when every session separates and that is unlikely by chance
// (p <= 0.1 needs at least 5 sessions in total: 2 v 3 reaches 0.1, 4 v 4 separated is p 0.029)
export const CALL_P = 0.1;
export const called = (d: { separated?: string | null; p?: number | null } | null | undefined): boolean =>
    Boolean(d?.separated && d.separated !== 'overlap' && d.p !== null && d.p !== undefined && d.p <= CALL_P);
/** The smallest p permutationP can give these session counts (2 v 2: 0.333, 2 v 3: 0.1, 4 v 4: 0.029). */
export const minP = (nA: number, nB: number): number =>
    nA < 2 || nB < 2
        ? 1
        : (permutationP(
              Array.from({ length: nA }, (_, i) => i),
              Array.from({ length: nB }, (_, i) => 1e6 + i),
          ) ?? 1);
// a paired control lands when the metric moves by roughly this share of the injected cost
export const LANDED_PCT: readonly [number, number] = [70, 110];

export interface ControlLandingEntry {
    landedPct?: number | null;
}
export interface ControlSessionEntry {
    landed: Record<string, ControlLandingEntry | undefined>;
    neighbour?: ControlLandingEntry | null;
    trend?: ControlLandingEntry | null;
    pairs?: number | null;
}
export interface ControlRange {
    range: [number, number];
    median: number;
}
export type ControlBasis = 'neighbour' | 'trend' | 'naive';
export type ControlVerdictState = 'underpowered' | 'failed' | 'inconclusive' | 'landed';
export interface ControlVerdict extends ControlRange {
    sessions: number;
    pairs: number | null;
    basis: ControlBasis;
    trend?: ControlRange;
    naive?: ControlRange;
    state: ControlVerdictState;
}

/** A session's naive landing: the % of the injected cost its total.taskMs moved (median inject − median plain). */
export const naiveLanding = (c: ControlSessionEntry): number | null | undefined =>
    (c.landed['total.taskMs'] ?? Object.values(c.landed)[0])?.landedPct;
const hasLanding = (c: ControlSessionEntry, k: 'neighbour' | 'trend'): boolean => {
    const entry = c[k];

    return Boolean(entry && typeof entry.landedPct === 'number' && Number.isFinite(entry.landedPct));
};
/**
 * A session's landing as the verdict reads it: against its plain neighbours (`neighbour`: each injected
 * iteration against the plain ones around it, median per session) when aggregate could pair them;
 * else against the plain iterations' trend (`trend`, the cross-check); else the naive one (records
 * aggregated before either existed).
 */
export const controlLanding = (c: ControlSessionEntry): number | null | undefined =>
    hasLanding(c, 'neighbour') ? c.neighbour?.landedPct : hasLanding(c, 'trend') ? c.trend?.landedPct : naiveLanding(c);
const rangeOf = (pcts: readonly number[]): ControlRange => ({
    range: [Math.min(...pcts), Math.max(...pcts)],
    median: Math.round(median(pcts) ?? 0),
});
/**
 * A paired control's verdict over its sessions (R.control of a pass x rate; a session's landing is
 * controlLanding, `pairs` its inject / no-inject iterations). `basis` says which landing decided
 * ('neighbour', 'trend' or 'naive': the first every session has); `trend` and `naive` keep the other
 * ranges next to it.
 * One session swings about ±30 points, so only a consistent miss reads as a broken rig:
 *   underpowered  a session has fewer than 3 pairs — raise ctl k; not a failure
 *   failed        every session misses LANDED_PCT on the same side
 *   inconclusive  the sessions straddle the band, or their median is outside it
 *   landed        every session inside the band
 */
export const controlVerdict = (
    control: Record<string, readonly ControlSessionEntry[]> | null | undefined,
): ControlVerdict | null => {
    const all = Object.values(control ?? {}).flat();
    const basis: ControlBasis =
        all.length && all.every(c => hasLanding(c, 'neighbour'))
            ? 'neighbour'
            : all.length && all.every(c => hasLanding(c, 'trend'))
              ? 'trend'
              : 'naive';
    const rows = all.map(c => ({
        pct: basis === 'naive' ? naiveLanding(c) : c[basis]?.landedPct,
        pairs: c.pairs,
    }));
    const pcts = finite(rows.map(r => r.pct));
    if (!pcts.length) return null;
    const [lo, hi] = LANDED_PCT;
    const pairs = finite(rows.map(r => r.pairs));
    const base = rangeOf(pcts);
    const minPairs = pairs.length ? Math.min(...pairs) : null;
    const med = base.median;
    const state: ControlVerdictState =
        minPairs !== null && minPairs < 3
            ? 'underpowered'
            : pcts.every(x => x < lo) || pcts.every(x => x > hi)
              ? 'failed'
              : pcts.some(x => x < lo || x > hi) || med < lo || med > hi
                ? 'inconclusive'
                : 'landed';
    const trend = finite(all.map(c => (hasLanding(c, 'trend') ? c.trend?.landedPct : null)));
    const naive = finite(all.map(naiveLanding));

    return {
        ...base,
        sessions: pcts.length,
        pairs: minPairs,
        basis,
        ...(basis === 'neighbour' && trend.length ? { trend: rangeOf(trend) } : {}),
        ...(basis !== 'naive' && naive.length ? { naive: rangeOf(naive) } : {}),
        state,
    };
};
/** "control inconclusive (sessions 66–125 %, median 110 %) — …", the same words in aggregate and report. */
export const controlText = (v: ControlVerdict, where = ''): string => {
    const other = (r: ControlRange | undefined, name: string): string =>
        r ? `; ${name} ${r.range[0]}–${r.range[1]} %` : '';
    const basisPrefix =
        v.basis === 'neighbour' ? 'paired with neighbours, ' : v.basis === 'trend' ? 'trend-corrected, ' : '';
    const nums = `${basisPrefix}sessions ${v.range[0]}–${v.range[1]} %, median ${v.median} %${other(v.trend, 'trend fit')}${other(v.naive, 'naive')}`;
    const at = where ? ` ${where}` : '';
    switch (v.state) {
        case 'underpowered':
            return `control${at} underpowered (${v.pairs ?? '?'} pairs a session; ${nums}) — raise ctl k`;
        case 'failed':
            return `control${at} did not land (${nums}; want ${LANDED_PCT[0]}–${LANDED_PCT[1]} %) — fix the rig before adding sessions`;
        case 'inconclusive':
            return `control${at} inconclusive (${nums}) — add ctl sessions if a verdict depends on the rig's resolution`;
        case 'landed':
            return `control${at} landed (${nums})`;
    }
};

// ------------------------------------------------------------------ metrics
export const isMs = (k: string): boolean => /(Ms|\.ms)$/.test(k) || /lag|frame(P|Max)/.test(k);
// probe counts that follow timing, so not deterministic
const TIMING_COUNTS = new Set([
    'frames',
    'framesOver50',
    'framesOver100',
    'lagOver50',
    'longTasks',
    'loafs',
    'interactions',
]);
/** Deterministic counts: commits, layouts, fibers, the scenario's own numbers. */
export const isCount = (k: string): boolean =>
    !isMs(k) && !/MiB$|\.cls$/.test(k) && !TIMING_COUNTS.has(k.split('.').at(-1) ?? '');
/** The headline metrics the report's automatic verdict cards use. */
export const verdictMetrics = <T>(headline: readonly T[] | null | undefined): T[] => (headline ?? []).slice(0, 4);
export const ROLES: readonly Role[] = RoleSchema.options;
/**
 * What a pass is for: plan.json's `role` (counts | trial | timing | control), else inferred from
 * the session meta (cfg.fiberStats -> counts, altInject -> control) and the name (counts?…,
 * pilot/smoke/trial…). Only a timing pass can carry a verdict.
 */
export const passRole = (name: string, meta?: SessionMetaRecord | null, planPass?: PlanPass | null): Role => {
    if (planPass?.role) {
        const parsed = RoleSchema.safeParse(planPass.role);
        if (parsed.success) return parsed.data;
    }
    if (meta?.cfg?.['fiberStats']) return 'counts';
    if (meta?.altInject) return 'control';
    if (/^counts?\b/i.test(name)) return 'counts';
    if (/^(pilot|smoke|trial)\b/i.test(name)) return 'trial';

    return 'timing';
};
/** Role lookup for a run's file passes, explicit roles from the plan's passes first. */
export const roleResolver =
    (planPasses?: readonly PlanPass[] | null): ((name: string, meta?: SessionMetaRecord | null) => Role) =>
    (name: string, meta?: SessionMetaRecord | null): Role =>
        passRole(
            name,
            meta,
            (planPasses ?? []).find(p => p.name === name && !p.extends),
        );

export interface CountRateSummary {
    sides: Record<string, unknown>;
    metrics: Record<string, SummaryMetric | undefined>;
}
/** Rows for a counting pass: the headline's counts, then any other count whose sides differ. */
export const countKeys = (R: CountRateSummary, headline?: readonly { key: string }[] | null): string[] => {
    const sides = Object.keys(R.sides);
    const differs = (k: string): boolean =>
        new Set(sides.map(s => metricSide(R.metrics[k], s)?.stats?.p50 ?? null)).size > 1;
    const head = (headline ?? []).map(h => h.key).filter(k => Boolean(R.metrics[k]) && isCount(k));

    return head.concat(Object.keys(R.metrics).filter(k => !head.includes(k) && isCount(k) && differs(k))).slice(0, 20);
};

// ------------------------------------------------------------------ sessions
export const SESSION_FILE = /^(.+)-(\d+)-([A-Za-z0-9]+)\.json$/;
/**
 * Spare targets every session seeds (RUN.spares) for iterations the performance-core watchdog
 * discards and retries with the next it.n — and the session's discard budget. A constant: the
 * seeded wallet must not depend on any flag. Sessions record it as meta.spares.
 */
export const SPARES = 8;
// run.ts flags that are not the pass's configuration: never in meta.argv, never compared
const NOT_PASS = /^--(run|side|out|repo|progress|role|slot|pcore[\w-]*|max-ecore-[\w-]+)=/;
/** The arguments that identify a pass's configuration (meta.argv; plan.ts compares them). */
export const passArgv = (argv: readonly string[]): string[] => argv.filter(a => !NOT_PASS.test(a));

// ------------------------------------------------------------------ progress and ETA
/**
 * One session's position from its progress snapshot: "measure 4x it 5/8 load", or while the
 * performance-core gate waits "pcore-wait 4x it 5/8 · waiting for a performance core · 1 of 4 free · 0:40".
 */
export const progressText = (p: SessionProgress | null | undefined, now: number = Date.now()): string => {
    if (!p) return 'starting';
    // waiting for the machine slot (rig/locks.mjs): another run's session or build has the machine
    if (p.stage === 'queued') {
        const q = p.queue;
        const since = q?.since ? ` · ${dur(now - Date.parse(q.since))}` : '';
        const ahead = q?.ahead ?? 0;

        return `queued for the machine${q?.holder ? ` · ${q.holder}` : ''}${ahead > 1 ? ` · ${ahead} ahead` : ''}${since}`;
    }
    const perRate =
        p.stage !== undefined &&
        ['calibrate', 'idle', 'warm-up', 'measure', 'profile', 'pcore-wait', 'ready'].includes(p.stage);
    const iter =
        perRate && typeof p.iteration === 'number' && Number.isInteger(p.iteration)
            ? `it ${p.iteration + 1}/${p.k ?? '?'}`
            : null;
    const g = p.gate;
    const gateSinceMs =
        typeof g?.since === 'number' ? g.since : typeof g?.since === 'string' ? Date.parse(g.since) : NaN;
    const waited = Number.isFinite(gateSinceMs) ? dur(now - gateSinceMs) : null;
    const gate =
        p.stage === 'pcore-wait' && g
            ? `· waiting for a performance core · ${g.free ?? '–'} of ${g.total ?? '?'} free · ${waited ?? '–'}`
            : p.stage === 'ready' && g
              ? `· ready check, attempt ${(g.attempts ?? 0) + 1} (last ${Math.round((g.share ?? 0) * 100)} % on P, ${g.ghz ?? '?'} GHz${g.ref ? ` of ${g.ref}` : ''}) · ${waited ?? '–'}`
              : null;

    return [p.stage, perRate && p.rate ? `${p.rate}x` : null, iter, iter && !gate ? p.phase : null, gate]
        .filter((x): x is string => Boolean(x))
        .join(' ');
};

export interface PlanSessionRef {
    id: string;
    base: string;
    side: string;
    n: number;
}
/**
 * A plan's sessions per pass name: [{ id, base, side, n }], numbered per side inside the file pass
 * (A1 B1 B2 A2); a pass that extends another continues that pass's numbers wherever it stands.
 */
export const planSessions = (passes: readonly PlanPass[]): Record<string, PlanSessionRef[]> => {
    const counters: Record<string, Record<string, number>> = {};
    const out: Record<string, PlanSessionRef[]> = {};
    for (const p of passes.filter(x => !x.extends).concat(passes.filter(x => Boolean(x.extends)))) {
        const base = p.extends || p.name;
        const seen = (counters[base] ??= {});
        out[p.name] = (p.order || 'ABBA').split('').map(side => {
            const n = (seen[side] = (seen[side] ?? 0) + 1);

            return { id: `${base}-${n}-${side}`, base, side, n };
        });
    }

    return out;
};
/** A cfg as a comparable string (key order does not matter). */
export const cfgKey = (cfg: Record<string, unknown> | null | undefined): string => {
    const c = cfg ?? {};

    return JSON.stringify(
        Object.keys(c)
            .sort()
            .map(k => [k, c[k]]),
    );
};

export interface TimingHistoryEntry extends SessionTiming {
    id: string;
    pass: string;
    role: Role;
    cfg: Record<string, unknown> | undefined;
    target: string;
    side: string;
    k: number | undefined;
    rates: number[] | undefined;
    finished: string | null | undefined;
}
/**
 * meta.timing of every complete session in out/ (run.ts writes it): what the ETA learns from.
 * `pass` is the file's pass, so a pass that extends main counts as main; `roleOf(name, meta)`
 * gives its role (roleResolver of the plan's passes).
 */
export const timingHistory = (
    outDir: string,
    roleOf: (name: string, meta?: SessionMetaRecord | null) => Role = passRole,
): TimingHistoryEntry[] => {
    const out: TimingHistoryEntry[] = [];
    for (const f of exists(outDir) ? fs.readdirSync(outDir) : []) {
        const m = f.match(SESSION_FILE);
        if (!m?.[1] || !m[3]) continue;
        const d = tryReadJsonFile(SessionRecordBriefSchema, path.join(outDir, f));
        const t = d?.complete === true ? d.meta?.timing : null;
        if (t && Number.isFinite(t.durationMs)) {
            out.push({
                ...t,
                id: f.slice(0, -5),
                pass: m[1],
                role: roleOf(m[1], d?.meta),
                cfg: d?.meta?.cfg,
                target: d?.meta?.target || 'web',
                side: m[3],
                k: d?.meta?.k,
                rates: d?.meta?.rates,
                finished: d?.meta?.finished,
            });
        }
    }

    return out;
};

export interface EtaShape {
    pass: string;
    role: Role;
    cfg?: Record<string, unknown>;
    k: number;
    rates: readonly number[];
    target?: string;
}
export interface EtaEstimate {
    ms: number;
    rough: boolean;
}
export interface EtaModel {
    empty: boolean;
    iterAt: (s: EtaShape, rate: number) => EtaEstimate | null;
    overheadAt: (s: EtaShape) => EtaEstimate | null;
    sessionEst: (s: EtaShape, own?: Record<string, readonly number[]>) => EtaEstimate | null;
    leftEst: (
        s: EtaShape,
        p: SessionProgress | null | undefined,
        startedMs: number,
        now?: number,
    ) => EtaEstimate | null;
    refIter: (s: EtaShape, rate: number) => number | null;
}

/**
 * Session duration: overhead (fixed + per rate) + per rate, k x the wall time of one iteration at
 * that rate (the warm-up iterations are part of k). Learned from finished sessions in pools, in
 * order: the same pass; the same role, cfg and target; the same cfg and target in any measured role
 * (the size pilot plan.ts runs per cfg is a trial pass); any timing or trial pass; counts and
 * controls last. Iteration time follows the workload's size, so an estimate from another cfg (one
 * of the last two pools), or one that needs a rate ratio never measured, is `rough`; plan.ts
 * re-estimates a pass from its own first iterations as they finish.
 * A rate a pool has not run scales a rate it has by their ratio in sessions that ran both (1 if
 * none: wall time per iteration barely follows the throttle, 3.0-4.0 s at 1x vs 3.7-4.1 s at 4x).
 * Without history every estimate is null: say "ETA after the first session" instead of guessing.
 * s = { pass, role, cfg, k, rates, target }; estimates are { ms, rough } or null.
 */
export const ROUGH_POOL = 3;
export const etaModel = (history: readonly TimingHistoryEntry[]): EtaModel => {
    const sameTarget = (h: TimingHistoryEntry, s: EtaShape): boolean => !s.target || (h.target || 'web') === s.target;
    const sameCfg = (h: TimingHistoryEntry, s: EtaShape): boolean =>
        cfgKey(h.cfg) === cfgKey(s.cfg) && sameTarget(h, s);
    const pools = (s: EtaShape): readonly TimingHistoryEntry[][] => [
        history.filter(h => h.pass === s.pass),
        history.filter(h => h.role === s.role && sameCfg(h, s)),
        history.filter(h => h.role !== 'counts' && sameCfg(h, s)),
        history.filter(h => h.role === 'timing' || h.role === 'trial'),
        [...history],
    ];
    const samples = (pool: readonly TimingHistoryEntry[], rate: number | string): number[] =>
        pool.flatMap(h => h.iterMs?.[String(rate)] ?? []);
    // per-iteration time at rate a / at rate b, from sessions that ran both
    const ratio = (a: number, b: number): { x: number; known: boolean } => {
        const ka = String(a);
        const kb = String(b);
        const r = finite(
            history.map(h => {
                const va = h.iterMs?.[ka];
                const vb = h.iterMs?.[kb];
                if (!va?.length || !vb?.length) return null;
                const ma = median(va);
                const mb = median(vb);

                return ma !== null && mb !== null && mb !== 0 ? ma / mb : null;
            }),
        );
        const med = median(r);

        return med !== null ? { x: med, known: true } : { x: 1, known: false };
    };
    const iterAt = (s: EtaShape, rate: number): EtaEstimate | null => {
        for (const [i, pool] of pools(s).entries()) {
            const v = samples(pool, rate);
            if (v.length) {
                const m = median(v);
                if (m !== null) return { ms: m, rough: i >= ROUGH_POOL };
            }
            const seen = [
                ...new Set(
                    pool.flatMap(h => {
                        const im = h.iterMs;
                        if (!im) return [];

                        return Object.keys(im).filter(r => (im[r]?.length ?? 0) > 0);
                    }),
                ),
            ].map(Number);
            const near = seen.toSorted((a, b) => Math.abs(Math.log(a / rate)) - Math.abs(Math.log(b / rate)))[0];
            if (near === undefined) continue;
            const nearMed = median(samples(pool, near));
            if (nearMed === null) continue;
            const r = ratio(rate, near);

            return { ms: nearMed * r.x, rough: i >= ROUGH_POOL || !r.known };
        }

        return null;
    };
    // overhead = fixed + per rate x rates, from the medians of sessions with the fewest and the most
    // rates; with one rate count only, all of it is per rate
    const overheadAt = (s: EtaShape): EtaEstimate | null => {
        for (const [i, pool] of pools(s).entries()) {
            const by = Object.groupBy(
                pool.filter(h => typeof h.overheadMs === 'number' && Number.isFinite(h.overheadMs) && h.rates?.length),
                h => h.rates?.length ?? 0,
            );
            const ns = Object.keys(by)
                .map(Number)
                .sort((a, b) => a - b);
            const n1 = ns[0];
            const n2 = ns.at(-1);
            if (n1 === undefined || n2 === undefined) continue;
            const med = (n: number): number => median((by[n] ?? []).map(h => h.overheadMs)) ?? 0;
            const perRate = n1 === n2 ? med(n1) / n1 : Math.max(0, (med(n2) - med(n1)) / (n2 - n1));
            const fixed = n1 === n2 ? 0 : Math.max(0, med(n1) - perRate * n1);

            return { ms: fixed + perRate * s.rates.length, rough: i >= ROUGH_POOL };
        }

        return null;
    };
    const perIter = (s: EtaShape, own: Record<string, readonly number[]>, r: number): EtaEstimate | null => {
        const ownR = own[String(r)];
        if (ownR?.length) {
            const m = median(ownR);
            if (m !== null) return { ms: m, rough: false };
        }

        return iterAt(s, r);
    };
    /** own = a running session's iterMs, preferred where it has them */
    const sessionEst = (s: EtaShape, own: Record<string, readonly number[]> = {}): EtaEstimate | null => {
        const o = overheadAt(s);
        if (!o) return null;
        let { ms, rough } = o;
        for (const r of s.rates) {
            const it = perIter(s, own, r);
            if (!it) return null;
            ms += s.k * it.ms;
            rough ||= it.rough;
        }

        return { ms: Math.round(ms), rough };
    };
    /** What is left of a running session (p = its progress): never less than its iterations left. */
    const leftEst = (
        s: EtaShape,
        p: SessionProgress | null | undefined,
        startedMs: number,
        now: number = Date.now(),
    ): EtaEstimate | null => {
        const own: Record<string, readonly number[]> = p?.iterMs ?? {};
        const est = sessionEst(s, own);
        let iters: EtaEstimate | null = { ms: 0, rough: false };
        for (const r of s.rates) {
            const left = Math.max(0, s.k - (own[String(r)]?.length ?? 0));
            const it = left ? perIter(s, own, r) : { ms: 0, rough: false };
            if (!it) {
                iters = null;
                break;
            }
            iters.ms += left * it.ms;
            iters.rough ||= it.rough;
        }
        if (!est) return iters && { ms: Math.round(iters.ms), rough: iters.rough };

        return { ms: Math.round(Math.max(est.ms - (now - startedMs), iters ? iters.ms : 0)), rough: est.rough };
    };

    /**
     * One iteration's wall time for this workload from the exact pools only (the pass itself, or the
     * size pilot of its cfg and target): at this rate, else the longest of the rates measured (wall
     * time per iteration barely follows the throttle). null when only other workloads ran.
     */
    const refIter = (s: EtaShape, rate: number): number | null => {
        for (const pool of pools(s).slice(0, ROUGH_POOL)) {
            const v = samples(pool, rate);
            if (v.length) return median(v);
            const other = finite(
                [...new Set(pool.flatMap(h => Object.keys(h.iterMs ?? {})))]
                    .map(r => samples(pool, r))
                    .filter(x => x.length > 0)
                    .map(median),
            );
            if (other.length) return Math.max(...other);
        }

        return null;
    };

    return { empty: !history.length, iterAt, overheadAt, sessionEst, leftEst, refIter };
};
/** An estimate as text: '2:31', '~2:31' when rough, '–' when unknown. */
export const estText = (e: { ms: number; rough?: boolean } | null | undefined, hours = false): string =>
    e ? `${e.rough ? '~' : ''}${dur(e.ms, hours)}` : '–';

// ------------------------------------------------------------------ misc
export const sleep = (ms: number): Promise<void> => delay(ms);
export const hhmmss = (): string => new Date().toTimeString().slice(0, 8);
export const log = (...a: unknown[]): void => console.log(hhmmss(), ...a);
export const loadavg = (): number[] => os.loadavg().map(x => +x.toFixed(2));
/**
 * The power source and Low Power Mode, for the timing gate (plan.ts), each session's record and
 * preflight: { source: 'ac' | 'battery' | 'unknown', lowPower: true | false | null, ok, text }.
 * macOS: `pmset -g batt` ("Now drawing from 'AC Power'" / 'Battery Power') and `pmset -g`
 * (lowpowermode 1, or powermode 1 on Macs with a power-mode setting; the Bash sandbox hides those
 * lines: null). A battery or Low Power Mode clocks the cores differently: `ok` is false and timing
 * waits. PERF_AB_POWER=ac | battery | lowpower overrides the reading (to test the gate unplugged
 * or plugged in).
 */
export const powerState = (): PowerState => {
    const forced = (process.env.PERF_AB_POWER ?? '').toLowerCase();
    let source: PowerSource = 'unknown';
    let lowPower: boolean | null = null;
    const isForced = forced === 'ac' || forced === 'battery' || forced === 'lowpower';
    if (isForced) {
        source = forced === 'battery' ? 'battery' : 'ac';
        lowPower = forced === 'lowpower';
    } else if (process.platform === 'darwin') {
        try {
            const batt = execFileSync('pmset', ['-g', 'batt'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 5000,
            });
            source = /'AC Power'/.test(batt) ? 'ac' : /'Battery Power'/.test(batt) ? 'battery' : 'unknown';
            const g = execFileSync('pmset', ['-g'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 5000,
            });
            // powermode: 0 automatic, 1 low power, 2 high power
            const m = g.match(/^\s*lowpowermode\s+(\d)/m) ?? g.match(/^\s*powermode\s+(\d)/m);
            if (m) lowPower = m[1] === '1';
        } catch {
            // no pmset (or it failed): unknown, which never blocks
        }
    }
    const ok = source !== 'battery' && lowPower !== true;
    const sourceText = source === 'ac' ? 'AC power' : source === 'battery' ? 'battery' : 'power source unknown';
    const text = `${sourceText}${lowPower ? ', Low Power Mode' : ''}${isForced ? ' (PERF_AB_POWER)' : ''}`;

    return { source, lowPower, ok, text, at: new Date().toISOString() };
};
/** A session's power record as one comparable word: 'ac', 'battery', 'ac+lowpower', … or null when unknown. */
export const powerKey = (p: { source?: string | null; lowPower?: boolean | null } | null | undefined): string | null =>
    p?.source && p.source !== 'unknown' ? `${p.source}${p.lowPower ? '+lowpower' : ''}` : null;
/** A duration as m:ss, h:mm:ss from an hour on (or always with `hours`); '–' when unknown. */
export const dur = (ms: number | null | undefined, hours = false): string => {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '–';
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');

    return h || hours ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
/** Time of day as HH:MM. */
export const clock = (t: number | string | Date): string => new Date(t).toTimeString().slice(0, 5);
