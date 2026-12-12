/**
 * Before any build or timing: is this machine, checkout and run ready, and are the builds what
 * they claim to be? Prints one line per check and writes <run>/preflight.json when --run is given.
 *
 *   node preflight.ts [--run=<name|dir>] [--target=web|desktop] [--device=synthetic|emulator] [--repo=<checkout>]
 *
 * With a run: the revision check revs.ts recorded (up to date, or behind and accepted — and whether
 * the target branch moved since), and per side a fresh fingerprint of the build on disk
 * (rig/fingerprint.ts): the commit it carries against the side's pinned one, the profile's codesign
 * flag, coverage, the React Compiler coverage; then what differs between the sides (compiler
 * coverage, the inherited guide content), and the bundle comparison (rig/bundlediff.ts, cached in
 * run.json `bundles`): a target whose code is identical between the sides is unaffected — report it
 * so, do not time it. The machine slot: which other run holds it. Power: battery or Low Power Mode
 * is a BLOCK for timing (plan.ts waits for AC before timing and control sessions), not for builds.
 *
 * Exit 1 when a check fails. Works inside the sandbox; with it on, `ps`, the docker socket and
 * local ports read "unknown" — run it outside for the full picture right before a timing plan.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { errorCode, errorMessage } from '../../../shared/errors.ts';
import { bridgedQueue, busyWith, holderText } from '../../../shared/lock.ts';
import { PackageJsonSchema, readJsonFile } from '../../../shared/parse.ts';
import { PARTS, bundlesText, compareRun } from './bundlediff.ts';
import { compilerText, fingerprint, fingerprintText } from './fingerprint.ts';
import {
    PROFILES,
    bridgePortMismatch,
    exists,
    git,
    home,
    importFromRepo,
    loadRun,
    loadavg,
    mainCheckout,
    nvmrcNode,
    parseArgs,
    playwright,
    powerState,
    repoRoot,
    resolveFromRepo,
    sideCommit,
    sideOf,
    strArg,
    writeJson,
} from './lib.ts';
import { BuildProfileNameSchema, type Fingerprint, type LoadedRun } from './schemas.ts';

const USAGE =
    'usage: node preflight.ts [--run=<name|dir>] [--target=web|desktop] [--device=synthetic|emulator] [--repo=<checkout>]';

type CheckStatus = 'ok' | 'warn' | 'fail' | 'block';
interface CheckRow {
    name: string;
    status: CheckStatus;
    detail: string;
}

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const checks: CheckRow[] = [];
const add = (name: string, status: CheckStatus, detail: string): void => {
    checks.push({ name, status, detail });
};
const out = (cmd: readonly [string, ...string[]]): string | null => {
    const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8' });

    return r.status === 0 ? r.stdout.trim() : null;
};
const portOpen = (port: number): Promise<boolean | null> =>
    new Promise(resolve => {
        const s = net.connect({ port, host: '127.0.0.1' });
        const done = (v: boolean | null): void => {
            s.destroy();
            resolve(v);
        };
        s.setTimeout(700, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', e => done(errorCode(e) === 'EPERM' ? null : false));
    });
const grepCount = (dir: string, needle: string): number | null => {
    // how many .js files of a build carry the needle (>0 vs 0 is what proves a side)
    const r = spawnSync('grep', ['-rlF', '--include=*.js', needle, dir], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });

    return r.status === 0 ? r.stdout.trim().split('\n').filter(Boolean).length : r.status === 1 ? 0 : null;
};

const main = async (): Promise<void> => {
    const runRef = strArg(args['run']);
    const run: LoadedRun | null = runRef ? loadRun(runRef) : null;
    const target = strArg(args['target']) ?? run?.target ?? 'web';
    const device = strArg(args['device']) ?? run?.device ?? 'synthetic';

    // ------------------------------------------------------------ toolchain
    let repo: string | null = null;
    try {
        repo = repoRoot(strArg(args['repo']) ?? run?.repo);
        add('checkout', 'ok', repo);
    } catch (e) {
        add('checkout', 'fail', errorMessage(e));
    }
    if (repo) {
        // the pick shared/builds.ts makes: .nvmrc's, else the newest installed of its major
        const b = nvmrcNode(repo, { sameMajor: true });
        const nvm = b.want;
        const sameMajor = !nvm || nvm.split('.')[0] === process.versions.node.split('.')[0];
        add(
            'node',
            sameMajor ? 'ok' : 'warn',
            `${process.version}${process.release.lts ? ` (LTS ${process.release.lts})` : ''} — the rig is written for the latest LTS line (24); the checkout's .nvmrc is ${nvm ?? 'none'}`,
        );
        add(
            'build node',
            b.exact ? 'ok' : 'warn',
            b.exact
                ? `${b.version} ${b.bin} (builds use each revision's .nvmrc Node)`
                : `.nvmrc ${b.want ?? '?'} is not installed — builds would use ${b.version} (nvm install ${b.want ?? ''})`,
        );
        try {
            const pw = readJsonFile(PackageJsonSchema, resolveFromRepo(repo, 'playwright-core/package.json')).version;
            const exe = (await playwright(repo)).chromium.executablePath();
            add(
                'playwright',
                exists(exe) ? 'ok' : 'fail',
                `playwright-core ${pw ?? '?'}, chromium ${exists(exe) ? 'installed' : 'MISSING: yarn playwright install chromium'}`,
            );
        } catch (e) {
            add('playwright', 'fail', errorMessage(e));
        }
        if (target === 'desktop') {
            try {
                const exe = await importFromRepo(repo, 'electron');
                const v = readJsonFile(PackageJsonSchema, resolveFromRepo(repo, 'electron/package.json')).version;
                const ok = typeof exe === 'string' && exists(exe);
                add('electron', ok ? 'ok' : 'fail', `${v ?? '?'} ${typeof exe === 'string' ? exe : '(invalid)'}`);
            } catch (e) {
                add('electron', 'fail', errorMessage(e));
            }
        }
        try {
            const head = git(['rev-parse', '--short=10', 'HEAD'], repo);
            const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], repo);
            const dirty = git(['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=no'], repo)
                .split('\n')
                .filter(Boolean).length;
            add(
                'checkout state',
                'ok',
                `${branch} @ ${head}, ${dirty} tracked changes (the rig never touches it; builds happen in clones)`,
            );
            const mainDir = mainCheckout(repo) || repo;
            if (exists(path.join(mainDir, '.env.local')))
                add(
                    '.env.local',
                    'ok',
                    "present in the checkout — every clone sets it aside, builds see the rig's environment only",
                );
        } catch (e) {
            add('checkout state', 'warn', errorMessage(e).split('\n')[0] ?? '');
        }
    }
    const pyVer = out(['python3', '--version']);
    add('python3', pyVer ? 'ok' : 'fail', pyVer || 'missing (shared/clonefile.py needs it)');

    // ------------------------------------------------------------ machine
    const H = home();
    try {
        fs.mkdirSync(H, { recursive: true });
        fs.accessSync(H, fs.constants.W_OK);
        add('run home', 'ok', H);
    } catch (e) {
        add('run home', 'fail', `${H}: ${errorMessage(e)}`);
    }
    const df = out(['df', '-k', H]);
    if (df) {
        const lastLine = df.split('\n').at(-1)?.trim() ?? '';
        const freeGb = Number(lastLine.split(/\s+/)[3]) / 1048576;
        add(
            'disk free',
            freeGb < 10 ? 'fail' : freeGb < 30 ? 'warn' : 'ok',
            `${freeGb.toFixed(0)} GiB on the run home's volume (a new clone takes ~1.3 GiB copied from a built clone, up to ~9.5 GiB from the main checkout; cleanup.mjs --auto frees stale ones)`,
        );
    }
    const cpus = os.cpus();
    const ncpu = cpus.length;
    const la = loadavg();
    // the performance-core gate (rig/pcore.ts) makes a busy machine wait instead of skewing numbers —
    // fully only with per-thread counters and a core map (contention judged): only then is the load
    // average no longer a concern
    let fullGate = false;
    try {
        const { helper, machine } = await import('./pcore.ts');
        helper();
        const m = await machine();
        fullGate = Boolean(m.pIndices && m.threadCounts);
        const map = m.pIndices
            ? `performance cores are os.cpus() ${m.pIndices.join(',')}${m.verified === false ? ' (assumed: the check was spoiled, retried later)' : ''}`
            : 'no core map: contention cannot be judged';
        add(
            'performance-core gate',
            fullGate && m.verified !== false ? 'ok' : 'warn',
            `${map}, per-thread counters ${m.threadCounts ? 'readable' : 'refused (process fallback, no watchdog)'} — measured iterations wait for a free performance core and are retried when contention or a demotion pushes them onto efficiency cores`,
        );
    } catch (e) {
        add(
            'performance-core gate',
            'warn',
            `off: ${errorMessage(e)} — measured iterations run wherever macOS puts them; keep the machine quiet (plan.ts --max-load=N)`,
        );
    }
    add(
        'load average',
        (la[0] ?? 0) > ncpu * 0.5 && !fullGate ? 'warn' : 'ok',
        `${la.join(' ')} on ${ncpu} cores${fullGate ? ' — the performance-core gate waits for free cores (bursts under ~100 ms go unseen: quieter is still cleaner)' : ' — perf passes want a quiet machine (plan.ts --max-load=N waits for it)'}`,
    );
    const top = out(['ps', '-Ao', 'pcpu,comm', '-r']);
    if (top) {
        const busy = top
            .split('\n')
            .slice(1, 6)
            .map(l => l.trim())
            .filter(l => parseFloat(l) >= 20);
        add(
            'busy processes',
            busy.length ? 'warn' : 'ok',
            busy.length
                ? busy.map(l => l.replace(/\s+/, '% ').replace(/^(\S+% )(.*\/)?/, '$1')).join('; ')
                : 'none above 20% CPU',
        );
    } else {
        add('busy processes', 'warn', 'unknown (ps is blocked inside the sandbox)');
    }
    // blocks timing, not the build: plan.ts holds every timing and control session (power-wait) until AC
    const pw = powerState();
    add(
        'power',
        pw.ok ? 'ok' : 'block',
        pw.ok
            ? `${pw.text}${pw.lowPower === null && pw.source !== 'unknown' ? ' (Low Power Mode unknown inside the sandbox)' : ''}`
            : `${pw.text} — the cores run at other clocks: timing and control sessions wait for AC power without Low Power Mode (plan.ts power-wait); plug in before timing`,
    );
    add('cpu', 'ok', `${cpus[0]?.model ?? 'unknown'}, ${Math.round(os.totalmem() / 1073741824)} GiB`);
    const p9222 = await portOpen(9222);
    add(
        'port 9222',
        p9222 ? 'warn' : 'ok',
        p9222 === null
            ? 'unknown (sandbox)'
            : p9222
              ? `in use (${busyWith('cdp') ?? 'a browser outside these skills'}) — open.ts waits for it (--port=auto takes the next free port, which the MCPs as configured do not see)`
              : 'free (open.ts + MCPs)',
    );
    // the machine slot: one page session or build step per machine, across runs (shared/lock.ts)
    const q = bridgedQueue('machine');
    const mine = run ? run.id || path.basename(run.dir) : null;
    const others = q.filter(t => t.run !== mine);
    add(
        'machine slot',
        others.length ? 'warn' : 'ok',
        others.length
            ? `${holderText(q[0])}${q.length > 1 ? ` · ${q.length - 1} waiting` : ''} — this run's sessions and build steps queue behind other runs' (one at a time per machine)`
            : q.length
              ? `held by this run: ${holderText(q[0])}`
              : 'free',
    );
    const p8000 = await portOpen(8000);
    if (p8000)
        add(
            'dev server :8000',
            'warn',
            'a dev server is running — fine for the rig (builds are separate), but it costs CPU during timing',
        );
    // A desktop app talks to whatever bridge answers on its port: tenv's Docker publishes 21328, so a synthetic session
    // there would use tenv's bridge (and its emulator: a device in a "no device" run) instead of its bundled one
    const bridgePort = run?.bridgePort ? Number(run.bridgePort) : null;
    const listener = (port: number): string => {
        const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8' });
        const pid = /^p(\d+)/m.exec(r.stdout)?.[1];
        const cmd = /^c(.+)/m.exec(r.stdout)?.[1];

        return pid ? `${cmd || '?'} (pid ${pid})` : 'a process lsof cannot name (another user, or the sandbox)';
    };
    if (target.split(',').includes('desktop') && device === 'synthetic') {
        if (bridgePort) {
            const o = await portOpen(bridgePort);
            add(
                'bridge port',
                o ? 'fail' : o === null ? 'warn' : 'ok',
                o
                    ? `:${bridgePort} answers (${listener(bridgePort)}): the sides' bundled bridge needs it free`
                    : `the sides are built with the bridge on :${bridgePort} (run.json bridgePort): tenv's :21328 is not theirs`,
            );
        } else {
            const o = await portOpen(21328);
            add(
                'bridge :21328',
                o ? 'fail' : o === null ? 'warn' : 'ok',
                o === null
                    ? 'unknown (sandbox): run preflight outside it before timing'
                    : o
                      ? `${listener(21328)} answers on :21328: a synthetic desktop session would use that bridge and see its emulator instead of its own. Set run.json "bridgePort": 21338 (build.ts builds every side with the bridge moved), or stop tenv (node tenv.ts down) when no other session needs it`
                      : 'free: the sides start their own bridge',
            );
        }
    }
    if (run && target.split(',').includes('desktop')) {
        const off = bridgePortMismatch(run);
        if (off.length)
            add(
                'bridge builds',
                'fail',
                `desktop sides built with another bridge port than run.json's ${bridgePort ?? '21328 (no bridgePort)'}: ${off.join(', ')} — node build.ts --run=${run.id || path.basename(run.dir)} --targets=desktop`,
            );
    }
    if (device === 'emulator' && bridgePort)
        add(
            'bridge port',
            'fail',
            `run.json bridgePort ${bridgePort} moves the app off tenv's bridge on 21328, which an emulator run needs: remove it`,
        );
    if (device === 'emulator') {
        const d = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
        add(
            'docker',
            d.status === 0 ? 'ok' : 'fail',
            d.status === 0 ? `server ${d.stdout.trim()}` : 'not reachable: open -a Docker (outside the sandbox)',
        );
        for (const [n, p] of [
            ['tenv controller', 9001],
            ['tenv MCP (SSE)', 9003],
            ['bridge', 21328],
        ] as const) {
            const o = await portOpen(p);
            add(
                n,
                o ? 'ok' : 'warn',
                `:${p} ${o === null ? 'unknown (sandbox)' : o ? 'open' : 'closed — node tenv.ts up'}`,
            );
        }
    }

    // ------------------------------------------------------------ the run
    if (run) {
        add(
            'run',
            'ok',
            `${run.dir} — target ${target}, device ${device}, profile ${run.build?.profile || 'release (default)'}, scenario ${run.scenario ?? '(none)'}`,
        );
        // the revisions: revs.ts's up-to-date check, and whether the target branch moved since
        const b = run.base;
        if (!b) {
            add(
                'revisions',
                'warn',
                'not pinned by revs.ts: no check that the feature branch is up to date with its target (fine for an A/A run or hand-picked SHAs)',
            );
        } else {
            const now = repo
                ? (() => {
                      try {
                          return git(['rev-parse', '--verify', `refs/remotes/origin/${b.branch}`], repo);
                      } catch {
                          return null;
                      }
                  })()
                : null;
            const moved =
                now && now !== b.tip && repo
                    ? (() => {
                          try {
                              return Number(git(['rev-list', '--count', `${b.tip}..${now}`], repo));
                          } catch {
                              return null;
                          }
                      })()
                    : 0;
            const after = moved
                ? ` · origin/${b.branch} has ${moved} newer commits since (the pair still isolates the branch's own commits; revs.ts again to measure on the new tip)`
                : '';
            if (b.state === 'behind')
                add(
                    'revisions',
                    'fail',
                    `B is ${b.behind} commits behind origin/${b.branch} (${b.checkedAt.slice(0, 16)}): rebase it, or pin with --accept-behind=replay|merge-base|merge-ref`,
                );
            else if (b.behind)
                add(
                    'revisions',
                    'warn',
                    `B ${b.behind} commits behind origin/${b.branch}, accepted as ${b.mode ?? '–'}${b.mode === 'merge-ref' && b.mergeRefLag ? ` (the merge ref lags the tip by ${b.mergeRefLag})` : ''} — the report says so${after}`,
                );
            else
                add(
                    'revisions',
                    'ok',
                    `B up to date with origin/${b.branch} @ ${b.tip.slice(0, 10)} (${b.ahead} commits of its own)${after}`,
                );
        }
        const fps: Record<string, Fingerprint> = {};
        for (const key of Object.keys(run.sides)) {
            const side = sideOf(run, key);
            if (side.url) {
                add(
                    `side ${key}`,
                    'warn',
                    `deployed preview ${side.url}: its commit and coverage are read in the page (env.build, env.coverageFiles) — PR previews are Istanbul-instrumented; aggregate refuses sessions from two deployments`,
                );
                continue;
            }
            const dir = target === 'desktop' ? side.desktop : side.web;
            if (!dir || !exists(dir)) {
                add(
                    `side ${key}`,
                    'fail',
                    `no ${target} build yet — node build.ts --run=${path.basename(run.dir)} --targets=${target}`,
                );
                continue;
            }
            const js = target === 'desktop' ? path.join(dir, 'build', 'js') : path.join(dir, 'js');
            const mainChunk = exists(js)
                ? fs.readdirSync(js).find(f => /^main\.[0-9a-f]{8,}\.js$/.test(f) || /^app\.[0-9a-f]{8,}\.js$/.test(f))
                : null;
            const devBuild = exists(path.join(js, 'app.js')) || exists(path.join(js, 'main.js'));
            // fresh, from the files on disk: catches a clone rebuilt or swapped since build.ts wrote run.json
            const want = sideCommit(side);
            const fp = await fingerprint({
                target,
                dir,
                expect: want,
                repo: side.clone && exists(side.clone) ? side.clone : repo,
                rev: want,
            });
            fps[key] = fp;
            const parsedProf = BuildProfileNameSchema.safeParse(side.profile);
            const codesign = parsedProf.success ? PROFILES[parsedProf.data].codesign : null;
            const profileOk = codesign === null || fp.release?.codesign === codesign;
            const markers = Object.entries(side.markers ?? {}).map(([n, w]) => {
                const c = grepCount(path.join(js, '..'), n);

                return { n, want: w, c, ok: c !== null && (w === 0 ? c === 0 : c > 0) };
            });
            const bad =
                devBuild || fp.coverageFiles > 0 || fp.verified === false || !profileOk || markers.some(m => !m.ok);
            add(
                `side ${key}`,
                bad ? 'fail' : 'ok',
                `${side.label || ''} ${target} ${devBuild ? 'DEV build' : mainChunk ? 'production' : '(no hashed main chunk)'}${side.profile ? `, ${side.profile} profile${profileOk ? '' : ' — the bundle says otherwise'}` : ''} · ${fingerprintText(fp)}${want ? '' : ' (no pinned commit to check against)'}${markers.length ? ` · markers ${markers.map(m => `${JSON.stringify(m.n)} in ${m.c ?? '?'} files (want ${m.want ? '>0' : 0})`).join(', ')}` : ''}`,
            );
            if (target === 'desktop' && side.desktop && !exists(path.join(side.desktop, 'dist', 'app.js')))
                add(`side ${key} main`, 'fail', 'dist/app.js missing — build:app did not run');
        }
        // across the sides: what differs besides the change itself
        const keys = Object.keys(fps);
        if (keys.length > 1) {
            const commits = keys.map(k => fps[k]?.commit ?? null);
            const firstCommit = commits[0];
            if (firstCommit && commits.every(Boolean) && new Set(commits).size === 1)
                add('sides', 'warn', `every side carries ${firstCommit.slice(0, 10)}: an A/A comparison`);
            const profiles = keys.map(k => run.sides[k]?.profile || '–');
            if (new Set(profiles).size > 1)
                add(
                    'profiles',
                    'warn',
                    `the sides are built with different profiles (${keys.map((k, i) => `${k} ${profiles[i] ?? '–'}`).join(', ')}): a build-config A/B — the build differs besides the code`,
                );
            const compiled = keys.map(k => fps[k]?.compiler.files ?? null);
            if (new Set(compiled).size > 1)
                add(
                    'compiler',
                    'ok',
                    `the sides differ in React Compiler coverage — ${keys.map(k => `${k}: ${compilerText(fps[k]?.compiler, 3)}`).join(' | ')} — read memoization findings per side (references/house-rules.md)`,
                );
            const guides = keys.map(k => run.sides[k]?.guide).filter(g => g !== undefined);
            const guideText = (g: unknown): string =>
                typeof g === 'string' && g.length > 0 ? g : g ? JSON.stringify(g) : 'none';
            if (guides.length > 1 && new Set(guides).size > 1)
                add(
                    'guide content',
                    'warn',
                    `the inherited guide content differs between the clones (${keys.map(k => `${k} ${guideText(run.sides[k]?.guide)}`).join(', ')}): the guide markdown is bundled — rebuild the older clone (cleanup.mjs --clone=…, build.ts) if a scenario opens the guide`,
                );
        }
        // the bundle comparison (build.ts, rig/bundlediff.ts; computed here when missing, cached in run.json)
        try {
            compareRun(run, Object.keys(PARTS));
            const fresh = loadRun(runRef);
            for (const [t, pairs] of Object.entries(fresh.bundles ?? {})) {
                for (const [pair, r] of Object.entries(pairs))
                    add(
                        `bundles ${t}`,
                        r.identical ? 'warn' : 'ok',
                        `${bundlesText(t, pair, r, 4)}${r.identical ? ' → the change does not reach this target: report it as unaffected, do not time it' : ''}`,
                    );
            }
        } catch (e) {
            add('bundles', 'warn', `comparison failed: ${errorMessage(e).split('\n')[0] ?? ''}`);
        }
    }

    const icon: Record<CheckStatus, string> = { ok: '  ok ', warn: 'WARN ', fail: 'FAIL ', block: 'BLOCK' };
    for (const c of checks) console.log(`${icon[c.status]} ${c.name.padEnd(18)} ${c.detail}`);
    const blocked = checks.filter(c => c.status === 'block');
    if (blocked.length)
        console.log(
            `timing is blocked by: ${blocked.map(c => c.name).join(', ')} — builds, counts and trial passes can go on; timing and control sessions wait`,
        );
    if (run) writeJson(path.join(run.dir, 'preflight.json'), { at: new Date().toISOString(), checks });
    if (checks.some(c => c.status === 'fail')) process.exitCode = 1;
};

await main();
