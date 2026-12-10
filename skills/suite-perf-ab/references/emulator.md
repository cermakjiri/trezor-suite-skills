# Real device and real data: trezor-user-env

`"device": "emulator"` makes every session use a Trezor emulator through the bridge, Suite's real
connect → authorize → discovery flow, and (with `"network": "live"`) the production backends.
SKILL.md step 2 says when it is the better device, and when synthetic plus one emulator pass is
enough. It is slower (discovery per session) and noisier (backend latency): compare CPU
(`taskMs`), counts and INP rather than wall times.
Verified 2026-10-13 on web and desktop with the `<passphrase>` seed: Suite acquired the emulated
T3T1 (firmware 2.12.5), discovery completed in 5-8 s with 20 BTC accounts and real history.

## Setup (outside the sandbox)

```bash
open -g -a Docker                                # Docker Desktop, if it is not running (-g: in the background)
node <skill>/rig/tenv.mjs up                     # container suite-tenv (every suite skill's), ports one by one
node <skill>/rig/tenv.mjs status                 # what answers: controller 9001, dashboard 9002, MCP 9003, bridge 21328
node <skill>/rig/tenv.mjs up --regtest           # + regtest blockbook on 19121 (network: none + regtest coins)
node <skill>/rig/tenv.mjs down                   # remove the containers when done
```

