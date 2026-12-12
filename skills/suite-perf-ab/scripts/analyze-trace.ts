#!/usr/bin/env node

/**
 * analyze-trace.ts - hard numbers out of raw Chrome DevTools performance traces.
 *
 * Input: the JSON written by chrome-devtools-mcp `performance_stop_trace --filePath`
 * (or DevTools "Save profile..."). Accepts `{"traceEvents":[...], ...}` or a bare
 * array, plain `.json` or gzipped `.json.gz`.
 *
 * Usage
 *   node analyze-trace.ts <trace-file...> [--json] [--from=<ms>] [--to=<ms>] [--label=<name>]
 *   node analyze-trace.ts --aggregate [--p=75] <trace-file...>
 *   node analyze-trace.ts --compare '<a-glob>' '<b-glob>' [--p=75]
 *
 * ---------------------------------------------------------------------------
 * METHOD (read this before trusting a number)
 * ---------------------------------------------------------------------------
 *
 * 1. Time base. Trace `ts`/`dur` are microseconds on an arbitrary monotonic
 *    clock. Everything printed in ms is relative to an origin, which is
 *    `navigationStart` of the main frame when present, otherwise the earliest
 *    non-metadata event in the trace. `--from`/`--to` are ms on that same axis.
 *    Two windowing rules, applied consistently: *durations* (self time, task
 *    time, Layout/Paint totals, TBT) are clipped to the window interval, while
 *    point-anchored *entities* (user-timing measures and marks, invalidation and
 *    frame instants, animation frames) count in full for the window that
 *    contains their start. Navigation milestones are never windowed - they are
 *    absolute reference points on the same axis, and a window that excludes FCP
 *    still reports it.
 *
 * 2. Threads. Metadata events (`process_name`, `thread_name`) name every thread.
 *    The main thread is the `CrRendererMain` of the process that owns the main
 *    frame (from `TracingStartedInBrowser.args.data.frames[]`, the frame with no
 *    `parent`); if that is missing we fall back to the busiest `CrRendererMain`.
 *    Scripting/rendering numbers are main-thread only. Raster/decode/GPU work
 *    physically cannot run there, so painting is reported as main-thread paint
 *    plus raster-worker plus GPU-process self time (sub-fields are broken out).
 *
 * 3. SELF TIME (the "toplevel task tree + duration minus children" method).
 *    DevTools timeline events are complete ('X') events that nest strictly
 *    inside their parent, rooted at a toplevel `RunTask`. Per thread we sort by
 *    (ts asc, dur desc) - so a parent always precedes a child that starts at the
 *    same ts - and walk a stack, popping every frame whose end <= the new event's
 *    start. The remaining top of stack is the direct parent.
 *
 *    Instead of `self = dur - sum(children.dur)` we accumulate the *gaps* between
 *    consecutive direct children as explicit intervals:
 *
 *        parent.self += [parent.cursor .. child.ts]   (clipped to the window)
 *        parent.cursor = max(parent.cursor, child.end)
 *        ...on pop:  node.self += [node.cursor .. node.end]
 *
 *    That is algebraically identical to duration-minus-children for a clean tree
 *    (children are disjoint, so the gaps are the complement), never double counts,
 *    and - unlike the subtraction form - stays exact when a `--from/--to` window
 *    cuts through the middle of a task, because each self interval is clipped
 *    individually. Overlapping/ragged children are clamped to the parent's end.
 *
 *    B/E (begin/end) pairs are folded into synthetic 'X' events first. Phases that
 *    are overlays rather than real stack frames are excluded from the tree so they
 *    cannot steal a parent's self time: async ('b','e','n','S','T','F'), instants
 *    ('I','i','R'), samples ('P'), metadata ('M'), and everything in
 *    `blink.user_timing` / `blink.console` / `latencyInfo` (`performance.measure`
 *    is reported separately, see 6).
 *
 * 4. Categories. Name -> category tables mirror DevTools' EventStyles:
 *      scripting  FunctionCall, EvaluateScript, v8.compile, v8.run, RunMicrotasks,
 *                 TimerFire, EventDispatch, XHRReadyStateChange, FireAnimationFrame,
 *                 FireIdleCallback, ParseScriptOnBackground, GC (also reported on
 *                 its own as gcSelfMs so it can be subtracted)
 *      rendering  Layout, UpdateLayoutTree/RecalculateStyles, HitTest, PrePaint,
 *                 UpdateLayerTree, ComputeIntersections, ParseAuthorStyleSheet
 *      painting   Paint, PaintImage, PaintSetup, Layerize, Commit, RasterTask,
 *                 DecodeImage/ImageDecodeTask, GPUTask, CompositeLayers
 *      loading    ParseHTML, Resource*, XHRLoad, DecodeBodyData
 *      toplevel   RunTask and friends (the task's own overhead; kept separate so
 *                 the per-category self times sum to main-thread task time)
 *    Anything unknown lands in `other` and shows up in the "top self time by
 *    event name" list, so a miscategorised name is visible rather than silent.
 *
 * 5. TBT. Long task = a *toplevel* main-thread task (depth 0) with dur > 50ms.
 *    Blocking time uses Lighthouse's `calculateSumOfBlockingTime`: for each long
 *    task, clip it to [start,end], skip if the clipped duration is < 50ms, else
 *    add (clippedDuration - 50). Reported three ways: over the whole window
 *    (`tbtTotalMs`), from FCP to the end of the window (`tbtFromFcpMs`, the
 *    Lighthouse-comparable one) and from navigationStart (`tbtFromNavMs`).
 *
 * 6. blink.user_timing. `performance.measure` shows up either as an 'X' event or
 *    as an async 'b'/'e' pair (modern Chrome, which is how React's performance
 *    tracks and any `performance.measure` we add ourselves arrive). Both forms are
 *    paired and grouped by name with count/total/max; `performance.mark` ('R'/'I')
 *    is counted as a mark. Measures whose name matches
 *    /react|atom-glyph|commit|render|suite|trezor/i are additionally summed into
 *    the reactMeasure* metrics (the atom glyph is what React's own tracks prefix
 *    their measure names with).
 *
 * 7. Forced synchronous layout. A `Layout` / `UpdateLayoutTree` whose ancestor
 *    chain contains a JS-execution frame (FunctionCall, EvaluateScript,
 *    EventDispatch, TimerFire, RunMicrotasks, ...) was forced by a geometry read
 *    from script - the same rule DevTools uses to draw its "Forced reflow"
 *    warning. Counted as forcedLayout / forcedStyleRecalc metrics; the stricter
 *    "...and Chrome attached a JS stack trace" variant is reported alongside.
 *    Invalidation instants (LayoutInvalidationTracking, ScheduleStyleRecalculation)
 *    and the sum of `beginData.dirtyObjects` are counted too - they say how much
 *    of the tree each pass had to touch.
 *
 * 8. CPU profile (optional). `Profile` + `ProfileChunk` samples are folded into
 *    per-function self time (timeDeltas[i] attributed to samples[i]).
 *    `(idle)`, `(program)`, `(root)`, `(garbage collector)` are excluded from
 *    jsSampledSelfMs. These numbers are *not* added to scriptingSelfMs - they are
 *    an independent sampled estimate of the same wall time, and adding them would
 *    double count.
 *
 * 9. Percentiles (--aggregate / --compare) use nearest-rank on the ascending
 *    sample, i.e. idx = clamp(ceil(p/100 * n) - 1, 0, n-1). No interpolation, so
 *    every reported value is a value that actually occurred in some trace.
 *    Traces missing a metric contribute nothing to it (n shrinks) rather than 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { z } from 'zod';

import { errorMessage } from '../../../shared/errors.ts';
import { formatZodError } from '../../../shared/parse.ts';

// ---------------------------------------------------------------------------
// Category tables (mirrors devtools-frontend EventStyles, trimmed to what we sum)
// ---------------------------------------------------------------------------

type Category = 'scripting' | 'rendering' | 'painting' | 'loading' | 'toplevel' | 'other';
type ThreadKind = 'main' | 'renderer-other' | 'raster' | 'compositor' | 'gpu' | 'worker' | 'browser' | 'other';

const CAT = new Map<string, Category>();
const put = (category: Category, names: readonly string[]): void => {
    for (const n of names) CAT.set(n, category);
};

const GC_NAMES = new Set([
    'GCEvent',
    'MajorGC',
    'MinorGC',
    'BlinkGC.AtomicPhase',
    'BlinkGCMarking',
    'V8.GCScavenger',
    'V8.GCIncrementalMarking',
    'V8.GCCompactor',
    'V8.GCFinalizeMC',
    'CppGC.IncrementalMark',
]);

put('scripting', [
    'FunctionCall',
    'EvaluateScript',
    'v8.compile',
    'v8.compileModule',
    'v8.produceCache',
    'v8.run',
    'v8.callFunction',
    'V8.Execute',
    'V8.CallFunction',
    'RunMicrotasks',
    'TimerFire',
    'TimerInstall',
    'TimerRemove',
    'EventDispatch',
    'XHRReadyStateChange',
    'FireAnimationFrame',
    'FireIdleCallback',
    'RequestIdleCallback',
    'CancelIdleCallback',
    'RequestAnimationFrame',
    'CancelAnimationFrame',
    'CompileScript',
    'CacheScript',
    'CompileCode',
    'OptimizeCode',
    'ParseScriptOnBackground',
    'EventTiming',
    'WebSocketCreate',
    'WebSocketSendHandshakeRequest',
    'WebSocketReceiveHandshakeResponse',
    'v8.parseOnBackground',
    'V8.ParseFunction',
    'StreamingCompileScript',
    ...GC_NAMES,
]);

put('rendering', [
    'Layout',
    'UpdateLayoutTree',
    'RecalculateStyles',
    'InvalidateLayout',
    'ScheduleStyleRecalculation',
    'HitTest',
    'PrePaint',
    'UpdateLayerTree',
    'ComputeIntersections',
    'ParseAuthorStyleSheet',
    'Animation',
    'BeginMainThreadFrame',
    'RequestMainThreadFrame',
    'LocalFrameView::RunStyleAndLayoutLifecyclePhases',
    'LocalFrameView::performLayout',
    'StyleRecalcInvalidationTracking',
]);

put('painting', [
    'Paint',
    'PaintImage',
    'PaintSetup',
    'Layerize',
    'Commit',
    'RasterTask',
    'DecodeImage',
    'DecodeLazyPixelRef',
    'ImageDecodeTask',
    'ImageUploadTask',
    'Decode Image',
    'Draw LazyPixelRef',
    'ResizeImage',
    'GPUTask',
    'CompositeLayers',
    'UpdateLayer',
    'RasterizeAndRecord',
]);

put('loading', [
    'ParseHTML',
    'ResourceWillSendRequest',
    'ResourceSendRequest',
    'ResourceReceiveResponse',
    'ResourceReceivedData',
    'ResourceFinish',
    'ResourceMarkAsCached',
    'XHRLoad',
    'DecodeBodyData',
    'ReceiveData',
    'CommitLoad',
]);

put('toplevel', [
    'RunTask',
    'ThreadControllerImpl::RunTask',
    'ThreadControllerImpl::DoWork',
    'TaskQueueManager::ProcessTaskFromWorkQueue',
    'MessageLoop::RunTask',
    'SequenceManager::RunTask',
    'ThreadProxy::BeginMainFrame',
]);

const RENDERING_CORE = new Set(['Layout', 'UpdateLayoutTree', 'RecalculateStyles', 'HitTest', 'PrePaint']);
const PAINTING_OFFMAIN = new Set([
    'RasterTask',
    'DecodeImage',
    'ImageDecodeTask',
    'ImageUploadTask',
    'DecodeLazyPixelRef',
    'Decode Image',
    'GPUTask',
    'RasterizeAndRecord',
    'ResizeImage',
]);

// Ancestors that mean "we are inside running JavaScript" (forced-layout detection).
const JS_EXEC = new Set([
    'FunctionCall',
    'EvaluateScript',
    'v8.run',
    'v8.callFunction',
    'V8.Execute',
    'V8.CallFunction',
    'RunMicrotasks',
    'TimerFire',
    'EventDispatch',
    'XHRReadyStateChange',
    'FireAnimationFrame',
    'FireIdleCallback',
    'EventTiming',
]);

const TOPLEVEL_NAMES = new Set([...CAT.keys()].filter(k => CAT.get(k) === 'toplevel'));

// Phases / categories that are overlays, not real stack frames.
const TREE_SKIP_CATS = ['blink.user_timing', 'blink.console', 'latencyInfo', 'devtools.timeline.async'];

const LONG_TASK_US = 50_000;
const TBT_THRESHOLD_MS = 50;

const categoryOf = (name: string): Category => CAT.get(name) ?? 'other';

// ---------------------------------------------------------------------------
// Loading & structural event helpers
// ---------------------------------------------------------------------------

const TraceContainerSchema = z.union([z.array(z.unknown()), z.looseObject({ traceEvents: z.array(z.unknown()) })]);

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strField = (r: Record<string, unknown> | null | undefined, key: string): string | undefined => {
    const v = r?.[key];

    return typeof v === 'string' ? v : undefined;
};
const numField = (r: Record<string, unknown> | null | undefined, key: string): number | undefined => {
    const v = r?.[key];

    return typeof v === 'number' ? v : undefined;
};
const recField = (r: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null => {
    const v = r?.[key];

    return isRec(v) ? v : null;
};

const readTextFile = (file: string): string => {
    const raw = fs.readFileSync(file);
    // Trust the gzip magic over the extension; either is produced in practice.
    const buf = raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;

    return buf.toString('utf8');
};

const readTraceFile = (file: string): { events: Record<string, unknown>[] } => {
    const text = readTextFile(file);
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        // Traces are often truncated (tab closed mid-flush). Salvage the prefix.
        const cut = text.lastIndexOf('}');
        if (cut < 0) throw err;
        const head = text.slice(0, cut + 1);
        const repaired = /^\s*\[/.test(head) ? `${head}]` : `${head}]}`;
        parsed = JSON.parse(repaired.replace(/,\s*(\]|\})/g, '$1'));
        process.stderr.write(`warning: ${path.basename(file)} was truncated; parsed the recoverable prefix\n`);
    }
    const checked = TraceContainerSchema.safeParse(parsed);
    if (!checked.success) throw new Error(`no traceEvents array found (${formatZodError(checked.error)})`);
    const rawEvents = Array.isArray(checked.data) ? checked.data : checked.data.traceEvents;

    return { events: rawEvents.filter(isRec) };
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const us2ms = (us: number): number => us / 1000;
const round = (n: number | null | undefined, d = 1): number | null =>
    n === null || n === undefined || Number.isNaN(n) ? null : Number(n.toFixed(d));
const has = (cat: string, needle: string): boolean => cat.includes(needle);
const bump = <K>(map: Map<K, number>, key: K, delta: number): void => {
    map.set(key, (map.get(key) ?? 0) + delta);
};

interface NameStat {
    count: number;
    durUs: number;
    selfUs: number;
}

const nameStat = (map: Map<string, NameStat>, name: string): NameStat => {
    let stat = map.get(name);
    if (!stat) {
        stat = { count: 0, durUs: 0, selfUs: 0 };
        map.set(name, stat);
    }

    return stat;
};

const threadKindOf = (threadName: string, pid: number, mainPid: number | null): ThreadKind => {
    if (threadName === 'CrRendererMain') return pid === mainPid ? 'main' : 'renderer-other';
    if (threadName.startsWith('CompositorTileWorker')) return 'raster';
    if (threadName === 'Compositor') return 'compositor';
    if (threadName === 'CrGpuMain' || threadName === 'VizCompositorThread' || threadName === 'CrGpuHostThread')
        return 'gpu';
    if (threadName.includes('Worker') || threadName.includes('worker')) return 'worker';
    if (threadName === 'CrBrowserMain') return 'browser';

    return 'other';
};

interface MainTask {
    startMs: number;
    endMs: number;
    durMs: number;
}

/**
 * Lighthouse's calculateSumOfBlockingTime, verbatim in behaviour: a long task
 * contributes (clippedDuration - 50ms), and is skipped entirely when less than
 * 50ms of it falls inside the interval.
 */
