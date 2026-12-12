/**
 * Shared Zod v4 schemas for every JSON contract produced and read by suite-bundle-ab's scripts:
 * bundle summaries (`build-one.ts`), desktop main-process summaries (`build-main.ts`), clone park
 * markers (`clones.ts`), prepared profile metadata (`load/prep.ts`, `load/prep-desktop.ts`), the
 * Electron main-process hook record (`load/desktop-hook.cjs`), web evaluation snapshots, and load
 * session records (`load/boot.ts`, `load/boot-desktop.ts`, `load/plan.ts`, `load/agg.ts`).
 *
 * TypeScript types are inferred from these schemas (`z.infer<typeof ...>`) as the single source of
 * truth. Fields that older summaries or session records did not write use `z.exactOptional(...)` so
 * historical runs still parse cleanly.
 */
import { z } from 'zod';

// ------------------------------------------------------------------ shared primitives
export const PlatformSchema = z.enum(['web', 'desktop']);
export type Platform = z.infer<typeof PlatformSchema>;

export const BuildPlatformSchema = z.enum(['web', 'desktop', 'desktop-main']);
export type BuildPlatform = z.infer<typeof BuildPlatformSchema>;

export const BuildProfileSchema = z.enum(['preview', 'release']);
export type BuildProfile = z.infer<typeof BuildProfileSchema>;

export const BuildVariantSchema = z.enum(['as-configured', 'no-react-compiler']);
export type BuildVariant = z.infer<typeof BuildVariantSchema>;

export const SideKeySchema = z.enum(['A', 'B']);
export type SideKey = z.infer<typeof SideKeySchema>;

export const WebCaseSchema = z.enum(['cold', 'throttled', 'warm']);
export type WebCase = z.infer<typeof WebCaseSchema>;

export const DesktopCaseSchema = z.enum(['cold', 'warm']);
export type DesktopCase = z.infer<typeof DesktopCaseSchema>;

export const DesktopTransportSchema = z.enum(['own', 'emulator', 'external', 'held']);
export type DesktopTransport = z.infer<typeof DesktopTransportSchema>;

export const DesktopTransportArgSchema = z.enum(['auto', 'own', 'emulator']);
export type DesktopTransportArg = z.infer<typeof DesktopTransportArgSchema>;

export const SizeCountSchema = z.object({
    raw: z.number(),
    gzip: z.number(),
    count: z.number(),
});
export type SizeCount = z.infer<typeof SizeCountSchema>;

// ------------------------------------------------------------------ build-one.ts summary
export const BuildProofsSchema = z.object({
    mode: z.string().nullable(),
    minimize: z.boolean(),
    devtool: z.exactOptional(z.union([z.string(), z.boolean(), z.null()])),
    hmrAssets: z.number(),
    unhashedAppJs: z.boolean(),
    unhashedJsChunks: z.exactOptional(z.number()),
});
export type BuildProofs = z.infer<typeof BuildProofsSchema>;

export const BootSetSchema = z.object({
    files: z.array(z.string()),
    raw: z.number(),
    gzip: z.number(),
    count: z.number(),
    entryFiles: z.exactOptional(z.array(z.string())),
    appGroupFiles: z.array(z.string()),
});
export type BootSet = z.infer<typeof BootSetSchema>;

export const ChunkRecordSchema = z.object({
    id: z.string(),
    name: z.string().nullable(),
    files: z.array(z.string()),
    raw: z.number(),
    gzip: z.number(),
    initial: z.boolean(),
    inBoot: z.boolean(),
    groups: z.array(z.string()),
    origins: z.array(z.string()),
    src: z.number(),
});
export type ChunkRecord = z.infer<typeof ChunkRecordSchema>;

export const ModuleRecordSchema = z.object({
    s: z.number(),
    c: z.array(z.string()),
    rc: z.boolean(),
});
export type ModuleRecord = z.infer<typeof ModuleRecordSchema>;

export const PageMapOriginSchema = z.object({
    from: z.string().nullable(),
    request: z.string().nullable(),
    key: z.string().nullable(),
});
export type PageMapOrigin = z.infer<typeof PageMapOriginSchema>;

export const PageMapGroupSchema = z.object({
    name: z.string(),
    chunks: z.array(z.string()),
    pageChunk: z.string().nullable(),
    origins: z.array(PageMapOriginSchema),
});
export type PageMapGroup = z.infer<typeof PageMapGroupSchema>;

