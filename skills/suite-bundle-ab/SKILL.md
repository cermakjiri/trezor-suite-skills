---
name: suite-bundle-ab
description: >
  Compare production bundle size and load speed of two Trezor Suite revisions (default: current
  commit vs its parent) for web and the Electron desktop renderer: boot set, total JS and
  per-chunk deltas in raw and gzip bytes, plus real-HTTP web boots and desktop launches timed with
  Suite's lifecycle marks (suite:init, suite:ready, suite:interactive) in ABBA sessions. Use it
  whenever someone asks whether a change grew or shrank the bundle, wants lazy-loading,
  code-splitting, dynamic-import, preload or tree-shaking changes verified, asks what a dependency
  costs or why the app got heavier or slower to open, or claims a bundle or loading win (one that
  only moves bytes between chunks is worth catching). Triggers: bundle size or bloat, initial
  load, chunk or gzip size, "loads faster", time to first page, BundleLoader flash, desktop
  startup time. Production webpack output only. Not for runtime CPU or rendering after load
  (suite-perf-ab), suite-native, build or CI timing, or writing the fix.
---

# Suite production bundle A/B

Build two revisions, measure what they emit, and say — with numbers a reviewer can trust — what a
user actually downloads differently and, for web, whether the app reaches its first page sooner.

The measuring is easy. The work is (a) picking a metric that reflects what users wait for, (b)
proving both builds were really production builds of the revisions you think they were, made with
the dependencies those revisions declare, and (c) not being fooled by the several ways this repo
silently hands you the wrong bytes.

## Which part to run

- **Bytes only** (`ab.sh`) — the question is size: did the boot set or the total grow, did a
  dependency leave the boot set, what does a library cost. Minutes; inside the sandbox.
- **Bytes plus loading** (`ab.sh --load`, then `scripts/load`) — the question is time: does the
  change make web open faster or slower, does a preload/prefetch/lazy split pay off, does a chunk
  now sit on the critical path, does the BundleLoader still flash. Bytes alone cannot answer that:
  a change can add no byte and still save 250 ms (a preload moves a request earlier), or save 200 KB
  that no user waits for (an on-demand chunk). Builds take minutes, the boots ~15 min, outside the
  sandbox, in the background.
- **Desktop loading** (`ab.sh --load --platform desktop` or `both`, then `scripts/load` with
  `--platform desktop`) — the question is how long the Electron app takes from launch to its first
  page: the main process before the window exists (`dist/app.js`, its modules), the renderer
  process spawn, the boot set parsed from disk, the IPC waits and helpers before the loading screen
  ends. No network carries chunks there, so a preload or lazy split matters far less than on web;
  what moves desktop is main-process work, renderer parse/compile and what the boot awaits. A
  change to shared renderer code moves both platforms: run both.

Loading speed is not suite-perf-ab's job: that rig measures runtime CPU of an interaction on a
loaded app and serves builds through Playwright routes, which turn the HTTP cache off and bypass
network throttling. Report bytes and loading together, the bytes first.

## What a good run produces

- **Boot set** delta — the headline. Raw and gzip, absolute and relative.
- **Total JS** delta, so a "win" that just relocates bytes is visible as such.
- **Per-chunk breakdown** — what moved, what appeared, what vanished, and which source areas did it.
- Proof both builds were production and used their own revision's dependency tree, and a note on
  what could not be isolated.
- The working tree and any pre-existing build output left exactly as you found them, and
  `node_modules` re-installed for the restored checkout (with `--clones`: never touched).
- With `--load` (web): time to the first page per case, what the user sees on the way (the
  loading screen, the BundleLoader), when the page chunk is requested, bytes on the wire before
  the page, each A → B with its call, a positive control that landed, and the regressions first.
- With desktop loading: time from the launch to the first page, split into the main process, the
  renderer spawn and the renderer boot, each A → B with its call, the Bridge the app found, and a
  positive control that landed.
- On both, when a build sets them: Suite's lifecycle marks per side, the phases between them, the
  measures' check and `suite:interactive` as Sentry times it.

Report a saving and a total in the same breath. Lazy-loading changes almost always shrink the boot
set while leaving the total flat or slightly larger (code-splitting has overhead). That is a real
win, but describing it as "the bundle got 220 KB smaller" is wrong, and a reviewer who later sees
the flat total will not trust the rest of the report.

## Boot set: the metric that matters

Webpack's own entrypoint size is misleading here, and `maxEntrypointSize` hints are worse than
useless — on web the `main` entrypoint is a ~9 KB shim that immediately `import()`s everything.

Define the boot set as _everything the browser must fetch before the app renders_, and note that its
shape differs per platform. Do not assume; the scripts read it from the compilation:

- **Web** — `suite-app/web-app/src/index.ts` does `import(/* webpackChunkName: "app" */ …)`, so the boot
  set is the `main` entrypoint **plus the `app` named chunk group**.
- **Desktop** — `suite-app/desktop-app-renderer/src/index.tsx` imports its composition root
  synchronously, so there is **no `app` chunk group**. The boot set is the initial chunks
  (`vendors`, `react`, `components`, `main`), and nearly every route lives in `main`.

**Which number leads depends on the platform.** Web is served over the wire, so gzip is its real
metric. The desktop renderer is read from disk inside the asar with no transport compression, so
raw bytes are what matter there. Report both everywhere, but lead with the one that reflects
reality for that platform.

## Running it

Everything lives in `scripts/`; `ab.sh` can be started from anywhere inside the repo.