const sumOfBlockingTime = (tasks: readonly MainTask[], startMs: number, endMs: number): number => {
    if (endMs < startMs) return 0;
    let sum = 0;
    for (const task of tasks) {
        if (task.endMs < startMs) continue;
        if (task.durMs < TBT_THRESHOLD_MS) continue;
        const clippedStart = Math.max(task.startMs, startMs);
        const clippedEnd = Math.min(task.endMs, endMs);
        const clipped = clippedEnd - clippedStart;
        if (clipped < TBT_THRESHOLD_MS) continue;
        sum += clipped - TBT_THRESHOLD_MS;
    }

    return sum;
};

// ---------------------------------------------------------------------------
// Pass 1: metadata, milestones, user timing, frames, cpu profile
// ---------------------------------------------------------------------------

const FCP_NAMES = new Set(['firstContentfulPaint', 'MarkFCP', 'firstContentfulPaint::Candidate']);
const FP_NAMES = new Set(['firstPaint', 'MarkFirstPaint']);
const DCL_NAMES = new Set(['domContentLoadedEventEnd', 'MarkDOMContent']);
const LOAD_NAMES = new Set(['loadEventEnd', 'MarkLoad']);
const NAV_NAMES = new Set(['navigationStart', 'NavigationStart']);

// React's performance tracks prefix measures with the atom glyph (U+269B).
const REACT_MEASURE_RE = /react|⚛|commit|render|suite|trezor/i;

interface CpuProfileNodeLite {
    id: number;
    callFrame: {
        functionName?: string;
        url?: string;
        lineNumber?: number;
    };
}

