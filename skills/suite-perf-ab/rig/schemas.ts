/**
 * Shared Zod v4 schemas and structural interfaces for the suite-perf-ab rig's JSON files and external
 * module contracts: `run.json`, `plan.json`, `out/plan-status.json`, `out/progress/<session>.json`,
 * `build-status.json`, `.perf-ab-build.json`, `$PERF_AB_HOME/machine.json`, `pcore` native helper
 * replies, V8 `.cpuprofile` files, build fingerprints, bundle diffs, Playwright, and `source-map`.
 *
 * `z.looseObject(...)` is used for user-edited and forward-compatible JSON files (`run.json`, status
 * snapshots, progress files, session records, `machine.json`) so unknown or custom keys (`//`, `cfg`,
 * scenario-specific fields) survive read-modify-write (`updateRun`) and historical files keep parsing.
 */
import { z } from 'zod';

import { TargetSchema, type Target } from '../../../shared/parse.ts';

export { TargetSchema, type Target };

// ------------------------------------------------------------------ shared primitives
export const BuildProfileNameSchema = z.enum(['release', 'preview']);
export type BuildProfileName = z.infer<typeof BuildProfileNameSchema>;

export const RoleSchema = z.enum(['counts', 'trial', 'timing', 'control']);
export type Role = z.infer<typeof RoleSchema>;

export const SeparationSchema = z.enum(['B lower', 'B higher', 'overlap']);
export type Separation = z.infer<typeof SeparationSchema>;

export const PowerSourceSchema = z.enum(['ac', 'battery', 'unknown']);
export type PowerSource = z.infer<typeof PowerSourceSchema>;

export const PowerStateSchema = z.object({
    source: PowerSourceSchema,
    lowPower: z.boolean().nullable(),
    ok: z.boolean(),
    text: z.string(),
    at: z.string(),
});
export type PowerState = z.infer<typeof PowerStateSchema>;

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

export interface PwRoute {
    request: () => PwRequest;
    fulfill: (options: {
        status?: number;
        contentType?: string;
        body?: string | Buffer;
        headers?: Record<string, string>;
    }) => Promise<void>;
    abort: (errorCode?: string) => Promise<void>;
}

export interface PwCdpSession {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    detach: () => Promise<void>;
}

