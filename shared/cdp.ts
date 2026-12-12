/**
 * A minimal Chrome DevTools Protocol client over Node's built-in WebSocket: one browser connection, flat sessions per
 * page. Shared by the app keeper (shared/app-keeper.ts) and the observers, which each open their own connection next to
 * the MCP's.
 */

import { z } from 'zod';

export const TargetInfoSchema = z.object({
    targetId: z.string(),
    type: z.string(),
    url: z.string(),
    attached: z.exactOptional(z.boolean()),
});
export type TargetInfo = z.infer<typeof TargetInfoSchema>;

const ParamsSchema = z.record(z.string(), z.unknown());
type Params = z.infer<typeof ParamsSchema>;
type Listener = (params: Params, sessionId: string | undefined) => void;

const VersionSchema = z.object({ webSocketDebuggerUrl: z.string() });
const CdpMessageSchema = z.object({
    id: z.exactOptional(z.number()),
    sessionId: z.exactOptional(z.string()),
    error: z.exactOptional(z.object({ message: z.unknown(), code: z.exactOptional(z.number()) })),
    result: z.exactOptional(ParamsSchema),
    method: z.exactOptional(z.string()),
    params: z.exactOptional(ParamsSchema),
});
const TargetsResultSchema = z.object({ targetInfos: z.array(TargetInfoSchema) });
const AttachResultSchema = z.object({ sessionId: z.string() });
const EvaluateResultSchema = z.object({
    result: z.exactOptional(z.object({ value: z.unknown() })),
    exceptionDetails: z.exactOptional(
        z.object({
            text: z.unknown(),
            exception: z.exactOptional(z.object({ description: z.exactOptional(z.string()) })),
        }),
    ),
});

export class CdpError extends Error {
    readonly code?: number;
    constructor(message: string, code?: number) {
        super(message);
        if (code !== undefined) this.code = code;
    }
}

export interface Cdp {
    send: (method: string, params?: Params, sessionId?: string) => Promise<Params>;
    on: (method: string, fn: Listener) => () => void;
    close: () => void;
    /** settles when the browser connection closes (the app quit, or close()) */
    closed: Promise<void>;
}

/** The browser's websocket URL from /json/version, or null when nothing answers on the port. */
export const browserWsUrl = async (port = 9222, timeoutMs = 3000): Promise<string | null> => {
    try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
        const body = VersionSchema.safeParse(await r.json());

        return body.success ? body.data.webSocketDebuggerUrl : null;
    } catch {
        return null;
    }
};

export const connectCdp = (wsUrl: string, timeoutMs = 10000): Promise<Cdp> =>
    new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let nextId = 1;
        const pending = new Map<number, { resolve: (v: Params) => void; reject: (e: Error) => void; method: string }>();
        const listeners = new Map<string, Set<Listener>>();
        let markClosed: () => void = () => {};
        const closed = new Promise<void>(r => {
            markClosed = r;
        });
        const timer = setTimeout(() => {
            ws.close();
            reject(new CdpError(`no CDP connection to ${wsUrl} within ${timeoutMs} ms`));
        }, timeoutMs);
        ws.addEventListener('open', () => {
            clearTimeout(timer);
            resolve({
                send: (method: string, params: Params = {}, sessionId?: string): Promise<Params> =>
                    new Promise<Params>((res, rej) => {
                        if (ws.readyState !== WebSocket.OPEN) {
                            rej(new CdpError(`${method}: the CDP connection is closed`));

                            return;
                        }
                        const id = nextId++;
                        pending.set(id, { resolve: res, reject: rej, method });
                        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
                    }),
                on: (method, fn) => {
                    const set = listeners.get(method) ?? new Set<Listener>();
                    set.add(fn);
                    listeners.set(method, set);

                    return () => set.delete(fn);
                },
                close: () => ws.close(),
                closed,
            });
        });
        ws.addEventListener('message', ev => {
            let raw: unknown;
            try {
                raw = JSON.parse(String(ev.data));
            } catch {
                return;
            }
            const parsed = CdpMessageSchema.safeParse(raw);
            if (!parsed.success) return;
            const msg = parsed.data;
            if (msg.id !== undefined) {
                const p = pending.get(msg.id);
                if (!p) return;
                pending.delete(msg.id);
                if (msg.error) p.reject(new CdpError(`${p.method}: ${String(msg.error.message)}`, msg.error.code));
                else p.resolve(msg.result ?? {});

                return;
            }
            if (msg.method !== undefined) {
                const params = msg.params ?? {};
                for (const fn of listeners.get(msg.method) ?? []) fn(params, msg.sessionId);
            }
        });
        ws.addEventListener('close', () => {
            clearTimeout(timer);
            for (const p of pending.values()) p.reject(new CdpError(`${p.method}: the CDP connection closed`));
            pending.clear();
            markClosed();
        });
        ws.addEventListener('error', () => {
            // 'close' follows and settles everything; before 'open' the timer or close rejects the connect
        });
    });

export const targetsOf = async (cdp: Cdp): Promise<TargetInfo[]> => {
    const r = TargetsResultSchema.safeParse(await cdp.send('Target.getTargets'));

    return r.success ? r.data.targetInfos : [];
};

/** A flat session on a target (its CDP sessionId). */
export const attach = async (cdp: Cdp, targetId: string): Promise<string> => {
    const r = AttachResultSchema.safeParse(await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    if (!r.success) throw new CdpError(`attaching to ${targetId} gave no session`);

    return r.data.sessionId;
};

/** Runtime.evaluate by value; throws with the page's exception text. */
export const evaluate = async (
    cdp: Cdp,
    sessionId: string,
    expression: string,
    timeoutMs = 30000,
): Promise<unknown> => {
    const r = EvaluateResultSchema.safeParse(
        await cdp.send(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs },
            sessionId,
        ),
    );
    if (!r.success) return undefined;
    if (r.data.exceptionDetails) {
        const text = r.data.exceptionDetails.exception?.description ?? String(r.data.exceptionDetails.text);
        throw new CdpError(text);
    }

    return r.data.result?.value;
};

/** The Suite page among the targets: the web app on its localhost port, or the desktop renderer. */
export const isSuitePage = (t: TargetInfo, webUrl: string | null): boolean =>
    t.type === 'page' &&
    (webUrl ? t.url.startsWith(webUrl) : t.url.endsWith('/build/index.html') || t.url.startsWith('suite://app/'));
