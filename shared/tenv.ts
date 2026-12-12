/**
 * trezor-user-env (tenv) for every skill: an emulated Trezor, its bridge on 127.0.0.1:21328 and the websocket
 * controller on :9001 (plus the dashboard :9002 and the `trezor-emulator` MCP on :9003/sse), in one Docker container
 * the whole machine shares.
 *
 *   controller  connect(), then send(type, params) per command; a command's reply carries its id. The first message
 *               is the `client` hello with the firmwares the container can start.
 *   container   up() reuses whatever container already publishes 9001 (another skill's, the QA harness's, a manual
 *               one); with none it starts `suite-tenv` under the `tenv-up` lock, so two sessions starting at once get
 *               one container. Every skill starts the same one, with every port any of them needs (macOS has no host
 *               networking: ports are published one by one, and a port cannot be added to a running container), from
 *               the image the repo pins when it is pulled, else the newest local one with a warning: never an
 *               implicit ~5.5 GB download (`--pull` or TENV_PULL=1 fetch the pin, before taking the lock). down()
 *               removes only this container (and stopped ones of the earlier per-skill names) and refuses while
 *               another session holds the emulator lease (lock.ts). The skills' former profile names (e2e, rc,
 *               perf-ab) are aliases of it.
 *   regtest     a regtest bitcoind + blockbook (:19121) in tenv's network namespace, or the chain another container
 *               already serves on the regtest ports (trezor-user-env's own compose runs one), which is used as it is.
 *   prepare()   the known emulator state suite-perf-ab and suite-bundle-ab sessions start from (wiped, seeded, bridge on).
 * Run OUTSIDE the Bash sandbox: the docker socket and local WebSockets are denied inside it.
 *
 * CLI:
 *   node tenv.ts ws ['<json command>' …]   connect (retrying up to 5 min while the container starts), print the
 *                                          newest firmware releases (TENV_LIST=all|<model>: the firmware list), send
 *                                          each command and print `<type> ok|FAIL <reply>`; `_out: "/abs/x.png"`
 *                                          saves a base64 reply (screenshot) under /private/tmp/claude… or build/e2e/
 *   node tenv.ts up [--profile e2e|rc|perf-ab] [--repo DIR] [--regtest] [--pull] [--dry-run]
 *   node tenv.ts down [--profile …] [--force]
 *   node tenv.ts regtest [--profile …] [--fresh]
 *   node tenv.ts enumerate [origin]        the devices the bridge lists for origin (default http://localhost:8000);
 *                                          exits 1 when the bridge lists none (it is the "bridge sees a device" check)
 *   node tenv.ts serving                   the container that publishes 9001, if any
 *   node tenv.ts status [--json]
 * Env: TENV_WS_URL, TENV_BRIDGE_PORT, TENV_BLOCKBOOK_URL, TENV_IMAGE (image override), TENV_PULL=1 (as --pull),
 * TENV_NAME / TENV_REGTEST_NAME (container names; the older PERF_TENV_NAME with --profile e2e, RC_TENV_NAME /
 * RC_REGTEST_NAME with --profile rc).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { errorMessage } from './errors.ts';
import { LEASES, busyWith, inspectLease, ownerText, withLock } from './lock.ts';
import { formatZodError } from './parse.ts';

export const PORTS = { controller: 9001, dashboard: 9002, mcp: 9003, bridge: 21328, regtestBlockbook: 19121 };
export const wsUrl = (): string => process.env.TENV_WS_URL ?? `ws://127.0.0.1:${PORTS.controller}/`;
/** The bridge's port (TENV_BRIDGE_PORT: a test bridge). */
export const bridgePort = (): number => Number(process.env.TENV_BRIDGE_PORT || PORTS.bridge);
/** The regtest blockbook's API (TENV_BLOCKBOOK_URL: a test one). */
const blockbookUrl = (): string => process.env.TENV_BLOCKBOOK_URL ?? `http://localhost:${PORTS.regtestBlockbook}/api/`;
/** Public test seeds, the ones trezor-user-env ships. Never add a real seed here or pass one in a mnemonic option. */
export const MNEMONICS: Record<string, string> = {
    mnemonic_all: 'all all all all all all all all all all all all',
    mnemonic_12: 'alcohol woman abuse must during monitor noble actual mixed trade anger aisle',
};
const REGTEST_IMAGE = 'ghcr.io/trezor/trezor-user-env-regtest';

