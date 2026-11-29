/**
 * Aggregate the loading sessions: per session the median over its boots (injected and timed-out
 * boots left out), per side the median of session medians, Δ B−A, the separation (every session
 * median of one side beyond every one of the other) and the permutation p over session medians.
 * A direction is called only when the sessions separate fully and p ≤ 0.1 (4 v 4 separated is
 * p 0.029; 2 v 2 can never be called). The control pass reports how much of the injected delay
 * each side's time to page absorbed.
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

const METRICS = [
    'timeToPageMs', 'timeToPageFrameMs', 'loadingEndMs', 'pageAfterLoadingMs', 'chunkStartMs', 'chunkEndMs', 'chunkStartVsLoadingEndMs',
    'chunkEndVsLoadingEndMs', 'bundleLoaderMs', 'bundleLoaderVisibleMs', 'longTaskMsBeforeLoadingEnd', 'fcpMs', 'calibMs', 'heapMiB',
    'bytesBeforePage', 'jsBytesBeforePage', 'jsDecodedBeforePage', 'requestsBeforePage', 'bytesTotal',
];
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const med = xs => {
    const x = xs.filter(v => v !== null);
    return x.length ? median(x) : null;
};
const ok = it => !it.timedOut;

const summary = {};
for (const [pass, sessions] of Object.entries(byPass)) {
    const meta = sessions[0].rec.meta;
    const isCtl = sessions.some(s => s.rec.meta.inject > 0);
    const res = { pass, meta: { case: meta.case, route: meta.route, rate: meta.rate, k: meta.k, inject: meta.inject, profile: path.basename(meta.profile), origin: meta.origin, transport: meta.transport || null, spec: meta.spec, A: null, B: null }, sessions: {}, metrics: {}, control: null };
    for (const side of ['A', 'B']) {
        const ss = sessions.filter(s => s.side === side).sort((x, y) => x.n - y.n);
        if (ss.length) res.meta[side] = { label: ss[0].rec.meta.label, sha: ss[0].rec.meta.sha };
        res.sessions[side] = ss.map(s => {
            const its = s.rec.iterations;
            const plain = its.filter(it => !it.injected && ok(it));
            const o = { n: s.n, boots: its.length, power: s.rec.meta.power && s.rec.meta.power.source, commit: s.rec.meta.commitInBundle };
            for (const m of METRICS) o[m] = med(plain.map(it => num(it[m])));
            o.bundleShown = plain.filter(it => it.bundleLoaderShown).length;
            o.bundleVisible = plain.filter(it => it.bundleLoaderVisibleMs > 0).length;
            o.plainBoots = plain.length;
            o.timedOut = its.filter(it => it.timedOut).length;
            o.wrongPath = its.filter(it => it.path !== s.rec.meta.route).length;
            o.chunkMissing = its.filter(it => it.chunkStartMs === null).length;
            o.pageChunkRequestsMax = Math.max(0, ...its.map(it => it.pageChunkRequests || 0));
            o.jsCacheRatio = med(its.map(it => (it.jsRequests ? it.jsFromCache / it.jsRequests : null)));
            o.testids = [...new Set(its.map(it => it.contentTestid).filter(Boolean))];
            // null: a session recorded before boots counted failed requests
            o.failedRequests = med(its.map(it => num(it.failedRequests)));
            o.failedHosts = [...new Set(its.flatMap(it => Object.keys(it.failedByHost || {})))];
            if (isCtl) {
                const inj = its.filter(it => it.injected && ok(it));
                o.inj = {};
                for (const m of ['timeToPageMs', 'bundleLoaderMs', 'bundleLoaderVisibleMs']) o.inj[m] = med(inj.map(it => num(it[m])));
                o.injBoots = inj.length;
                o.injBundleShown = inj.filter(it => it.bundleLoaderShown).length;
                o.landingPct = o.inj.timeToPageMs !== null && o.timeToPageMs !== null ? ((o.inj.timeToPageMs - o.timeToPageMs) / s.rec.meta.inject) * 100 : null;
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
        res.metrics[m] = { A, B, delta: A !== null && B !== null ? B - A : null, pct: A ? ((B - A) / Math.abs(A)) * 100 : null, sep, p, called: called({ separated: sep, p }), nA: av.length, nB: bv.length, a: av, b: bv };
    }
    if (isCtl) {
        res.control = Object.fromEntries(['A', 'B'].map(side => {
            const ss = res.sessions[side];
            const landingPct = med(ss.map(s => s.landingPct));
            return [side, { landingPct, landed: landingPct !== null && landingPct >= LANDED_PCT[0] && landingPct <= LANDED_PCT[1], injBoots: ss.reduce((x, s) => x + s.injBoots, 0), injBundleShown: ss.reduce((x, s) => x + s.injBundleShown, 0), injBundleVisibleMs: med(ss.map(s => s.inj.bundleLoaderVisibleMs)) }];
        }));
        res.control.valid = res.control.A.landed || res.control.B.landed;
    }
    summary[pass] = res;
}
fs.writeFileSync(path.join(LOAD, 'summary.json'), JSON.stringify(summary, null, 1));

// ------------------------------------------------------------------ report
const ms = v => (v === null || v === undefined ? '–' : `${v < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString('en-US')}`);
const sms = v => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(Math.round(v)).toLocaleString('en-US')}`);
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
const ORDER = ['cold', 'thr', 'warm', 'cold4x', 'connect'];
const passes = Object.keys(summary).sort((x, y) => {
    const ix = ORDER.indexOf(x) < 0 ? (x === 'ctl' ? 99 : 50) : ORDER.indexOf(x);
    const iy = ORDER.indexOf(y) < 0 ? (y === 'ctl' ? 99 : 50) : ORDER.indexOf(y);
    return ix - iy || x.localeCompare(y);
});
const CASES = { cold: 'cold cache', throttled: 'cold cache, Fast 4G', warm: 'warm cache (3rd visit)' };
const label = r =>
    `${r.pass}: ${CASES[r.meta.case] || r.meta.case}, ${r.meta.rate}x CPU, ${r.meta.route}` +
    `${r.meta.inject ? `, +${r.meta.inject} ms on the page chunk` : ''}${r.meta.profile !== 'wallet' ? `, profile ${r.meta.profile}` : ''}` +
    `${/emulator/.test(r.meta.transport || '') ? ', emulator connected through the Bridge' : ''}`;
const any = Object.values(summary)[0];
const origins = [...new Set(Object.values(summary).map(r => r.meta.origin).filter(Boolean))];
// sessions recorded before boots named their transport ran against whatever Bridge was up
const untold = Object.values(summary).some(r => !r.meta.transport);
const L = [];
L.push(`## Loading speed — web, release builds: A = ${any.meta.A?.label} ${any.meta.A?.sha?.slice(0, 10)} → B = ${any.meta.B?.label} ${any.meta.B?.sha?.slice(0, 10)}`);
L.push('');
L.push('Median of session medians (ms, KB brotli on the wire), ABBA sessions. "Page" is the first element only the page chunk defines; "InitialLoading end" is when `@suite/loading` left the DOM.');
L.push(`Served on ${origins.join(', ') || '?'}. ${untold ? '**Recorded before boots fixed their transport**: if a Bridge with a stopped emulator was in reach, every InitialLoading end carries its 4 s `/enumerate`.' : 'No Trezor Bridge in reach unless a pass names the emulator: Suite starts WebUSB with no device.'}`);
L.push('');
L.push('| pass | time to page A → B | Δ | call | BundleLoader shown A / B | page-chunk request vs InitialLoading end A / B | InitialLoading end Δ | JS before page A → B |');
L.push('|---|---|---|---|---|---|---|---|');
for (const p of passes.filter(x => x !== 'ctl')) {
    const r = summary[p];
    const m = r.metrics;
    L.push(`| ${label(r)} | ${ms(m.timeToPageMs.A)} → ${ms(m.timeToPageMs.B)} | ${sms(m.timeToPageMs.delta)} | ${verdict(m.timeToPageMs)} | ${shown(r, 'A')} / ${shown(r, 'B')} | ${sms(m.chunkStartVsLoadingEndMs.A)} / ${sms(m.chunkStartVsLoadingEndMs.B)} | ${sms(m.loadingEndMs.delta)} (${m.loadingEndMs.called ? `**${m.loadingEndMs.sep}**` : m.loadingEndMs.sep || '–'}) | ${kb(m.jsBytesBeforePage.A)} → ${kb(m.jsBytesBeforePage.B)} |`);
}
if (summary.ctl) {
    const c = summary.ctl.control;
    L.push('');
    L.push(`**Positive control** (page chunk ${summary.ctl.meta.spec.pageChunk} held ${summary.ctl.meta.inject} ms on boots 1, 2 of every 4): A absorbs ${ms(c.A.landingPct)} % of the delay in time to page, B ${ms(c.B.landingPct)} % · BundleLoader in injected boots A ${c.A.injBundleShown}/${c.A.injBoots}, B ${c.B.injBundleShown}/${c.B.injBoots} · ${c.valid ? `the instrument sees a page-chunk delay (a side lands within ${LANDED_PCT.join('–')} %)` : `**NOT VALID**: neither side lands within ${LANDED_PCT.join('–')} % — the timings above cannot be trusted`}.`);
}
L.push('');
L.push('### Details per pass');
for (const p of passes) {
    const r = summary[p];
    L.push('');
    L.push(`**${label(r)}** — ${r.sessions.A.length} v ${r.sessions.B.length} sessions × k ${r.meta.k} · page ${r.meta.spec.page || '–'} → group ${r.meta.spec.group}, chunks ${r.meta.spec.chunkIds.join(', ')} (page chunk ${r.meta.spec.pageChunk})`);
    L.push('');
    L.push('| metric | A | B | Δ | sessions |');
    L.push('|---|---|---|---|---|');
    for (const k of ['timeToPageMs', 'timeToPageFrameMs', 'loadingEndMs', 'pageAfterLoadingMs', 'chunkStartVsLoadingEndMs', 'chunkEndVsLoadingEndMs', 'bundleLoaderMs', 'bundleLoaderVisibleMs', 'longTaskMsBeforeLoadingEnd', 'fcpMs', 'jsBytesBeforePage', 'bytesBeforePage', 'requestsBeforePage', 'bytesTotal', 'calibMs']) {
        const x = r.metrics[k];
        const isBytes = /bytes/i.test(k) && k !== 'requestsBeforePage';
        L.push(`| ${k} | ${isBytes ? kb(x.A) : ms(x.A)} | ${isBytes ? kb(x.B) : ms(x.B)} | ${isBytes ? (x.delta === null ? '–' : `${x.delta >= 0 ? '+' : '−'}${(Math.abs(x.delta) / 1024).toFixed(1)} KB`) : sms(x.delta)} | ${x.sep || '–'}${x.p !== null && x.p !== undefined ? `, p ${x.p.toFixed(3)}` : ''} |`);
    }
    for (const side of ['A', 'B']) {
        const ss = r.sessions[side];
        const sumOf = k => ss.reduce((x, s) => x + s[k], 0);
        const proofs = ss.map(s => (s.commit ? `${s.commit.own}/${s.commit.other}` : '?')).join(' ');
        const failedHosts = [...new Set(ss.flatMap(s => s.failedHosts))];
        L.push('');
        L.push(`${side} checks: timeouts ${sumOf('timedOut')} · wrong path ${sumOf('wrongPath')} · page chunk never requested ${sumOf('chunkMissing')} · max requests of the page chunk ${Math.max(0, ...ss.map(s => s.pageChunkRequestsMax))} · failed requests per boot ${ss.every(s => s.failedRequests === null) ? 'not recorded' : ss.map(s => (s.failedRequests === null ? '?' : s.failedRequests)).join(' ')}${failedHosts.length ? ` (**${failedHosts.join(', ')}**)` : ''} · JS from cache ${ss.map(s => (s.jsCacheRatio === null ? '–' : s.jsCacheRatio.toFixed(2))).join(' ')} · power ${[...new Set(ss.map(s => s.power))].join(',')} · commit in served JS own/other ${proofs} · page shown by ${[...new Set(ss.flatMap(s => s.testids))].join(', ') || '–'}`);
    }
}
L.push('');
L.push('KB are 1024 bytes of brotli-compressed transfer. A call needs every session median of one side beyond every one of the other and p ≤ 0.1.');
const text = L.join('\n');
fs.writeFileSync(path.join(LOAD, 'report.md'), `${text}\n`);
console.log(text);
