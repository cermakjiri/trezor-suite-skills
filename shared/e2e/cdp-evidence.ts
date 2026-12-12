// Screenshots and screen recordings of the Suite page for the app checks, over a CDP connection of their own (beside
// the chrome-devtools MCP's). Called by evidence.sh (web-e2e.sh / desktop-e2e.sh `shot`, `record`, `record-stop`).
//
//   node cdp-evidence.ts shot <port> <url match> <file.png>
//   node cdp-evidence.ts record <port> <url match> <dir> <max seconds>
//
// <url match> is a prefix or a suffix of the Suite page's URL (web `http://localhost:8000/`, desktop
// `/build/index.html`). `record` uses the browser's own mp4 recorder when it has one (Page.startScreenRecording:
// Chrome 157 has it, Electron 44 = Chromium 152 does not) and writes <dir>/clip.mp4; otherwise it streams JPEG frames
// (Page.startScreencast) into <dir> with their arrival times in <dir>/frames.txt for frames2mp4.swift. It writes
// <dir>/STARTED once recording, stops when <dir>/STOP appears, the page's connection closes or <max seconds> pass,
// and always ends by writing <dir>/DONE: `<native|frames|failed> <seconds> [frames]`.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import { type Cdp, CdpError, connectCdp } from '../cdp.ts';
import { errorMessage } from '../errors.ts';
import { parsePortArg } from '../parse.ts';

// The checks open the window at 1440×900 CSS px; frames are capped there (Retina would double them).
const MAX_W = 1440;
const MAX_H = 900;
// Frames arrive only when the page repaints, up to 60 per second during animations; keep at most this many.
const FPS = 15;

const PageTargetSchema = z.object({
    type: z.string(),
    url: z.string(),
    webSocketDebuggerUrl: z.exactOptional(z.string()),
});
const ScreenshotResultSchema = z.object({ data: z.string() });
const StartRecordingResultSchema = z.object({ stream: z.exactOptional(z.string()) });
const IoReadResultSchema = z.object({
    eof: z.exactOptional(z.boolean()),
    data: z.exactOptional(z.string()),
    base64Encoded: z.exactOptional(z.boolean()),
});
const ScreencastFrameEventSchema = z.object({
    data: z.string(),
    sessionId: z.number(),
});

/**
 * Pointer overlay for clips (the user asked to see where each click lands, 2026-11-11): a red dot follows the mouse,
 * a ripple marks each mousedown, Enter/Esc/arrows show as a badge, the focused text input gets an outline, and
 * `window.__aim(el)` scrolls a target into the middle of the viewport and parks the dot on it before the click.
 * CSSOM and the Web Animations API only, no <style> element, so the desktop's nonce-only style-src cannot block it.
 * PERF_EVIDENCE_POINTER=0 turns it off.
 */