interface TraceProfileAcc {
    startUs: number | null;
    nodes: Map<number, CpuProfileNodeLite>;
    samples: number[];
    deltas: number[];
}

interface ScanResult {
    threadNames: Map<string, string>;
    processNames: Map<number, string>;
    milestonesUs: {
        navigationStart: number | null;
        firstPaint: number | null;
        fcp: number | null;
        lcp: number | null;
        dcl: number | null;
        load: number | null;
    };
    measures: { name: string; startUs: number; durUs: number }[];
    marks: { name: string; startUs: number }[];
    frames: { drawFrame: number[]; dropped: number[]; partialDropped: number[]; beginFrame: number[] };
    animationFrames: { startUs: number; durUs: number }[];
    invalidation: { layout: number[]; style: number[] };
    profiles: Map<string, TraceProfileAcc>;
    mainPid: number | null;
    mainFrameId: string | null;
    traceStartUs: number;
    traceEndUs: number;
}

const eventKeyId = (event: Record<string, unknown>): string => {
    const id2 = event['id2'];
    if (id2 !== undefined && id2 !== null) return JSON.stringify(id2);
    const id = event['id'];

    return typeof id === 'string' || typeof id === 'number' ? String(id) : '0';
};

const scanEvents = (events: readonly Record<string, unknown>[]): ScanResult => {
    const threadNames = new Map<string, string>(); // `${pid}:${tid}` -> name
    const processNames = new Map<number, string>();
    const milestonesUs: ScanResult['milestonesUs'] = {
        navigationStart: null,
        firstPaint: null,
        fcp: null,
        lcp: null,
        dcl: null,
        load: null,
    };
    // Everything point-anchored is collected with its timestamp and filtered
    // against the window later (the window is only known once we have an origin).
    const measures: { name: string; startUs: number; durUs: number }[] = [];
    const marks: { name: string; startUs: number }[] = [];
    const openAsync = new Map<string, number>(); // key -> ts (for async b/e pairing)
    const frames: ScanResult['frames'] = { drawFrame: [], dropped: [], partialDropped: [], beginFrame: [] };
    const animationFrames: { startUs: number; durUs: number }[] = [];
    const invalidation: ScanResult['invalidation'] = { layout: [], style: [] };
    const profiles = new Map<string, TraceProfileAcc>();
    let mainPid: number | null = null;
    let mainFrameId: string | null = null;
    let minUs = Infinity;
    let maxUs = -Infinity;

    for (const event of events) {
        const ph = strField(event, 'ph') ?? '';
        const name = strField(event, 'name') ?? '';
        const args = recField(event, 'args');
        const pid = numField(event, 'pid');
        const tid = numField(event, 'tid');

        if (ph === 'M') {
            const argName = strField(args, 'name');
            if (name === 'thread_name' && argName && pid !== undefined && tid !== undefined) {
                threadNames.set(`${pid}:${tid}`, argName);
            } else if (name === 'process_name' && argName && pid !== undefined) {
                processNames.set(pid, argName);
            }
            continue;
        }

        const ts = numField(event, 'ts');
        const dur = numField(event, 'dur');
        if (ts !== undefined && ts > 0) {
            if (ts < minUs) minUs = ts;
            const end = ts + (dur ?? 0);
            if (end > maxUs) maxUs = end;
        }

        const cat = strField(event, 'cat') ?? '';
        const data = recField(args, 'data');

        if (name === 'TracingStartedInBrowser' && data && Array.isArray(data['frames'])) {
            const frameList = data['frames'].filter(isRec);
            const main = frameList.find(frame => !frame['parent']) ?? frameList[0];
            if (main) {
                mainFrameId = strField(main, 'frame') ?? null;
                const mainProcessId = numField(main, 'processId');
                if (mainProcessId !== undefined) mainPid = mainProcessId;
            }
        }

        // --- navigation milestones -------------------------------------------
        const argFrame = strField(args, 'frame');
        const dataFrame = strField(data, 'frame');
        const frameOk = !mainFrameId || !args || !argFrame || argFrame === mainFrameId || dataFrame === mainFrameId;

        if (frameOk && ts !== undefined) {
            if (NAV_NAMES.has(name) && milestonesUs.navigationStart === null) milestonesUs.navigationStart = ts;
            else if (FP_NAMES.has(name) && milestonesUs.firstPaint === null) milestonesUs.firstPaint = ts;
            else if (FCP_NAMES.has(name) && milestonesUs.fcp === null) milestonesUs.fcp = ts;
            else if (DCL_NAMES.has(name) && milestonesUs.dcl === null) milestonesUs.dcl = ts;
            else if (LOAD_NAMES.has(name) && milestonesUs.load === null) milestonesUs.load = ts;
            else if (name === 'largestContentfulPaint::Candidate') milestonesUs.lcp = ts;
            else if (name === 'largestContentfulPaint::Invalidate') milestonesUs.lcp = null;
        }

        if (ts === undefined) continue;

        // --- invalidation tracking -------------------------------------------
        if (name === 'LayoutInvalidationTracking' || name === 'InvalidateLayout') invalidation.layout.push(ts);
        else if (name === 'ScheduleStyleRecalculation' || name === 'StyleRecalcInvalidationTracking')
            invalidation.style.push(ts);

        // --- frames ----------------------------------------------------------
        if (name === 'DrawFrame') frames.drawFrame.push(ts);
        else if (name === 'DroppedFrame') frames.dropped.push(ts);
        else if (name === 'PartialDroppedFrame') frames.partialDropped.push(ts);
        else if (name === 'BeginFrame') frames.beginFrame.push(ts);

        // --- user timing (X, async b/e pairs, marks) --------------------------
        const isMilestoneName =
            NAV_NAMES.has(name) ||
            DCL_NAMES.has(name) ||
            LOAD_NAMES.has(name) ||
            FCP_NAMES.has(name) ||
            FP_NAMES.has(name);
        if (has(cat, 'blink.user_timing') && !isMilestoneName) {
            const key = `ut|${name}|${eventKeyId(event)}`;
            if (ph === 'X' && dur !== undefined) measures.push({ name, startUs: ts, durUs: dur });
            else if (ph === 'b' || ph === 'S') openAsync.set(key, ts);
            else if (ph === 'e' || ph === 'F') {
                const start = openAsync.get(key);
                if (start !== undefined) {
                    openAsync.delete(key);
                    measures.push({ name, startUs: start, durUs: Math.max(0, ts - start) });
                }
            } else if (ph === 'R' || ph === 'I' || ph === 'i') marks.push({ name, startUs: ts });
        }

        // --- animation frames -------------------------------------------------
        if (name === 'AnimationFrame' || name === 'LongAnimationFrame' || name === 'AnimationFrame::Presentation') {
            const key = `af|${name}|${eventKeyId(event)}`;
            if (ph === 'b' || ph === 'S') openAsync.set(key, ts);
            else if (ph === 'e' || ph === 'F') {
                const start = openAsync.get(key);
                if (start !== undefined) {
                    openAsync.delete(key);
                    animationFrames.push({ startUs: start, durUs: Math.max(0, ts - start) });
                }
            } else if (ph === 'X' && dur !== undefined) {
                animationFrames.push({ startUs: ts, durUs: dur });
            }
        }

        // --- v8 cpu profile ---------------------------------------------------
        if (name === 'Profile' && data) {
            const id = eventKeyId(event);
            const profile: TraceProfileAcc = profiles.get(id) ?? {
                startUs: null,
                nodes: new Map(),
                samples: [],
                deltas: [],
            };
            profile.startUs = numField(data, 'startTime') ?? ts;
            profiles.set(id, profile);
        } else if (name === 'ProfileChunk' && data) {
            const id = eventKeyId(event);
            const profile: TraceProfileAcc = profiles.get(id) ?? {
                startUs: ts,
                nodes: new Map(),
                samples: [],
                deltas: [],
            };
            const chunk = recField(data, 'cpuProfile');
            const rawNodes = chunk && Array.isArray(chunk['nodes']) ? chunk['nodes'] : [];
            for (const rawNode of rawNodes) {
                if (!isRec(rawNode)) continue;
                const nodeId = numField(rawNode, 'id');
                if (nodeId === undefined) continue;
                const cf = recField(rawNode, 'callFrame');
                const fnName = strField(cf, 'functionName');
                const url = strField(cf, 'url');
                const lineNumber = numField(cf, 'lineNumber');
                profile.nodes.set(nodeId, {
                    id: nodeId,
                    callFrame: {
                        ...(fnName !== undefined ? { functionName: fnName } : {}),
                        ...(url !== undefined ? { url } : {}),
                        ...(lineNumber !== undefined ? { lineNumber } : {}),
                    },
                });
            }
            const rawSamples = chunk && Array.isArray(chunk['samples']) ? chunk['samples'] : [];
            for (const sample of rawSamples) if (typeof sample === 'number') profile.samples.push(sample);
            const rawDeltas = Array.isArray(data['timeDeltas']) ? data['timeDeltas'] : [];
            for (const delta of rawDeltas) if (typeof delta === 'number') profile.deltas.push(delta);
            profiles.set(id, profile);
        }
    }

    return {
        threadNames,
        processNames,
        milestonesUs,
        measures,
        marks,
        frames,
        animationFrames,
        invalidation,
        profiles,
        mainPid,
        mainFrameId,
        traceStartUs: minUs === Infinity ? 0 : minUs,
        traceEndUs: maxUs === -Infinity ? 0 : maxUs,
    };
};

