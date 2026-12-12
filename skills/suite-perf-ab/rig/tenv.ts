/**
 * trezor-user-env (emulator + bridge + optional regtest backend) for runs with device=emulator, and the controller
 * client run.mjs uses to put the emulator into a known state per session. The implementation is the suite-skills
 * repo's shared/tenv.ts: the machine's one container, suite-tenv, which every suite skill starts and reuses (no 5.5 GB
 * pull unless asked).
 *
 *   node tenv.mjs up [--regtest] [--pull]  start (or resume) the container; regtest adds the blockbook sidecar
 *   node tenv.mjs status             containers and which ports answer
 *   node tenv.mjs prepare [--model=T3T1] [--fw=2-latest] [--mnemonic=mnemonic_all|"12 words"] [--passphrase]
 *                                    wipe + start the emulator, load the seed, start the bridge
 *   node tenv.mjs yes [n] | no | screen | features | stop | down
 *
 * An already running container that publishes the controller (another skill's, the QA harness's, a manual one) is
 * reused. The emulator MCP (`trezor-emulator`, SSE on :9003) is served by the same container; it connects only if the
 * container was up when the agent session started. One emulator serves the whole machine: run.mjs and open.mjs hold
 * the `emulator` lock (rig/locks.mjs) while they use it, other skills hold the same one, and `down` / `prepare`
 * refuse while someone else holds it (--force overrides). Run OUTSIDE the Bash sandbox: the docker socket and local
 * WebSockets are denied inside it.
 */
import { errorMessage } from '../../../shared/errors.ts';
import { acquire, busyWith } from '../../../shared/lock.ts';
import {
    type Controller,
    PORTS,
    type Status,
    connect,
    down as downShared,
    prepare,
    profileOf,
    status as statusShared,
    up as upShared,
} from '../../../shared/tenv.ts';
import { log, parseArgs, repoRoot, sleep, strArg } from './lib.ts';

const PROFILE = profileOf('perf-ab');

const controller = async (): Promise<{ send: Controller['request']; close: () => void }> => {
    const c = await connect();

    return { send: c.request, close: c.close };
};

const status = (): Promise<Status> => statusShared(PROFILE);
const up = async ({
    regtest = false,
    repo,
    pull = false,
}: {
    regtest?: boolean;
    repo: string;
    pull?: boolean;
}): Promise<Status> => {
    await upShared({ profile: PROFILE, repo, regtest, pull, log, controllerTimeoutMs: 90000 });

    return status();
};
const down = ({ force = false }: { force?: boolean } = {}): Promise<Status> => {
    downShared({ profile: PROFILE, force, log });

    return status();
};

const QUICK_CMD: Record<string, string> = {
    yes: 'emulator-press-yes',
    no: 'emulator-press-no',
    screen: 'emulator-get-screen-content',
    features: 'emulator-get-features',
    stop: 'emulator-stop',
};

export const runCli = async (argv: readonly string[] = process.argv.slice(2)): Promise<void> => {
    const a = parseArgs(argv);
    const cmd = a._[0];
    try {
        let r: unknown;
        if (cmd === 'up') {
            r = await up({
                regtest: Boolean(a['regtest']),
                repo: repoRoot(strArg(a['repo'])),
                pull: Boolean(a['pull']),
            });
        } else if (cmd === 'status') {
            r = await status();
        } else if (cmd === 'down' || cmd === 'prepare') {
            // the emulator is shared by every run on this machine: a session or exploration holding it is using it
            const user = busyWith('emulator');
            if (user && !a['force']) {
                console.error(
                    `the emulator is in use: ${user} — ${cmd === 'down' ? 'stopping it would break that session' : 'preparing wipes it under that session'} (--force to do it anyway)`,
                );
                process.exit(1);
            }
            if (cmd === 'down') {
                r = await down({ force: true });
            } else {
                const held = a['force']
                    ? null
                    : await acquire('emulator', { kind: 'tenv prepare', label: 'tenv.mjs prepare' });
                try {
                    const model = strArg(a['model']);
                    const fw = strArg(a['fw']);
                    const mnemonic = strArg(a['mnemonic']);
                    const label = strArg(a['label']);
                    r = await prepare({
                        ...(model !== undefined ? { model } : {}),
                        ...(fw !== undefined ? { fw } : {}),
                        ...(mnemonic !== undefined ? { mnemonic } : {}),
                        passphrase: Boolean(a['passphrase']),
                        ...(label !== undefined ? { label } : {}),
                    });
                } finally {
                    held?.release();
                }
            }
        } else if (cmd && cmd in QUICK_CMD) {
            const type = QUICK_CMD[cmd];
            if (!type) return;
            const c = await connect();
            try {
                const times = cmd === 'yes' ? Number(a._[1] || 1) : 1;
                for (let i = 0; i < times; i++) {
                    await sleep(200); // button-request race (trezor-suite#23270)
                    r = await c.request(type);
                }
            } finally {
                c.close();
            }
        } else {
            console.error(
                'usage: node tenv.mjs up [--regtest] | status | prepare [--model --fw --mnemonic] | yes [n] | no | screen | features | stop | down',
            );
            process.exit(1);
        }
        console.log(JSON.stringify(r, null, 1));
    } catch (e) {
        console.error(errorMessage(e));
        process.exit(1);
    }
};

export { PORTS, up, status, down, prepare, controller };

if (import.meta.main) await runCli();
