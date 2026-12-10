// Screenshots and screen recordings of the Suite page for the app checks, over a CDP connection of their own (beside
// the chrome-devtools MCP's). Called by evidence.sh (web-e2e.sh / desktop-e2e.sh `shot`, `record`, `record-stop`).
//
//   node cdp-evidence.mjs shot <port> <url match> <file.png>
//   node cdp-evidence.mjs record <port> <url match> <dir> <max seconds>
//
// <url match> is a prefix or a suffix of the Suite page's URL (web `http://localhost:8000/`, desktop
// `/build/index.html`). `record` uses the browser's own mp4 recorder when it has one (Page.startScreenRecording:
// Chrome 157 has it, Electron 44 = Chromium 152 does not) and writes <dir>/clip.mp4; otherwise it streams JPEG frames
// (Page.startScreencast) into <dir> with their arrival times in <dir>/frames.txt for frames2mp4.swift. It writes
// <dir>/STARTED once recording, stops when <dir>/STOP appears, the page's connection closes or <max seconds> pass,
// and always ends by writing <dir>/DONE: `<native|frames|failed> <seconds> [frames]`.
import fs from 'node:fs';
import path from 'node:path';

const [cmd, port, match, target, maxArg] = process.argv.slice(2);
// The checks open the window at 1440×900 CSS px; frames are capped there (Retina would double them).
const MAX_W = 1440;
const MAX_H = 900;
// Frames arrive only when the page repaints, up to 60 per second during animations; keep at most this many.
const FPS = 15;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

const injectPointerOverlay = async cdp => {
    if (process.env.PERF_EVIDENCE_POINTER === '0') return;
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: POINTER_OVERLAY }).catch(() => {});
    await cdp.send('Runtime.evaluate', { expression: POINTER_OVERLAY }).catch(() => {});
};

const findPage = async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = list.find(t => t.type === 'page' && (t.url.startsWith(match) || t.url.endsWith(match)));
    if (!page) {
        throw new Error(`no page on CDP :${port} whose URL starts or ends with ${match}`);
    }

    return page;
};

const connect = async url => {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error(`CDP websocket ${url} failed`)), { once: true });
    });
    let lastId = 0;
    const pending = new Map();
    const handlers = new Map();
    const state = { closed: false };
    ws.addEventListener('message', event => {
        const msg = JSON.parse(event.data);
        if (msg.id === undefined) {
            handlers.get(msg.method)?.(msg.params);

            return;
        }
        const call = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
            call?.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
        } else {
            call?.resolve(msg.result);
        }
    });
    ws.addEventListener('close', () => {
        state.closed = true;
        for (const call of pending.values()) call.reject(new Error('CDP connection closed'));
        pending.clear();
    });

    return {
        state,
        on: (method, handler) => handlers.set(method, handler),
        send: (method, params = {}) =>
            new Promise((resolve, reject) => {
                if (state.closed) {
                    reject(new Error('CDP connection closed'));

                    return;
                }
                lastId += 1;
                pending.set(lastId, { resolve, reject });
                ws.send(JSON.stringify({ id: lastId, method, params }));
            }),
        close: () => ws.close(),
    };
};

const shot = async () => {
    const cdp = await connect((await findPage()).webSocketDebuggerUrl);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(target, Buffer.from(data, 'base64'));
    cdp.close();
    console.log(`saved ${target}`);
};

