# Plan: suite-skills fixes from the #35393 desktop boot A/B (2026-12-11)

Source: a desktop boot A/B of trezor-suite PRs #35393 and #34961 against develop (2026-12-11), done with
suite-env's build cache and suite-perf-ab's helpers. Nothing is changed until this plan is approved. Each phase
ends with `pnpm run check` (typecheck, oxlint, oxfmt, check-scripts, check-links, `shared/test`).

Prototype for phase 2, on the machine that ran it (not in this repo): `boot.mjs` (recorder) and `analyze.mjs`
(statistics) in `~/.copilot/session-state/7cb02fb9-279a-4efe-95ad-5b979c241619/files/bt-boot/`, with the
numbers in `*-summary.txt` there. The run folder itself was deleted.

## Corrections to yesterday's feedback (after re-checking the code)

- **Analytics consent screen: not a bug on its own.** Rig scenarios seed `analytics.confirmed: true`
  (`examples/account-switch/page.js:300`). Only an unseeded boot hits the screen, so this moves into phase 2.
- **`tenv.ts enumerate` exits 1 on 0 devices on purpose.** It is the "bridge sees a device" check
  (`shared/tenv.ts:665`, `:817`). The only gap is that the header (`:30`) does not say so.
- **suite-env leaves out `release` on purpose.** A codesign build has no automation tools
  (`shared/suite-env.ts:300-304`). This item is dropped. The real gap is the pinning in suite-perf-ab (phase 5).

## Phase 1: clone disk cost (high)

**Problem.** A clone made from the main checkout cost 6–9 GiB of real blocks. A clone made from a clone with the
same `yarn.lock` cost about 1 GiB. Everything says 1–2 GiB:

- `rig/cleanup.mjs:2`, `:220`
- `rig/build.mjs:51`
- `rig/preflight.mjs:170`
- `references/builds.md:248`
- `references/pitfalls.md:470`
- `README.md:57`, `:214`
- `suite-bundle-ab/SKILL.md:641`

The free-space guard is a fixed 10 GiB (`shared/builds.ts:582-594`), which is less than one clone needs.

**Evidence.** Free-space (`df`) changes, all release desktop builds:

