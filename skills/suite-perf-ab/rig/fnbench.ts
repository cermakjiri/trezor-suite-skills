/**
 * Function-level A/B of two revisions of Suite code in Node, for what the page rig cannot see: code
 * outside the renderer (the coinjoin backend in its Electron utility process, the main process, a
 * worker) or a pure function whose cost the app hides behind I/O, rendering or a timer.
 *
 *   node fnbench.ts --config=<file> [--run=<name|dir>] [--repo=<checkout>] [--sizes=S,M]
 *        [--only=build,plan,run,aggregate] [--dry] [--fresh] [--rebuild] [--sessions=<n>]
 *        [--rounds=<n>] [--budget=<minutes per size>] [--inputs=settled|fresh] [--slot=off] [--pcore=off]
 *
 * build      One esbuild bundle per variant from the checkout's real paths (ESM, Node target, native
 *            addons external, NODE_ENV=production). Every tracked repo file the bundle pulls in is
 *            served from git at the variant's revision, so the checkout's branch and edits do not
 *            leak in; node_modules and untracked (generated) files come from disk. A variant is a
 *            base revision plus per-file overrides, so a hybrid attributes a win to one file. Every
 *            override must land in the bundle, and A and B must bundle different code.
 * plan       One short process per variant and size times a cold and a few warm calls (a variant
 *            over the size's per-call cap is stopped, or skipped where it was too slow at a smaller
 *            size or the config's cost model predicts so). The plan then fits sessions x rounds x
 *            items into the size's time budget: fewer rounds (down to 2), fewer sessions (down to
 *            4), no hybrids or A/A copy, then without the slow side (which the cost model
 *            extrapolates).
 * run        One process per session, the first side alternating; each waits for AC power, holds the
 *            machine slot (shared/lock.ts) and starts with 2 performance cores free (pcore.ts). A
 *            sacrificial instance of the fastest variant's bundle is imported first and builds the
 *            inputs; then every item gets its own module instance (import('<bundle>?<item>'):
 *            separate JIT feedback) and its own compiled call glue. Inputs: every item its own copy
 *            (variants never share data), all settled by two full GCs before any call — or, with
 *            inputs: 'fresh', a new one per call built just before its block. Before timing, every
 *            instance's output must equal the reference's (isDeepStrictEqual), the reference must be
 *            deterministic, and settled inputs must come back unchanged and unfrozen. Rounds run in
 *            ABBA order; every block is timed as thread CPU (process.threadCpuUsage) and wall time
 *            per call (reps keep a block >= minBlockMs). Controls: an A/A copy (a second instance of
 *            one bundle with its own input, ~1.00) and a 2x block (one variant called twice, ~2.0).
 *            On macOS arm64 a block whose main thread provably ran on efficiency cores runs again.
 * aggregate  Per size, item and metric the session medians; every comparison as a ratio with its
 *            session range, the rig's Δ%, separation and permutation p (lib.ts) — called when the
 *            sessions separate and p <= 0.1 — plus the controls and the cost-model fit.
 *
 * Output in <run>/fnbench/: build.json, bundles/, calibration.json, plan.json, sessions/<size>-<n>.json,
 * summary.json, table.txt, status.json. Rerunning resumes: finished sessions of an unchanged plan stay.
 * Config, controls and traps: references/fnbench.md. Worked example: examples/fnbench-coinjoin/.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import { z } from 'zod';

import { errorMessage } from '../../../shared/errors.ts';
import { acquire, holderText, slotOff } from '../../../shared/lock.ts';
import { PackageJsonSchema, formatZodError, readJsonFile, tryReadJsonFile } from '../../../shared/parse.ts';
import {
    CALL_P,
    called,
    clock,
    dur,
    exists,
    git,
    importFromRepo,
    list,
    loadavg,
    log,
    median,
    minP,
    numArg,
    parseArgs,
    permutationP,
    powerKey,
    powerState,
    repoRoot,
    runDir,
    separated,
    sleep,
    strArg,
    writeJson,
    writeJsonSafe,
} from './lib.ts';
import { Pcore, helper } from './pcore.ts';
import { PcoreWatchLineSchema, type PcoreWatchSampleData, type PowerState, PowerStateSchema } from './schemas.ts';

const USAGE =
    'usage: node fnbench.ts --config=<file> [--run=<name|dir>] [--repo=<checkout>] [--sizes=S,M] [--only=build,plan,run,aggregate] [--dry] [--fresh] [--rebuild] [--sessions=<n>] [--rounds=<n>] [--budget=<minutes per size>] [--inputs=settled|fresh] [--slot=off] [--pcore=off]';

const SELF = import.meta.filename;
const TASKPOLICY = '/usr/sbin/taskpolicy';
// the measuring protocol, part of every plan key: bump it when a session would measure differently
const PROTOCOL = 4;

// what a config leaves out (references/fnbench.md has the whole schema)
const DEFAULTS = {
    sessions: 6,
    rounds: 8,
    budgetMin: 10,
    minBlockMs: 1,
    warmupMs: 200,
    warmupCalls: 100,
    gc: false,
    metric: 'cpu' as const,
    inputs: 'settled' as const,
    external: [] as string[],
    esbuild: {} as FnbenchEsbuildExtra,
    nodeArgs: [] as string[],
};
// the smallest plan the budget may cut to: 4 v 4 separated is p 0.029; one forward and one reversed round
const MIN_SESSIONS = 4;
const MIN_ROUNDS = 2;
// a size's per-call cap: the smallest plan (4 sessions x (2 rounds + the check + a warm-up call)) must fit its budget
const CAP_CALLS = MIN_SESSIONS * (MIN_ROUNDS + 2);
// a session's fixed cost besides calls: node start, the config and the sacrificial import
const START_MS = 400;
// controls: [in range] and [worth a look]; outside both they are off
const AA_OK: readonly [number, number] = [0.98, 1.02];
const AA_LOOK: readonly [number, number] = [0.95, 1.05];
const TWICE_OK: readonly [number, number] = [1.9, 2.1];
const TWICE_LOOK: readonly [number, number] = [1.8, 2.2];
const WALL_CPU_LOOK = 1.05;
const BORDER_P = 0.25;
// a block whose main thread ran on efficiency cores for more than max(E_MS, E_PCT % of its CPU) is run again, E_RETRIES times
const E_MS = 0.5;
const E_PCT = 2;
const E_RETRIES = 3;
// a block shorter than this is primed with one untimed block of the same item: its first call would
// otherwise refill the caches after whatever ran before it (~14 % of a 2 ms call), and that differs
// with the item's place in the round
const PRIME_MS = 50;
const PCORE_NEED = 2;
const PCORE_WAIT_MS = 900000;
const HEARTBEAT_MS = 30000;
// sessions measure on AC power without Low Power Mode, as plan.ts's: they wait, and past 10 min say to ask the user
const POWER_POLL_MS = 5000;
const POWER_ASK_MS = 600000;
const LOADERS: Record<string, string> = {
    '.ts': 'ts',
    '.mts': 'ts',
    '.cts': 'ts',
    '.tsx': 'tsx',
    '.js': 'js',
    '.mjs': 'js',
    '.cjs': 'js',
    '.jsx': 'jsx',
    '.json': 'json',
};
// esbuild's resolve order, for imports resolved against a variant's tree
const RESOLVE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json'];

// ------------------------------------------------------------------ public config contract (for fnbench.config.ts)
export type FnbenchMetric = 'cpu' | 'wall';
export type FnbenchInputsMode = 'settled' | 'fresh';
export type FnbenchSide = 'A' | 'B' | 'H';
export type FnbenchItemRole = 'variant' | 'aa' | 'twice';
export type FnbenchControlBand = 'ok' | 'look' | 'off';
export type FnbenchVerdict = 'called' | 'underpowered' | 'borderline' | 'settled';

export interface FnbenchMakeInputCtx<Mod = Record<string, unknown>> {
    mod: Mod;
    size: string;
    cacheDir: string;
}

export interface FnbenchVariantDef {
    base: string;
    files?: Record<string, string>;
}

export interface FnbenchSizeDef<Shape = Record<string, unknown>> {
    shape: Shape;
    inUse?: string;
    sessions?: number;
    rounds?: number;
    budgetMin?: number;
    items?: string[];
    reps?: number;
}

export interface FnbenchModelDef<Shape = Record<string, unknown>> {
    variant?: string;
    fit?: string[];
    cost: (shape: Shape) => number;
}

export interface FnbenchConfigInput<
    Shape = Record<string, unknown>,
    Input = unknown,
    Output = unknown,
    Mod = Record<string, unknown>,
> {
    name?: string;
    repo?: string;
    inUse?: string;
    revs: { A: string; B: string };
    variants?: Record<string, FnbenchVariantDef>;
    ref?: string;
    controls?: { aa?: string | false; twice?: string | false };
    entry: string | Record<string, string>;
    external?: string[];
    esbuild?: Record<string, unknown>;
    makeInput: (shape: Shape, ctx: FnbenchMakeInputCtx<Mod>) => Input | Promise<Input>;
    describe?: (input: Input, refOutput: Output) => Record<string, unknown>;
    call: (mod: Mod, input: Input) => Output | Promise<Output>;
    normalize?: (output: Output) => unknown;
    inputs?: FnbenchInputsMode;
    metric?: FnbenchMetric;
    sizes: Record<string, FnbenchSizeDef<Shape>>;
    sessions?: number;
    rounds?: number;
    budgetMin?: number;
    model?: FnbenchModelDef<Shape>;
    minBlockMs?: number;
    warmupMs?: number;
    warmupCalls?: number;
    gc?: boolean;
    nodeArgs?: string[];
}

// ------------------------------------------------------------------ runtime schemas & structural interfaces
const FnbenchMetricSchema = z.enum(['cpu', 'wall']);
const FnbenchInputsModeSchema = z.enum(['settled', 'fresh']);
const FnbenchSideSchema = z.enum(['A', 'B', 'H']);
const FnbenchItemRoleSchema = z.enum(['variant', 'aa', 'twice']);

type MakeInputFn = (shape: Record<string, unknown>, ctx: FnbenchMakeInputCtx) => unknown;
type CallFn = (mod: Record<string, unknown>, input: unknown) => unknown;
type DescribeFn = (input: unknown, output: unknown) => Record<string, unknown> | null | undefined;
type NormalizeFn = (output: unknown) => unknown;
type CostFn = (shape: Record<string, unknown>) => number;

type LoopFn = (
    call: CallFn,
    mod: Record<string, unknown>,
    inputs: readonly unknown[] | null,
    input: unknown,
    n: number,
    keep: unknown[],
) => unknown;

const FnbenchEsbuildExtraSchema = z.looseObject({
    external: z.exactOptional(z.array(z.string())),
    define: z.exactOptional(z.record(z.string(), z.string())),
    plugins: z.exactOptional(z.array(z.unknown())),
});
type FnbenchEsbuildExtra = z.infer<typeof FnbenchEsbuildExtraSchema>;

const FnbenchVariantDefSchema = z.object({
    base: z.string().min(1),
    files: z.exactOptional(z.record(z.string(), z.string())),
});

const FnbenchSizeDefSchema = z.looseObject({
    shape: z.record(z.string(), z.unknown()),
    inUse: z.exactOptional(z.string()),
    sessions: z.exactOptional(z.number()),
    rounds: z.exactOptional(z.number()),
    budgetMin: z.exactOptional(z.number()),
    items: z.exactOptional(z.array(z.string())),
    reps: z.exactOptional(z.number()),
});

const FnbenchModelDefSchema = z.object({
    variant: z.exactOptional(z.string()),
    fit: z.exactOptional(z.array(z.string())),
    cost: z.custom<CostFn>(v => typeof v === 'function', 'must be a function of the shape'),
});

const FnbenchRawConfigSchema = z.looseObject({
    name: z.exactOptional(z.string()),
    repo: z.exactOptional(z.string()),
    inUse: z.exactOptional(z.string()),
    revs: z.object({
        A: z.union([z.string(), z.number()]).transform(String),
        B: z.union([z.string(), z.number()]).transform(String),
    }),
    variants: z.exactOptional(z.record(z.string(), FnbenchVariantDefSchema)),
    ref: z.exactOptional(z.string()),
    controls: z.exactOptional(
        z.object({
            aa: z.exactOptional(z.union([z.string(), z.literal(false)])),
            twice: z.exactOptional(z.union([z.string(), z.literal(false)])),
        }),
    ),
    entry: z.union([z.string(), z.record(z.string(), z.string())]),
    external: z.exactOptional(z.array(z.string())),
    esbuild: z.exactOptional(FnbenchEsbuildExtraSchema),
    makeInput: z.custom<MakeInputFn>(v => typeof v === 'function', 'makeInput must be a function'),
    describe: z.exactOptional(z.custom<DescribeFn>(v => typeof v === 'function', 'describe must be a function')),
    call: z.custom<CallFn>(v => typeof v === 'function', 'call must be a function'),
    normalize: z.exactOptional(z.custom<NormalizeFn>(v => typeof v === 'function', 'normalize must be a function')),
    inputs: z.exactOptional(FnbenchInputsModeSchema),
    metric: z.exactOptional(FnbenchMetricSchema),
    sizes: z.record(z.string(), FnbenchSizeDefSchema),
    sessions: z.exactOptional(z.number()),
    rounds: z.exactOptional(z.number()),
    budgetMin: z.exactOptional(z.number()),
    model: z.exactOptional(FnbenchModelDefSchema),
    minBlockMs: z.exactOptional(z.number()),
    warmupMs: z.exactOptional(z.number()),
    warmupCalls: z.exactOptional(z.number()),
    gc: z.exactOptional(z.boolean()),
    nodeArgs: z.exactOptional(z.array(z.string())),
});

interface LoadedConfig {
    name: string;
    repo?: string;
    inUse?: string;
    revs: { A: string; B: string };
    variants: Record<string, FnbenchVariantDef>;
    ref: string;
    pureA: string;
    pureB: string;
    controls: { aa: string | false; twice: string | false };
    entry: string | Record<string, string>;
    external: string[];
    esbuild: FnbenchEsbuildExtra;
    makeInput: MakeInputFn;
    describe?: DescribeFn;
    call: CallFn;
    normalize?: NormalizeFn;
    inputs: FnbenchInputsMode;
    metric: FnbenchMetric;
    sizes: Record<string, z.infer<typeof FnbenchSizeDefSchema>>;
    sessions: number;
    rounds: number;
    budgetMin: number;
    model?: z.infer<typeof FnbenchModelDefSchema>;
    minBlockMs: number;
    warmupMs: number;
    warmupCalls: number;
    gc: boolean;
    nodeArgs: string[];
    file: string;
    dir: string;
    buildKey: string;
    measureKey: string;
}

const FnbenchItemSchema = z.object({
    name: z.string(),
    variant: z.string(),
    role: FnbenchItemRoleSchema,
    side: FnbenchSideSchema,
});
type FnbenchItem = z.infer<typeof FnbenchItemSchema>;

const FnbenchRevInfoSchema = z.object({
    rev: z.string(),
    sha: z.string(),
    subject: z.string(),
});
type FnbenchRevInfo = z.infer<typeof FnbenchRevInfoSchema>;

const FnbenchBuildVariantSchema = z.looseObject({
    base: z.string(),
    files: z.record(z.string(), z.string()),
    side: FnbenchSideSchema,
    bundle: z.string(),
    sha256: z.string(),
    bytes: z.number(),
    modules: z.number(),
    fromGit: z.record(z.string(), z.number()),
    nodeModules: z.number(),
    untracked: z.array(z.string()),
    changed: z.record(z.string(), z.string()),
    onlyHere: z.exactOptional(z.array(z.string())),
    missingHere: z.exactOptional(z.array(z.string())),
});

const FnbenchBuildFileSchema = z.looseObject({
    key: z.string(),
    at: z.string(),
    repo: z.string(),
    head: z.string(),
    esbuild: z.string(),
    node: z.string(),
    revs: z.record(z.string(), FnbenchRevInfoSchema),
    external: z.array(z.string()),
    entry: z.string(),
    changed: z.array(z.string()),
    changedNotBundled: z.exactOptional(z.array(z.string())),
    externals: z.exactOptional(z.record(z.string(), z.string().nullable())),
    bundlesKey: z.exactOptional(z.string()),
    variants: z.record(z.string(), FnbenchBuildVariantSchema),
    warnings: z.array(z.string()),
});
type FnbenchBuildFile = z.infer<typeof FnbenchBuildFileSchema>;

const FnbenchCalVariantSchema = z.looseObject({
    variant: z.exactOptional(z.string()),
    inputMs: z.exactOptional(z.number()),
    importMs: z.exactOptional(z.number()),
    coldMs: z.exactOptional(z.number()),
    warmMs: z.exactOptional(z.number().nullable()),
    calls: z.exactOptional(z.number()),
    gcMs: z.exactOptional(z.number().nullable()),
    cap: z.exactOptional(z.boolean()),
    skipped: z.exactOptional(z.string()),
    predictedMs: z.exactOptional(z.number()),
});
type FnbenchCalVariant = z.infer<typeof FnbenchCalVariantSchema>;

const FnbenchCalSizeSchema = z.object({
    key: z.string(),
    capMs: z.number(),
    inputMs: z.exactOptional(z.number()),
    variants: z.record(z.string(), FnbenchCalVariantSchema),
});
type FnbenchCalSize = z.infer<typeof FnbenchCalSizeSchema>;

const FnbenchCalibrationFileSchema = z.object({
    sizes: z.record(z.string(), FnbenchCalSizeSchema),
});

const FnbenchDroppedSchema = z.object({
    item: z.string(),
    reason: z.string(),
});
type FnbenchDropped = z.infer<typeof FnbenchDroppedSchema>;

const FnbenchSizePlanSchema = z.looseObject({
    key: z.string(),
    bundlesKey: z.string(),
    measureKey: z.string(),
    pcore: z.string(),
    shape: z.record(z.string(), z.unknown()),
    sessions: z.number(),
    rounds: z.number(),
    items: z.array(z.string()),
    reps: z.record(z.string(), z.number()),
    sac: z.string(),
    dropped: z.array(FnbenchDroppedSchema),
    estSessionMs: z.number(),
    estMs: z.number(),
    budgetMs: z.number(),
    over: z.boolean(),
    wanted: z.object({ sessions: z.number(), rounds: z.number() }),
});
type FnbenchSizePlan = z.infer<typeof FnbenchSizePlanSchema>;

const FnbenchPlanFileSchema = z.object({
    at: z.string(),
    sizes: z.record(z.string(), FnbenchSizePlanSchema),
});
type FnbenchPlanFile = z.infer<typeof FnbenchPlanFileSchema>;

const FnbenchPcoreSpecSchema = z.object({
    bin: z.string(),
    ms: z.number(),
    pct: z.number(),
    retries: z.number(),
});

const FnbenchCalibrateSpecSchema = z.object({
    mode: z.literal('calibrate'),
    id: z.string(),
    config: z.string(),
    measureKey: z.string(),
    inputs: FnbenchInputsModeSchema,
    size: z.string(),
    shape: z.record(z.string(), z.unknown()),
    variant: z.string(),
    sac: z.string(),
    bundles: z.record(z.string(), z.string()),
    fresh: z.boolean(),
    warmupMs: z.number(),
    warmupCalls: z.number(),
    cacheDir: z.string(),
    out: z.string(),
    specFile: z.string(),
});
type FnbenchCalibrateSpec = z.infer<typeof FnbenchCalibrateSpecSchema>;

const FnbenchSessionSpecSchema = z.object({
    mode: z.literal('session'),
    id: z.string(),
    planKey: z.string(),
    config: z.string(),
    size: z.string(),
    shape: z.record(z.string(), z.unknown()),
    n: z.number(),
    first: z.enum(['A', 'B']),
    bundles: z.record(z.string(), z.string()),
    sac: z.string(),
    ref: z.string(),
    items: z.array(FnbenchItemSchema),
    order: z.array(z.string()),
    reps: z.record(z.string(), z.number()),
    rounds: z.number(),
    fresh: z.boolean(),
    inputs: FnbenchInputsModeSchema,
    measureKey: z.string(),
    gc: z.boolean(),
    warmupMs: z.number(),
    warmupCalls: z.number(),
    cacheDir: z.string(),
    pcore: FnbenchPcoreSpecSchema.nullable(),
    power: PowerStateSchema,
    out: z.string(),
    specFile: z.string(),
});
type FnbenchSessionSpec = z.infer<typeof FnbenchSessionSpecSchema>;

const FnbenchChildSpecSchema = z.discriminatedUnion('mode', [FnbenchCalibrateSpecSchema, FnbenchSessionSpecSchema]);

const FnbenchChildEventSchema = z.discriminatedUnion('ev', [
    z.object({ ev: z.literal('call') }),
    z.object({ ev: z.literal('cold'), ms: z.number() }),
    z.looseObject({
        ev: z.literal('stage'),
        stage: z.string(),
        i: z.exactOptional(z.number()),
        n: z.exactOptional(z.number()),
    }),
]);
type FnbenchChildEvent = z.infer<typeof FnbenchChildEventSchema>;

const FnbenchSampleSchema = z.object({
    round: z.number(),
    cpu: z.number(),
    wall: z.number(),
    gc: z.number(),
    e: z.exactOptional(z.number()),
    offP: z.exactOptional(z.boolean()),
    retries: z.exactOptional(z.number()),
});
type FnbenchSample = z.infer<typeof FnbenchSampleSchema>;

const FnbenchMedianSetSchema = z.object({
    cpu: z.number(),
    wall: z.number(),
    gc: z.number(),
});
type FnbenchMedianSet = z.infer<typeof FnbenchMedianSetSchema>;

const FnbenchPlacementSchema = z.object({
    scope: z.string().nullable(),
    eMs: z.number(),
    cpuMs: z.number(),
    retried: z.number(),
    offP: z.number(),
    error: z.string().nullable(),
    eSharePct: z.number().nullable(),
});

const FnbenchSessionResultSchema = z.looseObject({
    id: z.string(),
    mode: z.literal('session'),
    planKey: z.string(),
    size: z.string(),
    n: z.number(),
    first: z.enum(['A', 'B']),
    pid: z.number(),
    node: z.string(),
    startedAt: z.string(),
    ms: z.number(),
    load: z.tuple([z.array(z.number()), z.array(z.number())]),
    power: PowerStateSchema,
    rounds: z.number(),
    reps: z.record(z.string(), z.number()),
    order: z.array(z.string()),
    instances: z.array(z.string()),
    sac: z.string(),
    async: z.boolean(),
    isolated: z.record(z.string(), z.boolean()),
    check: z.object({
        equalTo: z.string(),
        instances: z.array(z.string()),
        deterministic: z.boolean(),
        input: z.string(),
        describe: z.record(z.string(), z.unknown()).nullable(),
    }),
    firstMs: z.record(z.string(), z.number()),
    warm: z.record(z.string(), z.number()),
    primed: z.record(z.string(), z.number()),
    medians: z.record(z.string(), FnbenchMedianSetSchema),
    placement: FnbenchPlacementSchema,
    samples: z.record(z.string(), z.array(FnbenchSampleSchema)),
});
type FnbenchSessionResult = z.infer<typeof FnbenchSessionResultSchema>;

// ------------------------------------------------------------------ esbuild structural interface
interface EsbuildResolveArgs {
    path: string;
    importer: string;
    resolveDir: string;
    kind: string;
    pluginData?: unknown;
}

interface EsbuildResolveResult {
    errors: unknown[];
    path: string;
    external: boolean;
    namespace: string;
    sideEffects: boolean;
    suffix: string;
}

interface EsbuildOnResolveResult {
    path?: string;
    external?: boolean;
    namespace?: string;
    sideEffects?: boolean;
    suffix?: string;
    errors?: unknown[];
}

interface EsbuildOnLoadArgs {
    path: string;
    namespace: string;
}

interface EsbuildOnLoadResult {
    contents: Buffer | string;
    loader: string;
    resolveDir: string;
}

interface EsbuildPluginBuild {
    onResolve: (
        options: { filter: RegExp },
        callback: (
            args: EsbuildResolveArgs,
        ) => EsbuildOnResolveResult | undefined | Promise<EsbuildOnResolveResult | undefined>,
    ) => void;
    onLoad: (
        options: { filter: RegExp },
        callback: (
            args: EsbuildOnLoadArgs,
        ) => EsbuildOnLoadResult | undefined | Promise<EsbuildOnLoadResult | undefined>,
    ) => void;
    resolve: (
        spec: string,
        options: { kind: string; importer: string; resolveDir: string; pluginData?: Record<string, unknown> },
    ) => Promise<EsbuildResolveResult>;
}

interface EsbuildMetafile {
    inputs: Record<string, unknown>;
    outputs: Record<string, { imports?: { path: string; external?: boolean }[] }>;
}

interface EsbuildModule {
    version: string;
    build: (options: Record<string, unknown>) => Promise<{ metafile: EsbuildMetafile }>;
}

const isEsbuildModule = (v: unknown): v is EsbuildModule =>
    typeof v === 'object' &&
    v !== null &&
    'version' in v &&
    typeof v.version === 'string' &&
    'build' in v &&
    typeof v.build === 'function';

// ------------------------------------------------------------------ small helpers & guards
const hasStringIndex = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isMap = (v: unknown): v is ReadonlyMap<unknown, unknown> => v instanceof Map;
const isSet = (v: unknown): v is ReadonlySet<unknown> => v instanceof Set;
const isPromiseLike = (v: unknown): v is PromiseLike<unknown> =>
    (typeof v === 'object' || typeof v === 'function') && v !== null && 'then' in v && typeof v.then === 'function';
const isCallFn = (v: unknown): v is CallFn => typeof v === 'function';
const isLoopFn = (v: unknown): v is LoopFn => typeof v === 'function';
const isFactoryFn = (v: unknown): v is () => unknown => typeof v === 'function';

const runGc = (): void => {
    if (typeof globalThis.gc === 'function') globalThis.gc();
};

const sha256 = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const pct = (a: number, b: number): number | null => (a ? +(((b - a) / Math.abs(a)) * 100).toFixed(1) : null);
const sig = (v: number, d = 5): number => (Number.isFinite(v) ? +v.toPrecision(d) : v);
const sigOrNull = (v: number | null, d = 5): number | null => (v === null ? null : sig(v, d));
const rangeOf = (v: readonly number[]): [number, number] | null => (v.length ? [Math.min(...v), Math.max(...v)] : null);
const unitOf = (ms: number): readonly [number, string] =>
    ms >= 1000 ? [1000, 's'] : ms >= 1 ? [1, 'ms'] : ms >= 0.001 ? [0.001, 'µs'] : [1e-6, 'ns'];
const fmtMs = (ms: number | null | undefined): string => {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '–';
    if (ms >= 100000) return dur(ms, ms >= 3600000);
    const [k, u] = unitOf(ms);

    return `${(ms / k).toPrecision(4)} ${u}`;
};
// a median with its session range, both in the median's unit
const fmtMed = (med: number | null | undefined, r: readonly [number, number] | null | undefined): string => {
    if (typeof med !== 'number' || !Number.isFinite(med)) return '–';
    const [k, u] = unitOf(med);

    return `${(med / k).toPrecision(4)} ${u}${r ? ` [${(r[0] / k).toPrecision(4)}–${(r[1] / k).toPrecision(4)}]` : ''}`;
};
const fmtX = (r: number | null | undefined): string =>
    typeof r !== 'number' || !Number.isFinite(r)
        ? '–'
        : r >= 100
          ? r.toFixed(0)
          : r >= 10
            ? r.toFixed(1)
            : r.toFixed(3);
const even = (x: number): number => Math.max(2, 2 * Math.floor(x / 2));
const blocks = (n: number): string => `${n} block${n === 1 ? '' : 's'}`;
const fmtVal = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);

// ------------------------------------------------------------------ config
/**
 * Cache and resume keys hash only what a phase depends on, so a new budget, session count or model
 * keeps the bundles and the finished sessions. Functions count by their source; the config's
 * sibling modules (the data module and its helpers) by their content.
 */
