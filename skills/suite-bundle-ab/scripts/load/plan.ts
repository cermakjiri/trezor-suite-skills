/**
 * Every loading pass as ABBA sessions (the session is the unit of comparison), resumable: a session
 * whose output is complete is skipped, so a killed plan just runs again. Waits for AC power before
 * each session (PERF_AB_POWER=ac|battery overrides the reading).
 *
 *   node plan.ts --out <dir> [--platform web|desktop|both] [--passes <pass,…>|all]
 *                [--extra-routes /settings,/accounts] [--route /] [--blocks 2] [--a old] [--b new]
 *                [--only <pass,…>] [--dry] [--port 8000] [--host localhost]
 *
 * Web passes (boot.ts; --platform web, the default, runs cold,thr,warm,ctl):
 *   cold     cold cache, unthrottled, 1x CPU                         k 5, 2 blocks
 *   thr      cold cache, Fast 4G, 1x                                 k 4, 2 blocks
 *   warm     warm cache (third visit), unthrottled, 1x               k 3, 2 blocks
 *   ctl      positive control: the page chunk held 6 s on boots 1, 2 of every 4, cold, 1x
 *                                                                    k 8, 1 block
 *   cold4x   cold cache, unthrottled, 4x CPU                         k 4, 2 blocks
 *   connect  no remembered wallet (connect screen), cold, Fast 4G    k 4, 2 blocks (profile consent)
 *   device   cold, 1x, the emulator connected through the Bridge     k 5, 2 blocks (boot.ts --device:
 *            the emulator lock per session, the emulator the wallet profile was prepared against)
 * --extra-routes adds one cold web pass per route (route_<slug>), k 3, 2 blocks.
 * Every other web pass boots with no Bridge in reach (WebUSB, no device): see boot.ts.
 *
 * Desktop passes (boot-desktop.ts, profile desktop-wallet; --platform desktop runs dcold,dwarm,dctl):
 *   dcold    cold launch: a fresh copy of the profile, caches removed  k 5, 2 blocks
 *   dwarm    warm launch: the third launch on the same copy            k 3, 2 blocks
 *   dctl     positive control: the renderer's entry chunk held 3 s on launches 1, 2 of every 4
 *                                                                      k 8, 1 block
 * (No CPU-throttled desktop pass: the throttle cannot reach a renderer's start, see boot-desktop.ts.)
 * The Bridge the desktop app will find is read once here (desktop.ts bridgeState) and every desktop
 * session must find the same: `own` (nothing on 127.0.0.1:21328, the app's bundled Bridge, no device)
 * or `emulator` (the rig's trezor-user-env, the emulator lock per session).
 *
 * --passes all = every pass of the platform(s) but `device`. One block is A B B A; two blocks give
 * 4 v 4 sessions, the fewest that can separate at p ≤ 0.1. Run outside the Bash sandbox, in the
 * background (~15 min for the default web passes, ~20 for all; ~15 for the default desktop passes).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

import { tryReadJsonFile } from '../../../../shared/parse.ts';
import { type Platform, SessionCompleteSchema, type SideKey } from '../schemas.ts';
import { cli, loadDir, profileDir, rig } from './lib.ts';

const PlanArgsSchema = z.object({
    out: z.string(),
    platform: z.enum(['web', 'desktop', 'both']),
    passes: z.exactOptional(z.string()),
    extraRoutes: z.string(),
    route: z.string(),
    blocks: z.number(),
    a: z.string(),
    b: z.string(),
    only: z.exactOptional(z.string()),
    dry: z.boolean(),
    port: z.number(),
    host: z.string(),
    repo: z.exactOptional(z.string()),
});

const USAGE =
    'node plan.ts --out <dir> [--platform web|desktop|both] [--passes cold,thr,warm,ctl|all] [--extra-routes /settings] [--route /] [--blocks 2] [--a old] [--b new] [--only <pass,…>] [--dry] [--port 8000] [--host localhost] [--repo <checkout>]';
const a = cli(
    {
        out: { required: true },
        platform: { default: 'web' },
        passes: {},
        'extra-routes': { default: '' },
        route: { default: '/' },
        blocks: { default: '2', number: true },
        a: { default: 'old' },
        b: { default: 'new' },
        only: {},
        dry: { type: 'boolean', default: false },
        port: { default: '8000', number: true },
        host: { default: 'localhost' },
        repo: {},
    },
    PlanArgsSchema,
    USAGE,
);
const LOAD = loadDir(a.out);
const SESSIONS = path.join(LOAD, 'sessions');
fs.mkdirSync(SESSIONS, { recursive: true });
const LOG = path.join(LOAD, 'plan.log');
const log = (m: string): void => {
    const line = `${new Date().toTimeString().slice(0, 8)} ${m}`;
    console.log(line);
    fs.appendFileSync(LOG, `${line}\n`);
};

interface PassTemplate {
    platform?: Platform;
    args: readonly string[];
    k: number;
    blocks: number;
    label: string;
    emulator?: boolean;
}

interface PlanPass {
    name: string;
    platform: Platform;
    args: readonly string[];
    k: number;
    blocks: number;
    label: string;
    route: string;
}

const B = a.blocks;
const TABLE = new Map<string, PassTemplate>([
    ['cold', { args: ['--case=cold'], k: 5, blocks: B, label: 'cold cache, unthrottled, 1x' }],
    ['thr', { args: ['--case=throttled'], k: 4, blocks: B, label: 'cold cache, Fast 4G, 1x' }],
    ['warm', { args: ['--case=warm'], k: 3, blocks: B, label: 'warm cache (3rd visit), unthrottled, 1x' }],
    [
        'ctl',
        {
            args: ['--case=cold', '--inject-ms=6000'],
            k: 8,
            blocks: 1,
            label: 'control: page chunk held 6000 ms on boots 1, 2 of every 4, cold, 1x',
        },
    ],
    ['cold4x', { args: ['--case=cold', '--rate=4'], k: 4, blocks: B, label: 'cold cache, unthrottled, 4x CPU' }],
    [
        'connect',
        {
            args: ['--case=throttled', '--profile=consent', '--content=@connect-device-prompt'],
            k: 4,
            blocks: B,
            label: 'no remembered wallet (connect screen), cold, Fast 4G, 1x',
        },
    ],
    [
        'device',
        {
            args: ['--case=cold', '--device'],
            k: 5,
            blocks: B,
            label: 'cold cache, unthrottled, 1x, emulator connected through the Bridge',
            emulator: true,
        },
    ],
    [
        'dcold',
        {
            platform: 'desktop',
            args: ['--case=cold'],
            k: 5,
            blocks: B,
            label: 'desktop, cold launch (fresh profile copy)',
        },
    ],
    [
        'dwarm',
        {
            platform: 'desktop',
            args: ['--case=warm'],
            k: 3,
            blocks: B,
            label: 'desktop, warm launch (3rd on the same profile)',
        },
    ],
    [
        'dctl',
        {
            platform: 'desktop',
            args: ['--case=cold', '--inject-ms=3000'],
            k: 8,
            blocks: 1,
            label: 'desktop control: renderer entry chunk held 3000 ms on launches 1, 2 of every 4, cold',
        },
    ],
]);

const platforms: Platform[] = a.platform === 'both' ? ['web', 'desktop'] : [a.platform];
const DEFAULTS: Record<Platform, readonly string[]> = {
    web: ['cold', 'thr', 'warm', 'ctl'],
    desktop: ['dcold', 'dwarm', 'dctl'],
};
const names = !a.passes
    ? platforms.flatMap(p => [...DEFAULTS[p]])
    : a.passes === 'all'
      ? [...TABLE.entries()]
            .filter(([, entry]) => !entry.emulator && platforms.includes(entry.platform ?? 'web'))
            .map(([name]) => name)
      : a.passes
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);

const passes: PlanPass[] = [];
for (const n of names) {
    const entry = TABLE.get(n);
    if (!entry) throw new Error(`unknown pass ${n} (${[...TABLE.keys()].join(', ')})`);
    passes.push({
        name: n,
        platform: entry.platform ?? 'web',
        args: entry.args,
        k: entry.k,
        blocks: entry.blocks,
        label: entry.label,
        route: a.route,
    });
}
for (const r of a.extraRoutes
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)) {
    const slug =
        r
            .replace(/^\/+|\/+$/g, '')
            .replace(/[^a-z0-9]+/gi, '_')
            .toLowerCase() || 'root';
    passes.push({
        name: `route_${slug}`,
        platform: 'web',
        args: ['--case=cold'],
        k: 3,
        blocks: B,
        label: `cold cache, unthrottled, 1x, ${r}`,
        route: r,
    });
}
const only = a.only ? a.only.split(',') : null;

// every profile a pass needs must be prepared before anything is timed
for (const p of passes) {
    const desktop = p.platform === 'desktop';
    const prof = (
        p.args.find(x => x.startsWith('--profile=')) ?? `--profile=${desktop ? 'desktop-wallet' : 'wallet'}`
    ).slice(10);
    const dir = profileDir(a.out, prof);
    if (!fs.existsSync(desktop ? `${dir}.json` : path.join(dir, 'Default'))) {
        throw new Error(
            `pass ${p.name} needs the "${prof}" profile: node ${path.join(import.meta.dirname, 'prep.ts')} --out ${a.out}${desktop ? ' --platform desktop' : ''}${/wallet/.test(prof) ? ' --device' : ''}`,
        );
    }
}
// the Bridge the desktop app will find, once for the whole plan
let desktopTransport: 'own' | 'emulator' | null = null;
if (!a.dry && passes.some(p => p.platform === 'desktop' && (!only || only.includes(p.name)))) {
    const { bridgeState } = await import('./desktop.ts');
    const found = await bridgeState();
    if (found.state !== 'own' && found.state !== 'emulator' && found.state !== 'held')
        throw new Error(
            `127.0.0.1:21328 is ${found.state} (${JSON.stringify(found.probe)}): another Trezor Bridge (an installed Trezor Suite, trezord?) would serve the desktop boots — quit it`,
        );
    desktopTransport = found.state === 'held' ? 'emulator' : found.state;
}

interface PlannedSession {
    pass: PlanPass;
    side: SideKey;
    n: number;
}

const ABBA: readonly SideKey[] = ['A', 'B', 'B', 'A'];
const sessions: PlannedSession[] = [];
for (const p of passes) {
    if (only && !only.includes(p.name)) continue;
    let n = 0;
    for (let b = 0; b < p.blocks; b += 1) for (const side of ABBA) sessions.push({ pass: p, side, n: n++ });
}
const fileOf = (s: PlannedSession): string => path.join(SESSIONS, `${s.pass.name}-${s.n}-${s.side}.json`);
const done = (s: PlannedSession): boolean => tryReadJsonFile(SessionCompleteSchema, fileOf(s))?.complete === true;
log(
    `plan: ${sessions.length} sessions (${a.a} = A, ${a.b} = B), ${sessions.filter(done).length} already complete${desktopTransport ? ` · desktop boots find ${desktopTransport === 'own' ? 'no Bridge on 127.0.0.1:21328 (the app starts its own)' : "the rig's emulator Bridge on 127.0.0.1:21328 (emulator connected)"}` : ''}`,
);
if (a.dry) {
    for (const s of sessions) console.log(`${s.pass.name}-${s.n}-${s.side}${done(s) ? ' done' : ''} · ${s.pass.label}`);
    process.exit(0);
}
const common = [
    `--out=${a.out}`,
    `--a=${a.a}`,
    `--b=${a.b}`,
    `--port=${a.port}`,
    `--host=${a.host}`,
    ...(a.repo ? [`--repo=${a.repo}`] : []),
];
const argvOf = (s: PlannedSession): string[] =>
    s.pass.platform === 'desktop'
        ? [
              path.join(import.meta.dirname, 'boot-desktop.ts'),
              `--out=${a.out}`,
              `--a=${a.a}`,
              `--b=${a.b}`,
              `--side=${s.side}`,
              `--k=${s.pass.k}`,
              `--session=${fileOf(s)}`,
              `--transport=${desktopTransport ?? 'auto'}`,
              ...s.pass.args,
          ]
        : [
              path.join(import.meta.dirname, 'boot.ts'),
              ...common,
              `--side=${s.side}`,
              `--k=${s.pass.k}`,
              `--route=${s.pass.route}`,
              `--session=${fileOf(s)}`,
              ...s.pass.args,
          ];
let i = 0;
let failed = 0;
for (const s of sessions) {
    i += 1;
    if (done(s)) continue;
    let waited = 0;
    for (;;) {
        const p = rig.powerState();
        if (p.ok) break;
        if (waited % 300000 === 0) log(`waiting for AC power (${p.text}) before ${s.pass.name}-${s.n}-${s.side}`);
        await delay(30000);
        waited += 30000;
    }
    const id = `${s.pass.name}-${s.n}-${s.side}`;
    log(`[${i}/${sessions.length}] ${id} · ${s.pass.label}`);
    const r = spawnSync(process.execPath, argvOf(s), { encoding: 'utf8', maxBuffer: 1 << 26 });
    fs.writeFileSync(path.join(SESSIONS, `${id}.log`), `${r.stdout}\n${r.stderr}`);
    for (const l of (r.stdout || '').split('\n').filter(x => /#\d+/.test(x))) log(`   ${l.slice(9)}`);
    if (r.status !== 0) {
        failed += 1;
        log(
            `   FAILED exit ${String(r.status)}: ${(r.stderr || '').split('\n').filter(Boolean).slice(-3).join(' | ')}`,
        );
    }
}
log(`plan finished${failed ? ` — ${failed} sessions failed; run again to retry them` : ''}`);
process.exit(failed ? 1 : 0);
