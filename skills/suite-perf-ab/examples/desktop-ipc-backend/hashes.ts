/**
 * Cross-side output check for scenarios whose after() returns `hash` (examples/desktop-ipc-backend):
 * groups every iteration of a run's session records by scenario cfg and it.n, and checks that every
 * side that ran a point got the same hash there. All equal = the change kept the output on this
 * workload; a difference names the points and sessions to look at.
 *
 *   node <skill>/examples/desktop-ipc-backend/hashes.ts --run=<id|dir> [--pass=pilot,main] [--all]
 *
 * --all lists every point. A point only one side ran (a discarded iteration is retried with the next
 * it.n) is counted, not judged. Exit 0 all equal, 1 a difference — across sides, or within one side
 * (then the data is not a pure function of it.n, or the backend is not deterministic) — 2 nothing to
 * compare. Records from before hashes were strings (FNV-1a as a number) read the same.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { tryReadJsonFile } from '../../../../shared/parse.ts';

const HashSessionSchema = z.object({
    meta: z.exactOptional(
        z
            .object({
                side: z.exactOptional(z.string()),
                cfg: z.exactOptional(z.record(z.string(), z.unknown())),
            })
            .nullable(),
    ),
    runs: z.array(
        z.object({
            n: z.exactOptional(z.number().nullable()),
            after: z.exactOptional(
                z
                    .object({
                        hash: z.exactOptional(z.union([z.string(), z.number()]).nullable()),
                    })
                    .nullable(),
            ),
        }),
    ),
});

const { values: args } = parseArgs({
    options: { run: { type: 'string' }, pass: { type: 'string' }, all: { type: 'boolean', default: false } },
});
if (!args.run) {
    console.error('usage: node hashes.ts --run=<id|dir> [--pass=pilot,main] [--all]');
    process.exit(2);
}
const home = process.env.PERF_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-perf-ab');
const dir = args.run.includes('/') ? path.resolve(args.run) : path.join(home, 'runs', args.run);
const outDir = path.join(dir, 'out');
const passes = args.pass ? new Set(args.pass.split(',')) : null;
const SESSION = /^(.+)-(\d+)-([^-.]+)\.json$/; // <pass>-<n>-<side>.json
const hex = (h: string | number): string => (typeof h === 'number' ? (h >>> 0).toString(16).padStart(8, '0') : h);
const sortedJson = (v: Record<string, unknown> | null | undefined): string =>
    JSON.stringify(
        v
            ? Object.fromEntries(
                  Object.keys(v)
                      .sort()
                      .map(k => [k, v[k]]),
              )
            : {},
    );

// cfg + n → side → hash → sessions
const points = new Map<string, Map<string, Map<string, string[]>>>();
const sides = new Set<string>();
let sessions = 0;
for (const file of fs.existsSync(outDir) ? fs.readdirSync(outDir).sort() : []) {
    const m = SESSION.exec(file);
    const passName = m?.[1];
    const sideFromFile = m?.[3];
    if (!passName || !sideFromFile || (passes && !passes.has(passName))) continue;
    const rec = tryReadJsonFile(HashSessionSchema, path.join(outDir, file));
    if (!rec) continue;
    const side = rec.meta?.side || sideFromFile;
    const cfg = sortedJson(rec.meta?.cfg);
    const session = file.slice(0, -'.json'.length);
    let hashed = 0;
    for (const it of rec.runs) {
        const h = it.after?.hash;
        if (h === null || h === undefined || it.n === null || it.n === undefined) continue;
        const key = `${cfg}\u0000${it.n}`;
        let bySide = points.get(key);
        if (!bySide) {
            bySide = new Map();
            points.set(key, bySide);
        }
        let byHash = bySide.get(side);
        if (!byHash) {
            byHash = new Map();
            bySide.set(side, byHash);
        }
        const hHex = hex(h);
        let list = byHash.get(hHex);
        if (!list) {
            list = [];
            byHash.set(hHex, list);
        }
        list.push(session);
        hashed += 1;
    }
    if (hashed) {
        sessions += 1;
        sides.add(side);
    }
}

const splitKey = (key: string): [string, string] => {
    const parts = key.split('\u0000');

    return [parts[0] ?? '{}', parts[1] ?? '0'];
};
const label = (key: string): string => {
    const [cfg, n] = splitKey(key);

    return `${cfg === '{}' ? '' : `cfg ${cfg} `}n ${n}`;
};
const fmt = (bySide: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>): string =>
    [...bySide]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
            ([side, byHash]) =>
                `${side} ${[...byHash]
                    .map(([h, ss]) => `${h} (${ss.length === 1 ? (ss[0] ?? '') : `${ss[0] ?? ''} +${ss.length - 1}`})`)
                    .join(' / ')}`,
        )
        .join(' · ');
const keys = [...points.keys()].sort((a, b) => {
    const [ca, na] = splitKey(a);
    const [cb, nb] = splitKey(b);

    return ca === cb ? Number(na) - Number(nb) : ca.localeCompare(cb);
});

let paired = 0;
let equal = 0;
let unpaired = 0;
const bad: [string, string][] = [];
for (const key of keys) {
    const bySide = points.get(key);
    if (!bySide) continue;
    const split = [...bySide.values()].some(byHash => byHash.size > 1);
    const distinct = new Set([...bySide.values()].flatMap(byHash => [...byHash.keys()]));
    if (bySide.size < 2) unpaired += 1;
    else paired += 1;
    if (split) bad.push([key, 'differs within a side']);
    else if (distinct.size > 1) bad.push([key, 'differs across sides']);
    else if (bySide.size > 1) equal += 1;
}

console.log(
    `${path.basename(dir)}: ${sessions} sessions with hashes, sides ${[...sides].sort().join(' ') || '–'} · ${paired} points on two or more sides: ${equal} equal${bad.length ? `, ${bad.length} differ` : ''}${unpaired ? ` · ${unpaired} on one side only` : ''}`,
);
for (const [key, why] of bad.slice(0, 20)) {
    const bySide = points.get(key);
    if (bySide) console.log(`  ✗ ${label(key)}: ${why} — ${fmt(bySide)}`);
}
if (bad.length > 20) console.log(`  … ${bad.length - 20} more`);
if (args.all) {
    for (const key of keys) {
        const bySide = points.get(key);
        if (bySide) console.log(`  ${label(key)}: ${fmt(bySide)}`);
    }
}
process.exit(bad.length ? 1 : paired ? 0 : 2);
