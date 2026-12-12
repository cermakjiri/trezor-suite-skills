/**
 * The app keeper: a CDP connection that lives as long as one app, so what must hold for every page of it holds even
 * when nobody else is attached. CDP drops a session's init scripts and URL blocks when the session detaches, so the
 * MCP's `navigate_page` initScript only lasts for that MCP; the keeper's last for the app.
 *
 *   node app-keeper.ts --out <OUT> [--port 9222] [--init <js>]… [--block <url pattern>]… [--navigate <url>]
 *
 * For every page target, present or later: the init scripts run before the page's own scripts, the URL patterns are
 * blocked (Network.setBlockedURLs). With --navigate, the first page goes there once it is set up. Writes
 * <OUT>/keeper.pid and lines to stdout; exits when the app closes the connection. Started detached by suite-env launch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { type Cdp, type TargetInfo, TargetInfoSchema, attach, browserWsUrl, connectCdp, targetsOf } from './cdp.ts';
import { PrepError, errorMessage } from './errors.ts';
import { parsePortArg } from './parse.ts';

export interface KeeperOptions {
    port: number;
    init: string[];
    block: string[];
    navigate?: string;
    log?: (line: string) => void;
}

/** Sets a page up; resolves with its session. */
export const preparePage = async (cdp: Cdp, t: TargetInfo, o: KeeperOptions): Promise<string> => {
    const sessionId = await attach(cdp, t.targetId);
    await cdp.send('Page.enable', {}, sessionId);
    for (const source of o.init) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
    if (o.block.length) {
        await cdp.send('Network.enable', {}, sessionId);
        await cdp.send('Network.setBlockedURLs', { urls: o.block }, sessionId);
    }

    return sessionId;
};

/** Keeps every page of the app set up until the connection closes. */
export const keep = async (o: KeeperOptions): Promise<void> => {
    const log = o.log ?? ((line: string): void => console.log(line));
    const ws = await browserWsUrl(o.port);
    if (!ws) throw new Error(`nothing answers CDP on :${o.port}`);
    const cdp = await connectCdp(ws);
    // one setup per page, shared: Target.setDiscoverTargets reports the pages that already exist as created too
    const sessions = new Map<string, Promise<string | null>>();
    const setUp = (t: TargetInfo): Promise<string | null> => {
        if (t.type !== 'page') return Promise.resolve(null);
        const known = sessions.get(t.targetId);
        if (known) return known;
        const p = preparePage(cdp, t, o).then(
            s => {
                log(`set up ${t.url || t.targetId}`);

                return s;
            },
            (e: unknown) => {
                log(`could not set up ${t.url || t.targetId}: ${errorMessage(e)}`);

                return null;
            },
        );
        sessions.set(t.targetId, p);

        return p;
    };
    cdp.on('Target.targetCreated', p => {
        const parsed = TargetInfoSchema.safeParse(p.targetInfo);
        if (parsed.success) void setUp(parsed.data);
    });
    cdp.on('Target.targetDestroyed', p => {
        if (typeof p.targetId === 'string') sessions.delete(p.targetId);
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    let first: string | null = null;
    for (const t of await targetsOf(cdp)) {
        const s = await setUp(t);
        first ??= s;
    }
    if (o.navigate) {
        if (!first) throw new Error('the app has no page to navigate');
        await cdp.send('Page.navigate', { url: o.navigate }, first);
        log(`navigated to ${o.navigate}`);
    }
    log('KEEPING');
    await cdp.closed;
    log('the app closed the connection');
};

if (import.meta.main) {
    const { values: v } = parseArgs({
        options: {
            out: { type: 'string' },
            port: { type: 'string', default: '9222' },
            init: { type: 'string', multiple: true, default: [] },
            block: { type: 'string', multiple: true, default: [] },
            navigate: { type: 'string' },
        },
    });
    if (!v.out) {
        console.error(
            'usage: node app-keeper.ts --out <OUT> [--port N] [--init JS]… [--block PATTERN]… [--navigate URL]',
        );
        process.exit(2);
    }
    let port: number;
    try {
        port = parsePortArg(v.port);
    } catch (e) {
        console.error(errorMessage(e));
        process.exit(e instanceof PrepError ? e.exitCode : 2);
    }
    fs.mkdirSync(v.out, { recursive: true });
    const pidFile = path.join(v.out, 'keeper.pid');
    fs.writeFileSync(pidFile, String(process.pid));
    try {
        await keep({
            port,
            init: v.init,
            block: v.block,
            ...(v.navigate !== undefined ? { navigate: v.navigate } : {}),
        });
    } catch (e) {
        console.error(`FATAL: ${errorMessage(e)}`);
        process.exitCode = 1;
    } finally {
        // only this keeper's own file: a newer keeper of the same OUT may have replaced it
        if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') === String(process.pid)) fs.rmSync(pidFile);
    }
}