// ---------------------------------------------------------------------------
// Pass 2: per-thread task tree + self time
// ---------------------------------------------------------------------------

interface ThreadEvent {
    ph: 'X' | 'B' | 'E';
    ts: number;
    dur: number;
    name: string;
    cat: string;
    args: Record<string, unknown> | null;
}

const buildThreadEvents = (events: readonly Record<string, unknown>[]): Map<string, ThreadEvent[]> => {
    const byThread = new Map<string, ThreadEvent[]>();

    for (const event of events) {
        const ph = strField(event, 'ph');
        if (ph !== 'X' && ph !== 'B' && ph !== 'E') continue;
        const ts = numField(event, 'ts');
        if (ts === undefined) continue;
        const cat = strField(event, 'cat') ?? '';
        if (TREE_SKIP_CATS.some(skip => has(cat, skip))) continue;
        const pid = numField(event, 'pid') ?? 0;
        const tid = numField(event, 'tid') ?? 0;
        const key = `${pid}:${tid}`;
        let list = byThread.get(key);
        if (!list) {
            list = [];
            byThread.set(key, list);
        }
        list.push({
            ph,
            ts,
            dur: numField(event, 'dur') ?? 0,
            name: strField(event, 'name') ?? '',
            cat,
            args: recField(event, 'args'),
        });
    }

    // Fold B/E pairs into synthetic complete events so one tree walk covers both.
    for (const [key, list] of byThread) {
        if (!list.some(event => event.ph === 'B' || event.ph === 'E')) {
            list.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
            continue;
        }
        // At equal ts an 'E' closes before a new frame opens.
        list.sort((a, b) => a.ts - b.ts || (a.ph === 'E' ? -1 : 1) - (b.ph === 'E' ? -1 : 1));
        const out: ThreadEvent[] = [];
        const open: ThreadEvent[] = [];
        for (const event of list) {
            if (event.ph === 'X') out.push(event);
            else if (event.ph === 'B') open.push(event);
            else {
                for (let i = open.length - 1; i >= 0; i -= 1) {
                    const candidate = open[i];
                    if (candidate && (candidate.name === event.name || i === open.length - 1)) {
                        open.splice(i, 1);
                        out.push({
                            ...candidate,
                            ph: 'X',
                            dur: Math.max(0, event.ts - candidate.ts),
                            args: candidate.args ?? event.args,
                        });
                        break;
                    }
                }
            }
        }
        out.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
        byThread.set(key, out);
    }

    return byThread;
};

interface LongTaskEntry {
    startMs: number;
    durMs: number;
    clippedDurMs: number;
    children: { name: string; durMs: number | null }[];
}

interface ReflowBucket {
    count: number;
    durUs: number;
    forced: number;
    forcedDurUs: number;
    forcedWithStack: number;
}

interface WalkAcc {
    originUs: number;
    selfByKindCat: Map<ThreadKind, Map<string, number>>;
    nameStats: Map<ThreadKind, Map<string, NameStat>>;
    mainTasks: MainTask[];
    longTasks: LongTaskEntry[];
    mainTaskTotalUs: number;
    layout: ReflowBucket;
    styleRecalc: ReflowBucket;
    layoutDirtyObjects: number;
}

interface StackNode {
    name: string;
    ts: number;
    end: number;
    cursor: number;
    selfUs: number;
    longTask: LongTaskEntry | null;
}

const walkThread = (
    list: readonly ThreadEvent[],
    kind: ThreadKind,
    acc: WalkAcc,
    winStartUs: number,
    winEndUs: number,
): void => {
    const clip = (from: number, to: number): number => {
        const start = from > winStartUs ? from : winStartUs;
        const end = to < winEndUs ? to : winEndUs;

        return end > start ? end - start : 0;
    };

    const selfByCat = acc.selfByKindCat.get(kind) ?? new Map<string, number>();
    acc.selfByKindCat.set(kind, selfByCat);
    const names = acc.nameStats.get(kind) ?? new Map<string, NameStat>();
    acc.nameStats.set(kind, names);

    const stack: StackNode[] = [];
    let scriptDepth = 0;

    const close = (node: StackNode): void => {
        node.selfUs += clip(node.cursor, node.end);
        if (JS_EXEC.has(node.name)) scriptDepth -= 1;
        bump(selfByCat, categoryOf(node.name), node.selfUs);
        if (GC_NAMES.has(node.name)) bump(selfByCat, '_gc', node.selfUs);
        nameStat(names, node.name).selfUs += node.selfUs;
    };

    for (const event of list) {
        const start = event.ts;
        const rawEnd = start + event.dur;

        for (;;) {
            const top = stack.at(-1);
            if (!top || top.end > start) break;
            stack.pop();
            close(top);
        }

        const parent = stack.at(-1) ?? null;
        const end = parent && rawEnd > parent.end ? parent.end : rawEnd;

        if (parent) {
            // the gap since the previous sibling ended is the parent's own work
            if (start > parent.cursor) parent.selfUs += clip(parent.cursor, start);
            if (end > parent.cursor) parent.cursor = end;
        }

        const clippedDur = clip(start, rawEnd);
        const inWindow = clippedDur > 0 || (start >= winStartUs && start <= winEndUs);
        const isToplevel =
            TOPLEVEL_NAMES.has(event.name) || (has(event.cat, 'toplevel') && !has(event.cat, 'toplevel.flow'));
        const depth = stack.length;

        if (inWindow) {
            const stat = nameStat(names, event.name);
            stat.count += 1;
            stat.durUs += clippedDur;

            if (kind === 'main' && RENDERING_CORE.has(event.name)) {
                const bucket =
                    event.name === 'Layout'
                        ? acc.layout
                        : event.name === 'UpdateLayoutTree' || event.name === 'RecalculateStyles'
                          ? acc.styleRecalc
                          : null;
                const beginData = recField(event.args, 'beginData') ?? recField(event.args, 'data');
                if (bucket) {
                    bucket.count += 1;
                    bucket.durUs += clippedDur;
                    if (scriptDepth > 0) {
                        bucket.forced += 1;
                        bucket.forcedDurUs += clippedDur;
                        if (beginData?.['stackTrace']) bucket.forcedWithStack += 1;
                    }
                    const dirty = numField(beginData, 'dirtyObjects');
                    if (dirty !== undefined) acc.layoutDirtyObjects += dirty;
                }
            }
        }

        const isRootTask = kind === 'main' && isToplevel && depth === 0 && rawEnd > start;
        let longTask: LongTaskEntry | null = null;

        if (isRootTask) {
            const startMs = us2ms(start - acc.originUs);
            const durMs = us2ms(rawEnd - start);
            // every root task feeds TBT (Lighthouse clips the interval itself)
            acc.mainTasks.push({ startMs, endMs: us2ms(rawEnd - acc.originUs), durMs });
            if (clippedDur > 0) {
                acc.mainTaskTotalUs += clippedDur;
                if (rawEnd - start > LONG_TASK_US) {
                    longTask = { startMs, durMs, clippedDurMs: us2ms(clippedDur), children: [] };
                    acc.longTasks.push(longTask);
                }
            }
        }

        const node: StackNode = { name: event.name, ts: start, end, cursor: start, selfUs: 0, longTask };

        const root = stack[0];
        if (depth === 1 && root?.longTask && root.longTask.children.length < 12) {
            root.longTask.children.push({ name: event.name, durMs: round(us2ms(rawEnd - start)) });
        }

        if (JS_EXEC.has(event.name)) scriptDepth += 1;
        stack.push(node);
    }

    for (let popped = stack.pop(); popped !== undefined; popped = stack.pop()) close(popped);
};

// ---------------------------------------------------------------------------
// CPU profile folding
// ---------------------------------------------------------------------------

const IGNORED_FRAMES = new Set(['(root)', '(program)', '(idle)', '(garbage collector)']);

interface FoldedProfile {
    sampledSelfMs: number | null;
    ignoredMs: number | null;
    samples: number;
    top: { fn: string; url: string; selfMs: number | null }[];
}

