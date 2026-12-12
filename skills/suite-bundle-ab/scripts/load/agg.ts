/**
 * Aggregate the loading sessions: per session the median over its boots (injected and timed-out
 * boots left out), per side the median of session medians, Δ B−A, the separation (every session
 * median of one side beyond every one of the other) and the permutation p over session medians.
 * A direction is called only when the sessions separate fully and p ≤ 0.1 (4 v 4 separated is
 * p 0.029; 2 v 2 can never be called). The control pass reports how much of the injected delay
 * each side's time to page absorbed. Web and desktop passes (boot-desktop.ts, meta.platform)
 * get a section each: desktop times count from the spawn of the Electron process and split into
 * the main process, the renderer spawn and the renderer boot. Each section also reports Suite's
 * lifecycle marks (suite:init, suite:ready, suite:interactive) when a build sets them, checks the
 * measures PR 35672 adds, and gives the steps as Sentry times them.
 *
 *   node agg.ts --out <dir>     → <out>/load/summary.json, <out>/load/report.md (also printed)
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { readJsonFile } from '../../../../shared/parse.ts';
import {
    type CommitProof,
    type Platform,
    type SessionIteration,
    type SessionRecord,
    SessionRecordSchema,
    type SessionSpec,
    type SideKey,
    SideKeySchema,
} from '../schemas.ts';
import { type Separation, cli, loadDir, rig } from './lib.ts';

const AggArgsSchema = z.object({ out: z.string() });
const a = cli({ out: { required: true } }, AggArgsSchema, 'node agg.ts --out <dir>');
const LOAD = loadDir(a.out);
const SESSIONS = path.join(LOAD, 'sessions');
const { median, permutationP, separated, called, LANDED_PCT } = rig;

interface SessionEntry {
    pass: string;
    n: number;
    side: SideKey;
    rec: SessionRecord;
}

const byPass = new Map<string, SessionEntry[]>();
for (const f of fs.readdirSync(SESSIONS).filter(x => /^[a-z0-9_]+-\d+-[AB]\.json$/.test(x))) {
    const [pass, nStr, sideStr] = f.replace('.json', '').split('-');
    const parsedSide = SideKeySchema.safeParse(sideStr);
    if (!pass || !nStr || !parsedSide.success) continue;
    const rec = readJsonFile(SessionRecordSchema, path.join(SESSIONS, f));
    if (!rec.complete) continue;
    const list = byPass.get(pass) ?? [];
    list.push({ pass, n: Number(nStr), side: parsedSide.data, rec });
    byPass.set(pass, list);
}
if (!byPass.size) throw new Error(`no complete sessions in ${SESSIONS}`);

const WEB_METRICS = [
    'timeToPageMs',
    'timeToPageFrameMs',
    'loadingEndMs',
    'pageAfterLoadingMs',
    'chunkStartMs',
    'chunkEndMs',
    'chunkStartVsLoadingEndMs',
    'chunkEndVsLoadingEndMs',
    'bundleLoaderMs',
    'bundleLoaderVisibleMs',
    'longTaskMsBeforeLoadingEnd',
    'fcpMs',
    'calibMs',
    'heapMiB',
    'bytesBeforePage',
    'jsBytesBeforePage',
    'jsDecodedBeforePage',
    'requestsBeforePage',
    'bytesTotal',
] as const;

// desktop: every time is ms since the spawn of the Electron process (boot-desktop.ts)
const DESKTOP_METRICS = [
    'timeToPageMs',
    'timeToPageFrameMs',
    'mainStartMs',
    'readyMs',
    'windowMs',
    'navigationMs',
    'dclMs',
    'fcpMs',
    'loadingStartMs',
    'loadingEndMs',
    'navToPageMs',
    'navToLoadingEndMs',
    'pageAfterLoadingMs',
    'windowToNavMs',
    'navToDclMs',
    'dclToLoadingEndMs',
    'mainToWindowMs',
    'longTaskMsBeforeLoadingEnd',
    'mainCpuMs',
    'rendererCpuMs',
    'gpuCpuMs',
    'utilityCpuMs',
    'calibMs',
    'heapMiB',
    'exitMs',
] as const;

/**
 * Suite's lifecycle marks, in each platform's base (web: ms from the navigation start, desktop: ms from the spawn),
 * the phases between them, and the step as Sentry times it: PR 35672 adds a measure per mark from the time origin,
 * and Sentry starts that span at the navigation's requestStart.
 */
const MARKS = {
    suiteInitMs: 'suite:init',
    suiteReadyMs: 'suite:ready',
    suiteInteractiveMs: 'suite:interactive',
} as const;

const LIFECYCLE_METRICS = [
    'suiteInitMs',
    'suiteReadyMs',
    'suiteInteractiveMs',
    'dclToSuiteInitMs',
    'suiteInitToReadyMs',
    'suiteReadyToInteractiveMs',
    'suiteInteractiveVsLoadingEndMs',
    'sentryInitMs',
    'sentryReadyMs',
    'sentryInteractiveMs',
] as const;

type MetricKey = (typeof WEB_METRICS)[number] | (typeof DESKTOP_METRICS)[number] | (typeof LIFECYCLE_METRICS)[number];

