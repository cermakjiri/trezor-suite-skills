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
import {
    PORTS,
    connect,
    controller,
    down as downShared,
    prepare,
    profileOf,
    status as statusShared,
    up as upShared,
} from '../../../shared/tenv.ts';
import { acquire, busyWith } from '../../../shared/lock.ts';
import { parseArgs, repoRoot, log, sleep } from './lib.mjs';

const PROFILE = profileOf('perf-ab');

const status = () => statusShared(PROFILE);
const up = async ({ regtest = false, repo, pull = false }) => {
    await upShared({ profile: PROFILE, repo, regtest, pull, log, controllerTimeoutMs: 90000 });

    return status();
};
const down = ({ force = false } = {}) => {
    downShared({ profile: PROFILE, force, log });

    return status();
};

export { PORTS, up, status, down, prepare, controller };

if (import.meta.main) {
    const a = parseArgs();
    const cmd = a._[0];
    (async () => {
        let r;
        if (cmd === 'up') r = await up({ regtest: !!a.regtest, repo: repoRoot(a.repo), pull: !!a.pull });
        else if (cmd === 'status') r = await status();
        else if (cmd === 'down' || cmd === 'prepare') {
            // the emulator is shared by every run on this machine: a session or exploration holding it is using it
            const user = busyWith('emulator');
            if (user && !a.force) {
                console.error(
                    `the emulator is in use: ${user} — ${cmd === 'down' ? 'stopping it would break that session' : 'preparing wipes it under that session'} (--force to do it anyway)`,
                );
                process.exit(1);
            }
            if (cmd === 'down') r = down({ force: true });
            else {
                const held = a.force
                    ? null
                    : await acquire('emulator', { kind: 'tenv prepare', label: 'tenv.mjs prepare' });
                try {
                    r = await prepare({
                        model: a.model,
                        fw: a.fw,
                        mnemonic: a.mnemonic,
                        passphrase: !!a.passphrase,
                        label: a.label,
                    });
                } finally {
                    held?.release();
                }
            }
        } else if (['yes', 'no', 'screen', 'features', 'stop'].includes(cmd)) {
            const c = await connect();
            const type = {
                yes: 'emulator-press-yes',
                no: 'emulator-press-no',
                screen: 'emulator-get-screen-content',
                features: 'emulator-get-features',
                stop: 'emulator-stop',
            }[cmd];
            const times = cmd === 'yes' ? Number(a._[1] || 1) : 1;
            for (let i = 0; i < times; i++) {
                await sleep(200); // button-request race (trezor-suite#23270)
                r = await c.request(type);
            }
            c.close();
        } else {
            console.error(
                'usage: node tenv.mjs up [--regtest] | status | prepare [--model --fw --mnemonic] | yes [n] | no | screen | features | stop | down',
            );
            process.exit(1);
        }
        console.log(JSON.stringify(r, null, 1));
    })().catch(e => {
        console.error(e.message);
        process.exit(1);
    });
}