const foldProfiles = (
    profiles: ReadonlyMap<string, TraceProfileAcc>,
    winStartUs: number,
    winEndUs: number,
): FoldedProfile => {
    const perFn = new Map<string, number>();
    let sampledUs = 0;
    let ignoredUs = 0;
    let samples = 0;

    for (const profile of profiles.values()) {
        if (!profile.samples.length) continue;
        let cursor = profile.startUs ?? 0;
        const count = profile.deltas.length
            ? Math.min(profile.samples.length, profile.deltas.length)
            : profile.samples.length;
        for (let i = 0; i < count; i += 1) {
            const delta = profile.deltas.length ? (profile.deltas[i] ?? 0) : 0;
            cursor += delta;
            if (cursor < winStartUs || cursor > winEndUs) continue;
            const sampleId = profile.samples[i];
            const node = sampleId !== undefined ? profile.nodes.get(sampleId) : undefined;
            const frame = node?.callFrame;
            const fn = frame?.functionName || '(anonymous)';
            samples += 1;
            if (IGNORED_FRAMES.has(fn)) {
                ignoredUs += delta;
                continue;
            }
            sampledUs += delta;
            const url = frame?.url ? `${frame.url}:${frame.lineNumber === undefined ? '?' : frame.lineNumber}` : '';
            bump(perFn, `${fn}\t${url}`, delta);
        }
    }

    const top = [...perFn.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([key, us]) => {
            const parts = key.split('\t');

            return { fn: parts[0] ?? '', url: parts[1] ?? '', selfMs: round(us2ms(us)) };
        });

    return { sampledSelfMs: round(us2ms(sampledUs)), ignoredMs: round(us2ms(ignoredUs)), samples, top };
};

// ---------------------------------------------------------------------------
// Analyze one trace
// ---------------------------------------------------------------------------

type TraceMetricKey =
    | 'windowFromMs'
    | 'windowToMs'
    | 'windowDurationMs'
    | 'scriptingSelfMs'
    | 'gcSelfMs'
    | 'renderingSelfMs'
    | 'paintingSelfMs'
    | 'paintingSelfMainThreadMs'
    | 'rasterSelfMs'
    | 'gpuSelfMs'
    | 'loadingSelfMs'
    | 'taskOverheadSelfMs'
    | 'otherSelfMs'
    | 'workerScriptingSelfMs'
    | 'mainThreadTaskTotalMs'
    | 'cpuIdleMs'
    | 'cpuUtilizationPct'
    | 'tbtTotalMs'
    | 'tbtFromFcpMs'
    | 'tbtFromNavMs'
    | 'longTaskCount'
    | 'longTaskTotalMs'
    | 'longestTaskMs'
    | 'layoutCount'
    | 'layoutTotalMs'
    | 'forcedLayoutCount'
    | 'forcedLayoutTotalMs'
    | 'forcedLayoutWithStackCount'
    | 'layoutDirtyObjectsTotal'
    | 'updateLayoutTreeCount'
    | 'updateLayoutTreeTotalMs'
    | 'forcedStyleRecalcCount'
    | 'forcedStyleRecalcTotalMs'
    | 'layoutInvalidationCount'
    | 'styleRecalcInvalidationCount'
    | 'hitTestCount'
    | 'hitTestMs'
    | 'prePaintCount'
    | 'prePaintMs'
    | 'paintCount'
    | 'paintMs'
    | 'paintImageMs'
    | 'commitMs'
    | 'layerizeMs'
    | 'navigationStartMs'
    | 'firstPaintMs'
    | 'fcpMs'
    | 'lcpMs'
    | 'dclMs'
    | 'loadMs'
    | 'userTimingMeasureCount'
    | 'userTimingTotalMs'
    | 'userTimingMarkCount'
    | 'reactMeasureCount'
    | 'reactMeasureTotalMs'
    | 'reactMeasureMaxMs'
    | 'animationFrameCount'
    | 'longAnimationFrameCount'
    | 'longAnimationFrameTotalMs'
    | 'droppedFrameCount'
    | 'partialDroppedFrameCount'
    | 'drawFrameCount'
    | 'beginFrameCount'
    | 'jsSampledSelfMs'
    | 'jsSampleCount'
    | 'traceEventCount';

type TraceMetrics = Record<TraceMetricKey, number | null>;

interface TraceAnalysis {
    file: string;
    label: string;
    origin: 'firstTraceEvent' | 'navigationStart';
    traceStartMs: number | null;
    traceEndMs: number | null;
    metrics: TraceMetrics;
    details: {
        threads: { thread: string; kind: ThreadKind; events: number }[];
        longTasks: {
            startMs: number | null;
            durMs: number | null;
            children: { name: string; durMs: number | null }[];
        }[];
        topEventNames: {
            name: string;
            category: Category;
            count: number;
            selfMs: number | null;
            totalMs: number | null;
        }[];
        userTiming: { name: string; count: number; totalMs: number | null; maxMs: number | null }[];
        marks: { name: string; count: number }[];
        topJsFunctions: { fn: string; url: string; selfMs: number | null }[];
    };
}

interface CliOptions {
    files: string[];
    json: boolean;
    from: number | null;
    to: number | null;
    label: string | null;
    top: number;
    names: number;
    aggregate: boolean;
    compare: [string, string] | null;
    p: number;
    help: boolean;
}

