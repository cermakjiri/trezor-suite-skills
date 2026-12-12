// tenv tests: a stub `docker` on PATH and an in-process controller + bridge (a minimal WebSocket server) stand in for
// Docker and trezor-user-env, so nothing here touches the real containers, emulator or bridge other sessions use.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';

// Variables that bind git to one repository. Run from a git hook or `git rebase --exec` (which sets GIT_DIR), they would
// point the fake checkouts' git at the real repo: `git init` there re-initialises it, as a bare one.
for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
]) {
    delete process.env[k];
}

const SHARED = path.resolve(import.meta.dirname, '..');
const TENV_TS = path.join(SHARED, 'tenv.ts');
const LOCK_TS = path.join(SHARED, 'lock.ts');
const TENV_SH = path.join(SHARED, 'e2e', 'tenv.sh');
const SUITE_ENV_TENV_SH = path.join(SHARED, '..', 'skills', 'suite-env', 'scripts', 'tenv.sh');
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
        // and a regtest blockbook in sync
        res.end(
            req.url === '/enumerate'
                ? '[{"path":"1","session":null}]'
                : req.url === '/api/'
                  ? '{"blockbook":{"inSync":true,"bestHeight":101}}'
                  : '{}',
        );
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
                const raw: unknown = JSON.parse(payload.toString());
                if (
                    typeof raw !== 'object' ||
                    raw === null ||
                    !('id' in raw) ||
                    !('type' in raw) ||
                    typeof raw.id !== 'string' ||
                    typeof raw.type !== 'string'
                )
                    continue;
                seen.push({ type: raw.type, from: String(req.headers['x-from'] ?? ''), at: Date.now() });
                socket.write(frame(JSON.stringify({ id: raw.id, success: true, response: raw.type })));
            }
        });
        socket.on('error', () => {});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    port = addr.port;
    const spare = http.createServer();
    await new Promise<void>(resolve => spare.listen(0, '127.0.0.1', resolve));
    const spareAddr = spare.address();
    assert.ok(spareAddr && typeof spareAddr !== 'string');
    closedPort = spareAddr.port;
    await new Promise<void>(resolve => spare.close(() => resolve()));
});
after(() => server.close());

