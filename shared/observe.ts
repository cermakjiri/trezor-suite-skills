/**
 * suite-drive's observer: a CDP connection of its own to the app suite-env launched, writing what happens while an
 * agent (or a test) drives it, as JSON lines, so a base and a PR build can be compared by counts.
 *
 *   suite-drive observe start --work W --target web|desktop [--sample <state path>]… [--ws]
 *   suite-drive observe mark <label> --work W --target …       a step boundary, for `summary --from/--to`
 *   suite-drive observe stop --work W --target …
 *   suite-drive observe summary --work W --target … [--from <mark>] [--to <mark>] [--json]
 *   suite-drive observe text --work W --target … --sel <@test-id or CSS selector>…   the visible text, once
 *
 * It records, into <WORK>/observe/<target>.jsonl, every line { t (epoch ms), kind, … }:
 *   action   Redux action types, from the app's `suite.actions` tool (automation tools v2) when the build has it;
 *   state    a change of each --sample path (polled through `suite.state`): the path and the value's size, never the
 *            value, which may hold addresses, amounts or labels;
 *   ws       with --ws, on web: the method of each backend websocket request the page and its workers send (CDP
 *            Network events). Desktop backends run in Electron's main process, out of CDP's sight;
 *   console  console errors and uncaught exceptions, long tokens (addresses, ids) redacted;
 *   mark     the step boundaries;
 *   text     with `observe text`, the visible text of each chosen element (a Suite test id such as `@wallet/x`, or
 *            a CSS selector) as it is then, long tokens and decimal numbers redacted. Choose elements whose text is the
 *            app's own (labels, headings), never one showing addresses, amounts or user labels.
 * The mock backend (suite-env backend mock) records its own calls (backend-calls.jsonl); summary folds them in, by
 * method, for the same time window, on both targets. Counts only: never time anything through this (or the MCPs).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { type Cdp, attach, browserWsUrl, connectCdp, evaluate, isSuitePage, targetsOf } from './cdp.ts';
import { errorMessage } from './errors.ts';
import { type Target, readJsonLines } from './parse.ts';
import { checkWork, readWork } from './suite-env.ts';
import { PrepError } from './worktree.ts';

export const ObservedLineSchema = z.discriminatedUnion('kind', [
    z.object({ t: z.number(), kind: z.literal('action'), type: z.string() }),
    z.object({ t: z.number(), kind: z.literal('state'), path: z.string(), size: z.number().nullable() }),
    z.object({ t: z.number(), kind: z.literal('ws'), method: z.string() }),
    z.object({ t: z.number(), kind: z.literal('console'), text: z.string() }),
    z.object({ t: z.number(), kind: z.literal('info'), text: z.string() }),
    z.object({ t: z.number(), kind: z.literal('mark'), label: z.string() }),
    z.object({ t: z.number(), kind: z.literal('text'), path: z.string(), text: z.string() }),
]);
export type ObservedLine = z.infer<typeof ObservedLineSchema>;

export const MockCallSchema = z.object({ t: z.number(), method: z.string() });
export type MockCall = z.infer<typeof MockCallSchema>;

const RemoteObjectSchema = z.object({
    value: z.exactOptional(z.union([z.string(), z.number(), z.boolean()])),
    description: z.exactOptional(z.string()),
});
const MethodFrameSchema = z.object({
    method: z.exactOptional(z.string()),
    command: z.exactOptional(z.string()),
});
const ExceptionEventSchema = z.object({
    exceptionDetails: z.object({
        exception: z.exactOptional(z.unknown()),
        text: z.exactOptional(z.string()),
    }),
});
const WsSentEventSchema = z.object({
    response: z.object({ payloadData: z.string() }),
});
const ActionProbeSchema = z.object({ missing: z.exactOptional(z.boolean()) });
const ActionReadSchema = z.object({
    value: z.object({
        entries: z.exactOptional(z.array(z.object({ type: z.string(), time: z.number() }))),
        truncated: z.exactOptional(z.boolean()),
    }),
});
const SamplerChangedSchema = z.array(z.object({ path: z.string(), size: z.exactOptional(z.number().nullable()) }));

/** A CDP RemoteObject as text: its primitive value, else its description. */
const textOf = (v: unknown): string => {
    const r = RemoteObjectSchema.safeParse(v);
    if (!r.success) return '';
    if (r.data.value !== undefined) return String(r.data.value);

    return r.data.description ?? '';
};

/** Long letter-and-digit runs (addresses, xpubs, txids, device ids) out of a text; the words stay. */
export const redact = (text: string, max = 300): string =>
    text.replace(/(0x)?[A-Za-z0-9]{25,}/g, '<redacted>').slice(0, max);