const keyOf = (o: unknown): string =>
    sha256(JSON.stringify(o, (_k, v: unknown) => (typeof v === 'function' ? v.toString() : v))).slice(0, 16);
/** The files the config imports by path (relative or absolute), transitively: its data module and helpers. */
const localImports = (file: string, seen: Set<string> = new Set()): Set<string> => {
    const re = /(?:\bfrom|\bimport)\s*\(?\s*['"]((?:\.{1,2})?\/[^'"]+)['"]/g;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(re)) {
        const spec = m[1];
        if (!spec) continue;
        const target = path.resolve(path.dirname(file), spec);
        if (!seen.has(target) && exists(target) && fs.statSync(target).isFile()) {
            seen.add(target);
            localImports(target, seen);
        }
    }

    return seen;
};
const importsHash = (file: string): string => {
    const h = crypto.createHash('sha256');
    for (const f of [...localImports(file)].sort()) h.update(f).update(fs.readFileSync(f));

    return h.digest('hex').slice(0, 16);
};
const buildKeyOf = (cfg: Pick<LoadedConfig, 'revs' | 'variants' | 'entry' | 'external' | 'esbuild'>): string =>
    keyOf({ revs: cfg.revs, variants: cfg.variants, entry: cfg.entry, external: cfg.external, esbuild: cfg.esbuild });
// what a session measures: the bundles' recipe, the config's functions (by source) and settings, the
// modules it imports (by content); a size's shape, items, reps and rounds are in that size's plan key,
// and the budget, session count, model and describe() change no session's numbers
const measureKeyOf = (cfg: LoadedConfig): string =>
    keyOf({
        build: buildKeyOf(cfg),
        imports: importsHash(cfg.file),
        ref: cfg.ref,
        controls: cfg.controls,
        makeInput: cfg.makeInput,
        call: cfg.call,
        normalize: cfg.normalize ?? null,
        inputs: cfg.inputs,
        gc: cfg.gc,
        minBlockMs: cfg.minBlockMs,
        warmupMs: cfg.warmupMs,
        warmupCalls: cfg.warmupCalls,
        nodeArgs: cfg.nodeArgs,
    });
// 'A' or 'B' for a plain revision, 'H' for a hybrid (per-file overrides, or another base)
const sideOf = (v: FnbenchVariantDef): FnbenchSide => {
    if (v.files && Object.keys(v.files).length) return 'H';
    if (v.base === 'A' || v.base === 'B') return v.base;

    return 'H';
};

const loadConfig = async (file: string | undefined): Promise<LoadedConfig> => {
    if (!file) throw new Error('--config=<file> is required (references/fnbench.md)');
    const abs = path.resolve(file);
    const mod: unknown = await import(pathToFileURL(abs).href);
    const raw = hasStringIndex(mod) ? mod['default'] : undefined;
    function fail(msg: string): never {
        throw new Error(`${abs}: ${msg}`);
    }
    if (!hasStringIndex(raw)) fail('export default a config object');
    const parsed = FnbenchRawConfigSchema.safeParse(raw);
    if (!parsed.success) fail(formatZodError(parsed.error));
    const c = parsed.data;
    if (!Object.keys(c.sizes).length) fail('sizes: { <name>: { shape: {…} } } needs a size');
    const variants: Record<string, FnbenchVariantDef> = c.variants ?? { A: { base: 'A' }, B: { base: 'B' } };
    for (const [name, v] of Object.entries(variants)) {
        if (!/^[A-Za-z]\w*$/.test(name)) fail(`variant name '${name}': a letter, then letters, digits or _`);
        if (!v.base) fail(`variants.${name}.base is required ('A', 'B' or a revision)`);
    }
    const pure = (side: 'A' | 'B'): string | undefined =>
        Object.keys(variants).find(n => {
            const v = variants[n];

            return v !== undefined && sideOf(v) === side;
        });
    const pureA = pure('A');
    const pureB = pure('B');
    if (!pureA || !pureB) fail('variants need a plain A (base A, no files) and a plain B');
    const ref = c.ref ?? pureB;
    if (!variants[ref]) fail(`ref '${ref}' is not a variant`);
    const controls: { aa: string | false; twice: string | false } = {
        aa: c.controls?.aa !== undefined ? c.controls.aa : pureA,
        twice: c.controls?.twice !== undefined ? c.controls.twice : ref,
    };
    if (controls.aa && !variants[controls.aa]) fail(`controls.aa: '${controls.aa}' is not a variant`);
    if (controls.twice && !variants[controls.twice]) fail(`controls.twice: '${controls.twice}' is not a variant`);

    const loaded: LoadedConfig = {
        name: c.name ?? path.basename(path.dirname(abs)),
        ...(c.repo !== undefined ? { repo: c.repo } : {}),
        ...(c.inUse !== undefined ? { inUse: c.inUse } : {}),
        revs: c.revs,
        variants,
        ref,
        pureA,
        pureB,
        controls,
        entry: c.entry,
        external: c.external ?? DEFAULTS.external,
        esbuild: c.esbuild ?? DEFAULTS.esbuild,
        makeInput: c.makeInput,
        ...(c.describe !== undefined ? { describe: c.describe } : {}),
        call: c.call,
        ...(c.normalize !== undefined ? { normalize: c.normalize } : {}),
        inputs: c.inputs ?? DEFAULTS.inputs,
        metric: c.metric ?? DEFAULTS.metric,
        sizes: c.sizes,
        sessions: c.sessions ?? DEFAULTS.sessions,
        rounds: c.rounds ?? DEFAULTS.rounds,
        budgetMin: c.budgetMin ?? DEFAULTS.budgetMin,
        ...(c.model !== undefined ? { model: c.model } : {}),
        minBlockMs: c.minBlockMs ?? DEFAULTS.minBlockMs,
        warmupMs: c.warmupMs ?? DEFAULTS.warmupMs,
        warmupCalls: c.warmupCalls ?? DEFAULTS.warmupCalls,
        gc: c.gc ?? DEFAULTS.gc,
        nodeArgs: c.nodeArgs ?? DEFAULTS.nodeArgs,
        file: abs,
        dir: path.dirname(abs),
        buildKey: '',
        measureKey: '',
    };
    loaded.buildKey = buildKeyOf(loaded);
    loaded.measureKey = measureKeyOf(loaded);

    return loaded;
};

/** The timed items: every variant, the A/A copy (a second instance of controls.aa's bundle) and the 2x block of controls.twice. */
const itemsOf = (cfg: LoadedConfig): FnbenchItem[] => {
    const items: FnbenchItem[] = Object.entries(cfg.variants).map(([name, v]) => ({
        name,
        variant: name,
        role: 'variant',
        side: sideOf(v),
    }));
    if (cfg.controls.aa) {
        const v = cfg.variants[cfg.controls.aa];
        if (v) items.push({ name: `${cfg.controls.aa}2`, variant: cfg.controls.aa, role: 'aa', side: sideOf(v) });
    }
    if (cfg.controls.twice) {
        const v = cfg.variants[cfg.controls.twice];
        if (v)
            items.push({
                name: `${cfg.controls.twice}2x`,
                variant: cfg.controls.twice,
                role: 'twice',
                side: sideOf(v),
            });
    }
    const names = items.map(i => i.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) throw new Error(`item name ${dup} is taken twice: rename the variant (controls add <aa>2 and <twice>2x)`);

    return items;
};
/** A session's forward order: the first side's items, the hybrids, the other side's; rounds run it ABBA. */
const forwardOrder = (items: readonly FnbenchItem[], first: 'A' | 'B'): string[] => {
    const rank: Record<FnbenchItemRole, number> = { variant: 0, aa: 1, twice: 2 };
    const sides: readonly FnbenchSide[] = first === 'A' ? ['A', 'H', 'B'] : ['B', 'H', 'A'];

    return sides
        .flatMap(s => items.filter(i => i.side === s).toSorted((a, b) => rank[a.role] - rank[b.role]))
        .map(i => i.name);
};

