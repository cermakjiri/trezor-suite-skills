/**
 * trezor-user-env (tenv) for every skill: an emulated Trezor, its bridge on 127.0.0.1:21328 and the websocket
 * controller on :9001 (plus the dashboard :9002 and the `trezor-emulator` MCP on :9003/sse), in one Docker container
 * the whole machine shares.
 *
 *   controller  connect(), then send(type, params) per command; a command's reply carries its id. The first message
 *               is the `client` hello with the firmwares the container can start.
 *   container   up() reuses whatever container already publishes 9001 (another skill's, the QA harness's, a manual
 *               one); with none it starts the caller's profile under the `tenv-up` lock, so two sessions starting at
 *               once get one container. down() removes only the profile's own containers and refuses while another
 *               session holds the emulator lease (lock.ts). macOS has no host networking: ports are published one by
 *               one, and a port cannot be added to a running container, so each profile publishes what it needs.
 *   regtest     a regtest bitcoind + blockbook (:19121) in tenv's network namespace.
 *   prepare()   the known emulator state suite-perf-ab and suite-bundle-ab sessions start from (wiped, seeded, bridge on).
 * Run OUTSIDE the Bash sandbox: the docker socket and local WebSockets are denied inside it.
 *
 * CLI:
 *   node tenv.ts ws ['<json command>' …]   connect (retrying up to 5 min while the container starts), print the
 *                                          newest firmware releases (TENV_LIST=all|<model>: the firmware list), send
 *                                          each command and print `<type> ok|FAIL <reply>`; `_out: "/abs/x.png"`
 *                                          saves a base64 reply (screenshot) under /private/tmp/claude… or build/e2e/
 *   node tenv.ts up --profile e2e|rc|perf-ab [--repo DIR] [--regtest] [--pull] [--dry-run]
 *   node tenv.ts down --profile … [--force]
 *   node tenv.ts regtest --profile … [--fresh]
 *   node tenv.ts enumerate [origin]        the devices the bridge lists for origin (default http://localhost:8000)
 *   node tenv.ts serving                   the container that publishes 9001, if any
 *   node tenv.ts status [--json]
 * Env: TENV_WS_URL, TENV_BRIDGE_PORT, TENV_IMAGE (image override), PERF_TENV_NAME (e2e container name),
 * RC_TENV_NAME / RC_REGTEST_NAME.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { LEASES, busyWith, inspectLease, ownerText, withLock } from './lock.ts';

export const PORTS = { controller: 9001, dashboard: 9002, mcp: 9003, bridge: 21328, regtestBlockbook: 19121 };
export const wsUrl = (): string => process.env.TENV_WS_URL ?? `ws://127.0.0.1:${PORTS.controller}/`;
/** The bridge's port (TENV_BRIDGE_PORT: a test bridge). */
export const bridgePort = (): number => Number(process.env.TENV_BRIDGE_PORT || PORTS.bridge);
/** Public test seeds, the ones trezor-user-env ships. Never add a real seed here or pass one in a mnemonic option. */
export const MNEMONICS: Record<string, string> = {
    mnemonic_all: 'all all all all all all all all all all all all',
    mnemonic_12: 'alcohol woman abuse must during monitor noble actual mixed trade anger aisle',
};
const REGTEST_IMAGE = 'ghcr.io/trezor/trezor-user-env-regtest';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export class TenvError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode = 1) {
        super(message);
        this.exitCode = exitCode;
    }
}

