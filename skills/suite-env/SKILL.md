---
name: suite-env
description: >
  Get Trezor Suite running locally for hands-on or e2e work: cached production builds (web and desktop) of a commit,
  or of a PR's base, head and head rebased on current develop; the app launched with its automation tools on
  (`suite.*` through the Chrome DevTools MCP) on CDP :9222; a trezor-user-env emulator seeded with a test seed; and
  trezor-suite's own Blockbook mock (which counts the backend calls) or regtest. Use it whenever a task needs a Suite
  build up and reachable: walking through a PR's flows on web or desktop, building base and PR to compare behaviour,
  preparing an emulator and backend for an exploration or a Playwright run, or a "launch it with the tools on" step of
  a bigger workflow. Not for timing or profiling (suite-perf-ab), bundle size (suite-bundle-ab), before/after clips
  (record-changes) or lazy-loading PR checks (perf-code-splitting).
---

# suite-env

One command line for the machine side of a PR walkthrough. Everything it starts is shared with other sessions through
the locks in [references/shared/environment.md](references/shared/environment.md), so follow its rules rather than
starting apps, containers or servers by hand.

```bash
E=~/.claude/skills/suite-env/scripts/suite-env.sh   # or ~/.copilot/skills/…
W=/private/tmp/claude/pr-36028                       # the WORK dir: a scratch dir under /private/tmp/claude…
```

Run every command as one plain command with the sandbox off. `$W/work.json` keeps what was built, launched and
started, so a later session picks up from `bash $E status --work $W`.

## 1. Builds

```bash
bash $E variant 36028 --work $W --target web,desktop [--rebased]   # base, pr (and rebased) built and cached
bash $E build <rev> --target web                                    # one commit
```

- `variant` pins the PR's head, the base it branched from (the PR's diff is all that separates them) and, with
  `--rebased`, the head replayed onto the target branch's tip. It prints how far the target branch has moved on.
- Builds are cached per commit and profile in `$PERF_AB_HOME/clones/<sha12>.<profile>` and shared by every session:
  a second `variant` of the same PR takes seconds. A cold build of both targets takes about 10 to 15 minutes and holds
  the machine lock step by step.
- `--profile e2e` (default) is what suite/e2e runs against (desktop with `TEST_BUILD=true`); `plain` has no test knobs.
  Neither is a codesign build, so the automation tools are in both.
- Each build checks that its bundle names its own commit; `.suite-build/build.json` in the clone has the provenance
  and `.suite-build/logs/` the step logs.

## 2. The app

```bash
bash $E launch pr --work $W --target web                               # or a side: base, rebased; or any built rev
bash $E launch base --work $W --target desktop --device T3W1 --seed mnemonic_all
bash $E quit --work $W [--target web]
```

- It prints `READY … automation tools vN (12 tools)` once the page answered the tool discovery: the gate is on
  (`window.automationTools` on web through the app keeper, `--automation-tools` on desktop).
- Web is served on `http://localhost:<port>/` (8000, or the next free port when something else has it); desktop runs with its own profile in `$W/app-desktop/userdata`, never
  your dev profile.
- One app on CDP :9222 at a time across all sessions. A busy port is waited for while holding nothing.
- `--device MODEL` takes the emulator with the machine and sets the device up right before the app starts; the
  emulator stays held until `quit`. `bash $E device <MODEL> --work $W` sets up another device inside that hold.
  Never set a device up ahead of a launch with `tenv.sh device`: the launch would then hold the emulator while it
  waits for the port.
- Every app quits by itself after `--minutes` (default 90). Quit it yourself as soon as you are done: other sessions
  wait for the port, the machine and the emulator.
- At the end of the task, `bash $E cleanup --session` first: what this session added to the shared homes, its total,
  and what of it goes and why. A clone only this session needs goes, even one used just now or of an open PR (it
  rebuilds in minutes); one in use, named by a KEEP or live run, used by another session or a person since, or at
  develop's tip stays, and runs stay. Tell the user the total and suggest the removal; `bash $E cleanup --session --yes` once
  they agree (unattended: follow its marks). Then `bash $E cleanup --yes`: the cleanup every skill shares removes clones unused for a day
  whose branch is gone (no open PR's head, no live branch's tip), never one in use or a run's data. Without `--yes` it
  lists what would go and why ([references/shared/environment.md](references/shared/environment.md), "The build
  cache").

Drive and read the running app with the `suite-drive` skill.

## 3. A backend

```bash
bash $E backend mock eth --work $W        # trezor-suite's BlockbookMock from the PR's clone: eth, ltc, doge, ada, trx
bash $E backend regtest --work $W         # the shared regtest chain (never reset by these skills)
bash $E backend real --work $W            # the app's default backends, to confirm by hand
bash $E backend stop --work $W
bash $E backend drop --work $W            # the mock drops its connections: the app reconnects, as after an outage
bash $E backend block --work $W           # the mock pushes a new block (its BlockbookMock must have sendNewBlockNotification)
```

- The mock is the checkout's own `BlockbookMock` (its PR changes included), so the app and the e2e tests answer from
  the same fixtures. Point the app at its URL (`suite-states` does that for a state's backend).
- It writes every request's method to `$W/backend/backend-calls.jsonl`. On desktop the backends run in Electron's main
  process, which CDP does not show, so the mock is the only place that counts calls on both targets.
- Use the mock for anything you count or compare; real backends push new blocks and change the counts between runs.

## 4. Shared emulator CLI for external skills

Other skills (including ones in external skill repositories) that need the shared `suite-tenv` container and
machine-wide `emulator` lease without launching a Suite build through `suite-env.sh` use `scripts/tenv.sh`:

```bash
T=~/.claude/skills/suite-env/scripts/tenv.sh   # or ~/.copilot/skills/…
bash "$T" up --repo ../trezor-suite            # --repo (or TENV_SUITE_REPO) points at trezor-suite when called outside it
bash "$T" device T3T1 2-latest                 # acquires and holds the `emulator` lease for the caller's worktree
bash "$T" device-off                           # stops the emulator and frees the `emulator` lease
bash "$T" status                               # container, ports, lease and firmware summary
```

Do not call `tenv.sh device` ahead of `suite-env.sh launch --device` (section 2).

## 5. Dev servers, `vite preview` and raw `vite build`

`suite-env` builds and launches **production Webpack bundles** (`e2e` and `plain` profiles). When a task also asks to
verify dev servers (`yarn suite:dev`, `yarn suite:dev:vite`, desktop dev) or `vite preview` / `vite build`, run those
from the worktree while observing two critical rules (details in [references/traps.md](references/traps.md)):

- **Isolate Desktop dev's `userData`:** in dev mode, `initUserData()` targets `<appData>/@trezor/suite-desktop-local`,
  and Electron ignores `$HOME` for `appData` on macOS. Redirect `appData` into a scratch directory under
  `/private/tmp/claude/…` (for example via `app.setPath('appData', …)`) so the user's real desktop dev profile is never
  touched.
- **Test raw `vite build` separately from `vite preview`:** `yarn suite:build:web:preview` serves the **Webpack**
  production output via `preview.vite.config.mts`, not `vite build`. Whenever Vite config, plugins, or workspace
  aliases change, also test `yarn workspace @suite-app/web-app vite build --outDir /private/tmp/claude/…` against base
  — plugins scoped to `apply: 'serve'` pass dev and `vite preview` but fail `vite build`.

## When something fails

[references/traps.md](references/traps.md) lists the known failures by their symptom. Look there before working
around one by hand.
