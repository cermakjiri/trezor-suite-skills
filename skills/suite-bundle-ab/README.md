# suite-bundle-ab

> **Status: alpha.** Shared for early testing. Expect rough edges, and please report what breaks.

An [Agent Skill](https://agentskills.io) that compares the **production bundle** of two
**Trezor Suite** revisions, for the web app and the Electron desktop renderer, and measures whether
the app **loads faster**: the web app over real HTTP, the desktop app from its launch.

## What it does

**Bytes** (`scripts/ab.sh`)

- Builds both revisions as production webpack builds, each with the dependency tree its own
  lockfile declares, and proves it: the toolchain and every bundled package are checked against
  the checked-out `yarn.lock`, and the output must be a real production build.
- Reports the **boot set** (what a user downloads before the app renders), total JS and a
  per-chunk breakdown, in raw and gzip bytes, with what moved between the boot set and the
  on-demand chunks and which source areas did it.
- Can also compare the whole branch against its merge base (`--base`), isolate the React Compiler
  (`--compiler-control`), measure the uncommitted working tree (`--worktree`) and build in
  per-commit clones that never touch the working tree (`--clones`).
- Restores the checkout, the stash, earlier build output and `node_modules` afterwards, also when a
  build fails.

**Loading speed, web only** (`ab.sh --load`, then `scripts/load/`)

- Serves a release-profile build of each side over real HTTP with production cache headers and
  brotli, on `http://localhost:8000`.
- Starts a fresh Chromium for every boot from a prepared profile (a remembered wallet, or consent
  only): cold cache, Fast 4G, warm cache and 4x CPU.
- Times the loading screen, the `BundleLoader` and the first page, and records when the page chunk
  is requested and how many bytes cross the wire before the page shows.
- Runs sessions in ABBA order and calls a difference only when the sessions of the two sides
  separate (permutation p ≤ 0.1). A positive control holds the page chunk for 6 s to prove the
  instrument sees a delay.
- Proves in every session that the served build carries its own commit and not the other side's,
  and reports failed requests and timeouts per side.

**Loading speed, desktop** (`ab.sh --load --platform desktop`, then `scripts/load --platform desktop`)

- Builds each side's desktop app in the release profile (renderer and main process) and runs it
  unpacked with the Electron version its lockfile declares.
- Launches it on a copy of a prepared profile and times it from the process spawn: the main
  process until the window exists, the renderer spawn, the boot until the loading screen ends and
  the first page. A small hook preloaded into the main process records it; no test driver sits in
  the launch.
- Same ABBA sessions, statistics and commit proof as web; the positive control holds the
  renderer's entry chunk.

Both loading reports also read Suite's own lifecycle marks (`suite:init`, `suite:ready`,
`suite:interactive`) when a build sets them: each step A → B, the phases between them, a check of
the measures that give the steps a duration in Sentry, and `suite:interactive` as Sentry times it.

## What it will not do

Measure runtime CPU or rendering after the app has loaded (that is
[`suite-perf-ab`](https://github.com/cermakjiri/trezor-suite-skills/tree/main/skills/suite-perf-ab)), compare suite-native
bundles or dev builds, time builds or CI, or write the optimization.

## Requirements

|                                                                                                                                             |                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| A `trezor-suite` checkout with `node_modules` (`yarn`)                                                                                      | builds run in it, or in clones of it                                                                                                  |
| Node.js, bash, git                                                                                                                          | `ab.sh` and the zero-dependency scripts                                                                                               |
| [`suite-perf-ab`](https://github.com/cermakjiri/trezor-suite-skills/tree/main/skills/suite-perf-ab), its neighbour in the suite-skills repo | only for `--clones` and the loading part: they use its clones, its power gate and its statistics (the locks are the repo's `shared/`) |
| macOS on APFS                                                                                                                               | clones and browser profiles are `clonefile()` copies                                                                                  |
| Playwright Chromium (`yarn playwright install chromium`)                                                                                    | the loading part                                                                                                                      |
| Docker Desktop                                                                                                                              | only to prepare the remembered-wallet profile from a trezor-user-env emulator (`prep.mjs --device`)                                   |
| Electron's download cache (`~/Library/Caches/electron/…/electron-v<version>-darwin-<arch>.zip`)                                             | the desktop loading part; `node node_modules/electron/install.js` in a checkout fills it                                              |

Clones live in the build cache every skill shares (`~/.local/share/suite-perf-ab/clones`,
`shared/builds.ts`). Keep loading runs in `$BUNDLE_AB_HOME` (default `~/.local/share/suite-bundle-ab`,
`runs/<name>`), not in a temporary folder.

## Install

The skill lives under `skills/suite-bundle-ab/` in the
[suite-skills repo](https://github.com/cermakjiri/trezor-suite-skills), and its scripts reach the repo's `shared/`
(the locks, the tenv client, the worktree prep), so clone the repo and link the skill instead of copying the folder:

```bash
git clone https://github.com/cermakjiri/trezor-suite-skills.git ~/dev/trezor-suite-skills
ln -sfn ~/dev/trezor-suite-skills/skills/suite-bundle-ab ~/.claude/skills/suite-bundle-ab
ln -sfn ~/dev/trezor-suite-skills/skills/suite-bundle-ab ~/.copilot/skills/suite-bundle-ab
```

The repo's README ("Symlink setup") links every skill at once. Start a new session, then check it is there by
typing `/suite-bundle-ab`.

## Use it

Run your agent from the `trezor-suite` checkout. The skill triggers on intent:

- `did my last commit make the bundle bigger?`
- `how much of the boot set does this branch add?`
- `does this preload make the web app load faster?`

The scripts also run by hand:

```bash
SK=~/.claude/skills/suite-bundle-ab/scripts
bash $SK/ab.sh                              # HEAD~1 → HEAD, web + desktop
bash $SK/ab.sh --old <ref> --new <ref>
bash $SK/ab.sh --clones --load --platform web --out ~/.local/share/suite-bundle-ab/runs/<name>

L=$SK/load
OUT=~/.local/share/suite-bundle-ab/runs/<name>
node $L/prep.mjs --out $OUT --device        # remembered-wallet profile (wipes the emulator)
node $L/prep.mjs --out $OUT                 # consent-only profile
node $L/plan.mjs --out $OUT                 # cold, Fast 4G, warm, control
node $L/agg.mjs --out $OUT                  # → $OUT/load/report.md

# desktop: build with --platform desktop (or both), then
node $L/prep.mjs --out $OUT --platform desktop --device --keep-emulator
node $L/plan.mjs --out $OUT --platform desktop   # cold launch, warm launch, control
node $L/agg.mjs --out $OUT
```

`SKILL.md` has the method and how to read a result. `references/pitfalls.md` lists the ways this
repo has already produced confidently wrong numbers.