const mapMetrics = <V>(fn: (m: MetricKey) => V): Record<MetricKey, V> => ({
    timeToPageMs: fn('timeToPageMs'),
    timeToPageFrameMs: fn('timeToPageFrameMs'),
    loadingEndMs: fn('loadingEndMs'),
    pageAfterLoadingMs: fn('pageAfterLoadingMs'),
    chunkStartMs: fn('chunkStartMs'),
    chunkEndMs: fn('chunkEndMs'),
    chunkStartVsLoadingEndMs: fn('chunkStartVsLoadingEndMs'),
    chunkEndVsLoadingEndMs: fn('chunkEndVsLoadingEndMs'),
    bundleLoaderMs: fn('bundleLoaderMs'),
    bundleLoaderVisibleMs: fn('bundleLoaderVisibleMs'),
    longTaskMsBeforeLoadingEnd: fn('longTaskMsBeforeLoadingEnd'),
    fcpMs: fn('fcpMs'),
    calibMs: fn('calibMs'),
    heapMiB: fn('heapMiB'),
    bytesBeforePage: fn('bytesBeforePage'),
    jsBytesBeforePage: fn('jsBytesBeforePage'),
    jsDecodedBeforePage: fn('jsDecodedBeforePage'),
    requestsBeforePage: fn('requestsBeforePage'),
    bytesTotal: fn('bytesTotal'),
    mainStartMs: fn('mainStartMs'),
    readyMs: fn('readyMs'),
    windowMs: fn('windowMs'),
    navigationMs: fn('navigationMs'),
    dclMs: fn('dclMs'),
    loadingStartMs: fn('loadingStartMs'),
    navToPageMs: fn('navToPageMs'),
    navToLoadingEndMs: fn('navToLoadingEndMs'),
    windowToNavMs: fn('windowToNavMs'),
    navToDclMs: fn('navToDclMs'),
    dclToLoadingEndMs: fn('dclToLoadingEndMs'),
    mainToWindowMs: fn('mainToWindowMs'),
    mainCpuMs: fn('mainCpuMs'),
    rendererCpuMs: fn('rendererCpuMs'),
    gpuCpuMs: fn('gpuCpuMs'),
    utilityCpuMs: fn('utilityCpuMs'),
    exitMs: fn('exitMs'),
    suiteInitMs: fn('suiteInitMs'),
    suiteReadyMs: fn('suiteReadyMs'),
    suiteInteractiveMs: fn('suiteInteractiveMs'),
    dclToSuiteInitMs: fn('dclToSuiteInitMs'),
    suiteInitToReadyMs: fn('suiteInitToReadyMs'),
    suiteReadyToInteractiveMs: fn('suiteReadyToInteractiveMs'),
    suiteInteractiveVsLoadingEndMs: fn('suiteInteractiveVsLoadingEndMs'),
    sentryInitMs: fn('sentryInitMs'),
    sentryReadyMs: fn('sentryReadyMs'),
    sentryInteractiveMs: fn('sentryInteractiveMs'),
});

const num = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const diff = (x: number | null | undefined, y: number | null | undefined): number | null => {
    const nx = num(x);
    const ny = num(y);

    return nx !== null && ny !== null ? ny - nx : null;
};

interface EnrichedIteration {
    raw: SessionIteration;
    metrics: Record<MetricKey, number | null>;
    marked: boolean;
    measured: number;
    measureOffMs: number | null;
}

const enrich = (it: SessionIteration, platform: Platform): EnrichedIteration => {
    const marks = it.marks ?? {};
    const suiteInitMs = num(marks[MARKS.suiteInitMs]);
    const suiteReadyMs = num(marks[MARKS.suiteReadyMs]);
    const suiteInteractiveMs = num(marks[MARKS.suiteInteractiveMs]);
    // Sentry sees the renderer's own clock: from its navigation's requestStart
    const origin = platform === 'desktop' ? num(it.navigationMs) : 0;
    const reqStart = num(it.requestStartMs);
    const sentry = (v: number | null): number | null =>
        v === null || origin === null || reqStart === null ? null : v - origin - reqStart;
    const isDesktop = platform === 'desktop';
    const metrics: Record<MetricKey, number | null> = {
        timeToPageMs: num(it.timeToPageMs),
        timeToPageFrameMs: num(it.timeToPageFrameMs),
        loadingEndMs: num(it.loadingEndMs),
        pageAfterLoadingMs: num(it.pageAfterLoadingMs),
        chunkStartMs: num(it.chunkStartMs),
        chunkEndMs: num(it.chunkEndMs),
        chunkStartVsLoadingEndMs: num(it.chunkStartVsLoadingEndMs),
        chunkEndVsLoadingEndMs: num(it.chunkEndVsLoadingEndMs),
        bundleLoaderMs: num(it.bundleLoaderMs),
        bundleLoaderVisibleMs: num(it.bundleLoaderVisibleMs),
        longTaskMsBeforeLoadingEnd: num(it.longTaskMsBeforeLoadingEnd),
        fcpMs: num(it.fcpMs),
        calibMs: num(it.calibMs),
        heapMiB: num(it.heapMiB),
        bytesBeforePage: num(it.bytesBeforePage),
        jsBytesBeforePage: num(it.jsBytesBeforePage),
        jsDecodedBeforePage: num(it.jsDecodedBeforePage),
        requestsBeforePage: num(it.requestsBeforePage),
        bytesTotal: num(it.bytesTotal),
        mainStartMs: num(it.mainStartMs),
        readyMs: num(it.readyMs),
        windowMs: num(it.windowMs),
        navigationMs: num(it.navigationMs),
        dclMs: num(it.dclMs),
        loadingStartMs: num(it.loadingStartMs),
        navToPageMs: num(it.navToPageMs),
        navToLoadingEndMs: num(it.navToLoadingEndMs),
        // phases between the desktop milestones, per launch
        windowToNavMs: isDesktop ? diff(it.windowMs, it.navigationMs) : null,
        navToDclMs: isDesktop ? diff(it.navigationMs, it.dclMs) : null,
        dclToLoadingEndMs: isDesktop ? diff(it.dclMs, it.loadingEndMs) : null,
        mainToWindowMs: isDesktop ? diff(it.mainStartMs, it.windowMs) : null,
        mainCpuMs: num(it.mainCpuMs),
        rendererCpuMs: num(it.rendererCpuMs),
        gpuCpuMs: num(it.gpuCpuMs),
        utilityCpuMs: num(it.utilityCpuMs),
        exitMs: num(it.exitMs),
        suiteInitMs,
        suiteReadyMs,
        suiteInteractiveMs,
        dclToSuiteInitMs: diff(it.dclMs, suiteInitMs),
        suiteInitToReadyMs: diff(suiteInitMs, suiteReadyMs),
        suiteReadyToInteractiveMs: diff(suiteReadyMs, suiteInteractiveMs),
        suiteInteractiveVsLoadingEndMs: diff(it.loadingEndMs, suiteInteractiveMs),
        sentryInitMs: sentry(suiteInitMs),
        sentryReadyMs: sentry(suiteReadyMs),
        sentryInteractiveMs: sentry(suiteInteractiveMs),
    };
    const marked = Object.values(MARKS).every(n => num(marks[n]) !== null);
    // each measure must run from the time origin to its mark (a measure without a mark counts as off)
    const measures = Object.entries(it.measures ?? {});
    const measured = measures.length;
    const measureOffMs = measured
        ? Math.max(
              ...measures.map(([n, x]) => {
                  const markVal = num(marks[n]);
                  const startVal = num(x.start);
                  const endVal = num(x.end);

                  return markVal === null || origin === null || startVal === null || endVal === null
                      ? Infinity
                      : Math.max(Math.abs(endVal - markVal), Math.abs(startVal - origin));
              }),
          )
        : null;

    return { raw: it, metrics, marked, measured, measureOffMs };
};