```bash
SK=~/.claude/skills/suite-bundle-ab/scripts
bash $SK/ab.sh --out <scratchpad>/bundle-ab              # HEAD~1 → HEAD, web + desktop
bash $SK/ab.sh --old <ref> --new <ref>
bash $SK/ab.sh --base                # also the whole branch: merge-base(new, origin/develop) → new
bash $SK/ab.sh --compiler-control    # also NEW built with the React Compiler off (same tree)
bash $SK/ab.sh --platform web        # or desktop; default is both
bash $SK/ab.sh --worktree            # uncommitted working tree vs HEAD
bash $SK/ab.sh --no-install          # one node_modules for every side: a toolchain-fixed comparison
bash $SK/ab.sh --clones              # build in per-SHA clones; the working tree is never touched
bash $SK/ab.sh --load                # also keep release-profile builds per side for scripts/load:
                                     #   web always, the desktop app too with desktop among the platforms
```

`ab.sh` runs a preflight that touches nothing, then checks out each revision (oldest first), runs
`yarn install --immutable` so the tree carries the dependencies that revision's lockfile declares,
builds it with `build-one.js`, measures the emitted bytes from disk, and finally prints `report.md` —
one `compare.js` section per pair (`old → new`, plus `base → new` and `new-nocompiler → new` when
asked). An EXIT trap restores the starting checkout, the stash (`--worktree`), pre-existing build
directories and, with one more install, a `node_modules` matching the restored tree — also when a
build fails. It refuses to start on a dirty tree unless `--worktree` is given. `--no-install` keeps
one `node_modules` for every side (a toolchain-fixed comparison) and is refused when the sides
resolve different npm packages.

Pass `--out` into the session scratchpad: parallel sessions share `$TMPDIR`. Each production build
takes ~25–45 s on an M4, so even a six-build run finishes in about four minutes — re-running to
confirm a surprising result is always worth it. `compare.js <out> <oldLabel> <newLabel>` can be
re-run on the saved summaries at any time.

### Before you start

1. **Which range does the question mean?** On a multi-commit branch HEAD~1 → HEAD is only the last
   commit — often a one-line fix — while "does this branch make the bundle bigger" is
   `--base`. `ab.sh` prints a note when old→new covers only part of the branch. When in doubt, build
   both in one run: `--base` adds one revision.
2. **Is someone else using this working tree?** Parallel Claude sessions share it (`ListAgents`
   shows them). A plain run checks out other revisions for a few minutes; an edit made meanwhile
   either fails the run or rides along into a build. When anyone else may be using the tree, pass
   `--clones` (below) — it never touches the working tree. Never run two checkout-mode `ab.sh` at
   once.
3. **`node_modules` follows the checkout.** Every side is installed with `yarn install --immutable
   --mode=skip-build` right after its checkout and the starting tree is re-installed at the end, so a
   tree installed days ago, before a rebase, no longer taints the numbers; `build-one.js` still refuses to report
   when the toolchain (webpack, terser, babel and its plugins) or any bundled package is a version
   the checked-out `yarn.lock` never resolves. A warm-cache install is a few seconds. The repo keeps
   its package zips in a project cache (`enableGlobalCache: false`), and a linked worktree created by
   the desktop app has a nearly empty `.yarn/cache` next to a cloned `node_modules`, so the first
   install there seeds the worktree's cache from the main checkout's with clonefile copies (no extra
   space) and only fetches what is still missing. A worktree whose node_modules files link to the
   worktrees' yarn store (`shared/worktree.ts install --link`) is installed linked again, its seed going to
   the shared zips folder that install uses. Inside the Claude sandbox the command needs
   `registry.npmjs.org` and `registry.yarnpkg.com` among its allowed domains; the proxy can still abort
   tarball downloads (`ReadError: The server aborted pending request`) and the sandbox denies
   writes to `.idea` dirs inside `node_modules`, so a run whose sides pull different packages may have
   to happen outside the sandbox (an install takes ~10 s there). `skip-build` leaves the allowlisted
   install scripts (Playwright browsers, native rebuilds of `usb`, `sharp`, `better-sqlite3`, …)
   pending for packages whose dependency tree changed between the sides — a webpack production build
   never runs them, and the user's next plain `yarn install` finishes them; say so in the report.
   Pass `--no-install` only when a toolchain-fixed comparison is what the question asks for.

The rest of the preflight is automatic and needs reading, not doing: a webpack dev server on :8000
aborts the run (a Vite one is harmless), missing desktop prerequisites (`yarn build:essential`) abort
it, a revision older than the per-app webpack layout (before f7bbb3d9f4, 2026-09-21) builds through
`packages/suite-build` with `PROJECT=web|desktop` — it needs the gitignored `packages/suite-data/files/{guide,
browser-detection,favicon.js}` that `@trezor/suite-data build:lib` generated (clonefile today's
`suite/app-assets/files/*` there and say so), the message-system config is regenerated per side, and **a build config difference**
between the sides (`packages/suite/webpack`, the two app configs and browserslists) is printed —
say in the report that the delta includes a config change.

### Shared working tree: `--clones`

`--clones [auto|rig|fresh]` builds every side in its own copy of the repo (`scripts/clones.mjs`), so
the working tree, its `node_modules` and its build dirs are never touched — the mode to use whenever
another session shares the checkout:

- **rig** — a clone of that commit in the build cache every skill shares (`shared/builds.ts`,
  `~/.local/share/suite-perf-ab/clones/<sha12>.<profile>`: the rig's `release`, else `plain`, else
  `e2e`), as its build left it (installed and prepped for that commit; its build record says so).
  Nothing in it changes except the build dir.