const analyze = (file: string, opts: CliOptions): TraceAnalysis => {
    const { events } = readTraceFile(file);
    const scan = scanEvents(events);

    const originUs = scan.milestonesUs.navigationStart !== null ? scan.milestonesUs.navigationStart : scan.traceStartUs;
    const traceStartMs = us2ms(scan.traceStartUs - originUs);
    const traceEndMs = us2ms(scan.traceEndUs - originUs);
    const fromMs = opts.from === null ? traceStartMs : opts.from;
    const toMs = opts.to === null ? traceEndMs : opts.to;
    const winStartUs = originUs + fromMs * 1000;
    const winEndUs = originUs + toMs * 1000;

    const acc: WalkAcc = {
        originUs,
        selfByKindCat: new Map(),
        nameStats: new Map(),
        mainTasks: [],
        longTasks: [],
        mainTaskTotalUs: 0,
        layout: { count: 0, durUs: 0, forced: 0, forcedDurUs: 0, forcedWithStack: 0 },
        styleRecalc: { count: 0, durUs: 0, forced: 0, forcedDurUs: 0, forcedWithStack: 0 },
        layoutDirtyObjects: 0,
    };

    // classify threads; fall back to the busiest renderer main when the trace has
    // no TracingStartedInBrowser (e.g. traces started after navigation)
    const threads = [...buildThreadEvents(events)].map(([key, list]) => {
        const pid = Number(key.split(':')[0]);
        const threadName = scan.threadNames.get(key) ?? '';

        return { key, pid, threadName, kind: threadKindOf(threadName, pid, scan.mainPid), list };
    });

    if (!threads.some(thread => thread.kind === 'main')) {
        const byBusiest = (a: { list: readonly ThreadEvent[] }, b: { list: readonly ThreadEvent[] }): number =>
            b.list.length - a.list.length;
        const pick =
            threads.filter(t => t.threadName === 'CrRendererMain').toSorted(byBusiest)[0] ??
            threads.toSorted(byBusiest)[0];
        if (pick) pick.kind = 'main';
    }

    for (const thread of threads) walkThread(thread.list, thread.kind, acc, winStartUs, winEndUs);

    const catMs = (kind: ThreadKind, category: string): number => {
        const map = acc.selfByKindCat.get(kind);

        return map ? us2ms(map.get(category) ?? 0) : 0;
    };
    const kindTotal = (kinds: readonly ThreadKind[], category: string): number =>
        kinds.reduce((sum, kind) => sum + catMs(kind, category), 0);

    let rasterSelfMs = 0;
    let gpuSelfMs = 0;
    for (const kind of acc.selfByKindCat.keys()) {
        if (kind === 'main') continue;
        for (const [name, stat] of acc.nameStats.get(kind) ?? new Map<string, NameStat>()) {
            if (!PAINTING_OFFMAIN.has(name)) continue;
            if (name === 'GPUTask' || kind === 'gpu') gpuSelfMs += us2ms(stat.selfUs);
            else rasterSelfMs += us2ms(stat.selfUs);
        }
    }

    const windowMs = Math.max(0, toMs - fromMs);
    const mainTaskTotalMs = us2ms(acc.mainTaskTotalUs);
    const toMsFromOrigin = (us: number | null): number | null => (us === null ? null : round(us2ms(us - originUs)));

    const milestones = {
        navigationStartMs: toMsFromOrigin(scan.milestonesUs.navigationStart),
        firstPaintMs: toMsFromOrigin(scan.milestonesUs.firstPaint),
        fcpMs: toMsFromOrigin(scan.milestonesUs.fcp),
        lcpMs: toMsFromOrigin(scan.milestonesUs.lcp),
        dclMs: toMsFromOrigin(scan.milestonesUs.dcl),
        loadMs: toMsFromOrigin(scan.milestonesUs.load),
    };

    const tbtTotalMs = sumOfBlockingTime(acc.mainTasks, fromMs, toMs);
    const tbtFromFcpMs =
        milestones.fcpMs === null ? null : sumOfBlockingTime(acc.mainTasks, Math.max(milestones.fcpMs, fromMs), toMs);
    const tbtFromNavMs =
        milestones.navigationStartMs === null ? null : sumOfBlockingTime(acc.mainTasks, Math.max(0, fromMs), toMs);

    const paintingMainMs = catMs('main', 'painting');

    // Point-anchored entities (measures, marks, invalidation and frame instants,
    // animation frames) belong to the window that contains their START. Their
    // duration is never clipped - they are counted as whole entities, not as time.
    const started = (entry: { startUs: number }): boolean => entry.startUs >= winStartUs && entry.startUs <= winEndUs;
    const countStarted = (list: readonly number[]): number =>
        list.filter(ts => ts >= winStartUs && ts <= winEndUs).length;

    const inWindowFrames = scan.animationFrames.filter(started);
    const longFrames = inWindowFrames.filter(af => af.durUs > LONG_TASK_US);

    const grouped = new Map<string, { count: number; totalUs: number; maxUs: number }>();
    for (const measure of scan.measures) {
        if (!started(measure)) continue;
        let group = grouped.get(measure.name);
        if (!group) {
            group = { count: 0, totalUs: 0, maxUs: 0 };
            grouped.set(measure.name, group);
        }
        group.count += 1;
        group.totalUs += measure.durUs;
        if (measure.durUs > group.maxUs) group.maxUs = measure.durUs;
    }
    const utGroups = [...grouped.entries()]
        .map(([name, group]) => ({
            name,
            count: group.count,
            totalMs: round(us2ms(group.totalUs)) ?? 0,
            maxMs: round(us2ms(group.maxUs)) ?? 0,
        }))
        .sort((a, b) => b.totalMs - a.totalMs);
    const reactGroups = utGroups.filter(group => REACT_MEASURE_RE.test(group.name));

    const markGroups = new Map<string, number>();
    for (const entry of scan.marks) {
        if (started(entry)) bump(markGroups, entry.name, 1);
    }

    const profile = foldProfiles(scan.profiles, winStartUs, winEndUs);

    const mainNames = acc.nameStats.get('main') ?? new Map<string, NameStat>();
    const stat = (name: string): NameStat => mainNames.get(name) ?? { count: 0, durUs: 0, selfUs: 0 };
    const selfOf = (name: string): number => us2ms(stat(name).selfUs);

    const metrics: TraceMetrics = {
        windowFromMs: round(fromMs),
        windowToMs: round(toMs),
        windowDurationMs: round(windowMs),

        scriptingSelfMs: round(catMs('main', 'scripting')),
        gcSelfMs: round(catMs('main', '_gc')),
        renderingSelfMs: round(catMs('main', 'rendering')),
        paintingSelfMs: round(paintingMainMs + rasterSelfMs + gpuSelfMs),
        paintingSelfMainThreadMs: round(paintingMainMs),
        rasterSelfMs: round(rasterSelfMs),
        gpuSelfMs: round(gpuSelfMs),
        loadingSelfMs: round(catMs('main', 'loading')),
        taskOverheadSelfMs: round(catMs('main', 'toplevel')),
        otherSelfMs: round(catMs('main', 'other')),
        workerScriptingSelfMs: round(kindTotal(['worker', 'renderer-other'], 'scripting')),

        mainThreadTaskTotalMs: round(mainTaskTotalMs),
        cpuIdleMs: round(Math.max(0, windowMs - mainTaskTotalMs)),
        cpuUtilizationPct: round(windowMs > 0 ? (mainTaskTotalMs / windowMs) * 100 : 0),

        tbtTotalMs: round(tbtTotalMs),
        tbtFromFcpMs: round(tbtFromFcpMs),
        tbtFromNavMs: round(tbtFromNavMs),
        longTaskCount: acc.longTasks.length,
        longTaskTotalMs: round(acc.longTasks.reduce((sum, task) => sum + task.durMs, 0)),
        longestTaskMs: round(acc.longTasks.reduce((max, task) => Math.max(max, task.durMs), 0)),

        layoutCount: acc.layout.count,
        layoutTotalMs: round(us2ms(acc.layout.durUs)),
        forcedLayoutCount: acc.layout.forced,
        forcedLayoutTotalMs: round(us2ms(acc.layout.forcedDurUs)),
        forcedLayoutWithStackCount: acc.layout.forcedWithStack,
        layoutDirtyObjectsTotal: acc.layoutDirtyObjects,
        updateLayoutTreeCount: acc.styleRecalc.count,
        updateLayoutTreeTotalMs: round(us2ms(acc.styleRecalc.durUs)),
        forcedStyleRecalcCount: acc.styleRecalc.forced,
        forcedStyleRecalcTotalMs: round(us2ms(acc.styleRecalc.forcedDurUs)),
        layoutInvalidationCount: countStarted(scan.invalidation.layout),
        styleRecalcInvalidationCount: countStarted(scan.invalidation.style),

        hitTestCount: stat('HitTest').count,
        hitTestMs: round(selfOf('HitTest')),
        prePaintCount: stat('PrePaint').count,
        prePaintMs: round(selfOf('PrePaint')),
        paintCount: stat('Paint').count,
        paintMs: round(selfOf('Paint')),
        paintImageMs: round(selfOf('PaintImage')),
        commitMs: round(selfOf('Commit')),
        layerizeMs: round(selfOf('Layerize')),

        ...milestones,

        userTimingMeasureCount: utGroups.reduce((sum, group) => sum + group.count, 0),
        userTimingTotalMs: round(utGroups.reduce((sum, group) => sum + group.totalMs, 0)),
        userTimingMarkCount: [...markGroups.values()].reduce((sum, count) => sum + count, 0),
        reactMeasureCount: reactGroups.reduce((sum, group) => sum + group.count, 0),
        reactMeasureTotalMs: round(reactGroups.reduce((sum, group) => sum + group.totalMs, 0)),
        reactMeasureMaxMs: round(reactGroups.reduce((max, group) => Math.max(max, group.maxMs), 0)),

        animationFrameCount: inWindowFrames.length,
        longAnimationFrameCount: longFrames.length,
        longAnimationFrameTotalMs: round(longFrames.reduce((sum, af) => sum + us2ms(af.durUs), 0)),
        droppedFrameCount: countStarted(scan.frames.dropped),
        partialDroppedFrameCount: countStarted(scan.frames.partialDropped),
        drawFrameCount: countStarted(scan.frames.drawFrame),
        beginFrameCount: countStarted(scan.frames.beginFrame),

        jsSampledSelfMs: profile.sampledSelfMs,
        jsSampleCount: profile.samples,

        traceEventCount: events.length,
    };

    return {
        file,
        label: opts.label || path.basename(file),
        origin: scan.milestonesUs.navigationStart === null ? 'firstTraceEvent' : 'navigationStart',
        traceStartMs: round(traceStartMs),
        traceEndMs: round(traceEndMs),
        metrics,
        details: {
            threads: threads
                .map(thread => ({
                    thread: thread.threadName || thread.key,
                    kind: thread.kind,
                    events: thread.list.length,
                }))
                .sort((a, b) => b.events - a.events)
                .slice(0, 12),
            longTasks: acc.longTasks
                .toSorted((a, b) => b.durMs - a.durMs)
                .slice(0, opts.top)
                .map(task => ({ startMs: round(task.startMs), durMs: round(task.durMs), children: task.children })),
            topEventNames: [...mainNames.entries()]
                .map(([name, entry]) => ({
                    name,
                    category: categoryOf(name),
                    count: entry.count,
                    selfMs: round(us2ms(entry.selfUs)),
                    totalMs: round(us2ms(entry.durUs)),
                }))
                .sort((a, b) => (b.selfMs ?? 0) - (a.selfMs ?? 0))
                .slice(0, opts.names),
            userTiming: utGroups.slice(0, 20),
            marks: [...markGroups.entries()].map(([name, count]) => ({ name, count })).slice(0, 20),
            topJsFunctions: profile.top,
        },
    };
};

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const num = (value: number | null | undefined): string =>
    value === null || value === undefined ? '-' : value.toFixed(1);
const int = (value: number | null | undefined): string => (value === null || value === undefined ? '-' : String(value));

const renderTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string => {
    const all = [headers, ...rows];
    const widths = headers.map((_, i) => Math.max(...all.map(row => (row[i] ?? '').length)));
    const line = (row: readonly string[]): string =>
        row
            .map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0)))
            .join('  ')
            .trimEnd();

    return [line(headers), widths.map(width => '-'.repeat(width)).join('  '), ...rows.map(line)].join('\n');
};

