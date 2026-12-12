/**
 * trezor-suite's own BlockbookMock, served outside the Playwright runner, so an exploration answers from the same
 * mock and fixtures as the e2e tests (suite-env backend mock). Run by the checkout's tsx, with ./hooks.mjs imported
 * first so `@playwright/test` resolves to the stub (BlockbookMock's methods wrap themselves in test.step):
 *
 *   <checkout>/node_modules/.bin/tsx --import <shared>/mock/hooks.mjs <shared>/mock/blockbook.ts \
 *       --checkout <checkout> --symbol eth --out <dir> [--minutes 180]
 *
 * Writes <out>/backend.json ({ kind, symbol, url, pid, calls, source }) once it serves, and one JSON line per request
 * to <out>/backend-calls.jsonl ({ t, method }: the method only, never its params, which carry addresses).
 * If the checkout's BlockbookMock cannot be loaded, it serves the same fixtures through @trezor/e2e-utils'
 * BackendWebsocketServerMock instead and says so (source: 'fixtures'): what the class adds on top is then missing.
 * SIGUSR2 runs the command in <out>/command (and deletes it), then writes its result as a call line:
 * - `drop` (also with no file): drops every client connection, as a backend that goes away and comes back
 *   (suite-env backend drop); the app reconnects to the same URL. Line: `(connections dropped)`.
 * - `block`: pushes a new-block notification to the subscribed clients through BlockbookMock's
 *   sendNewBlockNotification (suite-env backend block). Line: `(new block)`, or `(new block refused)` when the
 *   checkout's mock cannot push blocks.
 * Stops on SIGTERM or SIGINT, and by itself after --minutes (default 180), so a forgotten mock does not run for days.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { errorMessage } from '../errors.ts';
import { parseIntArg } from '../parse.ts';

export const SYMBOLS = ['eth', 'ltc', 'doge', 'ada', 'trx'] as const;
export type MockSymbol = (typeof SYMBOLS)[number];
const FIXTURE_FILES: Record<MockSymbol, string> = {
    eth: 'eth-endpoints.ts',
    ltc: 'ltc-mw-endpoints.ts',
    doge: 'doge-endpoints.ts',
    ada: 'ada-endpoints.ts',
    trx: 'trx-endpoints.ts',
};

interface ServerLike {
    emit: (event: string | symbol, ...args: unknown[]) => boolean;
    clients?: Set<{ terminate: () => void }>;
    close: (cb?: () => void) => void;
    options: { port?: number };
    setFixtures?: (fixtures: unknown) => void;
}
interface Served {
    url: string;
    server: ServerLike;
    source: 'BlockbookMock' | 'fixtures';
    /** pushes a new block, when the mock can */
    block?: (height: number, hash: string) => Promise<void>;
}
/** Above every fixture's best height: the app takes each pushed block as new. */
const FIRST_BLOCK = 100_000_000;

interface BlockbookMockInstance {
    start: (s: string) => Promise<void>;
    url: unknown;
    mockServer: unknown;
    sendNewBlockNotification?: unknown;
}
type BlockbookMockCtor = new () => BlockbookMockInstance;
type SendBlockFn = (p: { height: number; hash: string }) => Promise<void>;

const isServer = (v: unknown): v is ServerLike =>
    typeof v === 'object' &&
    v !== null &&
    'emit' in v &&
    typeof v.emit === 'function' &&
    'close' in v &&
    typeof v.close === 'function' &&
    'options' in v &&
    typeof v.options === 'object' &&
    v.options !== null;

const isMockCtor = (v: unknown): v is BlockbookMockCtor => typeof v === 'function';
const isSendBlock = (v: unknown): v is SendBlockFn => typeof v === 'function';
const BackendServerFactorySchema = z.object({
    create: z.custom<(type: string) => Promise<unknown>>(v => typeof v === 'function'),
});

const load = async (file: string): Promise<Record<string, unknown>> => {
    const mod: unknown = await import(pathToFileURL(file).href);
    const parsed = z.record(z.string(), z.unknown()).safeParse(mod);
    if (!parsed.success) throw new Error(`${file} exports nothing`);

    return parsed.data;
};

const serveBlockbookMock = async (checkout: string, symbol: MockSymbol): Promise<Served> => {
    const mod = await load(path.join(checkout, 'suite', 'e2e', 'support', 'mocks', 'blockBookMock.ts'));
    const Ctor = mod.BlockbookMock;
    if (!isMockCtor(Ctor)) throw new Error('blockBookMock.ts exports no BlockbookMock class');
    const mock = new Ctor();
    await mock.start(symbol);
    if (!isServer(mock.mockServer) || typeof mock.url !== 'string')
        throw new Error('BlockbookMock started without a server');
    const send = mock.sendNewBlockNotification;

    return {
        url: mock.url,
        server: mock.mockServer,
        source: 'BlockbookMock',
        ...(isSendBlock(send)
            ? {
                  block: async (height: number, hash: string): Promise<void> => {
                      await send.call(mock, { height, hash });
                  },
              }
            : {}),
    };
};