export const RouteEntrySchema = z.object({
    name: z.string(),
    pattern: z.string(),
    nested: z.boolean(),
    hasNested: z.boolean(),
});
export type RouteEntry = z.infer<typeof RouteEntrySchema>;

export const PageMapSchema = z.object({
    groups: z.array(PageMapGroupSchema),
    routes: z.array(RouteEntrySchema).nullable(),
    routesError: z.string().nullable(),
    mapModule: z.string().nullable(),
    pages: z.record(z.string(), z.string()),
});
export type PageMap = z.infer<typeof PageMapSchema>;

export const BundleSummarySchema = z.object({
    platform: PlatformSchema,
    label: z.string(),
    variant: z.exactOptional(z.string()),
    profile: z.exactOptional(BuildProfileSchema),
    revision: z.string(),
    worktree: z.exactOptional(z.string().nullable()),
    appDir: z.exactOptional(z.string()),
    buildDir: z.exactOptional(z.string()),
    builtAt: z.exactOptional(z.string()),
    buildSeconds: z.exactOptional(z.number()),
    toolchain: z.record(z.string(), z.string()),
    deps: z.exactOptional(
        z.object({
            bundledPackages: z.exactOptional(z.number()),
            stale: z.exactOptional(z.array(z.string())),
        }),
    ),
    proofs: BuildProofsSchema,
    warnings: z.exactOptional(z.number()),
    boot: BootSetSchema,
    totalJs: SizeCountSchema,
    copiedJs: z.exactOptional(z.object({ count: z.number(), raw: z.number() })),
    totalEmitted: z.exactOptional(z.object({ raw: z.number(), count: z.number() })),
    attributionHealth: z.exactOptional(z.object({ leaves: z.number(), unnamedLeaves: z.number() })),
    compiledModules: z.number(),
    chunks: z.array(ChunkRecordSchema),
    modules: z.record(z.string(), ModuleRecordSchema),
    pageMap: z.exactOptional(PageMapSchema.nullable()),
});
export type BundleSummary = z.infer<typeof BundleSummarySchema>;

// ------------------------------------------------------------------ build-main.ts summary
export const MainFileSchema = z.object({
    file: z.string(),
    raw: z.number(),
    gzip: z.number().nullable(),
});
export type MainFile = z.infer<typeof MainFileSchema>;

export const MainExternalSchema = z.object({
    name: z.string(),
    version: z.exactOptional(z.string()),
    nested: z.boolean(),
});
export type MainExternal = z.infer<typeof MainExternalSchema>;

export const MainSummarySchema = z.object({
    platform: z.literal('desktop-main'),
    label: z.string(),
    profile: z.exactOptional(BuildProfileSchema),
    revision: z.string(),
    appDir: z.string(),
    builtAt: z.string(),
    buildSeconds: z.number(),
    suiteVersion: z.exactOptional(z.string()),
    electron: z.string(),
    commitIn: z.array(z.string()),
    files: z.array(MainFileSchema),
    totalJs: SizeCountSchema,
    externals: z.array(MainExternalSchema),
});
export type MainSummary = z.infer<typeof MainSummarySchema>;

// ------------------------------------------------------------------ clones.ts park marker
export const ParkMarkerSchema = z.object({
    pid: z.number(),
    label: z.exactOptional(z.string()),
    platform: z.exactOptional(z.string()),
    dirs: z.array(z.string()),
    at: z.exactOptional(z.string()),
});
export type ParkMarker = z.infer<typeof ParkMarkerSchema>;

// ------------------------------------------------------------------ load profiles & prep args
export const EmulatorMetaSchema = z.object({
    deviceId: z.string(),
    initialized: z.exactOptional(z.boolean()),
    model: z.exactOptional(z.string()),
    fw: z.exactOptional(z.string()),
    started: z.exactOptional(z.boolean()),
    enumerateMs: z.exactOptional(z.number()),
});
export type EmulatorMeta = z.infer<typeof EmulatorMetaSchema>;

export const DesktopTransportEntrySchema = z.object({
    type: z.string().nullable(),
    devices: z.number().nullable(),
});
export type DesktopTransportEntry = z.infer<typeof DesktopTransportEntrySchema>;