/**
 * Visible text for an observation: redacted, and decimal numbers (amounts, balances) out too. Longer than a console
 * line, so both sides' texts are whole and compare word by word.
 */
export const redactText = (text: string): string =>
    redact(text.replace(/\s+/g, ' ').trim(), 2000).replace(/\d+[.,]\d+/g, '<n>');

/** A Suite test id (they start with `@`) is the element with that data-testid; anything else is a CSS selector. */
export const selectorOf = (sel: string): string => (sel.startsWith('@') ? `[data-testid=${JSON.stringify(sel)}]` : sel);

/** The innerText of every element each selector matches, joined; null where nothing matches. */
const TEXTS = (selectors: string[]): string => `(() => ${JSON.stringify(selectors)}.map(sel => {
    let els;
    try { els = [...document.querySelectorAll(sel)]; } catch { return null; }
    return els.length ? els.map(e => e.innerText).join(' | ') : null;
}))()`;

/** A backend request's method from a websocket frame: blockbook's `method`, blockfrost's and ripple's `command`. */
export const methodOf = (payload: string): string | null => {
    try {
        // a request carries an id and a method; replies and pushes have data instead
        const r = MethodFrameSchema.safeParse(JSON.parse(payload));
        if (!r.success) return null;

        return r.data.method ?? r.data.command ?? null;
    } catch {
        return null;
    }
};

const paths = (work: string, target: Target): { dir: string; file: string; pid: string } => {
    const dir = path.join(work, 'observe');

    return { dir, file: path.join(dir, `${target}.jsonl`), pid: path.join(dir, `${target}.pid`) };
};

// ------------------------------------------------------------------ the observer process
const TOOL = (name: string, params: object): string => `(() => {
    const groups = [];
    const event = new CustomEvent('devtoolstooldiscovery');
    event.respondWith = group => groups.push(group);
    window.dispatchEvent(event);
    const tool = groups.find(g => g && g.name === 'suite')?.tools.find(t => t.name === ${JSON.stringify(name)});
    if (!tool) return { missing: true };
    return { value: tool.execute(${JSON.stringify(params)}) };
})()`;

/**
 * The sampled paths that changed since the last call, with their sizes, compared by reference in the page (Redux
 * state is never mutated, so a new reference is a change): nothing is serialized or sent but the paths and sizes.
 */
const SAMPLER = (samples: string[]): string => `(() => {
    const groups = [];
    const event = new CustomEvent('devtoolstooldiscovery');
    event.respondWith = group => groups.push(group);
    window.dispatchEvent(event);
    const tool = groups.find(g => g && g.name === 'suite')?.tools.find(t => t.name === 'suite.services');
    if (!tool) return [];
    const state = tool.execute({ name: 'store' }).getState();
    const last = (window.__suiteDriveSamples ??= new Map());
    const changed = [];
    for (const path of ${JSON.stringify(samples)}) {
        const value = path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), state);
        const first = !last.has(path);
        if (!first && last.get(path) === value) continue;
        last.set(path, value);
        if (first) continue;
        const size = value == null ? null : Array.isArray(value) || typeof value === 'string' ? value.length
            : typeof value === 'object' ? Object.keys(value).length : 1;
        changed.push({ path, size });
    }
    return changed;
})()`;

export interface ObserveOptions {
    target: Target;
    webUrl: string | null;
    samples: string[];
    ws: boolean;
    write: (line: ObservedLine) => void;
    pollMs?: number;
}