export interface PwPage {
    goto: (url: string, options?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
    locator: (selector: string) => PwLocator;
    getByRole: (role: string, options?: { name?: string }) => PwLocator;
    getByText: (text: string) => PwLocator;
    evaluate: (expression: string, arg?: unknown) => Promise<unknown>;
    waitForFunction: (
        expression: string,
        arg?: unknown,
        options?: { timeout?: number; polling?: number },
    ) => Promise<unknown>;
    waitForLoadState: (state?: string, options?: { timeout?: number }) => Promise<void>;
    waitForTimeout: (ms: number) => Promise<void>;
    screenshot: (options: { path: string }) => Promise<unknown>;
}

export interface PwContext {
    pages: () => PwPage[];
    newPage: () => Promise<PwPage>;
    addInitScript: (script: string) => Promise<void>;
    newCDPSession: (page: PwPage) => Promise<PwCdpSession>;
    route: (url: string | RegExp, handler: (route: PwRoute) => Promise<void> | void) => Promise<void>;
    waitForEvent: (event: string, options?: { timeout?: number }) => Promise<unknown>;
    on: (event: 'requestfailed', listener: (req: PwRequest) => void) => void;
    close: () => Promise<void>;
}

export interface PwBrowser {
    newContext: (options?: Record<string, unknown>) => Promise<PwContext>;
    newBrowserCDPSession: () => Promise<PwCdpSession>;
    version: () => string;
    close: () => Promise<void>;
}

export interface PwChromium {
    executablePath: () => string;
    launch: (options?: Record<string, unknown>) => Promise<PwBrowser>;
    launchPersistentContext: (userDataDir: string, options?: Record<string, unknown>) => Promise<PwContext>;
}

export interface PwElectronModule {
    app: {
        getPath: (name: string) => string;
    };
}

export interface PwElectronApp {
    context: () => PwContext;
    firstWindow: (options?: { timeout?: number }) => Promise<PwPage>;
    evaluate: <R>(fn: (electron: PwElectronModule) => R | Promise<R>) => Promise<R>;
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
    'launch' in v &&
    typeof v.launch === 'function' &&
    'launchPersistentContext' in v &&
    typeof v.launchPersistentContext === 'function';

const isPwElectron = (v: unknown): v is PwElectron =>
    typeof v === 'object' && v !== null && 'launch' in v && typeof v.launch === 'function';

export const isPlaywrightModule = (v: unknown): v is PlaywrightModule =>
    typeof v === 'object' &&
    v !== null &&
    'chromium' in v &&
    isPwChromium(v.chromium) &&
    '_electron' in v &&
    isPwElectron(v._electron);

// ------------------------------------------------------------------ source-map structural interface
export interface OriginalPosition {
    source: string | null;
    line: number | null;
    column: number | null;
    name: string | null;
}

export interface SourceMapConsumerInstance {
    originalPositionFor: (pos: { line: number; column: number }) => OriginalPosition | null;
    destroy?: () => void;
}

export type SourceMapConsumerCtor = new (
    rawSourceMap: unknown,
) => SourceMapConsumerInstance | Promise<SourceMapConsumerInstance>;

export interface SourceMapModule {
    SourceMapConsumer: SourceMapConsumerCtor;
}

export const isSourceMapModule = (v: unknown): v is SourceMapModule =>
    typeof v === 'object' && v !== null && 'SourceMapConsumer' in v && typeof v.SourceMapConsumer === 'function';

// ------------------------------------------------------------------ build fingerprints
export const ReleaseInfoSchema = z.object({
    version: z.string(),
    suiteType: TargetSchema,
    codesign: z.boolean(),
});
export type ReleaseInfo = z.infer<typeof ReleaseInfoSchema>;

export const CompilerAreaSchema = z.object({
    area: z.string(),
    files: z.number(),
    sentinels: z.number(),
});
export type CompilerArea = z.infer<typeof CompilerAreaSchema>;

export const CompilerReportSchema = z.looseObject({
    sentinels: z.number(),
    compiledSentinels: z.number().nullable(),
    reactOwn: z.number().nullable(),
    files: z.number().nullable(),
    areas: z.array(CompilerAreaSchema),
    configured: z.array(z.string()).nullable(),
    unmatched: z.array(z.string()),
    outside: z.number(),
    unmapped: z.number(),
    moreAreas: z.exactOptional(z.number()),
});
export type CompilerReport = z.infer<typeof CompilerReportSchema>;

export const FingerprintPartSchema = z.looseObject({
    dir: z.exactOptional(z.string()),
    files: z.number(),
    bytes: z.number(),
    commit: z.string().nullable(),
    verified: z.exactOptional(z.boolean().nullable()),
    others: z.exactOptional(z.array(z.string())),
    release: z.exactOptional(ReleaseInfoSchema.nullable()),
    sentinels: z.number(),
    coverageFiles: z.exactOptional(z.number()),
});
export type FingerprintPart = z.infer<typeof FingerprintPartSchema>;

export const FingerprintSchema = z.looseObject({
    v: z.number(),
    target: z.exactOptional(z.string()),
    dir: z.exactOptional(z.string()),
    at: z.string(),
    commit: z.string().nullable(),
    verified: z.boolean().nullable(),
    mixed: z.array(z.string()).nullable(),
    release: ReleaseInfoSchema.nullable(),
    files: z.number(),
    coverageFiles: z.number(),
    compiler: CompilerReportSchema,
    parts: z.record(z.string(), FingerprintPartSchema),
});
export type Fingerprint = z.infer<typeof FingerprintSchema>;

// ------------------------------------------------------------------ bundle diff (bundlediff.ts)
export const BundleDiffEntrySchema = z.object({
    file: z.string(),
    kind: z.enum(['code', 'only-A', 'only-B', 'duplicate']),
    a: z.number().nullable(),
    b: z.number().nullable(),
    delta: z.number().nullable(),
    side: z.exactOptional(z.enum(['A', 'B'])),
});
export type BundleDiffEntry = z.infer<typeof BundleDiffEntrySchema>;

export const BundlePartDiffSchema = z.object({
    files: z.tuple([z.number(), z.number()]),
    byteSame: z.number(),
    identical: z.boolean(),
    differing: z.array(BundleDiffEntrySchema),
});
export type BundlePartDiff = z.infer<typeof BundlePartDiffSchema>;

export const BundleTargetDiffSchema = z.object({
    identical: z.boolean(),
    parts: z.record(z.string(), BundlePartDiffSchema),
});
export type BundleTargetDiff = z.infer<typeof BundleTargetDiffSchema>;

export const BundleDiffRecordSchema = z.looseObject({
    v: z.number(),
    key: z.string(),
    at: z.string(),
    ms: z.number(),
    identical: z.boolean(),
    parts: z.record(z.string(), BundlePartDiffSchema),
});
export type BundleDiffRecord = z.infer<typeof BundleDiffRecordSchema>;

export const RunBundlesSchema = z.record(z.string(), z.record(z.string(), BundleDiffRecordSchema));
export type RunBundles = z.infer<typeof RunBundlesSchema>;

export const CloneBuildStateSchema = z.looseObject({
    targets: z.exactOptional(
        z.record(
            z.string(),
            z.looseObject({
                at: z.exactOptional(z.string().nullable()),
            }),
        ),
    ),
});
export type CloneBuildState = z.infer<typeof CloneBuildStateSchema>;

// ------------------------------------------------------------------ run.json
export const RunSideSchema = z.looseObject({
    label: z.exactOptional(z.string()),
    rev: z.exactOptional(z.string()),
    sha: z.exactOptional(z.string().nullable()),
    buildSha: z.exactOptional(z.string().nullable()),
    profile: z.exactOptional(z.string().nullable()),
    clone: z.exactOptional(z.string().nullable()),
    web: z.exactOptional(z.string().nullable()),
    desktop: z.exactOptional(z.string().nullable()),
    url: z.exactOptional(z.string().nullable()),
    variant: z.exactOptional(z.string().nullable()),
    patch: z.exactOptional(z.string().nullable()),
    electron: z.exactOptional(z.string().nullable()),
    bridgePort: z.exactOptional(z.number().nullable()),
    guide: z.exactOptional(z.unknown()),
    markers: z.exactOptional(z.record(z.string(), z.unknown())),
    fingerprint: z.exactOptional(z.union([FingerprintSchema, z.record(z.string(), FingerprintSchema)]).nullable()),
});
export type RunSide = z.infer<typeof RunSideSchema>;

export const RunBuildConfigSchema = z.looseObject({
    profile: z.exactOptional(z.string()),
});
export type RunBuildConfig = z.infer<typeof RunBuildConfigSchema>;

export const RunEmulatorConfigSchema = z.looseObject({
    model: z.exactOptional(z.string()),
    fw: z.exactOptional(z.string()),
    mnemonic: z.exactOptional(z.string()),
    passphrase: z.exactOptional(z.boolean()),
    label: z.exactOptional(z.string()),
});
export type RunEmulatorConfig = z.infer<typeof RunEmulatorConfigSchema>;

export const RunFileSchema = z.looseObject({
    id: z.exactOptional(z.string()),
    title: z.exactOptional(z.string()),
    pr: z.exactOptional(z.string()),
    repo: z.exactOptional(z.string()),
    target: z.exactOptional(z.string()),
    device: z.exactOptional(z.string()),
    network: z.exactOptional(z.string()),
    webBase: z.exactOptional(z.string().nullable()),
    bridgePort: z.exactOptional(z.number().nullable()),
    scenario: z.exactOptional(z.string()),
    cfg: z.exactOptional(z.record(z.string(), z.unknown())),
    build: z.exactOptional(RunBuildConfigSchema),
    emulator: z.exactOptional(RunEmulatorConfigSchema),
    sides: z.record(z.string(), RunSideSchema),
    bundles: z.exactOptional(RunBundlesSchema),
    base: z.exactOptional(z.record(z.string(), z.unknown()).nullable()),
});
export type RunFile = z.infer<typeof RunFileSchema>;

export type LoadedRun = RunFile & {
    dir: string;
    file: string;
};

export type ResolvedSide = RunSide & {
    key: string;
};

// ------------------------------------------------------------------ plan.json
export const PlanPassSchema = z.looseObject({
    name: z.string(),
    role: z.exactOptional(z.string()),
    extends: z.exactOptional(z.string()),
    order: z.exactOptional(z.string()),
    optional: z.exactOptional(z.boolean()),
    purpose: z.exactOptional(z.string()),
    args: z.exactOptional(z.record(z.string(), z.unknown())),
});
export type PlanPass = z.infer<typeof PlanPassSchema>;

export const PlanFileSchema = z.looseObject({
    passes: z.array(PlanPassSchema),
});
export type PlanFile = z.infer<typeof PlanFileSchema>;

// ------------------------------------------------------------------ session records & timing
export const SessionTimingSchema = z.looseObject({
    startedAt: z.exactOptional(z.string()),
    durationMs: z.number(),
    queueMs: z.exactOptional(z.number()),
    overheadMs: z.exactOptional(z.number()),
    iterMs: z.exactOptional(z.record(z.string(), z.array(z.number()))),
});
export type SessionTiming = z.infer<typeof SessionTimingSchema>;

export const SessionMetaRecordSchema = z.looseObject({
    sha: z.exactOptional(z.string().nullable()),
    buildSha: z.exactOptional(z.string().nullable()),
    cfg: z.exactOptional(z.record(z.string(), z.unknown())),
    altInject: z.exactOptional(z.number()),
    target: z.exactOptional(z.string()),
    k: z.exactOptional(z.number()),
    rates: z.exactOptional(z.array(z.number())),
    finished: z.exactOptional(z.string().nullable()),
    timing: z.exactOptional(SessionTimingSchema.nullable()),
});
export type SessionMetaRecord = z.infer<typeof SessionMetaRecordSchema>;

export const SessionRecordBriefSchema = z.looseObject({
    complete: z.exactOptional(z.boolean()),
    meta: z.exactOptional(SessionMetaRecordSchema.nullable()),
    env: z.exactOptional(
        z
            .looseObject({
                build: z.exactOptional(
                    z
                        .looseObject({
                            commit: z.exactOptional(z.string().nullable()),
                        })
                        .nullable(),
                ),
            })
            .nullable(),
    ),
});
export type SessionRecordBrief = z.infer<typeof SessionRecordBriefSchema>;

// ------------------------------------------------------------------ progress & status files
export const ProgressGateSchema = z.looseObject({
    since: z.exactOptional(z.union([z.string(), z.number()]).nullable()),
    free: z.exactOptional(z.number().nullable()),
    total: z.exactOptional(z.number().nullable()),
    need: z.exactOptional(z.number().nullable()),
    attempts: z.exactOptional(z.number()),
    share: z.exactOptional(z.number().nullable()),
    ghz: z.exactOptional(z.number().nullable()),
    ref: z.exactOptional(z.number().nullable()),
});
export type ProgressGate = z.infer<typeof ProgressGateSchema>;

export const ProgressQueueSchema = z.looseObject({
    holder: z.exactOptional(z.string().nullable()),
    ahead: z.exactOptional(z.number().nullable()),
    since: z.exactOptional(z.string().nullable()),
});
export type ProgressQueue = z.infer<typeof ProgressQueueSchema>;

export const SessionProgressSchema = z.looseObject({
    session: z.exactOptional(z.string()),
    side: z.exactOptional(z.string()),
    pid: z.exactOptional(z.number().nullable()),
    startedAt: z.exactOptional(z.string().nullable()),
    updatedAt: z.exactOptional(z.string().nullable()),
    stage: z.exactOptional(z.string()),
    stageAt: z.exactOptional(z.string().nullable()),
    rate: z.exactOptional(z.number().nullable()),
    rates: z.exactOptional(z.array(z.number())),
    rateIndex: z.exactOptional(z.number().nullable()),
    iteration: z.exactOptional(z.number().nullable()),
    k: z.exactOptional(z.number().nullable()),
    warmup: z.exactOptional(z.number().nullable()),
    phase: z.exactOptional(z.string().nullable()),
    unitsDone: z.exactOptional(z.number()),
    unitsTotal: z.exactOptional(z.number()),
    iterMs: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    discards: z.exactOptional(z.number()),
    gateWaitMs: z.exactOptional(z.number()),
    gate: z.exactOptional(ProgressGateSchema.nullable()),
    queue: z.exactOptional(ProgressQueueSchema.nullable()),
    error: z.exactOptional(z.string().nullable()),
});
export type SessionProgress = z.infer<typeof SessionProgressSchema>;

export const PlanTotalsSchema = z.object({
    toRun: z.number(),
    done: z.number(),
    failed: z.number(),
    skipped: z.number(),
    notRun: z.exactOptional(z.number()),
});
export type PlanTotals = z.infer<typeof PlanTotalsSchema>;

export const PlanPassRowSchema = z.looseObject({
    name: z.string(),
    base: z.exactOptional(z.string()),
    role: z.exactOptional(z.string()),
    sessions: z.exactOptional(z.number()),
    done: z.exactOptional(z.number()),
    completeBefore: z.exactOptional(z.number()),
    failed: z.exactOptional(z.number()),
    notRun: z.exactOptional(z.number()),
    state: z.string(),
    reason: z.exactOptional(z.string().nullable()),
    leftMs: z.exactOptional(z.number().nullable()),
    rough: z.exactOptional(z.boolean()),
    finishAt: z.exactOptional(z.string().nullable()),
});
export type PlanPassRow = z.infer<typeof PlanPassRowSchema>;

export const FailedPassSchema = z.looseObject({
    reason: z.string(),
    session: z.string(),
    via: z.exactOptional(z.string().nullable()),
    at: z.exactOptional(z.string()),
});
export type FailedPass = z.infer<typeof FailedPassSchema>;

export const PlanSessionEntrySchema = z.looseObject({
    id: z.string(),
    pass: z.exactOptional(z.string()),
    side: z.exactOptional(z.string()),
    state: z.exactOptional(z.string()),
    startedAt: z.exactOptional(z.string().nullable()),
    endedAt: z.exactOptional(z.string().nullable()),
    durationMs: z.exactOptional(z.number().nullable()),
    exit: z.exactOptional(z.union([z.number(), z.string()]).nullable()),
    iterations: z.exactOptional(z.number()),
    complete: z.exactOptional(z.boolean()),
});
export type PlanSessionEntry = z.infer<typeof PlanSessionEntrySchema>;

export const PlanCurrentSchema = z.looseObject({
    id: z.exactOptional(z.string()),
    session: z.exactOptional(z.string()),
    pass: z.exactOptional(z.string()),
    side: z.exactOptional(z.string()),
    pid: z.exactOptional(z.number().nullable()),
    startedAt: z.exactOptional(z.string().nullable()),
    updatedAt: z.exactOptional(z.string().nullable()),
    stage: z.exactOptional(z.string()),
    stageAt: z.exactOptional(z.string().nullable()),
    rate: z.exactOptional(z.number().nullable()),
    iteration: z.exactOptional(z.number().nullable()),
    k: z.exactOptional(z.number().nullable()),
    phase: z.exactOptional(z.string().nullable()),
    gate: z.exactOptional(ProgressGateSchema.nullable()),
    queue: z.exactOptional(ProgressQueueSchema.nullable()),
    log: z.exactOptional(z.string().nullable()),
    estMs: z.exactOptional(z.number().nullable()),
    estRough: z.exactOptional(z.boolean()),
    discards: z.exactOptional(z.number()),
    waiting: z.exactOptional(z.string().nullable()),
    next: z.exactOptional(z.string()),
    since: z.exactOptional(z.string().nullable()),
    load: z.exactOptional(z.number()),
    maxLoad: z.exactOptional(z.number()),
    power: z.exactOptional(
        z
            .looseObject({
                source: z.exactOptional(z.string()),
                lowPower: z.exactOptional(z.boolean().nullable()),
                text: z.exactOptional(z.string()),
            })
            .nullable(),
    ),
});
export type PlanCurrent = z.infer<typeof PlanCurrentSchema>;

export const PlanStatusSchema = z.looseObject({
    run: z.exactOptional(z.string()),
    plan: z.exactOptional(z.string()),
    pid: z.exactOptional(z.number().nullable()),
    state: z.exactOptional(z.string()),
    startedAt: z.exactOptional(z.string().nullable()),
    started: z.exactOptional(z.string().nullable()),
    updatedAt: z.exactOptional(z.string().nullable()),
    finished: z.exactOptional(z.string().nullable()),
    elapsedMs: z.exactOptional(z.number().nullable()),
    totals: z.exactOptional(PlanTotalsSchema),
    total: z.exactOptional(z.number()),
    done: z.exactOptional(z.number()),
    skipped: z.exactOptional(z.number()),
    failed: z.exactOptional(z.array(z.string())),
    current: z.exactOptional(PlanCurrentSchema.nullable()),
    passes: z.exactOptional(z.array(PlanPassRowSchema)),
    failedPasses: z.exactOptional(z.record(z.string(), FailedPassSchema)),
    powerWaitMs: z.exactOptional(z.number()),
    log: z.exactOptional(z.string().nullable()),
    sessions: z.exactOptional(z.array(PlanSessionEntrySchema)),
    discards: z.exactOptional(z.number()),
    gateWaitMs: z.exactOptional(z.number()),
    etaMs: z.exactOptional(z.number().nullable()),
    etaAt: z.exactOptional(z.string().nullable()),
    etaRough: z.exactOptional(z.boolean()),
});
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const BuildStepStatusSchema = z.looseObject({
    i: z.number(),
    n: z.number(),
    name: z.string(),
    startedAt: z.exactOptional(z.string().nullable()),
    estMs: z.exactOptional(z.number().nullable()),
});
export type BuildStepStatus = z.infer<typeof BuildStepStatusSchema>;

export const BuildWaitingSchema = z.looseObject({
    lock: z.string(),
    holder: z.string(),
    since: z.exactOptional(z.string().nullable()),
});
export type BuildWaiting = z.infer<typeof BuildWaitingSchema>;

export const BuildStatusSchema = z.looseObject({
    pid: z.exactOptional(z.number().nullable()),
    state: z.string(),
    startedAt: z.exactOptional(z.string().nullable()),
    updatedAt: z.exactOptional(z.string().nullable()),
    side: z.exactOptional(z.string().nullable()),
    step: z.exactOptional(BuildStepStatusSchema.nullable()),
    waiting: z.exactOptional(BuildWaitingSchema.nullable()),
    etaMs: z.exactOptional(z.number().nullable()),
    etaAt: z.exactOptional(z.string().nullable()),
    error: z.exactOptional(z.string().nullable()),
});
export type BuildStatus = z.infer<typeof BuildStatusSchema>;

// ------------------------------------------------------------------ pcore native helper & machine.json
export const PerfLevelSchema = z.object({
    name: z.string(),
    logical: z.number(),
    physical: z.number(),
});
export type PerfLevel = z.infer<typeof PerfLevelSchema>;

export const PcoreCoresReplySchema = z.object({
    nperflevels: z.number(),
    levels: z.array(PerfLevelSchema),
    threadCounts: z.boolean(),
    threadCountsError: z.exactOptional(z.string().nullable()),
});
export type PcoreCoresReply = z.infer<typeof PcoreCoresReplySchema>;

export const PcoreSpinReplySchema = z.object({
    ms: z.number(),
    p: z.number(),
    e: z.number(),
    pGHz: z.number(),
});
export type PcoreSpinReply = z.infer<typeof PcoreSpinReplySchema>;

export const PcoreFindEntrySchema = z.object({
    pid: z.number(),
    tid: z.number(),
    name: z.string(),
    p: z.number().nullable(),
    e: z.number().nullable(),
    pp: z.number().nullable(),
    pe: z.number().nullable(),
});
export type PcoreFindEntry = z.infer<typeof PcoreFindEntrySchema>;

export const PcoreWatchSampleDataSchema = z.object({
    t: z.number(),
    p: z.number(),
    e: z.number(),
    pc: z.number(),
    ec: z.number(),
    pri: z.number(),
    cur: z.number(),
    r: z.exactOptional(z.number()),
});
export type PcoreWatchSampleData = z.infer<typeof PcoreWatchSampleDataSchema>;

export const PcoreWatchLineSchema = z.union([z.object({ error: z.string() }), PcoreWatchSampleDataSchema]);
export type PcoreWatchLine = z.infer<typeof PcoreWatchLineSchema>;

export const CoreMapCheckSchema = z.object({
    order: z.string(),
    spinPms: z.number(),
    spinEms: z.number(),
    spinGHz: z.number(),
    liftPms: z.number(),
    liftEms: z.number(),
});
export type CoreMapCheck = z.infer<typeof CoreMapCheckSchema>;

export const MachineCacheSchema = z.looseObject({
    id: z.string(),
    levels: z.exactOptional(z.array(PerfLevelSchema)),
    threadCounts: z.exactOptional(z.boolean()),
    threadCountsError: z.exactOptional(z.string().nullable()),
    order: z.exactOptional(z.string()),
    verified: z.exactOptional(z.boolean()),
    pIndices: z.exactOptional(z.array(z.number()).nullable()),
    check: z.exactOptional(CoreMapCheckSchema.nullable()),
    spinGHz: z.exactOptional(z.number().nullable()),
    ready: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    pri: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    at: z.string(),
});
export type MachineCache = z.infer<typeof MachineCacheSchema>;

// ------------------------------------------------------------------ V8 CPU profile (attr.ts)
export const CpuProfileCallFrameSchema = z.looseObject({
    functionName: z.string(),
    scriptId: z.exactOptional(z.string()),
    url: z.string(),
    lineNumber: z.number(),
    columnNumber: z.number(),
});
export type CpuProfileCallFrame = z.infer<typeof CpuProfileCallFrameSchema>;

export const CpuProfileNodeSchema = z.looseObject({
    id: z.number(),
    callFrame: CpuProfileCallFrameSchema,
    children: z.exactOptional(z.array(z.number())),
});
export type CpuProfileNode = z.infer<typeof CpuProfileNodeSchema>;

export const CpuProfileSchema = z.looseObject({
    nodes: z.array(CpuProfileNodeSchema),
    samples: z.array(z.number()),
    timeDeltas: z.array(z.number()),
});
export type CpuProfile = z.infer<typeof CpuProfileSchema>;
