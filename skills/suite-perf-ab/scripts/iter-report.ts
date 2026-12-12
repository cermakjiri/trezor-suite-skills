#!/usr/bin/env node
/**
 * Slice a Chrome trace into the per-iteration windows the harness marked, run analyze-trace.ts on
 * each, and report the percentile across iterations.
 *
 *   node iter-report.ts --scenario=S1 --label="develop mount" [--warmup=0] [--p=75] trace.json
 *                       [--out=summary.json]
 *
 * The harness's `s1`/`s2`/`s3` runners emit `performance.measure('S<n>-<i>', ...)` around each
 * iteration; those land in the trace as blink.user_timing events, which is what this finds.
 *
 * If it prints "no S*-* measures found", the trace buffer truncated before your iterations ran —
 * see references/pitfalls.md. Shrink the traced scenario rather than trusting a partial result.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { z } from 'zod';

import { parseJson } from '../../../shared/parse.ts';

const TraceContainerSchema = z.union([z.array(z.unknown()), z.looseObject({ traceEvents: z.array(z.unknown()) })]);

const AnalyzerOneSchema = z.looseObject({
    metrics: z.record(z.string(), z.number().nullable()),
    details: z.looseObject({
        longTasks: z.array(z.unknown()),
    }),
});

const AnalyzerOutputSchema = z.union([AnalyzerOneSchema, z.array(AnalyzerOneSchema)]);

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
    const a = args.find(x => x.startsWith(`--${name}=`));

    return a ? a.split('=').slice(1).join('=') : undefined;
};
const files = args.filter(a => !a.startsWith('--'));
const scenario = opt('scenario') ?? 'S1';
const label = opt('label') ?? (files[0] ? path.basename(files[0]) : '?');
const warmup = Number(opt('warmup') ?? 0);
const pct = Number(opt('p') ?? 75);
const ANALYZER = path.join(import.meta.dirname, 'analyze-trace.ts');

if (!files.length) {
    console.error('usage: node iter-report.ts --scenario=S1 [--label=NAME] [--warmup=0] [--p=75] trace.json');
    process.exit(1);
}

const readTrace = (f: string): Record<string, unknown>[] => {
    const buf = fs.readFileSync(f);
    const txt = f.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    const json = parseJson(TraceContainerSchema, txt, f);
    const events = Array.isArray(json) ? json : json.traceEvents;

    return events.filter(isRec);
};

/**
 * Must match analyze-trace.ts exactly: navigationStart when present, otherwise the earliest event
 * with ts > 0, skipping metadata ('M') events. Get this wrong and every window lands in empty
 * space — the tell-tale is all-zero metrics with a correct windowDurationMs.
 */
const originOf = (events: readonly Record<string, unknown>[]): number => {
    let nav = Infinity;
    let first = Infinity;
    for (const e of events) {
        if (e['ph'] === 'M') continue;
        const ts = e['ts'];
        if (typeof ts !== 'number' || ts <= 0) continue;
        if (ts < first) first = ts;
        if ((e['name'] === 'navigationStart' || e['name'] === 'NavigationStart') && ts < nav) nav = ts;
    }

    return Number.isFinite(nav) ? nav : first;
};

interface IterWindow {
    idx: number;
    start: number;
    end: number;
}

// blink.user_timing measures appear either as complete ('X') events or as begin/end ('b'/'e') pairs
// depending on Chrome version, so handle both.
const findWindows = (events: readonly Record<string, unknown>[], scen: string): IterWindow[] => {
    const re = new RegExp(`^${scen}-(\\d+)$`);
    const byIdx = new Map<number, IterWindow>();
    const opens = new Map<number, number>();
    for (const e of events) {
        const name = e['name'];
        const m = typeof name === 'string' ? re.exec(name) : null;
        if (!m?.[1]) continue;
        const ts = e['ts'];
        if (typeof ts !== 'number') continue;
        const idx = Number(m[1]);
        const ph = e['ph'];
        const dur = typeof e['dur'] === 'number' ? e['dur'] : 0;
        if (ph === 'X' || ph === 'R') {
            byIdx.set(idx, { idx, start: ts, end: ts + dur });
        } else if (ph === 'b') {
            opens.set(idx, ts);
        } else if (ph === 'e') {
            const openTs = opens.get(idx);
            if (openTs !== undefined) {
                byIdx.set(idx, { idx, start: openTs, end: ts });
                opens.delete(idx);
            }
        }
    }

    return [...byIdx.values()].sort((a, b) => a.idx - b.idx);
};

const percentile = (sorted: readonly number[], p: number): number | null => {
    if (!sorted.length) return null;

    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? null;
};