| Clone                                                                | Made from                                                 | Real cost        |
| -------------------------------------------------------------------- | --------------------------------------------------------- | ---------------- |
| `546a6516d0`, `27c13e9680`                                           | the main checkout (`yarn.lock` 412+/301− lines different) | ~9.5 GiB each    |
| `0daaeea639` (#35393 head)                                           | the main checkout (`yarn.lock` 3+/4− lines different)     | 6.3 GiB          |
| `547ef866f1`, `ec13ca26b3`, `d2a2c173b1`, `d016d63ec9`, `aa8bd727b3` | a clone with the same `yarn.lock`                         | 1.0–1.3 GiB each |

Removing `27c13e96808a` freed 7.4 GiB.

**Steps**

1. **Attribute the cost.** The `step` wrapper (`shared/builds.ts:607-616`) records the drop in `statfs` free bytes
   per step (`diskBytes` in `.suite-build/build.json`) and prints it on the "done in" line.
   - Hypothesis to confirm: `yarn install --immutable --mode=skip-build` (`shared/worktree.ts:370`) with the
     `node-modules` linker rewrites most of `node_modules` when the lockfile differs, or when the main checkout's
     install state does not match its own HEAD.
2. **Start from the nearest clone.** Before `cloneCheckout(repo, clone)` (`shared/builds.ts:657`), pick the source:
   - An existing built clone with the same `yarn.lock` blob, `yarnPath` and Node major as the target revision.
   - Else the clone with the fewest lockfile lines changed.
   - Else the main checkout.
   - Skip clones whose `clone-<name>` queue lock is held, so a clone is never copied mid-install.
   - Keep `repo` (the main checkout) as the place the checkout step fetches missing commits from (`:660-670`).
3. **Space guard from data.** Project the cost from the recorded `diskBytes` of earlier clones from the same kind of
   source, plus a margin. Keep 10 GiB as the floor, and name the estimate in the error.
4. **cleanup.mjs and the docs.**
   - Show each clone's recorded real cost instead of `du -sk` (`rig/cleanup.mjs:50-51`, `:237`): `du` counts the
     shared blocks again for every clone, and the listing took about 2.5 min for 14 clones. Make `--du` opt-in.
   - Replace every "1–2 GiB" above with the measured figures, by source.
   - Hidden checkouts and clones kept by finished runs: phase 7.

**Verify**

- Build develop's tip once from the main checkout and once from a clone; the recorded `diskBytes` match the `df`
  changes.
- Add a unit test for the source picker (a new `shared/test/builds.test.ts`, pure function).

## Phase 2: boot timing in suite-perf-ab (high)

**Problem.** Boot is a listed problem class with no tool (`references/problem-classes.md:19`, `:107`, which say
"trace with reload"):

- `run.mjs` starts timing after `isReady` (`references/rig.md:192`).
- On desktop, `desktop-gate.cjs` holds Electron's `ready` until Playwright attaches (`references/desktop.md:48-52`),
  which would distort a boot measurement.
- Yesterday this took a 450-line custom harness.

**Design.** A new `rig/boot.mjs --run=<id> [--launches=16] [--warmup=1] [--pass=<name>]`, desktop first, ported from
the prototype:

- **Launch:** spawn each side's Electron directly, with no Playwright and no gate.
  - CDP on a free port (never 9222).
  - A probe added with `Page.addScriptToEvaluateOnNewDocument`.
  - The same switches as `launch.mjs`, including `--offline-mode` for synthetic runs.
- **Milestones:**
  - Suite's own User Timing marks `suite:init`, `suite:ready`, `suite:interactive`, plus paint entries (buffered,
    read at the end).
  - From the store: transports with `initialDeviceCount`, and devices.
  - From the main log: lines named by regexes in run.json `boot.logMarks`, e.g. `Path: .*trezor-bluetooth`; the
    log carries ISO timestamps.
- **Profile:** one warm profile per side. The warm-up launch answers the analytics consent; a measured launch that
  shows the consent screen is invalid.
- **Order:** every permutation of the sides in turn (ABBA for two sides). The launch is the unit (one session each).
- **Checks per launch** (any failure invalidates the launch and is listed):
  - lifecycle `ready` and the dashboard route;
  - the expected transports (run.json `boot.expectTransports`);
  - a clean SIGTERM quit ("Stopping (app quit)") with no orphaned helper processes;
  - AC power, the `machine` lock and the clone-user marks.
- **Statistics:** `out/boot-<pass>.jsonl`, plus `boot.mjs --aggregate` (decided: inside `boot.mjs` first). Per
  milestone:
  - median, IQR and min–max;
  - Δ against side A with a bootstrap CI, the permutation p and the separation call (`rig/lib.mjs`);
  - durations from renderer navigation start, which drop most of the noise from the main-process startup.
- **Docs:**
  - a `references/rig.md` section and a SKILL.md table row;
  - `problem-classes.md`: the boot row points to `rig/boot.mjs`;
  - pitfalls: with a device attached, "loader gone" depends on which transport registers first
    (`suite-app/app/src/Preloader/useWaitForTransport.ts`).
- **Follow-up, not in the first cut:** web cold load (fresh context, same probe) and `report.mjs` integration.

**Verify**

- An A/A run (the same build on both sides, 8 launches each) shows Δ within noise.
- develop against #35393 rebased reproduces about −310 ms at `suite:ready`.

## Phase 3: synthetic desktop runs see the shared emulator (high: results are silently wrong)

**Problem.** tenv's Docker publishes :21328 (`shared/docs/environment.md:107-115`), so desktop Suite uses tenv's
bridge instead of its bundled one:

- Emulator running: a "no device" run sees a device (`initialDeviceCount` 1).
- Emulator stopped: the bridge's enumerate takes about 4 s and BridgeTransport never registers during boot.

