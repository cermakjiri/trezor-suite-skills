#!/usr/bin/env node
// @ts-check
/**
 * Run suite-skills's TypeScript check tools when installed under node_modules/ (where Node refuses direct
 * type-stripping with ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING).
 * Usage: node node_modules/suite-skills/tools/run.mjs <check-scripts|check-links|check-skills> [--root <dir>]
 */
import fs from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS = new Map([
    ['check-scripts', 'check-scripts.ts'],
    ['check-links', 'check-links.ts'],
    ['check-skills', 'check-skills.ts'],
    ['scripts', 'check-scripts.ts'],
    ['links', 'check-links.ts'],
    ['skills', 'check-skills.ts'],
]);

const [name, ...rest] = process.argv.slice(2);
const target = name ? TOOLS.get(name) : undefined;
if (!target) {
    console.error('usage: run.mjs <check-scripts|check-links|check-skills> [--root <dir>]');
    process.exit(2);
}

const toolsDir = `${import.meta.dirname}${path.sep}`;
registerHooks({
    load(url, context, nextLoad) {
        if (url.startsWith('file:') && url.endsWith('.ts')) {
            const file = fileURLToPath(url);
            if (file.startsWith(toolsDir)) {
                const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'strip', sourceUrl: url });
                return { format: 'module', source, shortCircuit: true };
            }
        }
        return nextLoad(url, context);
    },
});

/** @type {{ main: (argv: string[]) => Promise<number> | number }} */
const mod = await import(pathToFileURL(path.join(import.meta.dirname, target)).href);
process.exitCode = await mod.main(rest);