export const DesktopStoreSnapshotSchema = z.object({
    lifecycle: z.exactOptional(z.string().nullable()),
    transports: z.exactOptional(z.array(DesktopTransportEntrySchema)),
    transportError: z.exactOptional(z.unknown()),
    devices: z.exactOptional(z.number()),
    connected: z.exactOptional(z.number()),
    accounts: z.exactOptional(z.number().nullable()),
    route: z.exactOptional(z.string().nullable()),
    error: z.exactOptional(z.string()),
});
export type DesktopStoreSnapshot = z.infer<typeof DesktopStoreSnapshotSchema>;

export const DesktopVerifySchema = z.object({
    timeToPageMs: z.number().nullable(),
    testid: z.string().nullable(),
    store: DesktopStoreSnapshotSchema.nullable(),
    errors: z.array(z.string()),
    initScriptMissed: z.boolean(),
    leftovers: z.number(),
});
export type DesktopVerify = z.infer<typeof DesktopVerifySchema>;

export const ProfileMetaSchema = z.looseObject({
    name: z.string(),
    platform: z.exactOptional(PlatformSchema),
    device: z.boolean(),
    from: z.string().nullable(),
    emulator: EmulatorMetaSchema.nullable(),
    verifyMs: z.exactOptional(z.number()),
    verify: z.exactOptional(DesktopVerifySchema),
    transport: z.exactOptional(z.string()),
    origin: z.exactOptional(z.string()),
    label: z.string(),
    sha: z.string(),
    chromium: z.exactOptional(z.string()),
    electron: z.exactOptional(z.string()),
    preparedAt: z.string(),
});
export type ProfileMeta = z.infer<typeof ProfileMetaSchema>;

export const PrepArgsSchema = z.object({
    out: z.string(),
    platform: PlatformSchema,
    device: z.boolean(),
    keepEmulator: z.boolean(),
    from: z.exactOptional(z.string()),
    label: z.string(),
    name: z.exactOptional(z.string()),
    port: z.number(),
    host: z.string(),
    repo: z.exactOptional(z.string()),
});
export type PrepArgs = z.infer<typeof PrepArgsSchema>;

export const DiscoverySeenSchema = z.object({
    key: z.string(),
    done: z.boolean(),
    accounts: z.number(),
    progress: z.string(),
});
export type DiscoverySeen = z.infer<typeof DiscoverySeenSchema>;

// ------------------------------------------------------------------ power, proofs & browser timings
export const PowerStateSchema = z.object({
    source: z.string(),
    lowPower: z.boolean().nullable(),
    ok: z.boolean(),
    text: z.string(),
});
export type PowerState = z.infer<typeof PowerStateSchema>;

export const CommitProofSchema = z.object({
    own: z.number(),
    other: z.number(),
    mainOwn: z.exactOptional(z.boolean()),
    mainOther: z.exactOptional(z.boolean()),
});
export type CommitProof = z.infer<typeof CommitProofSchema>;

export const IntervalSchema = z.tuple([z.number(), z.number().nullable()]);
export type Interval = z.infer<typeof IntervalSchema>;

export const NumberPairSchema = z.tuple([z.number(), z.number()]);
export type NumberPair = z.infer<typeof NumberPairSchema>;

export const InitScriptSnapshotSchema = z.object({
    loading: z.exactOptional(z.array(IntervalSchema)),
    bundle: z.exactOptional(z.array(IntervalSchema)),
    content: z.exactOptional(z.number().nullable()),
    contentTestid: z.exactOptional(z.string().nullable()),
    contentFrame: z.exactOptional(z.number().nullable()),
    longtasks: z.exactOptional(z.array(NumberPairSchema)),
    calibMs: z.exactOptional(z.number().nullable()),
    bundleOpacity: z.exactOptional(z.array(NumberPairSchema)),
});
export type InitScriptSnapshot = z.infer<typeof InitScriptSnapshotSchema>;

export const WebNavTimingSchema = z.object({
    requestStart: z.number(),
    responseEnd: z.number(),
    domContentLoadedEventEnd: z.number(),
    transferSize: z.number(),
});
export type WebNavTiming = z.infer<typeof WebNavTimingSchema>;

export const WebResourceTimingSchema = z.object({
    name: z.string(),
    startTime: z.number(),
    responseEnd: z.number(),
    transferSize: z.number(),
    decodedBodySize: z.number(),
});
export type WebResourceTiming = z.infer<typeof WebResourceTimingSchema>;

