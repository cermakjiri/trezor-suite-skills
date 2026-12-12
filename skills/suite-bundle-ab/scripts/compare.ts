#!/usr/bin/env node
/**
 * Compare two measured builds written by build-one.ts.
 *
 * Usage: node compare.ts <outDir> <oldLabel> <newLabel> [web] [desktop]
 *
 * Prints, per platform: boot set and all-JS deltas (headline metric first: gzip for web, raw for the
 * desktop renderer), the boot delta split into in-place growth vs chunks entering/leaving the boot
 * set, the chunks that moved with the source areas behind each, and a source-byte rollup by area.
 */
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFile } from '../../../shared/parse.ts';
import { type BuildProfile, type BundleSummary, BundleSummarySchema, type ChunkRecord } from './schemas.ts';

const [, , outDir, oldLabel, newLabel, ...rest] = process.argv;
if (!outDir || !oldLabel || !newLabel) {
    console.error('usage: compare.ts <outDir> <oldLabel> <newLabel> [web] [desktop]');
    process.exit(2);
}
const platforms = rest.length ? rest : ['web', 'desktop'];

const KB = 1024;
const MB = KB * KB;
const fmt = (b: number): string => (Math.abs(b) >= MB ? `${(b / MB).toFixed(2)} MB` : `${(b / KB).toFixed(1)} KB`);
const signed = (b: number): string => (b > 0 ? '+' : b < 0 ? '−' : '±') + fmt(Math.abs(b));
const pct = (d: number, o: number): string =>
    o ? `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs((d / o) * 100).toFixed(2)}%` : 'n/a';
const row = (label: string, o: number, n: number): string =>
    `| ${label} | ${fmt(o)} | ${fmt(n)} | ${signed(n - o)} (${pct(n - o, o)}) |`;

const areaOf = (p: string): string => {
    let m = /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(p);
    if (m?.[1]) return `npm:${m[1]}`;
    m = /^packages\/suite\/src\/([^/]+)/.exec(p);
    if (m?.[1]) return `packages/suite/src/${m[1]}`;
    m = /^((?:packages|suite-common|suite|suite-app|suite-native)\/[^/]+)/.exec(p);
    if (m?.[1]) return m[1];

    return p.split('/').slice(0, 2).join('/');
};

interface LoadedSummary extends BundleSummary {
    variant: string;
    profile: BuildProfile;
    chunkById: Map<string, ChunkRecord>;
    bootChunkIds: Set<string>;
    chunkModules: Map<string, Map<string, number>>;
}

const load = (label: string, platform: string): LoadedSummary | null => {
    const file = path.join(outDir, `${label}-${platform}.json`);
    if (!fs.existsSync(file)) return null;
    const raw = readJsonFile(BundleSummarySchema, file);
    const chunkById = new Map<string, ChunkRecord>(raw.chunks.map(c => [c.id, c]));
    const bootChunkIds = new Set<string>(raw.chunks.filter(c => c.inBoot).map(c => c.id));
    const chunkModules = new Map<string, Map<string, number>>(raw.chunks.map(c => [c.id, new Map<string, number>()]));
    for (const [p, m] of Object.entries(raw.modules)) {
        for (const cid of m.c) chunkModules.get(cid)?.set(p, m.s);
    }

    return {
        ...raw,
        variant: raw.variant ?? 'as-configured',
        // Summaries from before build-one.ts recorded it were built without IS_CODESIGN_BUILD.
        profile: raw.profile ?? 'preview',
        chunkById,
        bootChunkIds,
        chunkModules,
    };
};

const describe = (label: string, s: LoadedSummary): string =>
    `${label}=${s.revision.slice(0, 10)}${s.worktree ? ` + working tree ${s.worktree}` : ''}` +
    `${s.variant === 'no-react-compiler' ? ' (React Compiler OFF)' : ''}` +
    `${s.profile === 'release' ? ' (release profile, IS_CODESIGN_BUILD=true)' : ''}`;

/** Size-weighted Jaccard over module paths. */
const similarity = (a: Map<string, number> | undefined, b: Map<string, number> | undefined): number => {
    if (!a || !b) return 0;
    let lo = 0;
    let hi = 0;
    for (const [p, s] of a) {
        const t = b.get(p) ?? 0;
        lo += Math.min(s, t);
        hi += Math.max(s, t);
    }
    for (const [p, t] of b) if (!a.has(p)) hi += t;

    return hi ? lo / hi : 0;
};

type ChunkPair = [ChunkRecord, ChunkRecord] | [ChunkRecord, null] | [null, ChunkRecord];

