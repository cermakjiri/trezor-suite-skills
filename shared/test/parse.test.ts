import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { z } from 'zod';

import { PrepError, errorCode, errorMessage } from '../errors.ts';
import { depsProblem } from '../node-version.mjs';
import {
    ModelSchema,
    formatZodError,
    parseEnumArg,
    parseIntArg,
    parseJson,
    parsePortArg,
    readJsonFile,
    readJsonLines,
    tryReadJsonFile,
} from '../parse.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-parse-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('shared/errors', () => {
    test('extracts messages and errno codes from arbitrary thrown values', () => {
        assert.equal(errorMessage(new Error('boom')), 'boom');
        assert.equal(errorMessage('plain'), 'plain');
        assert.equal(errorMessage(42), '42');
        assert.equal(errorCode(Object.assign(new Error('x'), { code: 'ENOENT' })), 'ENOENT');
        assert.equal(errorCode({ code: 123 }), undefined);
        assert.equal(errorCode(null), undefined);
    });
});

describe('shared/parse', () => {
    const ItemSchema = z.object({
        id: z.string(),
        items: z.array(z.object({ count: z.int().min(0) })),
    });

    test('parseJson validates JSON and formats nested paths on schema failure', () => {
        const ok = parseJson(ItemSchema, '{"id":"a","items":[{"count":2}]}', 'item.json');
        assert.deepEqual(ok, { id: 'a', items: [{ count: 2 }] });

        assert.throws(() => parseJson(ItemSchema, '{not json', 'item.json'), /item\.json is not JSON/);
        assert.throws(
            () => parseJson(ItemSchema, '{"id":"a","items":[{"count":-1}]}', 'item.json'),
            (err: unknown) =>
                err instanceof PrepError && err.exitCode === 1 && /item\.json: items\[0\]\.count:/.test(err.message),
        );
    });

    test('formatZodError formats root-level and nested paths concisely', () => {
        const root = z.number().safeParse('x');
        assert.equal(root.success, false);
        assert.ok(!formatZodError(root.error).includes(': :'));

        const nested = ItemSchema.safeParse({ id: 1, items: [{ count: 'bad' }] });
        assert.equal(nested.success, false);
        const text = formatZodError(nested.error);
        assert.match(text, /id:/);
        assert.match(text, /items\[0\]\.count:/);
    });

    test('readJsonFile, tryReadJsonFile, and readJsonLines handle valid, missing, and truncated data', () => {
        const good = path.join(tmp, 'good.json');
        fs.writeFileSync(good, JSON.stringify({ id: 'x', items: [] }));
        assert.deepEqual(readJsonFile(ItemSchema, good), { id: 'x', items: [] });
        assert.deepEqual(tryReadJsonFile(ItemSchema, good), { id: 'x', items: [] });

        const bad = path.join(tmp, 'bad.json');
        fs.writeFileSync(bad, '{"id": 99}');
        assert.equal(tryReadJsonFile(ItemSchema, bad), null);
        assert.equal(tryReadJsonFile(ItemSchema, path.join(tmp, 'missing.json')), null);

        const jsonl = path.join(tmp, 'stream.jsonl');
        fs.writeFileSync(
            jsonl,
            [
                JSON.stringify({ id: 'a', items: [] }),
                '{"truncated',
                JSON.stringify({ id: 123, items: [] }),
                '',
                JSON.stringify({ id: 'b', items: [{ count: 1 }] }),
            ].join('\n'),
        );
        assert.deepEqual(readJsonLines(ItemSchema, jsonl), [
            { id: 'a', items: [] },
            { id: 'b', items: [{ count: 1 }] },
        ]);
        assert.deepEqual(readJsonLines(ItemSchema, path.join(tmp, 'missing.jsonl')), []);
    });

    test('CLI argument parsers enforce ranges, ports, and enums with exit code 2', () => {
        assert.equal(parseIntArg(undefined, '--repeat', { default: 3, min: 1, max: 50 }), 3);
        assert.equal(parseIntArg('10', '--repeat', { min: 1, max: 50 }), 10);
        assert.throws(
            () => parseIntArg('0', '--repeat', { min: 1, max: 50 }),
            (err: unknown) => err instanceof PrepError && err.exitCode === 2 && /1 to 50/.test(err.message),
        );
        assert.throws(
            () => parseIntArg('1.5', '--repeat', { min: 1 }),
            (err: unknown) => err instanceof PrepError && err.exitCode === 2,
        );

        assert.equal(parsePortArg('9222'), 9222);
        assert.throws(() => parsePortArg('70000'), /1 to 65535/);
        assert.throws(() => parsePortArg('abc'), /1 to 65535/);

        assert.equal(parseEnumArg(ModelSchema, 'T3W1', '--model'), 'T3W1');
        assert.throws(() => parseEnumArg(ModelSchema, 'NOPE', '--model'), /T3W1/);
    });
});

describe('shared/node-version preflight', () => {
    test('depsProblem passes for this checkout and reports missing zod in an empty root', () => {
        assert.equal(depsProblem(), null);
        const empty = path.join(tmp, 'no-nm');
        fs.mkdirSync(empty);
        assert.match(String(depsProblem(empty)), /pnpm install/);
    });
});