// ------------------------------------------------------------------ build
const gitBuf = (repo: string, args: readonly string[]): Buffer =>
    execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
const resolveRev = (repo: string, rev: string): string => {
    try {
        return git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], repo);
    } catch {
        throw new Error(`revision ${rev} is not in ${repo}: fetch it first`);
    }
};
/** Tracked files at a commit: repo path -> blob id. */
const lsTree = (repo: string, sha: string): Map<string, string> => {
    const tree = new Map<string, string>();
    for (const e of gitBuf(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]).toString('utf8').split('\0')) {
        const tab = e.indexOf('\t');
        if (tab < 0) continue;
        const parts = e.slice(0, tab).split(' ');
        const type = parts[1];
        const id = parts[2];
        if (type === 'blob' && id) tree.set(e.slice(tab + 1), id);
    }

    return tree;
};
/**
 * Packages with a compiled addon: bundled, their loaders look for the binary next to their own file
 * and crash (__dirname). Workspace links are skipped: a workspace package must be bundled.
 */
const nativeAddons = (repo: string): string[] => {
    const nm = path.join(repo, 'node_modules');
    const found: string[] = [];
    const check = (name: string, e: fs.Dirent, dir: string): void => {
        if (!e.isSymbolicLink() && (exists(path.join(dir, 'binding.gyp')) || exists(path.join(dir, 'prebuilds'))))
            found.push(name);
    };
    for (const e of fs.readdirSync(nm, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        if (!e.name.startsWith('@')) check(e.name, e, path.join(nm, e.name));
        else if (e.isDirectory())
            for (const s of fs.readdirSync(path.join(nm, e.name), { withFileTypes: true }))
                check(`${e.name}/${s.name}`, s, path.join(nm, e.name, s.name));
    }

    return found;
};
/** A specifier's package name: 'bcrypto/lib/x' → 'bcrypto', '@scope/pkg/x' → '@scope/pkg'. */
const packageOf = (spec: string): string =>
    spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/');
/** The installed versions of the packages a bundle loads at run time from the checkout's node_modules. */
const externalVersions = (repo: string, names: readonly string[]): Record<string, string | null> =>
    Object.fromEntries(
        [...names]
            .filter(n => !isBuiltin(n))
            .sort()
            .map(n => [
                n,
                tryReadJsonFile(PackageJsonSchema, path.join(repo, 'node_modules', n, 'package.json'))?.version ?? null,
            ]),
    );
/** The bundles import externals from their own folder: a node_modules link to the checkout's. */
const linkNodeModules = (repo: string, out: string): void => {
    const link = path.join(out, 'node_modules');
    const target = path.join(repo, 'node_modules');
    let current: string | null = null;
    try {
        current = fs.readlinkSync(link);
    } catch {
        // none yet
    }
    if (current === target) return;
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link, 'dir');
};
/** entry: { name: 'repo/path.ts' | 'package' | 'spec#original' | 'spec#*' } (or ESM source, resolved from the checkout). */
const entrySource = (cfg: LoadedConfig, repo: string, isRepoPath: (rel: string) => boolean): string => {
    if (typeof cfg.entry === 'string') return cfg.entry;

    return Object.entries(cfg.entry)
        .map(([name, spec]) => {
            const parts = spec.split('#');
            const from = parts[0] ?? '';
            const orig = parts[1] ?? name;
            const target = JSON.stringify(isRepoPath(from) ? path.join(repo, from) : from);
            if (orig === '*') return `export * as ${name} from ${target};`;

            return `export { ${orig === name ? name : `${orig} as ${name}`} } from ${target};`;
        })
        .join('\n');
};

type SlotFn = (label: string, role: string) => Promise<{ release: () => void }>;

/** The bundles, unless build.json already has them for these revisions, config and esbuild; the machine slot only while building. */
const build = async (
    cfg: LoadedConfig,
    repo: string,
    dir: string,
    opts: { rebuild: boolean; slot: SlotFn },
): Promise<FnbenchBuildFile> => {
    const esbuildRaw = await importFromRepo(repo, 'esbuild');
    if (!isEsbuildModule(esbuildRaw)) throw new Error(`esbuild from ${repo} lacks version or build export`);
    const esbuild = esbuildRaw;
    const names = new Set<string>(['A', 'B']);
    for (const v of Object.values(cfg.variants)) {
        names.add(v.base);
        for (const r of Object.values(v.files ?? {})) names.add(r);
    }
    const revs: Record<string, FnbenchRevInfo> = {};
    for (const n of names) {
        const rev = n === 'A' ? cfg.revs.A : n === 'B' ? cfg.revs.B : n;
        const sha = resolveRev(repo, rev);
        revs[n] = { rev, sha, subject: git(['log', '-1', '--format=%s', sha], repo) };
    }
    const key = keyOf({
        cfg: cfg.buildKey,
        revs: Object.values(revs).map(r => r.sha),
        esbuild: esbuild.version,
        node: process.versions.node.split('.')[0],
    });
    const prev = tryReadJsonFile(FnbenchBuildFileSchema, path.join(dir, 'build.json'));
    if (!opts.rebuild && prev?.key === key) {
        // the cache holds only when the files on disk are the ones recorded and the externals did not move
        const changedFile = Object.entries(prev.variants).find(
            ([, v]) =>
                !exists(path.join(dir, v.bundle)) || sha256(fs.readFileSync(path.join(dir, v.bundle))) !== v.sha256,
        )?.[0];
        const moved =
            JSON.stringify(externalVersions(repo, Object.keys(prev.externals ?? {}))) !==
            JSON.stringify(prev.externals ?? {});
        if (!changedFile && !moved) {
            log(`build: cached (${Object.keys(prev.variants).join(', ')}; --rebuild to redo)`);

            return prev;
        }
        log(
            `build: ${changedFile ? `${changedFile}.mjs is not the bundle build.json recorded` : 'an external package changed its version'}, rebuilding`,
        );
    }
    const h = await opts.slot('build', 'build');
    try {
        return await bundle(cfg, repo, dir, esbuild, revs, key);
    } finally {
        h.release();
    }
};

const bundle = async (
    cfg: LoadedConfig,
    repo: string,
    dir: string,
    esbuild: EsbuildModule,
    revs: Record<string, FnbenchRevInfo>,
    key: string,
): Promise<FnbenchBuildFile> => {
    const out = path.join(dir, 'bundles');
    const t0 = Date.now();
    const trees: Record<string, Map<string, string>> = Object.fromEntries(
        Object.entries(revs).map(([n, r]) => [n, lsTree(repo, r.sha)]),
    );
    const treeA = trees['A'];
    const treeB = trees['B'];
    if (!treeA || !treeB) throw new Error('missing git tree for revision A or B');
    const changed = new Set([...treeA.keys(), ...treeB.keys()].filter(p => treeA.get(p) !== treeB.get(p)));
    const blobs = new Map<string, Buffer>();
    const blob = (id: string): Buffer => {
        const existing = blobs.get(id);
        if (existing) return existing;
        const fresh = gitBuf(repo, ['cat-file', 'blob', id]);
        blobs.set(id, fresh);

        return fresh;
    };
    const external = [...new Set([...nativeAddons(repo), ...cfg.external])];
    fs.mkdirSync(out, { recursive: true });
    linkNodeModules(repo, out);
    const contents = entrySource(
        cfg,
        repo,
        rel => Object.values(trees).some(t => t.has(rel)) || exists(path.join(repo, rel)),
    );
    const repoRel = (p: string): string | null => {
        const rel = path.relative(repo, p);

        return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules')
            ? rel
            : null;
    };
    const result: FnbenchBuildFile = {
        key,
        at: new Date().toISOString(),
        repo,
        head: git(['rev-parse', 'HEAD'], repo),
        esbuild: esbuild.version,
        node: process.version,
        revs,
        external,
        entry: contents,
        changed: [],
        variants: {},
        warnings: [],
    };
    const inputsOf: Record<string, Set<string>> = {};
    const usedExternals = new Set<string>();
    for (const f of fs.readdirSync(out)) if (f.endsWith('.tmp')) fs.rmSync(path.join(out, f), { force: true });
    for (const [name, v] of Object.entries(cfg.variants)) {
        const served = new Map<string, string>();
        const disk = new Set<string>();
        // a relative import (or the entry's repo path) resolves against the variant's own tree when the
        // checkout would resolve it to another file or to none: a file added, moved or deleted between
        // the revisions then resolves for the side that has it, whatever the checkout holds
        const isFile = (c: string): boolean => {
            try {
                return fs.statSync(path.join(repo, c)).isFile();
            } catch {
                return false;
            }
        };
        // force: the importer's folder exists only in the variant's tree, where esbuild cannot resolve
        // from, so a disk file that agrees with the tree is returned too (and a disk-only one as well)
        const fromTree = (rel: string, force: boolean): string | null => {
            const stem = rel.replace(/\.(m|c)?jsx?$/, '');
            const candidates = [
                rel,
                ...RESOLVE_EXTS.map(e => rel + e),
                ...(stem !== rel ? RESOLVE_EXTS.map(e => stem + e) : []),
                ...RESOLVE_EXTS.map(e => `${rel}/index${e}`),
            ];
            const at = candidates.findIndex(c => Boolean(trees[v.files?.[c] ?? v.base]?.has(c)));
            if (at < 0) {
                const diskHit = force ? candidates.find(isFile) : undefined;

                return diskHit ? path.join(repo, diskHit) : null;
            }
            const picked = candidates[at];
            if (!picked) return null;
            const onDisk = candidates.slice(0, at + 1).find(isFile);

            return !force && onDisk === picked ? null : path.join(repo, picked);
        };
        const nearestFolder = (startDir: string): string => {
            let cur = startDir;
            while (!exists(cur)) cur = path.dirname(cur);

            return cur;
        };
        const plugin = {
            name: 'fnbench-revision',
            setup(b: EsbuildPluginBuild): void {
                b.onResolve({ filter: /^(\.\.?(\/|$)|\/)/ }, args => {
                    const absolute = args.path.startsWith('/');
                    // the entry's imports come from <repo>/fnbench-entry.ts, a repo path too
                    if (!absolute && !repoRel(args.importer)) return undefined;
                    const rel = repoRel(absolute ? args.path : path.resolve(args.resolveDir, args.path));
                    const hit = rel ? fromTree(rel, !absolute && !exists(args.resolveDir)) : null;

                    return hit ? { path: hit } : undefined;
                });
                // a package import from a file whose folder exists only in the tree: esbuild's own
                // resolution from the nearest folder that exists
                b.onResolve({ filter: /^[^./]/ }, async args => {
                    const pd = hasStringIndex(args.pluginData) ? args.pluginData : null;
                    if (pd?.['fnbench'] || !args.resolveDir || exists(args.resolveDir) || !repoRel(args.importer))
                        return undefined;
                    const r = await b.resolve(args.path, {
                        kind: args.kind,
                        importer: args.importer,
                        resolveDir: nearestFolder(args.resolveDir),
                        pluginData: { fnbench: true },
                    });
                    if (r.errors.length) return { errors: r.errors };

                    return {
                        path: r.path,
                        external: r.external,
                        namespace: r.namespace,
                        sideEffects: r.sideEffects,
                        suffix: r.suffix,
                    };
                });
                b.onLoad({ filter: /.*/ }, args => {
                    if (args.namespace !== 'file') return undefined;
                    const rel = repoRel(args.path);
                    if (!rel) return undefined;
                    const at = v.files?.[rel] ?? v.base;
                    const id = trees[at]?.get(rel);
                    if (!id) {
                        const elsewhere = Object.keys(trees).filter(n => Boolean(trees[n]?.has(rel)));
                        if (elsewhere.length)
                            throw new Error(
                                `${name}: ${rel} is imported, but it does not exist at ${at} (it does at ${elsewhere.join(', ')}): add it to variants.${name}.files`,
                            );
                        disk.add(rel);

                        return undefined;
                    }
                    const loader = LOADERS[path.extname(rel)];
                    const text = loader ? blob(id) : null;
                    if (!loader || !text || text.subarray(0, 40).toString().startsWith('version https://git-lfs')) {
                        if (changed.has(rel))
                            result.warnings.push(
                                `${name}: ${rel} changed between A and B but is read from disk (no loader, or an LFS pointer)`,
                            );
                        disk.add(rel);

                        return undefined;
                    }
                    served.set(rel, at);

                    return { contents: text, loader, resolveDir: path.dirname(args.path) };
                });
            },
        };
        // written under a temporary name, renamed once every check has passed (with build.json after them)
        const outfile = path.join(out, `${name}.mjs`);
        const tmpfile = `${outfile}.tmp`;
        const extra = cfg.esbuild;
        const r = await esbuild.build({
            stdin: { contents, resolveDir: repo, sourcefile: 'fnbench-entry.ts', loader: 'ts' },
            absWorkingDir: repo,
            bundle: true,
            platform: 'node',
            format: 'esm',
            target: `node${process.versions.node.split('.')[0] ?? '22'}`,
            outfile: tmpfile,
            metafile: true,
            logLevel: 'error',
            legalComments: 'none',
            // a bundled CommonJS module's require(), and the externals', from the bundle's own folder
            banner: {
                js: "import { createRequire as __fnbenchRequire } from 'node:module'; const require = __fnbenchRequire(import.meta.url);",
            },
            ...extra,
            external: [...external, ...(extra.external ?? [])],
            define: { 'process.env.NODE_ENV': '"production"', ...extra.define },
            plugins: [plugin, ...(extra.plugins ?? [])],
        });
        for (const rel of Object.keys(v.files ?? {})) {
            if (!served.has(rel))
                throw new Error(
                    `variants.${name}.files: ${rel} is not in the bundle (a wrong path, or the entry does not reach it)`,
                );
        }
        const inputs = Object.keys(r.metafile.inputs).filter(p => p !== 'fnbench-entry.ts');
        inputsOf[name] = new Set(inputs);
        for (const o of Object.values(r.metafile.outputs))
            for (const i of o.imports ?? []) if (i.external) usedExternals.add(packageOf(i.path));
        const buf = fs.readFileSync(tmpfile);
        const byRev: Record<string, number> = {};
        for (const at of served.values()) byRev[at] = (byRev[at] ?? 0) + 1;
        result.variants[name] = {
            base: v.base,
            files: v.files ?? {},
            side: sideOf(v),
            bundle: path.relative(dir, outfile),
            sha256: sha256(buf),
            bytes: buf.length,
            modules: inputs.length,
            fromGit: byRev,
            nodeModules: inputs.filter(p => p.split('/').includes('node_modules')).length,
            untracked: [...disk].sort(),
            changed: Object.fromEntries(
                [...served].filter(([rel]) => changed.has(rel)).sort(([a], [b]) => a.localeCompare(b)),
            ),
        };
    }
    const A = result.variants[cfg.pureA];
    const B = result.variants[cfg.pureB];
    if (!A || !B) throw new Error(`missing built bundle for ${cfg.pureA} or ${cfg.pureB}`);
    if (A.sha256 === B.sha256)
        throw new Error(
            `${cfg.pureA} and ${cfg.pureB} bundle byte-identical code: nothing the entry reaches changed between ${revs['A']?.rev ?? cfg.revs.A} and ${revs['B']?.rev ?? cfg.revs.B}`,
        );
    result.changed = [...new Set(Object.values(result.variants).flatMap(v => Object.keys(v.changed)))].sort();
    result.changedNotBundled = [...changed].filter(p => !result.changed.includes(p)).sort();
    // what the sessions run: the bundles' bytes and the externals they load from node_modules; a
    // rebuild or a reinstall that changes either makes the finished sessions stale
    result.externals = externalVersions(
        repo,
        [...usedExternals].filter(n => exists(path.join(repo, 'node_modules', n, 'package.json'))),
    );
    result.bundlesKey = keyOf({
        bundles: Object.fromEntries(Object.entries(result.variants).map(([n, v]) => [n, v.sha256])),
        externals: result.externals,
    });
    const refInputs = inputsOf[cfg.ref] ?? new Set<string>();
    for (const [name, v] of Object.entries(result.variants)) {
        if (v.side === 'H' && (v.sha256 === A.sha256 || v.sha256 === B.sha256))
            result.warnings.push(
                `hybrid ${name} is byte-identical to ${v.sha256 === A.sha256 ? cfg.pureA : cfg.pureB}`,
            );
        if (name === cfg.ref) continue;
        const ownInputs = inputsOf[name] ?? new Set<string>();
        v.onlyHere = [...ownInputs].filter(p => !refInputs.has(p)).sort();
        v.missingHere = [...refInputs].filter(p => !ownInputs.has(p)).sort();
    }
    const untracked = [...new Set(Object.values(result.variants).flatMap(v => v.untracked))];
    if (untracked.length)
        result.warnings.push(
            `${untracked.length} untracked repo files come from disk, the same for every variant: ${untracked.slice(0, 3).join(', ')}${untracked.length > 3 ? ', …' : ''}`,
        );
    for (const v of Object.values(result.variants))
        fs.renameSync(`${path.join(dir, v.bundle)}.tmp`, path.join(dir, v.bundle));
    writeJson(path.join(dir, 'build.json'), result);
    const text = (n: string): string => {
        const v = result.variants[n];
        if (!v) return n;

        return `${n} ${v.modules} modules (${Object.entries(v.fromGit)
            .map(([at, k]) => `${k} at ${at}`)
            .join(', ')}, ${v.nodeModules} node_modules) ${Math.round(v.bytes / 1024)} KB`;
    };
    log(`build in ${dur(Date.now() - t0)}: ${Object.keys(result.variants).map(text).join(' · ')}`);
    log(
        `build: changed and bundled: ${result.changed.join(', ')}${result.changedNotBundled.length ? ` · changed, not bundled: ${result.changedNotBundled.length}` : ''}`,
    );
    for (const [n, v] of Object.entries(result.variants)) {
        const onlyHere = v.onlyHere ?? [];
        const missingHere = v.missingHere ?? [];
        if (onlyHere.length || missingHere.length)
            log(
                `build: ${n} vs ${cfg.ref}: ${onlyHere.length} module${onlyHere.length === 1 ? '' : 's'} only in ${n}${onlyHere.length ? ` (${onlyHere.slice(0, 2).join(', ')}${onlyHere.length > 2 ? ', …' : ''})` : ''}, ${missingHere.length} only in ${cfg.ref}`,
            );
    }
    for (const w of result.warnings) log(`build: warning: ${w}`);

    return result;
};

