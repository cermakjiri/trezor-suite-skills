/**
 * One loading session: one side, one case, k boots of the release web build ab.sh --load kept.
 *
 *   node boot.ts --out <dir> --side A|B --session <file> [--a old] [--b new]
 *                [--case cold|throttled|warm] [--route /] [--content auto|<testid>] [--group <name>]
 *                [--profile wallet|consent|<dir>] [--k 5] [--rate 1] [--inject-ms 0] [--device]
 *                [--warm-visits 2] [--timeout-ms 90000] [--settle-ms 1500] [--port 8000]
 *                [--host localhost] [--headed]
 *
 * Each boot: a clonefile copy of the prepared profile with its caches removed (cold, throttled) or
 * warmed by --warm-visits earlier visits (warm), a fresh persistent Chromium, the side's build over
 * a real HTTP server with production cache headers and brotli (lib.ts createServer), CDP CPU
 * throttling (--rate) and Fast 4G (throttled), then the route. Timestamps come from the init-script
 * MutationObserver and resource timing (lib.ts initScript); requests that failed are counted per
 * host.
 *
 * The page finds no Trezor Bridge (connection refused, lib.ts launchArgs): Suite starts WebUSB
 * with no device, the boot of a returning user before the Trezor is plugged in, and nothing in it
 * depends on the shared emulator. --device boots with the emulator connected through the Bridge
 * instead: it holds the rig's `emulator` lock for the session and refuses an emulator that is not
 * the device the profile remembers (lib.ts ensureDevice).
 *
 * --inject-ms holds the page chunk that long on boots 1, 2 of every 4 (0 I I 0): the positive
 * control. Before the first boot the session proves its build: the side's commit is in the served
 * JS and the other side's is not. Holds the rig's machine lock for the whole session.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { errorMessage } from '../../../../shared/errors.ts';
import { tryReadJsonFile } from '../../../../shared/parse.ts';
import {
    type CommitProof,
    type EmulatorMeta,
    type FailedHost,
    type Interval,
    type MeasureBounds,
    type NumberPair,
    type PowerState,
    type ProfileMeta,
    ProfileMetaSchema,
    type SessionSpec,
    SideKeySchema,
    WebCaseSchema,
    type WebEvalData,
    WebEvalDataSchema,
    type WebResourceTiming,
} from '../schemas.ts';
import {
    BRIDGE,
    NET,
    type NetPreset,
    chromiumOf,
    clearCaches,
    cli,
    commitProof,
    contextOptions,
    createServer,
    ensureDevice,
    initScript,
    launchArgs,
    locks,
    log,
    originOf,
    pageSpec,
    repoFor,
    rig,
    sideOf,
    sideProfileDir,
} from './lib.ts';

const BootArgsSchema = z.object({
    out: z.string(),
    side: SideKeySchema,
    session: z.string(),
    a: z.string(),
    b: z.string(),
    case: WebCaseSchema,
    route: z.string(),
    content: z.string(),
    group: z.exactOptional(z.string()),
    profile: z.string(),
    k: z.number(),
    rate: z.number(),
    injectMs: z.number(),
    device: z.boolean(),
    warmVisits: z.number(),
    timeoutMs: z.number(),
    settleMs: z.number(),
    port: z.number(),
    host: z.string(),
    headed: z.boolean(),
    repo: z.exactOptional(z.string()),
});

const USAGE =
    'node boot.ts --out <dir> --side A|B --session <file> [--a old] [--b new] [--case cold|throttled|warm] [--route /] [--content auto|<testid>] [--group <name>] [--profile wallet|consent|<dir>] [--k 5] [--rate 1] [--inject-ms 0] [--device] [--warm-visits 2] [--timeout-ms 90000] [--settle-ms 1500] [--port 8000] [--host localhost] [--headed] [--repo <checkout>]';
const a = cli(
    {
        out: { required: true },
        side: { required: true },
        session: { required: true },
        a: { default: 'old' },
        b: { default: 'new' },
        case: { default: 'cold' },
        route: { default: '/' },
        content: { default: 'auto' },
        group: {},
        profile: { default: 'wallet' },
        k: { default: '5', number: true },
        rate: { default: '1', number: true },
        'inject-ms': { default: '0', number: true },
        device: { type: 'boolean', default: false },
        'warm-visits': { default: '2', number: true },
        'timeout-ms': { default: '90000', number: true },
        'settle-ms': { default: '1500', number: true },
        port: { default: '8000', number: true },
        host: { default: 'localhost' },
        headed: { type: 'boolean', default: false },
        repo: {},
    },
    BootArgsSchema,
    USAGE,
);

const labels = { A: a.a, B: a.b } as const;
const side = sideOf(a.out, labels[a.side]);
const other = sideOf(a.out, labels[a.side === 'A' ? 'B' : 'A']);
const spec = pageSpec(side, { route: a.route, content: a.content, group: a.group ?? null });
const ORIGIN = originOf(a.port, a.host);
const TEMPLATE = sideProfileDir(a.out, a.profile, labels[a.side]);
const OUT = path.resolve(a.session);
const INJECT = a.injectMs;

if (!fs.existsSync(path.join(TEMPLATE, 'Default'))) throw new Error(`no prepared profile at ${TEMPLATE} (prep.ts)`);
const templateMeta: ProfileMeta | null = tryReadJsonFile(ProfileMetaSchema, `${TEMPLATE}.json`);
if (templateMeta && templateMeta.origin !== ORIGIN)
    throw new Error(
        `profile ${TEMPLATE} was prepared on ${templateMeta.origin ?? '(unknown)'}, not ${ORIGIN}: its IndexedDB is invisible here (prepare it again on ${ORIGIN}, or pass the prep's --host and --port)`,
    );
const templateEmulator = templateMeta?.emulator ?? null;
if (a.device && !templateEmulator?.deviceId)
    throw new Error(
        `--device needs a profile whose prep recorded the emulator it remembers (${TEMPLATE}.json has no emulator.deviceId): prep.ts --device`,
    );

const srv = createServer({ root: side.buildDir, brDir: side.brDir, injectFiles: spec.pageFiles });
const { chromium, version, userAgent } = await chromiumOf(repoFor(a.repo));
const chunkPaths = new Map<string, { id: string; name: string | null }>(
    spec.chunkIds.flatMap(id =>
        (side.summary.chunks.find(c => c.id === id)?.files ?? []).map(
            (f): [string, { id: string; name: string | null }] => [`/${f}`, { id, name: spec.chunkNames[id] ?? null }],
        ),
    ),
);
const pagePaths = new Set(spec.pageFiles.map(f => `/${f}`));

const COLLECT_WEB_EXPR = `(() => {
    const T = window.__bootAB || {};
    if (T.check) T.check();
    const res = performance.getEntriesByType('resource').map(e => ({
        name: e.name.replace(location.origin, '').split('?')[0],
        startTime: e.startTime,
        responseEnd: e.responseEnd,
        transferSize: e.transferSize,
        decodedBodySize: e.decodedBodySize,
    }));
    const nav = performance.getEntriesByType('navigation')[0];
    return {
        T: {
            loading: T.loading,
            bundle: T.bundle,
            content: T.content,
            contentTestid: T.contentTestid,
            contentFrame: T.contentFrame,
            longtasks: T.longtasks,
            calibMs: T.calibMs,
            bundleOpacity: T.bundleOpacity,
        },
        marks: performance.getEntriesByType('mark').map(m => [m.name, m.startTime]),
        measures: performance
            .getEntriesByType('measure')
            .filter(m => m.name.startsWith('suite:'))
            .map(m => [m.name, m.startTime, m.duration]),
        paint: performance.getEntriesByType('paint').map(m => [m.name, m.startTime]),
        nav: nav && {
            requestStart: nav.requestStart,
            responseEnd: nav.responseEnd,
            domContentLoadedEventEnd: nav.domContentLoadedEventEnd,
            transferSize: nav.transferSize,
        },
        own: res.filter(r => r.name.startsWith('/')),
        path: location.pathname,
        heapMiB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null,
    };
})()`;

interface WebVisitData extends WebEvalData {
    wallMs: number;
    timedOut: string | null;
    failed: Record<string, FailedHost>;
    aborted: number;
}

const visit = async (dir: string, { net = null }: { net?: NetPreset | null } = {}): Promise<WebVisitData> => {
    const context = await chromium.launchPersistentContext(dir, {
        headless: !a.headed,
        args: launchArgs({ bridge: a.device }),
        ...contextOptions(userAgent),
    });
    // requests that failed, by host (a passive listener: no interception, the HTTP cache stays on)
    const failed: Record<string, FailedHost> = {};
    let aborted = 0;
    context.on('requestfailed', r => {
        const error = r.failure()?.errorText ?? null;
        // cancelled by the page itself (an aborted fetch, a navigation): not a failure
        if (error === 'net::ERR_ABORTED') {
            aborted += 1;

            return;
        }
        let host: string;
        try {
            ({ host } = new URL(r.url()));
        } catch {
            return;
        }
        const f = (failed[host] ??= { n: 0, error });
        f.n += 1;
    });
    try {
        await context.addInitScript(initScript(spec.testids));
        const page = context.pages()[0] ?? (await context.newPage());
        const cdp = await context.newCDPSession(page);
        await page.goto(`${ORIGIN}/__blank`);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: a.rate });
        if (net) {
            await cdp.send('Network.enable');
            await cdp.send('Network.emulateNetworkConditions', NET[net]);
        }
        const t0 = Date.now();
        await page.goto(`${ORIGIN}${a.route}`, { waitUntil: 'commit', timeout: a.timeoutMs });
        let timedOut: string | null = null;
        try {
            await page.waitForFunction(
                'Boolean(window.__bootAB && window.__bootAB.content !== null && window.__bootAB.contentFrame !== null)',
                null,
                { timeout: a.timeoutMs, polling: 250 },
            );
        } catch (e) {
            timedOut = errorMessage(e).split('\n')[0] ?? errorMessage(e);
        }
        await page.waitForTimeout(a.settleMs);
        const evalData = WebEvalDataSchema.parse(await page.evaluate(COLLECT_WEB_EXPR));

        return {
            ...evalData,
            wallMs: Date.now() - t0,
            timedOut,
            failed: structuredClone(failed),
            aborted,
        };
    } finally {
        await context.close();
    }
};

interface WarmVisitRecord {
    timeToPageMs: number | null;
    jsFromCache: number;
    js: number;
    timedOut: string | null;
}

interface WebChunkTiming {
    file: string;
    id: string;
    name: string | null;
    startTime: number;
    responseEnd: number;
    transferSize: number;
}

interface WebIteration {
    i: number;
    injected: number;
    failedRequests: number;
    failedByHost: Record<string, FailedHost>;
    bridgeProbesRefused: number;
    abortedRequests: number;
    timeToPageMs: number | null;
    timeToPageFrameMs: number | null;
    contentTestid: string | null;
    loadingStartMs: number | null;
    loadingEndMs: number | null;
    loadingIntervals: number;
    pageAfterLoadingMs: number | null;
    chunkStartMs: number | null;
    chunkEndMs: number | null;
    chunkStartVsLoadingEndMs: number | null;
    chunkEndVsLoadingEndMs: number | null;
    pageChunkRequests: number;
    chunks: WebChunkTiming[];
    bundleLoaderShown: boolean;
    bundleLoaderCount: number;
    bundleLoaderMs: number;
    bundleLoaderVisibleMs: number;
    longTaskMsBeforeLoadingEnd: number;
    longTasksBeforeLoadingEnd: number;
    marks: Record<string, number>;
    measures: Record<string, MeasureBounds>;
    requestStartMs: number | null;
    dclMs: number | null;
    fcpMs: number | null;
    navTransfer: number | null;
    jsRequests: number;
    jsFromCache: number;
    bytesBeforePage: number;
    jsBytesBeforePage: number;
    jsDecodedBeforePage: number;
    requestsBeforePage: number;
    bytesTotal: number;
    calibMs: number | null;
    heapMiB: number | null;
    path: string;
    wallMs: number;
    timedOut: string | null;
    warmVisits: WarmVisitRecord[];
    server: { requests: number; bytes: number; injected: number };
    raw: {
        loading: Interval[];
        bundle: Interval[];
        bundleOpacity: NumberPair[];
        longtasks: NumberPair[];
    };
}

const sum = (rows: readonly WebResourceTiming[], k: 'transferSize' | 'decodedBodySize'): number =>
    rows.reduce((x, r) => x + r[k], 0);

const derive = (
    d: WebVisitData,
    injected: number,
    i: number,
    warmVisits: WarmVisitRecord[],
    server: { requests: number; bytes: number; injected: number },
): WebIteration => {
    const T = d.T;
    const loading = T.loading ?? [];
    const loadingEnd = loading.at(-1)?.[1] ?? null;
    const own = d.own;
    const js = own.filter(r => r.name.endsWith('.js'));
    const chunks: WebChunkTiming[] = [];
    for (const r of own) {
        const info = chunkPaths.get(r.name);
        if (!info) continue;
        chunks.push({
            file: r.name.replace(/^\/js\//, ''),
            id: info.id,
            name: info.name,
            startTime: r.startTime,
            responseEnd: r.responseEnd,
            transferSize: r.transferSize,
        });
    }
    const page = chunks.filter(r => pagePaths.has(`/js/${r.file}`));
    const chunkStart = chunks.length ? Math.min(...chunks.map(r => r.startTime)) : null;
    const chunkEnd = chunks.length ? Math.max(...chunks.map(r => r.responseEnd)) : null;
    const bl = T.bundle ?? [];
    const content = T.content ?? null;
    const blMs = bl.reduce((s, [x, y]) => s + ((y ?? content ?? x) - x), 0);
    const op = T.bundleOpacity ?? [];
    let visibleMs = 0;
    for (let j = 0; j < op.length; j += 1) {
        const cur = op[j];
        if (!cur) continue;
        const next = op[j + 1];
        const end = next ? next[0] : (bl.at(-1)?.[1] ?? cur[0]);
        if (cur[1] > 0.05) visibleMs += end - cur[0];
    }
    const longtasks = T.longtasks ?? [];
    const lt = longtasks.filter(([s]) => loadingEnd === null || s < loadingEnd);
    // same-origin bytes on the wire for requests started before the page showed
    const before = own.filter(r => content !== null && r.startTime < content);
    const rel = (v: number | null): number | null => (v === null || loadingEnd === null ? null : v - loadingEnd);
    // without --device the Bridge probe is refused by design (once a second): not a finding
    const failed = Object.fromEntries(Object.entries(d.failed).filter(([host]) => a.device || host !== BRIDGE));

    return {
        i,
        injected,
        failedRequests: Object.values(failed).reduce((s, f) => s + f.n, 0),
        failedByHost: failed,
        bridgeProbesRefused: a.device ? 0 : (d.failed[BRIDGE]?.n ?? 0),
        abortedRequests: d.aborted,
        timeToPageMs: content,
        timeToPageFrameMs: T.contentFrame ?? null,
        contentTestid: T.contentTestid ?? null,
        loadingStartMs: loading[0]?.[0] ?? null,
        loadingEndMs: loadingEnd,
        loadingIntervals: loading.length,
        pageAfterLoadingMs: content !== null ? rel(content) : null,
        chunkStartMs: chunkStart,
        chunkEndMs: chunkEnd,
        chunkStartVsLoadingEndMs: rel(chunkStart),
        chunkEndVsLoadingEndMs: rel(chunkEnd),
        pageChunkRequests: page.length,
        chunks,
        bundleLoaderShown: bl.length > 0,
        bundleLoaderCount: bl.length,
        bundleLoaderMs: bl.length ? blMs : 0,
        bundleLoaderVisibleMs: visibleMs,
        longTaskMsBeforeLoadingEnd: lt.reduce((s, [, du]) => s + du, 0),
        longTasksBeforeLoadingEnd: lt.length,
        // Suite's lifecycle marks (suite:init, suite:ready, suite:interactive) and, from PR 35672 on, a measure of each;
        // the first entry of a name, as the app's own reader takes it
        marks: Object.fromEntries(d.marks.filter(([n]) => n.startsWith('suite:')).reverse()),
        measures: Object.fromEntries(
            d.measures.map(([n, s, du]): [string, MeasureBounds] => [n, { start: s, end: s + du }]).reverse(),
        ),
        requestStartMs: d.nav?.requestStart ?? null,
        dclMs: d.nav?.domContentLoadedEventEnd ?? null,
        fcpMs: d.paint.find(([n]) => n === 'first-contentful-paint')?.[1] ?? null,
        navTransfer: d.nav ? d.nav.transferSize : null,
        jsRequests: js.length,
        jsFromCache: js.filter(r => r.transferSize === 0 && r.decodedBodySize > 0).length,
        bytesBeforePage: sum(before, 'transferSize'),
        jsBytesBeforePage: sum(
            before.filter(r => r.name.endsWith('.js')),
            'transferSize',
        ),
        jsDecodedBeforePage: sum(
            before.filter(r => r.name.endsWith('.js')),
            'decodedBodySize',
        ),
        requestsBeforePage: before.length,
        bytesTotal: sum(own, 'transferSize'),
        calibMs: T.calibMs ?? null,
        heapMiB: d.heapMiB,
        path: d.path,
        wallMs: d.wallMs,
        timedOut: d.timedOut,
        warmVisits,
        server,
        raw: { loading, bundle: bl, bundleOpacity: op, longtasks },
    };
};

interface WebSessionRecord {
    meta: {
        out: string;
        side: 'A' | 'B';
        label: string;
        sha: string;
        otherLabel: string;
        otherSha: string;
        case: 'cold' | 'throttled' | 'warm';
        route: string;
        rate: number;
        k: number;
        inject: number;
        warmVisits: number;
        net: (typeof NET)['fast4g'] | null;
        origin: string;
        profile: string;
        profileMeta: ProfileMeta | null;
        transport: string;
        device: EmulatorMeta | null;
        spec: SessionSpec;
        chromium: string;
        startedAt: string;
        endedAt?: string;
        power: PowerState;
        powerEnd?: PowerState;
        loadavg: number[];
        argv: string[];
        commitInBundle?: CommitProof;
    };
    iterations: WebIteration[];
    complete: boolean;
}

const record: WebSessionRecord = {
    meta: {
        out: path.resolve(a.out),
        side: a.side,
        label: side.name,
        sha: side.sha,
        otherLabel: other.name,
        otherSha: other.sha,
        case: a.case,
        route: a.route,
        rate: a.rate,
        k: a.k,
        inject: INJECT,
        warmVisits: a.case === 'warm' ? a.warmVisits : 0,
        net: a.case === 'throttled' ? NET.fast4g : null,
        origin: ORIGIN,
        profile: TEMPLATE,
        profileMeta: templateMeta,
        transport: a.device ? 'bridge, emulator connected' : 'no bridge (webusb, no device)',
        device: null,
        spec: {
            route: spec.route,
            routeName: spec.routeName,
            page: spec.page,
            group: spec.group,
            chunkIds: spec.chunkIds,
            chunkNames: spec.chunkNames,
            pageChunk: spec.pageChunk,
            pageFiles: spec.pageFiles,
            content: spec.content,
            testids: spec.testids,
            testidsTotal: spec.testidsTotal,
        },
        chromium: version,
        startedAt: new Date().toISOString(),
        power: rig.powerState(),
        loadavg: os.loadavg(),
        argv: process.argv.slice(2),
    },
    iterations: [],
    complete: false,
};
const save = (): void => rig.writeJsonAtomic(OUT, record);
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const who = {
    kind: 'session',
    run: `bundle-ab ${path.basename(path.resolve(a.out))}`,
    label: `load ${a.side} ${a.case} ${a.route}`,
};
// the order every skill takes them in: the machine first, then the emulator
const lock = locks.slotOff()
    ? null
    : await locks.acquire('machine', who, {
          onWait: ({ ahead, holder }) => log(`queued: ${ahead} ahead, held by ${locks.holderText(holder)}`),
      });
const emulatorLock = a.device
    ? await locks.acquire('emulator', who, {
          onWait: ({ holder }) => log(`waiting for the emulator: ${locks.holderText(holder)}`),
      })
    : null;
try {
    await srv.listen(a.port);
    if (a.device) {
        if (!templateEmulator)
            throw new Error(`--device needs emulator metadata in ${TEMPLATE}.json (prep.ts --device)`);
        record.meta.device = await ensureDevice(templateEmulator);
        log(`device: ${JSON.stringify(record.meta.device)}`);
    }
    const pre = srv.precompress();
    log(
        `${side.name}: brotli ready for ${pre.files} files in ${(pre.ms / 1000).toFixed(1)} s · page ${spec.page ?? '(group)'} → group ${spec.group} · chunks ${spec.chunkIds.join(',')} · page chunk ${spec.pageChunk} · content ${spec.content === 'auto' ? `${spec.testidsTotal} page testids` : spec.content}`,
    );
    const proof = commitProof(side.buildDir, side.sha, other.sha);
    record.meta.commitInBundle = proof;
    if (!proof.own || proof.other)
        throw new Error(
            `build proof failed: ${side.name} carries ${JSON.stringify(proof)} files with its own / the other side's commit`,
        );
    const sessionDir = path.join(os.tmpdir(), `bundle-ab-load-${process.pid}`);
    for (let i = 0; i < a.k; i += 1) {
        const inj = INJECT > 0 && [false, true, true, false][i % 4] ? INJECT : 0;
        const dir = path.join(sessionDir, `it${i}`);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(sessionDir, { recursive: true });
        execFileSync('cp', ['-cR', TEMPLATE, dir]);
        clearCaches(dir);
        const warm: WarmVisitRecord[] = [];
        if (a.case === 'warm') {
            for (let w = 0; w < a.warmVisits; w += 1) {
                const d = await visit(dir);
                const js = d.own.filter(r => r.name.endsWith('.js'));
                warm.push({
                    timeToPageMs: d.T.content ?? null,
                    jsFromCache: js.filter(r => r.transferSize === 0 && r.decodedBodySize > 0).length,
                    js: js.length,
                    timedOut: d.timedOut,
                });
            }
        }
        const before = { ...srv.served };
        srv.setInject(inj);
        const d = await visit(dir, { net: a.case === 'throttled' ? 'fast4g' : null });
        srv.setInject(0);
        const it = derive(d, inj, i, warm, {
            requests: srv.served.requests - before.requests,
            bytes: srv.served.bytes - before.bytes,
            injected: srv.served.injected - before.injected,
        });
        record.iterations.push(it);
        save();
        fs.rmSync(dir, { recursive: true, force: true });
        const f = (v: number | null | undefined): string => (typeof v === 'number' ? v.toFixed(0) : '–');
        const failedText = Object.entries(it.failedByHost)
            .map(([h, x]) => `${h} ×${x.n} ${x.error ?? ''}`.trim())
            .join(', ');
        log(
            `${a.side} ${a.case}${a.rate !== 1 ? `@${a.rate}x` : ''} ${a.route} #${i}${inj ? ` +${inj}ms` : ''}: page ${f(it.timeToPageMs)} (${it.contentTestid ?? '–'}) · loading end ${f(it.loadingEndMs)} · suite:interactive ${f(it.marks['suite:interactive'])} · chunks ${f(it.chunkStartMs)}→${f(it.chunkEndMs)} (start vs loading end ${f(it.chunkStartVsLoadingEndMs)}) · BundleLoader ${it.bundleLoaderShown ? `${f(it.bundleLoaderMs)} ms, visible ${f(it.bundleLoaderVisibleMs)}` : 'no'} · js before page ${(it.jsBytesBeforePage / 1024).toFixed(0)} KB · cache ${it.jsFromCache}/${it.jsRequests}${failedText ? ` · FAILED REQUESTS ${failedText}` : ''}${it.timedOut ? ` · TIMEOUT ${it.timedOut}` : ''}`,
        );
    }
    fs.rmSync(sessionDir, { recursive: true, force: true });
    record.meta.powerEnd = rig.powerState();
    record.meta.endedAt = new Date().toISOString();
    record.complete = true;
    save();
} finally {
    await srv.close().catch(() => {});
    if (lock) lock.release();
    if (emulatorLock) emulatorLock.release();
}
process.exit(0);
