# Plan: split "PR walkthrough + e2e" work into Suite skills

## Problem

An agent walking through a PR's flows on web and desktop (Chrome DevTools MCP, emulator) and turning them into
Playwright tests is going to be routine. The PR #36028 session took about 4.5 h:

| Phase                        | Time      | What made it slow                                                         |
| ---------------------------- | --------- | ------------------------------------------------------------------------- |
| Install + 4 builds           | ~20 min   | full installs, `build:essential`, a git without HTTPS                     |
| Exploration + writing tests  | ~60 min   | onboarding the emulator again per build and platform, noisy real backends |
| Device test runs (6 batches) | ~1 h 55 m | roughly 4 of the 6 batches were spent telling flakes from the PR's effect |
| Push + comment, CI fix       | ~55 min   | another fresh worktree; no check against current develop before pushing   |

Most of the know-how and code already exists, but in places the task never loads:

- `shared/` (lock, tenv, worktree, e2e drivers) and `shared/docs/environment.md`;
- `record-changes`: `lib.mjs` (driving, seeding, dumps), `rc.sh` (build pairs, kept builds);
- `suite-perf-ab`: `rig/build.mjs` (builds), `rig/open.mjs` (exploration), `references/{seeding,discovery,mcp}.md`;
- the `devtoolstooldiscovery` tools in the app (`suite.seed`, `suite.state`, `suite.thunk`, `suite.testIds`, …).

Goal: small skills that load only what a step needs, with one implementation per concern in `shared/`, so the same
walkthrough takes well under an hour of agent time and its results can be trusted on the first run.

## Principles

- **Skills stay thin.** A SKILL.md says when and how; code lives in `shared/` (TypeScript, Node built-ins only) or in
  trezor-suite when tests must use it too.
- **One way per concern.** Builds, launch, device, states, observers: one implementation each, reused by the new skills
  and, later, by record-changes and suite-perf-ab.
- **Automation tools first.** Drive and read the app through `suite.*`; fall back to `evaluate_script` and the store
  only for what the tools don't cover.
- **Web and desktop are equal.** Every command takes `--target web|desktop`; nothing is web-only by accident.
- **Everything stateful goes through `shared/lock.ts`** (machine, emulator, cdp), because other sessions share the machine.
- **Resumable.** Each run keeps a WORK dir with a `work.json` state file, so a killed session continues where it stopped.
- **Mocked backend by default** for anything counted or compared; real backends only to confirm by hand.
- **Privacy.** Observers record method names, counts and test ids by default, never addresses, amounts or labels.

## The skills

```mermaid
flowchart TD
  O[pr-e2e-workflow<br/>orchestrator] --> S[pr-scenarios]
  O --> A[suite-e2e-author]
  O --> V[suite-ab-verify]
  O --> D[pr-deliver]
  S & A & V --> ENV[suite-env]
  S & A & V --> ST[suite-states]
  S & V --> DR[suite-drive]
  RC[record-changes] -. later .-> ENV & ST
  PA[suite-perf-ab] -. later .-> ENV & ST
```

### Foundation

**`suite-env`**: machine, builds, app, device and backend.

- `build <rev> --target web|desktop` into a shared cache keyed by commit and build flags, with provenance (commit,
  flags, automation tools version). `variant <pr>` builds base and PR, and also "PR rebased on current develop".
- `launch`: a thin layer over `shared/e2e/{web,desktop}-e2e.sh` that always turns the automation-tools gate on
  (`--automation-tools` on desktop, `window.automationTools` on web), uses an isolated desktop profile (never the
  dev profile) and keeps web on `http://localhost`, the only local origin the bridge admits (never `127.0.0.1`).
  With `--device` it takes machine and emulator in one go (Q1), sets the device up, and only then lets the app take
  cdp (waited for beforehand while holding nothing); a lost race for the port releases everything and starts over.
- `device <model> <seed> [--passphrase]`: `shared/tenv.ts` inside a launch's emulator hold (never ahead of a launch,
  which would hold the emulator while the launcher waits for cdp), with the known recoveries (T3W1 first-launch death,
  stale bridge sessions).
- `backend mock|regtest|real`: the mock is trezor-suite's own `BlockbookMock` run from the checkout (D2), so
  exploration and tests share one mock, its fixtures and its request recording. It also writes the backend calls it
  answers (method and count), which is how calls are counted on both targets.