- **fresh** — an install-only clone of that commit in the same cache (`<sha12>.plain`: an APFS
  clonefile copy of the _main_ checkout, ~20 s, no extra space until files change, checked out at the
  commit, cleaned of inherited untracked files, installed offline first) with the message-system
  config regenerated. Kept for later runs and other skills.
- **auto** (default) — rig when the cache has a clone of the commit, else fresh.

`build-one.js` empties the build dir it builds into, and a rig clone's build dir is what that rig
serves, so `clones.mjs build` parks the clone's build dir (`<dir>.bundle-ab-parked`, with a marker
file recording the pid) and puts it back afterwards — also when the build fails or is interrupted;
a run killed with SIGKILL is healed by the next build, or by `node clones.mjs restore --clone <dir>`.
It shares the rig's locks: `clone-<name>` around anything that touches a clone (the rig builds into
the same ones), `machine` around a clone's install and the webpack build, so neither runs next to any
run's timed session. It refuses a rig clone whose build a live suite-perf-ab session is serving. Without
`--clones`, `ab.sh` takes the same `machine` lock around each side's install and each build itself
(not around the final restore of your checkout, which never waits) and holds the checkout for the whole
run, so another A/B or a record-changes `pair` on that checkout waits instead of switching it.
The locks are the suite-skills repo's `shared/lock.ts`, shared by every suite skill: builds here wait
for another skill's app check, recording or timed session, and the other way round; `[lock] waiting … held
by:` lines say for whom (`references/shared/environment.md` has the shared machine: the tenv container,
the emulator, the bridge, port 9222, the locks). perf-code-splitting's `ab-locked.sh` takes the checkout, then
the machine, for a whole run without `--clones`, and the installs and builds run inside that hold. The run still
records `git status` before and after and fails loudly if the working tree changed. `--worktree`
cannot combine with `--clones` (it measures the working tree itself).

## Reading the result

Per platform, `compare.js` prints the headline table, a provenance line (toolchain identical?
production proven? bundled packages matching each lockfile?), then:

- **The boot delta split**: in-place growth of boot chunks, chunks that left or entered the boot set,
  boot chunks removed or added — plus an `UNEXPLAINED` remainder that should never appear.
- **The on-demand delta**: everything outside the boot set.
- **Top chunk movers**, each with the source areas whose bytes changed inside it.
- **Source bytes by area** (boot set, then all chunks) with module counts and how many modules
  import `react/compiler-runtime`. These are post-loader, pre-minification bytes: they apportion a
  delta, they are not what ships.
- **Modules added/removed** by path.

**Attribute the delta to a cause.** A per-chunk table is evidence, not an explanation. "`@zxing/library`
left the boot set into an on-demand chunk" is a finding; "chunk 5020 is new" is not. When the boot
set shrank, check whether the bytes reappear on demand (relocation) or vanish from the total
(deletion) — the split above does that arithmetic. When a branch mixes a tool change with code
edits, isolate the tool: `--compiler-control` builds the same revision with the React Compiler off,
so `new-nocompiler → new` is the compiler alone and `base → new-nocompiler` is everything else.

**A new chunk is not necessarily new code.** When modules shared by two lazy chunks grow past
splitChunks' `minSize`, webpack moves them into a `shared/<a>~<b>` chunk instead of duplicating them.
Check where its modules lived on the old side before calling it an addition.

**Desktop's total emitted bytes are ~300 MB and mostly copied firmware binaries.** Never lead with
that number — it is inert payload that dwarfs and hides every real JS change. Lead with JS.

## Report shape

Lead with the boot set per platform, then totals, then the breakdown. Something like:

```
## <old-ref> → <new-ref> (production)

**Web** (suite/web-app/build)
| | old | new | delta |
| Boot set, gzip | … | … | −222.1 KB (−7.2%) |
| Boot set, raw  | … | … | … |
| All JS, gzip   | … | … | +3.2 KB (+0.05%) |

**Desktop renderer** (suite/desktop-app/build)
…lead with raw…

Deferred/added chunks: <what, and how big>
```

Then: what caused it, then caveats. Keep the caveats honest and short — what you forced (Sentry
off, a private babel cache), what you could not isolate (the embedded git revision), what you
installed, what you did not rebuild. KB/MB are 1024-based; say so once.

## Loading speed (web): `--load` and `scripts/load`

`ab.sh --load` adds one more web build per side (not for `new-nocompiler`): the **release profile**
(`IS_CODESIGN_BUILD=true`, what suite.trezor.io serves — no redux-logger, production endpoints),
kept whole as `<label>-release-web-build/` with its summary `<label>-release-web.json`, and a
`old-release → new-release` section in `report.md` whose delta should match the bytes one. The
default bytes builds stay in the preview profile they always used; a preview build logs every redux
action and talks to develop endpoints, so it is never what the loading part boots.

Then, **outside the Bash sandbox** (it listens on 127.0.0.1 and launches Chromium), in the
background:

```bash
L=~/.claude/skills/suite-bundle-ab/scripts/load
OUT=~/.local/share/suite-bundle-ab/runs/<name>      # durable: the plan takes ~15 min
node $L/prep.mjs --out $OUT --device                # remembered-wallet profile "wallet"; wipes the emulator
                                                    #   (--keep-emulator: use it as it is, no wipe)