const med = (xs: readonly (number | null)[]): number | null => {
    const x = xs.filter((v): v is number => v !== null);

    return x.length ? median(x) : null;
};
const ok = (it: EnrichedIteration): boolean => !it.raw.timedOut;

interface ControlInj {
    timeToPageMs: number | null;
    bundleLoaderMs: number | null;
    bundleLoaderVisibleMs: number | null;
    suiteInteractiveMs: number | null;
}

interface AggSessionBase {
    n: number;
    boots: number;
    power: string | undefined;
    commit: CommitProof | null | undefined;
    bundleShown: number;
    bundleVisible: number;
    plainBoots: number;
    marked: number;
    measured: number;
    measuresPerBoot: number[];
    measureOffMs: number;
    requestStartMs: number | null;
    timedOut: number;
    testids: string[];
    // desktop-only
    initScriptMissed?: number;
    leftovers?: number;
    errors?: string[];
    transports?: string[];
    devices?: string[];
    lifecycle?: string[];
    transport?: string | null | undefined;
    injectedServed?: number[];
    // web-only
    wrongPath?: number;
    chunkMissing?: number;
    pageChunkRequestsMax?: number;
    jsCacheRatio?: number | null;
    failedRequests?: number | null;
    failedHosts?: string[];
    // control-only
    inj?: ControlInj;
    injBoots?: number;
    injBundleShown?: number;
    landingPct?: number | null;
    landingInteractivePct?: number | null;
}

type AggSession = AggSessionBase & Record<MetricKey, number | null>;

interface MetricComparison {
    A: number | null;
    B: number | null;
    delta: number | null;
    pct: number | null;
    sep: Separation | null;
    p: number | null;
    called: boolean;
    nA: number;
    nB: number;
    a: number[];
    b: number[];
}

interface ControlSide {
    landingPct: number | null;
    landed: boolean;
    landingInteractivePct: number | null;
    injBoots: number;
    injBundleShown: number;
    injBundleVisibleMs: number | null;
}

interface ControlSummary {
    A: ControlSide;
    B: ControlSide;
    valid: boolean;
}

interface PassSummary {
    pass: string;
    platform: Platform;
    meta: {
        case: string;
        route: string;
        rate: number;
        k: number;
        inject: number;
        injectFile: string | null;
        profile: string;
        origin: string | null;
        transport: string | null;
        electron: string | null;
        spec: SessionSpec;
        A: { label: string; sha: string } | null;
        B: { label: string; sha: string } | null;
    };
    sessions: Record<SideKey, AggSession[]>;
    metrics: Record<MetricKey, MetricComparison>;
    control: ControlSummary | null;
}

const SIDES: readonly SideKey[] = ['A', 'B'];
const summary: Record<string, PassSummary> = {};
const passMap = new Map<string, PassSummary>();

