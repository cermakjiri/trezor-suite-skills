/**
 * Aggregate the loading sessions: per session the median over its boots (injected and timed-out
 * boots left out), per side the median of session medians, Δ B−A, the separation (every session
 * median of one side beyond every one of the other) and the permutation p over session medians.
 * A direction is called only when the sessions separate fully and p ≤ 0.1 (4 v 4 separated is
 * p 0.029; 2 v 2 can never be called). The control pass reports how much of the injected delay
 * each side's time to page absorbed. Web and desktop passes (boot-desktop.mjs, meta.platform)
 * get a section each: desktop times count from the spawn of the Electron process and split into
 * the main process, the renderer spawn and the renderer boot. Each section also reports Suite's
 * lifecycle marks (suite:init, suite:ready, suite:interactive) when a build sets them, checks the
 * measures PR 35672 adds, and gives the steps as Sentry times them.
 *
 *   node agg.mjs --out <dir>     → <out>/load/summary.json, <out>/load/report.md (also printed)
 */
import fs from 'node:fs';
import path from 'node:path';
import { cli, rig, loadDir } from './lib.mjs';

const a = cli({ out: { required: true } }, 'node agg.mjs --out <dir>');
const LOAD = loadDir(a.out);
const SESSIONS = path.join(LOAD, 'sessions');
const { median, permutationP, separated, called, LANDED_PCT } = rig;

const byPass = {};
for (const f of fs.readdirSync(SESSIONS).filter(x => /^[a-z0-9_]+-\d+-[AB]\.json$/.test(x))) {
    const [pass, n, side] = f.replace('.json', '').split('-');
    const rec = JSON.parse(fs.readFileSync(path.join(SESSIONS, f), 'utf8'));
    if (!rec.complete) continue;
    (byPass[pass] ||= []).push({ pass, n: Number(n), side, rec });
}
if (!Object.keys(byPass).length) throw new Error(`no complete sessions in ${SESSIONS}`);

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
];
// desktop: every time is ms since the spawn of the Electron process (boot-desktop.mjs)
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
];
/**
 * Suite's lifecycle marks, in each platform's base (web: ms from the navigation start, desktop: ms from the spawn),
 * the phases between them, and the step as Sentry times it: PR 35672 adds a measure per mark from the time origin,
 * and Sentry starts that span at the navigation's requestStart.
 */
const MARKS = { suiteInitMs: 'suite:init', suiteReadyMs: 'suite:ready', suiteInteractiveMs: 'suite:interactive' };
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
];
const METRICS = [...new Set([...WEB_METRICS, ...DESKTOP_METRICS, ...LIFECYCLE_METRICS])];
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const diff = (x, y) => (num(x) !== null && num(y) !== null ? y - x : null);
// phases between the desktop milestones, per launch
const phases = it => ({
    ...it,
    mainToWindowMs: diff(it.mainStartMs, it.windowMs),
    windowToNavMs: diff(it.windowMs, it.navigationMs),
    navToDclMs: diff(it.navigationMs, it.dclMs),
    dclToLoadingEndMs: diff(it.dclMs, it.loadingEndMs),
});
const lifecycle = (it, platform) => {
    const marks = it.marks || {};
    const o = { ...it };
    for (const [k, name] of Object.entries(MARKS)) o[k] = num(marks[name]);
    o.dclToSuiteInitMs = diff(it.dclMs, o.suiteInitMs);
    o.suiteInitToReadyMs = diff(o.suiteInitMs, o.suiteReadyMs);
    o.suiteReadyToInteractiveMs = diff(o.suiteReadyMs, o.suiteInteractiveMs);
    o.suiteInteractiveVsLoadingEndMs = diff(it.loadingEndMs, o.suiteInteractiveMs);
    // Sentry sees the renderer's own clock: from its navigation's requestStart
    const origin = platform === 'desktop' ? num(it.navigationMs) : 0;
    const sentry = v =>
        v === null || origin === null || num(it.requestStartMs) === null ? null : v - origin - it.requestStartMs;
    o.sentryInitMs = sentry(o.suiteInitMs);
    o.sentryReadyMs = sentry(o.suiteReadyMs);
    o.sentryInteractiveMs = sentry(o.suiteInteractiveMs);
    o.marked = Object.values(MARKS).every(n => num(marks[n]) !== null);
    // each measure must run from the time origin to its mark (a measure without a mark counts as off)
    const measures = Object.entries(it.measures || {});
    o.measured = measures.length;
    o.measureOffMs = measures.length
        ? Math.max(
              ...measures.map(([n, x]) =>
                  num(marks[n]) === null || origin === null
                      ? Infinity
                      : Math.max(Math.abs(x.end - marks[n]), Math.abs(x.start - origin)),
              ),
          )
        : null;
    return o;
};
const med = xs => {
    const x = xs.filter(v => v !== null);
    return x.length ? median(x) : null;
};
const ok = it => !it.timedOut;

