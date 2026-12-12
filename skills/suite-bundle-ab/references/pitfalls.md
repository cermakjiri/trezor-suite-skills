# Pitfalls

Every entry here has actually produced a wrong number in this repo. They share a shape: the build
succeeds, exits 0, and hands you bytes that do not mean what you think.

## Measurement

**`node_modules` installed for another revision.**
Hit 2026-10-04: the tree had been installed three days and two rebases earlier, so it carried
`@tanstack/react-query` 5.101.4 (bundled; the lockfile said 5.103.1) and `babel-plugin-styled-components`
2.1.4 (the lockfile said 2.3.0; it transforms every styled component). Both halves of an A/B share one
tree, so a delta can survive this — but the absolute numbers belong to no revision, and a stale babel
plugin changes the very transform the delta is made of. `build-one.js` compares the toolchain (before
building) and every bundled package (after) with the checked-out `yarn.lock` and fails on a mismatch.
Two ways to get this check wrong by hand: `node_modules/.yarn-state.yml` keys are locators such as
`name@virtual:<hash>#npm:x` or `name@patch:…`, so matching them against `yarn.lock` reports hundreds
of false misses — compare installed `package.json` versions instead. Since 2026-10-09 `ab.sh` runs
`yarn install --immutable` after every checkout and once more on restore (the user asked for it after
a branch whose lockfile differed only in workspace entries), so a mismatched tree only recurs with
`--no-install`; a lockfile diff that touches workspace entries alone still changes no package
(`deps.js hash` ignores workspaces), which is what the `--no-install` preflight relies on.

**`yarn install` inside the Claude sandbox.**
Yarn ignores `HTTP(S)_PROXY`, defaults to a registry that is not allowlisted, and cannot write
`~/.yarn/berry`; `ab.sh` sets `YARN_HTTP(S)_PROXY`, `YARN_NPM_REGISTRY_SERVER` and
`YARN_GLOBAL_FOLDER` for its per-checkout installs when a proxy is present, and the Bash call that
starts it needs `registry.npmjs.org` and `registry.yarnpkg.com` in its allowed domains. Even so, on
2026-10-04 the proxy aborted 18 tarball downloads (`ReadError: The server aborted pending request`)
and the retry then made no progress for six minutes; the same `yarn install --immutable` outside the
sandbox took 10 s. Every tarball that did arrive stays in the cache, so `ab.sh` retries an install up
to five times when the log shows a network abort (and only then — an immutable-lockfile violation
fails at once); on 2026-10-09 the second attempt finished what the first had started. Once the cache
holds every tarball, the in-sandbox install runs offline in ~2 s — the case for sides that resolve
the same npm packages, which is why the default costs seconds.

**The link step runs install scripts, and those are what take minutes.**
The same day, a per-checkout install whose fetch step took 2 s then spent 8 m 25 s in the link step:
one package added and five removed (the `electron-builder` family develop had bumped) made yarn
rebuild every allowlisted package "because its dependency tree changed" — the three Playwright
browser downloads failed in the sandbox, `usb`, `sharp`, `better-sqlite3`, `bcrypto` and friends
recompiled. None of that is part of a webpack production build, so `ab.sh` installs with
`--mode=skip-build`; the scripts stay pending and the user's next plain `yarn install` runs them.
A cloned worktree's `node_modules` can be stale in exactly this way while `build-one.js` stays
silent: its check covers the toolchain and the bundled packages, not `electron-builder`.

**A linked worktree's `.yarn/cache` is nearly empty.**
The desktop app's session worktrees (`.claude/worktrees/<name>`) arrive with a cloned `node_modules`
but 28 zips in `.yarn/cache` where the lockfile resolves ~3 900 packages (2026-10-09), so the fetch
step of the first install would download everything. `ab.sh` seeds the worktree's cache from the main
checkout's `.yarn/cache` (`cp -c -n`, clonefile, existing files kept) before each install and lets
yarn fetch the remainder into the worktree. Do not point `YARN_CACHE_FOLDER` at the main checkout's
cache instead: yarn writes every newly fetched zip into the cache folder, and inside the sandbox that
write is denied (`EPERM: copyfile … .yarn/cache/electron-builder-…zip`), which is how the first
attempt failed. `yarn install` also removes zips the lockfile does not use (`YN0019`), so a seed
larger than needed cleans itself up. A worktree whose node_modules link to the worktrees' store
(`shared/worktree.ts install --link`) uses the shared zips folder instead (`~/.local/share/yarn-worktrees/zips`):
the seed goes there, and yarn never cleans a cache folder outside the project.

