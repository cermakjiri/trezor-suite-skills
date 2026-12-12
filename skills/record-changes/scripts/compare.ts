// node compare.ts <before.json> <after.json>: exit 0 when the two dumps are byte-identical, else the paths whose
// values differ (first 40) and exit 1. Key order counts too: it is reported when the values match but the bytes do not.
// Exit 2 when a dump is missing or not JSON (a flow cut short): that is no difference, the flow must run again.
import { readFileSync } from 'node:fs';

import { errorMessage } from '../../../shared/errors.ts';

const [fileA, fileB] = process.argv.slice(2);
if (!fileA || !fileB) {
    console.error('usage: compare.ts <before.json> <after.json>');
    process.exit(2);
}

const read = (file: string): string => {
    try {
        return readFileSync(file, 'utf8');
    } catch {
        console.error(`FATAL: no dump ${file} (run the flow on both builds first)`);
        process.exit(2);
    }
};
const [a, b] = [read(fileA), read(fileB)];
if (a === b) {
    console.log(`identical: ${Buffer.byteLength(a)} bytes each`);
    process.exit(0);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const diffs: string[] = [];
const show = (v: unknown): string => (v === undefined ? '(missing)' : JSON.stringify(v).slice(0, 160));
const walk = (x: unknown, y: unknown, at: string): void => {
    if (diffs.length >= 40) return;
    if (Array.isArray(x) && Array.isArray(y)) {
        if (x.length !== y.length) diffs.push(`${at || '(root)'}: ${x.length} items before, ${y.length} after`);
        const len = Math.max(x.length, y.length);
        for (let i = 0; i < len; i++) walk(x[i], y[i], at ? `${at}.${i}` : String(i));

        return;
    }
    if (isRecord(x) && isRecord(y)) {
        for (const key of new Set([...Object.keys(x), ...Object.keys(y)]))
            walk(x[key], y[key], at ? `${at}.${key}` : key);

        return;
    }
    if (JSON.stringify(x) !== JSON.stringify(y))
        diffs.push(`${at || '(root)'}\n    before: ${show(x)}\n    after:  ${show(y)}`);
};

const parse = (text: string, file: string): unknown => {
    try {
        return JSON.parse(text);
    } catch (e) {
        console.error(`FATAL: ${file} is not a complete dump (${errorMessage(e)}): run the flow again`);
        process.exit(2);
    }
};

walk(parse(a, fileA), parse(b, fileB), '');
if (diffs.length) {
    console.log(`DIFFERENT: ${diffs.length}${diffs.length >= 40 ? '+' : ''} values`);
    console.log(diffs.join('\n'));
} else {
    console.log('DIFFERENT: the values match but the bytes do not (key order or formatting)');
}
process.exit(1);