// ------------------------------------------------------------------ child processes: calibration and sessions
/**
 * A copy of fn compiled from its source for one item, so items share no call-site feedback: every
 * vm.compileFunction call produces a function of its own, while closures one factory hands out share
 * theirs (Node 24: a sibling of an optimized closure runs optimized code on its first call). The
 * item's name in the filename names it in profiles. A fn that needs its module's scope throws a
 * ReferenceError on its first call; the item then falls back to fn itself (recorded as isolated: false).
 */
const isolate = (fn: CallFn, name: string): CallFn => {
    let src = fn.toString();
    // method shorthand: call(mod, input) { … }
    const m = /^(async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(src);
    if (m && m[2] !== 'function' && m[2] !== 'async') src = `${m[1] ?? ''}function ${src.slice((m[1] ?? '').length)}`;
    try {
        const factory: unknown = vm.compileFunction(`/* fnbench ${name} */ return (${src});`, [], {
            filename: `fnbench-call-${name}`,
        });
        if (!isFactoryFn(factory)) return fn;
        const copy = factory();

        return isCallFn(copy) ? copy : fn;
    } catch {
        return fn;
    }
};
/** A timed block's loop, compiled per item too: n calls, every result stored (no call is dead code). */
const makeLoop = (name: string, isAsync: boolean): LoopFn => {
    const compiled: unknown = vm.compileFunction(
        isAsync
            ? `/* fnbench ${name} */ return (async () => { for (let i = 0; i < n; i++) keep[i & 3] = await call(mod, inputs === null ? input : inputs[i]); })();`
            : `/* fnbench ${name} */ for (let i = 0; i < n; i++) keep[i & 3] = call(mod, inputs === null ? input : inputs[i]);`,
        ['call', 'mod', 'inputs', 'input', 'n', 'keep'],
        { filename: `fnbench-loop-${name}` },
    );
    if (!isLoopFn(compiled)) throw new Error(`failed to compile timed loop for ${name}`);

    return compiled;
};
/** Frozen objects reachable from an input: Immer and friends freeze what they are handed. */
const countFrozen = (root: unknown, limit = 2e6): number => {
    const seen = new Set<unknown>();
    const stack: unknown[] = [root];
    let frozen = 0;
    while (stack.length && seen.size < limit) {
        const o = stack.pop();
        if (!hasStringIndex(o) || seen.has(o)) continue;
        seen.add(o);
        if (Object.isFrozen(o)) frozen++;
        if (ArrayBuffer.isView(o)) continue;
        if (isMap(o)) for (const [k, v] of o) stack.push(k, v);
        else if (isSet(o)) for (const v of o) stack.push(v);
        for (const k of Object.keys(o)) stack.push(o[k]);
    }

    return frozen;
};
const preview = (v: unknown): string => {
    try {
        const s: unknown = JSON.stringify(v);

        return (typeof s === 'string' ? s : String(v)).slice(0, 80);
    } catch {
        return String(v).slice(0, 80);
    }
};
const ctorNameOf = (o: object): string => {
    const c: unknown = o.constructor;

    return typeof c === 'function' && c.name ? c.name : 'Object';
};
/** Where two values first differ, as a path. */
const firstDiff = (a: unknown, b: unknown, at = '$', depth = 0): string | null => {
    if (isDeepStrictEqual(a, b)) return null;
    if (depth > 40 || !hasStringIndex(a) || !hasStringIndex(b)) return `${at}: ${preview(a)} vs ${preview(b)}`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${at}: a ${ctorNameOf(a)} vs a ${ctorNameOf(b)}`;
    if (isMap(a) && isMap(b)) return `${at}: ${ctorNameOf(a)} contents differ (${a.size} vs ${b.size} entries)`;
    if (isSet(a) && isSet(b)) return `${at}: ${ctorNameOf(a)} contents differ (${a.size} vs ${b.size} entries)`;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!isDeepStrictEqual(a[k], b[k])) return firstDiff(a[k], b[k], `${at}.${k}`, depth + 1);
    }

    return `${at}: same keys and values, another difference (symbols, descriptors)`;
};

interface WatchHandle {
    read: () => Promise<PcoreWatchSampleData>;
    close: () => void;
}
interface WatchWaiter {
    resolve: (s: PcoreWatchSampleData) => void;
    reject: (e: Error) => void;
}

/** pcore.c's watcher on this process (process scope): read() returns its cumulative P/E milliseconds now. */
const startWatch = (bin: string): WatchHandle => {
    const argv = ['watch', '--pid', String(process.pid), '--tid', '0', '--scope', 'process', '--interval-ms', '10000'];
    const proc = exists(TASKPOLICY)
        ? spawn(TASKPOLICY, ['-c', 'utility', bin, ...argv], { stdio: ['pipe', 'pipe', 'ignore'] })
        : spawn(bin, argv, { stdio: ['pipe', 'pipe', 'ignore'] });
    const waiters: WatchWaiter[] = [];
    let error: string | null = null;
    let buf = '';
    proc.stdout.on('data', (d: Buffer | string) => {
        buf += typeof d === 'string' ? d : d.toString('utf8');
        for (let i: number; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
            let raw: unknown;
            try {
                raw = JSON.parse(buf.slice(0, i));
            } catch {
                continue;
            }
            const parsed = PcoreWatchLineSchema.safeParse(raw);
            if (!parsed.success) continue;
            const s = parsed.data;
            if ('error' in s) error ??= s.error;
            else if (s.r && waiters.length) waiters.shift()?.resolve(s);
        }
    });
    proc.stdin.on('error', () => {});
    proc.on('exit', code => {
        error ??= `the counter watcher exited (${code ?? 'signal'})`;
        for (const w of waiters.splice(0)) w.reject(new Error(error));
    });

    return {
        read(): Promise<PcoreWatchSampleData> {
            if (error) return Promise.reject(new Error(error));
            const { promise, resolve, reject } = Promise.withResolvers<PcoreWatchSampleData>();
            const w: WatchWaiter = {
                resolve: s => {
                    clearTimeout(timer);
                    resolve(s);
                },
                reject: e => {
                    clearTimeout(timer);
                    reject(e);
                },
            };
            const timer = setTimeout(() => {
                const at = waiters.indexOf(w);
                if (at >= 0) waiters.splice(at, 1);
                error ??= 'the counter watcher did not answer within 3 s';
                reject(new Error(error));
            }, 3000);
            waiters.push(w);
            proc.stdin.write('r\n');

            return promise;
        },
        close(): void {
            proc.stdin.end();
            setTimeout(() => proc.kill(), 1000).unref();
        },
    };
};

const loadBundle = async (href: string): Promise<Record<string, unknown>> => {
    const mod: unknown = await import(href);
    if (!hasStringIndex(mod)) throw new Error(`bundle ${href} did not export a module object`);

    return mod;
};

const child = async (specFile: string): Promise<void> => {
    const spec = readJsonFile(FnbenchChildSpecSchema, specFile);
    const cfg = await loadConfig(spec.config);
    cfg.inputs = spec.inputs;
    cfg.measureKey = measureKeyOf(cfg);
    // an edit to the config or its modules during a run would otherwise land under the old plan key
    if (spec.measureKey && cfg.measureKey !== spec.measureKey)
        throw new Error(
            `the config or a module it imports changed since ${spec.id} was planned: run the plan phase again`,
        );
    const emit = (o: FnbenchChildEvent): void => {
        process.stdout.write(`${JSON.stringify(o)}\n`);
    };
    const url = (variant: string): string => {
        const file = spec.bundles[variant];
        if (!file) throw new Error(`missing bundle path for variant ${variant}`);

        return pathToFileURL(file).href;
    };
    // the sacrificial instance: imported first (the first instance in a process runs slower), it builds the inputs
    // tags with a '-' cannot collide with an item's name (letters, digits, _)
    const sac = await loadBundle(`${url(spec.sac)}?fnbench-sac`);
    const ctx: FnbenchMakeInputCtx = { mod: sac, size: spec.size, cacheDir: spec.cacheDir };
    const makeInput = async (): Promise<unknown> => Promise.resolve(cfg.makeInput(spec.shape, ctx));
    const result =
        spec.mode === 'calibrate'
            ? await calibrateOne(spec, cfg, makeInput, url, emit)
            : await session(spec, cfg, sac, makeInput, url, emit);
    writeJson(spec.out, result);
    // the code under test may leave timers or handles behind
    process.exit(0);
};

/** One variant at one size: a cold call, then warm calls for ~warmupMs — estimates for the plan, not results. */
const calibrateOne = async (
    spec: FnbenchCalibrateSpec,
    cfg: LoadedConfig,
    makeInput: () => Promise<unknown>,
    url: (variant: string) => string,
    emit: (o: FnbenchChildEvent) => void,
): Promise<FnbenchCalVariant> => {
    let t = performance.now();
    const input = await makeInput();
    const inputMs = performance.now() - t;
    t = performance.now();
    const mod = await loadBundle(`${url(spec.variant)}?fnbench-cal`);
    const importMs = performance.now() - t;
    // settled like a session's own input (a young input can run several times faster)
    if (!spec.fresh) {
        runGc();
        runGc();
    }
    let call = isolate(cfg.call, 'cal');
    const once = async (): Promise<number> => {
        const t0 = performance.now();
        const r = call(mod, input);
        if (isPromiseLike(r)) await r;

        return performance.now() - t0;
    };
    emit({ ev: 'call' });
    let coldMs: number;
    try {
        coldMs = await once();
    } catch (e) {
        if (!(e instanceof ReferenceError) || call === cfg.call) throw e;
        call = cfg.call;
        coldMs = await once();
    }
    emit({ ev: 'cold', ms: coldMs });
    // warm calls in batches of >= 1 ms (doubling): one sub-µs call can read 0 on this clock
    const batch = async (k: number): Promise<number> => {
        const inputs: unknown[] = [];
        if (spec.fresh) for (let i = 0; i < k; i++) inputs.push(await makeInput());
        const t0 = performance.now();
        for (let i = 0; i < k; i++) {
            const r = call(mod, spec.fresh ? inputs[i] : input);
            if (isPromiseLike(r)) await r;
        }

        return performance.now() - t0;
    };
    const warm: number[] = [];
    let spent = coldMs;
    let calls = 1;
    for (let k = 1; spent < spec.warmupMs && k <= 1e6;) {
        const ms = await batch(k);
        spent += ms;
        calls += k;
        if (ms < 1) k *= 2;
        else warm.push(ms / k);
    }
    let gcMs: number | null = null;
    if (typeof globalThis.gc === 'function') {
        t = performance.now();
        globalThis.gc();
        gcMs = performance.now() - t;
    }

    return {
        variant: spec.variant,
        inputMs: sig(inputMs),
        importMs: sig(importMs),
        coldMs: sig(coldMs),
        warmMs: warm.length ? sigOrNull(median(warm.slice(warm.length >> 1))) : null,
        calls,
        gcMs: sigOrNull(gcMs),
    };
};

interface RuntimeItem extends FnbenchItem {
    reps: number;
    n: number;
    call: CallFn;
    isolated: boolean;
    keep: unknown[];
    mod: Record<string, unknown>;
    loop: LoopFn | null;
    lastMs: number;
    warm: number;
    primed: number;
}

interface RawSample {
    round: number;
    cpu: number;
    wall: number;
    w0: number;
    w1: number;
    e?: number;
    offP?: boolean;
    retries?: number;
}

const session = async (
    spec: FnbenchSessionSpec,
    cfg: LoadedConfig,
    sac: Record<string, unknown>,
    makeInput: () => Promise<unknown>,
    url: (variant: string) => string,
    emit: (o: FnbenchChildEvent) => void,
): Promise<FnbenchSessionResult> => {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const loadBefore = loadavg();
    const stage = (name: string, extra?: { i?: number; n?: number }): void =>
        emit({ ev: 'stage', stage: name, ...extra });
    const items: RuntimeItem[] = spec.items.map(i => {
        const reps = spec.reps[i.name] ?? 1;

        return {
            ...i,
            reps,
            n: reps * (i.role === 'twice' ? 2 : 1),
            call: isolate(cfg.call, i.name),
            isolated: true,
            keep: [null, null, null, null],
            mod: {},
            loop: null,
            lastMs: 0,
            warm: 0,
            primed: 0,
        };
    });
    const byName = new Map<string, RuntimeItem>(items.map(i => [i.name, i]));
    const itemOf = (name: string): RuntimeItem => {
        const it = byName.get(name);
        if (!it) throw new Error(`missing item ${name}`);

        return it;
    };
    // one module instance per item, in this session's order, the 2x block's too: an instance it
    // shared would get extra calls and warm code that its variant's rival never gets
    const instances = spec.order;
    stage('import');
    for (const name of instances) {
        const it = itemOf(name);
        it.mod = await loadBundle(`${url(it.variant)}?${name}`);
    }

    // inputs: every item its own copy (one variant's side effects on shared data, such as the hashes
    // its Map lookups leave in strings, would speed up another), a pristine copy and the sacrificial
    // instance's own; two full GCs then settle them all before any call, the same way in every session
    stage('input');
    const fresh = spec.fresh;
    const own = new Map<string, unknown>();
    if (!fresh) for (const name of spec.order) own.set(name, await makeInput());
    const pristine = fresh ? null : await makeInput();
    const sacInput = await makeInput();
    // objects only: equal primitives (a string or a number input) are fine
    const built = [...own.values(), pristine ?? (await makeInput()), sacInput].filter(
        x => x !== null && (typeof x === 'object' || typeof x === 'function'),
    );
    if (new Set(built).size !== built.length)
        throw new Error('makeInput returned the same object twice: it must build a new input on every call');
    const frozenBefore = new Map<string, number>([...own.entries()].map(([n, x]) => [n, countFrozen(x)]));
    runGc();
    runGc();

    // the check: same output as the reference, a deterministic reference, reused inputs untouched
    stage('check');
    const inputFor = (it: RuntimeItem): Promise<unknown> => (fresh ? makeInput() : Promise.resolve(own.get(it.name)));
    const unchanged = (): void => {
        for (const [name, input] of own.entries()) {
            if (!isDeepStrictEqual(input, pristine))
                throw new Error(
                    `${name}'s call changed its input (${firstDiff(input, pristine) ?? 'differs'}): a reused input differs between calls — set inputs: 'fresh'`,
                );
            const frozen = countFrozen(input) - (frozenBefore.get(name) ?? 0);
            if (frozen > 0)
                throw new Error(
                    `${name}'s call froze ${frozen} objects of its input (Immer auto-freeze?): calls on a frozen input get cheaper — set inputs: 'fresh'`,
                );
        }
    };
    const asyncState: { value: boolean | null } = { value: null };
    const callOnce = (it: RuntimeItem, input: unknown): Promise<unknown> => {
        const r = it.call(it.mod, input);
        const thenable = isPromiseLike(r);
        if (asyncState.value === null) asyncState.value = thenable;
        else if (thenable !== asyncState.value)
            return Promise.reject(new Error('call returns a promise for some items and not for others'));

        return Promise.resolve(r);
    };
    const firstCall = async (it: RuntimeItem, input: unknown): Promise<unknown> => {
        try {
            return await callOnce(it, input);
        } catch (e) {
            if (!(e instanceof ReferenceError) || it.call === cfg.call) throw e;
            // the copy cannot see the config module's scope: this item shares the config's call
            it.call = cfg.call;
            it.isolated = false;

            return callOnce(it, input);
        }
    };
    {
        const r = cfg.call(sac, sacInput);
        if (isPromiseLike(r)) await r;
    }
    const outputs = new Map<string, unknown>();
    const firstMs: Record<string, number> = {};
    for (const name of instances) {
        const it = itemOf(name);
        const input = await inputFor(it);
        const t = performance.now();
        outputs.set(name, await firstCall(it, input));
        firstMs[name] = sig(performance.now() - t);
    }
    const refName = instances.includes(spec.ref) ? spec.ref : instances.find(n => itemOf(n).role === 'variant');
    if (!refName) throw new Error('no reference variant in session');
    const norm: NormalizeFn = cfg.normalize ?? (x => x);
    const ref = norm(outputs.get(refName));
    for (const name of instances) {
        if (name === refName) continue;
        const out = norm(outputs.get(name));
        if (!isDeepStrictEqual(out, ref))
            throw new Error(
                `${name} returns something else than ${refName} on size ${spec.size}: ${firstDiff(out, ref) ?? 'differs'}`,
            );
    }
    const refItem = itemOf(refName);
    const again = norm(await callOnce(refItem, await inputFor(refItem)));
    if (!isDeepStrictEqual(again, ref))
        throw new Error(
            `${refName} is not deterministic on size ${spec.size} (${firstDiff(again, ref) ?? 'differs'}): normalize() its output in the config`,
        );
    unchanged();
    const describe = cfg.describe
        ? (cfg.describe(pristine ?? (await makeInput()), outputs.get(refName)) ?? null)
        : null;
    outputs.clear();

    const asyncCalls = asyncState.value === true;

    // warm-up: every item's own loop, until warmupMs or warmupCalls blocks
    stage('warm-up');
    const inputsFor = async (it: RuntimeItem): Promise<unknown[] | null> => {
        if (!fresh) return null;
        const a: unknown[] = [];
        for (let i = 0; i < it.n; i++) a.push(await makeInput());

        return a;
    };
    for (const name of spec.order) {
        const it = itemOf(name);
        const loop = makeLoop(name, asyncCalls);
        it.loop = loop;
        let spent = firstMs[name] ?? 0;
        let warm = 0;
        // the first round's priming goes by the last warm-up block, else by the check's (compiling) first call
        it.lastMs = (firstMs[name] ?? 0) * it.n;
        while (warm < spec.warmupCalls && spent < spec.warmupMs) {
            const inputs = await inputsFor(it);
            const t = performance.now();
            const r = loop(it.call, it.mod, inputs, own.get(name) ?? null, it.n, it.keep);
            if (asyncCalls && isPromiseLike(r)) await r;
            it.lastMs = performance.now() - t;
            spent += it.lastMs;
            warm++;
        }
        it.keep.fill(null);
        it.warm = warm;
        it.primed = 0;
    }

    // rounds
    const pcoreSpec = spec.pcore;
    const watch = pcoreSpec ? startWatch(pcoreSpec.bin) : null;
    const placement = {
        scope: watch ? 'process' : null,
        eMs: 0,
        cpuMs: 0,
        retried: 0,
        offP: 0,
        error: watch ? null : ('off' as string | null),
    };
    const read = async (): Promise<PcoreWatchSampleData | null> => {
        if (!watch || placement.error) return null;
        try {
            return await watch.read();
        } catch (e) {
            placement.error = errorMessage(e);

            return null;
        }
    };
    const gcs: [number, number][] = [];
    const obs = new PerformanceObserver(l => {
        for (const e of l.getEntries()) gcs.push([e.startTime, e.duration]);
    });
    obs.observe({ type: 'gc' });
    const block = async (it: RuntimeItem, round: number): Promise<RawSample> => {
        const loop = it.loop;
        if (!loop) throw new Error(`missing compiled loop for ${it.name}`);
        for (let attempt = 0; ; attempt++) {
            if (spec.gc) runGc();
            const primeInputs = it.lastMs < PRIME_MS ? await inputsFor(it) : undefined;
            // the placement read first: then only the priming block runs before the timed one, and with
            // fresh inputs their building, after the priming so they do not live through its GCs
            const before = await read();
            const cp = process.threadCpuUsage();
            if (primeInputs !== undefined) {
                const p = loop(it.call, it.mod, primeInputs, own.get(it.name) ?? null, it.n, it.keep);
                if (asyncCalls && isPromiseLike(p)) await p;
                it.keep.fill(null);
                it.primed++;
            }
            const inputs = fresh ? await inputsFor(it) : null;
            const c0 = process.threadCpuUsage();
            const w0 = performance.now();
            const r = loop(it.call, it.mod, inputs, own.get(it.name) ?? null, it.n, it.keep);
            if (asyncCalls && isPromiseLike(r)) await r;
            const w1 = performance.now();
            const c1 = process.threadCpuUsage();
            const after = before ? await read() : null;
            it.keep.fill(null);
            it.lastMs = w1 - w0;
            const cpuMs = (c1.user - c0.user + (c1.system - c0.system)) / 1000;
            const s: RawSample = { round, cpu: cpuMs / it.reps, wall: (w1 - w0) / it.reps, w0, w1 };
            if (before && after && pcoreSpec) {
                // the main thread's efficiency-core time over priming and block, at least: the process's
                // E time beyond all its other threads' CPU
                const mainMs = (c1.user - cp.user + (c1.system - cp.system)) / 1000;
                const p = after.p - before.p;
                const e = after.e - before.e;
                const eMain = Math.max(0, e - Math.max(0, p + e - mainMs));
                s.e = eMain;
                if (eMain > Math.max(pcoreSpec.ms, (pcoreSpec.pct / 100) * cpuMs)) {
                    if (attempt < pcoreSpec.retries) {
                        placement.retried++;
                        continue;
                    }
                    s.offP = true;
                    placement.offP++;
                }
                placement.eMs += eMain;
                placement.cpuMs += mainMs;
            }
            if (attempt) s.retries = attempt;

            return s;
        }
    };
    const rawSamples = new Map<string, RawSample[]>(spec.order.map(n => [n, []]));
    for (let r = 0; r < spec.rounds; r++) {
        stage('round', { i: r + 1, n: spec.rounds });
        const order = r % 4 === 0 || r % 4 === 3 ? spec.order : spec.order.toReversed();
        for (const name of order) rawSamples.get(name)?.push(await block(itemOf(name), r));
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    for (const e of obs.takeRecords()) gcs.push([e.startTime, e.duration]);
    obs.disconnect();
    watch?.close();
    // main-thread GC pauses inside each block, per call
    const samples: Record<string, FnbenchSample[]> = {};
    for (const [name, listOfSamples] of rawSamples.entries()) {
        const reps = itemOf(name).reps;
        samples[name] = listOfSamples.map(s => {
            let g = 0;
            for (const [start, d] of gcs) g += Math.max(0, Math.min(start + d, s.w1) - Math.max(start, s.w0));

            return {
                round: s.round,
                cpu: sig(s.cpu),
                wall: sig(s.wall),
                gc: sig(g / reps, 4),
                ...(s.e !== undefined ? { e: sig(s.e, 3) } : {}),
                ...(s.offP !== undefined ? { offP: s.offP } : {}),
                ...(s.retries !== undefined ? { retries: s.retries } : {}),
            };
        });
    }
    const medians: Record<string, FnbenchMedianSet> = Object.fromEntries(
        Object.entries(samples).map(([n, l]) => [
            n,
            {
                cpu: median(l.map(s => s.cpu)) ?? 0,
                wall: median(l.map(s => s.wall)) ?? 0,
                gc: median(l.map(s => s.gc)) ?? 0,
            },
        ]),
    );

    return {
        id: spec.id,
        mode: 'session',
        planKey: spec.planKey,
        size: spec.size,
        n: spec.n,
        first: spec.first,
        pid: process.pid,
        node: process.version,
        startedAt,
        ms: Date.now() - t0,
        load: [loadBefore, loadavg()],
        power: spec.power,
        rounds: spec.rounds,
        reps: spec.reps,
        order: spec.order,
        instances,
        sac: spec.sac,
        async: asyncCalls,
        isolated: Object.fromEntries(items.map(i => [i.name, i.isolated])),
        check: {
            equalTo: refName,
            instances,
            deterministic: true,
            input: fresh ? 'fresh per call' : 'settled, one per item, unchanged and unfrozen',
            describe,
        },
        firstMs,
        warm: Object.fromEntries(items.map(i => [i.name, i.warm])),
        primed: Object.fromEntries(items.map(i => [i.name, i.primed])),
        medians,
        placement: {
            ...placement,
            eMs: sig(placement.eMs, 4),
            cpuMs: sig(placement.cpuMs),
            eSharePct: placement.cpuMs ? +((100 * placement.eMs) / placement.cpuMs).toFixed(2) : null,
        },
        samples,
    };
};

