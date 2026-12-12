# The machine's shared environment

Every suite skill on this Mac shares one trezor-user-env container, one emulator, one bridge on
`127.0.0.1:21328`, one CDP port `9222` and one heavy-work slot, with the other skills and with other
agent sessions running at the same time. This page is the one description of them; each skill's own
references add only its commands. Everything here needs the Bash sandbox off (the Docker socket and
local WebSockets are denied inside it).

## Contents

- Who uses what
- The tenv container
- Regtest
- The emulator
- The bridge on 21328
- CDP port 9222
- The build cache
- Worktrees' node_modules
- The locks

## Who uses what

| Resource                         | Taken by                                                                                                                                                                                                  | Guarded by                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| the CPU and disk (heavy work)    | production builds, the A/B pipelines' installs, timed perf sessions, load boots, recordings, an app being checked                                                                                         | the `machine` lease `/private/tmp/claude/perf-heavy.lock`     |
| the emulator, its bridge, chains | every wipe, re-seed, chain reset or container removal, and every session relying on the seeded device                                                                                                     | the `emulator` lease `/private/tmp/claude/tenv-emulator.lock` |
| CDP port 9222                    | the app an agent's MCP attaches to: `web-e2e.sh serve`, `desktop-e2e.sh run`, `rc.sh run` (until `rc.sh quit`), `suite-env launch` (until `suite-env quit`), suite-perf-ab's `open.mjs` (until it closes) | the `cdp` lease `/private/tmp/claude/cdp-9222.lock`           |
| the tenv container               | `up` of any skill (it reuses a running one), `down` (refused while another session holds the emulator)                                                                                                    | the `tenv-up` queue lock, the emulator lease                  |

## The tenv container

There is one trezor-user-env container per machine, `suite-tenv`. Every skill's `up` first reuses
whatever container already publishes the controller port 9001: another session's, the QA harness's
`qa-trezor-user-env`, the user's own `trezor-user-env.mac`. Only with none does it start `suite-tenv`,
under a lock, so sessions starting at once get one container.

| Skill                           | Start                                                       | Remove           |
| ------------------------------- | ----------------------------------------------------------- | ---------------- |
| suite-env (and external skills) | `suite-env/scripts/tenv.sh up [--repo <dir>] [--pull]`      | `tenv.sh down`   |
| record-changes                  | `rc.sh env up [--pull]` (`rc.sh run` does it when needed)   | `rc.sh env down` |
| perf-code-splitting             | `tenv.sh up [--pull]`                                       | `tenv.sh down`   |
| suite-perf-ab, suite-bundle-ab  | `node <suite-perf-ab>/rig/tenv.mjs up [--regtest] [--pull]` | `tenv.mjs down`  |

- **Ports.** macOS has no host networking (the repo's compose files use `network_mode: host`, which
  Docker Desktop on macOS lacks), and a port cannot be added to a running container, so `suite-tenv`
  publishes every port any skill needs from the start:

  | Port  | What                                                             |
  | ----- | ---------------------------------------------------------------- |
  | 21328 | the bridge Suite talks to                                        |
  | 9001  | the websocket controller (`emulator-start`, `emulator-setup`, …) |
  | 9002  | the dashboard                                                    |
  | 9003  | the `trezor-emulator` MCP (SSE, `/sse`)                          |
  | 6080  | the dashboard's emulator view (noVNC)                            |
  | 19121 | the regtest blockbook (Suite's default regtest backend)          |
  | 19021 | the regtest blockbook's backend                                  |
  | 18021 | the regtest bitcoind RPC                                         |

  A reused container may lack some of them (the 6080 view, the regtest ports); `up` warns.

- **Image.** The one `docker/docker-compose.suite-ci-e2e.yml` pins, when it is pulled; else the newest
  local `trezor-user-env` image, with a `WARNING`; with none at all `up` stops. It never downloads the
  ~5.5 GB image unasked: `up --pull` or `TENV_PULL=1` fetch the pin, `TENV_IMAGE=` overrides it. Every
  session shares the one emulator, so its version is not part of a comparison.
- **Docker Desktop.** `up` starts it when it is not running and waits for `docker ps`, not `docker info`
  (Docker Desktop answers `docker info` while its engine still returns HTTP 500, and an empty image list
  from a half-started engine would read as "nothing pulled"). Start it in the background
  (`open -g -a Docker`): on 2026-10-14 ⌘Q with its window focused quit it mid-plan, and every later
  session failed ("cannot reach ws://127.0.0.1:9001"); its log
  `~/Library/Containers/com.docker.docker/Data/log/host/electron-ui-console-*.log` says "keyboard
  shortcut used: quitApp". When sessions start failing at the emulator, check `status` first.
- **A published port proves nothing.** Docker publishes ports before the container serves them; the
  controller client retries the WebSocket handshake itself.
- **The `trezor-emulator` MCP** connects only when the container was up as the agent session started.
  Nothing in the session can reconnect it (the user can, `/mcp`); the skills' own commands (`tenv.sh`,
  `tenv.mjs`, `rc.sh env ws`) go through the controller instead.