type Log = (line: string) => void;
const say: Log = line => console.log(line);
const errorText = errorMessage;
export class TenvError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode = 1) {
        super(message);
        this.exitCode = exitCode;
    }
}

// ------------------------------------------------------------------ the container
/** The skills' former per-skill profiles, now names for the one container (their env overrides still apply). */
export const PROFILE_ALIASES = ['e2e', 'rc', 'perf-ab'] as const;
export type ProfileName = (typeof PROFILE_ALIASES)[number];
/** A regtest chain's ports: blockbook (19121), its backend (19021) and bitcoind's RPC (18021). */
export const REGTEST_PORTS = [PORTS.regtestBlockbook, 19021, 18021];
/** Containers the per-skill profiles started before there was one: status shows them, down removes stopped ones. */
export const LEGACY_NAMES = [
    'trezor-user-env-perf',
    'trezor-user-env-perf-regtest',
    'rc-tenv',
    'rc-regtest',
    'perf-ab-tenv',
    'perf-ab-tenv-regtest',
];
export interface Profile {
    /** the container up() starts and down() removes */
    name: string;
    /** host ports published 1:1: bridge, websocket API, dashboard, MCP, the dashboard's noVNC view, regtest */
    ports: number[];
    /** the regtest sidecar's container name */
    regtest: string;
    /** a reused container missing one of these ports gets a warning */
    warnWithout: Record<number, string>;
}
export const profileOf = (alias?: string): Profile => {
    if (alias !== undefined && !(PROFILE_ALIASES as readonly string[]).includes(alias)) {
        throw new TenvError(`--profile is one of ${PROFILE_ALIASES.join(', ')} (all name the same container)`, 2);
    }
    const env = process.env;
    const legacyName = alias === 'e2e' ? env.PERF_TENV_NAME : alias === 'rc' ? env.RC_TENV_NAME : undefined;

    return {
        name: env.TENV_NAME || legacyName || 'suite-tenv',
        ports: [PORTS.bridge, PORTS.controller, PORTS.dashboard, PORTS.mcp, 6080, ...REGTEST_PORTS],
        regtest: env.TENV_REGTEST_NAME || (alias === 'rc' ? env.RC_REGTEST_NAME : undefined) || 'suite-tenv-regtest',
        warnWithout: { 6080: 'so the dashboard shows no emulator' },
    };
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
/** The running container that publishes a host port, if any. */
export const publisherOf = (port: number): string | null =>
    docker(['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}'], true).split('\n')[0] || null;
const DockerPortBindingsSchema = z.record(
    z.string(),
    z.array(z.object({ HostPort: z.exactOptional(z.string()) })).nullable(),
);
const BridgeDeviceListSchema = z.array(
    z.object({
        path: z.exactOptional(z.string()),
        session: z.exactOptional(z.string().nullable()),
    }),
);
const WsCliCommandSchema = z.looseObject({
    type: z.string().min(1),
    _out: z.exactOptional(z.string()),
});
const ErrorObjSchema = z.object({ message: z.unknown() });

/** The host ports a container (running or stopped) was created with. */
const boundPorts = (container: string): number[] => {
    try {
        const parsed = DockerPortBindingsSchema.safeParse(
            JSON.parse(docker(['inspect', '-f', '{{json .HostConfig.PortBindings}}', container], true) || '{}'),
        );
        if (!parsed.success) return [];

        return Object.values(parsed.data)
            .flatMap(v => (v ?? []).map(x => Number(x.HostPort)))
            .filter(n => n > 0)
            .sort((a, z) => a - z);
    } catch {
        return [];
    }
};
/** The image the repo's e2e compose pins. */
export const pinnedImage = (repo: string): string => {
    const compose = path.join(repo, 'docker', 'docker-compose.suite-ci-e2e.yml');
    const m = fs.existsSync(compose)
        ? fs.readFileSync(compose, 'utf8').match(/ghcr\.io\/trezor\/trezor-user-env:[0-9a-f]{40}/)
        : null;
    if (!m) throw new TenvError(`no trezor-user-env image pin in ${compose}`, 2);

    return m[0];
};
/** Local trezor-user-env images as [name:tag, created]; untagged (`<none>`) ones cannot be started by that name. */
const localImages = (): string[][] =>
    docker(['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}'], true)
        .split('\n')
        .map(l => l.split('\t'))
        .filter(([n]) => n?.startsWith('ghcr.io/trezor/trezor-user-env:') && !n.endsWith(':<none>'));
/** docker, asynchronously: a long command must not stop this process's lock heartbeats. */
const dockerAsync = (argv: string[]): Promise<void> =>
    new Promise((resolve, reject) => {
        const child = spawn('docker', argv, { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        child.stderr.on('data', (d: Buffer) => (err += String(d)));
        child.once('error', e => reject(new TenvError(`docker ${argv.join(' ')}: ${e.message}`, 2)));
        child.once('close', code =>
            code === 0 ? resolve() : reject(new TenvError(`docker ${argv.join(' ')}: ${err.trim()}`, 2)),
        );
    });
/** Pull the repo's pinned image (~5.5 GB) unless it is there; true once it is (or, in a dry run, would be). */
export const pullPinned = async (repo: string, log: Log, dryRun = false): Promise<boolean> => {
    if (process.env.TENV_IMAGE) return false;
    const pinned = pinnedImage(repo);
    if (localImages().some(([n]) => n === pinned)) return true;
    log(`${dryRun ? 'would pull' : 'pulling'} ${pinned} (~5.5 GB)`);
    if (!dryRun) await dockerAsync(['pull', pinned]);

    return true;
};
/**
 * The image to start. TENV_IMAGE wins; then the compose pin when it is pulled (`pinPulled`: pullPinned just fetched
 * it); else the newest local trezor-user-env image with a warning (every session shares the one emulator, so its
 * version is not part of a comparison); with none it stops and says so. Never an implicit download.
 */
export const imageFor = (repo: string, pinPulled: boolean, log: Log): string => {
    if (process.env.TENV_IMAGE) return process.env.TENV_IMAGE;
    const pinned = pinnedImage(repo);
    if (pinPulled) return pinned;
    const local = localImages();
    if (local.some(([n]) => n === pinned)) return pinned;
    if (!local.length) {
        throw new TenvError(
            `no trezor-user-env image is pulled — \`up --pull\` (or TENV_PULL=1) downloads ${pinned} (~5.5 GB)`,
            2,
        );
    }
    const newest = local.sort((a, b) => String(b[1]).localeCompare(String(a[1])))[0]?.[0] ?? pinned;
    log(
        `WARNING: the repo pins ${pinned}, which is not pulled; using the local ${newest} (\`up --pull\` or TENV_PULL=1 fetch the pinned one, ~5.5 GB)`,
    );

    return newest;
};
export const runArgv = (name: string, ports: number[], image: string, env: string[] = []): string[] => [
    'run',
    '-d',
    '--name',
    name,
    ...ports.flatMap(p => ['-p', `${p}:${p}`]),
    '-e',
    'SDL_VIDEODRIVER=dummy',
    '-e',
    'XDG_RUNTIME_DIR=/var/tmp',
    ...env.flatMap(e => ['-e', e]),
    image,
];
/**
 * What a new container publishes: every port, except the regtest ones when another container already serves a chain
 * there (trezor-user-env's mac compose runs one); tenv's regtest commands then reach that chain's bitcoind through
 * the host.
 */
const plan = (profile: Profile): { ports: number[]; env: string[]; chain: string | null } => {
    const chain = REGTEST_PORTS.map(publisherOf).find(Boolean) ?? null;
    if (!chain) return { ports: profile.ports, env: [], chain };

    return {
        ports: profile.ports.filter(p => !REGTEST_PORTS.includes(p)),
        env: ['REGTEST_RPC_URL=http://host.docker.internal:18021'],
        chain,
    };
};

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
    // The download runs before the tenv-up lock, and asynchronously: a ~5.5 GB pull inside the lock would stop this
    // process's heartbeat, the others would take its ticket for stale after 3 min, start a container, and this one
    // would then remove it. Not when a container already serves: up() reuses that one.
    const pinPulled = !!o.pull && (o.dryRun || !servingContainer()) && (await pullPinned(o.repo, log, o.dryRun));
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
            const want = plan(o.profile);
            if (want.chain) log(`the regtest ports are ${want.chain}'s: this container uses that chain`);
            const own = o.dryRun ? 'absent' : stateOf(o.profile.name);
            if (own !== 'absent' && own !== 'running') {
                const same = boundPorts(o.profile.name).join() === [...want.ports].sort((a, z) => a - z).join();
                if (same) {
                    log(`starting the stopped container ${o.profile.name}`);
                    docker(['start', o.profile.name]);

                    return { container: o.profile.name, reused: true, started: null };
                }
                log(`the stopped container ${o.profile.name} publishes other ports: starting a new one`);
            }
            if (!o.dryRun && (await tcpOpen(bridgePort()))) {
                throw new TenvError(
                    `127.0.0.1:${bridgePort()} already answers (a running Suite desktop or bridge); ask the user to close it`,
                    3,
                );
            }
            const image = imageFor(o.repo, pinPulled, log);
            const argv = runArgv(o.profile.name, want.ports, image, want.env);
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
/**
 * A regtest bitcoind + blockbook in the tenv container's network namespace, or the chain another container already
 * serves on :19121 (used as it is, never reset: these skills did not start it); returns once blockbook is in sync.
 */
export const regtest = async (o: RegtestOptions): Promise<string> => {
    const log = o.log ?? say;
    const container = o.container ?? servingContainer();
    if (!container) throw new TenvError('no tenv container: start it first (up)', 2);
    const chain = publisherOf(PORTS.regtestBlockbook);
    let name = o.profile.regtest;
    if (chain && chain !== container) {
        if (o.fresh) {
            throw new TenvError(
                `the regtest chain on :${PORTS.regtestBlockbook} is ${chain}'s, which these skills did not start: reset it ` +
                    `there, or stop it so that a tenv container started afterwards gets a chain of its own`,
                2,
            );
        }
        log(`using the regtest chain ${chain} serves on :${PORTS.regtestBlockbook}`);
        name = chain;
    } else if (!publishes(container, PORTS.regtestBlockbook)) {
        throw new TenvError(
            `the container ${container} serves the emulator but does not publish ${PORTS.regtestBlockbook} (blockbook), and a ` +
                'port cannot be added to it. When no other session uses it, remove it (down), then start it again (up)',
            2,
        );
    } else {
        const st = stateOf(name);
        // A stopped sidecar is created anew, never started again: its image's setup fails on the wallet it made the
        // first time ("Database already exists", exit 4), and its network namespace may be a tenv container's that
        // was replaced since. Stopped, it serves nobody.
        if (o.fresh || st !== 'running') {
            if (st !== 'absent' && !o.fresh) log(`the regtest sidecar ${name} is ${st}: creating it again`);
            docker(['rm', '-f', name], true);
            docker(['run', '-d', '--name', name, '--network', `container:${container}`, REGTEST_IMAGE]);
        }
    }
    const t0 = Date.now();
    const tick = waiting(`regtest blockbook :${PORTS.regtestBlockbook}`, 180000, log, t0);
    while (Date.now() - t0 < 180000) {
        try {
            const r = await fetch(blockbookUrl(), {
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
/**
 * Remove the container and its regtest sidecar, and stopped containers of the earlier per-skill names; refuses while
 * another session uses the emulator (force overrides). A running container someone else started is left alone.
 */
export const down = (o: { profile: Profile; force?: boolean; extra?: string[]; log?: Log }): string[] => {
    const log = o.log ?? say;
    const user = emulatorUsedBy();
    if (user && !o.force) {
        throw new TenvError(
            `the emulator is in use: ${user} — removing its container would break that session (--force to do it anyway)`,
            1,
        );
    }
    const running = new Set(docker(['ps', '--format', '{{.Names}}'], true).split('\n'));
    const present = new Set(docker(['ps', '-a', '--format', '{{.Names}}'], true).split('\n'));
    const stale = LEGACY_NAMES.filter(n => present.has(n) && !running.has(n));
    const names = [...(o.extra ?? []), o.profile.regtest, o.profile.name, ...stale];
    const removed = [...new Set(names)].filter(n => present.has(n));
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
    for (const n of LEGACY_NAMES) {
        if (n in out.containers) continue;
        const st = stateOf(n);
        if (st !== 'absent') out.containers[n] = `${st} (an earlier per-skill container)`;
    }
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
export const HelloSchema = z.looseObject({
    type: z.exactOptional(z.string()),
    firmwares: z.exactOptional(z.record(z.string(), z.unknown())),
});
export type Hello = z.infer<typeof HelloSchema>;

export const ReplySchema = z.looseObject({
    id: z.exactOptional(z.union([z.string(), z.number()])),
    type: z.exactOptional(z.string()),
    success: z.exactOptional(z.boolean()),
    response: z.exactOptional(z.unknown()),
    error: z.exactOptional(z.unknown()),
});
export type Reply = z.infer<typeof ReplySchema>;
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
        let raw: unknown;
        try {
            raw = JSON.parse(String(data));
        } catch {
            return;
        }
        const parsed = ReplySchema.safeParse(raw);
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.type === 'client') {
            const h = HelloSchema.safeParse(raw);
            if (h.success) gotHello(h.data);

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
        const errObj = ErrorObjSchema.safeParse(r.error);
        const err = errObj.success ? errObj.data.message : r.error;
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
        const parsed = BridgeDeviceListSchema.safeParse(JSON.parse(body));
        if (!parsed.success)
            return { ok: false, text: `bridge did not answer the origin: ${body.slice(0, 120) || 'nothing'}` };
        const list = parsed.data;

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
    const commands: z.infer<typeof WsCliCommandSchema>[] = [];
    for (const a of args) {
        let raw: unknown;
        try {
            raw = JSON.parse(a);
        } catch (e) {
            console.error(`not a JSON command: ${errorText(e)}`);

            return 2;
        }
        const parsed = WsCliCommandSchema.safeParse(raw);
        if (!parsed.success) {
            console.error(`not a JSON command: ${formatZodError(parsed.error)}`);

            return 2;
        }
        commands.push(parsed.data);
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
            const detail = reply.success
                ? JSON.stringify(reply.response ?? '')
                : reply.error !== undefined
                  ? JSON.stringify(reply.error)
                  : '';
            log(`${type} ${reply.success ? 'ok' : 'FAIL'} ${detail.slice(0, 300)}`);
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
  up [--profile e2e|rc|perf-ab] [--repo DIR] [--regtest] [--pull] [--dry-run]
  down [--profile …] [--force]
  regtest [--profile …] [--fresh]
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
        switch (cmd ?? '') {
            case 'up': {
                const profile = profileOf(v.profile);
                const r = await up({
                    profile,
                    repo: repoOf(v.repo),
                    regtest: v.regtest,
                    pull: v.pull || process.env.TENV_PULL === '1',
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
                const st = await status(profileOf(v.profile));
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