export const WebEvalDataSchema = z.object({
    T: InitScriptSnapshotSchema,
    marks: z.array(z.tuple([z.string(), z.number()])),
    measures: z.array(z.tuple([z.string(), z.number(), z.number()])),
    paint: z.array(z.tuple([z.string(), z.number()])),
    nav: z.exactOptional(WebNavTimingSchema.nullable()),
    own: z.array(WebResourceTimingSchema),
    path: z.string(),
    heapMiB: z.number().nullable(),
});
export type WebEvalData = z.infer<typeof WebEvalDataSchema>;

export const FailedHostSchema = z.object({
    n: z.number(),
    error: z.string().nullable(),
});
export type FailedHost = z.infer<typeof FailedHostSchema>;

// ------------------------------------------------------------------ desktop-hook.cjs result JSON
export const DesktopNavTimingSchema = z.object({
    requestStart: z.number(),
    domInteractive: z.number(),
    domContentLoadedEventEnd: z.number(),
    loadEventEnd: z.number(),
    responseEnd: z.number(),
});
export type DesktopNavTiming = z.infer<typeof DesktopNavTimingSchema>;

export const DesktopResourceTimingSchema = z.object({
    name: z.string(),
    startTime: z.number(),
    responseEnd: z.number(),
    decodedBodySize: z.number(),
});

export const DesktopProcessMetricSchema = z.object({
    pid: z.number(),
    type: z.string(),
    service: z.string().nullable(),
    creationTime: z.number(),
    cpuS: z.number().nullable(),
});
export type DesktopProcessMetric = z.infer<typeof DesktopProcessMetricSchema>;

export const DesktopCollectedSchema = z.object({
    timeOrigin: z.number(),
    marks: z.array(z.tuple([z.string(), z.number()])),
    measures: z.array(z.tuple([z.string(), z.number(), z.number()])),
    paint: z.array(z.tuple([z.string(), z.number()])),
    nav: z.exactOptional(DesktopNavTimingSchema.nullable()),
    own: z.array(DesktopResourceTimingSchema),
    href: z.string(),
    heapMiB: z.number().nullable(),
    store: DesktopStoreSnapshotSchema.nullable(),
    T: z.exactOptional(InitScriptSnapshotSchema.nullable()),
    missed: z.exactOptional(z.boolean()),
});
export type DesktopCollected = z.infer<typeof DesktopCollectedSchema>;

export const DesktopHookResultSchema = z.object({
    hookStart: z.number(),
    spawn: z.number().nullable(),
    pid: z.number(),
    events: z.record(z.string(), z.number()),
    navUrl: z.exactOptional(z.string()),
    errors: z.array(z.string()),
    injected: z.number(),
    initScriptRegistered: z.number().nullable(),
    initScriptMissed: z.boolean().nullable(),
    timedOut: z.string().nullable(),
    processes: z.exactOptional(z.array(DesktopProcessMetricSchema)),
    mainCpuMs: z.exactOptional(z.number()),
    transportsSeen: z.exactOptional(z.record(z.string(), z.number())),
    finishedBy: z.exactOptional(z.string()),
    collected: z.exactOptional(DesktopCollectedSchema.nullable()),
});
export type DesktopHookResult = z.infer<typeof DesktopHookResultSchema>;

// ------------------------------------------------------------------ load session records
export const SessionSpecSchema = z.object({
    route: z.string(),
    routeName: z.string().nullable(),
    page: z.string().nullable(),
    group: z.string(),
    chunkIds: z.exactOptional(z.array(z.string())),
    chunkNames: z.exactOptional(z.record(z.string(), z.string().nullable())),
    pageChunk: z.exactOptional(z.string()),
    pageFiles: z.exactOptional(z.array(z.string())),
    content: z.string(),
    testids: z.array(z.string()),
    testidsTotal: z.number(),
    from: z.exactOptional(z.string()),
});
export type SessionSpec = z.infer<typeof SessionSpecSchema>;

export const MeasureBoundsSchema = z.object({
    start: z.number().nullable(),
    end: z.number().nullable(),
});
export type MeasureBounds = z.infer<typeof MeasureBoundsSchema>;