// ------------------------------------------------------------------ the parent: children, calibration, plan, sessions
let running: ChildProcess | null = null;

interface RunChildOpts {
    timeoutMs: number;
    capMs?: number | null;
    onEvent?: (ev: FnbenchChildEvent) => void;
}

const runChild = <S extends z.ZodType>(
    cfg: LoadedConfig,
    spec: FnbenchCalibrateSpec | FnbenchSessionSpec,
    outSchema: S,
    opts: RunChildOpts,
): Promise<z.infer<S> | { cap: true }> =>
    new Promise((resolve, reject) => {
        fs.rmSync(spec.out, { force: true });
        writeJson(spec.specFile, spec);
        const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
        delete env.NODE_OPTIONS;
        const proc = spawn(process.execPath, ['--expose-gc', ...cfg.nodeArgs, SELF, `--child=${spec.specFile}`], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
        });
        running = proc;
        let killed: 'cap' | 'timeout' | null = null;
        let cap: NodeJS.Timeout | undefined;
        let err = '';
        let buf = '';
        const kill = (why: 'cap' | 'timeout'): void => {
            killed = why;
            proc.kill('SIGKILL');
        };
        const total = setTimeout(() => kill('timeout'), opts.timeoutMs);
        proc.stdout.on('data', (d: Buffer | string) => {
            buf += typeof d === 'string' ? d : d.toString('utf8');
            for (let i: number; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
                let raw: unknown;
                try {
                    raw = JSON.parse(buf.slice(0, i));
                } catch {
                    continue;
                }
                const parsed = FnbenchChildEventSchema.safeParse(raw);
                if (!parsed.success) continue;
                const ev = parsed.data;
                if (ev.ev === 'call' && opts.capMs) cap = setTimeout(() => kill('cap'), opts.capMs);
                if (ev.ev === 'cold') clearTimeout(cap);
                opts.onEvent?.(ev);
            }
        });
        proc.stderr.on('data', (d: Buffer | string) => {
            err = (err + (typeof d === 'string' ? d : d.toString('utf8'))).slice(-8000);
        });
        proc.on('exit', (code, signal) => {
            running = null;
            clearTimeout(total);
            clearTimeout(cap);
            if (killed === 'cap') {
                resolve({ cap: true });

                return;
            }
            if (killed === 'timeout') {
                reject(new Error(`${spec.id}: no result after ${dur(opts.timeoutMs)}, killed`));

                return;
            }
            if (code === 0 && exists(spec.out)) {
                try {
                    resolve(readJsonFile(outSchema, spec.out));
                } catch (e) {
                    reject(e instanceof Error ? e : new Error(errorMessage(e)));
                }

                return;
            }
            const lines = err.trim().split('\n');
            const tail = lines
                .filter((l, i) => !/^\s+at /.test(l) || (i > 0 && !/^\s+at /.test(lines[i - 1] ?? '')))
                .slice(-8)
                .join('\n');
            reject(new Error(`${spec.id}: exit ${String(code ?? signal)}${tail ? `\n${tail}` : ''}`));
        });
    });

interface RunOverrides {
    budget?: number;
    sessions?: number;
    rounds?: number;
    pcore?: string;
    pcoreMode?: string;
}

const bundlePaths = (b: FnbenchBuildFile, dir: string): Record<string, string> =>
    Object.fromEntries(Object.entries(b.variants).map(([n, v]) => [n, path.join(dir, v.bundle)]));
const budgetMsOf = (cfg: LoadedConfig, size: string, o: RunOverrides): number =>
    60000 * (o.budget ?? cfg.sizes[size]?.budgetMin ?? cfg.budgetMin);
const estOf = (c: FnbenchCalVariant | undefined): number | null => {
    if (!c || c.cap || c.skipped) return null;
    const val = c.warmMs ?? c.coldMs;

    return typeof val === 'number' && Number.isFinite(val) ? val : null;
};
const calText = (c: FnbenchCalVariant | undefined): string =>
    !c
        ? '–'
        : c.cap
          ? 'over the cap'
          : c.skipped
            ? `skipped (${c.skipped})`
            : `${fmtMs(estOf(c))}${c.warmMs === null ? ' (cold)' : ''}`;

/** Per-call estimates per size and variant, cached in calibration.json. */
const calibrate = async (
    cfg: LoadedConfig,
    b: FnbenchBuildFile,
    dir: string,
    sizes: readonly string[],
    o: RunOverrides,
    slot: SlotFn,
): Promise<Record<string, FnbenchCalSize>> => {
    const file = path.join(dir, 'calibration.json');
    const order = Object.keys(cfg.sizes);
    // per size: the bundles, what a call measures, the size's shape and cap, the model (its skips);
    // a size calibrated again takes the larger ones after it along (their skips build on it)
    const keyFor = (size: string): string =>
        keyOf({
            b: b.bundlesKey,
            cfg: cfg.measureKey,
            size,
            shape: cfg.sizes[size]?.shape,
            model: cfg.model ?? null,
        });
    const capFor = (size: string): number => budgetMsOf(cfg, size, o) / CAP_CALLS;
    // another budget keeps a size's estimates unless its new cap could change who runs (fresh
    // estimates would shift reps and the sacrificial pick, and with them the finished sessions' key)
    const usable = (s: string, e: FnbenchCalSize | undefined): e is FnbenchCalSize => {
        if (!e || e.key !== keyFor(s)) return false;
        const cap = capFor(s);
        if (e.capMs === cap) return true;

        return Object.values(e.variants).every(c => {
            const est = estOf(c);

            return est !== null && 2 * est < cap;
        });
    };
    const prev = tryReadJsonFile(FnbenchCalibrationFileSchema, file)?.sizes ?? {};
    const cal: Record<string, FnbenchCalSize> = {};
    for (const s of order) {
        const entry = prev[s];
        if (usable(s, entry)) cal[s] = entry;
    }
    const first = order.findIndex(s => sizes.includes(s) && !cal[s]);
    const todo = sizes.filter(s => !cal[s] || (first >= 0 && order.indexOf(s) > first));
    for (const s of todo) delete cal[s];
    if (!todo.length) {
        log(`calibrate: cached (${sizes.join(', ')})`);

        return cal;
    }
    const variants = [cfg.ref, ...Object.keys(cfg.variants).filter(v => v !== cfg.ref)];
    const h = await slot('calibrate', 'trial');
    try {
        for (const size of todo) {
            const z = cfg.sizes[size];
            if (!z) continue;
            const capMs = budgetMsOf(cfg, size, o) / CAP_CALLS;
            const entry: FnbenchCalSize = { key: keyFor(size), capMs, variants: {} };
            const earlier = order.slice(0, order.indexOf(size)).filter(s => Boolean(cal[s]));
            for (const v of variants) {
                // too slow at a smaller size, or predicted too slow by the cost model fitted on the smaller sizes
                const before = earlier.find(s => Boolean(cal[s]?.variants[v]?.cap || cal[s]?.variants[v]?.skipped));
                if (before) {
                    entry.variants[v] = { skipped: `too slow at ${before}` };
                    continue;
                }
                if (cfg.model && (cfg.model.variant ?? cfg.pureA) === v) {
                    const modelCost = cfg.model.cost;
                    const pts: [number, number][] = [];
                    for (const s of earlier) {
                        const sz = cfg.sizes[s];
                        const t = estOf(cal[s]?.variants[v]);
                        if (sz && t !== null) pts.push([modelCost(sz.shape), t]);
                    }
                    if (pts.length) {
                        const k = pts.reduce((a, [c, t]) => a + c * t, 0) / pts.reduce((a, [c]) => a + c * c, 0);
                        const predicted = k * modelCost(z.shape);
                        if (predicted > 2 * capMs) {
                            entry.variants[v] = {
                                skipped: `the model predicts ${fmtMs(predicted)} a call`,
                                predictedMs: sig(predicted),
                            };
                            continue;
                        }
                    }
                }
                const id = `calibrate-${size}-${v}`;
                const spec: FnbenchCalibrateSpec = {
                    mode: 'calibrate',
                    id,
                    config: cfg.file,
                    measureKey: cfg.measureKey,
                    inputs: cfg.inputs,
                    size,
                    shape: z.shape,
                    variant: v,
                    sac: cfg.ref,
                    bundles: bundlePaths(b, dir),
                    fresh: cfg.inputs === 'fresh',
                    warmupMs: cfg.warmupMs,
                    warmupCalls: cfg.warmupCalls,
                    cacheDir: path.join(dir, 'cache'),
                    out: path.join(dir, 'specs', `${id}.out.json`),
                    specFile: path.join(dir, 'specs', `${id}.json`),
                };
                entry.variants[v] = await runChild(cfg, spec, FnbenchCalVariantSchema, {
                    timeoutMs: Math.max(600000, 3 * capMs),
                    capMs: 1.25 * capMs,
                });
            }
            entry.inputMs = Math.max(0, ...Object.values(entry.variants).map(c => c.inputMs ?? 0));
            cal[size] = entry;
            // sizes outside this --sizes keep their entries
            writeJson(file, { sizes: { ...prev, ...cal } });
            log(
                `calibrate ${size}: ${variants.map(v => `${v} ${calText(entry.variants[v])}`).join(' · ')} · input ${fmtMs(entry.inputMs)} · cap ${fmtMs(capMs)} a call`,
            );
        }
    } finally {
        h.release();
    }

    return cal;
};