**babel-loader's cache key never sees a plugin's version.**
`createBaseConfig.ts` restates the default cache identifier and adds the React Compiler's version, but
nothing else. After an install that bumps `babel-plugin-styled-components`, the default
`node_modules/.cache/babel-loader` would serve the old plugin's output for every unchanged file.
`build-one.js` points babel-loader at a private cache in the output directory, shared by every build of
one run; a cold build costs only ~25–30 s.

**Extra CLI args do not reliably survive yarn scripts.**
On the old `@trezor/suite-build` chain (`build:web` → `web` → `base` → `webpack`), `--json=stats.json`
exited 0 and wrote nothing (2026-09-19). The per-app configs are TypeScript with `export default`, so
`build-one.js` loads them through `tsx/cjs`, unwraps `.default` (otherwise the config arrives as a
module namespace and the run dies on "mode is undefined") and drives webpack programmatically. The
config sets `mode: 'production'` itself.

**The apps move between top-level directories.**
On 2026-11-06 every run aborted with "predates the per-app webpack layout": the web app had moved to
`suite-app/web-app` (6a2be617947) and the desktop renderer to `suite-app/desktop-app-renderer`
(bec6238e066), while the scripts hardcoded `suite/…`. `ab.sh` and `build-one.js` now probe
`suite-app/` then `suite/` per revision (by the tracked `webpack.config.ts`, so a directory the other
layout left behind with ignored `node_modules` never matches), park and clean the build directories
of both layouts, and record `appDir`/`buildDir` in each summary.

