// Flow, recorded: the steps a viewer should see, each click through `click()` so the pointer shows it.
// Copy to flow-<flow>.mjs; <flow> names the clip and the dump (<WORK>/out/<pair>-<flow>-before.mp4, …-after.json).
// This example: the transaction list of Bitcoin legacy account #1, pages 1 and 2.
import { aim, click, connect, dump, sleep } from './lib.mjs';

const { browser, page } = await connect();
const GROUPS = '[data-testid^="@wallet/accounts/transaction-list/"][data-testid*="/group/"]';
const ROW = '[data-testid="@wallet/transaction-item"]';

// What is on screen, as data: this is what gets compared between the two builds.
const groups = () =>
    page.evaluate(
        ([groupSelector, rowSelector]) =>
            [...document.querySelectorAll(groupSelector)].map(group => ({
                group: group.dataset.testid.split('transaction-list/')[1],
                header: (group.firstElementChild?.innerText ?? '').replace(/\s+/g, ' ').trim(),
                rows: [...group.querySelectorAll(rowSelector)].map(row => row.innerText.replace(/\s+/g, ' ').trim()),
            })),
        [GROUPS, ROW],
    );
// The start of the first row (kind, time, address): it names the transaction and does not move when a rate loads.
const firstRow = () =>
    page.evaluate(selector => document.querySelector(selector)?.innerText.replace(/\s+/g, ' ').slice(0, 30), ROW);
// Every row shows its fiat value: the page's historic rates are in. Reading earlier would dump a half-loaded page.
const ratesShown = () =>
    page.waitForFunction(selector => {
        const rows = [...document.querySelectorAll(selector)];

        return rows.length > 0 && rows.every(row => row.innerText.includes('$'));
    }, ROW);
// Walk the pointer down the list, so the clip shows the content that the dump holds.
const tour = async () => {
    const all = page.locator(GROUPS);
    const count = await all.count();
    for (let i = 0; i < count; i += 3) {
        await aim(all.nth(i), 900);
        await sleep(500);
    }
};

const out = {};
// Start from a known screen: a flow may run after another one, or again on an app that is already somewhere.
await click(page.getByTestId('@suite/menu/suite-index'));
await click(page.getByTestId('@account-menu/btc/legacy/0'));
// Wait for what the step loads, not for a fixed time.
await ratesShown();
out['page 1'] = await groups();
await tour();

const previous = await firstRow();
await click(page.getByTestId('@wallet/accounts/pagination/2'));
// The page changed once its first row is another transaction.
await page.waitForFunction(
    ([selector, was]) => document.querySelector(selector)?.innerText.replace(/\s+/g, ' ').slice(0, 30) !== was,
    [ROW, previous],
);
await ratesShown();
out['page 2'] = await groups();
await tour();

// Mask what differs between any two runs before dumping, for example:
//   text.replace(/Confirmed \d+x/, 'Confirmed <n>x')
console.log('dump:', dump(out));
for (const [step, value] of Object.entries(out))
    console.log(`${step}: ${value.length} groups, ${value.reduce((sum, g) => sum + g.rows.length, 0)} rows`);
await browser.close();
