// tenv tests: a stub `docker` on PATH and an in-process controller + bridge (a minimal WebSocket server) stand in for
// Docker and trezor-user-env, so nothing here touches the real containers, emulator or bridge other sessions use.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';

const SHARED = path.resolve(import.meta.dirname, '..');
const TENV_TS = path.join(SHARED, 'tenv.ts');
const LOCK_TS = path.join(SHARED, 'lock.ts');
const TENV_SH = path.join(SHARED, 'e2e', 'tenv.sh');
const PIN = 'a'.repeat(40);

// ------------------------------------------------------------------ a fake controller and bridge
interface Seen {
    type: string;
    from: string;
    at: number;
}
const seen: Seen[] = [];
let server: http.Server;
let port = 0;
/** a port nothing listens on: the bridge of a machine without tenv */
let closedPort = 0;
const frame = (text: string): Buffer => {
    const data = Buffer.from(text);
    const head =
        data.length < 126
            ? Buffer.from([0x81, data.length])
            : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff]);

    return Buffer.concat([head, data]);
};
before(async () => {
    server = http.createServer((req, res) => {
        // the bridge: one device, whatever the origin
        res.setHeader('content-type', 'application/json');
        res.end(req.url === '/enumerate' ? '[{"path":"1","session":null}]' : '{}');
    });
    server.on('upgrade', (req, socket) => {
        const accept = createHash('sha1')
            .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');
        socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        socket.write(frame(JSON.stringify({ type: 'client', firmwares: { T3T1: ['2-main', '2.13.1', '2.13.0'] } })));
        let buf = Buffer.alloc(0);
        socket.on('data', chunk => {
            buf = Buffer.concat([buf, chunk]);
            for (;;) {
                if (buf.length < 2) return;
                const opcode = (buf[0] ?? 0) & 0x0f;
                let len = (buf[1] ?? 0) & 0x7f;
                let at = 2;
                if (len === 126) {
                    if (buf.length < 4) return;
                    len = buf.readUInt16BE(2);
                    at = 4;
                }
                if (buf.length < at + 4 + len) return;
                const mask = buf.subarray(at, at + 4);
                const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ (mask[i % 4] ?? 0)));
                buf = buf.subarray(at + 4 + len);
                if (opcode === 8) {
                    socket.end();

                    return;
                }
                if (opcode !== 1) continue;
                const msg = JSON.parse(payload.toString()) as { id: string; type: string; from?: string };
                seen.push({ type: msg.type, from: String(req.headers['x-from'] ?? ''), at: Date.now() });
                socket.write(frame(JSON.stringify({ id: msg.id, success: true, response: msg.type })));
            }
        });
        socket.on('error', () => {});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const spare = http.createServer();
    await new Promise<void>(resolve => spare.listen(0, '127.0.0.1', resolve));
    closedPort = (spare.address() as AddressInfo).port;
    await new Promise<void>(resolve => spare.close(() => resolve()));
});
after(() => server.close());

// ------------------------------------------------------------------ sandbox: stub docker, temp locks, fake repos
const dirs: string[] = [];
after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const STUB_DOCKER = `#!/usr/bin/env bash
# a stand-in for docker: running containers are files in $STUB_DOCKER_DIR, every call is logged
D="$STUB_DOCKER_DIR"
echo "$*" >> "$D/calls.log"
names() { for f in "$D"/run-*; do [ -e "$f" ] && basename "$f" | sed 's/^run-//'; done; }
case "$1" in
  ps) [ "\${2:-}" = -q ] && exit 0; names ;;
  inspect) name="\${!#}"; if [ -e "$D/run-$name" ]; then echo running; else exit 1; fi ;;
  rm) shift; [ "$1" = -f ] && shift; for n in "$@"; do rm -f "$D/run-$n"; done ;;
  run) name=""; while [ $# -gt 0 ]; do [ "$1" = --name ] && name="$2"; shift; done
       sleep 0.5
       [ -e "$D/run-$name" ] && { echo "Conflict. The container name is already in use" >&2; exit 125; }
       touch "$D/run-$name"; echo containerid ;;
  port) exit 0 ;;
  images) printf 'ghcr.io/trezor/trezor-user-env:${PIN}\\t2026-01-01\\n' ;;
  *) exit 0 ;;
esac
`;
interface Box {
    dir: string;
    env: NodeJS.ProcessEnv;
    calls: () => string[];
    repo: (name: string) => string;
}
const box = (): Box => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-tenv-test-'));
    dirs.push(dir);
    const bin = path.join(dir, 'bin');
    const state = path.join(dir, 'docker');
    fs.mkdirSync(bin);
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(bin, 'docker'), STUB_DOCKER, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STUB_DOCKER_DIR: state,
        TENV_WS_URL: `ws://127.0.0.1:${port}/`,
        TENV_BRIDGE_PORT: String(closedPort),
        PERF_HEAVY_LOCK: path.join(dir, 'locks', 'perf-heavy.lock'),
        TENV_EMULATOR_LOCK: path.join(dir, 'locks', 'tenv-emulator.lock'),
        PERF_AB_HOME: path.join(dir, 'home'),
        PERF_HEAVY_POLL_MS: '100',
    };
    delete env.TENV_EMULATOR_KEY;
    delete env.PERF_HEAVY_KEY;
    delete env.TENV_IMAGE;

    return {
        dir,
        env,
        calls: () => {
            const f = path.join(state, 'calls.log');

            return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n') : [];
        },
        repo: name => {
            const r = path.join(dir, name);
            fs.mkdirSync(path.join(r, 'docker'), { recursive: true });
            fs.writeFileSync(
                path.join(r, 'docker', 'docker-compose.suite-ci-e2e.yml'),
                `services:\n  trezor-user-env-unix:\n    image: ghcr.io/trezor/trezor-user-env:${PIN}\n`,
            );
            spawnSync('git', ['init', '-q', r]);

            return fs.realpathSync(r);
        },
    };
};
const finished = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd?: string }) =>
    new Promise<{ code: number | null; out: string }>(resolve => {
        const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', d => (out += d));
        child.stderr.on('data', d => (out += d));
        child.on('close', code => resolve({ code, out }));
    });

