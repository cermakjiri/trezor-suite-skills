/**
 * device-flows — Node part. A Trezor emulator (trezor-user-env) is connected through the bridge;
 * run.ts wipes and seeds it before every session. One iteration is what a user does with the
 * device in hand, on the regtest wallet of the "all" seed (local chain, the same for every session):
 *
 *   open the account → Receive → show the address on the Trezor → confirm it there →
 *   Send → fill in address and amount → Review → confirm on the Trezor until the transaction is
 *   signed → close the review WITHOUT sending → dashboard → eject the wallet → add it again and
 *   wait until it is synced.
 *
 * Nothing is broadcast: the signed transaction is discarded, so the chain never changes.
 * Presses on the emulator go through the controller, 300 ms after Suite shows the prompt (a press
 * sent sooner can be lost, trezor-suite#23270); that wait is the same on both sides.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ScenarioModule } from '../../rig/schemas.ts';

interface TenvController {
    send: (type: string, params?: Record<string, unknown>) => Promise<unknown>;
    close: () => void;
}
interface TenvModule {
    controller: () => Promise<TenvController>;
}
const isTenvModule = (v: unknown): v is TenvModule =>
    typeof v === 'object' && v !== null && 'controller' in v && typeof v.controller === 'function';

let tenvCached: TenvModule | null = null;
const loadTenv = async (): Promise<TenvModule> => {
    if (tenvCached) return tenvCached;
    const candidates = [
        path.resolve(import.meta.dirname, '../../rig/tenv.ts'),
        path.join(os.homedir(), '.claude/skills/suite-perf-ab/rig/tenv.ts'),
        path.join(os.homedir(), '.copilot/skills/suite-perf-ab/rig/tenv.ts'),
    ];
    const target = candidates.find(p => fs.existsSync(p)) ?? candidates[1] ?? candidates[0];
    if (!target) throw new Error('unable to locate suite-perf-ab/rig/tenv.ts');
    const mod: unknown = await import(pathToFileURL(target).href);
    if (!isTenvModule(mod)) throw new Error(`${target} does not export controller()`);
    tenvCached = mod;

    return mod;
};

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const T = (id: string): string => `[data-testid="${id}"]`;
const PRESS_DELAY = 300;
// an address of the regtest node's own wallet: outside the Trezor wallet
const RECIPIENT = 'bcrt1qh6k8mrhw6qmky4pvu75ctz8hzutrgnd53pk5lv';

/** One press of "yes" on the emulator; returns how long the controller took to answer. */
const pressYes = async (): Promise<number> => {
    await sleep(PRESS_DELAY);
    const tenv = await loadTenv();
    const t = performance.now();
    const c = await tenv.controller();
    try {
        await c.send('emulator-press-yes');
    } finally {
        c.close();
    }

    return performance.now() - t;
};
const round = (n: number): number => Math.round(n * 10) / 10;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const numVal = (v: unknown): number => (typeof v === 'number' ? v : 0);
const textVal = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined
        ? String(v)
        : JSON.stringify(v);

interface PromptOrSigned {
    signed: number | boolean;
    requests: number;
}
const isPromptOrSigned = (v: unknown): v is PromptOrSigned =>
    isRec(v) &&
    (typeof v['signed'] === 'number' || typeof v['signed'] === 'boolean') &&
    typeof v['requests'] === 'number';

