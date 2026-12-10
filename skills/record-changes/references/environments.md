# Environments for a recording

What each backend choice needs on this Mac, and the traps met while recording Suite flows. Read the
section for the environment you picked.

## Contents

- The device (trezor-user-env)
- Bitcoin mainnet with the all-all seed
- Regtest (web and desktop)
- Electrum on regtest (desktop only)
- Synthetic state
- The web app
- The desktop app
- Recording
- Traps, by symptom

## The device (trezor-user-env)

`rc.sh env up` starts the machine's one trezor-user-env container, `suite-tenv`, the same one every suite
skill starts, with the emulator view (6080), the websocket API (9001), the bridge (21328) and the regtest
ports (19121, 19021, 18021) published. macOS has no host networking, and a port cannot be added to a
running container, which is why the regtest ports are published even when no chain is used. The image is
the one `docker/docker-compose.suite-ci-e2e.yml` pins when it is pulled, else the newest local one with a
warning; `rc.sh env up --pull` fetches the pin (~5.5 GB). It starts Docker Desktop when Docker is not
running. If another container already serves 9001 (another session's, the QA harness's, a manual one),
the rig reuses it. If that one has no regtest ports, a regtest run uses the chain another container
serves on 19121 (trezor-user-env's own compose runs one, `trezor-user-env-regtest`), but it never resets
a chain these skills did not start, so a run that needs a fresh chain stops and says so. Then, when no
other session is using `suite-tenv`, `rc.sh env down` and `rc.sh env up` give it a chain of its own; a
container someone else started is theirs to stop; otherwise wait or pick mainnet.

There is only one emulator on the machine at a time, because Suite (web and desktop) always talks to
the bridge on `127.0.0.1:21328`. `run` reuses whichever one is up and starts one when none is. With a
device or a chain it holds the emulator lease (`/private/tmp/claude/tenv-emulator.lock`, shared with
`tenv.sh device`, suite-perf-ab and suite-bundle-ab) until `rc.sh quit`, so other sessions of these
skills wait instead of wiping it; `env down` refuses while another session holds it (`--force`
overrides). When `run` still warns that another app is on the bridge, both share the device. A Playwright "Chrome
for Testing" there is another session's e2e run, and a `Claude` process is another session's
trezor-emulator MCP. A wipe by either side shows in the other's app as "Acquire error Initialize
failed" and the switch-device screen. `RC_DEVICE_KEEP=1` skips this run's wipe and re-seed.

`rc.sh run` wipes the emulator and loads the all-all seed (no PIN, no passphrase) before every run:
`RC_DEVICE` picks the model (default `T2T1`, which needs no THP pairing and no authenticity check).
Confirm on the device from a flow with `pressYes()`; any other command goes through `tenv({ type:
… })`.

The first pull of the tenv, regtest and electrs images took about 25 minutes (plus the one-time
native electrs build on arm64). Start `env up` early.

## Bitcoin mainnet with the all-all seed

The default. The seed is public, so its accounts hold real history: Bitcoin legacy account #1 has
over a hundred transactions across five pages, which is what a list, pagination, search or fiat-rate
flow needs. Enable only the coins the flow uses (`onboard(session, { networks: ['btc'] })`):
discovery of every default coin takes minutes and adds noise.

Because the seed is shared and the chain is live:

- never send from it in a flow (nothing to spend anyway), and never write labels;
- a new incoming transaction can appear between the two runs: the dumps then differ in a new first
  row. Record both again; if it keeps happening, dump a page other than the first;
- mask the confirmation count, "today" values and percent changes in transaction details.

## Regtest (web and desktop)

`RC_CHAIN=regtest` recreates `ghcr.io/trezor/trezor-user-env-regtest` in the tenv container's
network namespace before the run and waits for blockbook's `"inSync":true`. Suite reaches blockbook
on `http://localhost:19121` (its default regtest backend). Setup: `onboard(session, { networks:
['regtest'] })`.

Fund and mine through tenv, from the setup or the flow:

```js
tenv({ type: 'regtest-send-to-address', address, btc_amount: 1 }); // sends and mines
tenv({ type: 'regtest-mine-blocks', block_amount: 1 });
```

A fresh chain per run is what makes two runs comparable: the same addresses receive the same
amounts at the same heights. Regtest has no fiat rates.

## Electrum on regtest (desktop only)

`RC_CHAIN=electrs` recreates an electrs regtest container (its own bitcoind) on
`127.0.0.1:50001`. `ghcr.io/trezor/electrs:latest` is published for amd64 only, so on an arm64
Docker host `rc.sh` builds the same image natively from `assets/electrs/` once
(`rc-electrs-native:v0.9.7`, about 6 minutes) instead of running it emulated.
`RC_ELECTRS_IMAGE` overrides the image. In the flow or the setup, switch the backend in the UI: Settings → Coins →
enable testnets → Regtest → advanced settings → custom Electrum server `127.0.0.1:50001:t`
(`debugMenu: true` in `onboard` helps on desktop).

`rc.sh env electrs-fund <bcrt1…> <btc>` sends an unconfirmed payment from the container's wallet,
`rc.sh env electrs-mine` mines one block. Suite shows the pending transaction about ten seconds
later. Call them from a flow with the `rc` helper of `flows/lib.mjs`: `rc('env', 'electrs-fund',
address, '0.5')`, `rc('env', 'electrs-mine')`.

## Synthetic state

For a render-only change whose state the all-all seed does not have. Ask the user first (SKILL.md,
step 3). Everything goes through `dispatch()` / `page.route` from the flow, the same on both builds.
These are the recipes proven on PR 36002 (the SegmentedBar on the Earn page and on the asset detail
page):

- **A wallet without a device**: `RC_DEVICE=none` with `flows/setup-synthetic.mjs` (copied by
  `init`). It turns on Suite's automation tools (`enableAutomationTools(context)` before the load:
  `window.automationTools = true`) and seeds a remembered Trezor and one Ethereum account with
  `suiteTool(page, 'suite.seed', { storage, selectedDevice })`. Then it pins Home and opens it with
  `suite.goto`. No emulator, no bridge, no onboarding: another session wiping the shared emulator
  cannot reach the run. The tools ship in every build but codesigned releases, on develop since
  2026-11-28 (trezor-suite `docs/tests/automation-tools.md`). An older revision has no `suite`
  group, and `suiteTool` says so. `rc.sh run` still takes the heavy-work lock to serve the build.