const serveFixtures = async (checkout: string, symbol: MockSymbol): Promise<Served> => {
    const srv = await load(path.join(checkout, 'packages', 'e2e-utils', 'src', 'mocks', 'backendServer.ts'));
    const fx = await load(path.join(checkout, 'suite', 'e2e', 'support', 'mocks', FIXTURE_FILES[symbol]));
    const factory = BackendServerFactorySchema.safeParse(srv.BackendWebsocketServerMock);
    if (!factory.success) throw new Error('backendServer.ts exports no BackendWebsocketServerMock');
    const server = await factory.data.create('blockbook');
    if (!isServer(server) || typeof server.setFixtures !== 'function')
        throw new Error('the backend mock has no server');
    server.setFixtures(fx.fixtures);

    return { url: `ws://localhost:${server.options.port}`, server, source: 'fixtures' };
};

/** Records every request's method (never its params) as one JSON line. */
const recordCalls = (server: ServerLike, file: string): void => {
    const emit = server.emit.bind(server);
    server.emit = (event, ...args) => {
        if (typeof event === 'string' && event.startsWith('blockbook_'))
            fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), method: event.slice('blockbook_'.length) })}\n`);

        return emit(event, ...args);
    };
};

if (import.meta.main) {
    const { values: v } = parseArgs({
        options: {
            checkout: { type: 'string' },
            symbol: { type: 'string' },
            out: { type: 'string' },
            minutes: { type: 'string', default: '180' },
        },
    });
    const symbol = SYMBOLS.find(s => s === v.symbol);
    let minutes: number;
    try {
        minutes = parseIntArg(v.minutes, '--minutes', { default: 180, min: 1 });
    } catch {
        minutes = 0;
    }
    if (!v.checkout || !v.out || !symbol || minutes < 1) {
        console.error(`usage: blockbook.ts --checkout <dir> --symbol ${SYMBOLS.join('|')} --out <dir> [--minutes N]`);
        process.exit(2);
    }
    fs.mkdirSync(v.out, { recursive: true });
    let served: Served;
    try {
        served = await serveBlockbookMock(v.checkout, symbol);
    } catch (e) {
        console.log(`the checkout's BlockbookMock did not load (${errorMessage(e)}); serving its fixtures instead`);
        served = await serveFixtures(v.checkout, symbol);
    }
    const calls = path.join(v.out, 'backend-calls.jsonl');
    fs.writeFileSync(calls, '');
    recordCalls(served.server, calls);
    const info = { kind: 'mock', symbol, url: served.url, pid: process.pid, calls, source: served.source };
    fs.writeFileSync(path.join(v.out, 'backend.json'), `${JSON.stringify(info, null, 2)}\n`);
    console.log(`READY ${served.url} (${served.source})`);
    const stop = (): void => {
        served.server.close(() => process.exit(0));
        // close() can wait on its listener for good: the sockets go with the process anyway
        setTimeout(() => process.exit(0), 1000);
    };
    const note = (method: string): void => {
        fs.appendFileSync(calls, `${JSON.stringify({ t: Date.now(), method })}\n`);
    };
    const commandFile = path.join(v.out, 'command');
    let height = FIRST_BLOCK;
    process.on('SIGUSR2', () => {
        let command = 'drop';
        try {
            command = fs.readFileSync(commandFile, 'utf8').trim();
            fs.rmSync(commandFile, { force: true });
        } catch {
            // no file: the drop that SIGUSR2 meant before there were commands
        }
        if (command === 'block') {
            if (!served.block) {
                console.log(`no block pushed: ${served.source} has no sendNewBlockNotification`);
                note('(new block refused)');

                return;
            }
            height += 1;
            served.block(height, `0x${randomBytes(32).toString('hex')}`).then(
                () => {
                    console.log(`pushed block ${height}`);
                    note('(new block)');
                },
                (e: unknown) => {
                    console.log(`no block pushed: ${errorMessage(e)}`);
                    note('(new block refused)');
                },
            );

            return;
        }
        const clients = [...(served.server.clients ?? [])];
        for (const c of clients) c.terminate();
        console.log(`dropped ${clients.length} connections`);
        note('(connections dropped)');
    });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    setTimeout(() => {
        console.log(`${minutes} min are up: stopping`);
        stop();
    }, minutes * 60000);
}