const renderReport = (result: TraceAnalysis): string => {
    const m = result.metrics;
    const out: string[] = [];

    out.push('');
    out.push(`=== ${result.label} ===`);
    out.push(`file            ${result.file}`);
    out.push(
        `origin          ${result.origin} (t=0); trace spans ${num(result.traceStartMs)} .. ${num(result.traceEndMs)} ms`,
    );
    out.push(`window          ${num(m.windowFromMs)} .. ${num(m.windowToMs)} ms  (${num(m.windowDurationMs)} ms)`);
    out.push(`trace events    ${int(m.traceEventCount)}`);
    out.push('');
    out.push('-- main thread self time --------------------------------------------');
    out.push(
        renderTable(
            ['bucket', 'self ms', 'note'],
            [
                ['scripting', num(m.scriptingSelfMs), `incl. GC ${num(m.gcSelfMs)} ms`],
                ['rendering', num(m.renderingSelfMs), 'Layout + Style + HitTest + PrePaint'],
                ['painting (main)', num(m.paintingSelfMainThreadMs), 'Paint / Commit / Layerize'],
                ['loading', num(m.loadingSelfMs), 'ParseHTML / Resource*'],
                ['task overhead', num(m.taskOverheadSelfMs), 'RunTask self'],
                ['other', num(m.otherSelfMs), 'uncategorised (see event names below)'],
                [
                    '= task total',
                    num(m.mainThreadTaskTotalMs),
                    `${num(m.cpuUtilizationPct)}% of window, idle ${num(m.cpuIdleMs)} ms`,
                ],
            ],
        ),
    );
    out.push('');
    out.push('-- off main thread --------------------------------------------------');
    out.push(
        renderTable(
            ['bucket', 'self ms'],
            [
                ['raster / decode', num(m.rasterSelfMs)],
                ['gpu', num(m.gpuSelfMs)],
                ['worker scripting', num(m.workerScriptingSelfMs)],
                ['painting (all threads)', num(m.paintingSelfMs)],
            ],
        ),
    );
    out.push('');
    out.push('-- blocking ---------------------------------------------------------');
    out.push(
        renderTable(
            ['metric', 'value'],
            [
                ['TBT (whole window)', `${num(m.tbtTotalMs)} ms`],
                ['TBT (FCP .. end)', m.tbtFromFcpMs === null ? '- (no FCP in trace)' : `${num(m.tbtFromFcpMs)} ms`],
                ['TBT (nav .. end)', m.tbtFromNavMs === null ? '-' : `${num(m.tbtFromNavMs)} ms`],
                [
                    'long tasks (> 50 ms)',
                    `${int(m.longTaskCount)}, ${num(m.longTaskTotalMs)} ms total, longest ${num(m.longestTaskMs)} ms`,
                ],
            ],
        ),
    );
    if (result.details.longTasks.length) {
        out.push('');
        out.push(
            renderTable(
                ['#', 'start ms', 'dur ms', 'direct children'],
                result.details.longTasks.map((task, i) => [
                    String(i + 1),
                    num(task.startMs),
                    num(task.durMs),
                    task.children.length
                        ? task.children.map(child => `${child.name} ${num(child.durMs)}`).join(', ')
                        : '-',
                ]),
            ),
        );
    }
    out.push('');
    out.push('-- layout / style ---------------------------------------------------');
    out.push(
        renderTable(
            ['metric', 'count', 'total ms'],
            [
                ['Layout', int(m.layoutCount), num(m.layoutTotalMs)],
                ['  forced sync (inside JS)', int(m.forcedLayoutCount), num(m.forcedLayoutTotalMs)],
                ['  forced with JS stack', int(m.forcedLayoutWithStackCount), '-'],
                ['UpdateLayoutTree', int(m.updateLayoutTreeCount), num(m.updateLayoutTreeTotalMs)],
                ['  forced sync (inside JS)', int(m.forcedStyleRecalcCount), num(m.forcedStyleRecalcTotalMs)],
                ['HitTest', int(m.hitTestCount), num(m.hitTestMs)],
                ['PrePaint', int(m.prePaintCount), num(m.prePaintMs)],
                ['Paint', int(m.paintCount), num(m.paintMs)],
                ['LayoutInvalidationTracking', int(m.layoutInvalidationCount), '-'],
                ['ScheduleStyleRecalculation', int(m.styleRecalcInvalidationCount), '-'],
                ['dirtyObjects (sum)', int(m.layoutDirtyObjectsTotal), '-'],
            ],
        ),
    );
    out.push('');
    out.push('-- milestones -------------------------------------------------------');
    out.push(
        renderTable(
            ['milestone', 'ms'],
            [
                ['navigationStart', num(m.navigationStartMs)],
                ['firstPaint', num(m.firstPaintMs)],
                ['FCP', num(m.fcpMs)],
                ['LCP', num(m.lcpMs)],
                ['DOMContentLoaded', num(m.dclMs)],
                ['load', num(m.loadMs)],
            ],
        ),
    );
    out.push('');
    out.push('-- frames -----------------------------------------------------------');
    out.push(
        renderTable(
            ['metric', 'value'],
            [
                ['animation frames', int(m.animationFrameCount)],
                [
                    'long animation frames (> 50 ms)',
                    `${int(m.longAnimationFrameCount)} (${num(m.longAnimationFrameTotalMs)} ms)`,
                ],
                ['dropped frames', int(m.droppedFrameCount)],
                ['partial dropped frames', int(m.partialDroppedFrameCount)],
                ['drawn frames', int(m.drawFrameCount)],
            ],
        ),
    );
    if (result.details.userTiming.length) {
        out.push('');
        out.push('-- blink.user_timing measures ---------------------------------------');
        out.push(
            renderTable(
                ['name', 'count', 'total ms', 'max ms'],
                result.details.userTiming.map(group => [
                    group.name,
                    int(group.count),
                    num(group.totalMs),
                    num(group.maxMs),
                ]),
            ),
        );
        out.push(
            `react/suite-matching: ${int(m.reactMeasureCount)} measures, ${num(m.reactMeasureTotalMs)} ms total, max ${num(m.reactMeasureMaxMs)} ms`,
        );
    }
    if (result.details.marks.length) {
        out.push('');
        out.push(
            renderTable(
                ['mark', 'count'],
                result.details.marks.map(mark => [mark.name, int(mark.count)]),
            ),
        );
    }
    if (result.details.topJsFunctions.length) {
        out.push('');
        out.push('-- cpu profile (sampled JS self time) -------------------------------');
        out.push(`${int(m.jsSampleCount)} samples in window, ${num(m.jsSampledSelfMs)} ms attributed to JS frames`);
        out.push(
            renderTable(
                ['function', 'self ms', 'source'],
                result.details.topJsFunctions.map(fn => [fn.fn, num(fn.selfMs), fn.url || '-']),
            ),
        );
    }
    out.push('');
    out.push('-- top self time by event name (main thread) ------------------------');
    out.push(
        renderTable(
            ['event', 'category', 'count', 'self ms', 'total ms'],
            result.details.topEventNames.map(entry => [
                entry.name,
                entry.category,
                int(entry.count),
                num(entry.selfMs),
                num(entry.totalMs),
            ]),
        ),
    );
    out.push('');
    out.push('-- threads ----------------------------------------------------------');
    out.push(
        renderTable(
            ['thread', 'kind', 'events'],
            result.details.threads.map(thread => [thread.thread, thread.kind, int(thread.events)]),
        ),
    );
    out.push('');

    return out.join('\n');
};

// ---------------------------------------------------------------------------
// Percentiles / aggregate / compare
// ---------------------------------------------------------------------------

/** Nearest-rank percentile: idx = clamp(ceil(p/100 * n) - 1, 0, n - 1) on ascending values. */
const percentile = (sortedAsc: readonly number[], p: number): number | null => {
    if (!sortedAsc.length) return null;
    const rank = Math.ceil((p / 100) * sortedAsc.length);

    return sortedAsc[Math.min(sortedAsc.length - 1, Math.max(0, rank - 1))] ?? null;
};

interface CollectedSamples {
    keys: string[];
    samples: Map<string, number[]>;
}

const collect = (results: readonly TraceAnalysis[]): CollectedSamples => {
    const keys: string[] = [];
    const seen = new Set<string>();
    const perKey = new Map<string, number[]>();
    for (const result of results) {
        for (const [key, value] of Object.entries(result.metrics)) {
            if (!seen.has(key)) {
                seen.add(key);
                keys.push(key);
                perKey.set(key, []);
            }
            if (typeof value === 'number' && Number.isFinite(value)) perKey.get(key)?.push(value);
        }
    }
    for (const values of perKey.values()) values.sort((a, b) => a - b);

    return { keys, samples: perKey };
};

const renderAggregate = (results: readonly TraceAnalysis[], p: number): string => {
    const { keys, samples } = collect(results);
    const rows = keys.map(key => {
        const values = samples.get(key) ?? [];

        return [
            key,
            String(values.length),
            num(percentile(values, 50)),
            num(percentile(values, p)),
            num(values[0] ?? null),
            num(values.at(-1) ?? null),
        ];
    });

    return [
        '',
        `=== aggregate over ${results.length} trace(s) - p${p} is nearest-rank, no interpolation ===`,
        ...results.map((result, i) => `  [${i + 1}] ${result.label}  (${result.file})`),
        '',
        renderTable(['metric', 'n', 'p50', `p${p}`, 'min', 'max'], rows),
        '',
    ].join('\n');
};

