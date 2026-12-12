/**
 * device-live — Node part. A Trezor emulator (trezor-user-env, seed <passphrase>) is connected
 * and Suite talks to the production servers: Bitcoin and Ethereum backends, the trading server and
 * the staking server. One iteration:
 *
 *   Buy → type an amount and wait for the offers → the Ethereum account → its Staking page →
 *   the Earn section → dashboard.
 *
 * The wallet is Ethereum only (26 accounts of the "all" seed): Bitcoin's production backend kept
 * dropping the connection during discovery on the day of the run, for both sides. Every session
 * syncs the wallet once at its start; page.js marks that first sync (postInit.firstSyncMs).
 *
 * Nothing is bought, staked or sent: the walk stops at the offers and at the staking figures.
 * Wall times include the servers' answers (the same servers for both sides, sessions interleaved);
 * main-thread CPU is Suite's own work.
 */
import type { ScenarioModule } from '../../rig/schemas.ts';

const T = (id: string): string => `[data-testid="${id}"]`;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const numVal = (v: unknown): number => (typeof v === 'number' ? v : 0);
const textVal = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined
        ? String(v)
        : JSON.stringify(v);

const scenario: ScenarioModule = {
    name: 'device-live',
    description:
        'With a Trezor emulator connected and the production servers: offers for a purchase, the staking page of an Ethereum account, the Earn section, after the first sync of an Ethereum wallet at session start.',
    page: 'page.js',
    cfg: { networks: ['eth'], symbol: 'eth', stableMs: 3000 },
    k: 4,
    rates: [4, 1],
    warmup: 1,
    route: 'suite-index',
    phases: [
        {
            name: 'buy',
            node: async ({ page, ev }) => {
                await page.click(T('@wallet/menu/wallet-trading-buy'));

                return ev('window.__A.buyShown()');
            },
        },
        {
            // A different amount every iteration, so the offers are requested, not reused. The user
            // looks at the form for a second first: 26.12 wipes an amount typed in the first ~0.3 s
            // after the form opens (seen in the trial runs; June keeps it). afterTypedMs is the time
            // from the last keystroke until the offers are on screen.
            name: 'quote',
            node: async ({ page, ev, it }) => {
                const amount = String(150 + (it.n % 800));
                const input = T('@trading/form/fiat-input');
                await page.waitForTimeout(1000);
                await page.click(input);
                // an amount left from before is deleted key by key; the empty form's "0" is replaced by typing
                const left = await page.inputValue(input);
                if (left !== '' && left !== '0') {
                    await page.keyboard.press('End');
                    for (let i = 0; i < left.length; i++) await page.keyboard.press('Backspace');
                }
                await page.keyboard.type(amount, { delay: 40 });
                const t = performance.now();
                const r = await ev(`window.__A.quotesShown(${JSON.stringify(amount)})`);

                return { ...(isRec(r) ? r : {}), afterTypedMs: Math.round((performance.now() - t) * 10) / 10 };
            },
        },
        {
            name: 'eth',
            node: async ({ page, ev }) => {
                // 46 accounts: the Ethereum ones are below the fold, and 26.12 renders only the rows in view — scroll the list like a user
                const item = T('@account-menu/eth/normal/0');
                let scrolls = 0;
                while (!(await page.$(item)) && scrolls < 40) {
                    await page.mouse.move(140, 520);
                    await page.mouse.wheel(0, 400);
                    await page.waitForTimeout(60);
                    scrolls += 1;
                }
                await page.click(item);
                const r = await ev('window.__A.ethShown()');

                return { ...(isRec(r) ? r : {}), scrolls };
            },
        },
        {
            name: 'staking',
            node: async ({ page, ev }) => {
                await page.click(T('@wallet/menu/staking'));

                return ev('window.__A.stakingShown()');
            },
        },
        {
            name: 'earn',
            node: async ({ page, ev }) => {
                await page.click(T('@suite/menu/suite-earn'));

                return ev('window.__A.earnShown()');
            },
        },
        {
            name: 'back',
            node: async ({ page, ev }) => {
                await page.click(T('@suite/menu/suite-index'));

                return ev('window.__A.dashboardShown()');
            },
        },
    ],
    idleCorrect: ['quote', 'staking', 'earn'],
    headline: [
        { key: 'buy.ms', label: 'Open Buy until the form is ready', unit: 'ms', dir: 'lower' },
        { key: 'quote.afterTypedMs', label: 'Amount typed until the offers are shown', unit: 'ms', dir: 'lower' },
        { key: 'quote.taskMs', label: 'Offers, main-thread CPU', unit: 'ms', dir: 'lower' },
        { key: 'staking.ms', label: 'Open Staking of an Ethereum account', unit: 'ms', dir: 'lower' },
        { key: 'earn.ms', label: 'Open Earn', unit: 'ms', dir: 'lower' },
    ],
    check: env =>
        isRec(env.verify) && env.verify['connected'] ? null : 'the emulator is not connected — node rig/tenv.ts status',
    valid: rec => {
        if (!(numVal(rec.phases['quote']?.['quotes']) > 0)) return 'no offers arrived';
        if (!(numVal(rec.phases['earn']?.['rate']) > 0)) return 'the staking rates did not load';

        return true;
    },
    line: rec => `quotes ${textVal(rec.phases['quote']?.['quotes'])} rate ${textVal(rec.phases['earn']?.['rate'])}`,
};

export default scenario;