node $L/prep.mjs --out $OUT                         # consent-only profile "consent" (connect screen)
node $L/plan.mjs --out $OUT                         # cold, thr, warm, ctl; --passes all adds cold4x, connect
node $L/plan.mjs --out $OUT --passes device         # optional: cold boots with the emulator connected
node $L/plan.mjs --out $OUT --extra-routes /settings,/accounts   # a cold pass per extra route
node $L/agg.mjs --out $OUT                          # → $OUT/load/report.md, summary.json
```

Pass `--out` to `ab.sh` under `~/.local/share/suite-bundle-ab/runs/<name>` rather than the
scratchpad when `--load` is given; a session restart wipes the scratchpad, and the plan resumes from
its complete sessions only if they survive.

Validated on the initial-page preload (ea53924cb4 → 6e157da25f, `--passes all --extra-routes
/settings`, 52 sessions). The first run (2026-11-28, ~32 min) reproduced the hand-run report's
direction and call in every case, but both were recorded behind a Bridge whose emulator was
stopped, so every boot waited 4 s for it. The run after the fix (2026-11-29, ~20 min; the default
passes ~14 min) is the reference, time to page in ms, first run in brackets: cold 1,360 → 1,111,
−249 (−247); warm −277 (−274); /settings −271 (−284); Fast 4G 5,095 → 4,598, **−496 (−241)**; 4x
−168 with no call (−107, called); control landing 96 % / 85 % (96 % / 29 %). The lesson: a wait
both sides share is not delta-neutral. On Fast 4G it moved the moment the old side fetches its
page chunk from 4.5 s, where the download takes 535 ms (it shares the line with the WalletConnect
chunks), to 7.4 s, where it took 277 ms: half of the win was hidden. And it let the new side
hide 4.3 s of the control's hold where the real head start of its preload is 0.9 s. The origin
change moved nothing (same Fast 4G result on the old origin once the Bridge was out of reach).

### What makes the numbers valid

Each piece is there because the shortcut produced a wrong number once:

- **A real HTTP server per side** (`lib.mjs createServer`, Node `http` on 127.0.0.1) with
  production's cache headers (index.html `max-age=3600`, assets `max-age=14400`,
  `vary: accept-encoding`) and brotli q11, precompressed before the first boot and cached on disk.
  Never Playwright `route.fulfill`: a fulfilled route turns the HTTP cache off and never touches
  the network stack, so cold/warm and CDP throttling silently stop meaning anything.
- **The origin is `http://localhost:8000`**, the only local origin `earn.trezor.io` answers CORS
  for (besides `https://suite.trezor.io` and `*.sldev.cz`); anywhere else every staking request of
  the boot fails. It is also the Suite dev server's port: stop the dev server, do not move the
  port. Each boot counts the requests that failed, per host, and the agg prints them in each
  side's checks: anything there means the boot is not the one users get.
- **No Trezor Bridge in reach, on purpose.** `lib.mjs launchArgs` sends the page's Bridge calls to
  a closed port, so the probe is refused in 1 ms, as on a machine without Trezor Bridge, and Suite
  starts WebUSB with no device: a returning user who opens Suite before plugging the Trezor in.
  That boot depends on the build, the profile and the remote backends only. The other candidate,
  the emulator left connected through the Bridge (`boot.mjs --device`, the `device` pass), puts a
  Docker Bridge and an emulator into the window being measured: its handshake starts right as the
  loading screen ends, the emulator answers a message in 3–10 ms (hardware was never measured), it
  fails the firmware hash check, a web user's own transport is WebUSB rather than a Bridge, and
  every session needs the shared emulator, unwiped since the prep. The loading screen ends at the
  same point in both (~1.1 s, the backends). Use `--device` when the change touches what happens
  once a device is there, and say so in the report.
  What must never be timed is the third state, a Bridge whose emulator is stopped: its `/enumerate`
  takes 4 s (an emulator-transport timeout), the loading screen waits for it, and every boot reads
  ~4.5 s to the end of the spinner instead of ~1.1 s.
- **A fresh persistent Chromium per boot**, launched on a clonefile copy of a prepared profile with
  its HTTP, code and GPU caches deleted (cold, throttled) or warmed by two earlier visits (warm, the
  third visit is timed).
- **CDP throttling**: `Network.emulateNetworkConditions` with DevTools' Fast 4G (165 ms, 1.0125 MB/s
  down) for `thr` and `connect`, `Emulation.setCPUThrottlingRate` for `cold4x`.
- **Instrumentation before any app script** (`initScript`): a MutationObserver timestamps
  `@suite/loading` (InitialLoading) intervals, `@suite/bundle-loader` intervals with its opacity
  sampled every frame (it fades in, so "shown" and "visible" differ), and the first element of the
  page; resource timing gives each page-chunk request (chunk id → webpack name from the build) and
  the brotli bytes on the wire for every request that started before the page showed.
- **Page specs from the build, not from a person.** `build-one.js` records the build's named async
  chunk groups, the route table it bundled (`router-config/src/routeConfig.ts`, evaluated) and which
  lazy group each page imports (the key before each `import()` in `webComponents.ts`, read from the
  code webpack parsed). `lib.mjs pageSpec` resolves a route like the app does — exact page, else a
  nested route's parent, else `suite-index` — to its group's chunks outside the boot set and its page
  chunk (the one named after the group). The page counts as shown when the first element whose
  `data-testid` only the page chunk defines (no boot file has it) enters the DOM; `--content=<testid>`
  overrides that (the `connect` pass waits for `@connect-device-prompt`), `--group=<name>` skips the
  route table. Each boot records which testid fired.
