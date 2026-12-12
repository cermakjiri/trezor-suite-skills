#!/usr/bin/env node
/**
 * Percentile summary over the per-iteration records produced by assets/harness.js.
 *
 *   node p75.ts --label="develop mount 4x" --warmup=3 [--p=75] records.json [--out=summary.json]
 *
 * `records.json` is whatever an `m1`/`m2f`/`m2g`/`m3` run returned — save it straight from
 * evaluate_script's `filePath` argument. Any wrapper object is unwrapped as long as it contains
 * exactly one array.
 *
 * The percentile is nearest-rank (no interpolation), which is what to state in the report: for
 * n=12, p75 is the 9th smallest value. Every metric also reports p50/min/max so the reader can see
 * the spread rather than trusting a single number.
 */
import fs from 'node:fs';
import { z } from 'zod';

import { formatZodError } from '../../../shared/parse.ts';

const RecordRowsSchema = z.array(z.record(z.string(), z.unknown()));

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
    const a = args.find(x => x.startsWith(`--${name}=`));

    return a ? a.split('=').slice(1).join('=') : undefined;
};
const files = args.filter(a => !a.startsWith('--'));
const warmup = Number(opt('warmup') ?? 3);
const pct = Number(opt('p') ?? 75);

if (!files.length) {
    console.error('usage: node p75.ts [--label=NAME] [--warmup=3] [--p=75] records.json [--out=summary.json]');
    process.exit(1);
}

const pick = (sorted: readonly number[], p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? 0;

const load = (f: string): Record<string, unknown>[] => {
    let j: unknown = JSON.parse(fs.readFileSync(f, 'utf8'));
    while (isRec(j)) {
        const rec = j;
        const k = Object.keys(rec).find(key => Array.isArray(rec[key]));
        if (!k) break;
        j = rec[k];
    }
    const parsed = RecordRowsSchema.safeParse(j);
    if (!parsed.success) throw new Error(`${f}: no array of iteration records found (${formatZodError(parsed.error)})`);

    return parsed.data;
};

interface MetricSummary {
    p50: number;
    pPct: number;
    min: number;
    max: number;
    n: number;
}

const out: Record<string, { n: number; discarded: number; summary: Record<string, Record<string, number>> }> = {};
for (const f of files) {
    const all = load(f);
    const rows = all.slice(warmup);
    if (!rows.length) {
        console.error(`!! ${f}: ${all.length} records, all discarded as warm-up`);
        continue;
    }
    const label = opt('label') ?? f;

    // Keep only numeric metrics. `i` is the iteration index, not a measurement.
    const keys = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(
        k => k !== 'i' && rows.every(r => typeof r[k] === 'number' || r[k] === null),
    );

    const summary: Record<string, MetricSummary> = {};
    const summaryJson: Record<string, Record<string, number>> = {};
    for (const k of keys) {
        const vals = rows
            .map(r => r[k])
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
            .sort((a, b) => a - b);
        const min = vals[0];
        const max = vals.at(-1);
        if (min === undefined || max === undefined) continue;
        const entry: MetricSummary = {
            p50: pick(vals, 50),
            pPct: pick(vals, pct),
            min,
            max,
            n: vals.length,
        };
        summary[k] = entry;
        summaryJson[k] = {
            p50: entry.p50,
            [`p${pct}`]: entry.pPct,
            min: entry.min,
            max: entry.max,
            n: entry.n,
        };
    }
    out[label] = { n: rows.length, discarded: warmup, summary: summaryJson };

    console.log(
        `\n=== ${label} · n=${rows.length} kept of ${all.length} (${warmup} warm-up discarded) · p${pct} nearest-rank ===\n`,
    );
    const w = Math.max(...Object.keys(summary).map(k => k.length), 6);
    const fmt = (v: number): string => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
    console.log(
        `${'metric'.padEnd(w)}  ${'p50'.padStart(9)}  ${`p${pct}`.padStart(9)}  ${'min'.padStart(9)}  ${'max'.padStart(9)}`,
    );
    console.log(`${'-'.repeat(w)}  ${'-'.repeat(9)}  ${'-'.repeat(9)}  ${'-'.repeat(9)}  ${'-'.repeat(9)}`);
    for (const [k, s] of Object.entries(summary)) {
        console.log(
            `${k.padEnd(w)}  ${fmt(s.p50).padStart(9)}  ${fmt(s.pPct).padStart(9)}  ${fmt(s.min).padStart(9)}  ${fmt(s.max).padStart(9)}`,
        );
    }
}

const dest = opt('out');
if (dest) {
    fs.writeFileSync(dest, JSON.stringify(out, null, 2));
    console.log(`\nwrote ${dest}`);
}