- Docs: `shared/docs/environment.md`, plus traps listed by symptom (bundled git, `build:essential`, profile wipe,
  HTTPS preview vs bridge).

**`suite-states`**: named starting states.

- One definition per state: device (model, seed, passphrase, remembered), networks, backend, accounts.
- Two ways to apply it:
  - `seed` (no device, seconds): `suite.seed` with a remembered device, over `suite.storageDefaults`;
  - `device` (real onboarding and discovery): the emulator, then `onboard` and `waitForDiscovery`, with the race guards.
- `states list | apply <name> --target … --mode seed|device`, then a check through `suite.state`.
- The first states, all from real runs:
  - `remembered-evm-wallet`: shared e2e seed, ETH and POL;
  - `two-wallets-hidden`: standard plus hidden wallet;
  - `regtest-funded`;
  - `doge-remembered`;
  - `fresh-onboarded`: all-all seed;
  - `synthetic-many-accounts`.

**`suite-drive`**: attach, act and observe on a running app.

- Which MCP to use for what:
  - `chrome-devtools-electron` attached to :9222 for web and desktop, with `list_3p_developer_tools` for the tools;
  - Playwright MCP over CDP for snapshots and trusted input;
  - only one of them clicks.
- Tools first: `suite.ready`, `suite.goto`, `suite.state`, `suite.thunk`, `suite.testIds`, `suite.find`. Store poking
  is the fallback.
- `shared/observe.ts`, its own CDP connection, writing JSONL:
  - redux actions by type prefix (through the `suite.actions` app tool, see T1; until then, a sampler of chosen
    state paths);
  - backend calls as method plus count: from the mock (`suite-env backend mock`) on both targets. On desktop, Connect
    and the blockchain-link workers run in Electron's main process, which :9222 does not show, so the CDP
    `Network.webSocketFrame*` events count real backends on web only;
  - console errors.
