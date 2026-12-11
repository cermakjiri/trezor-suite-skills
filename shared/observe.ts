/**
 * suite-drive's observer: a CDP connection of its own to the app suite-env launched, writing what happens while an
 * agent (or a test) drives it, as JSON lines, so a base and a PR build can be compared by counts.
 *
 *   suite-drive observe start --work W --target web|desktop [--sample <state path>]… [--ws]
 *   suite-drive observe mark <label> --work W --target …       a step boundary, for `summary --from/--to`
 *   suite-drive observe stop --work W --target …
 *   suite-drive observe summary --work W --target … [--from <mark>] [--to <mark>] [--json]
 *
 * It records, into <WORK>/observe/<target>.jsonl, every line { t (epoch ms), kind, … }:
 *   action   Redux action types, from the app's `suite.actions` tool (automation tools v2) when the build has it;
 *   state    a change of each --sample path (polled through `suite.state`): the path and the value's size, never the
 *            value, which may hold addresses, amounts or labels;
 *   ws       with --ws, on web: the method of each backend websocket request the page and its workers send (CDP
 *            Network events). Desktop backends run in Electron's main process, out of CDP's sight;
 *   console  console errors and uncaught exceptions, long tokens (addresses, ids) redacted;
 *   mark     the step boundaries.
 * The mock backend (suite-env backend mock) records its own calls (backend-calls.jsonl); summary folds them in, by
 * method, for the same time window, on both targets. Counts only: never time anything through this (or the MCPs).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { type Cdp, attach, browserWsUrl, connectCdp, evaluate, isSuitePage, targetsOf } from './cdp.ts';
import { checkWork, readWork } from './suite-env.ts';
import { PrepError } from './worktree.ts';

type Target = 'web' | 'desktop';
export interface ObservedLine {
    t: number;
    kind: 'action' | 'state' | 'ws' | 'console' | 'mark' | 'info';
    type?: string;
    path?: string;
    size?: number | null;
    method?: string;
    text?: string;
    label?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
/** A CDP RemoteObject as text: its primitive value, else its description. */
const textOf = (v: unknown): string => {
    if (!isObj(v)) return '';
    if (isStr(v.value) || typeof v.value === 'number' || typeof v.value === 'boolean') return String(v.value);

    return isStr(v.description) ? v.description : '';
};

/** Long letter-and-digit runs (addresses, xpubs, txids, device ids) out of a text; the words stay. */
export const redact = (text: string): string => text.replace(/(0x)?[A-Za-z0-9]{25,}/g, '<redacted>').slice(0, 300);

/** A backend request's method from a websocket frame: blockbook's `method`, blockfrost's and ripple's `command`. */
export const methodOf = (payload: string): string | null => {
    try {
        const v: unknown = JSON.parse(payload);
        if (!isObj(v)) return null;
        // a request carries an id and a method; replies and pushes have data instead
        if (isStr(v.method)) return v.method;
        if (isStr(v.command)) return v.command;

        return null;
    } catch {
        return null;
    }
};

