---
name: record-changes
description: >
  Capture before/after UI screenshots or clips of a Trezor Suite change (web or desktop) to prove
  nothing broke or show what changed: one flow replayed on production builds without and with the
  change from a clean state (fresh profile, wiped emulator, fresh chain), dumping visible state
  after each step to compare byte for byte; screenshots (preferred for static states) or clips go
  on the PR (or stay local). Maps the full affected surface — not only diffed files — asking up
  front when scope is wide or unclear, and pairing with suite-ab-verify for broad regression
  coverage. Use for recording, capturing, screenshotting, clipping, "show nothing changed", "make
  sure nothing broke", or visual regression checks; also at perf-task-workflow's recording step.
  Not for perf (suite-perf-ab), bundles (suite-bundle-ab), lazy-load checks (perf-code-splitting),
  suite-native, or authoring e2e tests.
---

# Record a change, before and after

The deliverable is a claim a reviewer can check without running anything: _this flow behaves the
same with and without the change_ (or: _here is the one thing that differs_). Screenshots or clips
illustrate the claim; screenshots are easier to compare side by side for static states, layouts,
or many flows, while clips suit transitions, loading states, or pointer interactions. The proof is
the pair of dumps: what was on screen after every step, written by the same script on both builds
and compared with `cmp`. A clip or screenshot alone proves little, because nobody diffs media by
eye.

Everything runs through one script, `scripts/rc.sh` (run it with no arguments for its commands). It
builds and keeps both revisions, starts the emulator and the chains, replays a flow under the
recorder and compares the dumps. Its helpers do the building, serving, launching and recording:
`web-e2e.sh`, `desktop-e2e.sh`, `tenv.sh` and the recorder, in the suite-skills repo's `shared/e2e/`
beside the other skills that use them (`scripts/e2e/` keeps wrappers at the old paths; `rc.sh init`
checks them).

## Ground rules

- **One plain command, sandbox off**, from inside the worktree: `bash
  ~/.claude/skills/record-changes/scripts/rc.sh <cmd> <WORK> …`. Docker, localhost and Chrome are all
  outside the sandbox. Never call docker, curl, kill or mv by hand for this: those stop the session
  for an approval, the subcommands do not.
- **`WORK` lives under `/private/tmp/claude/<task>/`**, not in the session scratchpad: the
  scratchpad is wiped when the session restarts, and the kept builds are what make a re-record cheap.
- **One app at a time on the machine.** CDP port 9222 and the heavy-work lock are shared with other
  sessions: `run` waits for another session's app or suite-perf-ab exploration on 9222 (its lease) before
  it takes the machine, and holds the port until `rc.sh quit`; one that takes the port while `run` builds
  and seeds makes `run` stop (it never waits holding the machine): run it again. If `run` reports a port
  taken outside these skills, or :8000 taken, use another web port (`PERF_WEB_PORT=8003` on every command of
  the run) or ask the user; do not kill someone else's app.