/** Observes until the app closes the connection. */
export const observe = async (o: ObserveOptions): Promise<void> => {
    const browser = await browserWsUrl();
    if (!browser) throw new PrepError('nothing answers CDP on :9222: launch the app first (suite-env launch)', 1);
    const cdp: Cdp = await connectCdp(browser);
    const page = (await targetsOf(cdp)).find(t => isSuitePage(t, o.webUrl));
    if (!page) throw new PrepError('no Suite page on CDP :9222', 1);
    const session = await attach(cdp, page.targetId);
    const now = (): number => Date.now();
    cdp.on('Runtime.consoleAPICalled', (p, s) => {
        if (s !== session || p.type !== 'error' || !Array.isArray(p.args)) return;
        const text = p.args.map(textOf).join(' ');
        o.write({ t: now(), kind: 'console', text: redact(text) });
    });
    cdp.on('Runtime.exceptionThrown', (p, s) => {
        if (s !== session) return;
        const parsed = ExceptionEventSchema.safeParse(p);
        if (!parsed.success) return;
        const { exception, text } = parsed.data.exceptionDetails;
        o.write({
            t: now(),
            kind: 'console',
            text: redact(textOf(exception) || text || 'an exception'),
        });
    });
    await cdp.send('Runtime.enable', {}, session);
    if (o.ws) {
        cdp.on('Network.webSocketFrameSent', p => {
            const parsed = WsSentEventSchema.safeParse(p);
            const method = parsed.success ? methodOf(parsed.data.response.payloadData) : null;
            if (method) o.write({ t: now(), kind: 'ws', method });
        });
        // the blockchain-link workers are targets of their own: attach to them as they start
        cdp.on('Target.attachedToTarget', p => {
            if (typeof p.sessionId === 'string')
                void cdp.send('Network.enable', {}, p.sessionId).catch(() => undefined);
        });
        await cdp.send('Network.enable', {}, session);
        await cdp.send(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            session,
        );
    }
    // the clock the app's action times use: performance.now() from its time origin
    let origin = Number(await evaluate(cdp, session, 'performance.timeOrigin'));
    // a probe that changes nothing: the buffer is the app's, an agent may read it through the MCP meanwhile
    const probe = ActionProbeSchema.safeParse(
        await evaluate(cdp, session, TOOL('suite.actions', { action: 'count', since: Number.MAX_VALUE })),
    );
    const hasActions = probe.success && !probe.data.missing;
    o.write({
        t: now(),
        kind: 'info',
        text: hasActions ? 'actions from suite.actions' : 'no suite.actions in this build: actions are not recorded',
    });
    // a cursor over the app's action log: the time of the last entry read and how many entries at that time were read,
    // as several actions can share one performance.now() value (it is coarse)
    let since = Number(await evaluate(cdp, session, 'performance.now()'));
    // this observer's own baseline: an earlier observer of the same page left its samples behind
    await evaluate(cdp, session, 'window.__suiteDriveSamples = new Map(); true');
    let seenAtSince = 0;
    const poll = async (): Promise<void> => {
        // a reload (Settings' reset, an MCP navigate) starts a new document: a new clock, a new action log
        const pageOrigin = Number(await evaluate(cdp, session, 'performance.timeOrigin'));
        if (pageOrigin !== origin) {
            origin = pageOrigin;
            since = 0;
            seenAtSince = 0;
            o.write({ t: now(), kind: 'info', text: 'the page reloaded: actions from its new log' });
        }
        if (hasActions) {
            const r = ActionReadSchema.safeParse(
                await evaluate(cdp, session, TOOL('suite.actions', { action: 'read', since, limit: 5000 })),
            );
            const entries = r.success ? (r.data.value.entries ?? []) : [];
            if (r.success && r.data.value.truncated === true)
                o.write({ t: now(), kind: 'info', text: 'actions came faster than read: some are missing' });
            let skip = seenAtSince;
            for (const e of entries) {
                if (e.time === since && skip > 0) {
                    skip -= 1;
                    continue;
                }
                o.write({ t: Math.round(origin + e.time), kind: 'action', type: e.type });
                if (e.time === since) seenAtSince += 1;
                else {
                    since = e.time;
                    seenAtSince = 1;
                }
            }
        }
        if (o.samples.length) {
            const changed = SamplerChangedSchema.safeParse(await evaluate(cdp, session, SAMPLER(o.samples)));
            if (changed.success) {
                for (const c of changed.data)
                    o.write({
                        t: now(),
                        kind: 'state',
                        path: c.path,
                        size: c.size ?? null,
                    });
            }
        }
    };
    const closed = cdp.closed.then(() => true);
    for (;;) {
        await poll().catch(() => undefined);
        if (await Promise.race([closed, sleep(o.pollMs ?? 500).then(() => false)])) return;
    }
};

// ------------------------------------------------------------------ summary
export const SummarySchema = z.object({
    window: z.object({ from: z.number().nullable(), to: z.number().nullable() }),
    actions: z.record(z.string(), z.number()),
    state: z.record(z.string(), z.number()),
    ws: z.record(z.string(), z.number()),
    mock: z.record(z.string(), z.number()),
    console: z.array(z.string()),
    notes: z.array(z.string()),
    /** the last text read of each selector (`observe text`) inside the window */
    text: z.exactOptional(z.record(z.string(), z.string())),
});
export type Summary = z.infer<typeof SummarySchema>;
const count = (into: Record<string, number>, key: string): void => {
    into[key] = (into[key] ?? 0) + 1;
};
export const readObservedLines = (file: string): ObservedLine[] => readJsonLines(ObservedLineSchema, file);
export const readMockCalls = (file: string): MockCall[] => readJsonLines(MockCallSchema, file);

