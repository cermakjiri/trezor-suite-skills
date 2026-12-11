---
name: suite-states
description: >
  Put a running Trezor Suite (web or desktop) into a named starting state: a remembered EVM wallet, standard plus
  hidden wallets, a funded regtest wallet, a Dogecoin wallet, a freshly onboarded all-all seed, or 60 generated
  accounts. Either on the emulator through real onboarding and discovery (device mode), or in seconds without any
  device as a remembered wallet through the `suite.seed` automation tool (seed mode), each checked through
  `suite.state` afterwards. Use it whenever a walkthrough, exploration, A/B comparison or test needs the app in a
  known wallet state first: "start from a remembered wallet", "with a hidden wallet", "seed accounts", "skip
  onboarding", "same starting point on base and PR". It launches the app itself through suite-env. Not for writing
  the Playwright tests that use the same states (suite-e2e-author), nor for timing (suite-perf-ab).
---

# suite-states

The states are trezor-suite's own e2e fixtures (`suite/e2e/support/states/`), so an exploration and the tests start
from the same place. Applying one launches a fresh app of a built side (suite-env), sets it up and checks it.

```bash
ST=~/.claude/skills/suite-states/scripts/suite-states.sh   # or ~/.copilot/skills/…
W=/private/tmp/claude/pr-36028                              # suite-env's WORK: `suite-env variant` first
bash $ST list --work $W
bash $ST apply remembered-evm-wallet --work $W --target web --mode seed   [--side base] [--minutes 90]
```

Run it as one plain command with the sandbox off. It ends with `APPLIED <name> (<mode>) · 0/eth: 1, 0/pol: 1 ·
devices 1 · route suite-index`: visible accounts per wallet (0 is the standard wallet, 1 the first hidden one) and
network, read back through `suite.state`, also kept in `$W/work.json` under `state`.

## Which mode

| Mode     | Takes                   | Gives                                                                                   | Use it for                                                           |
| -------- | ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `seed`   | 5 to 10 s, no emulator  | remembered (disconnected) wallets with the state's public accounts                      | anything about how Suite shows and syncs accounts; most explorations |
| `device` | 30 s to 2 min, emulator | the real onboarding (THP pairing on T3W1), discovery and hidden wallets on the emulator | flows that sign, pair, or depend on what discovery finds             |

- A seeded app is kept off the bridge (web blocks its URL; desktop holds the emulator with the emulator stopped), so
  another session's emulator never shows up in it.
- Device mode holds the emulator until `suite-env quit`. Quit as soon as you are done.
- `list` shows which modes each state has: `synthetic-many-accounts` exists only seeded, `fresh-onboarded` and
  `regtest-funded` only on the device.

## Backends

A state names its backend. `mock` starts trezor-suite's Blockbook mock for that network from the side's clone
(`suite-env backend mock`) and points the state's networks at it; counts and comparisons need it, since real backends
push new blocks. `regtest` uses the shared chain (and funds the first account in device mode); `real` leaves the
app's defaults.

## Where the states come from

From the first checkout that has `suite/e2e/support/states/`: `--suite <checkout>`, `$SUITE_STATES_CHECKOUT`, the
side's build clone, the WORK's repo. Until trezor-suite's `test/e2e-named-states` is merged, pass `--suite` with a
checkout of that branch. Adding a state is a trezor-suite change: one file there, its rules in that directory's README.

## When it fails

- `a web app runs for this WORK`: a state needs a fresh app; `suite-env quit --work $W --target web` first.
- `the eth mock … the state needs doge`: one mock per WORK; `suite-env backend stop --work $W` first.
- `did not apply as expected: 0/eth: 1 accounts, 4 expected; …` names what differs: seed mode wants exactly the
  seeded accounts, device mode at least one per wallet and network. The app stays up for a look through the MCP
  (suite-drive); quit it after.
- Onboarding or device-prompt timeouts: [references/device-flows.md](references/device-flows.md).