- **ABBA sessions, the session as the unit.** A pass runs blocks of A B B A sessions of k boots;
  the agg takes the median per session, then the median of session medians per side, and calls a
  direction only when every session median of one side lies beyond every one of the other **and**
  the permutation p ≤ 0.1. Two blocks (4 v 4) are the minimum that can be called (p 0.029); the
  control's one block (2 v 2) never calls, it only lands. The rig's machine lock is held per session
  (no build or other run's session beside it); `plan.mjs` waits for AC power.
- **A positive control.** `ctl` holds the page chunk 6 s on boots 1 and 2 of every 4 (0 I I 0) and
  reports how much of it lands in time to page per side. On a side where the page chunk is on the
  critical path it must land within 70–110 %, or the instrument is blind and nothing above counts. A
  side that lands less requests the chunk that much before it is needed (a preload 0.9 s ahead of
  the loading screen's end lands 85 % of 6 s) — itself a finding. A side that lands far less is
  suspect first: something else is holding the loading screen (29 % was the Bridge artifact).
- **A build proof per session**: the side's commit is in its served JS and the other side's is not.
- **Strict flags.** Every load script declares its flags and aborts on an unknown one. The rig's
  `parseArgs` camel-cases silently, so a script reading `args['inject-ms']` once got `undefined`
  and ran a "control" with nothing injected.

### Profiles

`prep.mjs` gives consent (tracking off), turns device checks off and, with `--device`, wipes the
suite-perf-ab rig's trezor-user-env emulator (`node ~/.claude/skills/suite-perf-ab/rig/tenv.mjs up`
first), discovers its standard wallet (`all all … all`) and remembers it in IndexedDB — boots then
render a returning user's dashboard from storage. It ends with a verify boot in the state the
boots use (no Bridge) and warns when the page needs 4 s or more. The emulator is left running:
the default boots never reach it, and `--device` boots need it as it is.

Prep holds the rig's `emulator` lock. A wipe gives the emulator a new device id, and every device
profile prepared against the old one stops matching it, so when another session owns the
container or other runs keep device profiles, pass `--keep-emulator`: the emulator is used as it
is (started without a wipe when stopped), whatever wallet it holds. The profile's `.json` records
the device id; `boot.mjs --device` refuses an emulator with another one.

Profiles belong to their origin (`http://localhost:8000`); a profile prepared elsewhere is refused,
prepare it again. Prep runs on the old side's build; if the change migrates storage, prepare one
profile per side.

**Sides far apart (months of commits) need the same wallet, not two discoveries.** A side boots
from `<profile>.<label>` when that profile exists (`lib.mjs sideProfileDir`), else from the shared
one. Two `--device` preps do not give equal wallets: the same seed discovered by a June and a
December build remembered 35 and 46 accounts (the newer build finds more Ethereum accounts), and a
build that stores data differently would otherwise migrate the other's database in every boot.
Prepare the old side with `--device`, then give the new side the same data, migrated once, as an
upgrading user has it:

```bash
node $L/prep.mjs --out $OUT --device                                              # wallet, on old
node $L/prep.mjs --out $OUT --from wallet --label new --name wallet.new            # same wallet, opened once by new
node $L/prep.mjs --out $OUT --label new --name consent.new                         # consent profile for new
node $L/prep.mjs --out $OUT --platform desktop --device --keep-emulator            # desktop-wallet, on old
node ~/.claude/skills/suite-perf-ab/rig/tenv.mjs down                              # --from needs no device in reach
node $L/prep.mjs --out $OUT --platform desktop --from desktop-wallet --label new --name desktop-wallet.new
```

The desktop boots then run in the `own` Bridge state (no device), like the web default. Prep waits
for discovery to report completion (not only for 8 quiet seconds: a long Bitcoin bundle is quiet
longer, and a profile saved then holds the Ethereum accounts only), takes the device over when an
earlier prep's session still holds it, and reads each build's own shape of the settings and
lifecycle state. Check what each profile holds before timing anything (accounts per coin, stored
transactions): the retro-26-12 run did it with a small probe that opens a copy of each profile.
A revision before the per-app layout (2026-09) builds its main process from
`packages/suite-desktop-core` (`build-main.js`), so the desktop loading part reaches back that far.

### Reading the loading result

`agg.mjs` leads with one row per pass: time to page A → B, Δ and its call, BundleLoader shown per
side (boots, median ms), the page-chunk request start relative to the end of InitialLoading, the
InitialLoading end Δ, and JS on the wire before the page. Then the control line, the lifecycle marks
block (see "Lifecycle marks in the loading report"), then per pass every
metric with its separation and checks: timeouts, wrong path, page chunk never requested or
requested twice, the JS cache ratio (≈0 cold, ≈1 warm), power, the commit proof and which testid
showed the page. Read the checks before the numbers.

- **Time to page is the headline**, but say what moved it. "Chunk request −30 ms vs InitialLoading
  end on A, −916 ms on B" is the mechanism of a preload; "BundleLoader 20/20 → 0/20" is what a user
  sees.
- **The wait after InitialLoading can be React, not the network.** On a fast connection the page
  chunk arrives in a few ms, yet A still waited ~290 ms: React throttles revealing a Suspense
  fallback's content (300 ms), and the same 293 ms appears warm, from cache. Do not report it as
  download time.
- **Report regressions first**: a later InitialLoading end, more long tasks before it, more bytes
  on a screen that never renders them (the `connect` pass: bytes fetched for a dashboard a user
  without a remembered wallet never sees).
- **Cold 1x on localhost is gated by the backends** (the boot awaits its sockets): the loading
  screen ends at ~1.1 s even unthrottled with assets arriving in milliseconds, and that second
  moves with the connection to the remote services. Compare deltas, never absolutes across
  machines or days. A loading screen that lasts ~4.5 s is not the backends: it is a transport that
  was slow to start (`references/pitfalls.md`, the Bridge with a stopped emulator), and the run
  is not valid.
- **Read the failed requests in the checks.** Zero is expected; a host listed there (the staking
  API on a wrong origin, a blocked service) means both sides booted something users do not.

Report shape — bytes first, then loading:

```
| case | time to page A → B | BundleLoader A / B | chunk request vs InitialLoading end A / B |
| cold, 1x | 1360 → 1111 (−249, 4 v 4 separate, p 0.029) | 20/20, 282 ms / 0/20 | −30 / −916 ms |
…
Positive control (page chunk held 6 s): A lands 96 %, B 85 % (B requests the chunk 0.9 s before the loading screen ends).
Checks: no timeout, no failed request, commit proof 6/0 in every session.
```

## Loading speed (desktop): `--load --platform desktop` and `scripts/load --platform desktop`

With desktop among the platforms, `ab.sh --load` keeps per side, besides the release web build
(its page map names the page the desktop boots wait for): the release renderer
(`<label>-release-desktop-build/`, `build-one.js`) and the release main process with what it
`require()`s at run time (`<label>-release-desktop-main/`, `build-main.js`: `dist/`, the runtime
modules copied from the tree they were installed in, and `package.json` with the version
electron-builder writes into a packaged app). The load scripts put the two together into one
unpacked app, `load/apps/<label>-release/`. `report.md` gains the main process's bytes beside the
renderer's (`mainsize.mjs`).

Then, outside the sandbox, in the background:

```bash
node $L/prep.mjs --out $OUT --platform desktop --device --keep-emulator   # profile "desktop-wallet"
node $L/plan.mjs --out $OUT --platform desktop      # dcold, dwarm, dctl
node $L/plan.mjs --out $OUT --platform both         # web and desktop passes in one plan
node $L/agg.mjs --out $OUT                          # one report, a section per platform
```

### What makes the desktop numbers valid

- **A plain launch, timed from the spawn.** `boot-desktop.mjs` starts
  `Electron -r desktop-hook.cjs <app dir> --user-data-dir=<profile copy> --expose-store` itself.
  The hook runs in the main process before the app's entry and records `ready`, the window's
  webContents and its first navigation; it registers the same init script as web
  (`lib.mjs initScript`) as a session preload before the window exists, so it runs in the first
  document before any app script, reads it back once the page showed, and quits the app.
  Registering it over the webContents' DevTools protocol lands ~100 ms after the first navigation
  started and missed the first document in every launch. Every time is an epoch, so main-process
  and renderer events line up with the spawn. Playwright is never in a timed launch: its Electron
  loader holds the app's `ready` event until Playwright has connected. Prep uses it.
- **No CPU throttling and no byte counts on desktop.** The DevTools protocol cannot reach a
  renderer's start (the init script's calibration loop showed no 4x), the main process cannot be
  throttled at all, and a `file://` read makes no resource-timing entry. Desktop passes run at 1x
  and report time, phases and CPU per process; the bytes are in `report.md`.