/** Counts per kind between two marks (the first mark of each label; the whole file without them). */
export const summarize = (lines: ObservedLine[], mockCalls: MockCall[], from?: string, to?: string): Summary => {
    const markAt = (label?: string): number | null => {
        if (!label) return null;
        const m = lines.find(l => l.kind === 'mark' && l.label === label);
        if (!m)
            throw new PrepError(
                `no mark "${label}" (marks: ${
                    lines
                        .filter((l): l is Extract<ObservedLine, { kind: 'mark' }> => l.kind === 'mark')
                        .map(l => l.label)
                        .join(', ') || 'none'
                })`,
                2,
            );

        return m.t;
    };
    // without --from, from the observer's start: the mock's log may hold an earlier app's calls
    const a = from ? markAt(from) : (lines.find(l => l.kind === 'info')?.t ?? null);
    const b = markAt(to);
    const inside = (t: number): boolean => (a === null || t >= a) && (b === null || t < b);
    const texts: Record<string, string> = {};
    const s: Summary = {
        window: { from: a, to: b },
        actions: {},
        state: {},
        ws: {},
        mock: {},
        console: [],
        notes: [],
        text: texts,
    };
    for (const l of lines) {
        if (l.kind === 'info') {
            s.notes.push(l.text);
            continue;
        }
        if (!inside(l.t)) continue;
        switch (l.kind) {
            case 'action':
                count(s.actions, l.type);
                break;
            case 'state':
                count(s.state, l.path);
                break;
            case 'ws':
                count(s.ws, l.method);
                break;
            case 'console':
                s.console.push(l.text);
                break;
            case 'text':
                texts[l.path] = l.text;
                break;
            case 'mark':
                break;
        }
    }
    for (const c of mockCalls) if (inside(c.t)) count(s.mock, c.method);

    return s;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: suite-drive observe <command> (see the header of shared/observe.ts)
  observe start --work W --target web|desktop [--sample <state path>]… [--ws]
  observe mark <label> --work W --target …
  observe stop --work W --target …
  observe summary --work W --target … [--from <mark>] [--to <mark>] [--json]
  observe text --work W --target … --sel <@test-id or CSS selector>…`;

/** Reads the visible text of each selector once, from the app's page. */
export const readTexts = async (webUrl: string | null, selectors: string[]): Promise<Record<string, string>> => {
    const browser = await browserWsUrl();
    if (!browser) throw new PrepError('nothing answers CDP on :9222: launch the app first (suite-env launch)', 1);
    const cdp = await connectCdp(browser);
    try {
        const page = (await targetsOf(cdp)).find(t => isSuitePage(t, webUrl));
        if (!page) throw new PrepError('no Suite page on CDP :9222', 1);
        const session = await attach(cdp, page.targetId);
        const got: unknown = await evaluate(cdp, session, TEXTS(selectors.map(selectorOf)));
        const texts = Array.isArray(got) ? got : [];

        return Object.fromEntries(
            selectors.map((sel, i) => {
                const t: unknown = texts[i];

                return [sel, typeof t === 'string' ? redactText(t) : '(no such element)'];
            }),
        );
    } finally {
        cdp.close();
    }
};

const alive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

/** The live observer the pid file names: its process must still be this file run as an observer. */
const observerPid = (file: string): number | null => {
    const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
    if (!alive(pid)) return null;
    const cmd = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;

    return cmd.includes(import.meta.filename) && cmd.includes('--run-observer') ? pid : null;
};

export const main = async (argv: string[]): Promise<number> => {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                work: { type: 'string' },
                target: { type: 'string' },
                sample: { type: 'string', multiple: true, default: [] },
                sel: { type: 'string', multiple: true, default: [] },
                ws: { type: 'boolean', default: false },
                from: { type: 'string' },
                to: { type: 'string' },
                json: { type: 'boolean', default: false },
                'run-observer': { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorMessage(e)}\n${USAGE}`);

        return 2;
    }
    const {
        values: o,
        positionals: [group, cmd, arg],
    } = parsed;
    try {
        if (group !== 'observe') throw new PrepError(USAGE, 2);
        const work = checkWork(o.work);
        if (o.target !== 'web' && o.target !== 'desktop') throw new PrepError('--target is web or desktop', 2);
        const target: Target = o.target;
        const p = paths(work, target);
        const w = readWork(work);
        const app = w?.apps[target];
        const append = (line: ObservedLine): void => fs.appendFileSync(p.file, `${JSON.stringify(line)}\n`);
        switch (cmd ?? '') {
            case 'start': {
                if (o['run-observer']) {
                    // the detached observer itself; its pid file goes with it, so a reused pid is never taken for it
                    try {
                        await observe({ target, webUrl: app?.url ?? null, samples: o.sample, ws: o.ws, write: append });
                    } finally {
                        if (observerPid(p.pid) === process.pid) fs.rmSync(p.pid, { force: true });
                    }

                    return 0;
                }
                if (!app) throw new PrepError(`no ${target} app runs for this WORK: suite-env launch first`, 2);
                if (observerPid(p.pid) !== null)
                    throw new PrepError(`an observer of ${target} runs already: observe stop first`, 1);
                if (o.ws && target === 'desktop')
                    console.log(
                        'note: --ws sees no backend calls on desktop (they run in the main process); the mock counts them',
                    );
                fs.mkdirSync(p.dir, { recursive: true });
                fs.writeFileSync(p.file, '');
                const log = fs.openSync(path.join(p.dir, `${target}.log`), 'w');
                const child = spawn(
                    process.execPath,
                    [
                        import.meta.filename,
                        'observe',
                        'start',
                        '--run-observer',
                        '--work',
                        work,
                        '--target',
                        target,
                        ...o.sample.flatMap(s => ['--sample', s]),
                        ...(o.ws ? ['--ws'] : []),
                    ],
                    { detached: true, stdio: ['ignore', log, log] },
                );
                fs.closeSync(log);
                child.unref();
                fs.writeFileSync(p.pid, String(child.pid));
                for (let i = 0; i < 40 && !fs.readFileSync(p.file, 'utf8').includes('"kind":"info"'); i++)
                    await sleep(250);
                const info = readObservedLines(p.file).find(
                    (l): l is Extract<ObservedLine, { kind: 'info' }> => l.kind === 'info',
                );
                if (!info)
                    throw new PrepError(`the observer did not start, see ${path.join(p.dir, `${target}.log`)}`, 1);
                console.log(`observing ${target} into ${p.file} (${info.text})`);

                return 0;
            }
            case 'text': {
                if (!o.sel.length) break;
                if (!app) throw new PrepError(`no ${target} app runs for this WORK: suite-env launch first`, 2);
                const t = Date.now();
                for (const [sel, text] of Object.entries(await readTexts(app.url ?? null, o.sel))) {
                    append({ t, kind: 'text', path: sel, text });
                    console.log(`${sel}: ${text}`);
                }

                return 0;
            }
            case 'mark':
                if (!arg) break;
                append({ t: Date.now(), kind: 'mark', label: arg });
                console.log(`mark ${arg}`);

                return 0;
            case 'stop': {
                const pid = observerPid(p.pid);
                if (pid !== null) process.kill(pid, 'SIGTERM');
                fs.rmSync(p.pid, { force: true });
                console.log(pid !== null ? 'observer stopping' : 'no observer ran');

                return 0;
            }
            case 'summary': {
                const calls = w?.backend?.kind === 'mock' && w.backend.calls ? readMockCalls(w.backend.calls) : [];
                const s = summarize(readObservedLines(p.file), calls, o.from, o.to);
                if (o.json) console.log(JSON.stringify(s, null, 2));
                else {
                    const show = (title: string, c: Record<string, number>): void => {
                        const rows = Object.entries(c).sort((x, y) => y[1] - x[1]);
                        if (rows.length)
                            console.log(
                                `${title}:\n${rows.map(([k, n]) => `  ${String(n).padStart(5)}  ${k}`).join('\n')}`,
                            );
                    };
                    for (const n of s.notes) console.log(`(${n})`);
                    show('actions', s.actions);
                    show('state changes', s.state);
                    show('backend calls at the mock', s.mock);
                    show('websocket requests (web)', s.ws);
                    const texts = Object.entries(s.text ?? {});
                    if (texts.length) console.log(`text:\n${texts.map(([k, v]) => `  ${k}: ${v}`).join('\n')}`);
                    if (s.console.length)
                        console.log(
                            `console errors (${s.console.length}):\n${s.console
                                .slice(0, 20)
                                .map(t => `  ${t}`)
                                .join('\n')}`,
                        );
                }

                return 0;
            }
        }
    } catch (e) {
        if (e instanceof PrepError) {
            console.error(`FATAL: ${e.message}`);

            return e.exitCode;
        }
        throw e;
    }
    console.error(USAGE);

    return 2;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
