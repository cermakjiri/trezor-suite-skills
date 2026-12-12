/**
 * Attribute a V8 CPU profile of a production Suite build (run.mjs --profile-at=<iter> writes
 * <session>.r<rate>i<iter>.cpuprofile) to original source files through the build's source maps:
 * self time per file and per function, and inclusive time per file (a sample counts once per
 * distinct file on its stack). CDP TaskDuration says how much; this says where.
 *
 *   node attr.ts <profile.cpuprofile> (--run=<name|dir> --side=A | --build=<dir>) [--top=25] [--json=<out.json>]
 *
 * Needs `source-map` from the checkout's node_modules (resolved via --repo / the current checkout).
 */
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFile } from '../../../shared/parse.ts';
import { importFromRepo, loadRun, parseArgs, repoRoot, sideOf, strArg } from './lib.ts';
import { type CpuProfileNode, CpuProfileSchema, type SourceMapConsumerInstance, isSourceMapModule } from './schemas.ts';

const USAGE = 'usage: node attr.ts <profile.cpuprofile> --run=<run> --side=<A|B> | --build=<dir>';

const main = async (): Promise<void> => {
    const args = parseArgs();
    if (args['help']) {
        console.log(USAGE);

        return;
    }
    const profFile = args._[0];
    if (!profFile) throw new Error(USAGE);
    let buildDir = strArg(args['build']);
    if (!buildDir) {
        const run = loadRun(strArg(args['run']));
        const side = sideOf(run, strArg(args['side']));
        const target = strArg(args['target']) ?? run.target;
        if (target === 'desktop') {
            if (!side.desktop) throw new Error(`side ${side.key} has no desktop build`);
            buildDir = path.join(side.desktop, 'build');
        } else {
            if (!side.web) throw new Error(`side ${side.key} has no web build`);
            buildDir = side.web;
        }
    }
    const repo = repoRoot(strArg(args['repo']));
    const smMod = await importFromRepo(repo, 'source-map');
    if (!isSourceMapModule(smMod)) throw new Error(`source-map from ${repo} lacks SourceMapConsumer`);
    const { SourceMapConsumer } = smMod;
    const rawTop = args['top'];
    const TOP = typeof rawTop === 'number' && Number.isFinite(rawTop) ? rawTop : Number(strArg(rawTop) ?? 25);
    const prof = readJsonFile(CpuProfileSchema, profFile);

    const consumers = new Map<string, SourceMapConsumerInstance | null>();
    const consumerFor = async (url: string): Promise<SourceMapConsumerInstance | null> => {
        const m = /\/(js\/[^/?#]+\.js)$/.exec(url);
        const rel = m?.[1];
        if (!rel) return null;
        if (!consumers.has(rel)) {
            const mapFile = path.join(buildDir, `${rel}.map`);
            const consumer = fs.existsSync(mapFile)
                ? await new SourceMapConsumer(JSON.parse(fs.readFileSync(mapFile, 'utf8')))
                : null;
            consumers.set(rel, consumer);
        }

        return consumers.get(rel) ?? null;
    };
    // collapse a source path to package + path inside it
    const norm = (src: string): string => {
        let s = src
            .replace(/^webpack:\/\/[^/]*\//, '')
            .replace(/^\.\//, '')
            .replace(/^(\.\.\/)+/, '');
        const nm = s.lastIndexOf('node_modules/');
        if (nm >= 0) s = `npm:${s.slice(nm + 13)}`;

        return s;
    };
    const labelOf = async (node: CpuProfileNode): Promise<{ file: string; fn: string }> => {
        const cf = node.callFrame;
        if (!cf.url)
            return {
                file: cf.functionName.startsWith('(') ? cf.functionName : `(${cf.functionName || 'native'})`,
                fn: cf.functionName || '',
            };
        const c = await consumerFor(cf.url);
        if (!c) return { file: cf.url.replace(/^[a-z]+:\/\/[^/]*\//, ''), fn: cf.functionName };
        const pos = c.originalPositionFor({ line: cf.lineNumber + 1, column: cf.columnNumber });
        if (!pos?.source)
            return { file: `${cf.url.replace(/^[a-z]+:\/\/[^/]*\//, '')} (unmapped)`, fn: cf.functionName };

        return { file: norm(pos.source), fn: `${pos.name || cf.functionName || '(anonymous)'}:${pos.line ?? 0}` };
    };

    try {
        const parent = new Map<number, number>();
        for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
        const labels = new Map<number, { file: string; fn: string }>();
        for (const n of prof.nodes) labels.set(n.id, await labelOf(n));
        const self: Record<string, number> = {};
        const selfFn: Record<string, number> = {};
        const incl: Record<string, number> = {};
        const special: Record<string, number> = {};
        let total = 0;
        for (let i = 0; i < prof.samples.length; i++) {
            const dt = (prof.timeDeltas[i + 1] ?? 0) / 1000;
            const id = prof.samples[i];
            if (id === undefined) continue;
            const lb = labels.get(id);
            if (!lb) continue;
            total += dt;
            if (lb.file.startsWith('(')) special[lb.file] = (special[lb.file] ?? 0) + dt;
            self[lb.file] = (self[lb.file] ?? 0) + dt;
            const fk = `${lb.file} › ${lb.fn}`;
            selfFn[fk] = (selfFn[fk] ?? 0) + dt;
            const seen = new Set<string>();
            for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) {
                const curLabel = labels.get(cur);
                if (!curLabel || seen.has(curLabel.file)) continue;
                seen.add(curLabel.file);
                incl[curLabel.file] = (incl[curLabel.file] ?? 0) + dt;
            }
        }
        const top = (o: Record<string, number>, n: number): [string, number][] =>
            Object.entries(o)
                .sort((a, b) => b[1] - a[1])
                .slice(0, n)
                .map(([k, v]) => [k, +v.toFixed(1)]);
        const out = {
            profile: path.basename(profFile),
            build: buildDir,
            totalMs: +total.toFixed(1),
            busyMs: +(total - (special['(idle)'] ?? 0)).toFixed(1),
            special: Object.fromEntries(Object.entries(special).map(([k, v]) => [k, +v.toFixed(1)])),
            selfByFile: top(self, TOP),
            selfByFunction: top(selfFn, TOP),
            inclusiveByFile: top(incl, TOP),
        };
        const jsonOut = strArg(args['json']);
        if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1));
        console.log(
            `${out.profile}: total ${out.totalMs} ms, busy (non-idle) ${out.busyMs} ms`,
            JSON.stringify(out.special),
        );
        const sections: readonly [string, readonly [string, number][]][] = [
            ['self by file', out.selfByFile],
            ['self by function', out.selfByFunction],
            ['inclusive by file', out.inclusiveByFile],
        ];
        for (const [title, list] of sections) {
            console.log(`\n${title}:`);
            for (const [k, v] of list) console.log(String(v).padStart(9), k);
        }
    } finally {
        for (const c of consumers.values()) c?.destroy?.();
    }
};

if (import.meta.main) await main();