/**
 * Deterministic chunk ids derive from the module set, so a chunk that gains one module is re-issued
 * under a new id. Pair by id first, then by module similarity; only true leftovers are added/removed.
 */
const matchChunks = (o: LoadedSummary, n: LoadedSummary): ChunkPair[] => {
    const pairs: ChunkPair[] = [];
    const oldLeft = new Set(o.chunks.map(c => c.id));
    const newLeft = new Set(n.chunks.map(c => c.id));
    for (const id of oldLeft) {
        const oc = o.chunkById.get(id);
        const nc = n.chunkById.get(id);
        if (oc && nc && newLeft.has(id) && similarity(o.chunkModules.get(id), n.chunkModules.get(id)) >= 0.5) {
            pairs.push([oc, nc]);
            oldLeft.delete(id);
            newLeft.delete(id);
        }
    }
    const candidates: { s: number; oid: string; nid: string }[] = [];
    for (const oid of oldLeft) {
        for (const nid of newLeft) {
            const s = similarity(o.chunkModules.get(oid), n.chunkModules.get(nid));
            if (s >= 0.5) candidates.push({ s, oid, nid });
        }
    }
    candidates.sort((a, b) => b.s - a.s);
    for (const { oid, nid } of candidates) {
        if (!oldLeft.has(oid) || !newLeft.has(nid)) continue;
        const oc = o.chunkById.get(oid);
        const nc = n.chunkById.get(nid);
        if (!oc || !nc) continue;
        pairs.push([oc, nc]);
        oldLeft.delete(oid);
        newLeft.delete(nid);
    }
    for (const id of oldLeft) {
        const oc = o.chunkById.get(id);
        if (oc) pairs.push([oc, null]);
    }
    for (const id of newLeft) {
        const nc = n.chunkById.get(id);
        if (nc) pairs.push([null, nc]);
    }

    return pairs;
};

