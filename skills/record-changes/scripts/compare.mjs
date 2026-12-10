// node compare.mjs <before.json> <after.json>: exit 0 when the two dumps are byte-identical, else the paths whose
// values differ (first 40) and exit 1. Key order counts too: it is reported when the values match but the bytes do not.
import { readFileSync } from 'node:fs';

const [fileA, fileB] = process.argv.slice(2);
const read = file => {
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

const diffs = [];
const show = v => (v === undefined ? '(missing)' : JSON.stringify(v).slice(0, 160));
const walk = (x, y, at) => {
    if (diffs.length >= 40) return;
    const bothObjects =
        x && y && typeof x === 'object' && typeof y === 'object' && Array.isArray(x) === Array.isArray(y);
    if (!bothObjects) {
        if (JSON.stringify(x) !== JSON.stringify(y))
            diffs.push(`${at || '(root)'}\n    before: ${show(x)}\n    after:  ${show(y)}`);

        return;
    }
    if (Array.isArray(x) && x.length !== y.length)
        diffs.push(`${at || '(root)'}: ${x.length} items before, ${y.length} after`);
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[key], y[key], at ? `${at}.${key}` : key);
};
walk(JSON.parse(a), JSON.parse(b), '');
if (diffs.length) {
    console.log(`DIFFERENT: ${diffs.length}${diffs.length >= 40 ? '+' : ''} values`);
    console.log(diffs.join('\n'));
} else {
    console.log('DIFFERENT: the values match but the bytes do not (key order or formatting)');
}
process.exit(1);