/** Sessions x rounds x items for one size, within its time budget. */
const planSize = (
    cfg: LoadedConfig,
    b: FnbenchBuildFile,
    cal: FnbenchCalSize,
    size: string,
    o: RunOverrides,
): FnbenchSizePlan => {
    const all = itemsOf(cfg);
    const z = cfg.sizes[size];
    if (!z) throw new Error(`unknown size ${size}`);
    const budgetMs = budgetMsOf(cfg, size, o);
    const est = (v: string): number | null => estOf(cal.variants[v]);
    const estNum = (v: string): number => est(v) ?? 0;
    const dropped: FnbenchDropped[] = [];
    // a control runs next to its variant, after every cut too
    const withControls = (items: readonly FnbenchItem[]): FnbenchItem[] =>
        items.filter(i => i.role === 'variant' || items.some(x => x.role === 'variant' && x.name === i.variant));
    let pool = all.filter(i => !z.items || z.items.includes(i.name));
    for (const i of all) if (!pool.includes(i)) dropped.push({ item: i.name, reason: `not in sizes.${size}.items` });
    for (const i of pool) {
        const c = cal.variants[i.variant];
        if (est(i.variant) === null)
            dropped.push({
                item: i.name,
                reason: !c
                    ? 'not calibrated'
                    : c.cap
                      ? `a call takes over the ${fmtMs(cal.capMs)} cap`
                      : (c.skipped ?? 'skipped'),
            });
    }
    pool = pool.filter(i => est(i.variant) !== null);
    const keptControls = withControls(pool);
    for (const i of pool)
        if (!keptControls.includes(i)) dropped.push({ item: i.name, reason: `${i.variant} does not run` });
    pool = keptControls;
    if (!pool.length)
        throw new Error(`size ${size}: nothing left to run (${dropped.map(d => `${d.item}: ${d.reason}`).join('; ')})`);
    const reps: Record<string, number> = Object.fromEntries(
        pool.map(i => [
            i.name,
            typeof z.reps === 'number' && Number.isInteger(z.reps)
                ? z.reps
                : Math.min(1e6, Math.max(1, Math.ceil(cfg.minBlockMs / Math.max(estNum(i.variant), 1e-6)))),
        ]),
    );
    const inputMs = cal.inputMs ?? 0;
    const importMs = Math.max(0, ...Object.values(cal.variants).map(c => c.importMs ?? 0));
    const gcMs = cfg.gc ? Math.max(0, ...Object.values(cal.variants).map(c => c.gcMs ?? 0)) : 0;
    const cold = (v: string): number => cal.variants[v]?.coldMs ?? estNum(v);
    const blockMs = (i: FnbenchItem): number => {
        const one =
            (reps[i.name] ?? 1) *
            (i.role === 'twice' ? 2 : 1) *
            (estNum(i.variant) + (cfg.inputs === 'fresh' ? inputMs : 0));

        return (one < PRIME_MS ? 2 * one : one) + gcMs;
    };
    const sacOf = (items: readonly FnbenchItem[]): string =>
        [...new Set(items.map(i => i.variant))].toSorted((x, y) => estNum(x) - estNum(y))[0] ?? cfg.ref;
    const sessionMs = (items: readonly FnbenchItem[], rounds: number): number => {
        // the sacrificial call, every instance's first call and the reference's second one
        const ref = items.some(i => i.name === cfg.ref)
            ? cfg.ref
            : (items.find(i => i.role === 'variant')?.variant ?? cfg.ref);
        const check = estNum(sacOf(items)) + items.reduce((a, i) => a + cold(i.variant), 0) + estNum(ref);
        const warm = items.reduce(
            (a, i) => a + Math.min(Math.max(0, cfg.warmupMs - cold(i.variant)), cfg.warmupCalls * blockMs(i)),
            0,
        );
        // one input per item, a pristine (or a probe) and the sacrificial one
        const inputs = items.length + 2;

        return (
            START_MS +
            inputMs * inputs +
            importMs * items.length +
            check +
            warm +
            rounds * items.reduce((a, i) => a + blockMs(i), 0)
        );
    };
    const want = { sessions: o.sessions ?? z.sessions ?? cfg.sessions, rounds: o.rounds ?? z.rounds ?? cfg.rounds };
    const shapes: { sessions: number; rounds: number }[] = [];
    for (let r = want.rounds; ; r = Math.max(MIN_ROUNDS, even(r / 2))) {
        shapes.push({ sessions: want.sessions, rounds: r });
        if (r <= MIN_ROUNDS) break;
    }
    for (let s = even(want.sessions - 1); s >= MIN_SESSIONS && s < want.sessions; s -= 2)
        shapes.push({ sessions: s, rounds: Math.min(MIN_ROUNDS, want.rounds) });
    // item sets, cheapest cut first: the optional items (hybrids, the A/A copy; the most expensive
    // first), then the 2x block; last, only the fast side (with its own controls)
    const optional = pool.filter(i => i.side === 'H' || i.role === 'aa').toSorted((x, y) => blockMs(y) - blockMs(x));
    const sets: { items: FnbenchItem[]; slowCut?: boolean }[] = [{ items: pool }];
    for (const i of [...optional, ...pool.filter(x => x.role === 'twice')]) {
        const lastSet = sets.at(-1);
        if (lastSet?.items.includes(i)) sets.push({ items: withControls(lastSet.items.filter(x => x !== i)) });
    }
    const estA = est(cfg.pureA);
    const estB = est(cfg.pureB);
    const slow: 'A' | 'B' | null = estA !== null && estB !== null ? (estA >= estB ? 'A' : 'B') : null;
    const fastOnly = slow ? withControls(pool.filter(i => i.side !== slow && i.side !== 'H')) : null;
    if (fastOnly?.length) sets.push({ items: fastOnly, slowCut: true });
    let chosen: { items: FnbenchItem[]; slowCut?: boolean; sessions: number; rounds: number; ms: number } | null = null;
    for (const set of sets) {
        for (const sh of shapes) {
            const ms = sh.sessions * sessionMs(set.items, sh.rounds);
            if (ms <= budgetMs) {
                chosen = { ...set, ...sh, ms };
                break;
            }
        }
        if (chosen) break;
    }
    const over = !chosen;
    if (!chosen) {
        const lastSet = sets.at(-1);
        const lastShape = shapes.at(-1);
        if (!lastSet || !lastShape) throw new Error(`size ${size}: empty candidate plan`);
        chosen = {
            ...lastSet,
            ...lastShape,
            ms: lastShape.sessions * sessionMs(lastSet.items, lastShape.rounds),
        };
    }
    for (const i of pool)
        if (!chosen.items.includes(i))
            dropped.push({
                item: i.name,
                reason: chosen.slowCut && i.side === slow ? 'the time budget (the slow side)' : 'the time budget',
            });
    const items = all.filter(i => chosen.items.includes(i));
    const sac = sacOf(items);
    const keep: Record<string, number> = Object.fromEntries(items.map(i => [i.name, reps[i.name] ?? 1]));
    // everything a session's numbers depend on: the protocol, the bundles' bytes, the config, the placement watch
    const pcore = o.pcoreMode ?? 'off';
    const bundlesKey = b.bundlesKey ?? '';
    const key = keyOf({
        protocol: PROTOCOL,
        bundles: bundlesKey,
        cfg: cfg.measureKey,
        pcore,
        size,
        shape: z.shape,
        items: items.map(i => i.name),
        reps: keep,
        rounds: chosen.rounds,
        sac,
    });
    const sessionEst = sessionMs(items, chosen.rounds);

    return {
        key,
        bundlesKey,
        measureKey: cfg.measureKey,
        pcore,
        shape: z.shape,
        sessions: chosen.sessions,
        rounds: chosen.rounds,
        items: items.map(i => i.name),
        reps: keep,
        sac,
        dropped,
        estSessionMs: Math.round(sessionEst),
        estMs: Math.round(chosen.ms),
        budgetMs,
        over,
        wanted: want,
    };
};

const planText = (size: string, p: FnbenchSizePlan): string =>
    `plan ${size}: ${p.sessions} sessions × ${p.rounds} rounds · ${p.items.join(' ')}${
        Object.values(p.reps).some(r => r > 1)
            ? ` · reps ${Object.entries(p.reps)
                  .map(([n, r]) => `${n} ${r}`)
                  .join(', ')}`
            : ''
    } · est ${dur(p.estMs, true)} of ${dur(p.budgetMs, true)}${p.over ? ' (OVER the budget even at the smallest plan)' : ''}${p.dropped.length ? ` · without ${p.dropped.map(d => `${d.item} (${d.reason})`).join(', ')}` : ''}`;

interface PlannedSession {
    id: string;
    size: string;
    n: number;
    first: 'A' | 'B';
    estMs: number;
}

const sessionFile = (dir: string, id: string): string => path.join(dir, 'sessions', `${id}.json`);
const sessionsOf = (plan: { sizes: Record<string, FnbenchSizePlan> }): PlannedSession[] =>
    Object.entries(plan.sizes).flatMap(([size, p]) =>
        Array.from({ length: p.sessions }, (_, k) => ({
            id: `${size}-${k + 1}`,
            size,
            n: k + 1,
            first: k % 2 ? ('B' as const) : ('A' as const),
            estMs: p.estSessionMs,
        })),
    );
const isDone = (dir: string, s: PlannedSession, plan: FnbenchPlanFile): boolean => {
    const p = plan.sizes[s.size];
    if (!p) return false;

    return tryReadJsonFile(FnbenchSessionResultSchema, sessionFile(dir, s.id))?.planKey === p.key;
};

interface PcoreGateInfo {
    pcore?: Pcore;
    bin?: string;
    total?: number | null;
    reason?: string;
}

/** Wait for PCORE_NEED performance cores >= 90 % idle (pcore.ts's machine gate). */
const pcoreGate = async (o: RunOverrides): Promise<PcoreGateInfo> => {
    if (o.pcore === 'off') return { reason: '--pcore=off' };
    if (process.platform !== 'darwin' || process.arch !== 'arm64')
        return { reason: `${process.platform}/${process.arch}: core types are told apart on macOS arm64 only` };
    try {
        const pcore = new Pcore({
            mode: 'auto',
            role: 'timing',
            target: 'fnbench',
            need: PCORE_NEED,
            maxWaitMs: PCORE_WAIT_MS,
            maxEcoreMs: 15,
            maxEcorePct: 2,
            retries: 5,
            root: process.pid,
            log,
        });
        if (!(await pcore.init())) return { reason: pcore.meta.reason ?? 'disabled' };

        return { pcore, bin: helper(), total: pcore.machine?.pIndices?.length ?? null };
    } catch (e) {
        return { reason: errorMessage(e) };
    }
};

const waitForCores = async (gate: PcoreGateInfo | null): Promise<{ free: number; waitMs: number } | null> => {
    if (!gate?.pcore?.sampler) return null;
    const t0 = Date.now();
    let said = t0;
    for (;;) {
        const free = gate.pcore.freeCores();
        if (free !== null && free >= PCORE_NEED) return { free, waitMs: Date.now() - t0 };
        if (Date.now() - t0 > PCORE_WAIT_MS)
            throw new Error(
                `performance cores busy for ${dur(PCORE_WAIT_MS)} (${free ?? '?'} of ${gate.total ?? '?'} free, ${PCORE_NEED} needed): run again later, or --pcore=off (the numbers are then not comparable)`,
            );
        if (Date.now() - said >= HEARTBEAT_MS) {
            said = Date.now();
            log(
                `   waiting for performance cores: ${free ?? '?'} of ${gate.total ?? '?'} free, ${PCORE_NEED} needed, for ${dur(Date.now() - t0)}`,
            );
        }
        await sleep(250);
    }
};

interface StatusWriter {
    update: (patch: Record<string, unknown>) => void;
}

const waitForPower = async (id: string, status: StatusWriter): Promise<PowerState> => {
    let p = powerState();
    if (p.ok) return p;
    const t0 = Date.now();
    let next = t0;
    while (!p.ok) {
        status.update({ current: { id, stage: 'power-wait', power: p.text, since: new Date(t0).toISOString() } });
        if (Date.now() >= next) {
            const waited = Date.now() - t0;
            log(
                `   power-wait before ${id}: ${p.text} — sessions need AC power without Low Power Mode · ${dur(waited)}${waited >= POWER_ASK_MS ? ' — over 10 min: ask the user to plug in' : ''}`,
            );
            next = Date.now() + HEARTBEAT_MS;
        }
        await sleep(POWER_POLL_MS);
        p = powerState();
    }
    log(`   ${p.text} after ${dur(Date.now() - t0)} of power-wait — ${id} starts`);

    return p;
};

const ratioText = (num: string, den: string, res: FnbenchSessionResult): string | null => {
    const a = res.medians[num];
    const b = res.medians[den];

    return a && b ? `${num}/${den} ${fmtX(a.cpu / b.cpu)}` : null;
};
const sessionText = (cfg: LoadedConfig, res: FnbenchSessionResult): string => {
    const m = res.medians;
    const parts = Object.entries(m)
        .filter(([n]) => Boolean(cfg.variants[n]))
        .map(([n, v]) => `${n} ${fmtMs(v.cpu)}`);
    const ratios = [
        ratioText(cfg.pureA, cfg.pureB, res),
        cfg.controls.aa ? ratioText(`${cfg.controls.aa}2`, cfg.controls.aa, res) : null,
        cfg.controls.twice ? ratioText(`${cfg.controls.twice}2x`, cfg.controls.twice, res) : null,
    ].filter((x): x is string => Boolean(x));

    return `cpu ${parts.join(' · ')} · ${ratios.join(' · ')}${res.placement.eSharePct !== null ? ` · E ${res.placement.eSharePct} %${res.placement.retried ? ` (${blocks(res.placement.retried)} again)` : ''}` : ''}`;
};

const runSessions = async (
    cfg: LoadedConfig,
    b: FnbenchBuildFile,
    dir: string,
    plan: FnbenchPlanFile,
    slot: SlotFn,
    status: StatusWriter,
    gate: PcoreGateInfo | null,
): Promise<void> => {
    const all = sessionsOf(plan);
    const todo = all.filter(s => !isDone(dir, s, plan));
    if (!todo.length) {
        log(`run: all ${all.length} sessions done`);

        return;
    }
    let estDone = 0;
    let msDone = 0;
    const left = (from: number): { ms: number; rough: boolean } => ({
        ms: (msDone && estDone ? msDone / estDone : 1) * todo.slice(from).reduce((a, s) => a + s.estMs, 0),
        rough: !msDone,
    });
    const eta = (from: number): string => {
        const l = left(from);

        return `ETA ${l.rough ? '~' : ''}${dur(l.ms, true)} ≈ ${clock(Date.now() + l.ms)}`;
    };
    log(
        `run: ${todo.length} of ${all.length} sessions to go${all.length > todo.length ? ` (${all.length - todo.length} done)` : ''} · ${eta(0)}`,
    );
    status.update({ phase: 'run', total: all.length, done: all.length - todo.length });
    try {
        for (const [k, s] of todo.entries()) {
            const p = plan.sizes[s.size];
            if (!p) continue;
            // not holding the machine slot while waiting for power
            const power = await waitForPower(s.id, status);
            const h = await slot(s.id, 'timing');
            try {
                const w = await waitForCores(gate);
                log(
                    `== [${all.indexOf(s) + 1}/${all.length}] ${s.id} · first ${s.first} · est ${dur(s.estMs)} · load ${loadavg()[0] ?? '–'}${w ? ` · ${w.free} of ${gate?.total ?? '?'} P free${w.waitMs >= 1000 ? ` after ${dur(w.waitMs)}` : ''}` : ''}`,
                );
                const id = s.id;
                const plannedItems = itemsOf(cfg).filter(i => p.items.includes(i.name));
                const spec: FnbenchSessionSpec = {
                    mode: 'session',
                    id,
                    planKey: p.key,
                    config: cfg.file,
                    size: s.size,
                    shape: p.shape,
                    n: s.n,
                    first: s.first,
                    bundles: bundlePaths(b, dir),
                    sac: p.sac,
                    ref: cfg.ref,
                    items: plannedItems,
                    order: forwardOrder(plannedItems, s.first),
                    reps: p.reps,
                    rounds: p.rounds,
                    fresh: cfg.inputs === 'fresh',
                    inputs: cfg.inputs,
                    measureKey: cfg.measureKey,
                    gc: cfg.gc,
                    warmupMs: cfg.warmupMs,
                    warmupCalls: cfg.warmupCalls,
                    cacheDir: path.join(dir, 'cache'),
                    pcore: gate?.bin ? { bin: gate.bin, ms: E_MS, pct: E_PCT, retries: E_RETRIES } : null,
                    power,
                    out: sessionFile(dir, id),
                    specFile: path.join(dir, 'specs', `${id}.json`),
                };
                const started = Date.now();
                let stageText = 'starting';
                const current = {
                    id,
                    size: s.size,
                    startedAt: new Date(started).toISOString(),
                    estMs: s.estMs,
                    stage: stageText,
                };
                status.update({ current });
                const beat = setInterval(
                    () => log(`   ${id} ${stageText} · ${dur(Date.now() - started)} of ~${dur(s.estMs)} · ${eta(k)}`),
                    HEARTBEAT_MS,
                );
                let res: FnbenchSessionResult;
                try {
                    const raw = await runChild(cfg, spec, FnbenchSessionResultSchema, {
                        timeoutMs: Math.max(600000, 4 * s.estMs),
                        onEvent: ev => {
                            if (ev.ev !== 'stage') return;
                            stageText = ev.stage === 'round' ? `round ${ev.i ?? '?'}/${ev.n ?? '?'}` : ev.stage;
                            status.update({ current: { ...current, stage: stageText } });
                        },
                    });
                    if ('cap' in raw) throw new Error(`${id}: unexpected cap during session`);
                    res = raw;
                } finally {
                    clearInterval(beat);
                }
                msDone += Date.now() - started;
                estDone += s.estMs;
                status.update({
                    done: all.length - todo.length + k + 1,
                    current: null,
                    etaMs: Math.round(left(k + 1).ms),
                });
                log(
                    `   ${id} done in ${dur(Date.now() - started)} · ${sessionText(cfg, res)} · ${k + 1}/${todo.length} · ${eta(k + 1)}`,
                );
            } finally {
                h.release();
            }
        }
    } finally {
        gate?.pcore?.close();
    }
};

