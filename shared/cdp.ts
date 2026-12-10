/**
 * A minimal Chrome DevTools Protocol client over Node's built-in WebSocket: one browser connection, flat sessions per
 * page. Shared by the app keeper (shared/app-keeper.ts) and the observers, which each open their own connection next to
 * the MCP's.
 */

export interface TargetInfo {
    targetId: string;
    type: string;
    url: string;
    attached?: boolean;
}
type Params = Record<string, unknown>;
type Listener = (params: Params, sessionId: string | undefined) => void;

export class CdpError extends Error {}

export interface Cdp {
    send: <T = Params>(method: string, params?: Params, sessionId?: string) => Promise<T>;
    on: (method: string, fn: Listener) => () => void;
    close: () => void;
    /** settles when the browser connection closes (the app quit, or close()) */
    closed: Promise<void>;
}

const isObject = (v: unknown): v is Params => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The browser's websocket URL from /json/version, or null when nothing answers on the port. */
export const browserWsUrl = async (port = 9222, timeoutMs = 3000): Promise<string | null> => {
    try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
        const body: unknown = await r.json();

        return isObject(body) && typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : null;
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
                send: <T = Params>(method: string, params: Params = {}, sessionId?: string): Promise<T> =>
                    new Promise<T>((res, rej) => {
                        if (ws.readyState !== WebSocket.OPEN) {
                            rej(new CdpError(`${method}: the CDP connection is closed`));

                            return;
                        }
                        const id = nextId++;
                        pending.set(id, { resolve: v => res(v as T), reject: rej, method });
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
            let msg: unknown;
            try {
                msg = JSON.parse(String(ev.data));
            } catch {
                return;
            }
            if (!isObject(msg)) return;
            const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
            if (typeof msg.id === 'number') {
                const p = pending.get(msg.id);
                if (!p) return;
                pending.delete(msg.id);
                if (isObject(msg.error)) p.reject(new CdpError(`${p.method}: ${String(msg.error.message)}`));
                else p.resolve(isObject(msg.result) ? msg.result : {});

                return;
            }
            if (typeof msg.method === 'string') {
                const params = isObject(msg.params) ? msg.params : {};
                for (const fn of listeners.get(msg.method) ?? []) fn(params, sessionId);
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
    const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');

    return Array.isArray(r.targetInfos)
        ? r.targetInfos.filter(
              (t): t is TargetInfo =>
                  isObject(t) &&
                  typeof t.targetId === 'string' &&
                  typeof t.type === 'string' &&
                  typeof t.url === 'string',
          )
        : [];
};

/** A flat session on a target (its CDP sessionId). */
export const attach = async (cdp: Cdp, targetId: string): Promise<string> => {
    const r = await cdp.send<{ sessionId?: unknown }>('Target.attachToTarget', { targetId, flatten: true });
    if (typeof r.sessionId !== 'string') throw new CdpError(`attaching to ${targetId} gave no session`);

    return r.sessionId;
};

/** Runtime.evaluate by value; throws with the page's exception text. */
export const evaluate = async (
    cdp: Cdp,
    sessionId: string,
    expression: string,
    timeoutMs = 30000,
): Promise<unknown> => {
    const r = await cdp.send<{ result?: unknown; exceptionDetails?: unknown }>(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs },
        sessionId,
    );
    if (isObject(r.exceptionDetails)) {
        const ex = r.exceptionDetails.exception;
        const text =
            isObject(ex) && typeof ex.description === 'string' ? ex.description : String(r.exceptionDetails.text);
        throw new CdpError(text);
    }

    return isObject(r.result) ? r.result.value : undefined;
};

/** The Suite page among the targets: the web app on its localhost port, or the desktop renderer. */
export const isSuitePage = (t: TargetInfo, webUrl: string | null): boolean =>
    t.type === 'page' &&
    (webUrl ? t.url.startsWith(webUrl) : t.url.endsWith('/build/index.html') || t.url.startsWith('suite://app/'));