// ------------------------------------------------------------------ profiles
export type ProfileName = 'e2e' | 'rc' | 'perf-ab';
export interface Profile {
    /** the container this profile starts and removes */
    name: string;
    /** host ports published 1:1 */
    ports: number[];
    /** pinned: the image the repo's e2e compose pins (docker pulls it if missing); local-or-pull: never an implicit pull */
    image: 'pinned' | 'local-or-pull';
    /** a stopped container of this profile is started again rather than replaced */
    restartStopped: boolean;
    /** the regtest sidecar's container name */
    regtest: string;
    /** a reused container missing one of these ports gets a warning */
    warnWithout: Record<number, string>;
}
export const profiles = (): Record<ProfileName, Profile> => ({
    // perf-code-splitting's tenv.sh: bridge, websocket API, dashboard, MCP and the dashboard's noVNC emulator view
    e2e: {
        name: process.env.PERF_TENV_NAME || 'trezor-user-env-perf',
        ports: [21328, 9001, 9002, 9003, 6080],
        image: 'pinned',
        restartStopped: false,
        regtest: 'trezor-user-env-perf-regtest',
        warnWithout: { 6080: 'so the dashboard shows no emulator; recreate it with down + up' },
    },
    // record-changes: the same plus a regtest chain's blockbook (19121) and bitcoind RPC (18021)
    rc: {
        name: process.env.RC_TENV_NAME || 'rc-tenv',
        ports: [21328, 9001, 9002, 9003, 6080, 19121, 18021],
        image: 'pinned',
        restartStopped: false,
        regtest: process.env.RC_REGTEST_NAME || 'rc-regtest',
        warnWithout: {},
    },
    // suite-perf-ab: the regtest ports, no dashboard emulator view, and no 5.5 GB pull unless asked
    'perf-ab': {
        name: 'perf-ab-tenv',
        ports: [9001, 9002, 9003, 21328, 19121, 19021, 18021],
        image: 'local-or-pull',
        restartStopped: true,
        regtest: 'perf-ab-tenv-regtest',
        warnWithout: {},
    },
});
export const profileOf = (name: string | undefined): Profile => {
    const all = profiles();
    if (!name || !(name in all)) throw new TenvError(`--profile is one of ${Object.keys(all).join(', ')}`, 2);

    return all[name as ProfileName];
};

