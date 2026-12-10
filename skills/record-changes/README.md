# suite-record-changes

> **Status: alpha.** Shared for early testing. Expect rough edges, and please report what breaks.

An [Agent Skill](https://agentskills.io) that records **before/after UI clips** of a **Trezor
Suite** change, for the web app and the Electron desktop app. It shows that a flow behaves the same
with and without the change, or exactly what differs.

The proof is not the video. One scripted flow runs on a production build without the change and on
one with it, starting from the same clean state. After every step it dumps what was on screen, and
the two dumps are compared byte for byte. The clips illustrate that comparison for a reviewer.

## What it does

- **Builds and keeps both revisions** (`rc.sh pair`) as production builds, so recording again later
  takes minutes, not a rebuild. It warns when the branch is far behind its target and suggests a
  rebase first.
- **Starts each run from a clean state:**
  - a fresh browser or Electron profile;
  - a wiped trezor-user-env emulator with the all-all seed. It reuses a running emulator or starts
    its own, and warns when another session's app shares the bridge. Or no device at all: a wallet
    seeded through Suite's automation tools (`setup-synthetic.mjs` with `RC_DEVICE=none`);
  - optionally a fresh regtest or electrs chain.
- **Replays a flow** (Playwright over CDP) under a recorder:
  - every click shows a visible pointer and a ripple;
  - the flow dumps the visible state and the relevant store slice after each step.
- **Compares the dumps** (`rc.sh compare`): either identical, or a list of the values that differ.
  A difference is then sorted into run-to-run noise, an intended change, or a regression to fix as
  a fixup.
- **Can fake state the real wallet cannot reach,** after asking first: a stake, a yield position, a
  balance, mocked endpoints, or a pinned A/B experiment. This suits changes in how existing state
  renders.
- **Attaches the clips to the PR** in a single "UI check" comment, uploaded through a signed-in
  browser. Without a sign-in, the clips stay local.

## What it will not do

It doesn't:

- record suite-native;
- write Playwright e2e tests for the repo.

## Requirements

|                                                                                               |                                                                                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A `trezor-suite` checkout or worktree with `node_modules` matching the revisions' `yarn.lock` | builds run in it                                                                                        |
| macOS, bash, Node.js, git                                                                     | `rc.sh`, its helpers in the repo's `shared/` and the flow scripts. Kept builds are `clonefile()` copies |
| Xcode command line tools (`swiftc`)                                                           | the desktop recorder (`shared/e2e/frames2mp4.swift`, compiled once per run folder)                      |
| Google Chrome                                                                                 | the web app and its recording (CDP port 9222)                                                           |
| Docker Desktop                                                                                | the trezor-user-env emulator and the regtest and electrs chains                                         |
| The `gh` CLI, and a browser signed in to GitHub                                               | posting the PR comment and uploading the clips                                                          |

Run `rc.sh` with the agent's sandbox off: it needs Docker, localhost and Chrome.

## Install

The skill lives under `skills/record-changes/` in the
[suite-skills repo](https://github.com/cermakjiri/trezor-suite-skills), and its scripts reach the repo's `shared/`
(the locks, the tenv client, the worktree prep), so clone the repo and link the skill instead of copying the folder:

```bash
git clone https://github.com/cermakjiri/trezor-suite-skills.git ~/dev/trezor-suite-skills
ln -sfn ~/dev/trezor-suite-skills/skills/record-changes ~/.claude/skills/record-changes
ln -sfn ~/dev/trezor-suite-skills/skills/record-changes ~/.copilot/skills/record-changes
```

The repo's README ("Symlink setup") links every skill at once. Start a new session, then check it is there by
typing `/record-changes`.

## Use it

Run your agent from the `trezor-suite` checkout. The skill triggers on intent:

- `record before/after clips for https://github.com/trezor/trezor-suite/pull/<n>`
- `show that nothing changed in the send flow`
- `re-record after the fix`

The script also runs by hand:

```bash
RC=~/.claude/skills/record-changes/scripts/rc.sh
W=/private/tmp/claude/<task>

bash $RC init $W
bash $RC behind <after-sha>                                   # suggests a rebase when far behind
bash $RC pair $W web pr <before-sha> <after-sha>              # keeps pr-before and pr-after
bash $RC run $W web pr-after $W/flows/setup.mjs               # app stays up, to write a flow
bash $RC trial $W web $W/flows/flow-<flow>.mjs                # the flow, unrecorded
bash $RC run $W web pr-before $W/flows/setup.mjs $W/flows/flow-<flow>.mjs
bash $RC run $W web pr-after  $W/flows/setup.mjs $W/flows/flow-<flow>.mjs
bash $RC compare $W pr <flow>
bash $RC collect $W tmp/pr-<n>
bash $RC quit $W
```

- **Settings for `run`:** `RC_DEVICE` (emulator model, or `none`), `RC_DEVICE_KEEP=1` (use the
  running emulator as it is), `RC_CHAIN` (`regtest`, `electrs`), `RC_SECONDS`, `RC_CSP`.
- **Web port:** `PERF_WEB_PORT` when port 8000 is taken. Set it on every command of the run.
- **Where to read more:**
  - `SKILL.md` has the method.
  - `references/environments.md` covers the backends, synthetic state and the traps already met.
  - `references/upload.md` covers attaching the clips to a PR.
