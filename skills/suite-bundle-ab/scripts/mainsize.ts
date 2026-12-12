#!/usr/bin/env node
/**
 * The desktop main process (build-main.ts summaries) of two release builds side by side: what the
 * app parses before it creates its window. Raw bytes lead: the app reads them from disk.
 *
 *   node mainsize.ts <out> <oldLabel> <newLabel>
 */
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFile } from '../../../shared/parse.ts';
import { type MainSummary, MainSummarySchema } from './schemas.ts';

const [out, oldLabel, newLabel] = process.argv.slice(2);
if (!out || !oldLabel || !newLabel) {
    console.error('usage: mainsize.ts <out> <oldLabel> <newLabel>');
    process.exit(2);
}

const read = (label: string): MainSummary | null => {
    const f = path.join(out, `${label}-desktop-main.json`);

    return fs.existsSync(f) ? readJsonFile(MainSummarySchema, f) : null;
};
const a = read(oldLabel);
const b = read(newLabel);
if (!a || !b) {
    console.log(`\n_No desktop main-process summaries for ${oldLabel} and ${newLabel} (build-main.ts)._`);
    process.exit(0);
}
const kb = (v: number): string => `${(v / 1024).toFixed(1)} KB`;
const d = (x: number, y: number): string =>
    y === x ? '±0' : `${y > x ? '+' : '−'}${kb(Math.abs(y - x))}${x ? ` (${(((y - x) / x) * 100).toFixed(2)}%)` : ''}`;
const file = (s: MainSummary, name: string): number => s.files.find(f => f.file === name)?.raw ?? 0;
console.log(
    `\n\n**Desktop main process** (${a.appDir}/dist, raw bytes; Electron ${a.electron}${a.electron !== b.electron ? ` → ${b.electron}` : ''})`,
);
console.log('| | old | new | delta |');
console.log('|---|---|---|---|');
console.log(
    `| app.js (main, parsed before the window) | ${kb(file(a, 'app.js'))} | ${kb(file(b, 'app.js'))} | ${d(file(a, 'app.js'), file(b, 'app.js'))} |`,
);
console.log(
    `| preload.js | ${kb(file(a, 'preload.js'))} | ${kb(file(b, 'preload.js'))} | ${d(file(a, 'preload.js'), file(b, 'preload.js'))} |`,
);
console.log(
    `| All main-process JS | ${kb(a.totalJs.raw)} | ${kb(b.totalJs.raw)} | ${d(a.totalJs.raw, b.totalJs.raw)} |`,
);
const names = [...new Set([...a.files, ...b.files].map(f => f.file))].filter(f => f.endsWith('.js'));
const moved = names
    .map((n): [string, number, number] => [n, file(a, n), file(b, n)])
    .filter(([, x, y]) => x !== y)
    .sort((x, y) => Math.abs(y[2] - y[1]) - Math.abs(x[2] - x[1]));
if (moved.length)
    console.log(
        `\nChanged main-process files: ${moved
            .slice(0, 8)
            .map(([n, x, y]) => `${n} ${d(x, y)}`)
            .join(', ')}${moved.length > 8 ? `, +${moved.length - 8} more` : ''}`,
    );
else console.log('\nThe main-process files are byte-identical in size.');