- **Removing it.** `down` refuses while another session holds the emulator (`--force` overrides). It
  removes `suite-tenv`, its regtest sidecar and stopped containers of the names the skills used before
  there was one (`trezor-user-env-perf`, `rc-tenv`, `perf-ab-tenv`), never a running container someone
  else started.

## Regtest

- A regtest chain (`ghcr.io/trezor/trezor-user-env-regtest`, a bitcoind and a blockbook) runs in the
  tenv container's network namespace as `suite-tenv-regtest`. Suite reaches its blockbook on
  `http://localhost:19121`; the controller's `regtest-send-to-address` and `regtest-mine-blocks` reach its
  bitcoind.
- A chain another container already serves on 19121 is used as it is. trezor-user-env's own compose runs
  one (`trezor-user-env-regtest`): a `suite-tenv` started beside it leaves the regtest ports to it and
  reaches its bitcoind through the host (`REGTEST_RPC_URL=http://host.docker.internal:18021`, as that
  compose does). The skills never reset a chain they did not start, so a run that needs a fresh chain
  stops and says so: stop that chain, or wait.

## The emulator

- **One per machine.** Suite, web and desktop, always talks to the bridge on 21328, so there is no
  second, parallel emulator. Whoever wipes or re-seeds it holds the `emulator` lease first; another
  session wanting it waits (`[lock] waiting … for the emulator, held by: …`). Holders: `rc.sh run` with a
  device or a chain (until `rc.sh quit`), `tenv.sh device` (until the drivers' `quit` / `release` or
  `tenv.sh device-off`), suite-perf-ab's sessions, `open.mjs` and `tenv.mjs prepare`, suite-bundle-ab's
  `prep.mjs --device` and `boot.mjs --device`.
- **A wipe disconnects every app on it.** It gives the device a new id; another session's app shows
  "Acquire error Initialize failed" and the switch-device screen, and a device profile prepared against
  the old id stops matching.
- **Never poll the emulator screen during a device prompt** (`emulator-get-screen-content`, the MCP's
  screenshot): it broke a signing session in the QA harness. Wait for the prompt in Suite's store
  (`buttonRequests`) and press yes through the controller.

## The bridge on 21328

- **The desktop app takes whatever answers on 21328.** Its main process checks the port before it starts
  its bundled bridge (`suite-app/desktop-app-main/src/modules/bridge.ts`): launched before tenv's bridge
  is up, it owns the port and never sees the emulator. So the device comes first, then the desktop app
  (`tenv.sh device` before `desktop-e2e.sh run`; `rc.sh run` and the rigs keep that order). Docker
  publishes 21328 for as long as a tenv container runs, its bridge started or not: with the bridge
  stopped, a desktop launch finds the port taken and nothing answering. An installed Trezor Suite holds
  the port too.
- **Origins.** The bridge admits hostnames ending in `localhost` (and `trezor.io`, `sldev.cz`), never
  `127.0.0.1`: keep a web page on `http://localhost:<port>` (or `http://suite.localhost`).
- **After `bridge-stop`** web Connect falls back to WebUSB until the page reloads.
- **"This Trezor is being used by another app"**: another session's app polls the same bridge.
  `lsof -nP -iTCP:21328` names it (sandbox off). A Playwright "Chrome for Testing" is another session's
  e2e run, a `Claude` process another session's `trezor-emulator` MCP.
- **A desktop app without a device must not reach 21328 while tenv runs.** There it would use tenv's
  bridge: with the emulator up, a "no device" app sees a device (`initialDeviceCount` 1); with it
  stopped, the bridge's enumerate takes about 4 s and BridgeTransport never registers during boot
  (it flipped the sign of a boot A/B's "loader gone" on 2026-12-11). So each such app runs its own
  bridge elsewhere:
  - **builds with Suite's `--bridge-port` switch** (trezor-suite 46181c7f25; e2e and plain profiles,
    launched with `--automation-tools`): an isolated `suite-env` launch (suite-states' seed mode; a
    plain `suite-env launch` without `--device` is not isolated and stays on 21328) and `rc.sh run` with
    `RC_DEVICE=none` pass `--bridge-port=21338` (`E2E_BRIDGE_PORT` to
    `desktop-e2e.sh run`) and check the main log for `Starting (Test: No, port: 21338)`. The switch is
    ignored in codesigned builds and without `--automation-tools`; a build has it when its `dist/`
    names `bridge-port`.
  - **older builds** fall back to holding the emulator with the emulator stopped for the app's life.
  - **suite-perf-ab's timed runs** (codesigned `release` builds, and no automation tools during
    timing): run.json `"bridgePort": 21338` builds every side as a variant with the port moved (three
    one-line edits found by their text, `shared/builds.ts` bridgePortVariant; the main bundle checked to
    keep no 21328). `preflight.mjs` blocks a synthetic desktop run while 21328 answers without it, and
    `run.mjs` warns when a synthetic session sees a device anyway.

