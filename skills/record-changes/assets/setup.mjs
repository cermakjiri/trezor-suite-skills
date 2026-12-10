// Setup, not recorded: a fresh profile → an onboarded Suite in the state the flows start from.
// Runs once per `rc.sh run`, on both builds. Keep everything that is not the subject of the clip here.
import { connect, onboard, state, waitForDiscovery } from './lib.mjs';

const session = await connect();
const { browser, page } = session;

// Bitcoin mainnet only: the emulator's all-all seed has real history there (legacy account #1: 100+ transactions).
// Regtest instead: networks ['regtest'] with RC_CHAIN=regtest. Testnets fetch no fiat rates.
await onboard(session, { networks: ['btc'] });
await page.getByTestId('@account-menu/btc/legacy/0').waitFor({ timeout: 120_000 });
await waitForDiscovery(page);

console.log(
    'setup done:',
    JSON.stringify(
        await state(page, s => ({
            accounts: s.wallet.accounts.filter(a => a.visible).length,
            networks: s.wallet.settings.enabledNetworks,
        })),
    ),
);
await browser.close();