// ------------------------------------------------------------------ aggregate
type ComparisonKind = 'main' | 'hybrid' | 'aa' | 'twice';

interface MetricComparison {
    ratio: number;
    sessions: number[];
    range: [number, number];
    ratioOfMedians: number;
    deltaPct: number;
    separated: string | null;
    p: number | null;
    pairedP: number | null;
    verdict: FnbenchVerdict;
    control?: FnbenchControlBand | null;
}

interface ComparisonEntry {
    label: string;
    num: string;
    den: string;
    kind: ComparisonKind;
    from: string;
    to: string;
    cpu: MetricComparison;
    wall: MetricComparison;
}

interface AggItemMetric {
    median: number;
    range: [number, number];
    sessions: number[];
}

interface AggItemSummary {
    cpu: AggItemMetric;
    wall: AggItemMetric;
    gcMs: number;
    gcMeanMs: number;
    gcBlockPct: number;
    wallPerCpu: number;
}

interface AggSizeSummary {
    shape: Record<string, unknown>;
    inUse: string | null;
    describe: Record<string, unknown> | null;
    sessions: number;
    planned: number;
    rounds: number;
    reps: Record<string, number>;
    items: Record<string, AggItemSummary>;
    dropped: FnbenchDropped[];
    input: string;
    async: boolean;
    isolated: boolean;
    comparisons: ComparisonEntry[];
    placement: {
        eSharePct: number[];
        max: number | null;
        retried: number;
        offP: number;
        errors: string[];
    };
}

interface ModelSizeFit {
    predicted: number;
    measured: number | null;
    errorPct: number | null;
    fit: boolean;
    ratio: number | null;
}

interface ModelSummary {
    variant: string;
    metric: FnbenchMetric;
    fit: string[];
    cost: string;
    k: number | null;
    sizes: Record<string, ModelSizeFit>;
    error?: string;
}

interface ControlRatioEntry {
    size: string;
    ratio: number;
    range: [number, number];
    control: FnbenchControlBand | null;
    verdict: FnbenchVerdict;
}

interface SummaryOutput {
    tool: 'fnbench';
    name: string;
    config: string;
    generated: string;
    repo: { path: string; head: string };
    revs: Record<string, FnbenchRevInfo>;
    node: string | null;
    esbuild: string;
    metric: FnbenchMetric;
    inUse: string | null;
    power: string[];
    load: [number, number] | null;
    variants: Record<
        string,
        { base: string; files: Record<string, string>; side: FnbenchSide; sha256: string; modules: number }
    >;
    changed: string[];
    controls: {
        aa: ControlRatioEntry[];
        twice: ControlRatioEntry[];
        wallPerCpu: { size: string; item: string; ratio: number }[];
        placement: { size: string; max: number | null; retried: number; offP: number }[];
    };
    sizes: Record<string, AggSizeSummary>;
    model: ModelSummary | null;
    callP: number;
    warnings: string[];
}

const band = (r: number, ok: readonly [number, number], look: readonly [number, number]): FnbenchControlBand | null =>
    !Number.isFinite(r) ? null : r >= ok[0] && r <= ok[1] ? 'ok' : r >= look[0] && r <= look[1] ? 'look' : 'off';
const verdictOf = (d: { separated: string | null; p: number | null }, nA: number, nB: number): FnbenchVerdict =>
    called(d)
        ? 'called'
        : minP(nA, nB) > CALL_P
          ? 'underpowered'
          : d.p !== null && d.p <= BORDER_P
            ? 'borderline'
            : 'settled';

/**
 * Exact sign-flip test on per-session log ratios, two-sided on |mean| — the paired view of a
 * comparison (both sides ran in every session). It cannot go below 2 / 2^n: 0.125 for 4 sessions,
 * 0.031 for 6, 0.0078 for 8.
 */
const signFlipP = (ratios: readonly number[]): number | null => {
    const logs = ratios.filter(r => r > 0 && Number.isFinite(r)).map(Math.log);
    const n = logs.length;
    if (n < 2 || n > 20) return null;
    const obs = Math.abs(logs.reduce((a, x) => a + x, 0));
    let extreme = 0;
    for (let mask = 0; mask < 2 ** n; mask++) {
        let s = 0;
        for (let i = 0; i < n; i++) {
            const v = logs[i] ?? 0;
            s += mask & (1 << i) ? -v : v;
        }
        if (Math.abs(s) >= obs - 1e-12) extreme++;
    }

    return +(extreme / 2 ** n).toFixed(4);
};

const medOf = (s: FnbenchSessionResult, item: string, metric: FnbenchMetric): number => {
    const val = s.medians[item]?.[metric];
    if (typeof val !== 'number' || !Number.isFinite(val))
        throw new Error(`session ${s.id} is missing median ${item}.${metric}`);

    return val;
};

/**
 * One comparison over the sessions, both metrics. Both sides ran in every session, so the effect
 * is paired: the ratio num/den is the median of the per-session ratios (with their range), and Δ%
 * is the paired change from `from` to `to`. Separation and the permutation p (the verdict) are the
 * rig's, over the two sides' session medians; pairedP is the sign-flip test next to them.
 */
const compare = (
    ss: readonly FnbenchSessionResult[],
    num: string,
    den: string,
    kind: ComparisonKind,
    from: string,
    to: string,
): ComparisonEntry => {
    const buildMetric = (m: FnbenchMetric): MetricComparison => {
        const f = ss.map(s => medOf(s, from, m));
        const t = ss.map(s => medOf(s, to, m));
        const ratios = ss.map(s => medOf(s, num, m) / medOf(s, den, m));
        const changes = ss.map(s => medOf(s, to, m) / medOf(s, from, m));
        const rRange = rangeOf(ratios) ?? [0, 0];
        const ratio = sig(median(ratios) ?? 0, 4);
        const sep = separated(f, t);
        const p = permutationP(f, t);
        const d: MetricComparison = {
            ratio,
            sessions: ratios.map(r => sig(r, 4)),
            range: [sig(rRange[0], 4), sig(rRange[1], 4)],
            ratioOfMedians: sig(
                (median(ss.map(s => medOf(s, num, m))) ?? 0) / (median(ss.map(s => medOf(s, den, m))) ?? 1),
                4,
            ),
            deltaPct: +(((median(changes) ?? 1) - 1) * 100).toFixed(1),
            separated: sep === 'B lower' ? `${to} lower` : sep === 'B higher' ? `${to} higher` : sep,
            p,
            pairedP: signFlipP(changes),
            verdict: verdictOf({ separated: sep, p }, f.length, t.length),
        };
        if (kind === 'aa') d.control = band(d.ratio, AA_OK, AA_LOOK);
        if (kind === 'twice') d.control = band(d.ratio, TWICE_OK, TWICE_LOOK);

        return d;
    };

    return { label: `${num}/${den}`, num, den, kind, from, to, cpu: buildMetric('cpu'), wall: buildMetric('wall') };
};

const fitModel = (cfg: LoadedConfig, sizes: Record<string, AggSizeSummary>): ModelSummary | null => {
    const m = cfg.model;
    if (!m) return null;
    const v = m.variant ?? cfg.pureA;
    const metric = cfg.metric;
    const firstSize = Object.keys(cfg.sizes)[0];
    const fit = m.fit ?? (firstSize ? [firstSize] : []);
    const pts: [number, number][] = [];
    for (const s of fit) {
        const sz = cfg.sizes[s];
        const item = sizes[s]?.items[v];
        if (sz && item) pts.push([m.cost(sz.shape), item[metric].median]);
    }
    const model: ModelSummary = { variant: v, metric, fit, cost: m.cost.toString(), k: null, sizes: {} };
    if (!pts.length) return { ...model, error: `${v} was not measured on ${fit.join(', ')}` };
    model.k = pts.reduce((a, [c, t]) => a + c * t, 0) / pts.reduce((a, [c]) => a + c * c, 0);
    for (const [s, sz] of Object.entries(cfg.sizes)) {
        const predicted = model.k * m.cost(sz.shape);
        const measured = sizes[s]?.items[v]?.[metric].median ?? null;
        const ref = sizes[s]?.items[cfg.ref]?.[metric].median ?? null;
        model.sizes[s] = {
            predicted: sig(predicted, 4),
            measured,
            errorPct: measured ? pct(measured, predicted) : null,
            fit: fit.includes(s),
            ratio: measured === null && ref ? sig(predicted / ref, 4) : null,
        };
    }

    return model;
};

const aggregate = (
    cfg: LoadedConfig,
    b: FnbenchBuildFile,
    dir: string,
    plan: FnbenchPlanFile,
    notes: readonly string[] = [],
): SummaryOutput => {
    const sizes: Record<string, AggSizeSummary> = {};
    const warnings = [...b.warnings, ...notes];
    const loads: number[] = [];
    const powers = new Map<string, boolean | null>();
    let node: string | null = null;
    for (const [size, p] of Object.entries(plan.sizes)) {
        let ss = sessionsOf({ sizes: { [size]: p } })
            .map(s => tryReadJsonFile(FnbenchSessionResultSchema, sessionFile(dir, s.id)))
            .filter((s): s is FnbenchSessionResult => Boolean(s && s.planKey === p.key));
        if (!ss.length) continue;
        // never pooled across power sources, as aggregate.ts: the AC sessions, else the most
        const keys = ss.map(s => powerKey(s.power) ?? 'unknown');
        if (new Set(keys).size > 1) {
            const count = (k: string): number => keys.filter(x => x === k).length;
            const keep = keys.includes('ac')
                ? 'ac'
                : ([...new Set(keys)].toSorted((x, y) => count(y) - count(x))[0] ?? 'unknown');
            warnings.push(
                `${size}: sessions on ${[...new Set(keys)].join(' and ')} power are not pooled: ${count(keep)} on ${keep} kept, ${keys.length - count(keep)} left out`,
            );
            ss = ss.filter((_, i) => keys[i] === keep);
        }
        const firstSession = ss[0];
        if (!firstSession) continue;
        for (const s of ss) powers.set(s.power.text, s.power.ok);
        node = firstSession.node;
        for (const s of ss) for (const l of s.load) if (l[0] !== undefined) loads.push(l[0]);
        const items: Record<string, AggItemSummary> = {};
        for (const name of p.items) {
            const metricSummary = (m: FnbenchMetric): AggItemMetric => {
                const v = ss.map(s => medOf(s, name, m));
                const r = rangeOf(v) ?? [0, 0];

                return {
                    median: sig(median(v) ?? 0),
                    range: [sig(r[0]), sig(r[1])],
                    sessions: v.map(x => sig(x)),
                };
            };
            const cpu = metricSummary('cpu');
            const wall = metricSummary('wall');
            const gcMs = sig(median(ss.map(s => s.medians[name]?.gc ?? 0)) ?? 0, 4);
            // the GC an item's allocations cause, averaged over all its blocks: a median of short blocks skips
            // pauses that land in fewer than half of them (the 2x block of the same code then reads over 2)
            const blocksOf = ss.flatMap(s => s.samples[name] ?? []);
            const gcMeanMs = blocksOf.length ? sig(blocksOf.reduce((a, x) => a + x.gc, 0) / blocksOf.length, 4) : 0;
            const gcBlockPct = blocksOf.length
                ? Math.round((100 * blocksOf.filter(x => x.gc > 0).length) / blocksOf.length)
                : 0;
            const wallPerCpu = sig(median(ss.map(s => medOf(s, name, 'wall') / medOf(s, name, 'cpu'))) ?? 1, 4);
            items[name] = { cpu, wall, gcMs, gcMeanMs, gcBlockPct, wallPerCpu };
            // pauses in some blocks only: the median counts them when they land in over half, else skips them
            if (gcBlockPct > 0 && gcBlockPct < 90 && gcMeanMs > 0.02 * cpu.median)
                warnings.push(
                    `${size} ${name}: GC pauses worth ${pct(cpu.median, cpu.median + gcMeanMs) ?? '?'} % of a call land in ${gcBlockPct} % of its blocks, which its median ${gcBlockPct > 50 ? 'counts' : 'skips'}: raise minBlockMs so a block holds several GC cycles`,
                );
        }
        const has = (n: string): boolean => p.items.includes(n);
        const comparisons: ComparisonEntry[] = [];
        if (has(cfg.pureA) && has(cfg.pureB))
            comparisons.push(compare(ss, cfg.pureA, cfg.pureB, 'main', cfg.pureA, cfg.pureB));
        for (const [n, v] of Object.entries(cfg.variants)) {
            const base = v.base === 'A' ? cfg.pureA : v.base === 'B' ? cfg.pureB : null;
            if (sideOf(v) === 'H' && has(n) && base && has(base))
                comparisons.push(compare(ss, n, base, 'hybrid', base, n));
        }
        const aa = cfg.controls.aa ? `${cfg.controls.aa}2` : null;
        const twice = cfg.controls.twice ? `${cfg.controls.twice}2x` : null;
        if (aa && cfg.controls.aa && has(aa) && has(cfg.controls.aa))
            comparisons.push(compare(ss, aa, cfg.controls.aa, 'aa', cfg.controls.aa, aa));
        if (twice && cfg.controls.twice && has(twice) && has(cfg.controls.twice))
            comparisons.push(compare(ss, twice, cfg.controls.twice, 'twice', cfg.controls.twice, twice));
        const e = ss.map(s => s.placement.eSharePct).filter((x): x is number => x !== null);
        const isolatedAll = Object.values(firstSession.isolated).every(Boolean);
        sizes[size] = {
            shape: p.shape,
            inUse: cfg.sizes[size]?.inUse ?? null,
            describe: firstSession.check.describe,
            sessions: ss.length,
            planned: p.sessions,
            rounds: p.rounds,
            reps: p.reps,
            items,
            dropped: p.dropped,
            input: firstSession.check.input,
            async: firstSession.async,
            isolated: isolatedAll,
            comparisons,
            placement: {
                eSharePct: e,
                max: e.length ? Math.max(...e) : null,
                retried: ss.reduce((a, s) => a + s.placement.retried, 0),
                offP: ss.reduce((a, s) => a + s.placement.offP, 0),
                errors: [
                    ...new Set(ss.map(s => s.placement.error).filter((x): x is string => Boolean(x && x !== 'off'))),
                ],
            },
        };
        if (ss.length < p.sessions) warnings.push(`${size}: ${ss.length} of ${p.sessions} sessions done`);
        if (!isolatedAll)
            warnings.push(
                `${size}: the config's call needs its module scope, so the items share its call-site feedback (references/fnbench.md)`,
            );
    }
    const model = fitModel(cfg, sizes);
    // the controls over all sizes
    const controls: SummaryOutput['controls'] = { aa: [], twice: [], wallPerCpu: [], placement: [] };
    for (const [size, z] of Object.entries(sizes)) {
        for (const c of z.comparisons) {
            if (c.kind === 'aa' || c.kind === 'twice') {
                const d = c[cfg.metric];
                const entry: ControlRatioEntry = {
                    size,
                    ratio: d.ratio,
                    range: d.range,
                    control: d.control ?? null,
                    verdict: d.verdict,
                };
                if (c.kind === 'aa') controls.aa.push(entry);
                else controls.twice.push(entry);
                if (d.control !== 'ok')
                    warnings.push(
                        `${size}: the ${c.kind === 'aa' ? 'A/A' : '2x'} control reads ${fmtX(d.ratio)} [${d.range.map(fmtX).join('–')}] (${d.control ?? 'unknown'}): see "Reading the controls" in references/fnbench.md`,
                    );
                if (c.kind === 'aa' && d.verdict === 'called')
                    warnings.push(
                        `${size}: the A/A copy separates from ${c.den} (p ${d.p ?? '–'}): differences that small are not real`,
                    );
            }
        }
        for (const [n, it] of Object.entries(z.items)) {
            controls.wallPerCpu.push({ size, item: n, ratio: it.wallPerCpu });
            if (it.wallPerCpu > WALL_CPU_LOOK)
                warnings.push(
                    `${size} ${n}: wall is ${fmtX(it.wallPerCpu)}x the thread CPU — the process was descheduled (a loaded machine) or waits for other threads; trust the CPU numbers`,
                );
        }
        controls.placement.push({ size, max: z.placement.max, retried: z.placement.retried, offP: z.placement.offP });
        if (z.placement.offP)
            warnings.push(`${size}: ${blocks(z.placement.offP)} stayed on efficiency cores after ${E_RETRIES} tries`);
        for (const err of z.placement.errors) warnings.push(`${size}: placement watch failed: ${err}`);
    }
    const power = [...powers.keys()];
    for (const [text, ok] of powers)
        if (ok === false) warnings.push(`sessions ran on ${text}: not comparable with AC-power runs`);
    if (!Object.values(sizes).some(z => z.inUse))
        warnings.push(
            'no size says which real situation it stands for (sizes.<name>.inUse and inUse, references/fnbench.md "Sizes come from real use"): the table cannot tell which rows users hit',
        );
    const summary: SummaryOutput = {
        tool: 'fnbench',
        name: cfg.name,
        config: cfg.file,
        generated: new Date().toISOString(),
        repo: { path: b.repo, head: b.head },
        revs: b.revs,
        node,
        esbuild: b.esbuild,
        metric: cfg.metric,
        inUse: cfg.inUse ?? null,
        power,
        load: loads.length ? [Math.min(...loads), Math.max(...loads)] : null,
        variants: Object.fromEntries(
            Object.entries(b.variants).map(([n, v]) => [
                n,
                { base: v.base, files: v.files, side: v.side, sha256: v.sha256, modules: v.modules },
            ]),
        ),
        changed: b.changed,
        controls,
        sizes,
        model,
        callP: CALL_P,
        warnings,
    };
    writeJson(path.join(dir, 'summary.json'), summary);
    const lines = table(cfg, summary);
    fs.writeFileSync(path.join(dir, 'table.txt'), `${lines.join('\n')}\n`);
    for (const l of lines) console.log(l);
    console.log(`summary: ${path.join(dir, 'summary.json')} · table: ${path.join(dir, 'table.txt')}`);

    return summary;
};