- **The app as it ships, unpacked.** `dist/` and `build/` side by side in one real directory:
  main accepts an IPC sender only at `../build/index.html` from `dist/app.js`, so a symlinked
  layout leaves the window without a store. An unpacked app resolves its helper binaries from
  `build/static` (the Bluetooth helper starts as in the packaged app). Not measured: the asar
  archive, code signing, the auto-updater (it skips unpacked apps).
- **Each side's own Electron**, the version its lockfile declares, extracted once from Electron's
  download cache into `$BUNDLE_AB_HOME/electron`: clones are installed with `--mode=skip-build`, so
  none of them has the binary. The report names the version per side.
- **The Bridge the app finds is part of the boot.** Desktop Suite uses whatever answers on
  `127.0.0.1:21328` and starts its bundled Bridge only when nothing does (`modules/bridge.ts`). The
  plan reads the port once (`desktop.mjs bridgeState`) and every session must find the same:
  `own` (nothing there: the app's own Bridge, no device unless a real Trezor is plugged into the
  Mac — the boots record what they saw) or `emulator` (the rig's trezor-user-env answers: the
  session holds the `emulator` lock, `ensureDevice` checks it is the device the profile remembers
  and that it enumerates at once). Another Bridge (an installed Suite, trezord) is refused. With a
  remembered wallet the loading screen does not wait for a connected device
  (`useWaitForTransport` counts the remembered one), so both states end the loading screen at
  the same point; the emulator state adds the device handshake in the main process, after it.
  Docker publishes 21328 for as long as the trezor-user-env container runs, so on a machine with
  that container the desktop boots run in the emulator state.
- **A fresh profile copy per launch** (`cold`: caches, crash and Sentry queues removed) or the
  third launch on one copy (`warm`). The renderer loads from `file://`, where Chromium keeps no V8
  code cache, and the OS file cache is warm after the first launch of a session either way: "cold"
  is a fresh profile, not a cold disk.