for (const [pass, sessions] of byPass) {
    const first = sessions[0];
    if (!first) continue;
    const meta = first.rec.meta;
    const platform: Platform = meta.platform ?? 'web';
    const isCtl = sessions.some(s => s.rec.meta.inject > 0);
    const sessionsBySide: Record<SideKey, AggSession[]> = { A: [], B: [] };
    const sideMeta: Record<SideKey, { label: string; sha: string } | null> = { A: null, B: null };

    for (const side of SIDES) {
        const ss = sessions.filter(s => s.side === side).sort((x, y) => x.n - y.n);
        const firstSide = ss[0];
        if (firstSide) sideMeta[side] = { label: firstSide.rec.meta.label, sha: firstSide.rec.meta.sha };
        sessionsBySide[side] = ss.map((s): AggSession => {
            const its = s.rec.iterations.map(it => enrich(it, platform));
            const plain = its.filter(it => !it.raw.injected && ok(it));
            const metricValues = mapMetrics(m => med(plain.map(it => it.metrics[m])));
            const base: AggSessionBase = {
                n: s.n,
                boots: its.length,
                power: s.rec.meta.power?.source,
                commit: s.rec.meta.commitInBundle,
                bundleShown: plain.filter(it => Boolean(it.raw.bundleLoaderShown)).length,
                bundleVisible: plain.filter(it => (it.raw.bundleLoaderVisibleMs ?? 0) > 0).length,
                plainBoots: plain.length,
                marked: plain.filter(it => it.marked).length,
                measured: plain.filter(it => it.measured > 0).length,
                measuresPerBoot: [...new Set(plain.filter(it => it.measured > 0).map(it => it.measured))],
                measureOffMs: Math.max(0, ...plain.filter(it => it.measured > 0).map(it => it.measureOffMs ?? 0)),
                requestStartMs: med(plain.map(it => num(it.raw.requestStartMs))),
                timedOut: its.filter(it => Boolean(it.raw.timedOut)).length,
                testids: [...new Set(its.map(it => it.raw.contentTestid).filter((t): t is string => Boolean(t)))],
            };
            if (platform === 'desktop') {
                base.initScriptMissed = its.filter(it => Boolean(it.raw.initScriptMissed)).length;
                base.leftovers = its.reduce((x, it) => x + (it.raw.leftovers ?? 0), 0);
                base.errors = [...new Set(its.flatMap(it => it.raw.errors ?? []))];
                base.transports = [
                    ...new Set(its.map(it => (it.raw.store?.transports ?? []).map(t => t.type ?? '').join('+') || '–')),
                ];
                base.devices = [
                    ...new Set(
                        its.map(it =>
                            it.raw.store
                                ? `${String(it.raw.store.connected ?? '?')}/${String(it.raw.store.devices ?? '?')}`
                                : '?',
                        ),
                    ),
                ];
                base.lifecycle = [...new Set(its.map(it => it.raw.store?.lifecycle ?? '?'))];
                base.transport = s.rec.meta.transport;
                base.injectedServed = its.filter(it => Boolean(it.raw.injected)).map(it => it.raw.injectedServed ?? 0);
            } else {
                base.wrongPath = its.filter(it => it.raw.path !== s.rec.meta.route).length;
                base.chunkMissing = its.filter(it => (it.raw.chunkStartMs ?? null) === null).length;
                base.pageChunkRequestsMax = Math.max(0, ...its.map(it => it.raw.pageChunkRequests ?? 0));
                base.jsCacheRatio = med(
                    its.map(it => (it.raw.jsRequests ? (it.raw.jsFromCache ?? 0) / it.raw.jsRequests : null)),
                );
                // null: a session recorded before boots counted failed requests
                base.failedRequests = med(its.map(it => num(it.raw.failedRequests)));
                base.failedHosts = [...new Set(its.flatMap(it => Object.keys(it.raw.failedByHost ?? {})))];
            }
            if (isCtl) {
                const inj = its.filter(it => Boolean(it.raw.injected) && ok(it));
                const injObj: ControlInj = {
                    timeToPageMs: med(inj.map(it => it.metrics.timeToPageMs)),
                    bundleLoaderMs: med(inj.map(it => it.metrics.bundleLoaderMs)),
                    bundleLoaderVisibleMs: med(inj.map(it => it.metrics.bundleLoaderVisibleMs)),
                    suiteInteractiveMs: med(inj.map(it => it.metrics.suiteInteractiveMs)),
                };
                base.inj = injObj;
                base.injBoots = inj.length;
                base.injBundleShown = inj.filter(it => Boolean(it.raw.bundleLoaderShown)).length;
                const landing = (m: 'timeToPageMs' | 'suiteInteractiveMs'): number | null => {
                    const iv = injObj[m];
                    const pv = metricValues[m];

                    return iv !== null && pv !== null ? ((iv - pv) / s.rec.meta.inject) * 100 : null;
                };
                base.landingPct = landing('timeToPageMs');
                base.landingInteractivePct = landing('suiteInteractiveMs');
            }

            return { ...base, ...metricValues };
        });
    }

    const metrics = mapMetrics((m): MetricComparison => {
        const av = sessionsBySide.A.map(s => s[m]).filter((v): v is number => v !== null);
        const bv = sessionsBySide.B.map(s => s[m]).filter((v): v is number => v !== null);
        const A = av.length ? median(av) : null;
        const B = bv.length ? median(bv) : null;
        const sep = separated(av, bv);
        const p = av.length >= 2 && bv.length >= 2 ? permutationP(av, bv) : null;

        return {
            A,
            B,
            delta: A !== null && B !== null ? B - A : null,
            pct: A !== null && A !== 0 && B !== null ? ((B - A) / Math.abs(A)) * 100 : null,
            sep,
            p,
            called: called({ separated: sep, p }),
            nA: av.length,
            nB: bv.length,
            a: av,
            b: bv,
        };
    });

    let control: ControlSummary | null = null;
    if (isCtl) {
        const buildControlSide = (side: SideKey): ControlSide => {
            const ss = sessionsBySide[side];
            const landingPct = med(ss.map(s => s.landingPct ?? null));

            return {
                landingPct,
                landed: landingPct !== null && landingPct >= LANDED_PCT[0] && landingPct <= LANDED_PCT[1],
                landingInteractivePct: med(ss.map(s => s.landingInteractivePct ?? null)),
                injBoots: ss.reduce((x, s) => x + (s.injBoots ?? 0), 0),
                injBundleShown: ss.reduce((x, s) => x + (s.injBundleShown ?? 0), 0),
                injBundleVisibleMs: med(ss.map(s => s.inj?.bundleLoaderVisibleMs ?? null)),
            };
        };
        const cA = buildControlSide('A');
        const cB = buildControlSide('B');
        control = { A: cA, B: cB, valid: cA.landed || cB.landed };
    }

    const res: PassSummary = {
        pass,
        platform,
        meta: {
            case: meta.case,
            route: meta.route,
            rate: meta.rate,
            k: meta.k,
            inject: meta.inject,
            injectFile: meta.injectFile ?? null,
            profile: path.basename(meta.profile),
            origin: meta.origin ?? null,
            transport: meta.transport ?? null,
            electron:
                SIDES.map(x => sessions.find(s => s.side === x)?.rec.meta.electron)
                    .filter((e): e is string => Boolean(e))
                    .join(' → ') || null,
            spec: meta.spec,
            A: sideMeta.A,
            B: sideMeta.B,
        },
        sessions: sessionsBySide,
        metrics,
        control,
    };
    summary[pass] = res;
    passMap.set(pass, res);
}
fs.writeFileSync(path.join(LOAD, 'summary.json'), JSON.stringify(summary, null, 1));

