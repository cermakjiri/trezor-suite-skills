// Drive trezor-user-env's websocket API (ws://127.0.0.1:9001): node tenv-ws.mjs '<json cmd>' ['<json cmd>' ...]
// Each command is sent with an `id`; the reply carries the same id. A command with `_out: "/abs/file.png"` saves
// a base64 response (emulator-get-screenshot) to that file. With no commands it only connects and prints the
// firmware list, which proves the API is up. Retries the connection for up to 5 min while the container starts.
// Needs Node 22+ (global WebSocket) and the sandbox OFF (host → localhost).
import { writeFileSync } from 'node:fs';

const url = process.env.TENV_WS_URL ?? 'ws://127.0.0.1:9001/';
const commands = process.argv.slice(2).map(arg => JSON.parse(arg));
const deadline = Date.now() + 300_000;

let socket;
for (;;) {
    try {
        socket = await new Promise((resolve, reject) => {
            const candidate = new WebSocket(url);
            candidate.onopen = () => resolve(candidate);
            candidate.onerror = () => reject(new Error(`cannot connect to ${url}`));
        });
        break;
    } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
}

const pending = new Map();
let resolveHello;
const hello = new Promise(resolve => (resolveHello = resolve));
socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.type === 'client') {
        resolveHello(message);

        return;
    }
    const resolve = pending.get(message.id);
    if (resolve) {
        pending.delete(message.id);
        resolve(message);
    }
};

const { firmwares = {} } = await hello;
const list = process.env.TENV_LIST;
if (list) {
    for (const [model, versions] of Object.entries(firmwares)) {
        if (list === 'all' || list === model) console.log(model, Array.isArray(versions) ? versions.join(' ') : '?');
    }
} else {
    // tenv lists versions newest first, with `2-main` ahead of the releases: show the newest release, which is what
    // `2-latest` starts (T3T1 2.13.0 in the 2026-11 image, not the 2.8.10 at the end of the list).
    const newest = versions =>
        Array.isArray(versions) ? (versions.find(version => !version.includes('main')) ?? versions[0]) : '?';
    console.log(
        'newest firmware releases (2-latest):',
        Object.entries(firmwares)
            .map(([model, versions]) => `${model} ${newest(versions)}`)
            .join(', '),
    );
}

// Screenshots land only in scratch or gitignored build dirs, so the script can be allowlisted as a whole.
const outAllowed = path =>
    !path.includes('..') && (/^\/(private\/)?tmp\/claude[^/]*\//.test(path) || /\/build\/e2e\/[^/]+$/.test(path));

let nextId = 1;
for (const { _out, ...command } of commands) {
    if (_out && !outAllowed(_out)) {
        console.log(command.type, 'FAIL', `refusing _out outside /private/tmp/claude*/ or a build/e2e/ dir: ${_out}`);
        process.exitCode = 1;
        continue;
    }
    const id = nextId++;
    const reply = await new Promise(resolve => {
        pending.set(id, resolve);
        socket.send(JSON.stringify({ ...command, id }));
    });
    const detail = reply.success ? JSON.stringify(reply.response ?? '') : JSON.stringify(reply.error);
    console.log(command.type, reply.success ? 'ok' : 'FAIL', (detail ?? '').slice(0, 300));
    if (!reply.success) process.exitCode = 1;
    if (_out && reply.success) {
        writeFileSync(_out, Buffer.from(reply.response, 'base64'));
        console.log('saved', _out);
    }
}
socket.close();