- **Instruments that do not depend on the screen or the Mac's settings.** Electron cannot run
  headless on macOS: every launch opens the window. Occlusion and background throttling are
  switched off (`desktop.mjs DESKTOP_SWITCHES`), so a window covered by other work behaves like a
  visible one. The language is pinned to en-US as on web: desktop Suite otherwise follows the
  system language (on a Mac set to another language, prep's English selectors found nothing). Sentry never leaves
  the machine.
- **A positive control.** `dctl` serves `file://` through `protocol.handle` and holds the renderer's
  entry chunk (`main.*.js`) 3 s on launches 1 and 2 of every 4; time to page must absorb 70–110 %.
- **A build proof per session**: the side's commit in its renderer and in `dist/app.js`, the other
  side's in neither. Processes a launch leaves behind are killed and counted.

### Reading the desktop result

`agg.mjs` leads with one row per desktop pass: time to page A → B with its call, process → window
(the main process: Electron start, `app.js`, module init), window → navigation (the renderer
process spawn), navigation → InitialLoading end (the renderer boot: parse, store hydration, the
IPC waits, the backends), the InitialLoading end Δ and the page after it, then the control line and
the lifecycle marks block. Details add DCL, FCP,
CPU per process type until the page showed, and the checks: timeouts, init script missed,
leftovers, the transports and devices the store reported, lifecycle, the commit proof.

- **Desktop absolutes are not web absolutes.** A launch spends ~0.45 s in the main process
  before any window exists, which web never has; compare desktop A with desktop B only.
- **Read the phases for main-process and parse changes.** The phases before the backends are
  tight: session medians of process → window spread 450–500 ms and navigation → DCL 305–338 ms,
  while time to page spread ~100 ms (2,014–2,118, the backends). A change in what `app.js` or the
  boot set costs separates in its phase long before it can move time to page.
- **Warm ≈ cold today.** The renderer reads `file://`, where Chromium keeps no V8 code cache, so
  the third launch compiles everything again (2,029 vs 2,050 ms). A change that moves the renderer
  to a custom scheme with a code cache is exactly what `dwarm` exists for.
- **Cold launches are also gated by the backends** (the same serial awaits as web), so the
  InitialLoading end moves with the connection; compare deltas, never absolutes across days.
- **Shared-code changes show on both platforms, differently.** A preload of a web page chunk does
  nothing on desktop (no page chunk), and its desktop pass is a null result with a landed control;
  that is the evidence that it touched only web.

Validated on the initial-page preload's sides (ea53924cb4 → 6e157da25f, 2026-11-29; on desktop
the change is one shared `AppRouter` module, +0.1 KB renderer, main process identical), emulator
state, 20 sessions (~22 min with the machine shared by two other runs): cold launch 2,050 → 2,080
(+30, no call, p 0.40), warm 2,029 → 2,124 (+95, no call, sessions overlap); control 102 % / 101 %;
no timeout, missed init script or leftover process, the emulator connected and both transports
registered in every launch, commit proof 2/0 plus `dist/app.js` in every session. The page shows in
the same commit that removes the loading screen (no page chunk): page after InitialLoading 0 ms.
Not yet exercised: the `own` state (Docker held 21328 throughout), the consent-only desktop
profile.

Report shape for desktop:

```
| case | time to page A → B | process → window A / B | navigation → InitialLoading end A / B |
| desktop cold launch | 2050 → 2080 (+30, no call, p 0.40) | 459 / 463 | 1588 / 1613 |
Positive control (renderer entry chunk held 3 s): A lands 102 %, B 101 %.
Checks: transport emulator (Bridge + Bluetooth registered, device 1/1), no timeout, commit proof in renderer and main.
```

## Lifecycle marks in the loading report

Suite marks its own boot with User Timing marks (`suite/suite-lifecycle`, on develop since
5fcf0361a7): `suite:init` when `initThunk` starts (consent resolved, store hydrated), `suite:ready`
when it finishes (connect and the backends up), `suite:interactive` when the loading screen made
way for the app (`Preloader`). Both drivers record every `suite:*` mark and measure of every boot,
with no flag, and each platform's section of the report gets a **Lifecycle marks** block: per pass
the three steps A → B (web: ms from the navigation start; desktop: ms from the spawn), the call on
`suite:interactive`, and init → ready / ready → interactive per side. The details add DCL → init.

- **The marks split the renderer boot by cause.** DCL → init is parse, store hydration and the
  IPC waits (what a boot-set change moves); init → ready is connect and the backends (the ~1 s
  the network decides); ready → interactive is the router and the transport wait. Name the phase
  that moved, not just the total.
- **A side built before the marks has none**: the block says so and shows no delta; the observer's
  timings (time to page, InitialLoading end) still compare both sides. When neither side has them,
  the block is one line.
- **Cross-check, every run**: `suite:interactive − InitialLoading end` is the app's mark against the
  rig's MutationObserver for the same moment. Expect a stable negative gap, the same on both sides
  (−13 to −15 ms on web, −20 ms on desktop): the
  mark's effect runs in the task that removed the loading screen (a sync-lane commit), while the
  observer reads at the end of that task (`references/pitfalls.md`). A positive gap, or one that
  differs between the sides, means one of the instruments is wrong.
- **Measures** (trezor-suite PR 35672): each mark gets a measure of the same name from the time
  origin, so Sentry's span has a duration. The checks give per side the boots with measures and
  whether each runs from the time origin to its mark (within 1 ms). A side without them reads
  "measures none".
- **As Sentry times them**: a measure's Sentry span starts at the navigation's `requestStart`
  (Sentry moves an earlier start there), so the report also gives `suite:interactive` minus
  `requestStart` per pass (init and ready in `summary.json`), the number to put next to the
  production p75 of `span.op:measure span.description:suite:interactive`. On desktop Sentry sees
  only the renderer: from its navigation, not from the spawn. The lab boot is localhost with this
  machine's network; compare deltas with Sentry, never absolutes.