- **The backend stays live for a seeded account.** Replacing methods on the connect object
  (`suite.services({ name: 'connect' })` is the same object as `window.TrezorConnect`) did not stop
  Suite's account sync: the all-all address loaded its real history and nonce, and an
  `updateAccount` reset the faked balance and dropped the staking position. Use `hold({ check,
  apply })` around every step's inputs, and read nothing before it returns.

- **Fixed fiat rate**: `@common/wallet-core/fiat-rates/updateFiatRates/fulfilled` with `payload:
  [{ status: 'fulfilled', value: { rate, lastTickerTimestamp: <unix s> } }]` and `meta: { arg: {
  tickers: [{ symbol: 'eth' }] /* or { symbol, tokenAddress } */, baseCurrencyCode: 'usd', rateType:
  'current', fetchAttemptTimestamp: Date.now() }, requestId, requestStatus: 'fulfilled' }`. It holds
  for about 10 minutes before a refetch.
- **Staking position**: `@suite-common/earn-staking/staking/positions/positionsSynced` with
  `{ accountKey, positions: [{ productId: 'eth:eth:everstake:pooled', status: 'active', lockup:
  'locked', balances: { staked, pending, unstaking, withdrawable, rewards } /* wei strings */,
  activations: [], unlocks: [], targets: [], operations: ['stake'], pendingTransactions: [],
  warnings: [], details: null, revalidateAt: null }] }`. Any `updateAccount`, `createAccount`,
  transaction change or `productsRegistered` re-syncs positions from the account and drops the fake,
  so dispatch it last.
- **Spendable balance**: `@common/wallet-core/accounts/updateAccount` with `{ account: { ...account,
  formattedBalance: '1' } }`. Sync compares `balance`, not `formattedBalance`, yet a real update can
  still reset it, so re-apply it before each step.
- **Token** (a yield vault share): `@common/wallet-core/accounts/addAccountTokens` with
  `{ accountKey, tokens: [{ type: 'ERC20', standard: 'ERC20', contract, symbol, name, decimals,
  balance /* formatted units */, transfers: 1 }] }`.
- **Earn API from localhost**: `dev-earn.suite.sldev.cz` answers no `localhost` origin (status 0),
  so staking rates show "Not available" and the yields list is empty. Serve the list from the repo
  mock: strip the `import` lines from `suite/e2e/support/mocks/yieldMock.ts` up to the `YieldMock`
  class, print `YIELD_VAULTS_RESPONSE` with `node`, save it as JSON, then in the flow add
  `page.route(/\/yieldxyz\/v2\/yields/, r => r.fulfill({ json }))` (and merkl rewards → `[]`).
  Routes live as long as the flow's CDP connection, so set them in the flow, before the page that
  fetches.
- **A/B experiments**: dispatch `@message-system/setExperimentsInclusionOverride` with `{ id,
  inclusion }` in setup, or call `pinExperimentVariant(page, id, variant)`. It waits for the
  message system's config (it arrives after boot on a fresh profile), reads the experiment's
  `groups` from `messageSystem.config.experiments` and picks the start of the variant's range. The
  asset-first Home (`da21537c-d393-4292-9908-cba1eabdb651`, variant B) is the only path from Home to
  the asset detail page; click the row `@dashboard/home-asset-item/eth/coin`, not
  `@dashboard/home-asset` (the whole Home panel). Variant A's dashboard rows open the account
  instead.

## The web app

`rc.sh run … web …` serves the kept production build with the repo's production security headers on
`http://localhost:8000` and opens a fresh Chrome profile on CDP 9222.