const summary = {};
for (const [pass, sessions] of Object.entries(byPass)) {
    const meta = sessions[0].rec.meta;
    const platform = meta.platform || 'web';
    const isCtl = sessions.some(s => s.rec.meta.inject > 0);
    const res = {
        pass,
        platform,
        meta: {
            case: meta.case,
            route: meta.route,
            rate: meta.rate,
            k: meta.k,
            inject: meta.inject,
            injectFile: meta.injectFile || null,
            profile: path.basename(meta.profile),
            origin: meta.origin || null,
            transport: meta.transport || null,
            electron:
                ['A', 'B']
                    .map(x => sessions.find(s => s.side === x)?.rec.meta.electron)
                    .filter(Boolean)
                    .join(' → ') || null,
            spec: meta.spec,
            A: null,
            B: null,
        },
        sessions: {},
        metrics: {},
        control: null,
    };
    for (const side of ['A', 'B']) {
        const ss = sessions.filter(s => s.side === side).sort((x, y) => x.n - y.n);
        if (ss.length) res.meta[side] = { label: ss[0].rec.meta.label, sha: ss[0].rec.meta.sha };
        res.sessions[side] = ss.map(s => {
            const its = s.rec.iterations.map(it => lifecycle(platform === 'desktop' ? phases(it) : it, platform));
            const plain = its.filter(it => !it.injected && ok(it));
            const o = {
                n: s.n,
                boots: its.length,
                power: s.rec.meta.power && s.rec.meta.power.source,
                commit: s.rec.meta.commitInBundle,
            };
            for (const m of METRICS) o[m] = med(plain.map(it => num(it[m])));
            o.bundleShown = plain.filter(it => it.bundleLoaderShown).length;
            o.bundleVisible = plain.filter(it => it.bundleLoaderVisibleMs > 0).length;
            o.plainBoots = plain.length;
            o.marked = plain.filter(it => it.marked).length;
            o.measured = plain.filter(it => it.measured > 0).length;
            o.measuresPerBoot = [...new Set(plain.filter(it => it.measured > 0).map(it => it.measured))];
            o.measureOffMs = Math.max(0, ...plain.filter(it => it.measured > 0).map(it => it.measureOffMs));
            o.requestStartMs = med(plain.map(it => num(it.requestStartMs)));
            o.timedOut = its.filter(it => it.timedOut).length;
            o.testids = [...new Set(its.map(it => it.contentTestid).filter(Boolean))];
            if (platform === 'desktop') {
                o.initScriptMissed = its.filter(it => it.initScriptMissed).length;
                o.leftovers = its.reduce((x, it) => x + (it.leftovers || 0), 0);
                o.errors = [...new Set(its.flatMap(it => it.errors || []))];
                o.transports = [
                    ...new Set(
                        its.map(it => ((it.store && it.store.transports) || []).map(t => t.type).join('+') || '–'),
                    ),
                ];
                o.devices = [...new Set(its.map(it => (it.store ? `${it.store.connected}/${it.store.devices}` : '?')))];
                o.lifecycle = [...new Set(its.map(it => (it.store && it.store.lifecycle) || '?'))];
                o.transport = s.rec.meta.transport;
                o.injectedServed = its.filter(it => it.injected).map(it => it.injectedServed);
            } else {
                o.wrongPath = its.filter(it => it.path !== s.rec.meta.route).length;
                o.chunkMissing = its.filter(it => it.chunkStartMs === null).length;
                o.pageChunkRequestsMax = Math.max(0, ...its.map(it => it.pageChunkRequests || 0));
                o.jsCacheRatio = med(its.map(it => (it.jsRequests ? it.jsFromCache / it.jsRequests : null)));
                // null: a session recorded before boots counted failed requests
                o.failedRequests = med(its.map(it => num(it.failedRequests)));
                o.failedHosts = [...new Set(its.flatMap(it => Object.keys(it.failedByHost || {})))];
            }
            if (isCtl) {
                const inj = its.filter(it => it.injected && ok(it));
                o.inj = {};
                for (const m of ['timeToPageMs', 'bundleLoaderMs', 'bundleLoaderVisibleMs', 'suiteInteractiveMs'])
                    o.inj[m] = med(inj.map(it => num(it[m])));
                o.injBoots = inj.length;
                o.injBundleShown = inj.filter(it => it.bundleLoaderShown).length;
                const landing = m =>
                    o.inj[m] !== null && o[m] !== null ? ((o.inj[m] - o[m]) / s.rec.meta.inject) * 100 : null;
                o.landingPct = landing('timeToPageMs');
                o.landingInteractivePct = landing('suiteInteractiveMs');
            }
            return o;
        });
    }
    for (const m of METRICS) {
        const av = res.sessions.A.map(s => s[m]).filter(v => v !== null);
        const bv = res.sessions.B.map(s => s[m]).filter(v => v !== null);
        const A = av.length ? median(av) : null;
        const B = bv.length ? median(bv) : null;
        const sep = separated(av, bv);
        const p = av.length >= 2 && bv.length >= 2 ? permutationP(av, bv) : null;
        res.metrics[m] = {
            A,
            B,
            delta: A !== null && B !== null ? B - A : null,
            pct: A ? ((B - A) / Math.abs(A)) * 100 : null,
            sep,
            p,
            called: called({ separated: sep, p }),
            nA: av.length,
            nB: bv.length,
            a: av,
            b: bv,
        };
    }
    if (isCtl) {
        res.control = Object.fromEntries(
            ['A', 'B'].map(side => {
                const ss = res.sessions[side];
                const landingPct = med(ss.map(s => s.landingPct));
                return [
                    side,
                    {
                        landingPct,
                        landed: landingPct !== null && landingPct >= LANDED_PCT[0] && landingPct <= LANDED_PCT[1],
                        landingInteractivePct: med(ss.map(s => s.landingInteractivePct)),
                        injBoots: ss.reduce((x, s) => x + s.injBoots, 0),
                        injBundleShown: ss.reduce((x, s) => x + s.injBundleShown, 0),
                        injBundleVisibleMs: med(ss.map(s => s.inj.bundleLoaderVisibleMs)),
                    },
                ];
            }),
        );
        res.control.valid = res.control.A.landed || res.control.B.landed;
    }
    summary[pass] = res;
}
fs.writeFileSync(path.join(LOAD, 'summary.json'), JSON.stringify(summary, null, 1));