interface CompareGroup {
    pattern: string;
    results: TraceAnalysis[];
}

const renderCompare = (groupA: CompareGroup, groupB: CompareGroup, p: number): string => {
    const a = collect(groupA.results);
    const b = collect(groupB.results);
    const keys = [...new Set([...a.keys, ...b.keys])];
    const rows = keys.map(key => {
        const av = a.samples.get(key) ?? [];
        const bv = b.samples.get(key) ?? [];
        const ap = percentile(av, p);
        const bp = percentile(bv, p);
        const delta = ap === null || bp === null ? null : ap === 0 ? (bp === 0 ? 0 : null) : ((bp - ap) / ap) * 100;

        return [
            key,
            num(percentile(av, 50)),
            num(ap),
            num(percentile(bv, 50)),
            num(bp),
            delta === null ? '-' : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}%`,
        ];
    });

    return [
        '',
        `=== compare A(${groupA.results.length} traces) vs B(${groupB.results.length} traces) - nearest-rank p50/p${p}, delta = (B-A)/A on p${p} ===`,
        `  A = ${groupA.pattern}`,
        `  B = ${groupB.pattern}`,
        '',
        renderTable(['metric', 'A p50', `A p${p}`, 'B p50', `B p${p}`, `delta p${p}`], rows),
        '',
    ].join('\n');
};

// ---------------------------------------------------------------------------
// Tiny glob (no deps): supports *, ?, ** across path segments
// ---------------------------------------------------------------------------

const isTraceFile = (file: string): boolean => /\.json(\.gz)?$/i.test(file);

const walkDir = (dir: string, out: string[], depth = 0): string[] => {
    if (depth > 8) return out;
    let entries: fs.Dirent[] = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full, out, depth + 1);
        else out.push(full);
    }

    return out;
};

const globToRe = (pattern: string): RegExp => {
    let source = '';
    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i] ?? '';
        if (char === '*') {
            if (pattern[i + 1] === '*') {
                source += '.*';
                i += 1;
                if (pattern[i + 1] === '/') i += 1;
            } else source += '[^/]*';
        } else if (char === '?') source += '[^/]';
        else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }

    return new RegExp(`^${source}$`);
};

const expand = (pattern: string): string[] => {
    if (!/[*?]/.test(pattern)) {
        if (fs.existsSync(pattern) && fs.statSync(pattern).isDirectory()) {
            return walkDir(pattern, []).filter(isTraceFile).sort();
        }

        return [pattern];
    }
    const abs = path.resolve(pattern);
    const base = abs.slice(0, abs.search(/[*?]/)).replace(/[^/]*$/, '') || '/';
    const re = globToRe(abs);

    return walkDir(base, [])
        .filter(file => re.test(file))
        .sort();
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `analyze-trace.ts - hard numbers out of raw Chrome DevTools traces

  node analyze-trace.ts <trace-file...> [--json] [--from=<ms>] [--to=<ms>] [--label=<name>]
                                        [--top=<n>] [--names=<n>]
  node analyze-trace.ts --aggregate [--p=75] [--json] <trace-file...>
  node analyze-trace.ts --compare '<a-glob>' '<b-glob>' [--p=75] [--json]

  --from/--to   window in ms, relative to navigationStart (or first trace event)
  --p           percentile for --aggregate/--compare (nearest-rank, default 75)
  --top         number of long tasks to list (default 10)
  --names       number of event names to list (default 12)
  --json        machine-readable output

  Quote globs so the shell does not expand them. Accepts .json and .json.gz.`;

const parseArgs = (argv: readonly string[]): CliOptions => {
    let compareMode = false;
    const opts: CliOptions = {
        files: [],
        json: false,
        from: null,
        to: null,
        label: null,
        top: 10,
        names: 12,
        aggregate: false,
        compare: null,
        p: 75,
        help: false,
    };
    const rest: string[] = [];
    for (const arg of argv) {
        if (arg === '--json') opts.json = true;
        else if (arg === '--aggregate') opts.aggregate = true;
        else if (arg === '--compare') compareMode = true;
        else if (arg === '-h' || arg === '--help') opts.help = true;
        else if (arg.startsWith('--from=')) opts.from = Number(arg.slice(7));
        else if (arg.startsWith('--to=')) opts.to = Number(arg.slice(5));
        else if (arg.startsWith('--label=')) opts.label = arg.slice(8);
        else if (arg.startsWith('--top=')) opts.top = Number(arg.slice(6));
        else if (arg.startsWith('--names=')) opts.names = Number(arg.slice(8));
        else if (arg.startsWith('--p=')) opts.p = Number(arg.slice(4));
        else if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
        else rest.push(arg);
    }
    const numericFlags: readonly (readonly [string, number | null])[] = [
        ['--from', opts.from],
        ['--to', opts.to],
        ['--p', opts.p],
        ['--top', opts.top],
        ['--names', opts.names],
    ];
    for (const [flag, value] of numericFlags) {
        if (value !== null && !Number.isFinite(value)) throw new Error(`${flag} needs a number`);
    }
    if (compareMode) {
        const [a, b] = rest;
        if (rest.length !== 2 || !a || !b) throw new Error('--compare needs exactly two globs');
        opts.compare = [a, b];
    } else opts.files = rest;

    return opts;
};

const main = (): void => {
    let opts: CliOptions;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        process.stderr.write(`${errorMessage(err)}\n\n${USAGE}\n`);
        process.exit(2);
    }
    if (opts.help || (!opts.compare && !opts.files.length)) {
        process.stdout.write(`${USAGE}\n`);
        process.exit(opts.help ? 0 : 2);
    }

    const run = (file: string): TraceAnalysis | null => {
        try {
            return analyze(file, opts);
        } catch (err) {
            process.stderr.write(`error: ${file}: ${errorMessage(err)}\n`);

            return null;
        }
    };

    if (opts.compare) {
        const buildGroup = (pattern: string): CompareGroup => {
            const files = expand(pattern);
            if (!files.length) process.stderr.write(`warning: no files matched ${pattern}\n`);

            return { pattern, results: files.map(run).filter((r): r is TraceAnalysis => r !== null) };
        };
        const groupA = buildGroup(opts.compare[0]);
        const groupB = buildGroup(opts.compare[1]);
        if (!groupA.results.length || !groupB.results.length) {
            process.stderr.write('error: --compare needs at least one parsable trace per side\n');
            process.exit(1);
        }
        if (opts.json) {
            const toJson = (group: CompareGroup): Record<string, unknown> => {
                const collected = collect(group.results);

                return {
                    pattern: group.pattern,
                    files: group.results.map(result => result.file),
                    p50: Object.fromEntries(
                        collected.keys.map(key => [key, percentile(collected.samples.get(key) ?? [], 50)]),
                    ),
                    [`p${opts.p}`]: Object.fromEntries(
                        collected.keys.map(key => [key, percentile(collected.samples.get(key) ?? [], opts.p)]),
                    ),
                };
            };
            process.stdout.write(
                `${JSON.stringify({ mode: 'compare', p: opts.p, a: toJson(groupA), b: toJson(groupB) }, null, 2)}\n`,
            );
        } else {
            process.stdout.write(renderCompare(groupA, groupB, opts.p));
        }

        return;
    }

    const files = opts.files.flatMap(file => (/[*?]/.test(file) ? expand(file) : [file]));
    const results = files.map(run).filter((r): r is TraceAnalysis => r !== null);
    if (!results.length) process.exit(1);

    if (opts.aggregate) {
        if (opts.json) {
            const collected = collect(results);
            const pick = (p: number): Record<string, number | null> =>
                Object.fromEntries(collected.keys.map(key => [key, percentile(collected.samples.get(key) ?? [], p)]));
            process.stdout.write(
                `${JSON.stringify(
                    {
                        mode: 'aggregate',
                        p: opts.p,
                        files: results.map(result => result.file),
                        n: Object.fromEntries(
                            collected.keys.map(key => [key, (collected.samples.get(key) ?? []).length]),
                        ),
                        p50: pick(50),
                        [`p${opts.p}`]: pick(opts.p),
                        min: Object.fromEntries(
                            collected.keys.map(key => {
                                const values = collected.samples.get(key) ?? [];

                                return [key, values[0] ?? null];
                            }),
                        ),
                        max: Object.fromEntries(
                            collected.keys.map(key => {
                                const values = collected.samples.get(key) ?? [];

                                return [key, values.at(-1) ?? null];
                            }),
                        ),
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(renderAggregate(results, opts.p));
        }

        return;
    }

    if (opts.json) {
        process.stdout.write(`${JSON.stringify(results.length === 1 ? results[0] : results, null, 2)}\n`);

        return;
    }
    for (const result of results) process.stdout.write(renderReport(result));
};

if (import.meta.main) main();
