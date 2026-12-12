/**
 * One desktop loading session: one side, one case, k launches of the release desktop app ab.sh
 * --load kept, each timed from the spawn of the Electron process (desktop.ts launchBoot, the hook).
 *
 *   node boot-desktop.ts --out <dir> --side A|B --session <file> [--a old] [--b new]
 *                        [--case cold|warm] [--content auto|<testid>] [--profile desktop-wallet|<dir>]
 *                        [--k 5] [--inject-ms 0] [--warm-launches 2]
 *                        [--timeout-ms 60000] [--settle-ms 1500] [--transport auto|own|emulator]
 *
 * No CPU throttling: the DevTools protocol reaches a window's renderer only after its first
 * navigation started, and the main process cannot be throttled at all. No bytes either: a
 * file:// read makes no resource-timing entry.
 *
 * Each launch: a clonefile copy of the prepared profile with its caches removed (cold), or launched
 * --warm-launches times first and then timed (warm: the OS file cache, GPU cache and stored state of
 * a returning user's third launch), then `electron -r desktop-hook.cjs <app dir>`. The app opens on
 * its own start route (memory router), so the page is `/`: its testids come from the side's web build
 * (lib.ts pageSpec), the same source rendering the same page.
 *
 * Transport (desktop.ts bridgeState): desktop Suite uses whatever Bridge answers on 127.0.0.1:21328
 * and starts its bundled one only when nothing does. `own`: nothing there, the app starts its own
 * Bridge and finds no device. `emulator`: the rig's trezor-user-env answers; the session holds the
 * `emulator` lock and refuses an emulator that is not the device the profile remembers. `auto` takes
 * what the machine has and records it; plan.ts passes the state it found to every session.
 *
 * --inject-ms holds the renderer's entry chunk (main.*.js) that long on launches 1, 2 of every 4
 * (0 I I 0): the positive control. Before the first launch the session proves its build: the side's
 * commit is in the renderer and main process and the other side's is not. Holds the rig's machine
 * lock for the whole session. Run outside the Bash sandbox (Electron cannot start inside it).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { tryReadJsonFile } from '../../../../shared/parse.ts';
import {
    type CommitProof,
    DesktopCaseSchema,
    type DesktopStoreSnapshot,
    DesktopTransportArgSchema,
    type EmulatorMeta,
    type Interval,
    type MeasureBounds,
    type NumberPair,
    type PowerState,
    type ProfileMeta,
    ProfileMetaSchema,
    type SessionSpec,
    SideKeySchema,
} from '../schemas.ts';
import {
    type BridgeProbe,
    type LaunchBootResult,
    bridgeState,
    clearDesktopCaches,
    desktopCommitProof,
    desktopSideOf,
    electronBinary,
    launchBoot,
} from './desktop.ts';
import { cli, ensureDevice, locks, log, pageSpec, rig, sideProfileDir } from './lib.ts';

const BootDesktopArgsSchema = z.object({
    out: z.string(),
    side: SideKeySchema,
    session: z.string(),
    a: z.string(),
    b: z.string(),
    case: DesktopCaseSchema,
    content: z.string(),
    profile: z.string(),
    k: z.number(),
    injectMs: z.number(),
    warmLaunches: z.number(),
    timeoutMs: z.number(),
    settleMs: z.number(),
    transport: DesktopTransportArgSchema,
});

const USAGE =
    'node boot-desktop.ts --out <dir> --side A|B --session <file> [--a old] [--b new] [--case cold|warm] [--content auto|<testid>] [--profile desktop-wallet|<dir>] [--k 5] [--inject-ms 0] [--warm-launches 2] [--timeout-ms 60000] [--settle-ms 1500] [--transport auto|own|emulator]';
const a = cli(
    {
        out: { required: true },
        side: { required: true },
        session: { required: true },
        a: { default: 'old' },
        b: { default: 'new' },
        case: { default: 'cold' },
        content: { default: 'auto' },
        profile: { default: 'desktop-wallet' },
        k: { default: '5', number: true },
        'inject-ms': { default: '0', number: true },
        'warm-launches': { default: '2', number: true },
        'timeout-ms': { default: '60000', number: true },
        'settle-ms': { default: '1500', number: true },
        transport: { default: 'auto' },
    },
    BootDesktopArgsSchema,
    USAGE,
);

const labels = { A: a.a, B: a.b } as const;
const side = desktopSideOf(a.out, labels[a.side]);
const other = desktopSideOf(a.out, labels[a.side === 'A' ? 'B' : 'A']);
const TEMPLATE = sideProfileDir(a.out, a.profile, labels[a.side]);
const OUT = path.resolve(a.session);
if (!fs.existsSync(TEMPLATE))
    throw new Error(`no prepared desktop profile at ${TEMPLATE} (prep.ts --platform desktop)`);
const templateMeta: ProfileMeta | null = tryReadJsonFile(ProfileMetaSchema, `${TEMPLATE}.json`);
if (templateMeta && templateMeta.platform !== 'desktop')
    throw new Error(`profile ${TEMPLATE} is a ${templateMeta.platform ?? 'web'} profile, not a desktop one`);
const spec = pageSpec(side.web, { route: '/', content: a.content });
const entryFiles = side.summary.boot.entryFiles ?? [];
const entry = entryFiles.find(f => /(^|\/)main\.[0-9a-f]+\.js$/.test(f)) ?? entryFiles.at(-1) ?? null;
const INJECT = a.injectMs;
if (INJECT > 0 && !entry) throw new Error(`${side.name}: no entry chunk to hold for the control`);

interface WarmLaunchRecord {
    timeToPageMs: number | null;
    timedOut: string | null;
    leftovers: number;
}

interface DesktopIteration {
    i: number;
    injected: number;
    injectedServed: number;
    timedOut: string | null;
    initScriptMissed: boolean;
    errors: string[];
    timeToPageMs: number | null;
    timeToPageFrameMs: number | null;
    contentTestid: string | null;
    mainStartMs: number | null;
    readyMs: number | null;
    windowMs: number | null;
    navigationMs: number | null;
    dclMs: number | null;
    fcpMs: number | null;
    loadingStartMs: number | null;
    loadingEndMs: number | null;
    loadingIntervals: number;
    navToPageMs: number | null;
    navToLoadingEndMs: number | null;
    pageAfterLoadingMs: number | null;
    bundleLoaderShown: boolean;
    bundleLoaderMs: number;
    longTaskMsBeforeLoadingEnd: number;
    longTasksBeforeLoadingEnd: number;
    mainCpuMs: number | null;
    rendererCpuMs: number | null;
    gpuCpuMs: number | null;
    utilityCpuMs: number | null;
    processes: string[];
    store: DesktopStoreSnapshot | null;
    transportSeenMs: Record<string, number>;
    marks: Record<string, number | null>;
    measures: Record<string, MeasureBounds>;
    requestStartMs: number | null;
    calibMs: number | null;
    heapMiB: number | null;
    href: string | null;
    exitMs: number;
    exit: { code: number | null; signal: NodeJS.Signals | null };
    leftovers: number;
    warmLaunches: WarmLaunchRecord[];
    raw: {
        events: Record<string, number> | undefined;
        hookStart: number | undefined;
        initScriptRegistered: number | null | undefined;
        timeOrigin: number | null;
        spawn: number;
        loading: Interval[];
        bundle: Interval[];
        longtasks: NumberPair[] | undefined;
    };
}

const derive = (
    b: LaunchBootResult,
    injected: number,
    i: number,
    warmLaunches: WarmLaunchRecord[],
): DesktopIteration => {
    const r = b.r;
    const c = r?.collected ?? null;
    const T = c?.T ?? null;
    const spawn = b.spawnEpoch;
    const to = c ? c.timeOrigin : null;
    // renderer times are relative to its navigation; every metric here is ms since the spawn
    const abs = (rel: number | null | undefined): number | null =>
        rel === null || rel === undefined || to === null ? null : to + rel - spawn;
    const ev = (k: string): number | null => {
        const v = r?.events[k];

        return typeof v === 'number' ? v - spawn : null;
    };
    const loading = T?.loading ?? [];
    const loadingEndRel = loading.at(-1)?.[1] ?? null;
    const bl = T?.bundle ?? [];
    const content = T?.content ?? null;
    const lt = (T?.longtasks ?? []).filter(([s]) => loadingEndRel === null || s < loadingEndRel);
    const cpuOf = (type: string): number =>
        (r?.processes ?? []).filter(p => p.type === type).reduce((s, p) => s + (p.cpuS ?? 0) * 1000, 0);
    const fcp = c?.paint.find(([n]) => n === 'first-contentful-paint')?.[1];
    const initScriptMissed = Boolean(r?.initScriptMissed);
    let timedOut = r?.timedOut ?? (r ? null : `no record from the hook (exit ${String(b.exit.code ?? b.exit.signal)})`);
    if (initScriptMissed) timedOut = timedOut ?? 'the init script missed the first document';

    return {
        i,
        injected,
        injectedServed: r?.injected ?? 0,
        timedOut,
        initScriptMissed,
        errors: r?.errors ?? [],
        timeToPageMs: abs(content),
        timeToPageFrameMs: abs(T?.contentFrame),
        contentTestid: T?.contentTestid ?? null,
        mainStartMs: r ? r.hookStart - spawn : null,
        readyMs: ev('ready'),
        windowMs: ev('webContentsCreated'),
        navigationMs: to !== null ? to - spawn : ev('navigationStart'),
        dclMs: abs(c?.nav?.domContentLoadedEventEnd),
        fcpMs: abs(fcp),
        loadingStartMs: abs(loading[0]?.[0]),
        loadingEndMs: abs(loadingEndRel),
        loadingIntervals: loading.length,
        navToPageMs: content,
        navToLoadingEndMs: loadingEndRel,
        pageAfterLoadingMs: content !== null && loadingEndRel !== null ? content - loadingEndRel : null,
        bundleLoaderShown: bl.length > 0,
        bundleLoaderMs: bl.reduce((s, [x, y]) => s + ((y ?? content ?? x) - x), 0),
        longTaskMsBeforeLoadingEnd: lt.reduce((s, [, du]) => s + du, 0),
        longTasksBeforeLoadingEnd: lt.length,
        mainCpuMs: r?.mainCpuMs ?? null,
        rendererCpuMs: r?.processes ? cpuOf('Tab') : null,
        gpuCpuMs: r?.processes ? cpuOf('GPU') : null,
        utilityCpuMs: r?.processes ? cpuOf('Utility') : null,
        processes: (r?.processes ?? []).map(p => `${p.type}${p.service ? `:${p.service}` : ''}`),
        store: c?.store ?? null,
        // first seen in the store during the settle, ms since the spawn; at the page's time when already there
        transportSeenMs: Object.fromEntries(Object.entries(r?.transportsSeen ?? {}).map(([t, e]) => [t, e - spawn])),
        // Suite's lifecycle marks and, from PR 35672 on, their measures, ms since the spawn like the rest;
        // the first entry of a name, as the app's own reader takes it
        marks: Object.fromEntries(
            (c?.marks ?? [])
                .filter(([n]) => n.startsWith('suite:'))
                .map(([n, t]): [string, number | null] => [n, abs(t)])
                .reverse(),
        ),
        measures: Object.fromEntries(
            (c?.measures ?? [])
                .map(([n, s, du]): [string, MeasureBounds] => [n, { start: abs(s), end: abs(s + du) }])
                .reverse(),
        ),
        // relative to the renderer's time origin: Sentry starts a measure's span here
        requestStartMs: c?.nav?.requestStart ?? null,
        calibMs: T?.calibMs ?? null,
        heapMiB: c?.heapMiB ?? null,
        href: c?.href ?? null,
        exitMs: b.exitEpoch - spawn,
        exit: b.exit,
        leftovers: b.leftovers,
        warmLaunches,
        raw: {
            events: r?.events,
            hookStart: r?.hookStart,
            initScriptRegistered: r?.initScriptRegistered,
            timeOrigin: to,
            spawn,
            loading,
            bundle: bl,
            longtasks: T?.longtasks,
        },
    };
};

interface DesktopSessionRecord {
    meta: {
        platform: 'desktop';
        out: string;
        side: 'A' | 'B';
        label: string;
        sha: string;
        otherLabel: string;
        otherSha: string;
        case: 'cold' | 'warm';
        route: string;
        rate: number;
        k: number;
        inject: number;
        injectFile: string | null;
        warmLaunches: number;
        profile: string;
        profileMeta: ProfileMeta | null;
        transport: 'own' | 'emulator' | null;
        bridge: BridgeProbe | null;
        device: EmulatorMeta | null;
        electron: string;
        appDir: string;
        spec: SessionSpec;
        startedAt: string;
        endedAt?: string;
        power: PowerState;
        powerEnd?: PowerState;
        loadavg: number[];
        argv: string[];
        commitInBundle?: CommitProof;
    };
    iterations: DesktopIteration[];
    complete: boolean;
}

const record: DesktopSessionRecord = {
    meta: {
        platform: 'desktop',
        out: path.resolve(a.out),
        side: a.side,
        label: side.name,
        sha: side.sha,
        otherLabel: other.name,
        otherSha: other.sha,
        case: a.case,
        route: '/',
        rate: 1,
        k: a.k,
        inject: INJECT,
        injectFile: INJECT > 0 ? entry : null,
        warmLaunches: a.case === 'warm' ? a.warmLaunches : 0,
        profile: TEMPLATE,
        profileMeta: templateMeta,
        transport: null,
        bridge: null,
        device: null,
        electron: side.electron,
        appDir: side.appDir,
        spec: {
            route: spec.route,
            routeName: spec.routeName,
            page: spec.page,
            group: spec.group,
            content: spec.content,
            testids: spec.testids,
            testidsTotal: spec.testidsTotal,
            from: `${side.web.name} page map`,
        },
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

// the transport the machine offers decides whether the emulator is locked too
const found = await bridgeState();
const rawTransport = a.transport === 'auto' ? found.state : a.transport;
if (found.state !== rawTransport && !(rawTransport === 'emulator' && found.state === 'held')) {
    throw new Error(
        `--transport ${rawTransport}, but 127.0.0.1:21328 is ${found.state} (${JSON.stringify(found.probe)}): the machine changed since the plan started`,
    );
}
if (rawTransport === 'external')
    throw new Error(
        `another Trezor Bridge answers on 127.0.0.1:21328 (${JSON.stringify(found.probe)}): an installed Trezor Suite or trezord? Quit it — desktop boots would time that Bridge`,
    );
if (rawTransport !== 'own' && rawTransport !== 'emulator')
    throw new Error(`127.0.0.1:21328 is ${rawTransport}: nothing to boot against`);
const transport: 'own' | 'emulator' = rawTransport;
const templateEmulator = templateMeta?.emulator ?? null;
if (transport === 'emulator' && !templateEmulator?.deviceId)
    throw new Error(
        `the rig's emulator answers on 127.0.0.1:21328, so the app will connect it: the profile must remember that device (${TEMPLATE}.json has no emulator.deviceId) — prep.ts --platform desktop --device`,
    );
record.meta.transport = transport;
record.meta.bridge = found.probe;

const who = {
    kind: 'session',
    run: `bundle-ab ${path.basename(path.resolve(a.out))}`,
    label: `load desktop ${a.side} ${a.case}`,
};
// the order every skill takes them in: the machine first, then the emulator
const lock = locks.slotOff()
    ? null
    : await locks.acquire('machine', who, {
          onWait: ({ ahead, holder }) => log(`queued: ${ahead} ahead, held by ${locks.holderText(holder)}`),
      });
const emulatorLock =
    transport === 'emulator'
        ? await locks.acquire('emulator', who, {
              onWait: ({ holder }) => log(`waiting for the emulator: ${locks.holderText(holder)}`),
          })
        : null;
try {
    if (transport === 'emulator') {
        if (!templateEmulator)
            throw new Error(
                `emulator transport needs emulator metadata in ${TEMPLATE}.json (prep.ts --platform desktop --device)`,
            );
        record.meta.device = await ensureDevice(templateEmulator);
        log(`device: ${JSON.stringify(record.meta.device)}`);
    }
    electronBinary(side.electron);
    const p = desktopCommitProof(side, other);
    record.meta.commitInBundle = p;
    if (!p.own || p.other || !p.mainOwn || p.mainOther)
        throw new Error(
            `build proof failed: ${side.name} carries ${JSON.stringify(p)} (renderer files with its own / the other commit, main process own / other)`,
        );
    log(
        `${side.name}: Electron ${side.electron} · transport ${transport} · page ${spec.page ?? '(group)'} · content ${spec.content === 'auto' ? `${spec.testidsTotal} page testids` : spec.content}${INJECT && entry ? ` · control holds ${entry}` : ''}`,
    );
    const sessionDir = path.join(os.tmpdir(), `bundle-ab-desktop-${process.pid}`);
    for (let i = 0; i < a.k; i += 1) {
        const inj = INJECT > 0 && [false, true, true, false][i % 4] ? INJECT : 0;
        const dir = path.join(sessionDir, `it${i}`);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(sessionDir, { recursive: true });
        execFileSync('cp', ['-cR', TEMPLATE, dir]);
        clearDesktopCaches(dir);
        const common = { side, userDataDir: dir, testids: spec.testids, settleMs: a.settleMs, timeoutMs: a.timeoutMs };
        const warm: WarmLaunchRecord[] = [];
        if (a.case === 'warm') {
            for (let w = 0; w < a.warmLaunches; w += 1) {
                const d = derive(await launchBoot(common), 0, w, []);
                warm.push({ timeToPageMs: d.timeToPageMs, timedOut: d.timedOut, leftovers: d.leftovers });
            }
        }
        // the control's handler serves file:// on every launch of a control session, holding only on I launches
        const b = await launchBoot({ ...common, inject: INJECT > 0 && entry ? { file: entry, ms: inj } : null });
        const it = derive(b, inj, i, warm);
        record.iterations.push(it);
        save();
        fs.rmSync(dir, { recursive: true, force: true });
        const f = (v: number | null | undefined): string => (typeof v === 'number' ? v.toFixed(0) : '–');
        const st = it.store;
        log(
            `${a.side} desktop ${a.case} #${i}${inj ? ` +${inj}ms` : ''}: page ${f(it.timeToPageMs)} (${it.contentTestid ?? '–'}) · main ${f(it.mainStartMs)} · ready ${f(it.readyMs)} · window ${f(it.windowMs)} · navigation ${f(it.navigationMs)} · DCL ${f(it.dclMs)} · loading end ${f(it.loadingEndMs)} · suite:interactive ${f(it.marks['suite:interactive'])} · transports ${(st?.transports ?? []).map(t => t.type ?? '').join('+') || '–'} · devices ${String(st?.connected ?? '–')}/${String(st?.devices ?? '–')}${it.injectedServed ? ` · held ${it.injectedServed}` : ''}${it.leftovers ? ` · ${it.leftovers} LEFTOVER processes killed` : ''}${it.errors.length ? ` · ERRORS ${it.errors.join('; ').slice(0, 200)}` : ''}${it.timedOut ? ` · TIMEOUT ${it.timedOut}` : ''}`,
        );
    }
    fs.rmSync(sessionDir, { recursive: true, force: true });
    record.meta.powerEnd = rig.powerState();
    record.meta.endedAt = new Date().toISOString();
    record.complete = true;
    save();
} finally {
    if (emulatorLock) emulatorLock.release();
    if (lock) lock.release();
}
process.exit(0);