Preflight checks :21328 only for emulator runs (`rig/preflight.mjs:261-279`). Yesterday this flipped the sign of
"loader gone".

**Steps**

1. **Preflight blocks** a desktop + synthetic run while :21328 answers, naming the process that holds it (`lsof`)
   and the remedy.
2. **`run.json` `"bridgePort": 21338`.** `build.mjs` builds every side as a variant with the bridge moved:
   - Three one-line edits, made by a checked string replace per revision (a fixed diff breaks when files move):
     `packages/transport-common/src/transports/bridge.ts` `DEFAULT_PORT`,
     `suite-app/desktop-app-main/src/modules/bridge.ts` (status fetch),
     `packages/transport-bridge/src/http.ts` (default port).
   - The fingerprint asserts that `21328` is gone from `dist/`.
   - The report states it as a caveat.
3. **The Suite switch where a build has it (see Decisions).** `--bridge-port=<port>` works only behind the automation
   tools gate, so:
   - suite-env, record-changes and the e2e drivers (`e2e` and `plain` profiles, launched with `--automation-tools`)
     pass `--bridge-port=21338` instead of building a variant;
   - suite-perf-ab's `release` timing builds are codesigned, where the switch is ignored by design: they keep the
     variant from step 2, and so does any revision older than the switch;
   - a build has the switch when its main bundle (`dist/`) contains `bridge-port`; a launch proves it with the main
     log line `Starting (Test: No, port: 21338)`.
4. **run.mjs / boot.mjs warn** when a synthetic session sees a device or a transport with `initialDeviceCount` > 0.
5. **`environment.md`:** a paragraph on synthetic desktop runs.

**Verify:** with tenv up and the emulator on, a synthetic desktop smoke run shows Bridge on 21338 with 0 devices.

## Phase 4: skill descriptions over 1,024 characters (medium; the skill is invisible in Copilot)

**Problem.** The Agent Skills spec caps `description` at 1,024 characters (https://agentskills.io/specification).

| Skill               | Description length |
| ------------------- | ------------------ |
| suite-perf-ab       | 1,053              |
| perf-code-splitting | 1,107              |

Copilot's `skill` tool answered "Skill "suite-perf-ab" not found", and neither skill appears in its list.

**Steps**

1. Trim both descriptions to at most 1,024 characters, keeping the trigger phrases.
2. Add `tools/check-skills.ts` to `pnpm run check`. For each skill's frontmatter it enforces:
   - `name` matches the directory and follows the spec's name rules;
   - `description` is non-empty and at most 1,024 characters.
3. Where `evals/trigger-evals.json` exists, recheck that the triggers still match after trimming.

**Verify:** the check fails before the trim and passes after; a new Copilot session lists both skills.

## Phase 5: revs.mjs cannot pin a replayed head or several PRs (medium)

**Problem.**

- `rig/revs.mjs` offers only `--accept-behind=merge-base|merge-ref` (`:8`, `:15-18`) and takes one `--pr`.
- `shared/builds.ts` already has `replayOnto` (`:253-296`), which suite-env uses.
- Yesterday I went around `revs.mjs` and `build.mjs` and called `builds.ts` directly.

**Steps**

1. `--accept-behind=replay`: B is the head replayed onto the tip. On a conflict, exit and name the conflict, then
   offer `merge-base`.
2. `--also-pr=<n>[,…]`: adds sides C, D, … replayed onto the same tip.
3. `report.mjs` pairs only the first two sides (`references/rig.md`, run.json section). Either show A against every
   other side, or document the limit.

**Verify:** revs.mjs pins the same commits as `builds.ts pr --rebased`: `27c13e9680` and `547ef866f1` on
`546a6516d0`.

## Phase 6: small fixes (low)

- **`builds.ts` and the cwd.** `repoOf` (`shared/builds.ts:856-865`) takes the cwd's repo without checking it is
  trezor-suite. Run from suite-skills, `gh` looked the PR up in the wrong repository.
  - Fix: check for the root `package.json` name or `suite-app/`, else exit 2 with "pass --repo".
  - Optionally default to a `SUITE_REPO` environment variable.
- **Claude-only tool names in `suite-perf-ab/SKILL.md`** (`:49-53`, `:69`, `:77`, `:84`, `:86`, `:118`, `:176`,
  `:200-201`).
  - Name the capability first, with the Claude tool in brackets, e.g. "the app's task list (Claude:
    `mcp__ccd_turn__update_plan`)".
  - Add one line: other harnesses use their own equivalent, or skip the step.