// ------------------------------------------------------------------ tests
describe('the tenv container', () => {
    test('four sessions starting tenv at once start one container', async () => {
        const b = box();
        const repo = b.repo('suite');
        const runs = await Promise.all(
            [0, 1, 2, 3].map(() =>
                finished(process.execPath, [TENV_TS, 'up', '--profile', 'e2e', '--repo', repo], { env: b.env }),
            ),
        );
        for (const r of runs) assert.equal(r.code, 0, r.out);
        const started = b.calls().filter(c => c.startsWith('run '));
        assert.equal(started.length, 1, b.calls().join('\n'));
        assert.match(
            started[0] ?? '',
            /--name trezor-user-env-perf -p 21328:21328 -p 9001:9001 -p 9002:9002 -p 9003:9003 -p 6080:6080/,
        );
        assert.equal(runs.filter(r => /reusing container trezor-user-env-perf/.test(r.out)).length, 3);
    });

    test('down refuses while another session holds the emulator; --force overrides', async () => {
        const b = box();
        const repo = b.repo('suite');
        assert.equal(
            (await finished(process.execPath, [TENV_TS, 'up', '--profile', 'rc', '--repo', repo], { env: b.env })).code,
            0,
        );
        assert.equal(
            spawnSync(process.execPath, [LOCK_TS, 'acquire', 'rc:/work', 'recording', '--lock', 'emulator'], {
                env: b.env,
            }).status,
            0,
        );
        const callsBefore = b.calls().length;
        let r = await finished(process.execPath, [TENV_TS, 'down', '--profile', 'rc'], { env: b.env });
        assert.equal(r.code, 1);
        assert.match(r.out, /the emulator is in use: rc:\/work recording/);
        assert.ok(
            !b
                .calls()
                .slice(callsBefore)
                .some(c => c.startsWith('rm ')),
            'nothing was removed',
        );
        r = await finished(process.execPath, [TENV_TS, 'down', '--profile', 'rc'], {
            env: { ...b.env, TENV_EMULATOR_KEY: 'rc:/work' },
        });
        assert.equal(r.code, 0, `the holder itself may remove it: ${r.out}`);
        r = await finished(process.execPath, [TENV_TS, 'down', '--profile', 'rc', '--force'], { env: b.env });
        assert.equal(r.code, 0, r.out);
    });
});

describe('the emulator between sessions', () => {
    test("tenv.sh device waits while another worktree's session holds the emulator", async () => {
        const b = box();
        const a = b.repo('wt-a');
        const c = b.repo('wt-c');
        b.env.TENV_BRIDGE_PORT = String(port);
        const first = await finished('bash', [TENV_SH, 'device', 'T3T1'], { env: b.env, cwd: a });
        assert.equal(first.code, 0, first.out);
        assert.match(first.out, /the emulator: acquired after 0s/);
        assert.match(first.out, /bridge lists 1 device/);
        const before = seen.length;
        const second = finished('bash', [TENV_SH, 'device', 'T2T1'], { env: b.env, cwd: c });
        await sleep(1500);
        assert.equal(seen.length, before, 'no command reached the emulator while the other session held it');
        const released = Date.now();
        assert.equal(
            spawnSync(process.execPath, [LOCK_TS, 'release', `tenv:${a}`, '--lock', 'emulator'], { env: b.env }).status,
            0,
        );
        const r = await second;
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /waiting \d+s for the emulator, held by: tenv:/);
        const after = seen.slice(before);
        assert.deepEqual(
            after.map(s => s.type),
            ['emulator-start', 'bridge-stop', 'emulator-setup', 'bridge-start'],
        );
        assert.ok(after.every(s => s.at >= released));
    });

    test("device-off leaves another session's emulator running", async () => {
        const b = box();
        const a = b.repo('wt-a');
        const c = b.repo('wt-c');
        b.env.TENV_BRIDGE_PORT = String(port);
        assert.equal((await finished('bash', [TENV_SH, 'device'], { env: b.env, cwd: a })).code, 0);
        const before = seen.length;
        const r = await finished('bash', [TENV_SH, 'device-off'], { env: b.env, cwd: c });
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /BUSY: the emulator is held by: tenv:/);
        assert.equal(seen.length, before, 'emulator-stop was not sent');
        const own = await finished('bash', [TENV_SH, 'device-off'], { env: b.env, cwd: a });
        assert.equal(own.code, 0, own.out);
        assert.deepEqual(
            seen.slice(before).map(s => s.type),
            ['emulator-stop'],
        );
    });

    test('ws prints the firmware line and each reply as tenv-ws.mjs did', async () => {
        const b = box();
        const r = await finished(
            process.execPath,
            [path.join(SHARED, 'e2e', 'tenv-ws.mjs'), '{"type":"emulator-press-yes"}'],
            {
                env: b.env,
            },
        );
        assert.equal(r.code, 0, r.out);
        assert.equal(
            r.out,
            'newest firmware releases (2-latest): T3T1 2.13.1\nemulator-press-yes ok "emulator-press-yes"\n',
        );
    });
});
