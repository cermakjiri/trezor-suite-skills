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

export interface PwConsoleMessage {
    type: () => string;
    text: () => string;
}

export type PageFunction = string | ((...args: never[]) => unknown);

export interface PwKeyboard {
    press: (key: string) => Promise<void>;
    type: (text: string, options?: { delay?: number }) => Promise<void>;
}

export interface PwMouse {
    move: (x: number, y: number) => Promise<void>;
    wheel: (deltaX: number, deltaY: number) => Promise<void>;
}

export interface PwPage {
    url: () => string;
    goto: (url: string, options?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
    locator: (selector: string) => PwLocator;
    getByRole: (role: string, options?: { name?: string }) => PwLocator;
    getByText: (text: string) => PwLocator;
    click: (selector: string, options?: { timeout?: number }) => Promise<void>;
    fill: (selector: string, value: string, options?: { timeout?: number }) => Promise<void>;
    hover: (selector: string, options?: { timeout?: number }) => Promise<void>;
    inputValue: (selector: string, options?: { timeout?: number }) => Promise<string>;
    $: (selector: string) => Promise<unknown>;
    keyboard: PwKeyboard;
    mouse: PwMouse;
    evaluate: (expression: PageFunction, arg?: unknown) => Promise<unknown>;
    waitForFunction: (
        expression: PageFunction,
        arg?: unknown,
        options?: { timeout?: number; polling?: number },
    ) => Promise<unknown>;
    waitForLoadState: (state?: string, options?: { timeout?: number }) => Promise<void>;
    waitForTimeout: (ms: number) => Promise<void>;
    screenshot: (options: { path: string }) => Promise<unknown>;
    on: ((event: 'close', listener: () => void) => void) &
        ((event: 'console', listener: (msg: PwConsoleMessage) => void) => void) &
        ((event: 'pageerror', listener: (err: unknown) => void) => void);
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

export interface PwElectronIpcEvent {
    reply: (channel: string, ...args: unknown[]) => void;
}

export type PwElectronIpcListener = (event: PwElectronIpcEvent, ...args: unknown[]) => void;

export interface PwElectronIpcMain {
    listeners: (channel: string) => PwElectronIpcListener[];
    removeAllListeners: (channel: string) => void;
    on: (channel: string, listener: PwElectronIpcListener) => void;
    eventNames: () => (string | symbol)[];
}

export interface PwElectronModule {
    app: {
        getPath: (name: string) => string;
    };
    ipcMain: PwElectronIpcMain;
}

export interface PwElectronApp {
    context: () => PwContext;
    firstWindow: (options?: { timeout?: number }) => Promise<PwPage>;
    evaluate: {
        <R>(fn: (electron: PwElectronModule) => R | Promise<R>): Promise<R>;
        <R, Arg>(fn: (electron: PwElectronModule, arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
    };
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

export const CloneTargetStateSchema = z.looseObject({
    ok: z.exactOptional(z.boolean()),
    dir: z.exactOptional(z.string()),
    s: z.exactOptional(z.number()),
    jsFiles: z.exactOptional(z.number()),
    at: z.exactOptional(z.string().nullable()),
    fingerprint: z.exactOptional(FingerprintSchema.nullable()),
});
export type CloneTargetState = z.infer<typeof CloneTargetStateSchema>;

export const CloneBuildStateSchema = z.looseObject({
    sha: z.exactOptional(z.string()),
    buildSha: z.exactOptional(z.string()),
    variant: z.exactOptional(z.string().nullable()),
    patch: z.exactOptional(z.string().nullable()),
    patchHash: z.exactOptional(z.string().nullable()),
    profile: z.exactOptional(z.string()),
    node: z.exactOptional(z.string().nullable()),
    guide: z.exactOptional(z.string().nullable()),
    targets: z.exactOptional(z.record(z.string(), CloneTargetStateSchema)),
});
export type CloneBuildState = z.infer<typeof CloneBuildStateSchema>;

export const TimingsFileSchema = z.looseObject({
    steps: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    updatedAt: z.exactOptional(z.string()),
});
export type TimingsFile = z.infer<typeof TimingsFileSchema>;

// ------------------------------------------------------------------ run.json
export const RebasedInfoSchema = z.object({
    head: z.string(),
    onto: z.string(),
});
export type RebasedInfo = z.infer<typeof RebasedInfoSchema>;

export const RunSideSchema = z.looseObject({
    label: z.exactOptional(z.string()),
    rev: z.exactOptional(z.string()),
    sha: z.exactOptional(z.string().nullable()),
    buildSha: z.exactOptional(z.string().nullable()),
    rebased: z.exactOptional(RebasedInfoSchema.nullable()),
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
    prepare: z.exactOptional(z.boolean()),
    model: z.exactOptional(z.string()),
    fw: z.exactOptional(z.string()),
    mnemonic: z.exactOptional(z.string()),
    passphrase: z.exactOptional(z.boolean()),
    label: z.exactOptional(z.string()),
});
export type RunEmulatorConfig = z.infer<typeof RunEmulatorConfigSchema>;

export const RunBootConfigSchema = z.looseObject({
    logMarks: z.exactOptional(z.record(z.string(), z.string())),
    expectTransports: z.exactOptional(z.union([z.string(), z.array(z.string())])),
});
export type RunBootConfig = z.infer<typeof RunBootConfigSchema>;

export const RunBasePrSchema = z.looseObject({
    number: z.number(),
    url: z.string(),
    title: z.exactOptional(z.string().nullable()),
    headRefName: z.exactOptional(z.string().nullable()),
    cross: z.exactOptional(z.boolean().nullable()),
    mergeable: z.exactOptional(z.string().nullable()),
});
export type RunBasePr = z.infer<typeof RunBasePrSchema>;

export const RunBaseAlsoSchema = z.looseObject({
    key: z.string(),
    pr: z.number(),
    url: z.string(),
    head: z.string(),
    mergeBase: z.string(),
    behind: z.number(),
    rev: z.string(),
});
export type RunBaseAlso = z.infer<typeof RunBaseAlsoSchema>;

export const RunBaseSchema = z.looseObject({
    branch: z.string(),
    tip: z.string(),
    mergeBase: z.string(),
    behind: z.number(),
    ahead: z.number(),
    checkedAt: z.string(),
    fetchedAt: z.exactOptional(z.string().nullable()),
    pr: z.exactOptional(RunBasePrSchema.nullable()),
    head: z.exactOptional(z.string()),
    movedFiles: z.exactOptional(z.number()),
    movedAppFiles: z.exactOptional(z.number()),
    overlap: z.exactOptional(z.array(z.string())),
    lockfile: z.exactOptional(z.boolean()),
    replayed: z.exactOptional(z.string().nullable()),
    mergeRef: z.exactOptional(z.string().nullable()),
    mergeRefBase: z.exactOptional(z.string().nullable()),
    mergeRefLag: z.exactOptional(z.number().nullable()),
    also: z.exactOptional(z.array(RunBaseAlsoSchema)),
    mode: z.exactOptional(z.string().nullable()),
    state: z.exactOptional(z.string().nullable()),
});
export type RunBase = z.infer<typeof RunBaseSchema>;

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
    boot: z.exactOptional(RunBootConfigSchema),
    sides: z.record(z.string(), RunSideSchema),
    bundles: z.exactOptional(RunBundlesSchema),
    base: z.exactOptional(RunBaseSchema.nullable()),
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

export const SessionFailureSchema = z.looseObject({
    kind: z.string(),
    phase: z.exactOptional(z.string()),
    ms: z.exactOptional(z.number()),
    detail: z.exactOptional(z.string().nullable()),
});
export type SessionFailure = z.infer<typeof SessionFailureSchema>;

export const PcoreDiscardEntrySchema = z.looseObject({
    rate: z.number(),
    iter: z.number(),
    n: z.exactOptional(z.number()),
    cause: z.exactOptional(z.string()),
    eMs: z.exactOptional(z.number().nullable()),
    eJudgedMs: z.exactOptional(z.number().nullable()),
    eTotalMs: z.exactOptional(z.number().nullable()),
    cpuMs: z.exactOptional(z.number().nullable()),
    eContentionMs: z.exactOptional(z.number().nullable()),
    contentionFreeP: z.exactOptional(z.number().nullable()),
    eDemotionMs: z.exactOptional(z.number().nullable()),
    basePri: z.exactOptional(z.number().nullable()),
    minPri: z.exactOptional(z.number().nullable()),
    freeP: z.exactOptional(z.number().nullable()),
    eFreeP: z.exactOptional(z.number().nullable()),
    eFreeMinP: z.exactOptional(z.number().nullable()),
    watcher: z.exactOptional(z.string()),
    why: z.exactOptional(z.string()),
    retry: z.exactOptional(z.number()),
    at: z.exactOptional(z.string()),
});
export type PcoreDiscardEntry = z.infer<typeof PcoreDiscardEntrySchema>;

export const ProgressDiscardEntrySchema = PcoreDiscardEntrySchema.extend({
    iteration: z.number(),
    retries: z.number(),
});
export type ProgressDiscardEntry = z.infer<typeof ProgressDiscardEntrySchema>;

export const PcoreRendererInfoSchema = z.object({
    pid: z.number(),
    tid: z.number(),
    name: z.string(),
    candidates: z.number(),
});
export type PcoreRendererInfo = z.infer<typeof PcoreRendererInfoSchema>;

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
    iterStartedAt: z.exactOptional(z.string().nullable()),
    iterGateMs: z.exactOptional(z.number()),
    queueMs: z.exactOptional(z.number()),
    discards: z.exactOptional(z.number()),
    discardLog: z.exactOptional(z.array(ProgressDiscardEntrySchema)),
    gateWaitMs: z.exactOptional(z.number()),
    gate: z.exactOptional(ProgressGateSchema.nullable()),
    queue: z.exactOptional(ProgressQueueSchema.nullable()),
    renderer: z.exactOptional(PcoreRendererInfoSchema.nullable()),
    failure: z.exactOptional(SessionFailureSchema.nullable()),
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
    sizePilot: z.exactOptional(z.boolean()),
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

export const FailedPassesFileSchema = z.record(z.string(), FailedPassSchema);
export type FailedPassesFile = z.infer<typeof FailedPassesFileSchema>;

export const PlanAttemptSchema = z.looseObject({
    attempt: z.number(),
    exit: z.union([z.number(), z.string()]).nullable(),
    error: z.string(),
    failure: z.exactOptional(SessionFailureSchema.nullable()),
    log: z.string(),
    endedAt: z.string().nullable(),
});
export type PlanAttempt = z.infer<typeof PlanAttemptSchema>;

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
    estMs: z.exactOptional(z.number().nullable()),
    estRough: z.exactOptional(z.boolean()),
    attempt: z.exactOptional(z.number()),
    log: z.exactOptional(z.string().nullable()),
    discards: z.exactOptional(z.number()),
    gateWaitMs: z.exactOptional(z.number()),
    reason: z.exactOptional(z.string().nullable()),
    attempts: z.exactOptional(z.array(PlanAttemptSchema)),
});
export type PlanSessionEntry = z.infer<typeof PlanSessionEntrySchema>;

export const PlanCurrentSchema = z.looseObject({
    id: z.exactOptional(z.string()),
    session: z.exactOptional(z.string()),
    pass: z.exactOptional(z.string()),
    side: z.exactOptional(z.string()),
    attempt: z.exactOptional(z.number()),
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
    leftMs: z.exactOptional(z.number().nullable()),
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
    signal: z.exactOptional(z.string()),
    error: z.exactOptional(z.string().nullable()),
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
    durationsS: z.exactOptional(z.array(z.number())),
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
    etaS: z.exactOptional(z.number().nullable()),
});
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const BuildStepStatusSchema = z.looseObject({
    i: z.exactOptional(z.number()),
    n: z.exactOptional(z.number()),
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
    targets: z.exactOptional(z.array(z.string())),
    profile: z.exactOptional(z.string()),
    sides: z.exactOptional(z.record(z.string(), z.string())),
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

// ------------------------------------------------------------------ gh pr view (revs.ts)
export const GhPrViewFullSchema = z.looseObject({
    number: z.number(),
    title: z.string(),
    url: z.string(),
    baseRefName: z.string(),
    headRefName: z.string(),
    headRefOid: z.string(),
    isCrossRepository: z.boolean(),
    mergeable: z.string(),
    state: z.string(),
    isDraft: z.boolean(),
});
export type GhPrViewFull = z.infer<typeof GhPrViewFullSchema>;

export const GhPrViewAlsoSchema = z.looseObject({
    number: z.number(),
    title: z.string(),
    url: z.string(),
    baseRefName: z.string(),
    headRefName: z.string(),
    state: z.string(),
});
export type GhPrViewAlso = z.infer<typeof GhPrViewAlsoSchema>;

// ------------------------------------------------------------------ statistics
export const SummaryStatsSchema = z.object({
    n: z.number(),
    p50: z.number(),
    p75: z.number(),
    p90: z.number(),
    min: z.number(),
    max: z.number(),
    mean: z.number(),
});
export type SummaryStats = z.infer<typeof SummaryStatsSchema>;

// ------------------------------------------------------------------ page tools / env / session records (run.ts, aggregate.ts)
export const DiscoveryGroupSchema = z.looseObject({
    name: z.string(),
    description: z.exactOptional(z.string().nullable()),
    tools: z.array(z.string()),
});
export type DiscoveryGroup = z.infer<typeof DiscoveryGroupSchema>;

export const DiscoverySummarySchema = z.looseObject({
    found: z.boolean(),
    groups: z.array(DiscoveryGroupSchema),
});
export type DiscoverySummary = z.infer<typeof DiscoverySummarySchema>;

export const PageHookSchema = z.looseObject({
    installed: z.boolean(),
    renderers: z.exactOptional(z.number().nullable()),
    commits: z.exactOptional(z.number().nullable()),
});
export type PageHook = z.infer<typeof PageHookSchema>;

export const SessionBuildInfoSchema = z.looseObject({
    commit: z.exactOptional(z.string().nullable()),
    release: z.exactOptional(ReleaseInfoSchema.nullable()),
    modules: z.exactOptional(z.number()),
    sentinelModules: z.exactOptional(z.number()),
    expected: z.exactOptional(z.string().nullable()),
    verified: z.exactOptional(z.union([z.boolean(), z.literal('offline')]).nullable()),
});
export type SessionBuildInfo = z.infer<typeof SessionBuildInfoSchema>;

export const SessionCanarySchema = z.looseObject({
    spread: z.array(z.number()),
    slice: z.array(z.number()),
});
export type SessionCanary = z.infer<typeof SessionCanarySchema>;

export const SessionEnvSchema = z.looseObject({
    coverageFiles: z.exactOptional(z.number()),
    hook: z.exactOptional(z.boolean()),
    hookWrapped: z.exactOptional(z.boolean()),
    renderers: z.exactOptional(z.number()),
    support: z.exactOptional(z.record(z.string(), z.boolean())),
    gc: z.exactOptional(z.boolean()),
    ua: z.exactOptional(z.string()),
    dpr: z.exactOptional(z.number()),
    inner: z.exactOptional(z.array(z.number())),
    origin: z.exactOptional(z.string()),
    store: z.exactOptional(z.boolean()),
    connect: z.exactOptional(z.boolean()),
    desktopApi: z.exactOptional(z.boolean()),
    sentry: z.exactOptional(z.boolean()),
    webpack: z.exactOptional(z.boolean()),
    discovery: z.exactOptional(DiscoverySummarySchema.nullable()),
    pageHook: z.exactOptional(PageHookSchema.nullable()),
    canary: z.exactOptional(SessionCanarySchema.nullable()),
    markers: z.exactOptional(z.record(z.string(), z.number())),
    build: z.exactOptional(SessionBuildInfoSchema.nullable()),
    domNodes: z.exactOptional(z.number()),
    verify: z.exactOptional(z.unknown()),
    desktopLaunches: z.exactOptional(z.number().nullable()),
});
export type SessionEnv = z.infer<typeof SessionEnvSchema>;

export const PcoreKeptRecordSchema = z.looseObject({
    rate: z.number(),
    iter: z.exactOptional(z.number()),
    scope: z.exactOptional(z.string().nullable()),
    pMs: z.exactOptional(z.number()),
    eMs: z.number(),
    eJudgedMs: z.exactOptional(z.number()),
    eCountedMs: z.exactOptional(z.number()),
    eHeadMs: z.exactOptional(z.number()),
    cpuMs: z.number(),
    eSharePct: z.exactOptional(z.number().nullable()),
    eJudgedSharePct: z.exactOptional(z.number().nullable()),
    eContentionMs: z.exactOptional(z.number().nullable()),
    eDemotionMs: z.exactOptional(z.number().nullable()),
    basePri: z.exactOptional(z.number().nullable()),
    minPri: z.exactOptional(z.number().nullable()),
    pGHz: z.exactOptional(z.number().nullable()),
    freeP: z.exactOptional(z.number().nullable()),
    eFreeP: z.exactOptional(z.number().nullable()),
    eFreeMinP: z.exactOptional(z.number().nullable()),
    eSamples: z.exactOptional(z.number()),
    waitMs: z.exactOptional(z.number()),
    ready: z.exactOptional(z.number()),
    retries: z.exactOptional(z.number()),
});
export type PcoreKeptRecord = z.infer<typeof PcoreKeptRecordSchema>;

export const SessionPcoreMetaSchema = z.looseObject({
    enabled: z.boolean(),
    reason: z.exactOptional(z.string().nullable()),
    mode: z.exactOptional(z.string()),
    role: z.exactOptional(z.string()),
    target: z.exactOptional(z.string()),
    scope: z.exactOptional(z.enum(['thread', 'process']).nullable()),
    watchdog: z.exactOptional(z.boolean()),
    renderer: z.exactOptional(PcoreRendererInfoSchema.nullable()),
    gateWaitMs: z.exactOptional(z.number()),
    readyAttempts: z.exactOptional(z.number()),
    timeouts: z.exactOptional(z.number()),
    discards: z.array(PcoreDiscardEntrySchema),
    kept: z.array(PcoreKeptRecordSchema),
});
export type SessionPcoreMeta = z.infer<typeof SessionPcoreMetaSchema>;

export const SessionHostSchema = z.looseObject({
    cpu: z.exactOptional(z.string().nullable()),
    ncpu: z.exactOptional(z.number()),
    memGiB: z.exactOptional(z.number()),
    os: z.exactOptional(z.string()),
    node: z.exactOptional(z.string()),
    load: z.exactOptional(z.array(z.number())),
});
export type SessionHost = z.infer<typeof SessionHostSchema>;

export const SessionMetaFullSchema = SessionMetaRecordSchema.extend({
    run: z.exactOptional(z.string()),
    side: z.exactOptional(z.string()),
    label: z.exactOptional(z.string().nullable()),
    rev: z.exactOptional(z.string().nullable()),
    variant: z.exactOptional(z.string().nullable()),
    profile: z.exactOptional(z.string().nullable()),
    build: z.exactOptional(z.string().nullable()),
    device: z.exactOptional(z.string()),
    network: z.exactOptional(z.string()),
    slot: z.exactOptional(z.string()),
    scenario: z.exactOptional(z.string().nullable()),
    warmup: z.exactOptional(z.number()),
    idleMs: z.exactOptional(z.number()),
    started: z.exactOptional(z.string()),
    argv: z.exactOptional(z.array(z.string())),
    spares: z.exactOptional(z.number()),
    power: z.exactOptional(PowerStateSchema.nullable()),
    powerEnd: z.exactOptional(PowerStateSchema.nullable()),
    host: z.exactOptional(SessionHostSchema.nullable()),
    browser: z.exactOptional(z.string().nullable()),
    pcore: z.exactOptional(SessionPcoreMetaSchema.nullable()),
});
export type SessionMetaFull = z.infer<typeof SessionMetaFullSchema>;

export const SessionIdleRawSchema = z.looseObject({
    ms: z.number(),
    commits: z.exactOptional(z.number()),
});
export type SessionIdleRaw = z.infer<typeof SessionIdleRawSchema>;

export const SessionIdleSchema = SessionIdleRawSchema.extend({
    taskMs: z.number(),
});
export type SessionIdle = z.infer<typeof SessionIdleSchema>;

export const PhaseResultRawSchema = z.looseObject({
    ms: z.exactOptional(z.number()),
    taskMs: z.exactOptional(z.number()),
    injectedMs: z.exactOptional(z.number()),
    heapPeak: z.exactOptional(z.number().nullable()),
    error: z.exactOptional(z.string()),
    timedOut: z.exactOptional(z.unknown()),
});
export type PhaseResultRaw = z.infer<typeof PhaseResultRawSchema>;

export const SessionIterRecordSchema = z.looseObject({
    rate: z.number(),
    iter: z.number(),
    n: z.exactOptional(z.number()),
    inject: z.exactOptional(z.number()),
    load1m: z.exactOptional(z.number()),
    gate: z.exactOptional(z.string()),
    before: z.exactOptional(z.unknown()),
    after: z.exactOptional(z.unknown()),
    phases: z.record(z.string(), PhaseResultRawSchema),
    pcore: z.exactOptional(z.record(z.string(), z.number().nullable())),
    problem: z.exactOptional(z.string().nullable()),
});
export type SessionIterRecord = z.infer<typeof SessionIterRecordSchema>;

export const SyntheticBridgeSeenSchema = z.object({
    devices: z.number(),
    transports: z.array(
        z.object({
            type: z.string(),
            initialDeviceCount: z.number().nullable(),
        }),
    ),
});
export type SyntheticBridgeSeen = z.infer<typeof SyntheticBridgeSeenSchema>;

export const ResetResultSchema = z.object({
    by: z.string(),
    ok: z.boolean(),
    error: z.exactOptional(z.string()),
});
export type ResetResult = z.infer<typeof ResetResultSchema>;

export const CdpPerfMetricsSchema = z.object({
    metrics: z.array(z.object({ name: z.string(), value: z.number() })),
});

export const CdpProfilerStopSchema = z.object({
    profile: z.unknown(),
});

export const SessionRecordSchema = z.looseObject({
    meta: SessionMetaFullSchema,
    complete: z.exactOptional(z.boolean()),
    env: z.exactOptional(SessionEnvSchema.nullable()),
    seed: z.exactOptional(z.unknown()),
    post: z.exactOptional(z.unknown()),
    bridge: z.exactOptional(SyntheticBridgeSeenSchema.nullable()),
    syntheticSawDevice: z.exactOptional(SyntheticBridgeSeenSchema.nullable()),
    tools: z.exactOptional(DiscoverySummarySchema.nullable()),
    calib: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    idle: z.exactOptional(z.record(z.string(), SessionIdleSchema)),
    runs: z.exactOptional(z.array(SessionIterRecordSchema)),
    end: z.exactOptional(z.unknown()),
    hits: z.exactOptional(z.unknown()),
    diag: z.exactOptional(z.array(z.string())),
    error: z.exactOptional(z.string().nullable()),
    failure: z.exactOptional(SessionFailureSchema.nullable()),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

// ------------------------------------------------------------------ scenario module contract
export const HeadlineItemSchema = z.looseObject({
    key: z.string(),
    label: z.string(),
    unit: z.exactOptional(z.string()),
    dir: z.exactOptional(z.enum(['lower', 'higher', 'none'])),
});
export type HeadlineItem = z.infer<typeof HeadlineItemSchema>;

export const ScenarioRouteObjSchema = z.object({
    name: z.string(),
    params: z.exactOptional(z.record(z.string(), z.unknown())),
});
export type ScenarioRouteObj = z.infer<typeof ScenarioRouteObjSchema>;
export const ScenarioRouteSchema = z.union([z.string(), ScenarioRouteObjSchema]);
export type ScenarioRoute = z.infer<typeof ScenarioRouteSchema>;

export interface ScenarioIterInfo {
    i: number;
    n: number;
    rate: number;
}

export interface ScenarioNodeSetupCtx {
    page: PwPage;
    cdp: PwCdpSession;
    context: PwContext;
    app: PwElectronApp | undefined;
    cfg: Record<string, unknown>;
    side: ResolvedSide;
    target: string;
    ev: (fn: PageFunction, arg?: unknown) => Promise<unknown>;
}

export interface ScenarioNodePhaseCtx extends ScenarioNodeSetupCtx {
    it: ScenarioIterInfo;
}

export type ScenarioNodePhaseFn = (ctx: ScenarioNodePhaseCtx) => unknown;
export type ScenarioNodeSetupFn = (ctx: ScenarioNodeSetupCtx) => Promise<void> | void;
export type ScenarioCheckFn = (env: SessionEnv, out: SessionRecord) => unknown;
export type ScenarioValidFn = (rec: SessionIterRecord, cfg: Record<string, unknown>) => unknown;
export type ScenarioLineFn = (rec: SessionIterRecord) => unknown;

export const PhaseDefSchema = z.looseObject({
    name: z.string(),
    node: z.exactOptional(z.custom<ScenarioNodePhaseFn>(v => typeof v === 'function')),
});
export type PhaseDef = z.infer<typeof PhaseDefSchema>;

export const ScenarioModuleSchema = z.looseObject({
    name: z.exactOptional(z.string()),
    description: z.exactOptional(z.string()),
    page: z.exactOptional(z.string()),
    cfg: z.exactOptional(z.record(z.string(), z.unknown())),
    k: z.exactOptional(z.number()),
    rates: z.exactOptional(z.union([z.array(z.number()), z.string()])),
    warmup: z.exactOptional(z.number()),
    idleMs: z.exactOptional(z.number()),
    route: z.exactOptional(ScenarioRouteSchema),
    idleCorrect: z.exactOptional(z.array(z.string())),
    headline: z.exactOptional(z.array(HeadlineItemSchema)),
    phases: z.exactOptional(z.array(z.union([z.string(), PhaseDefSchema]))),
    nodeSetup: z.exactOptional(z.custom<ScenarioNodeSetupFn>(v => typeof v === 'function')),
    check: z.exactOptional(z.custom<ScenarioCheckFn>(v => typeof v === 'function')),
    valid: z.exactOptional(z.custom<ScenarioValidFn>(v => typeof v === 'function')),
    line: z.exactOptional(z.custom<ScenarioLineFn>(v => typeof v === 'function')),
});
export type ScenarioModule = z.infer<typeof ScenarioModuleSchema>;

// ------------------------------------------------------------------ boot.ts JSONL & CDP schemas
export const CdpAttachedToTargetSchema = z.looseObject({
    sessionId: z.string(),
    waitingForDebugger: z.exactOptional(z.boolean()),
    targetInfo: z.exactOptional(z.looseObject({ type: z.string() })),
});

export const CdpEvalValueSchema = z.looseObject({
    result: z.exactOptional(z.looseObject({ value: z.unknown() })),
});

export const BootTransportEntrySchema = z.looseObject({
    at: z.number(),
    initialDeviceCount: z.number().nullable(),
});
export type BootTransportEntry = z.infer<typeof BootTransportEntrySchema>;

export const BootProbeDataSchema = z.looseObject({
    installedAt: z.number(),
    origin: z.number(),
    readyState: z.string(),
    t: z.record(z.string(), z.number().nullable()),
    transports: z.record(z.string(), BootTransportEntrySchema),
    statuses: z.array(z.tuple([z.unknown(), z.number()])),
    devices: z.array(z.tuple([z.number(), z.string(), z.number()])),
    loaderToggles: z.number(),
    consent: z.boolean(),
    done: z.boolean(),
    app: z.exactOptional(z.string().nullable()),
    paintError: z.exactOptional(z.string()),
});
export type BootProbeData = z.infer<typeof BootProbeDataSchema>;

export const BootMilestonesSchema = z.looseObject({
    appStarting: z.number().nullable(),
    modulesInit: z.number().nullable(),
    mainWindowInit: z.number().nullable(),
    quitModules: z.number().nullable(),
    targetCreated: z.number().nullable(),
    navStart: z.exactOptional(z.number().nullable()),
    firstPaint: z.exactOptional(z.number().nullable()),
    fcp: z.exactOptional(z.number().nullable()),
    storeSeen: z.exactOptional(z.number().nullable()),
    ready: z.exactOptional(z.number().nullable()),
    loaderGone: z.exactOptional(z.number().nullable()),
    markInit: z.exactOptional(z.number().nullable()),
    markReady: z.exactOptional(z.number().nullable()),
    markInteractive: z.exactOptional(z.number().nullable()),
    app: z.exactOptional(z.string().nullable()),
    consent: z.exactOptional(z.boolean()),
    loaderToggles: z.exactOptional(z.number()),
    devices: z.exactOptional(z.number()),
    initialDeviceCounts: z.exactOptional(z.record(z.string(), z.number().nullable())),
});
export type BootMilestones = z.infer<typeof BootMilestonesSchema>;

export const BootChildProcSchema = z.object({
    pid: z.number(),
    comm: z.string(),
});

export const BootLaunchRecordSchema = z.looseObject({
    pass: z.string(),
    side: z.string(),
    sha: z.string().nullable(),
    index: z.number(),
    warm: z.boolean(),
    port: z.number(),
    loadavg: z.array(z.number()),
    power: PowerStateSchema,
    holdsMachine: z.boolean(),
    marked: z.boolean(),
    lines: z.array(z.tuple([z.number(), z.string()])),
    t0: z.number(),
    pid: z.exactOptional(z.number()),
    watchdog: z.exactOptional(z.boolean()),
    targetCreated: z.exactOptional(z.number()),
    targetLate: z.exactOptional(z.boolean()),
    probeError: z.exactOptional(z.string()),
    probeLate: z.exactOptional(z.boolean()),
    consentClicked: z.exactOptional(z.number()),
    boot: z.exactOptional(BootProbeDataSchema.nullable()),
    error: z.exactOptional(z.string()),
    children: z.exactOptional(z.array(BootChildProcSchema)),
    quitMs: z.exactOptional(z.number().nullable()),
    quitForced: z.exactOptional(z.boolean()),
    orphans: z.exactOptional(z.array(z.string())),
    m: z.exactOptional(BootMilestonesSchema),
    invalid: z.exactOptional(z.array(z.string())),
    flags: z.exactOptional(z.array(z.string())),
});
export type BootLaunchRecord = z.infer<typeof BootLaunchRecordSchema>;

// ------------------------------------------------------------------ summary.json (aggregate.ts -> report.ts)
export const SummaryBaseSchema = z.looseObject({
    branch: z.string(),
    tip: z.string(),
    mergeBase: z.string(),
    behind: z.number(),
    ahead: z.number(),
    mode: z.string().nullable(),
    state: z.string().nullable(),
    checkedAt: z.string(),
    pr: RunBasePrSchema.nullable(),
    mergeRefLag: z.number().nullable(),
    replayed: z.string().nullable(),
    overlap: z.number(),
});
export type SummaryBase = z.infer<typeof SummaryBaseSchema>;

export const SummaryRunSideSchema = z.looseObject({
    label: z.exactOptional(z.string().nullable()),
    rev: z.exactOptional(z.string().nullable()),
    sha: z.exactOptional(z.string().nullable()),
    buildSha: z.exactOptional(z.string().nullable()),
    variant: z.exactOptional(z.string().nullable()),
    bridgePort: z.exactOptional(z.number().nullable()),
    url: z.exactOptional(z.string().nullable()),
    profile: z.exactOptional(z.string().nullable()),
    fingerprint: z.exactOptional(FingerprintSchema.nullable()),
    guide: z.exactOptional(z.unknown()),
    commit: z.exactOptional(z.string().nullable()),
    commits: z.exactOptional(z.record(z.string(), z.number())),
    tools: z.exactOptional(DiscoverySummarySchema.nullable()),
});
export type SummaryRunSide = z.infer<typeof SummaryRunSideSchema>;

export const SummaryRunSchema = z.looseObject({
    id: z.exactOptional(z.string().nullable()),
    title: z.exactOptional(z.string().nullable()),
    pr: z.exactOptional(z.string().nullable()),
    target: z.string(),
    device: z.string(),
    scenario: z.exactOptional(z.string().nullable()),
    profile: z.exactOptional(z.string().nullable()),
    bridgePort: z.exactOptional(z.number().nullable()),
    base: z.exactOptional(SummaryBaseSchema.nullable()),
    sides: z.record(z.string(), SummaryRunSideSchema),
});
export type SummaryRun = z.infer<typeof SummaryRunSchema>;

export const SummarySessionEnvSchema = z.looseObject({
    markers: z.exactOptional(z.record(z.string(), z.number())),
    coverageFiles: z.exactOptional(z.number()),
    hook: z.exactOptional(z.boolean()),
    renderers: z.exactOptional(z.number()),
    canary: z.exactOptional(SessionCanarySchema.nullable()),
    desktopLaunches: z.exactOptional(z.number().nullable()),
    build: z.exactOptional(SessionBuildInfoSchema.nullable()),
    discovery: z.exactOptional(DiscoverySummarySchema.nullable()),
    pageHook: z.exactOptional(PageHookSchema.nullable()),
});
export type SummarySessionEnv = z.infer<typeof SummarySessionEnvSchema>;

export const SummarySessionSchema = z.looseObject({
    id: z.string(),
    complete: z.boolean(),
    iterations: z.number(),
    started: z.exactOptional(z.string()),
    load: z.exactOptional(z.array(z.number()).nullable()),
    power: z.exactOptional(z.string().nullable()),
    browser: z.exactOptional(z.string().nullable()),
    env: z.exactOptional(SummarySessionEnvSchema.nullable()),
    commit: z.exactOptional(z.string().nullable()),
    calib: z.exactOptional(z.record(z.string(), z.array(z.number()))),
    idle: z.exactOptional(
        z.record(
            z.string(),
            z.looseObject({
                taskPerS: z.number().nullable(),
                commits: z.exactOptional(z.number()),
            }),
        ),
    ),
    pcore: z.exactOptional(
        z
            .looseObject({
                enabled: z.boolean(),
                reason: z.exactOptional(z.string().nullable()),
                waitMs: z.exactOptional(z.number()),
                discards: z.number(),
                kept: z.number(),
            })
            .nullable(),
    ),
    error: z.exactOptional(z.string().nullable()),
});
export type SummarySession = z.infer<typeof SummarySessionSchema>;

export const SummaryPassMetaSchema = z.looseObject({
    k: z.exactOptional(z.number()),
    rates: z.exactOptional(z.array(z.number())),
    warmup: z.exactOptional(z.number()),
    idleMs: z.exactOptional(z.number()),
    cfg: z.exactOptional(z.record(z.string(), z.unknown())),
    altInject: z.exactOptional(z.number()),
    target: z.exactOptional(z.string()),
    device: z.exactOptional(z.string()),
    scenario: z.exactOptional(z.string().nullable()),
});
export type SummaryPassMeta = z.infer<typeof SummaryPassMetaSchema>;

export const SummaryDriftItemSchema = z.object({
    slopeMs: z.number(),
    pctPerIter: z.number(),
    n: z.number(),
});
export type SummaryDriftItem = z.infer<typeof SummaryDriftItemSchema>;

export const SummaryRateSessionSchema = z.looseObject({
    id: z.string(),
    kept: z.number(),
    load1m: z.number().nullable(),
    drift: z.exactOptional(SummaryDriftItemSchema.nullable()),
});
export type SummaryRateSession = z.infer<typeof SummaryRateSessionSchema>;

export const SummaryRateSideSchema = z.looseObject({
    n: z.number(),
    total: z.number(),
    problems: z.array(z.string()),
    sessions: z.array(SummaryRateSessionSchema),
});
export type SummaryRateSide = z.infer<typeof SummaryRateSideSchema>;

export const SummaryControlLandedSchema = z.object({
    deltaMs: z.number(),
    landedPct: z.number().nullable(),
});
export type SummaryControlLanded = z.infer<typeof SummaryControlLandedSchema>;

export const SummaryControlNeighbourSchema = z.object({
    metric: z.string(),
    phases: z.array(z.string()),
    landedPct: z.number(),
    pairs: z.number(),
    pcts: z.array(z.number()),
});
export type SummaryControlNeighbour = z.infer<typeof SummaryControlNeighbourSchema>;

export const SummaryControlTrendSchema = z.object({
    metric: z.string(),
    phases: z.array(z.string()),
    deltaMs: z.number(),
    expectedMs: z.number(),
    landedPct: z.number().nullable(),
    naivePct: z.number().nullable(),
    slopeMsPerIter: z.number(),
});
export type SummaryControlTrend = z.infer<typeof SummaryControlTrendSchema>;

export const SummaryControlEntrySchema = z.looseObject({
    session: z.string(),
    injectMs: z.number(),
    expectedMs: z.number().nullable(),
    pairs: z.number(),
    seq: z.exactOptional(z.string()),
    landed: z.record(z.string(), SummaryControlLandedSchema),
    neighbour: z.exactOptional(SummaryControlNeighbourSchema.nullable()),
    trend: z.exactOptional(SummaryControlTrendSchema.nullable()),
});
export type SummaryControlEntry = z.infer<typeof SummaryControlEntrySchema>;

export const SummaryDriftRefSchema = z.object({
    key: z.string(),
    ms: z.number(),
    called: z.exactOptional(z.boolean()),
});
export type SummaryDriftRef = z.infer<typeof SummaryDriftRefSchema>;

export const SummaryRateDriftSchema = z.looseObject({
    key: z.string(),
    thresholdPct: z.number(),
    medianPctPerIter: z.number(),
    medianMsPerIter: z.number(),
    sameSign: z.number(),
    consistent: z.boolean(),
    flagged: z.boolean(),
    over: z.array(z.string()),
    climbMs: z.exactOptional(z.number()),
    ref: z.exactOptional(SummaryDriftRefSchema.nullable()),
    share: z.exactOptional(z.number()),
    matters: z.exactOptional(z.boolean()),
});
export type SummaryRateDrift = z.infer<typeof SummaryRateDriftSchema>;

export const SummaryMetricSideSchema = z.looseObject({
    stats: SummaryStatsSchema.nullable(),
    sessions: z.array(z.number()),
});
export type SummaryMetricSide = z.infer<typeof SummaryMetricSideSchema>;

export const SummaryMetricDeltaSchema = z.looseObject({
    p75Pct: z.number().nullable(),
    medPct: z.number().nullable(),
    separated: SeparationSchema.nullable(),
    p: z.number().nullable(),
});
export type SummaryMetricDelta = z.infer<typeof SummaryMetricDeltaSchema>;

export const SummaryMetricEntrySchema = z.union([SummaryMetricSideSchema, SummaryMetricDeltaSchema]);
export type SummaryMetricEntry = z.infer<typeof SummaryMetricEntrySchema>;

export const SummaryMetricSchema = z.record(z.string(), SummaryMetricEntrySchema);
export type SummaryMetric = z.infer<typeof SummaryMetricSchema>;

export const isMetricSide = (v: SummaryMetricEntry | undefined): v is SummaryMetricSide =>
    v !== undefined && 'stats' in v;
export const isMetricDelta = (v: SummaryMetricEntry | undefined): v is SummaryMetricDelta =>
    v !== undefined && 'medPct' in v;
export const metricSide = (m: SummaryMetric | undefined, side: string): SummaryMetricSide | undefined => {
    const v = m?.[side];

    return isMetricSide(v) ? v : undefined;
};
export const metricDelta = (m: SummaryMetric | undefined): SummaryMetricDelta | undefined => {
    const v = m?.['delta'];

    return isMetricDelta(v) ? v : undefined;
};

export const SummaryRateSchema = z.looseObject({
    sides: z.record(z.string(), SummaryRateSideSchema),
    metrics: z.record(z.string(), SummaryMetricSchema),
    control: z.record(z.string(), z.array(SummaryControlEntrySchema)).nullable(),
    drift: z.exactOptional(SummaryRateDriftSchema),
});
export type SummaryRate = z.infer<typeof SummaryRateSchema>;

export const SummaryPassSchema = z.looseObject({
    role: z.exactOptional(RoleSchema),
    sessions: z.record(z.string(), z.array(SummarySessionSchema)),
    meta: SummaryPassMetaSchema.nullable(),
    rates: z.record(z.string(), SummaryRateSchema),
});
export type SummaryPass = z.infer<typeof SummaryPassSchema>;

export const SummaryAdviceMetricRowSchema = z.object({
    key: z.string(),
    p: z.number().nullable(),
    medPct: z.number().nullable(),
});
export type SummaryAdviceMetricRow = z.infer<typeof SummaryAdviceMetricRowSchema>;

export const SummaryAdvicePassRateSchema = z.looseObject({
    sessions: z.tuple([z.number(), z.number()]),
    called: z.array(SummaryAdviceMetricRowSchema),
    underpowered: z.array(SummaryAdviceMetricRowSchema),
    borderline: z.array(SummaryAdviceMetricRowSchema),
    settled: z.array(SummaryAdviceMetricRowSchema),
});
export type SummaryAdvicePassRate = z.infer<typeof SummaryAdvicePassRateSchema>;

export const ControlRangeSchema = z.object({
    range: z.tuple([z.number(), z.number()]),
    median: z.number(),
});

export const SummaryAdviceControlSchema = z.looseObject({
    pass: z.string(),
    rate: z.number(),
    range: z.tuple([z.number(), z.number()]),
    median: z.number(),
    sessions: z.number(),
    pairs: z.number().nullable(),
    basis: z.enum(['neighbour', 'trend', 'naive']),
    trend: z.exactOptional(ControlRangeSchema),
    naive: z.exactOptional(ControlRangeSchema),
    state: z.enum(['underpowered', 'failed', 'inconclusive', 'landed']),
});
export type SummaryAdviceControl = z.infer<typeof SummaryAdviceControlSchema>;

export const SummaryAdvicePlacementSchema = z.looseObject({
    pass: z.string(),
    rate: z.number(),
    diffPp: z.number(),
    text: z.string(),
});
export type SummaryAdvicePlacement = z.infer<typeof SummaryAdvicePlacementSchema>;

export const SummaryAdviceDriftSchema = z.looseObject({
    pass: z.string(),
    rate: z.number(),
    key: z.string(),
    medianPctPerIter: z.number(),
    medianMsPerIter: z.number(),
    climbMs: z.exactOptional(z.number()),
    ref: z.exactOptional(SummaryDriftRefSchema.nullable()),
    text: z.string(),
});
export type SummaryAdviceDrift = z.infer<typeof SummaryAdviceDriftSchema>;

export const SummaryAdviceSchema = z.looseObject({
    callP: z.number(),
    borderlineP: z.number(),
    landedPct: z.tuple([z.number(), z.number()]),
    passes: z.record(z.string(), z.record(z.string(), SummaryAdvicePassRateSchema)),
    controls: z.array(SummaryAdviceControlSchema),
    placement: z.exactOptional(z.array(SummaryAdvicePlacementSchema)),
    drift: z.exactOptional(z.array(SummaryAdviceDriftSchema)),
    next: z.array(z.string()),
});
export type SummaryAdvice = z.infer<typeof SummaryAdviceSchema>;

export const SummaryPcoreRateSchema = z.looseObject({
    kept: z.number(),
    medianEPct: z.number().nullable(),
    maxEPct: z.number().nullable(),
    maxCountedMs: z.number(),
    medianGHz: z.number().nullable(),
});
export type SummaryPcoreRate = z.infer<typeof SummaryPcoreRateSchema>;

export const SummaryPcoreSideSchema = z.looseObject({
    sessions: z.number(),
    gated: z.number(),
    partly: z.number(),
    ungatedIterations: z.number(),
    off: z.array(z.string()),
    waitMs: z.number(),
    readyAttempts: z.number(),
    timeouts: z.number(),
    discards: z.number(),
    causes: z.record(z.string(), z.number()),
    rates: z.record(z.string(), SummaryPcoreRateSchema),
    scopes: z.array(z.string()),
});
export type SummaryPcoreSide = z.infer<typeof SummaryPcoreSideSchema>;

export const SummaryFileSchema = z.looseObject({
    run: SummaryRunSchema,
    generated: z.string(),
    headline: z.array(HeadlineItemSchema).nullable(),
    passes: z.record(z.string(), SummaryPassSchema),
    advice: z.exactOptional(SummaryAdviceSchema),
    warnings: z.exactOptional(z.array(z.string())),
    pcore: z.exactOptional(z.record(z.string(), SummaryPcoreSideSchema)),
});
export type SummaryFile = z.infer<typeof SummaryFileSchema>;

// ------------------------------------------------------------------ narrative.json (report.ts)
export const NarrativeVerdictSchema = z.looseObject({
    label: z.string(),
    big: z.string(),
    from: z.exactOptional(z.string()),
    why: z.exactOptional(z.string()),
    tone: z.exactOptional(z.string()),
});
export type NarrativeVerdict = z.infer<typeof NarrativeVerdictSchema>;

export const NarrativeSectionSchema = z.looseObject({
    title: z.string(),
    html: z.string(),
});
export type NarrativeSection = z.infer<typeof NarrativeSectionSchema>;

export const NarrativeInputSizeRowSchema = z.looseObject({
    case: z.exactOptional(z.string()),
    n: z.exactOptional(z.union([z.string(), z.number()])),
    source: z.exactOptional(z.string()),
    measured: z.exactOptional(z.string()),
    effect: z.exactOptional(z.string()),
});
export type NarrativeInputSizeRow = z.infer<typeof NarrativeInputSizeRowSchema>;

export const NarrativeInputSizesSchema = z.looseObject({
    n: z.exactOptional(z.string()),
    rows: z.exactOptional(z.array(NarrativeInputSizeRowSchema)),
    growth: z.exactOptional(z.string()),
});
export type NarrativeInputSizes = z.infer<typeof NarrativeInputSizesSchema>;

export const NarrativeSchema = z.looseObject({
    pageTitle: z.exactOptional(z.string()),
    title: z.exactOptional(z.string()),
    summary: z.exactOptional(z.string()),
    verdicts: z.exactOptional(z.array(NarrativeVerdictSchema)),
    findings: z.exactOptional(z.array(z.string())),
    inputSizes: z.exactOptional(NarrativeInputSizesSchema.nullable()),
    caveats: z.exactOptional(z.array(z.string())),
    sections: z.exactOptional(z.array(NarrativeSectionSchema)),
    passLabels: z.exactOptional(z.record(z.string(), z.string())),
    metricLabels: z.exactOptional(z.record(z.string(), z.string())),
});
export type Narrative = z.infer<typeof NarrativeSchema>;