const pad = (rows: readonly (readonly string[])[]): string[] => {
    const head = rows[0];
    if (!head) return [];
    const w = head.map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)));

    return rows.map(r =>
        r
            .map((c, i) => c.padEnd(w[i] ?? 0))
            .join('  ')
            .trimEnd(),
    );
};

/** The compact text table: one row per size, then shapes, the other metric, the model, controls and warnings. */
const table = (cfg: LoadedConfig, s: SummaryOutput): string[] => {
    const A = cfg.pureA;
    const B = cfg.pureB;
    const m = s.metric;
    const other: FnbenchMetric = m === 'cpu' ? 'wall' : 'cpu';
    const name: Record<FnbenchMetric, string> = { cpu: 'thread CPU', wall: 'wall time' };
    const L: string[] = [];
    const revA = s.revs['A'];
    const revB = s.revs['B'];
    L.push(
        `fnbench ${s.name} · ${A} ${revA?.rev ?? cfg.revs.A} → ${B} ${revB?.rev ?? cfg.revs.B} (${revB?.subject ?? ''})`,
    );
    L.push(
        `per call, median of session medians [session range] · ${name[m]} (${name[other]} below) · node ${s.node ?? '–'} · ${s.power.join(', ')} · load ${s.load ? s.load.join('–') : '–'}`,
    );
    if (s.inUse) L.push(`in real use: ${s.inUse.replace(/\s+/g, ' ').trim()}`);
    L.push('');
    const cmp = (z: AggSizeSummary, kind: ComparisonKind, label?: string): ComparisonEntry | undefined =>
        z.comparisons.find(c => c.kind === kind && (!label || c.label === label));
    const hybrids = Object.keys(cfg.variants).filter(n => {
        const v = cfg.variants[n];

        return v !== undefined && sideOf(v) === 'H';
    });
    const aa = cfg.controls.aa ? `${cfg.controls.aa}2/${cfg.controls.aa}` : null;
    const twice = cfg.controls.twice ? `${cfg.controls.twice}2x/${cfg.controls.twice}` : null;
    const hyLabel = (h: string): string => `${h}/${cfg.variants[h]?.base === 'A' ? A : B}`;
    const rows: string[][] = [
        [
            'size',
            'n×r',
            A,
            B,
            `${A}/${B}`,
            'Δ',
            'sep',
            'p',
            'verdict',
            ...(aa ? [aa] : []),
            ...(twice ? [twice] : []),
            ...hybrids.map(hyLabel),
            'E%',
        ],
    ];
    for (const [size, z] of Object.entries(s.sizes)) {
        const main = cmp(z, 'main')?.[m];
        const model = s.model?.sizes[size];
        const ctl = (c: ComparisonEntry | undefined, digits: boolean): string =>
            c
                ? `${fmtX(c[m].ratio)}${digits && c[m].control && c[m].control !== 'ok' ? ` (${c[m].control})` : ''}`
                : '–';
        const itemA = z.items[A];
        const itemB = z.items[B];
        rows.push([
            size,
            `${z.sessions}×${z.rounds}`,
            itemA
                ? fmtMed(itemA[m].median, itemA[m].range)
                : model && s.model?.variant === A
                  ? `~${fmtMs(model.predicted)} (model)`
                  : '–',
            itemB ? fmtMed(itemB[m].median, itemB[m].range) : '–',
            main
                ? `${fmtX(main.ratio)} [${main.range.map(fmtX).join('–')}]`
                : model?.ratio
                  ? `~${fmtX(model.ratio)} (model)`
                  : '–',
            main ? `${main.deltaPct > 0 ? '+' : ''}${main.deltaPct}%` : '–',
            main?.separated ?? '–',
            main?.p !== null && main?.p !== undefined ? String(main.p) : '–',
            main?.verdict ?? '–',
            ...(aa ? [ctl(cmp(z, 'aa'), true)] : []),
            ...(twice ? [ctl(cmp(z, 'twice'), true)] : []),
            ...hybrids.map(h => ctl(cmp(z, 'hybrid', hyLabel(h)), false)),
            z.placement.max !== null ? String(z.placement.max) : '–',
        ]);
    }
    L.push(...pad(rows));
    L.push('');
    for (const [size, z] of Object.entries(s.sizes)) {
        const shape = Object.entries(z.shape)
            .map(([k, v]) => `${k}=${fmtVal(v)}`)
            .join(' ');
        const desc = z.describe
            ? ` · ${Object.entries(z.describe)
                  .map(([k, v]) => `${k} ${fmtVal(v)}`)
                  .join(', ')}`
            : '';
        const reps = Object.values(z.reps).some(r => r > 1)
            ? ` · reps ${Object.entries(z.reps)
                  .map(([n, r]) => `${n} ${r}`)
                  .join(', ')}`
            : '';
        const dropped = z.dropped.length
            ? ` · not run: ${z.dropped.map(d => `${d.item} (${d.reason})`).join(', ')}`
            : '';
        L.push(
            `${size}: ${[shape, ...[desc, reps].map(x => x.slice(3)), `input ${z.input}`, dropped.slice(3)].filter(Boolean).join(' · ')}`,
        );
        if (z.inUse) L.push(`    in use: ${z.inUse.replace(/\s+/g, ' ').trim()}`);
        const parts = z.comparisons.map(
            c =>
                `${c.label} ${fmtX(c[other].ratio)} [${c[other].range.map(fmtX).join('–')}]${c.kind === 'main' || c.kind === 'hybrid' ? ` p ${c[other].p ?? '–'} ${c[other].verdict}` : ''}`,
        );
        const gc = Object.entries(z.items)
            .filter(([, it]) => it.gcMeanMs > 0)
            .map(([n, it]) => `${n} ${fmtMs(it.gcMeanMs)} (${it.gcBlockPct} %)`);
        const maxWallPerCpu = Math.max(...Object.values(z.items).map(it => it.wallPerCpu));
        L.push(
            `    ${other}: ${parts.join(' · ')} · ${other === 'wall' ? 'wall/cpu' : 'cpu/wall'} ≤ ${fmtX(maxWallPerCpu)}${gc.length ? ` · GC pauses per call, mean (share of blocks with one): ${gc.join(', ')}` : ''}`,
        );
        const paired = z.comparisons.filter(c => c.kind !== 'twice').map(c => `${c.label} ${c[m].pairedP ?? '–'}`);
        if (paired.length) L.push(`    paired p (sign-flip on per-session ratios, ${m}): ${paired.join(' · ')}`);
    }
    if (s.model) {
        L.push('');
        if (s.model.error) L.push(`model: ${s.model.error}`);
        else {
            const per = Object.entries(s.model.sizes)
                .filter(([, x]) => !x.fit)
                .map(([size, x]) =>
                    x.measured !== null
                        ? `${size} predicted ${fmtMs(x.predicted)}, measured ${fmtMs(x.measured)} (${(x.errorPct ?? 0) > 0 ? '+' : ''}${x.errorPct ?? 0}%)`
                        : `${size} predicted ${fmtMs(x.predicted)}${x.ratio ? ` → ${A}/${B} ~${fmtX(x.ratio)}` : ''} (not run)`,
                );
            L.push(
                `model: ${s.model.variant} ≈ k · cost(shape), cost = ${s.model.cost.replace(/\s+/g, ' ')}, fitted on ${s.model.fit.join(', ')}`,
            );
            L.push(`    ${per.join(' · ')}`);
        }
    }
    L.push('');
    const ctl = (entries: readonly ControlRatioEntry[]): string =>
        entries
            .map(c => `${c.size} ${fmtX(c.ratio)}${c.control && c.control !== 'ok' ? ` (${c.control})` : ''}`)
            .join(', ');
    const e = s.controls.placement.filter(
        (p): p is { size: string; max: number; retried: number; offP: number } => p.max !== null,
    );
    const maxWallCpu = s.controls.wallPerCpu.length ? Math.max(...s.controls.wallPerCpu.map(c => c.ratio)) : null;
    L.push(
        `controls: A/A ${s.controls.aa.length ? ctl(s.controls.aa) : '–'} · 2x ${s.controls.twice.length ? ctl(s.controls.twice) : '–'} · wall/cpu ≤ ${fmtX(maxWallCpu)} · E share ${e.length ? `≤ ${Math.max(...e.map(p => p.max))} % (main thread, lower bound), ${blocks(e.reduce((a, p) => a + p.retried, 0))} run again` : 'not watched'}`,
    );
    for (const w of s.warnings) L.push(`warning: ${w}`);

    return L;
};

// ------------------------------------------------------------------ main
const main = async (): Promise<void> => {
    const args = parseArgs();
    if (args['help']) {
        console.log(USAGE);

        return;
    }
    const childSpec = strArg(args['child']);
    if (childSpec) return child(childSpec);
    const cfg = await loadConfig(strArg(args['config']));
    const inputsArg = strArg(args['inputs']);
    if (inputsArg !== undefined) {
        const parsedInputs = FnbenchInputsModeSchema.safeParse(inputsArg);
        if (!parsedInputs.success) throw new Error('--inputs=settled|fresh');
        cfg.inputs = parsedInputs.data;
        cfg.measureKey = measureKeyOf(cfg);
    }
    // esbuild hands plugins real paths: a symlinked checkout would match no repo path
    const repo = fs.realpathSync(repoRoot(strArg(args['repo']) ?? cfg.repo));
    const run = runDir(strArg(args['run']) ?? cfg.name);
    const dir = path.join(run, 'fnbench');
    const only = args['dry'] ? ['build', 'plan'] : list(args['only']);
    const phase = (p: string): boolean => !only.length || only.includes(p);
    const requestedSizes = list(args['sizes']);
    const sizes = requestedSizes.length ? requestedSizes : Object.keys(cfg.sizes);
    for (const s of sizes)
        if (!cfg.sizes[s])
            throw new Error(`--sizes: the config has no size ${s} (${Object.keys(cfg.sizes).join(', ')})`);
    const budgetArg = numArg(args['budget']);
    const sessionsArg = numArg(args['sessions']);
    const roundsArg = numArg(args['rounds']);
    const pcoreArg = args['pcore'] === false ? 'off' : strArg(args['pcore']);
    const o: RunOverrides = {
        ...(budgetArg !== undefined ? { budget: budgetArg } : {}),
        ...(sessionsArg !== undefined ? { sessions: sessionsArg } : {}),
        ...(roundsArg !== undefined ? { rounds: roundsArg } : {}),
        ...(pcoreArg !== undefined ? { pcore: pcoreArg } : {}),
    };
    if (args['fresh'])
        for (const f of ['sessions', 'specs', 'calibration.json', 'plan.json', 'summary.json', 'table.txt'])
            fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    const statusFile = path.join(dir, 'status.json');
    const state: Record<string, unknown> = {
        state: 'running',
        pid: process.pid,
        startedAt: new Date().toISOString(),
    };
    const status: StatusWriter = {
        update: patch =>
            writeJsonSafe(statusFile, Object.assign(state, patch, { updatedAt: new Date().toISOString() })),
    };
    const stop = (signal: string, code: number): void => {
        if (running) running.kill('SIGKILL');
        status.update({ state: 'interrupted', signal });
        log(`fnbench interrupted by ${signal} — run the same command again to resume`);
        process.exit(code);
    };
    process.once('SIGINT', () => stop('SIGINT', 130));
    process.once('SIGTERM', () => stop('SIGTERM', 143));
    const slotArg = args['slot'] === false ? 'off' : strArg(args['slot']);
    const slotIsOff = slotOff(slotArg);
    const slot: SlotFn = async (label, role) => {
        if (slotIsOff) return { release() {} };
        let said = 0;

        return acquire(
            'machine',
            { kind: 'session', run: path.basename(run), label: `fnbench ${label}`, role },
            {
                onWait: w => {
                    if (Date.now() - said < HEARTBEAT_MS) return;
                    said = Date.now();
                    log(
                        `   ${label}: waiting for the machine slot, held by ${holderText(w.holder)} (${w.ahead} ahead)`,
                    );
                },
            },
        );
    };
    log(
        `fnbench ${cfg.name} · ${cfg.pureA} ${cfg.revs.A} → ${cfg.pureB} ${cfg.revs.B} · ${dir}${slotIsOff ? ' · machine slot OFF: not comparable' : ''}`,
    );
    const power = powerState();
    if (!power.ok) log(`warning: ${power.text} — timings on battery or in Low Power Mode are not comparable`);

    status.update({ phase: 'build' });
    let b = tryReadJsonFile(FnbenchBuildFileSchema, path.join(dir, 'build.json'));
    if (phase('build') || !b) b = await build(cfg, repo, dir, { rebuild: Boolean(args['rebuild']), slot });
    b.bundlesKey ??= keyOf(Object.fromEntries(Object.entries(b.variants).map(([n, v]) => [n, v.sha256])));
    let plan = tryReadJsonFile(FnbenchPlanFileSchema, path.join(dir, 'plan.json'));
    // the performance-core gate as it really is (on only when it works): part of the plan's keys
    const gate = phase('plan') || phase('run') ? await pcoreGate(o) : null;
    if (gate && !gate.pcore) log(`pcore: off — ${gate.reason ?? 'unknown'}`);
    const pcoreMode = gate?.pcore ? 'on' : 'off';
    o.pcoreMode = pcoreMode;
    // a size planned for other bundles or another config (an older plan.json, another --sizes) is stale
    const isCurrent = (p: FnbenchSizePlan | undefined): boolean =>
        Boolean(p && p.bundlesKey === b.bundlesKey && p.measureKey === cfg.measureKey);
    if (phase('plan')) {
        status.update({ phase: 'calibrate' });
        const cal = await calibrate(cfg, b, dir, sizes, o, slot);
        const planned: Record<string, FnbenchSizePlan> = {};
        for (const size of sizes) {
            const calEntry = cal[size];
            if (!calEntry) throw new Error(`missing calibration for size ${size}`);
            planned[size] = planSize(cfg, b, calEntry, size, o);
        }
        // sizes planned before (another --sizes) stay, in config order
        const keep = plan?.sizes ?? {};
        const mergedSizes: Record<string, FnbenchSizePlan> = {};
        for (const s of Object.keys(cfg.sizes)) {
            const entry = planned[s] ?? keep[s];
            if (entry) mergedSizes[s] = entry;
        }
        plan = { at: new Date().toISOString(), sizes: mergedSizes };
        writeJson(path.join(dir, 'plan.json'), plan);
        for (const size of sizes) {
            const sp = mergedSizes[size];
            if (sp) log(planText(size, sp));
        }
        const est = sizes.reduce((a, size) => a + (mergedSizes[size]?.estMs ?? 0), 0);
        const totalSessions = sizes.reduce((a, size) => a + (mergedSizes[size]?.sessions ?? 0), 0);
        log(`plan: ${totalSessions} sessions, est ${dur(est, true)} ≈ ${clock(Date.now() + est)}`);
    }
    if (args['dry']) {
        gate?.pcore?.close();
        status.update({ state: 'finished', phase: 'dry' });

        return;
    }
    if (phase('run')) {
        if (!plan) throw new Error(`no plan.json in ${dir}: run with --only=build,plan first (or without --only)`);
        const activePlan = plan;
        const missing = sizes.filter(s => !activePlan.sizes[s]);
        if (missing.length)
            throw new Error(`plan.json has no plan for ${missing.join(', ')}: run the plan phase for them`);
        const stale = sizes.filter(s => !isCurrent(activePlan.sizes[s]) || activePlan.sizes[s]?.pcore !== pcoreMode);
        if (stale.length)
            throw new Error(
                `plan.json is stale for ${stale.join(', ')} (other bundles, config or --pcore): run the plan phase again (drop --only)`,
            );
        const runSizes: Record<string, FnbenchSizePlan> = {};
        for (const [s, sp] of Object.entries(activePlan.sizes)) if (sizes.includes(s)) runSizes[s] = sp;
        await runSessions(cfg, b, dir, { ...activePlan, sizes: runSizes }, slot, status, gate);
    }
    gate?.pcore?.close();
    if (phase('aggregate')) {
        if (!plan) throw new Error(`no plan.json in ${dir}`);
        const activePlan = plan;
        status.update({ phase: 'aggregate' });
        const stale = Object.keys(activePlan.sizes).filter(s => !isCurrent(activePlan.sizes[s]));
        const notes = stale.map(
            s => `${s} is left out: planned for other bundles or another config (run --sizes=${s} again)`,
        );
        const currentSizes: Record<string, FnbenchSizePlan> = {};
        for (const [s, sp] of Object.entries(activePlan.sizes)) if (!stale.includes(s)) currentSizes[s] = sp;
        aggregate(cfg, b, dir, { ...activePlan, sizes: currentSizes }, notes);
    }
    status.update({ state: 'finished', current: null });
};

if (import.meta.main) {
    main().catch((e: unknown) => {
        // a child's stack goes to the parent, which keeps its first frame
        const isChild = process.argv.some(a => a.startsWith('--child='));
        console.error(isChild && e instanceof Error && e.stack ? e.stack : `fnbench: ${errorMessage(e)}`);
        process.exit(1);
    });
}