/** The size of a sampled value: its length for an array, string or object, null for nothing, 1 otherwise. */
export const sizeOf = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    if (Array.isArray(v) || isStr(v)) return v.length;
    if (isObj(v)) return Object.keys(v).length;

    return 1;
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
        if (s !== session || !isObj(p.exceptionDetails)) return;
        const ex = p.exceptionDetails.exception;
        o.write({
            t: now(),
            kind: 'console',
            text: redact(textOf(ex) || (isStr(p.exceptionDetails.text) ? p.exceptionDetails.text : 'an exception')),
        });
    });
    await cdp.send('Runtime.enable', {}, session);
    if (o.ws) {
        cdp.on('Network.webSocketFrameSent', p => {
            const r = p.response;
            const method = isObj(r) && isStr(r.payloadData) ? methodOf(r.payloadData) : null;
            if (method) o.write({ t: now(), kind: 'ws', method });
        });
        // the blockchain-link workers are targets of their own: attach to them as they start
        cdp.on('Target.attachedToTarget', p => {
            if (isStr(p.sessionId)) void cdp.send('Network.enable', {}, p.sessionId).catch(() => undefined);
        });
        await cdp.send('Network.enable', {}, session);
        await cdp.send(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            session,
        );
    }
    // the clock the app's action times use: performance.now() from its time origin
    const origin = Number(await evaluate(cdp, session, 'performance.timeOrigin'));
    // a probe that changes nothing: the buffer is the app's, an agent may read it through the MCP meanwhile
    const probe = (await evaluate(
        cdp,
        session,
        TOOL('suite.actions', { action: 'count', since: Number.MAX_VALUE }),
    )) as unknown;
    const hasActions = isObj(probe) && !probe.missing;
    o.write({
        t: now(),
        kind: 'info',
        text: hasActions ? 'actions from suite.actions' : 'no suite.actions in this build: actions are not recorded',
    });
    let since = Number(await evaluate(cdp, session, 'performance.now()'));
    const last = new Map<string, string>();
    const poll = async (): Promise<void> => {
        if (hasActions) {
            const r = (await evaluate(
                cdp,
                session,
                TOOL('suite.actions', { action: 'read', since, limit: 5000 }),
            )) as unknown;
            const value = isObj(r) && isObj(r.value) ? r.value : {};
            const entries = Array.isArray(value.entries) ? value.entries : [];
            if (value.truncated === true)
                o.write({ t: now(), kind: 'info', text: 'actions came faster than read: some are missing' });
            for (const e of entries) {
                if (!isObj(e) || !isStr(e.type) || typeof e.time !== 'number') continue;
                o.write({ t: Math.round(origin + e.time), kind: 'action', type: e.type });
                since = Math.max(since, e.time + 0.001);
            }
        }
        for (const p of o.samples) {
            const r = (await evaluate(cdp, session, TOOL('suite.state', { path: p, maxChars: 1 << 22 }))) as unknown;
            const value = isObj(r) && isObj(r.value) ? r.value.value : undefined;
            const text = JSON.stringify(value) ?? 'undefined';
            if (last.get(p) !== text) {
                if (last.has(p)) o.write({ t: now(), kind: 'state', path: p, size: sizeOf(value) });
                last.set(p, text);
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
export interface Summary {
    window: { from: number | null; to: number | null };
    actions: Record<string, number>;
    state: Record<string, number>;
    ws: Record<string, number>;
    mock: Record<string, number>;
    console: string[];
    notes: string[];
}
const count = (into: Record<string, number>, key: string): void => {
    into[key] = (into[key] ?? 0) + 1;
};
export const readLines = <T>(file: string, is: (v: unknown) => v is T): T[] =>
    fs.existsSync(file)
        ? fs
              .readFileSync(file, 'utf8')
              .split('\n')
              .filter(Boolean)
              .flatMap(l => {
                  try {
                      const v: unknown = JSON.parse(l);

                      return is(v) ? [v] : [];
                  } catch {
                      return [];
                  }
              })
        : [];
const isLine = (v: unknown): v is ObservedLine => isObj(v) && typeof v.t === 'number' && isStr(v.kind);
const isCall = (v: unknown): v is { t: number; method: string } =>
    isObj(v) && typeof v.t === 'number' && isStr(v.method);

/** Counts per kind between two marks (the first mark of each label; the whole file without them). */
export const summarize = (
    lines: ObservedLine[],
    mockCalls: { t: number; method: string }[],
    from?: string,
    to?: string,
): Summary => {
    const markAt = (label?: string): number | null => {
        if (!label) return null;
        const m = lines.find(l => l.kind === 'mark' && l.label === label);
        if (!m)
            throw new PrepError(
                `no mark "${label}" (marks: ${
                    lines
                        .filter(l => l.kind === 'mark')
                        .map(l => l.label)
                        .join(', ') || 'none'
                })`,
                2,
            );

        return m.t;
    };
    const a = markAt(from);
    const b = markAt(to);
    const inside = (t: number): boolean => (a === null || t >= a) && (b === null || t < b);
    const s: Summary = { window: { from: a, to: b }, actions: {}, state: {}, ws: {}, mock: {}, console: [], notes: [] };
    for (const l of lines) {
        if (l.kind === 'info' && l.text) s.notes.push(l.text);
        if (!inside(l.t)) continue;
        if (l.kind === 'action' && l.type) count(s.actions, l.type);
        if (l.kind === 'state' && l.path) count(s.state, l.path);
        if (l.kind === 'ws' && l.method) count(s.ws, l.method);
        if (l.kind === 'console' && l.text) s.console.push(l.text);
    }
    for (const c of mockCalls) if (inside(c.t)) count(s.mock, c.method);

    return s;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: suite-drive observe <command> (see the header of shared/observe.ts)
  observe start --work W --target web|desktop [--sample <state path>]… [--ws]
  observe mark <label> --work W --target …
  observe stop --work W --target …
  observe summary --work W --target … [--from <mark>] [--to <mark>] [--json]`;

const alive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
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
                ws: { type: 'boolean', default: false },
                from: { type: 'string' },
                to: { type: 'string' },
                json: { type: 'boolean', default: false },
                'run-observer': { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${(e as Error).message}\n${USAGE}`);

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
        switch (cmd) {
            case 'start': {
                if (o['run-observer']) {
                    // the detached observer itself
                    await observe({ target, webUrl: app?.url ?? null, samples: o.sample, ws: o.ws, write: append });

                    return 0;
                }
                if (!app) throw new PrepError(`no ${target} app runs for this WORK: suite-env launch first`, 2);
                if (fs.existsSync(p.pid) && alive(Number(fs.readFileSync(p.pid, 'utf8'))))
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
                const info = readLines(p.file, isLine).find(l => l.kind === 'info');
                if (!info)
                    throw new PrepError(`the observer did not start, see ${path.join(p.dir, `${target}.log`)}`, 1);
                console.log(`observing ${target} into ${p.file} (${info.text ?? ''})`);

                return 0;
            }
            case 'mark':
                if (!arg) break;
                append({ t: Date.now(), kind: 'mark', label: arg });
                console.log(`mark ${arg}`);

                return 0;
            case 'stop': {
                const pid = fs.existsSync(p.pid) ? Number(fs.readFileSync(p.pid, 'utf8')) : 0;
                if (alive(pid)) process.kill(pid, 'SIGTERM');
                fs.rmSync(p.pid, { force: true });
                console.log(alive(pid) ? 'observer stopping' : 'no observer ran');

                return 0;
            }
            case 'summary': {
                const calls = w?.backend?.calls ? readLines(w.backend.calls, isCall) : [];
                const s = summarize(readLines(p.file, isLine), calls, o.from, o.to);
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