export const SessionIterationSchema = z.looseObject({
    injected: z.number(),
    timedOut: z.string().nullable(),
    contentTestid: z.exactOptional(z.string().nullable()),
    bundleLoaderShown: z.exactOptional(z.boolean()),
    bundleLoaderMs: z.exactOptional(z.number()),
    bundleLoaderVisibleMs: z.exactOptional(z.number()),
    marks: z.exactOptional(z.record(z.string(), z.number().nullable())),
    measures: z.exactOptional(z.record(z.string(), MeasureBoundsSchema)),
    requestStartMs: z.exactOptional(z.number().nullable()),
    // shared & web metrics
    timeToPageMs: z.exactOptional(z.number().nullable()),
    timeToPageFrameMs: z.exactOptional(z.number().nullable()),
    loadingStartMs: z.exactOptional(z.number().nullable()),
    loadingEndMs: z.exactOptional(z.number().nullable()),
    pageAfterLoadingMs: z.exactOptional(z.number().nullable()),
    chunkStartMs: z.exactOptional(z.number().nullable()),
    chunkEndMs: z.exactOptional(z.number().nullable()),
    chunkStartVsLoadingEndMs: z.exactOptional(z.number().nullable()),
    chunkEndVsLoadingEndMs: z.exactOptional(z.number().nullable()),
    longTaskMsBeforeLoadingEnd: z.exactOptional(z.number().nullable()),
    dclMs: z.exactOptional(z.number().nullable()),
    fcpMs: z.exactOptional(z.number().nullable()),
    calibMs: z.exactOptional(z.number().nullable()),
    heapMiB: z.exactOptional(z.number().nullable()),
    bytesBeforePage: z.exactOptional(z.number().nullable()),
    jsBytesBeforePage: z.exactOptional(z.number().nullable()),
    jsDecodedBeforePage: z.exactOptional(z.number().nullable()),
    requestsBeforePage: z.exactOptional(z.number().nullable()),
    bytesTotal: z.exactOptional(z.number().nullable()),
    // web diagnostics
    path: z.exactOptional(z.string()),
    pageChunkRequests: z.exactOptional(z.number()),
    jsRequests: z.exactOptional(z.number()),
    jsFromCache: z.exactOptional(z.number()),
    failedRequests: z.exactOptional(z.number().nullable()),
    failedByHost: z.exactOptional(z.record(z.string(), FailedHostSchema)),
    // desktop metrics & diagnostics
    mainStartMs: z.exactOptional(z.number().nullable()),
    readyMs: z.exactOptional(z.number().nullable()),
    windowMs: z.exactOptional(z.number().nullable()),
    navigationMs: z.exactOptional(z.number().nullable()),
    navToPageMs: z.exactOptional(z.number().nullable()),
    navToLoadingEndMs: z.exactOptional(z.number().nullable()),
    mainCpuMs: z.exactOptional(z.number().nullable()),
    rendererCpuMs: z.exactOptional(z.number().nullable()),
    gpuCpuMs: z.exactOptional(z.number().nullable()),
    utilityCpuMs: z.exactOptional(z.number().nullable()),
    exitMs: z.exactOptional(z.number().nullable()),
    initScriptMissed: z.exactOptional(z.boolean()),
    leftovers: z.exactOptional(z.number()),
    errors: z.exactOptional(z.array(z.string())),
    store: z.exactOptional(DesktopStoreSnapshotSchema.nullable()),
    injectedServed: z.exactOptional(z.number()),
});
export type SessionIteration = z.infer<typeof SessionIterationSchema>;

export const SessionMetaSchema = z.looseObject({
    platform: z.exactOptional(PlatformSchema),
    out: z.exactOptional(z.string()),
    side: SideKeySchema,
    label: z.string(),
    sha: z.string(),
    otherLabel: z.exactOptional(z.string()),
    otherSha: z.exactOptional(z.string()),
    case: z.string(),
    route: z.string(),
    rate: z.number(),
    k: z.number(),
    inject: z.number(),
    injectFile: z.exactOptional(z.string().nullable()),
    profile: z.string(),
    origin: z.exactOptional(z.string().nullable()),
    transport: z.exactOptional(z.string().nullable()),
    electron: z.exactOptional(z.string().nullable()),
    spec: SessionSpecSchema,
    power: z.exactOptional(PowerStateSchema.nullable()),
    commitInBundle: z.exactOptional(CommitProofSchema.nullable()),
});
export type SessionMeta = z.infer<typeof SessionMetaSchema>;

export const SessionRecordSchema = z.object({
    meta: SessionMetaSchema,
    iterations: z.array(SessionIterationSchema),
    complete: z.boolean(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const SessionCompleteSchema = z.object({
    complete: z.boolean(),
});
