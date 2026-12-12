/**
 * emulator-accounts — Node part. Needs run.json `"device": "emulator", "network": "live"` and
 * trezor-user-env up (node rig/tenv.ts up); run.ts wipes and seeds the emulator before every
 * session, so each session starts from the same device state. Wall times include live backend
 * latency (noisy); CPU (taskMs), commits and INP are what to compare. See references/emulator.md.
 */
import type { ScenarioModule } from '../../rig/schemas.ts';

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const numVal = (v: unknown): number => (typeof v === 'number' ? v : 0);
const textVal = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined
        ? String(v)
        : JSON.stringify(v);

interface PickedAccount {
    testid: string;
    index: number;
    symbol: string;
    txs: number;
}
const isPickedAccount = (v: unknown): v is PickedAccount =>
    isRec(v) &&
    typeof v['testid'] === 'string' &&
    typeof v['index'] === 'number' &&
    typeof v['symbol'] === 'string' &&
    typeof v['txs'] === 'number';

const scenario: ScenarioModule = {
    name: 'emulator-accounts',
    description:
        'Real device, real data: discovery of the emulator wallet against live backends, then open accounts with history from the account menu (trusted clicks) and go back to the dashboard.',
    page: 'page.js',
    cfg: { networks: ['btc'], stableMs: 3000, cycle: false },
    k: 8,
    rates: [4, 1],
    warmup: 2,
    route: 'suite-index',
    phases: [
        {
            name: 'open',
            node: async ({ page, ev, it }) => {
                const raw = await ev(`window.__A.pick(${JSON.stringify(it.n)})`);
                if (!isPickedAccount(raw)) throw new Error('window.__A.pick returned an unexpected shape');
                await page.click(`[data-testid="${raw.testid}"]`);

                return ev(`window.__A.accountShown(${JSON.stringify(raw)})`);
            },
        },
        {
            name: 'back',
            node: async ({ page, ev }) => {
                await page.click('[data-testid="@suite/menu/suite-index"]');

                return ev('window.__A.dashboardShown()');
            },
        },
    ],
    headline: [
        { key: 'open.taskMs', label: 'Main-thread CPU, open account', unit: 'ms', dir: 'lower' },
        { key: 'open.commits', label: 'React commits, open account', unit: 'n', dir: 'lower' },
        { key: 'open.inpMs', label: 'INP of the click, open account', unit: 'ms', dir: 'lower' },
        { key: 'open.ms', label: 'Open account until its list is on screen (incl. backend)', unit: 'ms', dir: 'lower' },
        { key: 'back.taskMs', label: 'Main-thread CPU, back', unit: 'ms', dir: 'lower' },
    ],
    check: env =>
        isRec(env.verify) && env.verify['connected'] ? null : 'the emulator is not connected — node rig/tenv.ts status',
    valid: rec => (numVal(rec.phases['open']?.['rows']) > 0 ? true : 'transaction list did not render'),
    line: rec => `rows ${textVal(rec.phases['open']?.['rows'])} inp ${textVal(rec.phases['open']?.['inpMs'])}`,
};

export default scenario;