// ------------------------------------------------------------------ docker
const docker = (argv: string[], allowFail = false): string => {
    const r = spawnSync('docker', argv, { encoding: 'utf8' });
    if (r.status !== 0 && !allowFail) {
        throw new TenvError(`docker ${argv.join(' ')}: ${(r.stderr || r.stdout || String(r.error ?? '')).trim()}`, 2);
    }

    return (r.stdout || '').trim();
};
export const stateOf = (name: string): string => docker(['inspect', '-f', '{{.State.Status}}', name], true) || 'absent';
export const tcpOpen = (port: number, host = '127.0.0.1', ms = 800): Promise<boolean> =>
    new Promise(resolve => {
        const s = net.connect({ port, host });
        const done = (ok: boolean): void => {
            s.destroy();
            resolve(ok);
        };
        s.setTimeout(ms, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
    });
const fmt = (ms: number): string =>
    `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}`;
/** A progress line every 10 s of a wait: what, how long so far, the timeout. */
const waiting = (what: string, timeoutMs: number, log: Log, t0 = Date.now()): (() => void) => {
    let next = t0 + 10000;

    return () => {
        if (Date.now() < next) return;
        log(`waiting for ${what} · ${fmt(Date.now() - t0)} of ${fmt(timeoutMs)}`);
        next += 10000;
    };
};
export const waitPort = async (port: number, ms: number, log: Log = say): Promise<boolean> => {
    const t0 = Date.now();
    const tick = waiting(`port ${port}`, ms, log, t0);
    while (Date.now() - t0 < ms) {
        if (await tcpOpen(port)) return true;
        tick();
        await sleep(1000);
    }

    return false;
};
/**
 * Docker Desktop answers `docker info` while its engine still returns 500 to everything else, and an empty
 * `docker images` from a half-started engine must not read as "no images" (that would pull): wait for `docker ps`.
 */
export const engineReady = async (log: Log = say, timeoutMs = 180000): Promise<boolean> => {
    const ok = (): boolean => spawnSync('docker', ['ps', '-q'], { encoding: 'utf8' }).status === 0;
    if (ok()) return true;
    log('Docker is not running; starting Docker Desktop');
    const started = spawnSync('docker', ['desktop', 'start'], { encoding: 'utf8', timeout: 90000 });
    if (started.status !== 0) spawnSync('open', ['-a', 'Docker']);
    const t0 = Date.now();
    const tick = waiting('the Docker engine', timeoutMs, log, t0);
    while (Date.now() - t0 < timeoutMs) {
        if (ok()) return true;
        tick();
        await sleep(2000);
    }

    return false;
};
/** The running container that publishes the controller port, whoever started it. */
export const servingContainer = (): string | null =>
    docker(['ps', '--filter', `publish=${PORTS.controller}`, '--format', '{{.Names}}'], true).split('\n')[0] || null;
const publishes = (container: string, port: number): boolean =>
    spawnSync('docker', ['port', container, String(port)], { encoding: 'utf8' }).status === 0;
/** The image the repo's e2e compose pins. */
export const pinnedImage = (repo: string): string => {
    const compose = path.join(repo, 'docker', 'docker-compose.suite-ci-e2e.yml');
    const m = fs.existsSync(compose)
        ? fs.readFileSync(compose, 'utf8').match(/ghcr\.io\/trezor\/trezor-user-env:[0-9a-f]{40}/)
        : null;
    if (!m) throw new TenvError(`no trezor-user-env image pin in ${compose}`, 2);

    return m[0];
};
/**
 * The image to start. TENV_IMAGE wins; `pinned` is the compose pin (docker run pulls it when missing);
 * `local-or-pull` never downloads the ~5.5 GB image implicitly: the pin if it is pulled, with `pull` the pin,
 * else the newest local trezor-user-env image (every side of a run shares the one emulator, so its version is not
 * part of a comparison), and with none it stops and says so.
 */
export const imageFor = (profile: Profile, repo: string, pull: boolean, log: Log, dryRun = false): string => {
    if (process.env.TENV_IMAGE) return process.env.TENV_IMAGE;
    const pinned = pinnedImage(repo);
    if (profile.image === 'pinned') return pinned;
    const local = docker(['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}'], true)
        .split('\n')
        .map(l => l.split('\t'))
        .filter(([n]) => n?.startsWith('ghcr.io/trezor/trezor-user-env:'));
    if (local.some(([n]) => n === pinned)) return pinned;
    if (pull) {
        log(`pulling ${pinned} (~5.5 GB)`);
        if (!dryRun) docker(['pull', pinned]);

        return pinned;
    }
    if (!local.length) {
        throw new TenvError(`no trezor-user-env image is pulled — \`up --pull\` downloads ${pinned} (~5.5 GB)`, 2);
    }
    const newest = local.sort((a, b) => String(b[1]).localeCompare(String(a[1])))[0]?.[0] ?? pinned;
    log(`pinned ${pinned} is not pulled; using local ${newest} (--pull fetches the pinned one, ~5.5 GB)`);

    return newest;
};
export const runArgv = (profile: Profile, image: string): string[] => [
    'run',
    '-d',
    '--name',
    profile.name,
    ...profile.ports.flatMap(p => ['-p', `${p}:${p}`]),
    '-e',
    'SDL_VIDEODRIVER=dummy',
    '-e',
    'XDG_RUNTIME_DIR=/var/tmp',
    image,
];

export interface UpOptions {
    profile: Profile;
    repo: string;
    pull?: boolean;
    regtest?: boolean;
    dryRun?: boolean;
    log?: Log;
    /** how long the controller may take to answer once the container runs */
    controllerTimeoutMs?: number;
}
export interface UpResult {
    container: string;
    reused: boolean;
    started: string | null;
}
/** Start (or reuse) the tenv container; returns once its controller answers. */
export const up = async (o: UpOptions): Promise<UpResult> => {
    const log = o.log ?? say;
    if (!o.dryRun && !(await engineReady(log))) {
        throw new TenvError('Docker did not come up: start Docker Desktop and run this again outside the sandbox', 2);
    }
    // one check-and-create at a time on the machine: two sessions starting tenv at once get one container
    const result = await withLock(
        'tenv-up',
        { kind: 'tenv up', label: `tenv up (${o.profile.name})` },
        {},
        async () => {
            const serving = o.dryRun ? null : servingContainer();
            if (serving) {
                log(
                    serving === o.profile.name
                        ? `reusing container ${serving}`
                        : `reusing the container ${serving}, which already publishes the emulator API on ${PORTS.controller}`,
                );
                for (const [port, why] of Object.entries(o.profile.warnWithout)) {
                    if (!publishes(serving, Number(port))) log(`WARNING: ${serving} does not publish ${port}, ${why}`);
                }

                return { container: serving, reused: true, started: null };
            }
            const own = o.dryRun ? 'absent' : stateOf(o.profile.name);
            if (own !== 'absent' && own !== 'running' && o.profile.restartStopped) {
                log(`starting the stopped container ${o.profile.name}`);
                docker(['start', o.profile.name]);

                return { container: o.profile.name, reused: true, started: null };
            }
            if (!o.dryRun && (await tcpOpen(bridgePort()))) {
                throw new TenvError(
                    `127.0.0.1:${bridgePort()} already answers (a running Suite desktop or bridge); ask the user to close it`,
                    3,
                );
            }
            const image = imageFor(o.profile, o.repo, !!o.pull, log, o.dryRun);
            const argv = runArgv(o.profile, image);
            if (o.dryRun) {
                log(`would run: docker rm -f ${o.profile.name}`);
                log(`would run: docker ${argv.join(' ')}`);

                return { container: o.profile.name, reused: false, started: image };
            }
            docker(['rm', '-f', o.profile.name], true);
            docker(argv);
            log(`started ${o.profile.name} from ${image}`);

            return { container: o.profile.name, reused: false, started: image };
        },
    );
    if (o.dryRun) return result;
    const ws = await openSocket(o.controllerTimeoutMs ?? 300000, log);
    ws.close();
    log(`controller :${PORTS.controller} answers`);
    if (o.regtest) await regtest({ profile: o.profile, fresh: false, log, container: result.container });

    return result;
};

export interface RegtestOptions {
    profile: Profile;
    /** remove and start it again: a fresh chain */
    fresh: boolean;
    container?: string | null;
    log?: Log;
}
/** A regtest bitcoind + blockbook in the tenv container's network namespace; returns once blockbook is in sync. */
export const regtest = async (o: RegtestOptions): Promise<string> => {
    const log = o.log ?? say;
    const container = o.container ?? servingContainer();
    if (!container) throw new TenvError('no tenv container: start it first (up)', 2);
    if (!publishes(container, PORTS.regtestBlockbook)) {
        throw new TenvError(
            `the container ${container} serves the emulator but does not publish ${PORTS.regtestBlockbook} (blockbook), and a ` +
                'port cannot be added to it. When no other session uses it, remove it (down), then start it with a profile that publishes it',
            2,
        );
    }
    const name = o.profile.regtest;
    const st = stateOf(name);
    if (o.fresh || st === 'absent') {
        docker(['rm', '-f', name], true);
        docker(['run', '-d', '--name', name, '--network', `container:${container}`, REGTEST_IMAGE]);
    } else if (st !== 'running') {
        docker(['start', name]);
    }
    const t0 = Date.now();
    const tick = waiting(`regtest blockbook :${PORTS.regtestBlockbook}`, 180000, log, t0);
    while (Date.now() - t0 < 180000) {
        try {
            const r = await fetch(`http://localhost:${PORTS.regtestBlockbook}/api/`, {
                signal: AbortSignal.timeout(4000),
            });
            const text = await r.text();
            if (text.includes('"inSync":true')) {
                const height = text.match(/"bestHeight":[0-9]*/)?.[0] ?? '';
                log(`regtest blockbook in sync: ${height}`);

                return name;
            }
        } catch {
            // not up yet
        }
        tick();
        await sleep(2000);
    }
    throw new TenvError('regtest blockbook not in sync', 1);
};

/** Who else uses the emulator: the lease holder or the head of its queue, unless that is the caller. */
const emulatorUsedBy = (): string | null => {
    const s = inspectLease(LEASES.emulator.path());
    const mine = [process.env[LEASES.emulator.envKey]].filter(Boolean);
    if (s.state === 'held' && s.owner && mine.includes(s.owner.key)) return null;

    return busyWith('emulator');
};
/** Remove the profile's own containers; refuses while another session uses the emulator (force overrides). */
export const down = (o: { profile: Profile; force?: boolean; extra?: string[]; log?: Log }): string[] => {
    const log = o.log ?? say;
    const user = emulatorUsedBy();
    if (user && !o.force) {
        throw new TenvError(
            `the emulator is in use: ${user} — removing its container would break that session (--force to do it anyway)`,
            1,
        );
    }
    const names = [...(o.extra ?? []), o.profile.regtest, o.profile.name];
    const present = new Set(docker(['ps', '-a', '--format', '{{.Names}}'], true).split('\n'));
    const removed = names.filter(n => present.has(n));
    if (removed.length) docker(['rm', '-f', ...removed], true);
    const serving = servingContainer();
    log(
        removed.length
            ? `removed ${removed.join(', ')}`
            : `no container named ${o.profile.name}${serving ? ` (a container started by someone else is left alone: ${serving})` : ''}`,
    );

    return removed;
};

export interface Status {
    containers: Record<string, string>;
    ports: Record<string, boolean>;
    emulator: string;
}
export const status = async (profile?: Profile): Promise<Status> => {
    const out: Status = { containers: {}, ports: {}, emulator: ownerText(inspectLease(LEASES.emulator.path())) };
    if (profile) for (const n of [profile.name, profile.regtest]) out.containers[n] = stateOf(n);
    for (const line of docker(
        ['ps', '--filter', `publish=${PORTS.controller}`, '--format', '{{.Names}}\t{{.Status}}'],
        true,
    ).split('\n')) {
        const [name, st] = line.split('\t');
        if (name && !(name in out.containers)) out.containers[name] = `running (${st})`;
    }
    for (const [k, p] of Object.entries(PORTS)) out.ports[`${k}:${p}`] = await tcpOpen(p);

    return out;
};

// ------------------------------------------------------------------ controller client
export interface Hello {
    firmwares?: Record<string, unknown>;
    [key: string]: unknown;
}
export interface Reply {
    id?: string | number;
    success?: boolean;
    response?: unknown;
    error?: unknown;
    [key: string]: unknown;
}
/**
 * Docker publishes ports before the container serves them, so "port open" proves nothing: retry the WebSocket
 * handshake itself until the controller answers.
 */
export const openSocket = async (timeoutMs = 90000, log: Log = say, retryMs = 1500): Promise<WebSocket> => {
    const t0 = Date.now();
    const tick = waiting(`the controller ${wsUrl()}`, timeoutMs, log, t0);
    for (;;) {
        const ws = new WebSocket(wsUrl());
        const { promise, resolve } = Promise.withResolvers<boolean>();
        ws.addEventListener('open', () => resolve(true), { once: true });
        ws.addEventListener('error', () => resolve(false), { once: true });
        if (await promise) return ws;
        if (Date.now() - t0 > timeoutMs) throw new TenvError(`cannot connect to ${wsUrl()} — tenv up? sandbox off?`, 1);
        tick();
        await sleep(retryMs);
    }
};
export interface Controller {
    hello: Promise<Hello>;
    /** the raw reply */
    send: (type: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<Reply>;
    /** the reply's response; throws on a failed command (a debug-link ReadTimeout is not one) */
    request: (type: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
    close: () => void;
}
export const connect = async (timeoutMs = 90000, log: Log = say, retryMs = 1500): Promise<Controller> => {
    const ws = await openSocket(timeoutMs, log, retryMs);
    const pending = new Map<string, (r: Reply) => void>();
    const { promise: hello, resolve: gotHello } = Promise.withResolvers<Hello>();
    let id = 0;
    ws.addEventListener('message', ({ data }) => {
        let msg: Reply & { type?: string };
        try {
            msg = JSON.parse(String(data));
        } catch {
            return;
        }
        if (msg.type === 'client') {
            gotHello(msg as Hello);

            return;
        }
        const k = String(msg.id);
        const done = pending.get(k);
        if (done) {
            pending.delete(k);
            done(msg);
        }
    });
    const send = (type: string, params: Record<string, unknown> = {}, ms = 180000): Promise<Reply> => {
        const { promise, resolve, reject } = Promise.withResolvers<Reply>();
        const k = String(++id);
        const t = setTimeout(() => {
            pending.delete(k);
            reject(new TenvError(`${type} timed out`));
        }, ms);
        pending.set(k, r => {
            clearTimeout(t);
            resolve(r);
        });
        ws.send(JSON.stringify({ ...params, type, id: k }));

        return promise;
    };
    const request = async (type: string, params: Record<string, unknown> = {}, ms = 180000): Promise<unknown> => {
        const r = await send(type, params, ms);
        const err = (r.error as { message?: unknown } | undefined)?.message ?? r.error;
        const why = typeof err === 'string' ? err : JSON.stringify(err ?? r);
        if (r.success === false && !why.includes('ReadTimeout')) throw new TenvError(`${type}: ${why}`);

        return r.response ?? r;
    };

    return { hello, send, request, close: () => ws.close() };
};
/** @deprecated perf-ab's name for connect(): its send() is request() */
export const controller = async (): Promise<{ send: Controller['request']; close: () => void }> => {
    const c = await connect();

    return { send: c.request, close: c.close };
};

export interface PrepareOptions {
    model?: string;
    fw?: string;
    /** a seed name (mnemonic_all, mnemonic_12) or a phrase */
    mnemonic?: string;
    passphrase?: boolean;
    label?: string;
}
/**
 * The known emulator state a perf-ab or bundle-ab session starts from: wiped, seeded, bridge on. The default seed
 * "all all ... all" has real history on mainnet backends — real data, real discovery. Hold the emulator lock.
 */
export const prepare = async (opts: PrepareOptions = {}): Promise<Record<string, unknown>> => {
    const model = opts.model || 'T3T1';
    const fw = opts.fw || (model === 'T1B1' ? '1-latest' : '2-latest');
    const isCustom = (opts.mnemonic || '').includes(' ');
    // the logs get the seed's name, never a word of the phrase
    const seedName = isCustom ? 'custom' : opts.mnemonic || 'mnemonic_all';
    const mnemonic = isCustom ? opts.mnemonic : MNEMONICS[seedName];
    if (!mnemonic)
        throw new TenvError(`unknown seed "${seedName}": use ${Object.keys(MNEMONICS).join(', ')} or a phrase`);
    const c = await connect();
    try {
        await c.request('bridge-stop');
        await c.request('emulator-stop');
        await c.request('emulator-start', { model, version: fw, wipe: true });
        await c.request('emulator-setup', {
            mnemonic,
            pin: '',
            passphrase_protection: !!opts.passphrase,
            label: opts.label || 'Perf Trezor',
            needs_backup: false,
        });
        await c.request('bridge-start', { version: 'node-bridge' });
        const bridge = await fetch(`http://127.0.0.1:${bridgePort()}/status/`, {
            headers: { Origin: 'http://suite.localhost' },
        })
            .then(r => r.status)
            .catch((e: unknown) => errorText(e));

        return { model, fw, seed: seedName, bridge };
    } finally {
        c.close();
    }
};

/** The devices the bridge lists for an origin (it answers only allowed ones: localhost, trezor.io). */
export const enumerate = async (origin = 'http://localhost:8000'): Promise<{ ok: boolean; text: string }> => {
    let body = '';
    for (let i = 0; i < 10; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${bridgePort()}/enumerate`, {
                method: 'POST',
                headers: { Origin: origin },
                signal: AbortSignal.timeout(5000),
            });
            body = await r.text();
            if (body) break;
        } catch {
            // the bridge is starting
        }
        await sleep(1000);
    }
    try {
        const list = JSON.parse(body) as { path?: string; session?: string | null }[];

        return {
            ok: list.length > 0,
            text: `bridge lists ${list.length} device(s)${list.map(d => ` [path ${d.path}, session ${d.session ?? 'none'}]`).join('')}`,
        };
    } catch {
        return { ok: false, text: `bridge did not answer the origin: ${body.slice(0, 120) || 'nothing'}` };
    }
};

/** Screenshots land only in scratch or gitignored build dirs, so the CLI can be allowlisted as a whole. */
const outAllowed = (p: string): boolean =>
    !p.includes('..') && (/^\/(private\/)?tmp\/claude[^/]*\//.test(p) || /\/build\/e2e\/[^/]+$/.test(p));
/**
 * The raw command line: connect (retrying for up to 5 min while the container starts), print the firmware line,
 * then send each command and print `<type> ok|FAIL <reply>`. Returns the exit code.
 */
export const wsCli = async (args: string[], log: Log = say): Promise<number> => {
    let commands: (Record<string, unknown> & { type: string; _out?: string })[];
    try {
        commands = args.map(a => JSON.parse(a));
    } catch (e) {
        console.error(`not a JSON command: ${errorText(e)}`);

        return 2;
    }
    let c: Controller;
    try {
        c = await connect(300000, () => {}, 2000);
    } catch (e) {
        console.error(errorText(e));

        return 1;
    }
    let code = 0;
    try {
        const { firmwares = {} } = await c.hello;
        const list = process.env.TENV_LIST;
        if (list) {
            for (const [model, versions] of Object.entries(firmwares)) {
                if (list === 'all' || list === model)
                    log(`${model} ${Array.isArray(versions) ? versions.join(' ') : '?'}`);
            }
        } else {
            // tenv lists versions newest first, with `2-main` ahead of the releases: show the newest release, which is
            // what `2-latest` starts (T3T1 2.13.0 in the 2026-11 image, not the 2.8.10 at the end of the list)
            const newest = (versions: unknown): string =>
                Array.isArray(versions)
                    ? String(versions.find((v: string) => !v.includes('main')) ?? versions[0])
                    : '?';
            log(
                `newest firmware releases (2-latest): ${Object.entries(firmwares)
                    .map(([model, versions]) => `${model} ${newest(versions)}`)
                    .join(', ')}`,
            );
        }
        for (const { _out, ...command } of commands) {
            if (_out && !outAllowed(_out)) {
                log(`${command.type} FAIL refusing _out outside /private/tmp/claude*/ or a build/e2e/ dir: ${_out}`);
                code = 1;
                continue;
            }
            const { type, ...params } = command;
            const reply = await c.send(type, params, 600000);
            const detail = reply.success ? JSON.stringify(reply.response ?? '') : JSON.stringify(reply.error);
            log(`${type} ${reply.success ? 'ok' : 'FAIL'} ${(detail ?? '').slice(0, 300)}`);
            if (!reply.success) code = 1;
            if (_out && reply.success) {
                fs.writeFileSync(_out, Buffer.from(String(reply.response), 'base64'));
                log(`saved ${_out}`);
            }
        }
    } finally {
        c.close();
    }

    return code;
};

// ------------------------------------------------------------------ CLI
const USAGE = `usage: node tenv.ts <command> (see the header of shared/tenv.ts)
  ws ['<json command>' …]
  up --profile e2e|rc|perf-ab [--repo DIR] [--regtest] [--pull] [--dry-run]
  down --profile … [--force]
  regtest --profile … [--fresh]
  enumerate [origin]
  serving
  status [--profile …] [--json]`;
const repoOf = (explicit: string | undefined): string => {
    if (explicit) return path.resolve(explicit);
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (r.status !== 0) throw new TenvError('run inside a trezor-suite worktree (or pass --repo)', 2);

    return r.stdout.trim();
};

export const main = async (argv: string[]): Promise<number> => {
    const [cmd, ...rest] = argv;
    if (cmd === 'ws') return wsCli(rest);
    let o;
    try {
        o = parseArgs({
            args: rest,
            allowPositionals: true,
            options: {
                profile: { type: 'string' },
                repo: { type: 'string' },
                regtest: { type: 'boolean', default: false },
                pull: { type: 'boolean', default: false },
                'dry-run': { type: 'boolean', default: false },
                force: { type: 'boolean', default: false },
                fresh: { type: 'boolean', default: false },
                json: { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        console.error(`${errorText(e)}\n${USAGE}`);

        return 2;
    }
    const { values: v, positionals } = o;
    try {
        switch (cmd) {
            case 'up': {
                const profile = profileOf(v.profile);
                const r = await up({
                    profile,
                    repo: repoOf(v.repo),
                    regtest: v.regtest,
                    pull: v.pull,
                    dryRun: v['dry-run'],
                });
                if (!v['dry-run'] && !r.reused)
                    say(
                        `tenv ready (${r.container}): dashboard http://127.0.0.1:${PORTS.dashboard}, MCP http://127.0.0.1:${PORTS.mcp}/sse`,
                    );
                else if (!v['dry-run']) say(`tenv ready (${r.container})`);

                return 0;
            }
            case 'down':
                down({ profile: profileOf(v.profile), force: v.force });

                return 0;
            case 'regtest':
                await regtest({ profile: profileOf(v.profile), fresh: v.fresh });

                return 0;
            case 'enumerate': {
                const origin = positionals[0] ?? 'http://localhost:8000';
                if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(origin))
                    throw new TenvError('usage: enumerate [http://localhost:8000]', 2);
                const r = await enumerate(origin);
                say(r.text);

                return r.ok ? 0 : 1;
            }
            case 'serving': {
                const s = servingContainer();
                if (s) say(s);

                return s ? 0 : 1;
            }
            case 'status': {
                const st = await status(v.profile ? profileOf(v.profile) : undefined);
                if (v.json) say(JSON.stringify(st, null, 1));
                else {
                    say(
                        `containers: ${
                            Object.entries(st.containers)
                                .map(([n, s]) => `${n} ${s}`)
                                .join(', ') || 'none'
                        }`,
                    );
                    say(
                        `ports: ${Object.entries(st.ports)
                            .map(([n, s]) => `${n} ${s ? 'answers' : '-'}`)
                            .join(', ')}`,
                    );
                    say(`emulator lease: ${st.emulator}`);
                }

                return 0;
            }
            default:
                console.error(USAGE);

                return 2;
        }
    } catch (e) {
        if (e instanceof TenvError) {
            console.error(`FATAL: ${e.message}`);

            return e.exitCode;
        }
        throw e;
    }
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