## CDP port 9222

- The `chrome-devtools-electron` and `playwright` MCPs, as configured, attach to `127.0.0.1:9222` only,
  and record-changes' flows connect there too. Whatever listens there is the app the agent drives.
- The app launchers hold the `cdp` lease for their app's whole life, bound to their process, so a
  second launcher never leaves its agent's MCP on another session's app. One that holds nothing yet
  waits for the port before it takes the machine; one that already holds the heavy-work lock (after a
  `build` that kept it, inside `rc.sh run`) never waits with it: a busy port stops it and frees its locks,
  and it is started again once `lock.ts status` shows `cdp` free. `open.mjs` holds no machine and waits;
  `open.mjs --port=auto` opts out and takes the next free port (then point the MCP there).
- 9222 answering while nobody holds the lease is outside these skills, usually the user's Chrome or dev
  app: the launchers stop and say so. Ask the user; never kill it.
- Every app `web-e2e.sh serve` and `desktop-e2e.sh run` start (and so `rc.sh run` and `suite-env launch`) quits by
  itself after `E2E_APP_MINUTES` (default 90, up to 720) and frees what it held, so a session that ends without
  `quit` blocks the others for at most that long.
- `suite-env launch` takes the machine and, with a device, the emulator before the driver takes the port, and waits
  for the emulator at most 5 minutes while it holds the machine; then it lets the machine go and starts over once the
  emulator is free. Its app keeper (`shared/app-keeper.ts`) holds a CDP session of its own for the app's life, so the
  automation tools' gate (`window.automationTools`) is set on every page whoever navigates it.

## The build cache