// ------------------------------------------------------------------ sandbox: stub docker, temp locks, fake repos
const dirs: string[] = [];
after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const STUB_DOCKER = `#!/usr/bin/env bash
# a stand-in for docker: a container is a file in $STUB_DOCKER_DIR (run-<name> running, stopped-<name> stopped)
# listing the host ports it publishes; every call is logged
D="$STUB_DOCKER_DIR"
echo "$*" >> "$D/calls.log"
file() { if [ -e "$D/run-$1" ]; then echo "$D/run-$1"; elif [ -e "$D/stopped-$1" ]; then echo "$D/stopped-$1"; fi; }
case "$1" in
  ps) [ "\${2:-}" = -q ] && exit 0
      pub=""; all=""
      for a in "$@"; do case "$a" in publish=*) pub="\${a#publish=}" ;; -a) all=1 ;; esac; done
      for f in "$D"/run-* \${all:+"$D"/stopped-*}; do
        [ -e "$f" ] || continue
        n="$(basename "$f" | sed 's/^run-//; s/^stopped-//')"
        [ -z "$pub" ] || grep -qx "$pub" "$f" || continue
        case "$*" in *Status*) printf '%s\\tUp 1 minute\\n' "$n" ;; *) echo "$n" ;; esac
      done ;;
  inspect) name="\${!#}"; f="$(file "$name")"; [ -n "$f" ] || exit 1
      case "$*" in
        *PortBindings*) printf '{'; sep=""
          while read -r p; do [ -n "$p" ] && printf '%s"%s/tcp":[{"HostIp":"","HostPort":"%s"}]' "$sep" "$p" "$p" && sep=,; done < "$f"
          echo '}' ;;
        *) case "$f" in */run-*) echo running ;; *) echo exited ;; esac ;;
      esac ;;
  rm) shift; [ "$1" = -f ] && shift; for n in "$@"; do rm -f "$D/run-$n" "$D/stopped-$n"; done ;;
  start) [ -e "$D/stopped-$2" ] && mv "$D/stopped-$2" "$D/run-$2" ;;
  run) name=""; ports=""
       while [ $# -gt 0 ]; do
         case "$1" in --name) name="$2" ;; -p) ports="$ports \${2%%:*}" ;; esac
         shift
       done
       sleep 0.5
       [ -n "$(file "$name")" ] && { echo "Conflict. The container name is already in use" >&2; exit 125; }
       : > "$D/run-$name"; for p in $ports; do echo "$p" >> "$D/run-$name"; done; echo containerid ;;
  port) f="$(file "$2")"; [ -n "$f" ] && grep -qx "$3" "$f" ;;
  pull) sleep "\${STUB_PULL_S:-0}"; exit 0 ;;
  images) [ -n "\${STUB_NO_IMAGES:-}" ] && exit 0; printf 'ghcr.io/trezor/trezor-user-env:%s\\t2026-01-01\\n' "\${STUB_IMAGE_TAG:-${PIN}}" ;;
  *) exit 0 ;;
esac
`;
interface Box {
    dir: string;
    env: NodeJS.ProcessEnv;
    calls: () => string[];
    repo: (name: string) => string;
    /** a container that is already there: someone else's, or one an earlier run left stopped */
    container: (name: string, ports: number[], state?: 'running' | 'stopped') => void;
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
        TENV_BLOCKBOOK_URL: `http://127.0.0.1:${port}/api/`,
        PERF_HEAVY_LOCK: path.join(dir, 'locks', 'perf-heavy.lock'),
        TENV_EMULATOR_LOCK: path.join(dir, 'locks', 'tenv-emulator.lock'),
        CDP_PORT_LOCK: path.join(dir, 'locks', 'cdp-9222.lock'),
        PERF_AB_HOME: path.join(dir, 'home'),
        PERF_HEAVY_POLL_MS: '100',
    };
    delete env.TENV_EMULATOR_KEY;
    delete env.PERF_HEAVY_KEY;
    for (const k of [
        'TENV_IMAGE',
        'TENV_PULL',
        'TENV_NAME',
        'TENV_REGTEST_NAME',
        'PERF_TENV_NAME',
        'RC_TENV_NAME',
        'CDP_PORT_KEY',
    ]) {
        delete env[k];
    }

    return {
        dir,
        env,
        calls: () => {
            const f = path.join(state, 'calls.log');

            return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n') : [];
        },
        container: (name, ports, st = 'running') => {
            fs.writeFileSync(
                path.join(state, `${st === 'running' ? 'run' : 'stopped'}-${name}`),
                ports.join('\n') + '\n',
            );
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
    test('four sessions starting tenv at once, through any skill, start one container with every port', async () => {
        const b = box();
        const repo = b.repo('suite');
        const runs = await Promise.all(
            [['--profile', 'e2e'], ['--profile', 'rc'], ['--profile', 'perf-ab'], []].map(alias =>
                finished(process.execPath, [TENV_TS, 'up', ...alias, '--repo', repo], { env: b.env }),
            ),
        );
        for (const r of runs) assert.equal(r.code, 0, r.out);
        const started = b.calls().filter(c => c.startsWith('run '));
        assert.equal(started.length, 1, b.calls().join('\n'));
        assert.match(
            started[0] ?? '',
            new RegExp(
                '--name suite-tenv -p 21328:21328 -p 9001:9001 -p 9002:9002 -p 9003:9003 -p 6080:6080 ' +
                    `-p 19121:19121 -p 19021:19021 -p 18021:18021 .* ghcr.io/trezor/trezor-user-env:${PIN}$`,
            ),
        );
        assert.equal(runs.filter(r => /reusing container suite-tenv/.test(r.out)).length, 3);
    });

    test('a regtest chain another container serves keeps its ports, and regtest uses it without resetting it', async () => {
        const b = box();
        const repo = b.repo('suite');
        b.container('trezor-user-env-regtest', [19121, 19021, 18021]);
        let r = await finished(process.execPath, [TENV_TS, 'up', '--repo', repo], { env: b.env });
        assert.equal(r.code, 0, r.out);
        const run = b.calls().find(c => c.startsWith('run ')) ?? '';
        assert.ok(!/19121|19021|18021:/.test(run), run);
        assert.match(run, /-e REGTEST_RPC_URL=http:\/\/host.docker.internal:18021/);
        r = await finished(process.execPath, [TENV_TS, 'regtest'], { env: b.env });
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /using the regtest chain trezor-user-env-regtest serves on :19121/);
        assert.match(r.out, /regtest blockbook in sync: "bestHeight":101/);
        r = await finished(process.execPath, [TENV_TS, 'regtest', '--fresh'], { env: b.env });
        assert.equal(r.code, 2);
        assert.match(r.out, /is trezor-user-env-regtest's, which these skills did not start/);
        assert.ok(!b.calls().some(c => /^(rm|run|start) .*regtest/.test(c)), b.calls().join('\n'));
    });

    test('a stopped container is started again when its ports are right, replaced when they are not', async () => {
        const all = [21328, 9001, 9002, 9003, 6080, 19121, 19021, 18021];
        let b = box();
        b.container('suite-tenv', all, 'stopped');
        let r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite')], { env: b.env });
        assert.equal(r.code, 0, r.out);
        assert.ok(b.calls().includes('start suite-tenv'), b.calls().join('\n'));
        assert.ok(!b.calls().some(c => c.startsWith('run ')));
        b = box();
        b.container('suite-tenv', [21328, 9001, 9002, 9003, 6080], 'stopped');
        r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite')], { env: b.env });
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /publishes other ports: starting a new one/);
        assert.ok(b.calls().includes('rm -f suite-tenv'), b.calls().join('\n'));
        assert.ok(b.calls().some(c => c.startsWith('run ') && c.includes('19121:19121')));
    });

    test('never downloads the image unasked: a local one with a warning, or a request for --pull', async () => {
        let b = box();
        const other = 'b'.repeat(40);
        let r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite')], {
            env: { ...b.env, STUB_IMAGE_TAG: other },
        });
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /WARNING: the repo pins .* which is not pulled; using the local .*bbbb/);
        assert.ok(b.calls().some(c => c.startsWith('run ') && c.endsWith(`trezor-user-env:${other}`)));
        assert.ok(!b.calls().some(c => c.startsWith('pull')));
        b = box();
        r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite')], {
            env: { ...b.env, STUB_IMAGE_TAG: '<none>' },
        });
        assert.equal(r.code, 2, 'an untagged image cannot be started by name');
        assert.match(r.out, /no trezor-user-env image is pulled/);
        r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite')], {
            env: { ...b.env, STUB_NO_IMAGES: '1' },
        });
        assert.equal(r.code, 2);
        assert.match(r.out, /no trezor-user-env image is pulled — `up --pull` \(or TENV_PULL=1\)/);
        r = await finished(process.execPath, [TENV_TS, 'up', '--repo', b.repo('suite2')], {
            env: { ...b.env, STUB_NO_IMAGES: '1', TENV_PULL: '1' },
        });
        assert.equal(r.code, 0, r.out);
        assert.ok(b.calls().includes(`pull ghcr.io/trezor/trezor-user-env:${PIN}`), b.calls().join('\n'));
    });

    test('a slow --pull runs outside the tenv-up lock: a plain up meanwhile starts the container, the puller reuses it', async () => {
        const b = box();
        const repo = b.repo('suite');
        const puller = finished(process.execPath, [TENV_TS, 'up', '--pull', '--repo', repo], {
            env: { ...b.env, STUB_NO_IMAGES: '1', STUB_PULL_S: '3' },
        });
        await sleep(800);
        const t0 = Date.now();
        const plain = await finished(process.execPath, [TENV_TS, 'up', '--repo', repo], { env: b.env });
        assert.equal(plain.code, 0, plain.out);
        assert.ok(Date.now() - t0 < 2500, `the plain up waited ${Date.now() - t0} ms for the pull`);
        assert.match(plain.out, /started suite-tenv/);
        const pulled = await puller;
        assert.equal(pulled.code, 0, pulled.out);
        assert.match(pulled.out, /pulling .* \(~5\.5 GB\)/);
        assert.match(pulled.out, /reusing container suite-tenv/);
        assert.equal(b.calls().filter(c => c.startsWith('run ')).length, 1, b.calls().join('\n'));
    });

    test('down removes stopped containers of the old per-skill names and leaves running ones alone', async () => {
        const b = box();
        b.container('perf-ab-tenv', [9001, 21328], 'stopped');
        b.container('rc-tenv', [9001, 21328]);
        const r = await finished(process.execPath, [TENV_TS, 'down'], { env: b.env });
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /removed perf-ab-tenv/);
        assert.ok(b.calls().includes('rm -f perf-ab-tenv'), b.calls().join('\n'));
        assert.ok(!b.calls().some(c => c.startsWith('rm ') && c.includes('rc-tenv')));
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

    test('tenv.sh status answers at once when no container serves the controller', async () => {
        const b = box();
        const t0 = Date.now();
        const r = await finished('bash', [TENV_SH, 'status'], {
            env: { ...b.env, TENV_WS_URL: `ws://127.0.0.1:${closedPort}/` },
            cwd: b.repo('suite'),
        });
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /emulator API :9001: no container serves it/);
        assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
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
        const bad = await finished(process.execPath, [TENV_TS, 'ws', '{"notType":1}'], { env: b.env });
        assert.equal(bad.code, 2, bad.out);
        assert.match(bad.out, /not a JSON command: type:/);
    });

    test('tenv.sh up accepts --repo (and TENV_SUITE_REPO) from a non-suite repo while binding the lease to cwd', async () => {
        const b = box();
        const suite = b.repo('trezor-suite');
        // A caller repo without Suite's e2e compose file (e.g. trezor/cloudflare-workers).
        const workers = path.join(b.dir, 'cloudflare-workers');
        fs.mkdirSync(workers, { recursive: true });
        spawnSync('git', ['init', '-q', workers]);
        const workersReal = fs.realpathSync(workers);

        // Without --repo, up fails because workers has no Suite compose pin.
        let r = await finished('bash', [SUITE_ENV_TENV_SH, 'up'], { env: b.env, cwd: workersReal });
        assert.equal(r.code, 2, r.out);

        // With --repo ../trezor-suite --pull (and via suite-env's official wrapper), up succeeds and pulls the pin.
        r = await finished('bash', [SUITE_ENV_TENV_SH, 'up', '--repo', '../trezor-suite', '--pull'], {
            env: { ...b.env, STUB_NO_IMAGES: '1' },
            cwd: workersReal,
        });
        assert.equal(r.code, 0, r.out);
        assert.ok(b.calls().includes(`pull ghcr.io/trezor/trezor-user-env:${PIN}`), b.calls().join('\n'));
        assert.match(r.out, /tenv ready:/);

        // --pull --repo=<dir> and TENV_SUITE_REPO also work.
        r = await finished('bash', [TENV_SH, 'up', '--pull', `--repo=${suite}`], { env: b.env, cwd: workersReal });
        assert.equal(r.code, 0, r.out);
        r = await finished('bash', [TENV_SH, 'up'], {
            env: { ...b.env, TENV_SUITE_REPO: suite },
            cwd: workersReal,
        });
        assert.equal(r.code, 0, r.out);

        // Invalid up arguments fail with exit 2.
        for (const badArgs of [
            ['up', '--bogus'],
            ['up', '--repo'],
            ['up', '--repo', '--pull'],
            ['up', '--repo='],
        ]) {
            const bad = await finished('bash', [TENV_SH, ...badArgs], { env: b.env, cwd: workersReal });
            assert.equal(bad.code, 2, `${badArgs.join(' ')}: ${bad.out}`);
        }

        // The emulator lease key stays bound to the caller's worktree (workersReal), not --repo.
        b.env.TENV_BRIDGE_PORT = String(port);
        r = await finished('bash', [SUITE_ENV_TENV_SH, 'device', 'T3T1'], { env: b.env, cwd: workersReal });
        assert.equal(r.code, 0, r.out);
        const owner = fs.readFileSync(path.join(b.env.TENV_EMULATOR_LOCK ?? '', 'owner'), 'utf8');
        assert.match(owner, new RegExp(`^tenv:${workersReal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
        r = await finished('bash', [SUITE_ENV_TENV_SH, 'device-off'], { env: b.env, cwd: workersReal });
        assert.equal(r.code, 0, r.out);
    });
});