- The repo's compose files use `network_mode: host`, which Docker Desktop on macOS does not have;
  the container publishes 21328, 9001, 9002, 9003, 6080, 19121, 19021, 18021. When another container
  already serves a regtest chain on those (trezor-user-env's own compose runs `trezor-user-env-regtest`),
  it leaves them to it, and `--regtest` uses that chain as it is.
- Image: the tag `docker/docker-compose.suite-ci-e2e.yml` pins. It is ~5.5 GB and never pulled
  implicitly: when it is missing, `up` uses the newest local `trezor-user-env` image and says so, and
  with no local image it stops (`--pull` or `TENV_PULL=1` fetch the pinned one; `TENV_IMAGE=` overrides). Both
  sides share one emulator, so its version is not part of the comparison.
- Docker Desktop answers `docker info` before its engine works (`docker ps` returns HTTP 500 for a
  while); `up` waits for `docker ps`, because an empty image list from a half-started engine would
  otherwise read as "nothing pulled".
- Another tenv already serving 9001/21328 (the QA harness's `qa-trezor-user-env`, a manual one)
  is reused, not duplicated.
- Docker publishes ports before the container serves them: "port open" proves nothing. The
  controller client retries the WebSocket handshake itself.

## Per session

`run.mjs` calls `tenv.prepare(run.emulator)` before launching: bridge stop → emulator stop →
`emulator-start { model, version, wipe: true }` → `emulator-setup { mnemonic, pin: '',
passphrase_protection, label, needs_backup: false }` → `bridge-start { version: 'node-bridge' }` →
bridge `/status/` with the run's origin. Every session starts from the same device state. Defaults:
`{ "model": "T3T1", "fw": "2-latest", "mnemonic": "mnemonic_all" }` (`mnemonic_12` or literal words
work too; `fw` takes `1-latest` for T1B1).

Web origin: the build is served at `http://suite.localhost/`; the bridge accepts hostnames ending in
`localhost` (and `sldev.cz`, `trezor.io`) — never `127.0.0.1` as an origin. With `network: live`
nothing is host-mapped; analytics and Sentry are still answered locally.

## The scenario side (examples/emulator-accounts)

- Seed settings only: `@storage/load` with `flags.initialRun: false`, analytics answered,
  `walletSettings.enabledNetworks` — devices, accounts and transactions come from the device and
  the backend.
- Turn the device checks off right after the seed: `suiteSettings/toggleFirmwareHashCheck`,
  `…/toggleFirmwareRevisionCheck`, `…/toggleDeviceAuthenticityCheck` with `payload: false`.
  Production builds otherwise block an emulator on the authenticity check (debug keys).
- Ready = Suite ready, `selectedDevice` connected + acquired + `state` set, and discovery done:
  `wallet.discovery` is a map keyed by device whose entries reach `status: 'complete'`.
- Real data varies per account (47 vs 2 transactions on the `all` seed): reopen the same account
  for a stable workload, or cycle with the same order on both sides.

## History load on real data (examples/emulator-history-load)

The real-data counterpart of `examples/history-load`, web only (it dispatches the real
`fetchAllTransactionsForAccountThunk`, which desktop bundles do not export).

- **Remember the device** in `postInit`: `@suite/device/setRememberDevice` with `remember: true`,
  what the UI's toggle dispatches. Only remembered devices persist rows; remembering saves the
  device, its accounts and their first pages, so wait for the target's first-page rows first.
- **One load per session** (`k` 1, warm-up 0): Suite marks a fully loaded account
  (`fetchStatusDetail[key].areAllTransactionsLoaded`, cleared only by `removeAccount`) and pages it
  by 5 next time, and the global fiat-rate map, keyed by the rounded hour, already holds every rate
  the first load fetched. Every session wipes the emulator and starts from a fresh profile, so each
  is a cold first load and the session count is the sample (4 v 4 per CPU rate in its plan.json).
  `valid` drops anything but a first load, such as an iteration the performance-core gate retried.
- **The target** is the account with the most history up to `cfg.maxTxs` on `cfg.networks`;
  `postInit` lists every account's history size. Discovery has loaded page 1, which `fetchAll` skips.
- **The rates row** is compared with what the live map holds at each poll (the page repeats the
  derivation of `selectHistoricRatesByTransactions`): rates can still arrive after the rows are
  written.
- **No paired control**: alternating injected cost needs two loads per session. Take the metric's
  resolution from a synthetic run's control.
- **A discarded attempt costs the session**: the performance-core gate's retry is a reload, which
  `valid` drops, so the session ends with nothing kept (4 v 3 in its pass). Delete its
  `out/<session>.json` and run the pass again (`plan.mjs --only=<pass>`) to fill it.
- Verified 2026-10-14 (PR #33465): with BTC and ETH enabled the `all` seed discovers 35 accounts in
  ~5.5 s; the largest histories are BTC `legacy/0` 108 transactions (5 pages), ETH `normal/0` 96,
  BTC `legacy/1` 51 and `normal/0` 47, with 4 global rate keys. A session takes ~35 s. Idle CPU at
  4x is ~125 ms/s (live background traffic), so read drain CPU idle-corrected (`taskCorrMs`).

## Flows with the device in hand (examples/device-flows)

Receive (show and confirm an address), send up to the signed transaction, eject the wallet and
sync it again — on web and desktop, verified 2026-12-03 on a June 2026 build and on 26.12
(T3T1, firmware 2.13.1).

- **Regtest, not mainnet**: `cfg.networks: ['regtest']` with `network: none`. Discovery uses
  `wallet.settings.enabledNetworks` as given, so regtest syncs in a release build without debug
  mode; its backend is the blockbook of `trezor-user-env-regtest` on `localhost:19121`. Fund the
  wallet once through the controller (`regtest-send-to-address { btc_amount, address }`, one
  confirmed transaction per call): read the addresses from `wallet.accounts[].addresses.unused` of
  a first exploration session. The chain is then the same for every session. For the `all` seed
  the lists are in `examples/device-flows/regtest-accounts-0.json` and `-1.json` (the second
  account shows once the first has a transaction): `node fund.mjs regtest-accounts-0.json <plan>`.
- **Never broadcast**: the walk stops at the signed transaction (`wallet.send.serializedTx` set,
  `@modal/send` enabled) and closes the review with `@confirm-on-device/close-button`. Nothing
  changes on the chain, so iterations and sessions stay identical.
- **Presses**: wait for Suite to show the prompt (`@prompts/confirm-on-device` in the DOM and a new
  button request), then 300 ms, then `emulator-press-yes` through the controller. One press takes
  the controller ~520 ms; a Bitcoin payment takes 3 presses. Return the press time from the phase
  (`pressMs`) and the rest (`restMs`), and read `taskMs` for Suite's own work: the wall time of a
  phase with presses is mostly the fixed waits.
- **Button requests** live on `device.selectedDevice.buttonRequests` in older builds and in
  `device.buttonRequestsByPath[device.path]` from autumn 2026.
- **26.12 asks about a Trezor it sees for the first time** ("Have you used this Trezor before?",
  `@onboarding/device-check/checkbox/*`, `@onboarding/complete-onboarding`) even with
  `flags.initialRun: false`: answer it in `isReady()`. June has no such step.
- **Receive differs by version**: June shows the address only with the device prompt
  (`@wallet/receive/reveal-address-button`, a dialog to close after); 26.12 shows it at once and
  checks it on demand (`@wallet/receive/verify-address-button`, the dialog closes itself). Receive
  and Send are subpages without each other's button: go back (`@account-subpage/back`) first.
- **A sync inside the session**: `@menu/switch-device` → hover `@switch-device/wallet-on-index/0`
  → `…/eject-button` → `@switch-device/eject`, then `@switch-device/add-wallet-button` and wait for
  `wallet.discovery[*].status === 'complete'`. The session's own first sync is not in a measured
  window: mark it in page.js (store subscription) and return it from `postInit`.
- **Production servers** (`network: live`): `earn.trezor.io` answers CORS only for
  `http://localhost:8000` among local origins, so staking rates and yield never load at
  `suite.localhost` — set `"webBase": "http://localhost:8000/"` in run.json. With 40+ accounts the
  26.12 account menu renders only the rows in view: scroll it (mouse wheel) before clicking an
  account further down. The Buy form's amount: type into the empty form as is (select-all, or a
  Backspace on its "0", loses the digits in 26.12). On 2026-12-03 Bitcoin's production backend
  dropped the connection during discovery for both builds (accounts come back as `failed:…`
  placeholders, sync takes ~23 s); the run used an Ethereum-only wallet. Keep the load on the
  servers low: one discovery and one quote request per session (k 1).

## Traps

- **Never poll the emulator screen during a device prompt** (`emulator-get-screen-content`, the MCP's
  screenshot): it broke a signing session in the QA harness. Wait on
  `selectedDevice.buttonRequests` in the store instead, and press with `tenv.mjs yes`.
- One emulator serves the whole machine. A session takes the `emulator` lock after the machine
  slot (`references/builds.md`), so emulator runs of several agents take turns, and `open.mjs` holds
  it while an exploration is open. The other skills (record-changes, perf-code-splitting's
  `tenv.sh device`, suite-bundle-ab) hold the same lock while they use the emulator. `tenv.mjs down` and `tenv.mjs prepare` refuse while someone else
  holds it (`--force` overrides).
- After `bridge-stop`, web Connect falls back to WebUSB until a reload: restart the session instead.
- **Docker Desktop quit mid-plan takes every later session with it**: each one waits 90 s for the
  controller and fails ("cannot reach ws://127.0.0.1:9001"), and the plan keeps going (an hour lost
  on 2026-10-14). That one was ⌘Q while Docker Desktop's window had focus: its log
  `~/Library/Containers/com.docker.docker/Data/log/host/electron-ui-console-*.log` says
  "keyboard shortcut used: quitApp". Start it in the background (`open -g`), and when sessions
  start failing in stage `emulator`, check `tenv.mjs status` before anything else.
- Live backends: wall times include network latency and its variance; a backend hiccup shows as
  one slow session. More sessions, CPU metrics, and say so in the caveats.
- Real data is not byte-identical over time (new transactions on a public seed). Run both sides in
  one plan, interleaved (ABBA), never against numbers from another day.

## The trezor-emulator MCP

The container also serves an MCP over SSE on `:9003` (registered here as `trezor-emulator`,
`http://127.0.0.1:9003/sse`): screenshots of the emulator screen, press yes/no, swipe — for driving
device prompts interactively while exploring with `open.mjs`. The Claude session connects to it
only at start; when the session started before `tenv.mjs up`, the server shows as failed and must
be reconnected from `/mcp` (a user-config server; the agent cannot re-dial it). For runs it is not
needed: `run.mjs` talks to the controller (`:9001`) directly.

## A physical Trezor

Not automatable (PIN, confirmations), but possible for a manual exploration: stop tenv (one process
owns 21328), run the repo's bridge on the USB device (`node packages/transport-bridge/dist/bin.js`,
build it with `yarn workspace @trezor/transport-bridge build:lib`), and use `open.mjs` on a run
with `"device": "emulator", "emulator": { "prepare": false }` — the rig then uses whatever device is
on the bridge instead of wiping and seeding an emulator. Timing passes stay with the emulator.