- **The emulator: reuse it or start one, without asking.** `run` reuses whatever emulator container
  is up (this rig's, `tenv.sh`'s, another session's) and starts its own when none is. There is only
  ever one, since Suite always talks to the bridge on 21328. With a device or a chain (and desktop
  with `RC_DEVICE=none`, which stops it), `run` holds the emulator from before its wipe until
  `rc.sh quit`, so the sessions of these skills (record-changes, perf-code-splitting's checks,
  suite-perf-ab, suite-bundle-ab) wait for each other instead of wiping it under each other. While
  another session has it, `run` gives the machine back and waits for the emulator holding nothing
  (`the emulator is busy (…)`), then takes both again. When `run`
  still warns that another app is on the bridge, that app is outside these skills (a manual Suite, a
  Playwright e2e run): go on, check the clip and record again if it shows a disconnect.
  `RC_DEVICE_KEEP=1` uses the running emulator as it is, with no wipe or re-seed. That is fine for
  flows whose state is synthetic (step 3).
- **`run` holds the machine until `quit`.** Before it starts the app it waits for the
  machine-wide heavy-work lock (other sessions' builds, app checks and timed perf sessions), and its app
  keeps it until `rc.sh quit`, as builds do; quit as soon as the clips are saved.
- **Long steps in the background** (`pair`, `build`: about a minute per web build, two or three per
  desktop build) and wait for the completion notice. A build waits its turn for the machine-wide
  heavy-work lock that other sessions' builds and checks take; it prints `[lock] waiting` while it
  does. Builds go to the build cache every skill shares (`shared/builds.ts`: a clone of the main
  checkout per commit, built there), so a commit another session or skill built is reused, and this
  checkout is never switched: edit and commit in it while a build or a run goes on. A build of `HEAD`
  needs a clean tracked tree, so the build has a commit to name.
- **Questions only up front, none mid-run.** Three things may be asked before any build:
  1. **testing scope** when the change has a wide or indirect blast radius (compiler/bundler/config,
     allow-list removal, dependency upgrade, shared primitive/provider) or the request is broad or
     ambiguous ("make sure nothing broke", "prove nothing changed") — rather ask than silently run
     an incomplete diff-only subset ([references/shared/testing-scope.md](references/shared/testing-scope.md));
  2. a rebase when the branch is far behind (step 1);
  3. synthetic state when a real wallet cannot reach the affected code (step 3).
     Ask all applicable ones in one up-front message, together. After that, choose, go on, and report
     the choices at the end. In an unattended/autopilot run with no user to answer, never shrink a
     wide-impact PR to diffed files alone: cover the full affected surface (pairing with
     `suite-ab-verify` / broader E2E) and report any untested areas honestly. The GitHub sign-in for
     the upload never blocks (step 8).

## 1. Pin the two revisions

- **After** is the commit that holds the change. **Before** is its parent (`<sha>~1`) when the PR has
  one commit per change, so every clip isolates one change. For a whole PR in one clip, before is
  the merge-base with the target branch.
- Use SHAs, not `origin/develop`: another session's fetch moves that ref in the middle of a run.
- **Check how far behind the target it is**: `rc.sh behind <after-sha>` (`pair` runs it too).
  Past `RC_BEHIND_MAX` (default 100 commits) it says SUGGEST REBASE. Then ask the user, up front,
  whether to rebase the branch first, because rebasing rewrites it and needs a force-push. Without a
  yes, record as it is and say in the comment which base the clips ran on. An old base builds as it
  is: the build cache installs each revision for its own `yarn.lock` (fetching what the main checkout's
  cache lacks) and regenerates the generated, gitignored assets.
- If the branch is rebased while you work, the SHAs are gone. Resolve them again from `git log`
  before any rebuild, and say in the PR comment which clips were recorded against the old base.

## 2. Map the full affected surface and choose flows

Read [references/shared/testing-scope.md](references/shared/testing-scope.md) first. A flow is
worth capturing only if the affected code actually runs in it, **and** "affected code" is not
limited to `git diff`:

- **Direct changes:** trace changed function → its callers → the thunk, middleware or component →
  the screen and the action that triggers it.
- **Indirect / wide blast-radius changes:** when the PR changes a compiler, bundler, build config,
  allow-list (such as `REACT_COMPILER_PATHS`), dependency, CSP/headers, or a widely shared
  primitive, hook, or root provider, **untouched** files and packages become newly affected at
  runtime. Enumerate them by comparing base vs PR before picking flows. A handful of visual flows
  covering directly edited components proves only those flows — it does **not** prove "nothing
  broke" across dozens of untouched newly affected packages.
  - When the blast radius is wide or the user's scope is unclear, **ask up front** with the full
    grouped list of affected areas: full affected surface (pairing `suite-ab-verify` / broad
    Playwright E2E + live state-transition checks + targeted before/after screenshots or clips) vs
    a specific subset.
  - For compiler, memoization, hook, or state changes, exercise **repeated state transitions**
    (toggle on/off, switch tabs/ranges/accounts, edit & resubmit), not just first paint, so stale
    state surfaces if present.

Check the conditions on the way, because they are where a flow silently misses the code:

- Testnets and regtest fetch no fiat rates (`isTestnet` returns early), so anything about rates
  needs a mainnet coin.
- Electrum code runs only with a custom Electrum backend, which only the desktop app can use.
- Pending-transaction code needs an unconfirmed transaction: send one on regtest, do not mine yet.
- Code in a worker, in connect or in the desktop main process still shows through the UI, but only
  on the target that hosts it.

**Screenshots vs clips:** pick whichever lets a reviewer verify the flow fastest (and honour the
user's preference when stated):

- `RC_CAPTURE=shots` (screenshots via `shot(page, '<step>')` in `flows/lib.mjs`, no video recorder):
  preferred for static layouts, states, or large sets of flows that are easier to inspect side by
  side.
- `RC_CAPTURE=clip` (default, `.mp4` with visible pointer) or `RC_CAPTURE=both`: use when motion,
  transitions, loading indicators, or multi-step interactions make a clip more informative.

**Dev servers and `vite preview` / `vite build`:** `rc.sh` builds and serves production Webpack
bundles (`plain` profile). When the user also asks to verify dev servers (`yarn suite:dev`,
`yarn suite:dev:vite`, desktop dev) or `vite preview` / `vite build`, run those from the worktree
following `suite-env`'s [references/shared/environment.md](references/shared/environment.md) and
`suite-env`'s traps (isolate desktop dev's `appData` so the user's real desktop profile is untouched,
and test raw `vite build` separately when Vite config or aliases changed).

Say per flow which change or affected area it covers. Several changes can share a flow, and one
change may need two. When no UI path reaches a change (a pure refactor of a rarely hit branch), do
not capture decorative media: say what unit or compiled test covers it instead. Check the claim
afterwards too: dump the store slice or the visible value the change produces, so the dump shows
the code ran (for example the stored rates, not only the rows).

## 3. Pick the environment

| Need                                                                                                                                  | Environment                                                                                | How                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Real history, fiat rates, many transactions                                                                                           | Bitcoin mainnet with the emulator's all-all seed (legacy account #1 has 100+ transactions) | default: `RC_CHAIN` unset, `networks: ['btc']` in setup                                                 |
| Sending, pending → confirmed, a known balance                                                                                         | regtest (blockbook on `localhost:19121`)                                                   | `RC_CHAIN=regtest`, fund and mine through `tenv()`                                                      |
| Electrum backend                                                                                                                      | electrs regtest on `127.0.0.1:50001`, desktop only                                         | `RC_CHAIN=electrs`, `rc.sh env electrs-fund` / `electrs-mine`                                           |
| No device, or the shared emulator keeps being taken by other sessions                                                                 | a wallet seeded through Suite's automation tools                                           | `RC_DEVICE=none` with `flows/setup-synthetic.mjs` (`references/environments.md`, "Synthetic state")     |
| State the real wallet cannot reach (a stake, a yield position, a balance on the all-all seed; an API that refuses a localhost origin) | synthetic state on top of any of the above                                                 | store dispatches and `page.route` mocks from the flow (`references/environments.md`, "Synthetic state") |

Live backends change under you (confirmations, today's price, a new transaction on a shared seed):
mask those values in the dump. Details, commands and traps: `references/environments.md`; the machine
every suite skill shares (the tenv container, the emulator, the bridge, port 9222, the locks):
`references/shared/environment.md`.

**Synthetic state, when reaching the real state is hard.** A real wallet matters when the change is
in how the state arrives: sync, discovery, backends, signing, a thunk's sequencing. When the change
is in how existing state renders (a component, a selector, styling), a faked store slice exercises
the same changed code. It is also deterministic, so the dumps need no masks. Faking means
dispatching the actions that the real sync dispatches, and mocking unreachable endpoints with
`page.route` from the same e2e mocks the repo's tests use. Decide while tracing (step 2):

- **Warn and ask first**, in the up-front question. Say what the real path would need (a funded
  stake, an API that answers localhost) and what would be faked. If no one answers, because the run
  is unattended, go synthetic for a render-only change and real for anything else.
- **Fake in the flow, not in setup.** A fake must come after any real update that overwrites it.
  For example, `updateAccount` re-syncs staking positions, so dispatch the position last. Wrap each
  step's inputs in `hold()`: it re-applies them until they hold for two checks in a row, so a live
  sync landing mid-step cannot change what the dump reads.
- **Dump the fake inputs too** (the dispatched amounts, the mocked vault), and say in the comment's
  "what it does" column that the state is synthetic and which part.
- **Pin anything random per instance.** A/B experiments are keyed by the random instance id, so pin
  them with the message system's inclusion override in setup. Otherwise the two runs may render
  different pages.

## 4. Build and keep both revisions

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh init /private/tmp/claude/<task>
```

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh pair /private/tmp/claude/<task> web <pair> <before-sha> <after-sha>
```

`<pair>` names the two revisions being compared (`i31123` for one issue's commit, `pr` for a whole
PR). `pair` keeps the builds under the labels `<pair>-before` and `<pair>-after`: a label names a
build of one commit in the shared build cache (`rc.sh ls` lists them with their commits and clones),
so a re-record never rebuilds. A build of `HEAD` needs a clean tracked tree; each build frees the
heavy-work lock when it ends. Use `desktop` for the desktop app; build only the targets a flow needs.

A PR with one commit per change gets one pair per commit. The same flow file can run on several
pairs: every clip and dump carries its pair's name (`<pair>-<flow>-before.mp4`), so nothing is
overwritten. Names are lowercase letters, digits and dashes, and `<pair>-<flow>-before` must fit 48
characters.

## 5. Write the setup and the flow

`init` copies two templates into `<WORK>/flows/`: `setup.mjs` (onboarding and state, not recorded)
and `flow-example.mjs` (the recorded steps). Copy the example to `flow-<flow>.mjs`; `<flow>` names
what the capture shows (`txlist`, `send`). `flows/lib.mjs` gives `connect`, `onboard`, `click`,
`type`, `aim`, `dispatch`, `state`, `waitForDiscovery`, `tenv`, `pressYes`, `rc`, `text`, `texts`,
`dump`, `shot`, and for synthetic state `enableAutomationTools`, `suiteTool`,
`pinExperimentVariant` and `hold`. A flow must call `dump()` (and `shot(page, '<step>')` under
`RC_CAPTURE=shots` or `both`): `run` fails one that leaves no dump or expected capture.

To write a flow against the real app, start it once with setup only and leave it up:

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh run /private/tmp/claude/<task> web <pair>-after /private/tmp/claude/<task>/flows/setup.mjs
```

Then run the flow against it, unrecorded, as often as needed (its dump goes to
`out/trial-<flow>.json`):

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh trial /private/tmp/claude/<task> web /private/tmp/claude/<task>/flows/flow-<flow>.mjs
```

Or look around with the `chrome-devtools-electron` MCP, which attaches to the same port 9222. Find
testids in the repo's e2e page objects rather than guessing.

What makes a flow good evidence:

- **Every click goes through `click()`**, typing through `type()`. CDP input draws no cursor;
  `click()` first scrolls the target into the middle of the viewport and parks the recorder's pointer
  on it, so a viewer sees what was clicked. A click on something off screen looks like the page
  changed by itself.
- **Collect after every step** what a user would read there (rows, headers, totals, the modal's text),
  and the store slice where the change lives, into one object, and `dump()` it once at the end: each
  call replaces the flow's dump, so dumping per step keeps only the last one
  (`assets/flow-example.mjs` does it this way). Point the pointer at what you collect (`aim`), so the
  clip shows the same content.
- **Wait for the thing, not for time**: a testid, a row count, a store condition. A fixed sleep that
  is too short on one build is the usual cause of a false difference.
- **Mask what differs between any two runs** before dumping: clock times, confirmation counts,
  today's price and percent change. Mask the narrowest pattern; a broad mask hides real differences.
- **Keep setup out of the clip** and the clip under about 90 seconds. Start each flow from a known
  screen (click the dashboard first), since a flow may run after another one.
- **The same script on both builds.** Never branch on the variant.

## 6. Record both and compare

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh run /private/tmp/claude/<task> web <pair>-before /private/tmp/claude/<task>/flows/setup.mjs /private/tmp/claude/<task>/flows/flow-<flow>.mjs
```

Then the same with `<pair>-after`, then:

```bash
bash ~/.claude/skills/record-changes/scripts/rc.sh compare /private/tmp/claude/<task> <pair> <flow>
```

Each `run` starts clean: this WORK's apps (web and desktop) are quit, the profile is fresh, the
emulator is wiped and seeded (unless `RC_DEVICE_KEEP=1`), and the chain is recreated when `RC_CHAIN` names one. It removes
every given flow's earlier clip, screenshots and dump when it starts, so a failed run can never pass off old files as new.
It prints which build it uses with its commit: keep those two lines, they are the proof of what
each capture ran. Several flows can follow one setup in one `run`; put a flow that needs its own clean
state in its own `run`. Environment settings go in front of the command (`RC_CAPTURE=shots bash
…/rc.sh run …` or `RC_CHAIN=regtest bash …/rc.sh run …`); a clip is capped at `RC_SECONDS` (default 300, at most 600).

`record-stop` prints each clip's length. A clip much shorter than its flow means the window stopped
painting (it was covered by another window): bring nothing in front of it and record again.

## 7. When the dumps differ

`compare` exits 1 and lists the paths that differ. Decide which of three it is, and never report
"identical" on anything but exit 0:

- **Run-to-run noise** (a time, a count that moved, a row that had not loaded): mask it or fix the
  wait, then record **both** builds again. To tell noise from a real difference, record the same
  build twice and compare those dumps.
- **An intended difference** (the change is meant to alter this): keep it, and make it the headline
  of the comment: what differs, where in the clip, and why it is intended.
- **A regression**: this is what the recording is for. Fix it in the code as a fixup to the commit
  that introduced it (`git commit --fixup=<sha>`) and run the package's checks. Then rebuild only
  the after side, from the revision that is the fixed commit and nothing later:
  - the commit is the branch head: `rc.sh build <WORK> <target> <pair>-after` builds HEAD, fixup
    included;
  - the commit has others on top: autosquash locally first (`git -c core.fsmonitor=false rebase
    --autosquash <base>`), take the rewritten commit's new SHA from `git log` and pass it:
    `rc.sh build <WORK> <target> <pair>-after <new-sha>`. Later pairs' SHAs changed too; update
    state (`perf-task-workflow.sh sync` or `STATE.md`).

  Record after again and compare. The local branch now differs from the pushed one: pushing it is a
  force-push, which is the user's call unless they already allowed it. Until then the comment says
  what was found, that the clip shows the fixed commit `<sha>`, and that the fix is not on the PR
  yet.

## 8. Attach to the pull request

`rc.sh collect <WORK> tmp/pr-<n>` copies clips, screenshots and dumps into the worktree's gitignored
`tmp/`, because the upload tool reads only files under the workspace root.

GitHub has no API for attachments: upload through a browser that is signed in, then put the
returned asset URLs into one PR comment (`references/upload.md` has the steps and the polling
script). Use `assets/ui-check-comment.md` as the shape: what was compared and how, explicit coverage
vs untested affected areas, one row per flow with the change it covers and the verdict, the
screenshots or clips side by side, then the caveats. Keep a single "UI check" comment per PR and
patch it when a flow is added — preferably via
`pr-deliver comment --key ui-check --agent "<Model> <Version>" --body-file <file>`, following
`trezor-suite`'s `skills/github-write-actions/SKILL.md`.

**The sign-in never blocks the work.** If the browser is not signed in, tell the user once where to
sign in, keep the files in `tmp/pr-<n>/`, go on with the next flow or stage, and check again after
each later step. Upload everything pending as soon as the sign-in is there. If it never comes, the
final message lists the local files and says they are not on the PR.

## 9. Keep the evidence honest afterwards

- A capture shows the code as it was when run. When the code changes later (a review fix, a rebase
  onto a base that touches the same area), rebuild after and capture again, or say in the comment
  which capture predates which change. Do not leave an "identical" verdict standing over code it
  never ran.
- **Never claim "nothing broke" or "complete" over untested affected areas.** Lead with what was
  runtime-tested vs static/compile-only vs not tested (untouched newly affected packages, branches
  that never occurred, targets or environments not run) per
  [references/shared/testing-scope.md](references/shared/testing-scope.md).
- After each flow, write its state to `<WORK>/STATE.md`: revisions, builds, affected areas covered
  and remaining, flows done, verdicts, asset URLs, the comment id, what is pending. A compaction or
  a restart then loses nothing, and the next flow starts by reading it.

## 10. Clean up

`rc.sh quit <WORK>` (apps and lock); at the end of a batch, when no other session needs the emulator,
`rc.sh env down` (the machine's one tenv container, `suite-tenv`, and this rig's electrs; it refuses while
another session holds the emulator). Then check
`git status -sb`: the branch is back and the tree is clean apart from the gitignored `tmp/` and build
folders. Keep `WORK`: the builds make the next re-record a two-minute job. Last,
`bash ~/.claude/skills/suite-env/scripts/suite-env.sh cleanup --session` lists what this session added to the shared homes and what of
it goes: tell the user the total and suggest the removal unless more re-records are coming (`cleanup --session --yes`
when they agree); then `cleanup --yes` removes the shared clones unused for a day whose branch is gone. Leave the upload browser
open only if more uploads are coming, and say so, since its profile holds the user's session.