const scenario: ScenarioModule = {
    name: 'device-flows',
    description:
        'With a Trezor emulator connected, on a local regtest wallet: show and confirm a receive address, fill in a payment and confirm it on the device until it is signed (never sent), eject the wallet and sync it again.',
    page: 'page.js',
    cfg: { networks: ['regtest'], symbol: 'regtest', stableMs: 3000 },
    k: 4,
    rates: [4, 1],
    warmup: 1,
    route: 'suite-index',
    phases: [
        {
            name: 'account',
            node: async ({ page, ev, cfg }) => {
                const sym = typeof cfg['symbol'] === 'string' && cfg['symbol'] ? cfg['symbol'] : 'regtest';
                await page.click(T(`@account-menu/${sym}/normal/0`));

                return ev('window.__A.accountShown(0)');
            },
        },
        {
            name: 'receive',
            node: async ({ page, ev }) => {
                await page.click(T('@wallet/menu/wallet-receive'));

                return ev('window.__A.receiveShown()');
            },
        },
        {
            // click "Show full address" (June) / "Verify on Trezor" (26.12) until Suite shows the device prompt
            name: 'reveal',
            node: async ({ page, ev }) => {
                await page.click(
                    `${T('@wallet/receive/reveal-address-button')}, ${T('@wallet/receive/verify-address-button')}`,
                );

                return ev('window.__A.devicePrompt(0)');
            },
        },
        {
            // press on the Trezor until Suite shows the address as confirmed
            name: 'confirmAddr',
            node: async ({ ev }) => {
                const pressMs = await pressYes();
                const t = performance.now();
                const r = await ev('window.__A.addressConfirmed()');

                return { ...(isRec(r) ? r : {}), pressMs: round(pressMs), afterPressMs: round(performance.now() - t) };
            },
        },
        {
            // back to the account page: June has a dialog to close first; where Receive is a subpage without the Send button, its back arrow
            name: 'leave',
            node: async ({ page, ev }) => {
                const out = { dialog: 0, back: 0 };
                if (await page.$(T('@modal/close-button'))) {
                    await page.click(T('@modal/close-button'));
                    await ev('window.__A.dialogClosed()');
                    out.dialog = 1;
                }
                if (!(await page.$(T('@wallet/menu/wallet-send')))) {
                    await page.click(T('@account-subpage/back'));
                    await ev('window.__A.accountShown(0, false)');
                    out.back = 1;
                }

                return out;
            },
        },
        {
            name: 'send',
            node: async ({ page, ev }) => {
                await page.click(T('@wallet/menu/wallet-send'));

                return ev('window.__A.sendShown()');
            },
        },
        {
            // paste the address, type the amount, wait until the transaction is composed
            name: 'fill',
            node: async ({ page, ev, it }) => {
                const amount = `0.0${1000 + (it.n % 9000)}`;
                await page.fill(T('outputs.0.address'), RECIPIENT);
                await page.click(T('outputs.0.amount'));
                await page.keyboard.press('ControlOrMeta+a');
                await page.keyboard.type(amount, { delay: 40 });

                return ev(`window.__A.filled(${JSON.stringify(amount)})`);
            },
        },
        {
            // "Review & send" until Suite shows the first device prompt
            name: 'review',
            node: async ({ page, ev }) => {
                await page.click(T('@send/review-button'));

                return ev('window.__A.devicePrompt(0)');
            },
        },
        {
            // confirm every prompt on the Trezor until Suite holds the signed transaction
            name: 'sign',
            node: async ({ ev }) => {
                const t0 = performance.now();
                let handled = 0;
                let presses = 0;
                let pressMs = 0;
                for (;;) {
                    const raw = await ev(`window.__A.nextPromptOrSigned(${JSON.stringify(handled)})`);
                    if (!isPromptOrSigned(raw))
                        throw new Error('window.__A.nextPromptOrSigned returned an unexpected shape');
                    // restMs: the phase without the fixed waits and the controller calls (Suite and the device at work)
                    if (raw.signed)
                        return {
                            signed: 1,
                            presses,
                            pressMs: round(pressMs),
                            restMs: round(performance.now() - t0 - pressMs - presses * PRESS_DELAY),
                        };
                    if (presses >= 10) throw new Error(`still not signed after ${presses} presses`);
                    handled = raw.requests;
                    pressMs += await pressYes();
                    presses += 1;
                }
            },
        },
        {
            // close the review: the signed transaction is discarded, nothing is sent
            name: 'cancel',
            node: async ({ page, ev }) => {
                await page.click(T('@confirm-on-device/close-button'));

                return ev('window.__A.reviewClosed()');
            },
        },
        {
            name: 'back',
            node: async ({ page, ev }) => {
                await page.click(T('@suite/menu/suite-index'));

                return ev('window.__A.dashboardShown()');
            },
        },
        {
            // device switcher → eject the wallet → confirm
            name: 'eject',
            node: async ({ page, ev }) => {
                await page.click(T('@menu/switch-device'));
                await ev('window.__A.switcherShown()');
                await page.hover(T('@switch-device/wallet-on-index/0'));
                await page.click(T('@switch-device/wallet-on-index/0/eject-button'));
                await page.click(T('@switch-device/eject'));

                return ev('window.__A.ejected()');
            },
        },
        {
            // add the wallet again: authorize, find and load every account
            name: 'sync',
            node: async ({ page, ev }) => {
                await page.click(T('@switch-device/add-wallet-button'));

                return ev('window.__A.synced()');
            },
        },
    ],
    idleCorrect: ['confirmAddr', 'sign', 'sync'],
    headline: [
        { key: 'reveal.ms', label: 'Show the address: click until the Trezor asks', unit: 'ms', dir: 'lower' },
        {
            key: 'confirmAddr.afterPressMs',
            label: 'Address confirmed on the Trezor until Suite shows it',
            unit: 'ms',
            dir: 'lower',
        },
        { key: 'fill.taskMs', label: 'Fill in a payment, main-thread CPU', unit: 'ms', dir: 'lower' },
        { key: 'review.ms', label: 'Review & send: click until the Trezor asks', unit: 'ms', dir: 'lower' },
        { key: 'sign.ms', label: 'Confirm on the Trezor until signed', unit: 'ms', dir: 'lower' },
        { key: 'sign.taskMs', label: 'Confirm on the Trezor until signed, main-thread CPU', unit: 'ms', dir: 'lower' },
        { key: 'sync.ms', label: 'Add the wallet until it is synced', unit: 'ms', dir: 'lower' },
        { key: 'sync.taskMs', label: 'Add the wallet until it is synced, main-thread CPU', unit: 'ms', dir: 'lower' },
    ],
    check: env =>
        isRec(env.verify) && env.verify['connected'] ? null : 'the emulator is not connected — node rig/tenv.ts status',
    valid: rec => {
        if (!rec.phases['sign']?.['signed']) return 'the transaction was not signed';
        if (!(numVal(rec.phases['sync']?.['accounts']) > 0)) return 'the wallet did not sync';

        return true;
    },
    line: rec =>
        `presses ${textVal(rec.phases['sign']?.['presses'])} sync ${textVal(rec.phases['sync']?.['accounts'])} acc`,
};

export default scenario;