`shared/builds.ts` (through `suite-env build` and `variant`) keeps one APFS clone per commit and profile in
`$PERF_AB_HOME/clones/<sha12>.e2e`, `.plain` or `.release` (codesign, suite-perf-ab's timed builds; its untimed
`preview` builds are `.plain`), built in place with CI's recipe; suite-bundle-ab and record-changes use the same clones. A clone is built by one session at a time (queue `clone-<name>`), each install and
yarn step holds the machine, and a clone serving an app (`.perf-ab-users/`) is never rebuilt or removed under it.
A new clone is copied from the nearest built clone of the same checkout, else the main checkout; its node_modules files
are hardlinks to one store (`yarn-global/store`, yarn's `hardlinks-global`) and its yarn zips APFS clones, so a built
clone costs about 1 GiB of its own either way, and its build.json records what each step took (`diskBytes`). A step that
rewrote a node_modules file in place would change it for every clone: installs skip build scripts for that reason.
`shared/cleanup.ts --auto` is the cleanup
every skill runs at its end and `builds.ts build` runs when a build lacks space: runs and a `KEEP` run's apps,
profiles and clones stay; a clone goes once it is unused for a day, no run active within a day names it and its branch
is dead (no open PR's head, no live branch's tip); unknown means keep. A checkout hidden in a run goes after a day unless
it holds work found nowhere else, and a store file a day after no clone links it. Without `--yes` it
only lists; removals are logged in `$PERF_AB_HOME/cleanup.log`. In suite-bundle-ab's home the same rule removes a run's
scratch (`load/apps`, `load/profiles`, `load/brcache`, `babel-cache`) after a day and its pre-shared-cache `clones/`;
its runs, `electron/` and `logs/` stay.

A session's share: `shared/cleanup.ts --session` (`suite-env.sh cleanup --session`) totals what the current agent
session (`shared/session.ts`: `$SUITE_SKILLS_SESSION`, else the harness's `$COPILOT_AGENT_SESSION_ID` or
`$CLAUDE_CODE_SESSION_ID`) added: the real disk of the clones it made or built in (build.json `madeBy`, `sessions`),
and du of its runs' app, profile and suite-bundle-ab scratch folders (clones and runs record each
session's uses in `.suite-skills-sessions`, a process with no session id as `-`). What it made goes unless it is in use,
a KEEP or live run names it, another session or a process with no session id used it within a day, a run another one
used within a day names it, or it is develop's tip; the decision is asked again under the
clone's lock. Its runs stay, outside its total; a clone another session made, and a folder made before the session used
its run, are left to the rule above. Every skill's last step shows this to the user, suggests the removal and runs
`--session --yes` when they agree.

suite-e2e (`shared/e2e-run.ts`) runs Playwright inside a clone, under its lock, with the author's `suite/e2e` mirrored
in for the run and the clone's own put back afterwards; its desktop runs get a `--user-data-dir` under the WORK, as
suite/e2e's own launcher removes the developer's desktop profile.

Known e2e flakes, by their signature: [flakes.md](flakes.md).

## Worktrees' node_modules

A trezor-suite worktree's `node_modules` is about 240,000 files (4.8 GiB) that a plain `yarn` writes again in every
worktree, plus 1.3 GiB of zips in its `.yarn/cache`. Linked instead (yarn's `nmMode: hardlinks-global`), each file is
a hardlink to a content-addressed store and the zips are shared, so a worktree costs well under 0.1 GiB of its own.
Measured on 2026-12-12 at develop with a developer's plain `yarn` (its allowlisted build scripts ran):

| Install                                                                      | Time  | Real disk                                         |
| ---------------------------------------------------------------------------- | ----- | ------------------------------------------------- |
| classic                                                                      | 43 s  | 6.4 GiB (4.8 GiB node_modules, 1.3 GiB zips)      |
| linked, empty store                                                          | 112 s | 6.3 GiB: the store's 4.4 GiB once, the zips       |
| linked, store filled                                                         | 60 s  | 1.4 GiB, the zips; 0.03 GiB with the shared zips  |
| node_modules and zips APFS-cloned from a checkout that has them, then `yarn` | 28 s  | 0.15 GiB; the clones are the worktree's own files |

Jest, ESLint with every rule, `tsc` and a web dev server compile work on linked files and leave the store as it was.
What writes a linked file in place changes it in every worktree that links it: an edit under node_modules (vim, for
one, saves a linked file in place) and, of the install scripts trezor-suite allows, detox's postinstall (it
rewrites its gradle wrapper; the same bytes at today's react-native). The next install anywhere that links that
package puts the store's copy back, the edit in the worktree that made it included. Never edit a file under a linked
node_modules. That is why worktrees link to a store of their own, never the build cache's, whose installs run no
script and whose files nobody edits. It lives in a home of its own, `~/.local/share/yarn-worktrees`
(`$YARN_WORKTREES_HOME`, worktree.ts `worktreesHome`): `global/` is yarn's global folder (the store in `global/store`,
its mirror in `global/cache`), `zips/` the shared cache folder. `cleanup.ts --auto` removes a file of either store a
day after nothing links it.
Switching a worktree between classic and linked, either way, makes yarn replace every file (73-76 s), never write
through a link.

- Worktrees the skills prepare: `node shared/worktree.ts install --repo WT --link` (perf-code-splitting's
  prepare-worktree.sh) sets what the `.yarnrc.yml` below sets, for its own install. A later plain `yarn` in that
  worktree writes classic node_modules again, unless that `.yarnrc.yml` is in place.
- Any other worktree (the Copilot app's, a hand-made one): a `.yarnrc.yml` in a folder above it. yarn reads every
  `.yarnrc.yml` from the project up to `/` and the project's own wins where both set a key; trezor-suite's sets
  none of these three (yarn 4.18, checked with `yarn config get` and an install). `enableGlobalCache`, which
  trezor-suite sets to false, cannot be changed this way. yarn never cleans a `cacheFolder` outside the project, so
  worktrees at other revisions keep their zips, but `yarn cache clean` in such a worktree empties it for all of them.

  ```yaml
  # ~/dev/satoshilabs/.yarnrc.yml on Jiří's Mac (every checkout and worktree below it); absolute paths: yarn reads ~
  # as a folder name
  nmMode: hardlinks-global
  globalFolder: /Users/<you>/.local/share/yarn-worktrees/global
  cacheFolder: /Users/<you>/.local/share/yarn-worktrees/zips
  ```

The environment variables `YARN_NM_MODE`, `YARN_GLOBAL_FOLDER` and `YARN_CACHE_FOLDER` do the same for one command,
and win over every `.yarnrc.yml`; never export them from a shell profile, nor write `~/.yarnrc.yml`: both reach the
build cache's clones (builds.ts takes `$YARN_GLOBAL_FOLDER` as its store). trezor-suite needs no change for any of
this.

## The locks

All of these are `shared/lock.ts` of the suite-skills repo. A holder of several takes them in this
order: a clone or checkout (`clone-<name>`, `tree-<hash>`), the machine, the emulator, CDP port 9222. A
wait out of that order is refused with exit 5 instead of risking two sessions waiting for each other.
Who holds and who waits:

```bash
node "$(cd -P ~/.claude/skills/suite-perf-ab/../.. && pwd)/shared/lock.ts" status
```

A lease is a directory; never `touch`, `rm` or `mkdir` a lock path by hand: a stray file at
`/private/tmp/claude/perf-heavy.lock` blocks every session's heavy work (the lock reports one, exit 4,
and leaves it for a person to remove).