// ------------------------------------------------------------------ report
// rounded before the sign, so −0.3 reads 0 (ms) and ±0 (sms)
const ms = (v: number | null | undefined): string =>
    v === null || v === undefined
        ? '–'
        : `${Math.round(v) < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
const sms = (v: number | null | undefined): string =>
    v === null || v === undefined
        ? '–'
        : `${Math.round(v) > 0 ? '+' : Math.round(v) < 0 ? '−' : '±'}${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
const kb = (v: number | null | undefined): string =>
    v === null || v === undefined ? '–' : `${(v / 1024).toFixed(0)} KB`;
const verdict = (m: MetricComparison, lowerIsBetter = true): string => {
    if (m.sep === null) return `no call (${m.nA} v ${m.nB} sessions)`;
    if (!m.called) return `no call (${m.sep}${m.p !== null ? `, p ${m.p.toFixed(3)}` : ''})`;
    const better = (m.sep === 'B lower') === lowerIsBetter;

    return `**B ${better ? 'better' : 'worse'}** (${m.nA} v ${m.nB} separate, p ${m.p !== null ? m.p.toFixed(3) : '–'})`;
};
const shown = (r: PassSummary, side: SideKey): string => {
    const ss = r.sessions[side];
    const n = ss.reduce((x, s) => x + s.bundleShown, 0);
    const of = ss.reduce((x, s) => x + s.plainBoots, 0);

    return `${n}/${of}${n ? `, ${ms(r.metrics.bundleLoaderMs[side])} ms` : ''}`;
};
const ORDER = ['cold', 'thr', 'warm', 'cold4x', 'connect', 'dcold', 'dwarm'];
const isControl = (x: string): boolean => x === 'ctl' || x === 'dctl';
const orderedPasses: PassSummary[] = [...passMap.values()].sort((rx, ry) => {
    const x = rx.pass;
    const y = ry.pass;
    const ix = ORDER.indexOf(x) < 0 ? (isControl(x) ? 99 : 50) : ORDER.indexOf(x);
    const iy = ORDER.indexOf(y) < 0 ? (isControl(y) ? 99 : 50) : ORDER.indexOf(y);

    return ix - iy || x.localeCompare(y);
});
const webPasses = orderedPasses.filter(r => r.platform !== 'desktop');
const desktopPasses = orderedPasses.filter(r => r.platform === 'desktop');
const CASES: Record<string, string> = {
    cold: 'cold cache',
    throttled: 'cold cache, Fast 4G',
    warm: 'warm cache (3rd visit)',
};
const DESKTOP_CASES: Record<string, string> = { cold: 'cold launch', warm: 'warm launch (3rd)' };
const label = (r: PassSummary): string =>
    r.platform === 'desktop'
        ? `${r.pass}: ${DESKTOP_CASES[r.meta.case] ?? r.meta.case}${r.meta.rate !== 1 ? `, renderer ${r.meta.rate}x CPU` : ''}${r.meta.inject ? `, +${r.meta.inject} ms on ${r.meta.injectFile ?? 'the entry chunk'}` : ''}${r.meta.profile !== 'desktop-wallet' ? `, profile ${r.meta.profile}` : ''}`
        : `${r.pass}: ${CASES[r.meta.case] ?? r.meta.case}, ${r.meta.rate}x CPU, ${r.meta.route}` +
          `${r.meta.inject ? `, +${r.meta.inject} ms on the page chunk` : ''}${r.meta.profile !== 'wallet' ? `, profile ${r.meta.profile}` : ''}` +
          `${/emulator/.test(r.meta.transport ?? '') ? ', emulator connected through the Bridge' : ''}`;

const L: string[] = [];
const metricTable = (r: PassSummary, keys: readonly MetricKey[]): void => {
    L.push('');
    L.push('| metric | A | B | Δ | sessions |');
    L.push('|---|---|---|---|---|');
    for (const k of keys) {
        const x = r.metrics[k];
        if (x.A === null && x.B === null) continue;
        const isBytes = /bytes/i.test(k) && k !== 'requestsBeforePage';
        L.push(
            `| ${k} | ${isBytes ? kb(x.A) : ms(x.A)} | ${isBytes ? kb(x.B) : ms(x.B)} | ${isBytes ? (x.delta === null ? '–' : `${x.delta >= 0 ? '+' : '−'}${(Math.abs(x.delta) / 1024).toFixed(1)} KB`) : sms(x.delta)} | ${x.sep ?? '–'}${x.p !== null ? `, p ${x.p.toFixed(3)}` : ''} |`,
        );
    }
};
const interactiveLanding = (c: ControlSummary): string =>
    c.A.landingInteractivePct === null && c.B.landingInteractivePct === null
        ? ''
        : ` · suite:interactive absorbs A ${ms(c.A.landingInteractivePct)} %, B ${ms(c.B.landingInteractivePct)} %`;
const controlLine = (c: ControlSummary, what: string): string =>
    `**Positive control** (${what}): A absorbs ${ms(c.A.landingPct)} % of the delay in time to page, B ${ms(c.B.landingPct)} %${interactiveLanding(c)} · ${c.valid ? `the instrument sees the delay (a side lands within ${LANDED_PCT.join('–')} %)` : `**NOT VALID**: neither side lands within ${LANDED_PCT.join('–')} % — the timings above cannot be trusted`}`;
const bootsOf = (ps: readonly PassSummary[], side: SideKey, sel: (s: AggSession) => number): number =>
    ps.reduce((x, r) => x + r.sessions[side].reduce((y, s) => y + sel(s), 0), 0);

const lifecycleBlock = (ps: readonly PassSummary[], platform: Platform): void => {
    const rows = ps.filter(r => !isControl(r.pass));
    const has = (side: SideKey): boolean => bootsOf(ps, side, s => s.marked) > 0;
    L.push('');
    L.push('### Lifecycle marks');
    L.push('');
    if (!has('A') && !has('B')) {
        L.push(
            "Neither build sets Suite's lifecycle marks (`suite:init`, `suite:ready`, `suite:interactive`): both predate them.",
        );

        return;
    }
    L.push(
        `Suite's own User Timing marks, ms from ${platform === 'desktop' ? 'the spawn' : 'the navigation start'}: \`suite:init\` initThunk started (consent resolved, store hydrated), \`suite:ready\` initThunk finished (connect and the backends up), \`suite:interactive\` the loading screen made way for the app.${SIDES.filter(
            x => !has(x),
        )
            .map(x => ` **${x} sets none**: built before the marks existed.`)
            .join('')}`,
    );
    L.push('');
    L.push(
        '| pass | suite:init A → B | suite:ready A → B | suite:interactive A → B | Δ interactive | call | init → ready A / B | ready → interactive A / B |',
    );
    L.push('|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
        const m = r.metrics;
        L.push(
            `| ${label(r)} | ${ms(m.suiteInitMs.A)} → ${ms(m.suiteInitMs.B)} | ${ms(m.suiteReadyMs.A)} → ${ms(m.suiteReadyMs.B)} | ${ms(m.suiteInteractiveMs.A)} → ${ms(m.suiteInteractiveMs.B)} | ${sms(m.suiteInteractiveMs.delta)} | ${verdict(m.suiteInteractiveMs)} | ${ms(m.suiteInitToReadyMs.A)} / ${ms(m.suiteInitToReadyMs.B)} | ${ms(m.suiteReadyToInteractiveMs.A)} / ${ms(m.suiteReadyToInteractiveMs.B)} |`,
        );
    }
    const checks = SIDES.map(side => {
        const ss = ps.flatMap(r => r.sessions[side]);
        const measured = bootsOf(ps, side, s => s.measured);
        const off = Math.max(0, ...ss.map(s => s.measureOffMs));
        const how = !Number.isFinite(off)
            ? '**a measure without its mark**'
            : off > 1
              ? `**up to ${ms(off)} ms off the time origin or the mark**`
              : 'each from the time origin to its mark';

        return `${side} marks on ${bootsOf(ps, side, s => s.marked)}/${bootsOf(ps, side, s => s.plainBoots)} plain boots, measures ${measured ? `on ${measured} (${[...new Set(ss.flatMap(s => s.measuresPerBoot))].join('/')} per boot, ${how})` : 'none'}`;
    });
    const vs = rows.filter(
        r => r.metrics.suiteInteractiveVsLoadingEndMs.nA + r.metrics.suiteInteractiveVsLoadingEndMs.nB > 0,
    );
    L.push('');
    L.push(
        `Checks: ${checks.join(' · ')}${vs.length ? ` · suite:interactive − InitialLoading end A / B: ${vs.map(r => `${r.pass} ${sms(r.metrics.suiteInteractiveVsLoadingEndMs.A)} / ${sms(r.metrics.suiteInteractiveVsLoadingEndMs.B)}`).join(', ')}` : ''}.`,
    );
    const sentry = rows.filter(r => r.metrics.sentryInteractiveMs.nA + r.metrics.sentryInteractiveMs.nB > 0);
    if (sentry.length) {
        const rs = (side: SideKey): number | null => med(ps.flatMap(r => r.sessions[side].map(s => s.requestStartMs)));
        L.push('');
        L.push(
            `As Sentry times them (from PR 35672, a measure's span starts at the ${platform === 'desktop' ? "renderer's " : ''}navigation requestStart: A ${ms(rs('A'))} ms, B ${ms(rs('B'))} ms after the time origin): suite:interactive ${sentry.map(r => `${r.pass} ${ms(r.metrics.sentryInteractiveMs.A)} → ${ms(r.metrics.sentryInteractiveMs.B)}`).join(', ')}; init and ready are in summary.json.`,
        );
    }
};

const firstWeb = webPasses[0];
if (firstWeb) {
    const origins = [...new Set(webPasses.map(r => r.meta.origin).filter((o): o is string => Boolean(o)))];
    // sessions recorded before boots named their transport ran against whatever Bridge was up
    const untold = webPasses.some(r => !r.meta.transport);
    L.push(
        `## Loading speed — web, release builds: A = ${firstWeb.meta.A?.label ?? '–'} ${firstWeb.meta.A?.sha.slice(0, 10) ?? '–'} → B = ${firstWeb.meta.B?.label ?? '–'} ${firstWeb.meta.B?.sha.slice(0, 10) ?? '–'}`,
    );
    L.push('');
    L.push(
        'Median of session medians (ms, KB brotli on the wire), ABBA sessions. "Page" is the first element only the page chunk defines; "InitialLoading end" is when `@suite/loading` left the DOM.',
    );
    L.push(
        `Served on ${origins.join(', ') || '?'}. ${untold ? '**Recorded before boots fixed their transport**: if a Bridge with a stopped emulator was in reach, every InitialLoading end carries its 4 s `/enumerate`.' : 'No Trezor Bridge in reach unless a pass names the emulator: Suite starts WebUSB with no device.'}`,
    );
    L.push('');
    L.push(
        '| pass | time to page A → B | Δ | call | BundleLoader shown A / B | page-chunk request vs InitialLoading end A / B | InitialLoading end Δ | JS before page A → B |',
    );
    L.push('|---|---|---|---|---|---|---|---|');
    for (const r of webPasses.filter(x => x.pass !== 'ctl')) {
        const m = r.metrics;
        L.push(
            `| ${label(r)} | ${ms(m.timeToPageMs.A)} → ${ms(m.timeToPageMs.B)} | ${sms(m.timeToPageMs.delta)} | ${verdict(m.timeToPageMs)} | ${shown(r, 'A')} / ${shown(r, 'B')} | ${sms(m.chunkStartVsLoadingEndMs.A)} / ${sms(m.chunkStartVsLoadingEndMs.B)} | ${sms(m.loadingEndMs.delta)} (${m.loadingEndMs.called ? `**${m.loadingEndMs.sep ?? '–'}**` : (m.loadingEndMs.sep ?? '–')}) | ${kb(m.jsBytesBeforePage.A)} → ${kb(m.jsBytesBeforePage.B)} |`,
        );
    }
    const ctlPass = passMap.get('ctl');
    if (ctlPass?.control) {
        const c = ctlPass.control;
        L.push('');
        L.push(
            `**Positive control** (page chunk ${ctlPass.meta.spec.pageChunk ?? '–'} held ${ctlPass.meta.inject} ms on boots 1, 2 of every 4): A absorbs ${ms(c.A.landingPct)} % of the delay in time to page, B ${ms(c.B.landingPct)} %${interactiveLanding(c)} · BundleLoader in injected boots A ${c.A.injBundleShown}/${c.A.injBoots}, B ${c.B.injBundleShown}/${c.B.injBoots} · ${c.valid ? `the instrument sees a page-chunk delay (a side lands within ${LANDED_PCT.join('–')} %)` : `**NOT VALID**: neither side lands within ${LANDED_PCT.join('–')} % — the timings above cannot be trusted`}.`,
        );
    }
    lifecycleBlock(webPasses, 'web');
    L.push('');
    L.push('### Details per pass');
    for (const r of webPasses) {
        L.push('');
        L.push(
            `**${label(r)}** — ${r.sessions.A.length} v ${r.sessions.B.length} sessions × k ${r.meta.k} · page ${r.meta.spec.page ?? '–'} → group ${r.meta.spec.group}, chunks ${(r.meta.spec.chunkIds ?? []).join(', ')} (page chunk ${r.meta.spec.pageChunk ?? '–'})`,
        );
        metricTable(r, [
            'timeToPageMs',
            'timeToPageFrameMs',
            'dclMs',
            'dclToSuiteInitMs',
            'suiteInitMs',
            'suiteInitToReadyMs',
            'suiteReadyMs',
            'suiteReadyToInteractiveMs',
            'suiteInteractiveMs',
            'loadingEndMs',
            'suiteInteractiveVsLoadingEndMs',
            'pageAfterLoadingMs',
            'chunkStartVsLoadingEndMs',
            'chunkEndVsLoadingEndMs',
            'bundleLoaderMs',
            'bundleLoaderVisibleMs',
            'longTaskMsBeforeLoadingEnd',
            'fcpMs',
            'jsBytesBeforePage',
            'bytesBeforePage',
            'requestsBeforePage',
            'bytesTotal',
            'calibMs',
        ]);
        for (const side of SIDES) {
            const ss = r.sessions[side];
            const sumOf = (sel: (s: AggSession) => number): number => ss.reduce((x, s) => x + sel(s), 0);
            const proofs = ss.map(s => (s.commit ? `${s.commit.own}/${s.commit.other}` : '?')).join(' ');
            const failedHosts = [...new Set(ss.flatMap(s => s.failedHosts ?? []))];
            L.push('');
            L.push(
                `${side} checks: timeouts ${sumOf(s => s.timedOut)} · wrong path ${sumOf(s => s.wrongPath ?? 0)} · page chunk never requested ${sumOf(s => s.chunkMissing ?? 0)} · max requests of the page chunk ${Math.max(0, ...ss.map(s => s.pageChunkRequestsMax ?? 0))} · failed requests per boot ${ss.every(s => (s.failedRequests ?? null) === null) ? 'not recorded' : ss.map(s => (s.failedRequests === null || s.failedRequests === undefined ? '?' : String(s.failedRequests))).join(' ')}${failedHosts.length ? ` (**${failedHosts.join(', ')}**)` : ''} · JS from cache ${ss.map(s => (s.jsCacheRatio === null || s.jsCacheRatio === undefined ? '–' : s.jsCacheRatio.toFixed(2))).join(' ')} · power ${[...new Set(ss.map(s => s.power ?? ''))].join(',')} · commit in served JS own/other ${proofs} · page shown by ${[...new Set(ss.flatMap(s => s.testids))].join(', ') || '–'}`,
            );
        }
    }
    L.push('');
    L.push(
        'KB are 1024 bytes of brotli-compressed transfer. A call needs every session median of one side beyond every one of the other and p ≤ 0.1.',
    );
}

// ------------------------------------------------------------------ desktop
const firstDesktop = desktopPasses[0];
if (firstDesktop) {
    const transports = [...new Set(desktopPasses.map(r => r.meta.transport))];
    const electrons = [...new Set(desktopPasses.map(r => r.meta.electron))];
    if (L.length) L.push('');
    L.push(
        `## Loading speed — desktop, release builds: A = ${firstDesktop.meta.A?.label ?? '–'} ${firstDesktop.meta.A?.sha.slice(0, 10) ?? '–'} → B = ${firstDesktop.meta.B?.label ?? '–'} ${firstDesktop.meta.B?.sha.slice(0, 10) ?? '–'}`,
    );
    L.push('');
    L.push(
        'Median of session medians, ms from the spawn of the Electron process, ABBA sessions. "Page" is the first element only the page defines (its testids from the web build\'s page chunk: the same source); "InitialLoading end" is when `@suite/loading` left the DOM.',
    );
    L.push(
        `Unpacked release app (dist/ + build/, no asar), Electron ${electrons.join(', ')}. ${transports.map(t => (t === 'own' ? 'Nothing answered on 127.0.0.1:21328: the app started its bundled Bridge and found no device.' : t === 'emulator' ? "The rig's trezor-user-env Bridge answered on 127.0.0.1:21328: the app used it, with the emulator connected (the remembered device: the loading screen does not wait for it)." : `Transport ${t ?? '–'}.`)).join(' ')}`,
    );
    L.push('');
    L.push(
        '| pass | time to page A → B | Δ | call | process → window A / B | window → navigation A / B | navigation → InitialLoading end A / B | InitialLoading end Δ | page after InitialLoading A / B |',
    );
    L.push('|---|---|---|---|---|---|---|---|---|');
    for (const r of desktopPasses.filter(x => !isControl(x.pass))) {
        const m = r.metrics;
        L.push(
            `| ${label(r)} | ${ms(m.timeToPageMs.A)} → ${ms(m.timeToPageMs.B)} | ${sms(m.timeToPageMs.delta)} | ${verdict(m.timeToPageMs)} | ${ms(m.windowMs.A)} / ${ms(m.windowMs.B)} | ${ms(m.windowToNavMs.A)} / ${ms(m.windowToNavMs.B)} | ${ms(m.navToLoadingEndMs.A)} / ${ms(m.navToLoadingEndMs.B)} | ${sms(m.loadingEndMs.delta)} (${m.loadingEndMs.called ? `**${m.loadingEndMs.sep ?? '–'}**` : (m.loadingEndMs.sep ?? '–')}) | ${ms(m.pageAfterLoadingMs.A)} / ${ms(m.pageAfterLoadingMs.B)} |`,
        );
    }
    for (const r of desktopPasses.filter(x => isControl(x.pass))) {
        if (!r.control) continue;
        L.push('');
        L.push(
            `${controlLine(r.control, `${r.meta.injectFile ?? 'the entry chunk'} held ${r.meta.inject} ms on launches 1, 2 of every 4`)}.`,
        );
    }
    lifecycleBlock(desktopPasses, 'desktop');
    L.push('');
    L.push('### Details per desktop pass');
    for (const r of desktopPasses) {
        L.push('');
        L.push(
            `**${label(r)}** — ${r.sessions.A.length} v ${r.sessions.B.length} sessions × k ${r.meta.k} · page ${r.meta.spec.page ?? '–'} (${r.meta.spec.content === 'auto' ? `${r.meta.spec.testidsTotal} page testids` : r.meta.spec.content})`,
        );
        metricTable(r, [
            'timeToPageMs',
            'timeToPageFrameMs',
            'mainStartMs',
            'mainToWindowMs',
            'readyMs',
            'windowMs',
            'windowToNavMs',
            'navigationMs',
            'navToDclMs',
            'dclMs',
            'dclToLoadingEndMs',
            'dclToSuiteInitMs',
            'suiteInitMs',
            'suiteInitToReadyMs',
            'suiteReadyMs',
            'suiteReadyToInteractiveMs',
            'suiteInteractiveMs',
            'suiteInteractiveVsLoadingEndMs',
            'fcpMs',
            'loadingEndMs',
            'navToLoadingEndMs',
            'pageAfterLoadingMs',
            'navToPageMs',
            'longTaskMsBeforeLoadingEnd',
            'mainCpuMs',
            'rendererCpuMs',
            'gpuCpuMs',
            'utilityCpuMs',
            'calibMs',
            'exitMs',
        ]);
        for (const side of SIDES) {
            const ss = r.sessions[side];
            const sumOf = (sel: (s: AggSession) => number): number => ss.reduce((x, s) => x + sel(s), 0);
            const proofs = ss
                .map(s =>
                    s.commit
                        ? `${s.commit.own}/${s.commit.other}${s.commit.mainOwn ? '' : ' **main lacks its commit**'}${s.commit.mainOther ? " **main has the other side's**" : ''}`
                        : '?',
                )
                .join(' ');
            const errors = [...new Set(ss.flatMap(s => s.errors ?? []))];
            L.push('');
            L.push(
                `${side} checks: timeouts ${sumOf(s => s.timedOut)} · init script missed ${sumOf(s => s.initScriptMissed ?? 0)} · leftover processes killed ${sumOf(s => s.leftovers ?? 0)} · transports ${[...new Set(ss.flatMap(s => s.transports ?? []))].join(', ')} · devices connected/known ${[...new Set(ss.flatMap(s => s.devices ?? []))].join(', ')} · lifecycle ${[...new Set(ss.flatMap(s => s.lifecycle ?? []))].join(', ')}${r.control ? ` · held launches served the file ${ss.flatMap(s => s.injectedServed ?? []).join(' ')}` : ''} · power ${[...new Set(ss.map(s => s.power ?? ''))].join(',')} · renderer files with the commit own/other per session ${proofs} (dist/app.js checked too) · page shown by ${[...new Set(ss.flatMap(s => s.testids))].join(', ') || '–'}${errors.length ? ` · **errors** ${errors.slice(0, 4).join('; ')}` : ''}`,
            );
        }
    }
    L.push('');
    L.push(
        'A call needs every session median of one side beyond every one of the other and p ≤ 0.1. Process → window is the main process (Electron start, app.js, modules) before the window exists; window → navigation is the renderer process spawn until the first document; the rest is the renderer.',
    );
}
const text = L.join('\n');
fs.writeFileSync(path.join(LOAD, 'report.md'), `${text}\n`);
console.log(text);