- The page must stay on `http://localhost`: the bridge admits only localhost and trezor.io origins.
- `RC_CSP=deployed` (the default) adds `'unsafe-eval'` as on suite.trezor.io. Without it WebAssembly
  fails (Cardano compose, Evolu's SQLite).
- `window.store` exists only when `window.Playwright = true` is set before load; `connect()` adds
  that init script on every connection, so a flow that reloads the page keeps the store.
- Another session's preview may hold port 8000: `PERF_WEB_PORT=8001` on every command of the run.

## The desktop app

`rc.sh run … desktop …` launches Electron with a fresh profile on the kept `build` + `dist`.

- Start order matters and the rig keeps it: emulator and bridge first, then the app. A desktop app
  launched first starts its own bridge on 21328 and never sees the emulator.
- A session worktree can lack the Electron binary (an install with `--mode=skip-build`). Restore it
  from the cache: `ditto -x -k ~/Library/Caches/electron/<hash>/electron-v<version>-darwin-arm64.zip
  node_modules/electron/dist`, then write `Electron.app/Contents/MacOS/Electron` into
  `node_modules/electron/path.txt`. `rc.sh init` notes when it is missing.
- Port 9222 has a lease (`/private/tmp/claude/cdp-9222.lock`) that the app launchers of every suite
  skill hold while their app is up: `run` waits for another session's app there. If 9222 answers and
  nobody holds the lease, it is usually the user's dev app: ask them to free it.

## Recording

- Chrome records mp4 natively; Electron has no recorder, so frames are streamed and encoded by a
  small Swift tool (compiled once per `WORK`). Both end as `<WORK>/out/<flow>-<variant>.mp4`.
- The recorder injects the pointer overlay: a dot that follows the mouse, a ripple on each click, a
  badge for Enter/Esc/arrows, an outline on the focused input, and `window.__aim(el, ms)`.
- A window behind other windows stops painting on macOS and the clip freezes: keep the app window
  uncovered while recording.
- This Mac has no ffmpeg. To look inside a clip, open it in a `<video>` in Chrome.
- `RC_SECONDS` caps a clip (default 300, at most 600). A flow that runs longer loses its end: split
  it.
- A clip's name is `<pair>-<flow>-<before|after>`, at most 48 characters of lowercase letters,
  digits and dashes; `rc.sh run` checks this before it starts the app.

## Traps, by symptom

| Symptom                                                                              | Cause                                                                | Do                                                                                                                |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Settings crashes to the error screen                                                 | language set to `en`                                                 | `en-US` (what `onboard` sets)                                                                                     |
| `change-networks` has no effect                                                      | payload was a bare array                                             | `{ enabledNetworks, supportedNetworks }`                                                                          |
| `s.wallet.discovery.map is not a function`                                           | discovery state is an object keyed by device state                   | `Object.values(…)`, or `waitForDiscovery`                                                                         |
| "This Trezor is being used by another app"                                           | another session's Chrome polls the same bridge                       | wait for it or ask; `lsof -nP -iTCP:21328` names it (sandbox off)                                                 |
| "Cardano derivation is not enabled for this session"                                 | Cardano enabled after the device session began                       | enable networks in setup, before the device is used                                                               |
| The add-account dialog blocks the next click                                         | it returns to the network list after adding                          | close it                                                                                                          |
| A click does nothing, the next step times out                                        | the target was covered by a toast or a modal                         | wait for it to go, or close it, inside the flow                                                                   |
| The first row differs between the dumps                                              | a new mainnet transaction, or a row that had not loaded              | record both again; wait on the row count                                                                          |
| `set -m` "can't change option"                                                       | launcher run under zsh                                               | keep launchers inside `rc.sh` (bash)                                                                              |
| An `echo "=====…"` fails in the tool's shell                                         | zsh `=command` expansion                                             | quote it                                                                                                          |
| A regtest command prompts for approval                                               | raw docker in the command                                            | only `rc.sh env …` and `tenv()`                                                                                   |
| `run` fails at once: `the app exited before it came up: … :8000 already answers`     | another session's server on the port                                 | `PERF_WEB_PORT=8003` (or the next free one) on every command of the run                                           |
| `run` fails after 30 min: `the app did not come up: TIMEOUT …; lock: <holder>`       | another session holds the heavy-work lock                            | wait and run again; `run` stops its queued server, so nothing takes the port later                                |
| Setup stops at onboarding, the device asks to pair or "is being used by another app" | another session's app or emulator tool on the bridge                 | wait, or go device-free: `RC_DEVICE=none` with `setup-synthetic.mjs`                                              |
| `pair` fails: `Command not found: webpack`                                           | the checkout's install predates a workspace the revision has         | build from a worktree whose `yarn.lock` matches; clonefile its `node_modules` from a sibling on the same lockfile |
| `pair` fails: `Can't resolve '../files/config.v1'`, `app-assets/files/guide`         | generated, gitignored assets missing in a fresh worktree             | copy them from a sibling checkout (SKILL.md step 1)                                                               |
| Home looks different between runs or builds                                          | the asset-first Home A/B experiment, keyed by the random instance id | pin it in setup (Synthetic state)                                                                                 |
| The app jumps to the switch-device screen mid-flow                                   | another session wiped the shared emulator                            | check the `run` warning; record again                                                                             |