const KEEP = [
    'scriptingSelfMs',
    'renderingSelfMs',
    'paintingSelfMs',
    'paintingSelfMainThreadMs',
    'rasterSelfMs',
    'gpuSelfMs',
    'taskOverheadSelfMs',
    'gcSelfMs',
    'mainThreadTaskTotalMs',
    'cpuIdleMs',
    'cpuUtilizationPct',
    'tbtTotalMs',
    'longTaskCount',
    'longTaskTotalMs',
    'longestTaskMs',
    'layoutCount',
    'layoutTotalMs',
    'layoutForcedCount',
    'layoutForcedTotalMs',
    'updateLayoutTreeCount',
    'updateLayoutTreeTotalMs',
    'updateLayoutTreeForcedCount',
    'hitTestTotalMs',
    'prePaintTotalMs',
    'paintCount',
    'paintTotalMs',
    'longAnimationFrameCount',
    'longAnimationFrameTotalMs',
    'droppedFrameCount',
    'windowDurationMs',
] as const;

interface IterEntry {
    file: string;
    idx: number;
    from: number;
    to: number;
    metrics: Record<string, number | null>;
    longTasks: unknown[];
}

const out: IterEntry[] = [];
for (const file of files) {
    const events = readTrace(file);
    const origin = originOf(events);
    const wins = findWindows(events, scenario);
    if (!wins.length) {
        console.error(`!! no ${scenario}-* measures found in ${file} — the trace buffer probably truncated`);
        continue;
    }
    for (const w of wins) {
        const from = (w.start - origin) / 1000;
        const to = (w.end - origin) / 1000;
        const raw = execFileSync(process.execPath, [ANALYZER, '--json', `--from=${from}`, `--to=${to}`, file], {
            maxBuffer: 512 * 1024 * 1024,
        }).toString('utf8');
        const parsed = parseJson(AnalyzerOutputSchema, raw, `analyze-trace ${file}`);
        const one = Array.isArray(parsed) ? parsed[0] : parsed;
        if (!one) continue;
        out.push({ file, idx: w.idx, from, to, metrics: one.metrics, longTasks: one.details.longTasks });
    }
}

const kept = out.filter(o => o.idx >= warmup);
console.log(
    `\n=== ${label} · ${scenario} · ${kept.length} iterations kept of ${out.length} found (${warmup} warm-up discarded) · p${pct} nearest-rank ===\n`,
);

interface SummaryRow {
    metric: string;
    p50: number | null;
    pPct: number | null;
    min: number;
    max: number;
}

const rows: SummaryRow[] = [];
for (const k of KEEP) {
    const vals = kept
        .map(o => o.metrics[k])
        .filter((v): v is number => typeof v === 'number')
        .sort((a, b) => a - b);
    const min = vals[0];
    const max = vals.at(-1);
    if (min === undefined || max === undefined) continue;
    rows.push({
        metric: k,
        p50: percentile(vals, 50),
        pPct: percentile(vals, pct),
        min,
        max,
    });
}

const fmt = (n: number | null): string =>
    typeof n === 'number' ? (Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1)) : String(n);
const w0 = Math.max(...rows.map(r => r.metric.length), 6);
console.log(
    `${'metric'.padEnd(w0)}  ${'p50'.padStart(8)}  ${`p${pct}`.padStart(8)}  ${'min'.padStart(8)}  ${'max'.padStart(8)}`,
);
console.log(`${'-'.repeat(w0)}  ${'-'.repeat(8)}  ${'-'.repeat(8)}  ${'-'.repeat(8)}  ${'-'.repeat(8)}`);
for (const r of rows) {
    console.log(
        `${r.metric.padEnd(w0)}  ${fmt(r.p50).padStart(8)}  ${fmt(r.pPct).padStart(8)}  ${fmt(r.min).padStart(8)}  ${fmt(r.max).padStart(8)}`,
    );
}

if (kept.length) {
    const scripting = kept
        .map(o => o.metrics['scriptingSelfMs'])
        .filter((v): v is number => typeof v === 'number')
        .map(v => v.toFixed(1))
        .join(', ');
    console.log(`\nper-iteration scriptingSelfMs: ${scripting}`);
}

const dest = opt('out');
if (dest) {
    const summaryJson = rows.map(r => ({
        metric: r.metric,
        p50: r.p50,
        [`p${pct}`]: r.pPct,
        min: r.min,
        max: r.max,
    }));
    fs.writeFileSync(
        dest,
        JSON.stringify({ label, scenario, warmup, pct, iterations: out, summary: summaryJson }, null, 2),
    );
    console.log(`\nwrote ${dest}`);
}
