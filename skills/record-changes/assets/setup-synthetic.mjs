// Setup, not recorded, no device: run with RC_DEVICE=none (the app is kept off the bridge). A fresh profile seeded
// with a named state of suite-states (RC_STATE, default remembered-evm-wallet: a remembered Trezor and its accounts),
// through Suite's automation tools (`suite.seed`), then Home. The same states the e2e tests and suite-states use; the
// states are read from the checkout that has suite/e2e/support/states (SUITE_STATES_CHECKOUT, else this checkout).
// Use it when the change is Suite's own rendering or state and the device adds nothing, or when other sessions keep
// taking the shared emulator. The account backend stays live: a public address loads its real history, and an
// account sync can overwrite what a flow sets, so flows re-apply their inputs with `hold()` (lib.mjs) before reading.
import {
    APP,
    TARGET,
    connect,
    enableAutomationTools,
    pinExperimentVariant,
    seedNamed,
    sleep,
    state,
    suiteTool,
} from './lib.mjs';

const { browser, context, page } = await connect();
// web: the tools' gate before the app loads; desktop: rc.sh launched the app with --automation-tools
if (TARGET === 'web') {
    await enableAutomationTools(context);
    await page.goto(APP);
}

const build = await suiteTool(page, 'suite.build');
for (let i = 0; i < 150 && !(await suiteTool(page, 'suite.ready')).ready; i++) await sleep(200);

// the states: SUITE_STATES_CHECKOUT, the build's clone (run's working directory), then the checkout rc.sh runs in
const seeded = await seedNamed(page, process.env.RC_STATE || 'remembered-evm-wallet', {
    clone: process.cwd(),
    repo: process.env.RC_WT,
});

// Home is an A/B experiment keyed by the random instance id: pin it so both builds show the same Home.
// Only the asset-first variant (B) links to the asset detail page.
const home = await pinExperimentVariant(page, 'da21537c-d393-4292-9908-cba1eabdb651', 'B');

await suiteTool(page, 'suite.goto', { routeName: 'suite-index' });
await page.getByTestId('@dashboard/index').waitFor({ timeout: 60_000 });

console.log(
    'setup done:',
    JSON.stringify({
        build,
        state: seeded.name,
        accounts: await state(page, s => s.wallet.accounts.map(a => `${a.symbol}/${a.accountType}/${a.index}`)),
        home: home.inclusion,
    }),
);
await browser.close();