// ------------------------------------------------------------------ report
// rounded before the sign, so −0.3 reads 0 (ms) and ±0 (sms)
const ms = v =>
    v === null || v === undefined
        ? '–'
        : `${Math.round(v) < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
const sms = v =>
    v === null || v === undefined
        ? '–'
        : `${Math.round(v) > 0 ? '+' : Math.round(v) < 0 ? '−' : '±'}${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
const kb = v => (v === null || v === undefined ? '–' : `${(v / 1024).toFixed(0)} KB`);
const verdict = (m, lowerIsBetter = true) => {
    if (!m || m.sep === null) return `no call (${m ? `${m.nA} v ${m.nB} sessions` : 'no data'})`;
    if (!m.called) return `no call (${m.sep}${m.p !== null ? `, p ${m.p.toFixed(3)}` : ''})`;
    const better = (m.sep === 'B lower') === lowerIsBetter;
    return `**B ${better ? 'better' : 'worse'}** (${m.nA} v ${m.nB} separate, p ${m.p.toFixed(3)})`;
};
const shown = (r, side) => {
    const ss = r.sessions[side];
    const n = ss.reduce((x, s) => x + s.bundleShown, 0);
    const of = ss.reduce((x, s) => x + s.plainBoots, 0);
    return `${n}/${of}${n ? `, ${ms(r.metrics.bundleLoaderMs[side])} ms` : ''}`;
};
const ORDER = ['cold', 'thr', 'warm', 'cold4x', 'connect', 'dcold', 'dwarm'];
const isControl = x => x === 'ctl' || x === 'dctl';
const passes = Object.keys(summary).sort((x, y) => {
    const ix = ORDER.indexOf(x) < 0 ? (isControl(x) ? 99 : 50) : ORDER.indexOf(x);
    const iy = ORDER.indexOf(y) < 0 ? (isControl(y) ? 99 : 50) : ORDER.indexOf(y);
    return ix - iy || x.localeCompare(y);
});
const webPasses = passes.filter(p => summary[p].platform !== 'desktop');
const desktopPasses = passes.filter(p => summary[p].platform === 'desktop');
const CASES = { cold: 'cold cache', throttled: 'cold cache, Fast 4G', warm: 'warm cache (3rd visit)' };
const DESKTOP_CASES = { cold: 'cold launch', warm: 'warm launch (3rd)' };
const label = r =>
    r.platform === 'desktop'
        ? `${r.pass}: ${DESKTOP_CASES[r.meta.case] || r.meta.case}${r.meta.rate !== 1 ? `, renderer ${r.meta.rate}x CPU` : ''}${r.meta.inject ? `, +${r.meta.inject} ms on ${r.meta.injectFile || 'the entry chunk'}` : ''}${r.meta.profile !== 'desktop-wallet' ? `, profile ${r.meta.profile}` : ''}`
        : `${r.pass}: ${CASES[r.meta.case] || r.meta.case}, ${r.meta.rate}x CPU, ${r.meta.route}` +
          `${r.meta.inject ? `, +${r.meta.inject} ms on the page chunk` : ''}${r.meta.profile !== 'wallet' ? `, profile ${r.meta.profile}` : ''}` +
          `${/emulator/.test(r.meta.transport || '') ? ', emulator connected through the Bridge' : ''}`;
const L = [];
const metricTable = (r, keys) => {
    L.push('');
    L.push('| metric | A | B | Δ | sessions |');
    L.push('|---|---|---|---|---|');
    for (const k of keys) {
        const x = r.metrics[k];
        if (!x || (x.A === null && x.B === null)) continue;
        const isBytes = /bytes/i.test(k) && k !== 'requestsBeforePage';
        L.push(
            `| ${k} | ${isBytes ? kb(x.A) : ms(x.A)} | ${isBytes ? kb(x.B) : ms(x.B)} | ${isBytes ? (x.delta === null ? '–' : `${x.delta >= 0 ? '+' : '−'}${(Math.abs(x.delta) / 1024).toFixed(1)} KB`) : sms(x.delta)} | ${x.sep || '–'}${x.p !== null && x.p !== undefined ? `, p ${x.p.toFixed(3)}` : ''} |`,
        );
    }
};
const interactiveLanding = c =>
    c.A.landingInteractivePct === null && c.B.landingInteractivePct === null
        ? ''
        : ` · suite:interactive absorbs A ${ms(c.A.landingInteractivePct)} %, B ${ms(c.B.landingInteractivePct)} %`;
const controlLine = (c, what) =>
    `**Positive control** (${what}): A absorbs ${ms(c.A.landingPct)} % of the delay in time to page, B ${ms(c.B.landingPct)} %${interactiveLanding(c)} · ${c.valid ? `the instrument sees the delay (a side lands within ${LANDED_PCT.join('–')} %)` : `**NOT VALID**: neither side lands within ${LANDED_PCT.join('–')} % — the timings above cannot be trusted`}`;
const bootsOf = (ps, side, k) =>
    ps.reduce((x, p) => x + summary[p].sessions[side].reduce((y, s) => y + (s[k] || 0), 0), 0);
const lifecycleBlock = (ps, platform) => {
    const rows = ps.filter(p => !isControl(p));
    const has = side => bootsOf(ps, side, 'marked') > 0;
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
        `Suite's own User Timing marks, ms from ${platform === 'desktop' ? 'the spawn' : 'the navigation start'}: \`suite:init\` initThunk started (consent resolved, store hydrated), \`suite:ready\` initThunk finished (connect and the backends up), \`suite:interactive\` the loading screen made way for the app.${[
            'A',
            'B',
        ]
            .filter(x => !has(x))
            .map(x => ` **${x} sets none**: built before the marks existed.`)
            .join('')}`,
    );
    L.push('');
    L.push(
        '| pass | suite:init A → B | suite:ready A → B | suite:interactive A → B | Δ interactive | call | init → ready A / B | ready → interactive A / B |',
    );
    L.push('|---|---|---|---|---|---|---|---|');
    for (const p of rows) {
        const m = summary[p].metrics;
        L.push(
            `| ${label(summary[p])} | ${ms(m.suiteInitMs.A)} → ${ms(m.suiteInitMs.B)} | ${ms(m.suiteReadyMs.A)} → ${ms(m.suiteReadyMs.B)} | ${ms(m.suiteInteractiveMs.A)} → ${ms(m.suiteInteractiveMs.B)} | ${sms(m.suiteInteractiveMs.delta)} | ${verdict(m.suiteInteractiveMs)} | ${ms(m.suiteInitToReadyMs.A)} / ${ms(m.suiteInitToReadyMs.B)} | ${ms(m.suiteReadyToInteractiveMs.A)} / ${ms(m.suiteReadyToInteractiveMs.B)} |`,
        );
    }
    const checks = ['A', 'B'].map(side => {
        const ss = ps.flatMap(p => summary[p].sessions[side]);
        const measured = bootsOf(ps, side, 'measured');
        const off = Math.max(0, ...ss.map(s => s.measureOffMs));
        const how = !Number.isFinite(off)
            ? '**a measure without its mark**'
            : off > 1
              ? `**up to ${ms(off)} ms off the time origin or the mark**`
              : 'each from the time origin to its mark';
        return `${side} marks on ${bootsOf(ps, side, 'marked')}/${bootsOf(ps, side, 'plainBoots')} plain boots, measures ${measured ? `on ${measured} (${[...new Set(ss.flatMap(s => s.measuresPerBoot))].join('/')} per boot, ${how})` : 'none'}`;
    });
    const vs = rows.filter(
        p =>
            summary[p].metrics.suiteInteractiveVsLoadingEndMs.nA +
                summary[p].metrics.suiteInteractiveVsLoadingEndMs.nB >
            0,
    );
    L.push('');
    L.push(
        `Checks: ${checks.join(' · ')}${vs.length ? ` · suite:interactive − InitialLoading end A / B: ${vs.map(p => `${p} ${sms(summary[p].metrics.suiteInteractiveVsLoadingEndMs.A)} / ${sms(summary[p].metrics.suiteInteractiveVsLoadingEndMs.B)}`).join(', ')}` : ''}.`,
    );
    const sentry = rows.filter(
        p => summary[p].metrics.sentryInteractiveMs.nA + summary[p].metrics.sentryInteractiveMs.nB > 0,
    );
    if (sentry.length) {
        const rs = side => med(ps.flatMap(p => summary[p].sessions[side].map(s => s.requestStartMs)));
        L.push('');
        L.push(
            `As Sentry times them (from PR 35672, a measure's span starts at the ${platform === 'desktop' ? "renderer's " : ''}navigation requestStart: A ${ms(rs('A'))} ms, B ${ms(rs('B'))} ms after the time origin): suite:interactive ${sentry.map(p => `${p} ${ms(summary[p].metrics.sentryInteractiveMs.A)} → ${ms(summary[p].metrics.sentryInteractiveMs.B)}`).join(', ')}; init and ready are in summary.json.`,
        );
    }
};