const POINTER_OVERLAY = `(() => {
    if (window.__recOverlay) return;
    window.__recOverlay = true;
    const install = () => {
        const dot = document.createElement('div');
        Object.assign(dot.style, { position: 'fixed', left: '-40px', top: '-40px', width: '24px', height: '24px', margin: '-12px 0 0 -12px',
            borderRadius: '50%', background: 'rgba(255,72,72,.28)', border: '2px solid rgba(255,72,72,.95)',
            boxShadow: '0 0 0 2px rgba(255,255,255,.85), 0 2px 8px rgba(0,0,0,.35)', zIndex: '2147483647', pointerEvents: 'none',
            transition: 'left .12s linear, top .12s linear, transform .12s' });
        const badge = document.createElement('div');
        Object.assign(badge.style, { position: 'fixed', left: '50%', bottom: '28px', transform: 'translateX(-50%)', padding: '6px 14px',
            borderRadius: '8px', background: 'rgba(20,20,20,.85)', color: '#fff', font: '600 15px/1.3 -apple-system, system-ui, sans-serif',
            zIndex: '2147483647', pointerEvents: 'none', opacity: '0', transition: 'opacity .2s' });
        document.body.append(dot, badge);
        const move = (x, y) => { dot.style.left = x + 'px'; dot.style.top = y + 'px'; };
        addEventListener('mousemove', e => move(e.clientX, e.clientY), true);
        addEventListener('mousedown', e => {
            move(e.clientX, e.clientY);
            dot.style.transform = 'scale(.7)';
            const ring = document.createElement('div');
            Object.assign(ring.style, { position: 'fixed', left: e.clientX + 'px', top: e.clientY + 'px', width: '18px', height: '18px',
                margin: '-9px 0 0 -9px', borderRadius: '50%', border: '3px solid rgba(255,72,72,.95)', zIndex: '2147483646', pointerEvents: 'none' });
            document.body.appendChild(ring);
            ring.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(4.5)', opacity: 0 }], { duration: 800, easing: 'ease-out' })
                .finished.then(() => ring.remove(), () => ring.remove());
        }, true);
        addEventListener('mouseup', () => { dot.style.transform = ''; }, true);
        const keys = { Enter: '⏎ Enter', Escape: 'Esc', ArrowDown: '↓', ArrowUp: '↑', ArrowLeft: '←', ArrowRight: '→', Tab: 'Tab', Backspace: '⌫' };
        let timer;
        addEventListener('keydown', e => {
            if (!keys[e.key]) return;
            badge.textContent = keys[e.key];
            badge.style.opacity = '1';
            clearTimeout(timer);
            timer = setTimeout(() => { badge.style.opacity = '0'; }, 900);
        }, true);
        document.addEventListener('focusin', e => {
            const t = e.target;
            if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName) && t.offsetWidth > 4) { t.style.outline = '3px solid rgba(255,72,72,.9)'; t.style.outlineOffset = '2px'; }
        }, true);
        document.addEventListener('focusout', e => { const t = e.target; if (t && t.style) { t.style.outline = ''; t.style.outlineOffset = ''; } }, true);
        window.__aim = async (el, ms = 700) => {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
            await new Promise(r => setTimeout(r, 450));
            const b = el.getBoundingClientRect();
            move(b.left + b.width / 2, b.top + b.height / 2);
            await new Promise(r => setTimeout(r, ms));
            const c = el.getBoundingClientRect();
            return { x: Math.round(c.left + c.width / 2), y: Math.round(c.top + c.height / 2), inView: c.top >= 0 && c.bottom <= innerHeight };
        };
    };
    if (document.body) install(); else addEventListener('DOMContentLoaded', install, { once: true });
})();`;

const injectPointerOverlay = async (cdp: Cdp): Promise<void> => {
    if (process.env.PERF_EVIDENCE_POINTER === '0') return;
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: POINTER_OVERLAY }).catch(() => undefined);
    await cdp.send('Runtime.evaluate', { expression: POINTER_OVERLAY }).catch(() => undefined);
};

const findPageWsUrl = async (port: number, match: string): Promise<string> => {
    const raw: unknown = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const list = z.array(PageTargetSchema).parse(raw);
    const page = list.find(t => t.type === 'page' && (t.url.startsWith(match) || t.url.endsWith(match)));
    if (!page?.webSocketDebuggerUrl) {
        throw new Error(`no page on CDP :${port} whose URL starts or ends with ${match}`);
    }

    return page.webSocketDebuggerUrl;
};

/**
 * Chrome's recorder sometimes writes colour primaries 0 (reserved) into the mp4 `colr nclx` box, seen on
 * 2026-11-11 with a 1440x756 clip. Chrome then rejects the whole file (MEDIA_ERR_SRC_NOT_SUPPORTED), on GitHub too.
 * Primaries 1 (BT.709) match the sRGB transfer and BT.709 matrix the recorder writes beside them.
 */
const fixReservedColourPrimaries = (clipPath: string): boolean => {
    const clip = fs.readFileSync(clipPath);
    const at = clip.indexOf('colrnclx');
    if (at < 0 || clip.readUInt16BE(at + 8) !== 0) return false;
    clip.writeUInt16BE(1, at + 8);
    fs.writeFileSync(clipPath, clip);

    return true;
};

const shot = async (port: number, match: string, target: string): Promise<void> => {
    const cdp = await connectCdp(await findPageWsUrl(port, match));
    try {
        const { data } = ScreenshotResultSchema.parse(await cdp.send('Page.captureScreenshot', { format: 'png' }));
        fs.writeFileSync(target, Buffer.from(data, 'base64'));
        console.log(`saved ${target}`);
    } finally {
        cdp.close();
    }
};