- **`tenv.ts enumerate` header (`:30`):** add "exits 1 when the bridge lists none".

## Phase 7: automatic cleanup of the shared home (high: disk)

**Problem.** `~/.local/share/suite-perf-ab` held 94 GiB by `du` on 2026-12-12: 7 clones (76 GiB), 35 runs (15.4
GiB, 15.1 GiB of it one hidden checkout) and caches (2.3 GiB). Every skill writes there (suite-env, record-changes
and suite-bundle-ab use `clones/` too), yet cleanup is manual and lives in suite-perf-ab (`rig/cleanup.mjs`).
Nothing reads old runs except `cleanup.mjs`, which keeps every clone a run names: two runs of #36028 keep two
release clones (~30 GiB by `du`).

**Rule** (decided 2026-12-12): runs and the retro-26-12 data stay; clones are cleaned. A clone stays only while it
is younger than a day or its branch is still alive.

- **Runs are never deleted.** `runs/` is the history of every measurement and stays whole. The only exception is a
  checkout hidden inside a run (see the clone rule below).
- **The retro-26-12 data is kept:**
  - the runs `retro-26-12-*`;
  - their desktop app folders `apps/retro-26-12-*` (10) and browser profiles `profiles/retro-26-12-*` (5);
  - any clone their `run.json` names.

  The mechanism is a `KEEP` file in a run. It protects the run's `apps/` and `profiles/` folders and the clones it
  names. The three retro runs get one when this phase lands.