const record = async () => {
    /**
     * Chrome's recorder sometimes writes colour primaries 0 (reserved) into the mp4 `colr nclx` box, seen on
     * 2026-11-11 with a 1440x756 clip. Chrome then rejects the whole file (MEDIA_ERR_SRC_NOT_SUPPORTED), on GitHub too.
     * Primaries 1 (BT.709) match the sRGB transfer and BT.709 matrix the recorder writes beside them.
     */
    const fixReservedColourPrimaries = clipPath => {
        const clip = fs.readFileSync(clipPath);
        const at = clip.indexOf('colrnclx');
        if (at < 0 || clip.readUInt16BE(at + 8) !== 0) return false;
        clip.writeUInt16BE(1, at + 8);
        fs.writeFileSync(clipPath, clip);

        return true;
    };
    const dir = target;
    const maxSec = Number(maxArg) || 120;
    const file = name => path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    const cdp = await connect((await findPage()).webSocketDebuggerUrl);
    await injectPointerOverlay(cdp);
    const startedAt = Date.now();
    const seconds = () => ((Date.now() - startedAt) / 1000).toFixed(1);
    const untilStop = async () => {
        const end = startedAt + maxSec * 1000;
        while (Date.now() < end && !fs.existsSync(file('STOP')) && !cdp.state.closed) await sleep(200);
    };

    let stream;
    try {
        ({ stream } = await cdp.send('Page.startScreenRecording', { maxWidth: MAX_W, maxHeight: MAX_H }));
    } catch (error) {
        // -32601: the method does not exist in this Chromium; anything else is a real failure.
        if (error.code !== -32601) throw error;
    }

    if (stream) {
        fs.writeFileSync(file('STARTED'), 'native\n');
        await untilStop();
        try {
            await cdp.send('Page.stopScreenRecording');
            const out = fs.openSync(file('clip.mp4'), 'w');
            for (let eof = false; !eof; ) {
                const chunk = await cdp.send('IO.read', { handle: stream });
                eof = chunk.eof;
                if (chunk.data) fs.writeSync(out, Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'binary'));
            }
            fs.closeSync(out);
            await cdp.send('IO.close', { handle: stream }).catch(() => {});
            const fixed = fixReservedColourPrimaries(file('clip.mp4')) ? ' colr-primaries-fixed' : '';
            fs.writeFileSync(file('DONE'), `native ${seconds()}${fixed}\n`);
        } catch (error) {
            // The page's connection closed before the stream was read (Chrome quit): the clip is lost.
            fs.writeFileSync(file('DONE'), `failed ${seconds()} ${error.message}\n`);
        }
        cdp.close();

        return;
    }

    const list = fs.openSync(file('frames.txt'), 'w');
    let count = 0;
    let lastWritten = 0;
    let held = null;
    const write = frame => {
        const name = `frame-${String(count).padStart(5, '0')}.jpg`;
        count += 1;
        lastWritten = frame.at;
        fs.writeFileSync(file(name), Buffer.from(frame.data, 'base64'));
        fs.writeSync(list, `${frame.at.toFixed(3)} ${name}\n`);
    };
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
        const frame = { data, at: Date.now() / 1000 };
        if (count === 0 || frame.at - lastWritten >= 1 / FPS) {
            write(frame);
            held = null;
        } else {
            // Too soon after the last one; keep it so the final state of a burst is never dropped.
            held = frame;
        }
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: MAX_W, maxHeight: MAX_H });
    fs.writeFileSync(file('STARTED'), 'frames\n');
    const flusher = setInterval(() => {
        if (held && Date.now() / 1000 - lastWritten >= 1 / FPS) {
            write(held);
            held = null;
        }
    }, 1000 / FPS);
    await untilStop();
    clearInterval(flusher);
    await cdp.send('Page.stopScreencast').catch(() => {});
    if (held) write(held);
    fs.writeSync(list, `${(Date.now() / 1000).toFixed(3)} END\n`);
    fs.closeSync(list);
    fs.writeFileSync(file('DONE'), `frames ${seconds()} ${count}\n`);
    cdp.close();
};

try {
    if (cmd === 'shot') await shot();
    else if (cmd === 'record') await record();
    else throw new Error('usage: cdp-evidence.mjs shot|record <port> <url match> <file|dir> [max seconds]');
} catch (error) {
    console.error(`FATAL: ${error.message}`);
    if (cmd === 'record' && target && !fs.existsSync(path.join(target, 'DONE'))) {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'DONE'), `failed 0 ${error.message}\n`);
    }
    process.exit(1);
}