- **The controls test the marks too.** The line adds how much of the hold `suite:interactive`
  absorbs. `ctl` holds the web page chunk, which loads after the loading screen: ~0 % expected, and
  more means the page chunk holds the loading screen (a finding). `dctl` holds the desktop entry
  chunk, before everything: ~100 %.

Validated on PR 35672 itself (develop 5fcf0361a7, marks only → a0004869c0, marks and measures,
2026-11-29, `--platform both`, 48 sessions, ~27 min): marks on every plain boot of both sides
(56/56 web, 40/40 desktop), measures on every B boot (3 per boot, each from the time origin to its
mark) and none on A. Web cold: init 223 → 226, ready 1,044 → 1,037, interactive 1,080 → 1,071 ms
(no call); init → ready ~815 ms is the backends, ready → interactive 35 ms. Desktop cold:
interactive 1,996 → 1,999 ms from the spawn (no call), DCL → init 376 ms against web's 208.
Controls: `ctl` time to page 96 % / 96 %, `suite:interactive` 0 % / 0 %; `dctl` 101 % / 103 % for
both. `requestStart` was 0 ms on localhost and 2 ms on desktop, so the Sentry column is the mark
minus almost nothing in the lab; production adds DNS, TLS and the server.

## Traps that produce confidently wrong numbers

Read `references/pitfalls.md` before trusting a surprising result — every entry there has actually
happened. The ones that bite hardest:

- **A stale `node_modules` builds plausible bytes for neither revision.** A tree installed before the
  last rebase carried `@tanstack/react-query` 5.101.4 where the lockfile said 5.103.1, and an older
  `babel-plugin-styled-components` that rewrites every styled component. `ab.sh` installs after every
  checkout, and `build-one.js` still checks the toolchain and every bundled package against the
  checked-out `yarn.lock`, so this now only bites with `--no-install`.
- **The desktop build never cleans its output.** Chunks from the previous run survive with different
  content hashes, so sizes and greps silently mix two builds. `build-one.js` empties the build
  directory first — after `ab.sh` has parked whatever was there.
- **A dev build can masquerade as a production one.** `(time SOME_VAR=x yarn …)` in zsh loses the
  script's own `NODE_ENV=production`. `build-one.js` drives webpack programmatically, sets the
  environment itself, and fails unless the result is minified, `source-map`, free of HMR assets and
  hashed, rather than reporting a 73 MB "regression".

The scripts also guard the one error that inverts a conclusion while looking entirely plausible:
**the repo moving underneath the run**. `build-one.js` verifies HEAD against the SHA it was told to
build, before and after, and that no tracked file changed (in `--worktree` mode: that the working
tree did not change); `compare.js` refuses to compare two summaries that claim the same input. On
either refusal, re-run — and if the user is actively committing, ask them to pause rather than
racing them.

**The apps moved from `suite/` to `suite-app/` in November 2026** (`suite-app/web-app`,
`suite-app/desktop-app-renderer`, which emits into `suite-app/desktop-app/build`). The scripts read
each side's layout from its own tree, so a run can straddle the move; `compare.js` prints the build
directory per platform and says when it changed between the sides.

## Afterwards

`ab.sh` deletes the build output it produced and puts back whatever the web and desktop build
directories (under `suite-app/` or `suite/`) held before, so nothing is left serving a revision nobody asked for — but
a pre-existing build is still whatever it was; do not assume it is HEAD. The output directory keeps
`report.md`, `run.log`, one summary JSON and a copy of the emitted JS per build (~20 MB each) plus a
~40 MB babel cache; delete it when nobody needs the forensics. Say that `node_modules` was
reinstalled for the restored checkout (every run does it) — other sessions share it.

With `--clones` nothing in the working tree changed (say so: the run's `git status` before and after
are identical) and no install ran there. A clone's build dir is back as it was; the clones stay
in the shared build cache for the next run (`du` reports ~15 GB each, but they are copy-on-write: 1.0–1.3 GiB of real disk when copied from a built clone of the same checkout (the build cache's default; 1.2 GiB even with 1,427 yarn.lock lines different), 6–9.5 GiB from the main checkout) — `node <suite-skills>/shared/builds.ts rm <clone>` removes one,
`node <suite-skills>/shared/cleanup.ts --session` at the end lists what this session added (its clones, its runs'
scratch) and what of it goes: tell the user the total and suggest the removal, `--session --yes` when they agree;
`node <suite-skills>/shared/cleanup.ts --auto --yes` every stale one (run it at the end: it also removes the
scratch of this skill's runs unused for a day, `load/apps`, `load/profiles`, `load/brcache` and `babel-cache`, and the
clones in `$BUNDLE_AB_HOME/clones` from before the shared cache; reports and summaries stay, and `--keep=<run>` keeps a
run whole). `--load` adds ~130 MB per kept release build, the `load/` folder (sessions,
profiles, brotli cache ~10 MB per side) and `load/report.md`; keep the folder until the report is
written up. Desktop loading adds per side the kept renderer (~300 MB, mostly firmware binaries,
copy-on-write from the build), the main process with its runtime modules and the assembled app in
`load/apps/` (copy-on-write again), and once per Electron version ~250 MB in
`$BUNDLE_AB_HOME/electron`. Each desktop launch opens the app's window on the screen for ~4 s.
