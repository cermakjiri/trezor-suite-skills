# Traps, by symptom

**`Module not found: Can't resolve '@suite/app-assets/files/guide'`** in a web or desktop build: the checkout never
ran `yarn build:essential`, so the generated guide is missing. `suite-env build` pulls it when the clone has none; in
your own worktree run `yarn build:essential` once before building.

**`git: 'remote-https' is not a git command`** (often with `templates not found in //share/git-core/templates`): an
agent harness's bundled git, which only works with the `GIT_EXEC_PATH` the harness sets, ran without it. `suite-env
build` gives its build steps a system git; outside it, run the step with `/opt/homebrew/bin/git` or `/usr/bin/git`
first on PATH and `GIT_EXEC_PATH` unset.

**The bridge answers 403, or web Suite shows no device while the emulator runs:** the page is not on a `localhost`
origin. The bridge admits hostnames ending in `localhost`, `trezor.io` and `sldev.cz`, never `127.0.0.1`. Keep the
page on `http://localhost:<port>/`, as `suite-env launch` does.

**The deployed PR preview (`https://dev.suite.sldev.cz/…`) never sees the local emulator:** seen in the #36028
walkthrough. Use a local build (`suite-env variant`) for anything that needs the device.

**Your desktop Suite lost its wallets after an e2e run:** suite/e2e's desktop launcher starts from the dev profile and
removes it. `suite-env launch --target desktop` uses `$W/app-desktop/userdata` instead.

**Desktop dev (`yarn suite:dev:desktop`) writes into `~/Library/Application Support/@trezor/suite-desktop-local` even
with a custom `$HOME`:** Electron ignores `$HOME` for `appData` on macOS, and Suite's dev `initUserData()` targets
`<appData>/@trezor/suite-desktop-local`. Redirect Electron's `appData` to a scratch directory under
`/private/tmp/claude/…` (for example with `app.setPath('appData', …)`) before `initUserData()` runs so the developer's
dev profile stays untouched.

**`yarn suite:build:web:preview` passed, yet `vite build` fails with `[UNRESOLVED_ENTRY]` (or plugin errors):**
`suite:build:web:preview` runs `preview.vite.config.mts` over the **Webpack** production build, never invoking
`vite build`. Plugins with `apply: 'serve'` (such as worker URL resolvers) do not run during `vite build`. When Vite
config, plugins, or workspace aliases change, always test raw `yarn workspace @suite-app/web-app vite build --outDir
/private/tmp/claude/…` against base too.

**`.nvmrc wants 24.x, which is not installed`:** the build uses the newest installed Node of the same major, as the
drivers do. `nvm install <version>` and build again for the exact one; the cache rebuilds when the Node changes.

**`FATAL: :9222 already answers and no session of these skills holds it`:** your own Chrome or a dev app listens on
the port outside the locks. Close it; the launch never takes a port it does not hold.

**The app is gone after 90 minutes:** every app quits by itself after `--minutes` (default 90, up to 720), so a
forgotten app cannot block other sessions. Launch again with a larger `--minutes` when you need longer.

**`no build of <sha>`:** launch never builds. Run `suite-env variant` or `suite-env build` first; with a PR side, the
side's profile must match the build's.

**Counts differ between runs on a real backend:** real backends push blocks and mempool changes that trigger account
syncs. Count on the mock (`backend mock`), and use real backends only to confirm by hand.