const record = async (port: number, match: string, dir: string, maxSec: number): Promise<void> => {
    const file = (name: string): string => path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    const cdp = await connectCdp(await findPageWsUrl(port, match));
    let closed = false;
    void cdp.closed.then(() => {
        closed = true;
    });
    await injectPointerOverlay(cdp);
    const startedAt = Date.now();
    const seconds = (): string => ((Date.now() - startedAt) / 1000).toFixed(1);
    const untilStop = async (): Promise<void> => {
        const end = startedAt + maxSec * 1000;
        while (Date.now() < end && !fs.existsSync(file('STOP')) && !closed) await sleep(200);
    };

    let stream: string | undefined;
    try {
        ({ stream } = StartRecordingResultSchema.parse(
            await cdp.send('Page.startScreenRecording', { maxWidth: MAX_W, maxHeight: MAX_H }),
        ));
    } catch (error) {
        // -32601: the method does not exist in this Chromium; anything else is a real failure.
        if (!(error instanceof CdpError && error.code === -32601)) throw error;
    }

    if (stream) {
        fs.writeFileSync(file('STARTED'), 'native\n');
        await untilStop();
        try {
            await cdp.send('Page.stopScreenRecording');
            const out = fs.openSync(file('clip.mp4'), 'w');
            for (let eof = false; !eof;) {
                const chunk = IoReadResultSchema.parse(await cdp.send('IO.read', { handle: stream }));
                eof = chunk.eof === true;
                if (chunk.data) fs.writeSync(out, Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'binary'));
            }
            fs.closeSync(out);
            await cdp.send('IO.close', { handle: stream }).catch(() => undefined);
            const fixed = fixReservedColourPrimaries(file('clip.mp4')) ? ' colr-primaries-fixed' : '';
            fs.writeFileSync(file('DONE'), `native ${seconds()}${fixed}\n`);
        } catch (error) {
            // The page's connection closed before the stream was read (Chrome quit): the clip is lost.
            fs.writeFileSync(file('DONE'), `failed ${seconds()} ${errorMessage(error)}\n`);
        }
        cdp.close();

        return;
    }

    const list = fs.openSync(file('frames.txt'), 'w');
    let count = 0;
    let lastWritten = 0;
    type Frame = { data: string; at: number };
    const slot: { held: Frame | null } = { held: null };
    const write = (frame: Frame): void => {
        const name = `frame-${String(count).padStart(5, '0')}.jpg`;
        count += 1;
        lastWritten = frame.at;
        fs.writeFileSync(file(name), Buffer.from(frame.data, 'base64'));
        fs.writeSync(list, `${frame.at.toFixed(3)} ${name}\n`);
    };
    cdp.on('Page.screencastFrame', params => {
        const parsed = ScreencastFrameEventSchema.safeParse(params);
        if (!parsed.success) return;
        const { data, sessionId } = parsed.data;
        void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
        const frame: Frame = { data, at: Date.now() / 1000 };
        if (count === 0 || frame.at - lastWritten >= 1 / FPS) {
            write(frame);
            slot.held = null;
        } else {
            // Too soon after the last one; keep it so the final state of a burst is never dropped.
            slot.held = frame;
        }
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: MAX_W, maxHeight: MAX_H });
    fs.writeFileSync(file('STARTED'), 'frames\n');
    const flusher = setInterval(() => {
        if (slot.held && Date.now() / 1000 - lastWritten >= 1 / FPS) {
            write(slot.held);
            slot.held = null;
        }
    }, 1000 / FPS);
    await untilStop();
    clearInterval(flusher);
    await cdp.send('Page.stopScreencast').catch(() => undefined);
    if (slot.held) write(slot.held);
    fs.writeSync(list, `${(Date.now() / 1000).toFixed(3)} END\n`);
    fs.closeSync(list);
    fs.writeFileSync(file('DONE'), `frames ${seconds()} ${count}\n`);
    cdp.close();
};

const [cmd, portArg, match, target, maxArg] = process.argv.slice(2);
try {
    if ((cmd !== 'shot' && cmd !== 'record') || !match || !target)
        throw new Error('usage: cdp-evidence.ts shot|record <port> <url match> <file|dir> [max seconds]');
    const port = parsePortArg(portArg, '<port>');
    if (cmd === 'shot') await shot(port, match, target);
    else await record(port, match, target, Number(maxArg) || 120);
} catch (error) {
    console.error(`FATAL: ${errorMessage(error)}`);
    if (cmd === 'record' && target && !fs.existsSync(path.join(target, 'DONE'))) {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'DONE'), `failed 0 ${errorMessage(error)}\n`);
    }
    process.exit(1);
}