- **Clones are cleaned.** They are cache (a rebuild takes 1.5–3 min) and most of the disk. Keep a clone only when:
  - it was used within a day (age from its last use: built, fingerprinted or served an app, which `cleanup.mjs`
    already computes; not the folder's mtime);
  - its branch is alive: its commit (or, for a replay or variant, the head in `build.json` `rebased.head` or the
    variant's parent) is the current tip of a branch on origin whose PR, if there is one, is open. PR state comes
    before branch existence, because closed PRs often keep their branch: #34961 is closed and
    `perf/desktop-bluetooth-boot-34958` is still on origin. develop's current tip counts as alive until develop
    moves;
  - a live app serves it or a lock holds it (`cloneUsers`, the `clone-<name>` queue);
  - a run active within a day names it, or a `KEEP` run does.

  An old run no longer keeps its clones: once a PR moves on, those commits are stale anyway.

- **Checkouts hidden in run folders count as clones.** A folder under `runs/` with its own `.git` follows the clone
  rule, with its age taken from its newest file; the rest of the run stays. Example:
  `runs/preload-initial-chunk/verify-fixup` (15.1 GiB), a full trezor-suite checkout an agent's own script copied
  there, which `cleanup.mjs` cannot see because it lists clones only under `clones/`.
- **`apps/` and `profiles/`** are removed when older than a day and not in use, unless their run has `KEEP`. Desktop
  app folders are wiped at every session start anyway.
- **Never remove anything in use:** a live `open-*.json`, a plan or build in progress, the run of the machine or
  emulator lease holder.
- **Unknown means keep:** when `gh` or the network fails, a clone whose branch state is unknown stays.
- **Never cleaned:** `runs/` (apart from hidden checkouts), `yarn-cache`, `yarn-global`, `timings.json`,
  `machine.json`, `bin/`, `locks/`.

**Steps**

1. Move the logic to `shared/cleanup.ts`, one implementation for every skill. Keep `rig/cleanup.mjs` as a thin
   wrapper.
2. `cleanup --auto` applies the rule. Without `--yes` it lists what it would remove and why: age, PR state, branch,
   pin, in use.
3. Run it automatically:
   - at the start of `builds.ts build` when free space is below the projected need (phase 1 step 3);
   - in each skill's final cleanup step.

   Log every removal (path, size, reason) to `$PERF_AB_HOME/cleanup.log`.

**Verify**

- Unit tests for the decision function: clone age, branch tip with an open, merged or closed PR, branch gone, `gh`
  failure, in use, named by a recent run, `KEEP`, a hidden checkout.
- A dry run on this machine:
  - keeps every run, all retro-26-12 data and the clones of live branch heads;
  - lists the other clones and the hidden 15.1 GiB checkout.

## Keep as is (worked well)

- The build cache: 1.3–1.4 min per desktop build, with the bundle's commit verified.
- `replayOnto` and `variantCommit`.
- The `lock.ts` leases: easy to take from another script, and released after a crash.
- The `cdp.ts` client and the `lib.mjs` statistics.
- `environment.md`'s account of :21328.
- `cleanup.mjs --clone --run`.

## Order

Phases 1, 4 and 6 are independent; do 4 first because it is quick. Phase 7 goes with phase 1: the same cleanup code
and the projected space need. Phase 2's end-to-end check needs 3 (a clean synthetic bridge) and 5 (pinning replayed
heads).

## Decisions

- **Boot aggregation:** inside `boot.mjs` first; `aggregate.mjs` / `report.mjs` integration later (2026-12-12).
- **Where plans live:** suite-skills plans go in `docs/plans/` of this repo (2026-12-12).
- **Cleanup (2026-12-12):** runs and the retro-26-12 data stay; clones, including checkouts hidden in runs, are
  cleaned unless used within a day or their branch is alive (phase 7).
- **The bridge port (2026-12-12): a Suite switch, plus the patch where the switch cannot apply.**
  - trezor-suite gets `--bridge-port=<port>`, accepted only behind the automation tools gate: ignored in codesigned
    builds (`IS_CODESIGN_BUILD` is compiled into the main bundle) and without `--automation-tools`. It must never be
    available in production.
  - It moves the bundled bridge (`modules/bridge.ts`: thread port and status check) and Connect's `BridgeTransport`
    (`modules/trezor-connect.ts`) together.
  - Codesigned builds therefore never have it, so suite-perf-ab's `release` timing builds keep the patch variant
    (phase 3 step 2).

### Taken while implementing (2026-12-12, the recommended option each time)

- **The `--bridge-port` switch already existed.** Another session committed it at 08:03 (trezor-suite 46181c7f25, branch
  `feat/desktop-bridge-port`, also pushed to origin by that session). It matches the decision above (the gate, both
  places, the `Starting (Test: No, port: N)` line, unit tests), so it is used as is rather than written twice.
- **Builds without the switch** keep the existing fallback in suite-env and record-changes (the emulator held, stopped,
  for the app's life); the patch variant is the rig's path, where builds are codesigned.
- **A clone is copied only from a clone of the same checkout**: another checkout's `.git` failed the checkout step's
  fetch (refs that differ only in case on a case-insensitive volume).
- **Phase 1's hypothesis was wrong**, measured: the main checkout (`~/dev/satoshilabs/trezor-suite`) has no node_modules,
  so a clone of it installs all of it (6.3 GiB of 8.4). A clone of a clone with 1,427 yarn.lock lines different took
  1.24 GiB. Also found: `git checkout --force` in a copy rewrote every tracked file (0.45 GiB, new inodes); the build
  refreshes the index first.
- **Phase 5 step 3**: the report keeps pairing A and B and says which sides it leaves out; `boot.mjs --aggregate` and
  `aggregate.mjs` cover every side.
- **Phase 7 additions**: a checkout hidden in a run is kept while it holds work found nowhere else (another origin,
  uncommitted changes, a HEAD on no remote branch; a submodule pointer does not count); the low-space cleanup runs
  before a build takes any lock. The `~/.local/share` survey extended the rule to suite-bundle-ab's home (its runs
  stay, a run's scratch goes after a day, its pre-shared-cache `clones/` follow the clone rule).
- **Phase 2**: the window is attached paused so the probe installs at document start (~55 ms, every side alike);
  device boots are refused for now.

## Results (2026-12-12)

All on local `main` of suite-skills; nothing pushed. `pnpm check` green after every commit (148 tests at the end).
Each phase's commits were reviewed (code-review agent) and every finding of Low or higher fixed.

| Phase          | Commits                    | Verified                                                                                                                                                                                                                                                                                                                                                                                |
| -------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4 descriptions | ca7cbf0 (fixes in 2c75a32) | check fails before the trim (1,054 and 1,108 as parsed), passes after (1,000 and 1,003); no trigger evals exist for these two skills                                                                                                                                                                                                                                                    |
| 1 clone cost   | 39e9c07, 2c75a32           | develop 546a6516d0 desktop release from the main checkout: recorded 8.16 GiB + 0.25 Electron = df 8.41 GiB; from that clone (same yarn.lock): recorded 1.005, df 1.006 GiB; from a clone 1,427 yarn.lock lines off: recorded 1.241, df 1.241 GiB; with the index refresh a clone of a clone took 0.56–0.63 GiB; source picker unit tests                                                |
| 7 cleanup      | 39e9c07, 2c75a32, 098ab72  | unit tests (age, open/merged/closed PR, branch gone, gh/ls-remote failure, in use, named by a recent run, KEEP, hidden checkouts with and without unpushed work, suite-bundle-ab's home); dry runs kept every run, all retro-26-12 data (KEEP in the three runs and in suite-bundle-ab's) and every live-branch clone                                                                   |
| 6 small fixes  | c40225a                    | repoOf unit tests (another repo refused with exit 2, SUITE_REPO)                                                                                                                                                                                                                                                                                                                        |
| 3 bridge port  | a39a751, c21e518           | tenv up, its emulator on (bridge lists 1 device): develop as built saw BridgeTransport 1 / 1 device; its port variant 9c1f61b2fa and the switch build 46181c7f25 (isolated suite-env launch, `Starting (Test: No, port: 21338)` in its log) saw BridgeTransport 0 / 0 devices; preflight blocked a run without bridgePort naming `com.docker.backend`                                   |
| 5 revs.mjs     | c1741d6, 2e0eabc           | `--pr=35393 --accept-behind=replay --also-pr=34961` pinned 27c13e9680 and 547ef866f1 on 546a6516d0, as `builds.ts pr --rebased`                                                                                                                                                                                                                                                         |
| 2 boot.mjs     | f65ebe4, 2e0eabc           | A/A (develop on both sides, 8 launches each): no median moved more than 5 ms, all overlapping. develop vs #35393 rebased (16 each, 48/48 valid with #34961): `suite:ready` −343 ms from spawn (CI −428…−200), −323 ms from navigation start (CI −339…−287); #34961 −256 / −318 ms. After the probe fix: installs at `readyState` loading; a SIGTERMed pass leaves no Electron or helper |

Disk (`df`, the data volume): 32.3 GiB free at the start; the verification builds took ~12 GiB; the cleanup freed 0.1 GiB
(stale app and profile folders) and then 17.2 GiB (suite-bundle-ab's stale run scratch and seven orphaned clones); the
six clones this work built were removed (12.4 GiB): 49.2 GiB free at the end. The seven clones built on 2026-12-11 were
all used within a day, so the rule kept them; it removes those whose branches are dead once they are a day old.

Follow-ups found on the way, not done here:

- The rig's desktop scenarios (`examples/account-switch`) wait for `window.TrezorConnect`, which current develop's
  codesigned desktop build does not expose: `run.mjs` desktop sessions stop at "app did not get ready" (develop and
  its port variant alike).
- `boot.mjs`: device boots, a web cold load, `report.mjs` integration (as planned).