if (webPasses.length) {
    const any = summary[webPasses[0]];
    const origins = [...new Set(webPasses.map(p => summary[p].meta.origin).filter(Boolean))];
    // sessions recorded before boots named their transport ran against whatever Bridge was up
    const untold = webPasses.some(p => !summary[p].meta.transport);
    L.push(
        `## Loading speed — web, release builds: A = ${any.meta.A?.label} ${any.meta.A?.sha?.slice(0, 10)} → B = ${any.meta.B?.label} ${any.meta.B?.sha?.slice(0, 10)}`,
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
    for (const p of webPasses.filter(x => x !== 'ctl')) {
        const r = summary[p];
        const m = r.metrics;
        L.push(
            `| ${label(r)} | ${ms(m.timeToPageMs.A)} → ${ms(m.timeToPageMs.B)} | ${sms(m.timeToPageMs.delta)} | ${verdict(m.timeToPageMs)} | ${shown(r, 'A')} / ${shown(r, 'B')} | ${sms(m.chunkStartVsLoadingEndMs.A)} / ${sms(m.chunkStartVsLoadingEndMs.B)} | ${sms(m.loadingEndMs.delta)} (${m.loadingEndMs.called ? `**${m.loadingEndMs.sep}**` : m.loadingEndMs.sep || '–'}) | ${kb(m.jsBytesBeforePage.A)} → ${kb(m.jsBytesBeforePage.B)} |`,
        );
    }
    if (summary.ctl) {
        const c = summary.ctl.control;
        L.push('');
        L.push(
            `**Positive control** (page chunk ${summary.ctl.meta.spec.pageChunk} held ${summary.ctl.meta.inject} ms on boots 1, 2 of every 4): A absorbs ${ms(c.A.landingPct)} % of the delay in time to page, B ${ms(c.B.landingPct)} %${interactiveLanding(c)} · BundleLoader in injected boots A ${c.A.injBundleShown}/${c.A.injBoots}, B ${c.B.injBundleShown}/${c.B.injBoots} · ${c.valid ? `the instrument sees a page-chunk delay (a side lands within ${LANDED_PCT.join('–')} %)` : `**NOT VALID**: neither side lands within ${LANDED_PCT.join('–')} % — the timings above cannot be trusted`}.`,
        );
    }
    lifecycleBlock(webPasses, 'web');
    L.push('');
    L.push('### Details per pass');
    for (const p of webPasses) {
        const r = summary[p];
        L.push('');
        L.push(
            `**${label(r)}** — ${r.sessions.A.length} v ${r.sessions.B.length} sessions × k ${r.meta.k} · page ${r.meta.spec.page || '–'} → group ${r.meta.spec.group}, chunks ${r.meta.spec.chunkIds.join(', ')} (page chunk ${r.meta.spec.pageChunk})`,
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
        for (const side of ['A', 'B']) {
            const ss = r.sessions[side];
            const sumOf = k => ss.reduce((x, s) => x + s[k], 0);
            const proofs = ss.map(s => (s.commit ? `${s.commit.own}/${s.commit.other}` : '?')).join(' ');
            const failedHosts = [...new Set(ss.flatMap(s => s.failedHosts))];
            L.push('');
            L.push(
                `${side} checks: timeouts ${sumOf('timedOut')} · wrong path ${sumOf('wrongPath')} · page chunk never requested ${sumOf('chunkMissing')} · max requests of the page chunk ${Math.max(0, ...ss.map(s => s.pageChunkRequestsMax))} · failed requests per boot ${ss.every(s => s.failedRequests === null) ? 'not recorded' : ss.map(s => (s.failedRequests === null ? '?' : s.failedRequests)).join(' ')}${failedHosts.length ? ` (**${failedHosts.join(', ')}**)` : ''} · JS from cache ${ss.map(s => (s.jsCacheRatio === null ? '–' : s.jsCacheRatio.toFixed(2))).join(' ')} · power ${[...new Set(ss.map(s => s.power))].join(',')} · commit in served JS own/other ${proofs} · page shown by ${[...new Set(ss.flatMap(s => s.testids))].join(', ') || '–'}`,
            );
        }
    }
    L.push('');
    L.push(
        'KB are 1024 bytes of brotli-compressed transfer. A call needs every session median of one side beyond every one of the other and p ≤ 0.1.',
    );
}

// ------------------------------------------------------------------ desktop
if (desktopPasses.length) {
    const any = summary[desktopPasses[0]];
    const transports = [...new Set(desktopPasses.map(p => summary[p].meta.transport))];
    const electrons = [...new Set(desktopPasses.map(p => summary[p].meta.electron))];
    if (L.length) L.push('');
    L.push(
        `## Loading speed — desktop, release builds: A = ${any.meta.A?.label} ${any.meta.A?.sha?.slice(0, 10)} → B = ${any.meta.B?.label} ${any.meta.B?.sha?.slice(0, 10)}`,
    );
    L.push('');
    L.push(
        'Median of session medians, ms from the spawn of the Electron process, ABBA sessions. "Page" is the first element only the page defines (its testids from the web build\'s page chunk: the same source); "InitialLoading end" is when `@suite/loading` left the DOM.',
    );
    L.push(
        `Unpacked release app (dist/ + build/, no asar), Electron ${electrons.join(', ')}. ${transports.map(t => (t === 'own' ? 'Nothing answered on 127.0.0.1:21328: the app started its bundled Bridge and found no device.' : t === 'emulator' ? "The rig's trezor-user-env Bridge answered on 127.0.0.1:21328: the app used it, with the emulator connected (the remembered device: the loading screen does not wait for it)." : `Transport ${t}.`)).join(' ')}`,
    );
    L.push('');
    L.push(
        '| pass | time to page A → B | Δ | call | process → window A / B | window → navigation A / B | navigation → InitialLoading end A / B | InitialLoading end Δ | page after InitialLoading A / B |',
    );
    L.push('|---|---|---|---|---|---|---|---|---|');
    for (const p of desktopPasses.filter(x => !isControl(x))) {
        const r = summary[p];
        const m = r.metrics;
        L.push(
            `| ${label(r)} | ${ms(m.timeToPageMs.A)} → ${ms(m.timeToPageMs.B)} | ${sms(m.timeToPageMs.delta)} | ${verdict(m.timeToPageMs)} | ${ms(m.windowMs.A)} / ${ms(m.windowMs.B)} | ${ms(m.windowToNavMs.A)} / ${ms(m.windowToNavMs.B)} | ${ms(m.navToLoadingEndMs.A)} / ${ms(m.navToLoadingEndMs.B)} | ${sms(m.loadingEndMs.delta)} (${m.loadingEndMs.called ? `**${m.loadingEndMs.sep}**` : m.loadingEndMs.sep || '–'}) | ${ms(m.pageAfterLoadingMs.A)} / ${ms(m.pageAfterLoadingMs.B)} |`,
        );
    }
    for (const p of desktopPasses.filter(isControl)) {
        const r = summary[p];
        L.push('');
        L.push(
            `${controlLine(r.control, `${r.meta.injectFile || 'the entry chunk'} held ${r.meta.inject} ms on launches 1, 2 of every 4`)}.`,
        );
    }
    lifecycleBlock(desktopPasses, 'desktop');
    L.push('');
    L.push('### Details per desktop pass');
    for (const p of desktopPasses) {
        const r = summary[p];
        L.push('');
        L.push(
            `**${label(r)}** — ${r.sessions.A.length} v ${r.sessions.B.length} sessions × k ${r.meta.k} · page ${r.meta.spec.page || '–'} (${r.meta.spec.content === 'auto' ? `${r.meta.spec.testidsTotal} page testids` : r.meta.spec.content})`,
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
        for (const side of ['A', 'B']) {
            const ss = r.sessions[side];
            const sumOf = k => ss.reduce((x, s) => x + s[k], 0);
            const proofs = ss
                .map(s =>
                    s.commit
                        ? `${s.commit.own}/${s.commit.other}${s.commit.mainOwn ? '' : ' **main lacks its commit**'}${s.commit.mainOther ? " **main has the other side's**" : ''}`
                        : '?',
                )
                .join(' ');
            const errors = [...new Set(ss.flatMap(s => s.errors))];
            L.push('');
            L.push(
                `${side} checks: timeouts ${sumOf('timedOut')} · init script missed ${sumOf('initScriptMissed')} · leftover processes killed ${sumOf('leftovers')} · transports ${[...new Set(ss.flatMap(s => s.transports))].join(', ')} · devices connected/known ${[...new Set(ss.flatMap(s => s.devices))].join(', ')} · lifecycle ${[...new Set(ss.flatMap(s => s.lifecycle))].join(', ')}${r.control ? ` · held launches served the file ${ss.flatMap(s => s.injectedServed).join(' ')}` : ''} · power ${[...new Set(ss.map(s => s.power))].join(',')} · renderer files with the commit own/other per session ${proofs} (dist/app.js checked too) · page shown by ${[...new Set(ss.flatMap(s => s.testids))].join(', ') || '–'}${errors.length ? ` · **errors** ${errors.slice(0, 4).join('; ')}` : ''}`,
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