/** Source-byte delta per area inside a chunk pair, for labelling what moved. */
const chunkAreaDelta = (
    o: LoadedSummary,
    n: LoadedSummary,
    oc: ChunkRecord | null,
    nc: ChunkRecord | null,
): [string, number][] => {
    const acc = new Map<string, number>();
    const add = (mods: Map<string, number> | undefined, sign: number): void => {
        for (const [p, s] of mods ?? []) acc.set(areaOf(p), (acc.get(areaOf(p)) ?? 0) + sign * s);
    };
    add(oc ? o.chunkModules.get(oc.id) : undefined, -1);
    add(nc ? n.chunkModules.get(nc.id) : undefined, +1);

    return [...acc].filter(([, d]) => d !== 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
};

type SizeKey = 'raw' | 'gzip';
type PartKey = 'inPlace' | 'left' | 'entered' | 'removed' | 'added';

for (const platform of platforms) {
    const o = load(oldLabel, platform);
    const n = load(newLabel, platform);
    if (!o || !n) {
        console.log(`\n### ${platform.toUpperCase()}: no data for ${!o ? oldLabel : newLabel}`);
        continue;
    }
    // Two sides claiming the same input mean the pair is mislabelled or one side never rebuilt.
    if (
        o.revision === n.revision &&
        o.variant === n.variant &&
        (o.worktree ?? null) === (n.worktree ?? null) &&
        o.profile === n.profile
    ) {
        console.log(
            `\n### ${platform.toUpperCase()}: REFUSING TO REPORT — both sides record ${describe(oldLabel, o)}.` +
                `\nThe two sides are not the inputs they claim to be; re-run before trusting anything.`,
        );
        continue;
    }

    const lead: SizeKey = platform === 'web' ? 'gzip' : 'raw';
    const other: SizeKey = lead === 'gzip' ? 'raw' : 'gzip';
    console.log(`\n${'='.repeat(78)}`);
    console.log(`### ${platform.toUpperCase()}  ${describe(oldLabel, o)} → ${describe(newLabel, n)}`);
    // Summaries written before build-one.ts recorded it predate the suite-app/ move.
    const buildDirOf = (s: LoadedSummary): string =>
        s.buildDir ?? (platform === 'web' ? 'suite/web-app/build' : 'suite/desktop-app/build');
    console.log(
        `build dir: ${buildDirOf(o) === buildDirOf(n) ? buildDirOf(n) : `${buildDirOf(o)} → ${buildDirOf(n)} (the app moved)`}`,
    );
    if (o.profile !== n.profile) {
        console.log(`build profile DIFFERS: ${o.profile} → ${n.profile} — the delta includes IS_CODESIGN_BUILD`);
    }
    const toolchainDiff = Object.keys({ ...o.toolchain, ...n.toolchain }).filter(
        k => o.toolchain[k] !== n.toolchain[k],
    );
    console.log(
        `toolchain: ${
            toolchainDiff.length
                ? `DIFFERS — ${toolchainDiff.map(k => `${k} ${o.toolchain[k] ?? '–'}→${n.toolchain[k] ?? '–'}`).join(', ')}`
                : 'identical'
        } · webpack ${n.toolchain.webpack ?? '–'}, terser ${n.toolchain.terser ?? '–'}` +
            `${n.toolchain['babel-plugin-react-compiler'] ? `, react compiler ${n.toolchain['babel-plugin-react-compiler']}` : ''}`,
    );
    const proof = (s: LoadedSummary): boolean =>
        s.proofs.mode === 'production' && s.proofs.minimize && !s.proofs.hmrAssets && !s.proofs.unhashedAppJs;
    console.log(
        `production: ${proof(o) && proof(n) ? 'both sides (mode, minimized, no HMR assets, hashed chunks)' : 'NOT PROVEN'}` +
            ` · bundled packages match each revision's yarn.lock: ` +
            `${o.deps?.stale?.length || n.deps?.stale?.length ? `NO — ${[...(o.deps?.stale ?? []), ...(n.deps?.stale ?? [])].slice(0, 5).join(', ')}` : 'yes'}`,
    );
    console.log(
        `boot set: ${o.boot.count} → ${n.boot.count} files (${n.boot.appGroupFiles.length ? "main + 'app' chunk group" : 'initial chunks, no app group'})` +
            ` · js chunks ${o.chunks.length} → ${n.chunks.length} · modules importing react/compiler-runtime ${o.compiledModules} → ${n.compiledModules}`,
    );
    console.log('='.repeat(78));
    console.log('| metric | old | new | delta |');
    console.log('|---|---|---|---|');
    console.log(row(`**Boot set, ${lead}**`, o.boot[lead], n.boot[lead]));
    console.log(row(`Boot set, ${other}`, o.boot[other], n.boot[other]));
    console.log(row(`All JS, ${lead}`, o.totalJs[lead], n.totalJs[lead]));
    console.log(row(`All JS, ${other}`, o.totalJs[other], n.totalJs[other]));

    // --- boot decomposition ----------------------------------------------------------------------
    const pairs = matchChunks(o, n);
    const parts: Record<PartKey, Record<SizeKey, number>> = {
        inPlace: { raw: 0, gzip: 0 },
        left: { raw: 0, gzip: 0 },
        entered: { raw: 0, gzip: 0 },
        removed: { raw: 0, gzip: 0 },
        added: { raw: 0, gzip: 0 },
    };
    const sizeKeys: readonly SizeKey[] = ['raw', 'gzip'];
    for (const [oc, nc] of pairs) {
        for (const k of sizeKeys) {
            if (oc && nc) {
                if (oc.inBoot && nc.inBoot) parts.inPlace[k] += nc[k] - oc[k];
                else if (oc.inBoot) parts.left[k] -= oc[k];
                else if (nc.inBoot) parts.entered[k] += nc[k];
            } else if (oc?.inBoot) {
                parts.removed[k] -= oc[k];
            } else if (nc?.inBoot) {
                parts.added[k] += nc[k];
            }
        }
    }
    const bootDelta = n.boot[lead] - o.boot[lead];
    const explained = Object.values(parts).reduce((a, p) => a + p[lead], 0);
    console.log(
        `\nboot delta (${lead}) = in-place ${signed(parts.inPlace[lead])} · chunks that left boot ${signed(parts.left[lead])}` +
            ` · entered boot ${signed(parts.entered[lead])} · boot chunks removed ${signed(parts.removed[lead])}` +
            ` · added ${signed(parts.added[lead])}` +
            `${Math.abs(bootDelta - explained) > 0 ? ` · UNEXPLAINED ${signed(bootDelta - explained)}` : ''}`,
    );
    const onDemand = pairs
        .filter(([oc, nc]) => !(oc?.inBoot || nc?.inBoot))
        .reduce((a, [oc, nc]) => a + (nc?.[lead] ?? 0) - (oc?.[lead] ?? 0), 0);
    console.log(`on-demand (non-boot) chunks: ${signed(onDemand)} ${lead}`);

    // --- chunk movers ----------------------------------------------------------------------------
    const moved = pairs
        .map(([oc, nc]) => ({
            oc,
            nc,
            d: (nc?.[lead] ?? 0) - (oc?.[lead] ?? 0),
            dOther: (nc?.[other] ?? 0) - (oc?.[other] ?? 0),
        }))
        .filter(m => m.d !== 0);
    moved.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
    console.log(
        `\nchunks: ${pairs.filter(([a, b]) => a && b).length} matched, ` +
            `${pairs.filter(([a, b]) => a && !b).length} removed, ${pairs.filter(([a, b]) => !a && b).length} added; ` +
            `${moved.length} changed size. Top movers by ${lead}:`,
    );
    console.log(`| chunk | boot | old ${lead} | new ${lead} | delta ${lead} | delta ${other} | source delta by area |`);
    console.log('|---|---|---|---|---|---|---|');
    for (const m of moved.slice(0, 15)) {
        const c = m.nc ?? m.oc;
        if (!c) continue;
        const id = m.oc && m.nc && m.oc.id !== m.nc.id ? `${m.oc.id}→${m.nc.id}` : c.id;
        const name = c.name ?? c.groups[0] ?? (c.origins[0] ?? '').split(' → ').pop() ?? '';
        const areas = chunkAreaDelta(o, n, m.oc, m.nc)
            .slice(0, 3)
            .map(([a, d]) => `${a} ${signed(d)}`)
            .join(', ');
        console.log(
            `| ${id}${name ? ` (${name.slice(0, 40)})` : ''} | ${m.oc ? (m.oc.inBoot ? 'Y' : 'n') : '-'}→${m.nc ? (m.nc.inBoot ? 'Y' : 'n') : '-'} | ` +
                `${fmt(m.oc?.[lead] ?? 0)} | ${fmt(m.nc?.[lead] ?? 0)} | ${signed(m.d)} | ${signed(m.dOther)} | ${areas} |`,
        );
    }

    // --- source attribution by area ----------------------------------------------------------------
    interface AreaStat {
        s: number;
        n: number;
        rc: number;
    }
    const rollup = (s: LoadedSummary, bootOnly: boolean): Map<string, AreaStat> => {
        const acc = new Map<string, AreaStat>();
        for (const [p, m] of Object.entries(s.modules)) {
            if (bootOnly && !m.c.some(cid => s.bootChunkIds.has(cid))) continue;
            const area = areaOf(p);
            const cur = acc.get(area) ?? { s: 0, n: 0, rc: 0 };
            cur.s += m.s;
            cur.n += 1;
            cur.rc += m.rc ? 1 : 0;
            acc.set(area, cur);
        }

        return acc;
    };
    for (const bootOnly of [true, false]) {
        const ro = rollup(o, bootOnly);
        const rn = rollup(n, bootOnly);
        const empty: AreaStat = { s: 0, n: 0, rc: 0 };
        const areas = [...new Set([...ro.keys(), ...rn.keys()])]
            .map(a => ({ a, o: ro.get(a) ?? empty, n: rn.get(a) ?? empty }))
            .map(x => ({ ...x, d: x.n.s - x.o.s }))
            .filter(x => x.d !== 0 || x.o.n !== x.n.n || x.o.rc !== x.n.rc);
        areas.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
        const totalO = [...ro.values()].reduce((a, x) => a + x.s, 0);
        const totalN = [...rn.values()].reduce((a, x) => a + x.s, 0);
        console.log(
            `\nsource bytes by area — ${bootOnly ? 'BOOT SET' : 'ALL CHUNKS'}: ${fmt(totalO)} → ${fmt(totalN)} ` +
                `(${signed(totalN - totalO)}, ${pct(totalN - totalO, totalO)})`,
        );
        if (!areas.length) continue;
        console.log('| area | old src | new src | delta | modules | compiled |');
        console.log('|---|---|---|---|---|---|');
        for (const x of areas.slice(0, 14)) {
            console.log(
                `| ${x.a} | ${fmt(x.o.s)} | ${fmt(x.n.s)} | ${signed(x.d)} (${pct(x.d, x.o.s)}) | ${x.o.n}→${x.n.n} | ${x.o.rc}→${x.n.rc} |`,
            );
        }
    }

    // --- module set changes ------------------------------------------------------------------------
    const added = Object.keys(n.modules).filter(p => !o.modules[p]);
    const removed = Object.keys(o.modules).filter(p => !n.modules[p]);
    const show = (list: string[], s: LoadedSummary): string =>
        list
            .map((p): [string, number] => [p, s.modules[p]?.s ?? 0])
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([p, size]) => `  ${p} (${fmt(size)})`)
            .join('\n');
    console.log(`\nmodules added: ${added.length}${added.length ? `\n${show(added, n)}` : ''}`);
    console.log(`modules removed: ${removed.length}${removed.length ? `\n${show(removed, o)}` : ''}`);
}

console.log(
    '\nKB/MB are 1024-based. Boot column: was-in-boot→is-in-boot. Source bytes are post-loader, ' +
        'pre-minification module sizes: they apportion a delta, they are not emitted bytes.',
);