- Never take timings through the MCP.
- Takes over the "explore a build in an MCP" trigger that suite-perf-ab lost (issue #1, question 6).

### Task skills

**`pr-scenarios`**: from a PR to a scenario table.

- The path: diff, changed entry points and callers, user flows, then for each scenario a state, a backend, a platform,
  what to observe, the expected result on base and on the PR, and the existing tests that cover it.
- Output: `scenarios.md` for people and `scenarios.json` for the other skills (the schema lives in `shared/`).
- Before a scenario goes in, a short exploration on cached builds confirms its base-vs-PR difference is observable.

**`suite-e2e-author`**: from `scenarios.json` to Playwright tests in trezor-suite.

- Follows `suite/e2e/AGENTS.md` and the repo skills: mocked backend, existing fixtures and page objects, guards such
  as `discoveryShouldFinish` (and #36028's `waitForFirstDiscovery` once it is merged), `expect.soft` for counts, model
  and platform tags.
- Done means:
  - it passes `--repeat-each=N` on both models and both platforms;
  - lint passes with `ESLINT_RULE_SET=all`;
  - the e2e type-check passes, with `build:essential` first.

**`suite-ab-verify`**: base vs PR, with failures sorted.

- Runs the new tests and the related existing ones on base and PR builds, under the locks.
- Sorts every failure into one of:
  - caused by the PR;
  - already failing (fails on base at the same step);
  - a known flake (matches a signature in the flake catalogue);
  - unknown, which gets one rerun.
- The flake catalogue: `shared/flakes.json` (id, signature regex over error and step, models, cause, guard) plus
  `shared/docs/flakes.md`. Seeded with T3W1 `allowAutoconnect`, the activate-coins race and the T3T1 hidden-wallet setup.
- Output: a results table in Markdown and JSON, ready for a PR comment.

**`pr-deliver`**: push and report, safely.

- Before pushing:
  - check the base against current develop (rebase when it is behind);
  - run the type-check and unit tests of affected packages;
  - lint with `ESLINT_RULE_SET=all`.
- Push fast-forward, or force-with-lease only when the user asked.
- Comment from a template, following the repo's `github-write-actions` rules.
- Watch CI until it is green and fix its own failures.
- perf-task-workflow reuses it.

**`pr-e2e-workflow`**: the orchestrator.

- Runs `suite-env` → `pr-scenarios` → explore (`suite-drive`) → `suite-e2e-author` → `suite-ab-verify` → `pr-deliver`,
  with a checkpoint in `work.json` after each step. Each step can also run alone.

## Changes in trezor-suite (separate PRs, repo rules apply)

- **T1** `suite.actions` automation tool: a ring buffer of action types and times behind the gate, with prefix
  filter and reset, and a bump of `AUTOMATION_TOOLS_VERSION`. This replaces hacks such as counting `syncTimeout`
  changes.
- **T2** Named states as e2e fixtures (`suite/e2e/support/states/`), pure data plus `suite.seed` payload builders. The
  same definitions serve Playwright tests and `suite-states`, which loads them from the checkout. (Decision D1.)
- **T3** `suite/e2e/AGENTS.md` links `docs/tests/automation-tools.md`.
- **T4** Optional: the e2e launchers turn the automation-tools gate on, so tests can use `suite.*` as well.
- Follow-ups, not in this plan: fixing the setup flakes themselves (`allowAutoconnect`, the hidden-wallet setup).

## Phases

| Phase | Content                                                                                       | Depends on | Done when                                                                                |
| ----- | --------------------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| P0    | Decide D1–D5 below                                                                            | —          | answers recorded                                                                         |
| P1    | `suite-env`: build cache, launch with the gate, device, backend                               | P0         | base and PR, web and desktop, launched with the gate on, from cached builds, in < 15 min |
| P2    | `suite-states` (seed and device modes, 6 states) and `suite-drive` (attach, tools, observers) | P1, T2     | each state applies on both targets in both modes and is checked through `suite.state`    |
| P3    | `pr-scenarios`, `suite-e2e-author`                                                            | P2         | both work on #36028's diff                                                               |
| P4    | `suite-ab-verify` and the flake catalogue                                                     | P2         | #36028's tests sorted correctly, known flakes labelled automatically                     |
| P5    | `pr-deliver` and the `pr-e2e-workflow` orchestrator                                           | P3, P4     | resumes after the session is killed mid-run                                              |
| T     | trezor-suite PRs T1–T4; T2's branch comes before P2                                           | P0         | merged by a human; observers switch to `suite.actions`                                   |
| P6    | Replay #36028 end to end, then a UI PR of a different shape                                   | P5         | same results as by hand, < 1 h of agent time, ≤ 1 batch of reruns                        |
| P7    | Move record-changes and suite-perf-ab onto `suite-env` and `suite-states`                     | P6         | one build cache and one seeding path in the monorepo                                     |

For each skill: `skill-creator` trigger evals (`evals/evals.json`, as suite-bundle-ab has), `pnpm check` green, and
README and SKILL.md links verified.

## Decisions (P0, 2026-12-10)

All five take the recommended option.

- **D1 States live in trezor-suite**, in `suite/e2e/support/states/` (T2): one source for Playwright tests and for
  `suite-states`. Each state is one file whose only imports are `import type`, so Node's type stripping loads it from
  any checkout without the repo's build or path aliases. Until T2 is merged, `suite-states` reads the states from a
  checkout of the T2 branch (`--suite <checkout>`) and refuses, naming that branch, when the checkout has none.
- **D2 The exploration mock is trezor-suite's own `BlockbookMock`**, run from the checkout with its `tsx`.
  `BlockbookMock.start` wraps itself in Playwright's `test.step`, which throws outside a test, so `suite-env backend
  mock` loads it with `@playwright/test` resolved to a stub whose `test.step` just runs the step. A PR's changes to the
  mock (#36028 added request recording) come along. If the stub ever stops loading it, the fallback is a server on
  the same pieces (`BackendWebsocketServerMock` from `@trezor/e2e-utils` and the fixture files), which shares the
  fixtures but not the class's behaviour; `backend mock` then says so.
- **D3 `pr-deliver` is its own skill**, so perf-task-workflow can reuse it.
- **D4 A new `shared/builds.ts`** owns the build cache now; record-changes (`rc.sh`) and suite-perf-ab
  (`rig/build.mjs`) move onto it in P7.
- **D5 Names:** `suite-env`, `suite-states`, `suite-drive`, `pr-scenarios`, `suite-e2e-author`, `suite-ab-verify`,
  `pr-deliver`, `pr-e2e-workflow`.

Issue #1 questions this plan settles:

- **Q1 (a resource held idle while waiting):** new code takes its resources in the lock order and waits in line for
  each (a ticket keeps its place, so nobody is starved). It waits for a later resource while holding an earlier one
  for at most 5 minutes; then it releases everything, waits for that resource while holding nothing (`wait-free`) and
  starts over. An idle hold lasts minutes, not an app's lifetime. `suite-env launch` takes machine and emulator
  this way, after waiting for cdp while holding nothing, and sets the device up before the app takes cdp; `rig/open.mjs` and `rig/run.mjs` move onto the same
  take in P7.
- **Q2 (no time cap for apps):** every app a driver starts gets a cap, 90 minutes by default (as `open.mjs`). When it
  runs out, the driver quits the app and releases everything it took. `suite-env launch --minutes <n>` sets it;
  `web-e2e.sh serve` and `desktop-e2e.sh run` take it from `E2E_APP_MINUTES`, so `rc.sh run` gets it too.
- **Q3 (`RC_DEVICE=none` still on a bridge):** the `seed` mode of `suite-states` keeps Suite off the bridge, so
  another session's emulator never shows up in a seeded app. Web: the app keeper blocks the bridge's URL
  (`127.0.0.1:21328`, `localhost:21328`) on every page. Desktop, whose main process talks to the bridge where CDP
  cannot block it: the launch holds the emulator and stops it, so the bridge answers with no device. record-changes'
  `RC_DEVICE=none` takes the same switch in P7.
- **Q6 (the lost exploration trigger):** "explore a build in an MCP" moves to `suite-drive`'s description, which also
  names suite-perf-ab for anything timed.

Q4, Q5 and Q7 stay in issue #1; nothing here depends on them.

## Results (P6, P7, T)

- **P6, #36028 replayed with `pr-e2e-workflow`:** the same result as by hand. The EVM reconnect scenarios show the
  change (2 → 1 and 6 → 2 syncs, web and desktop); a new block and DOGE stay unchanged on both. The gate passed 60/60;
  the run needed one rerun batch, for three T3W1 web setup timeouts. The related existing tests (staking, sends, yield,
  pending transactions) pass 20/20 on base and PR. The run stopped before the push.
- **P6, #36102 (a UI text PR):** three scenarios (the ETH details label on web and desktop, DOGE as the control, the
  debug-only Add-account type picker) and one new test, which passed the gate 12/12 and shows the change 4/4.
  Dogfooding fixed what it hit: a free-space guard, regtest brought up for regtest tests, mock auto-replace, the
  desktop orphan sweep, and the hand-over of the run's locks to the Playwright runner.
- **P7, one build cache:** `shared/builds.ts` builds every clone (`<sha12>.e2e`, `.plain`, `.release`). suite-perf-ab's
  `rig/build.mjs`, record-changes' `rc.sh` and suite-bundle-ab's `clones.mjs` build through it; a patched variant is
  a commit of its own. `rig/run.mjs`, `rig/open.mjs` and `rc.sh` take their resources as Q1 says, and
  `RC_DEVICE=none` keeps Suite off the bridge as Q3 says.
- **P7, one seeding path:** named states through `shared/states.ts`, which record-changes now seeds with
  (`seedNamed`). The one exception is suite-perf-ab's timed seeds, which stay page-level: its release builds are
  codesign builds, which never ship the automation tools, and its seeds must stay the same workload byte for byte
  (`skills/suite-perf-ab/references/seeding.md`).

- **T, the trezor-suite PRs:** drafts #36284 (T1, `suite.actions`), #36285 (T2, the named states), #36286 (T3, the
  e2e AGENTS.md pointer) and #36338 (T4, `test.use({ enableAutomationTools: true })` with a `suiteTools` fixture;
  a throwaway test passed 2/2 on web and desktop) wait for human review.

## Risks

- **The shared emulator stays the bottleneck.** The `seed` mode and the mocked backend keep most work device-free;
  device runs queue on the emulator lease, never holding the machine for more than the 5 minutes of Q1 meanwhile.
- **The mock drifts from real Blockbook.** Keep a short by-hand check on real backends in `pr-scenarios`.
- **Skill triggers overlap** with record-changes and suite-perf-ab. Trigger evals catch it, and each description
  names its "not for" cases.
- **trezor-suite PRs take human review time.** P1–P4 work without T1 (observers sample state paths instead) and need
  only T2's branch, not its merge: `suite-states --suite <T2 checkout>` reads the states from it.