**The desktop renderer build does not clean its output.**
`yarn workspace @suite/desktop-app build:ui` runs the renderer's `build` script, which has no rimraf
(`@suite/web-app`'s `build` does). Chunks from the previous run survive with different content hashes,
so totals and greps mix two builds. `build-one.js` empties the directory before every build.

**Existing build directories can belong to someone else.**
On 2026-10-04 `suite/web-app/build` held another session's build from that morning. `ab.sh` renames
pre-existing build directories into its output directory (same volume, so instant) and puts them back
afterwards instead of deleting them. Redirecting `output.path` does not work as a substitute: both app
configs give CopyWebpackPlugin and HtmlWebpackPlugin absolute `buildDir` targets, which would still
write into the real directory.

**A dev build masquerading as production.**
In zsh, `(time SOME_VAR=x yarn suite:build:web)` loses the `NODE_ENV=production` the script sets,
emitting `eval-source-map` and `*-wps-hmr.js` — 73 MB of JS instead of ~21 MB, which reads as a
catastrophic regression. `build-one.js` asserts production mode, minimization, `devtool: 'source-map'`,
no `*hmr*` assets and no unhashed `js/app.js`.

**A running webpack dev server writes into the same directory continuously.**
`yarn suite:dev` writes `suite/web-app/build` while you build into it. A **Vite** dev server
(`yarn suite:dev:vite`) is harmless — it serves from memory and never writes there. Both answer on
:8000, so distinguish them by fetching `/` and looking for `/@vite/client`. Never kill the user's
server; ask.

**`git checkout` between halves can wedge a running dev server.**
Observed 2026-09-19: a Vite server stayed listening on :8000 but stopped answering after files were
swapped underneath it. Harmless to the measurement, but mention it so the user restarts it.

**Someone else moving the repo underneath you.**
2026-09-19: the user amended the commit under test mid-run, so both halves recorded the same revision —
the bytes were fine, the labels were wrong, which is worse than a failed run. 2026-09-21: a file that
was identical in both revisions was edited 12 s into the fourth build, so `git checkout` carried the
edit along silently and no SHA check could see it. `build-one.js` now checks HEAD against the intended
SHA and that no tracked file is modified, both before and after the build (in `--worktree` mode: that
the working-tree diff did not change); `compare.js` refuses a pair whose two summaries claim the same
input. Parallel Claude sessions share the working tree, so check `ListAgents` before a run.

**Never commit between the two halves yourself.**
`packages/suite/webpack/git.ts` embeds `git rev-parse HEAD` via `DefinePlugin` (`COMMITHASH`,
`SENTRY_RELEASE`). Comparing two commits inherently differs by that string — a handful of bytes, worth
one line in the caveats — but committing _during_ a run changes it for reasons unrelated to the code.

**`SENTRY_AUTH_TOKEN` changes the output and uploads source maps.**
When set (possibly via `.env.local`), `sentryWebpackPlugin` activates, injects debug ids, and uploads
to Sentry — an external side effect during what should be a local measurement. `build-one.js` sets it
to the empty string. Setting rather than deleting matters: dotenv's `.env.local` pass uses
`override: false`, so a deleted key would be refilled.

**`.env.local` is read on every build.** It logged "injected env (0)" here, but a populated one would
silently apply to every side. Worth a glance if numbers look strange.

**Identical inputs can differ by a byte.**
Two builds of the same revision differed only in `main.<hash>.js`: Terser picked different short names
for the same runtime (`b` and `r` swapped), at the same raw size and one gzip byte apart. Treat
single-digit-byte deltas, especially in `main`, as noise.

## Interpretation

**Entrypoint size is not boot cost on web.** The `main` entrypoint is a ~9 KB shim that immediately
`import()`s the `app` chunk group, so `maxEntrypointSize` and webpack's performance hints are blind to
the ~2 MB gzip the user actually waits for. Measure the boot set.

**The boot set has a different shape per platform.** Web = `main` + the `app` named chunk group.
Desktop's renderer entry is synchronous, so there is no `app` group at all — its boot set is the
initial chunks (`vendors`, `react`, `components`, `main`), and `main` holds nearly every route. A
script that assumes the web shape reports desktop's boot set as ~9 KB. The same change therefore
grows desktop's boot set roughly twice as much in relative terms (React Compiler: +11.8% vs +5.9% raw).

**Desktop's `chunks: 'initial'` cacheGroups do match; web's do not.** The react/vendors/components
cacheGroups in `packages/suite/webpack/createBaseConfig.ts` never match on web (everything is async
there) but produce exactly `js/vendors.*`, `js/react.*`, `js/components.*` on desktop. Do not conclude
from a web-only experiment that they are dead config.

**Gzip is the web metric; raw is the desktop metric.** The desktop renderer is read from disk inside
the asar with no transport compression. Report both, lead with the right one. Generated code can
compress differently from the rest: React Compiler output gzips at 0.37 of raw against 0.31 for the
bundle, so its gzip percentage exceeds its raw one.

**Desktop's total emitted bytes are ~300 MB, mostly copied firmware binaries.** Leading with that
number buries a 900 KB JS change in noise. Lead with JS.

**Lazy-loading wins move bytes; they rarely delete them.** Expect the boot set to drop sharply while
total JS stays flat or grows slightly (code-splitting overhead). Both numbers belong in the report.
`compare.js` splits the boot delta into in-place growth and chunks that left, entered, vanished from or
were added to the boot set; an earlier version assumed every boot saving was relocation and reported
an in-place shrink as "unaccounted for".

**Per-package attribution cannot come from `stats.toJson()`.** With `nestedModules`, the leaves inside
a ConcatenatedModule have neither `name` nor `identifier`, so every scope-hoisted group silently rolls
into "(other)" — a real 447 KB chunk once read as `(other) 496.2K`. `build-one.js` walks
`compilation.chunkGraph`, flattens `module.modules` and reads each leaf's `resource`. Those byte counts
are post-loader source sizes: they apportion a delta, they are not emitted bytes. Truncating a
per-chunk package map (an older version kept the top 25) turns a package crossing the cutoff into
"+185645%".

**A new chunk is not necessarily new code.** 2026-10-04: a `shared/earn~wallet` chunk appeared under
the React Compiler. Its 19 modules had been duplicated in both `earn` and `wallet`; compilation grew
them from 17.2 to 25.2 KB of source, past splitChunks' 20 kB `minSize`, so webpack extracted them.
Check where a new chunk's modules lived on the old side before calling it an addition.

**HEAD~1 is often not the question.** On a 14-commit branch, HEAD~1 → HEAD measured +80 B (a Tron fix)
while the branch measured +300 KB gzip. `ab.sh` notes when old→new covers only part of the branch;
`--base` measures the whole of it in the same run.

**Isolate a tool from a branch's code edits with a same-tree control.** `--compiler-control` builds the
new revision again with the React Compiler off: it drops the babel `overrides` entry that adds
`babel-plugin-react-compiler` and the `ReactCompilerCoverage` plugin, which otherwise fails any build in
which no configured path was compiled. On 2026-10-04 that split +300.6 KB gzip into +300.1 KB of
compiler output and +0.5 KB of everything else. Count modules importing `react/compiler-runtime` as
proof the switch worked (1,383 vs 0).

**`duplicatePackages` hints are mostly false positives.** Webpack groups by `descriptionFileRoot`, so
every workspace package imported by name reports as "included 2 times" — 162 of 197 hints here. Only
"Multiple versions of the package" hints are real.

**Two copies of a dependency can hide behind non-overlapping semver ranges.** `@zxing/library` shipped
twice (0.21.3 direct, 0.20.0 nested under `react-zxing`, whose `^0.20.0` excludes 0.21.x) for ~110 KB
gzip of pure duplication. `yarn dedupe --check` passes in that situation — different ranges are not a
dedupe miss — so a suspiciously large chunk is worth a `yarn why` before assuming it is irreducible.

## Environment

Absolute sizes drift with the base branch, so numbers from different sessions are not comparable —
only ever compare builds from the same run. A rebase onto a newer `develop` moved this repo's web boot
set from 10.83 MB to 10.35 MB raw with no bundle change at all.

A production build takes ~25–45 s on an M4 (~3–4 GB RSS); a six-build run finishes in about four
minutes. Cheap enough that re-running to confirm a surprising result is always the right call. Builds
are reproducible: re-running the same revisions reproduced every byte count except the one-byte
`main` case above.

Parallel Claude sessions share the working tree and `$TMPDIR`: the default output directory carries a
timestamp and PID, but pass `--out` into the session scratchpad anyway. When a peer shares the tree,
`--clones` builds elsewhere; `ab.sh` checking out revisions under another session's feet is how an
edit rides into a build unseen.

## Loading speed

**Playwright routes switch the HTTP cache and throttling off.** Serving a build through
`page.route()` / `route.fulfill()` (what suite-perf-ab's rig does) disables Chromium's HTTP cache for
the page and answers requests without touching the network stack, so "warm" boots fetch everything
again and CDP Fast 4G never slows a byte. The loading part serves each side over a real
`node:http` server with production's cache headers and brotli instead; never "simplify" it into
routes.

**A preview build is not what users boot.** Without `IS_CODESIGN_BUILD=true` the app wires
redux-logger into every dispatch and talks to develop endpoints (token definitions, earn workers,
Suite Sync). The bytes barely differ (+14 B on the boot set here), the boot path does. `--load` builds
a release-profile copy per side for the boots; `lib.mjs sideOf` refuses a preview build.

**The rig's `parseArgs` camel-cases flags.** `--inject-ms=6000` arrives as `args.injectMs`; the
run's first control read `args['inject-ms']`, got `undefined`, injected nothing, and "landed 0 %"
(2026-11-28, discarded). The load scripts declare every flag (`lib.mjs cli`, `node:util` strict
mode) and abort on an unknown one, so a flag is either read or the run refuses to start.

**Webpack origin locations point into post-babel code.** A chunk group's `origins[].loc` is a
position in the code webpack parsed, after babel (comments moved, lines merged), not in the file on
disk; reading the source file at that line picked neighbouring pages' keys. When the page map module
is scope-hoisted, `origin.module` is a ConcatenatedModule and the location belongs to its
`rootModule`'s own code. And babel annotates React's `lazy(` with `/*#__PURE__*/` (but not a
custom `lazyWithPreload(`), so a key regex must allow a comment between `key:` and the call —
without that, the old side of the 2026-11-28 run resolved no page at all. `build-one.js` handles all
three; `pageSpec` fails loudly when a route resolves to no group.

**The first session per side spends ~30 s compressing.** Brotli q11 over ~730 files happens before
the first boot (and is cached in `load/brcache/` for later sessions). Doing it on demand would charge
it to the first boot's transfer times.

**The wait after InitialLoading is not necessarily the download.** On localhost the page chunk
arrives in ~3 ms, yet the old side showed the BundleLoader for ~290 ms: React holds a revealed
Suspense fallback for its 300 ms throttle. The warm pass (chunk from cache) shows the same 293 ms.
Attribute it to the Suspense fallback, not to network time.

**A cold boot still reads two JS files from cache.** `jsFromCache` counts responses with
`transferSize 0`; a cold boot shows ~2 of 26, the same on both sides (which two, and why, was not
established). Compare the ratio between sides and passes (warm ≈ 1), not against zero.

**The emulator is shared** ([the emulator](shared/environment.md#the-emulator)). `prep.mjs --device`
wipes the rig's trezor-user-env emulator, and a wipe gives it a new device id: every device profile prepared against the old one stops matching it. If
another session started the container (`trezor-user-env-perf` on 2026-11-28) or other runs keep
device profiles, pass `--keep-emulator` (the emulator as it is, started without a wipe when
stopped) or copy a profile already prepared on the same origin. Only prep and `boot.mjs --device`
touch the emulator, each under the rig's `emulator` lock; the default boots never reach it.

**A Bridge whose emulator is stopped adds 4 s to every boot.** The trezor-user-env Bridge talks to
the emulator over UDP; with the emulator stopped, its `/enumerate` answers `[]` only after the 4 s
ping timeout of that transport (`packages/transport/src/api/udp.ts`). Real USB enumerates at once.
Suite's full-page loading screen waits for the first transport event
(`suite-app/app/src/Preloader/useWaitForTransport.ts`), so on 2026-11-28, when prep stopped the
emulator and left the Bridge up, the spinner of every boot on both sides lasted ~4.5 s instead of
~1.1 s, and the report blamed the backends for it. Boots now find no Bridge at all:
`lib.mjs launchArgs` maps its address to a closed port, the probe is refused in 1 ms as on a
machine without Trezor Bridge, and Suite starts WebUSB with no device. `boot.mjs --device` is the
only way to a reachable Bridge, and `ensureDevice` first checks that the emulator answers as the
device the profile remembers and that `/enumerate` returns it at once. The signal to look for: a
remembered wallet that needs 4 s or more to show on localhost is waiting for something that is not
Suite. `prep.mjs` warns when its verify boot does.

**A wait both sides share still changes the delta.** The 4 s above sat on A and B alike, and the
unthrottled deltas survived the fix (cold −247 → −249, warm −274 → −277). Fast 4G did not:
−241 became −496, because the shared wait moved the old side's page-chunk request from 4.5 s
(535 ms to download beside the WalletConnect chunks) to 7.4 s (277 ms). The control changed too:
the new side absorbed 29 % of a 6 s hold with the wait and 85 % without it, since the wait gave
its preloaded chunk a 4.3 s head start instead of 0.9 s. An artifact is only harmless where it
changes nothing that happens after it; re-run rather than argue that it cancels.

**`earn.trezor.io` accepts one local origin.** Its CORS allows `https://suite.trezor.io`,
`*.sldev.cz` and `http://localhost:8000`. The first rig served from `http://suite.localhost:8790`
and every staking request failed on every boot (16 before a boot's read, 32 over a 12 s recording).
They did not hold the spinner, but the boot was not the one users get. The scripts serve from
`http://localhost:8000` (the port of the Suite dev server: stop it first, do not move the port),
each boot counts failed requests per host, and `agg.mjs` prints them in every side's checks. A
profile still belongs to the origin it was prepared on; `--host` and `--port` exist to read an old
profile, not to pick another origin.

## Loading speed (desktop)

**Playwright's Electron launcher holds `ready`.** `_electron.launch` adds `-r loader.js`, and the
loader swallows the app's `ready` event until Playwright has connected over the inspector and CDP
(`playwright-core/lib/server/electron/loader.js`), then also appends Playwright's Chromium switches.
Every main-process milestone after `ready` carries that connection time. The timed launches start
Electron themselves with their own `-r desktop-hook.cjs`, which only listens; Playwright drives
prep, which is not timed. The perf-ab rig's desktop sessions use `_electron.launch`: fine for an
interaction on a loaded app, not for the launch itself.

**A Bridge on 127.0.0.1:21328 decides the desktop boot** ([why](shared/environment.md#the-bridge-on-21328)).
On this machine a desktop launch either connects the emulator through tenv's Bridge, or (the container
up, its Bridge stopped) finds the port taken and nothing answering. `desktop.mjs bridgeState` names the state, the plan fixes it for
the run, each session checks it again, and the web lesson applies: an emulator stopped behind the
Bridge would add 4 s to every launch, so emulator sessions go through `ensureDevice`.

**An init script sent over the window's DevTools protocol misses the first document.** Attaching
`webContents.debugger` the moment the window's webContents exists and sending
`Page.addScriptToEvaluateOnNewDocument` completed ~100 ms after the first navigation had started,
in all three launches of a stand-in app (2026-11-29): no record, every launch timed out. The same
race is why the perf-ab rig relaunches when its probes miss. The hook registers the init script as
a session preload at `ready`, before any window exists, and reads it back from the preload world
(999); the DOM and the performance timeline are the page's there. A CPU throttle sent the same way
never reached the renderer (the calibration loop read 10–12 ms at "4x"), so desktop offers none.

**Desktop Suite speaks the Mac's language.** Without `--lang`, the app follows the system
language: on a Mac set to another language prep's "Continue" button did not exist and prep waited
for discovery that never started. Every desktop launch passes `--lang=en-US` (web pins `en-US` through the browser
context) and prep clicks by test id.

**The desktop app checks where its page lives.** Main validates every IPC sender as
`relative(dirname of dist/app.js, page path) === '../build/index.html'`
(`packages/ipc-proxy/src/validateIpcMessage.ts`). Node resolves symlinks for the main script, so an
app dir whose `dist` or `build` is a symlink to the kept builds fails the handshake: a blank window,
no store, a hang dialog after 30 s. The load scripts assemble a real directory with clonefile
copies (`load/apps/<name>/`).

**An unpacked app is version 1.0.0.** `app.getVersion()` reads the app dir's `package.json`, and
`suite-app/desktop-app/package.json` says 1.0.0; electron-builder writes the Suite version in
(`extraMetadata`), and Suite's e2e set it through `PLAYWRIGHT_RUN`, which also changes other code
paths. `build-main.js` writes `version` and `name` into the kept `package.json` the way the
packaged app has them, so the message system and analytics see the real version.

**Clones have no Electron binary.** They are installed with `yarn install --mode=skip-build`, so
`electron/install.js` never ran and `node_modules/electron/dist` does not exist (in the main
checkout either, at the time of writing). `desktop.mjs electronBinary` extracts the zip of the
version the side locks from `~/Library/Caches/electron` into `$BUNDLE_AB_HOME/electron`; when the
zip is missing, run `node node_modules/electron/install.js` in a checkout that locks it.

**The renderer of a desktop launch reads `file://`.** Chromium keeps no V8 code cache for it
(`desktop-file-scheme-no-code-cache`), and after the first launch of a session the OS has every
file in its page cache. A cold desktop launch is a fresh profile, not a cold disk, and a warm one
differs from it in stored state and GPU caches rather than in compiled code.

## Lifecycle marks

**A mark is a moment, not a duration.** `performance.mark` records a point; Sentry turns it into a
span with no duration, so before trezor-suite PR 35672 dashboards could only count the steps.
That PR adds a `performance.measure` of the same name from the time origin. The load scripts read
the marks (the moment is the same in every build that has them) and only check the measures.

**Sentry starts the measure at `requestStart`, not at the time origin.** Sentry moves a span that
starts before the navigation's `requestStart` up to it, so its duration is the step minus
`requestStart`. Subtract it before putting a lab number next to a Sentry one; the report does it
for `suite:interactive`. On desktop Sentry's clock is the renderer's: the main process and the
renderer spawn before it never appear in Sentry.

**Sentry's slow boots were missing.** Sentry ends the pageload span after 1 s without a child span
and drops User Timing entries made after it. Web boots go quiet while the backends connect, so a
slow boot's `suite:ready` and `suite:interactive` often never reached Sentry (PR 35672's second
commit holds the pageload until `suite:interactive`). Production percentiles from before that are
biased towards fast boots; the lab boots have no such filter.

**The first mark wins.** `Preloader` marks `suite:interactive` from an effect each time the loading
screen goes away, so a boot whose loading screen came back marks it twice. The app's reader
(`getSuiteLifecycleMarkTime`) takes the first entry; the drivers keep the first too (a plain
`Object.fromEntries` kept the last).

**`suite:interactive` lands before the observer's InitialLoading end** (13–15 ms on web, 20 ms on
desktop). Expected the
other way round, measured this way in every boot (2026-11-29); only `InitialLoading` renders
`@suite/loading` during a boot. The likely cause (read from the code, not traced): react-redux
updates through `useSyncExternalStore`, a sync-lane commit, so React flushes the `Preloader`
effect that marks right after removing `@suite/loading`, in the same task, while a
MutationObserver callback only runs at that task's microtask checkpoint, after the rest of React's
synchronous work. So the mark is the removal (just after it), the observer reads at the end of
that task, and the paint comes later still. Both sides carry the same offset, so deltas stand. The report prints the gap as a
cross-check: a stable negative gap is the two instruments agreeing; a positive gap or one that
moves between sides means one of them is wrong. The page's time is read the same way: at the end
of the task that added the page, not when the element was inserted.

**No consent, no marks.** `initThunk` waits for the analytics consent, so a fresh profile never
marks `suite:init` or anything after it. Every prepared profile has consent; a boot without it
waits at the consent screen until the timeout.
