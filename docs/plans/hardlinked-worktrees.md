# Linked node_modules for trezor-suite worktrees (2026-12-12)

Question (Jiří): the build cache's clones now link node_modules to one yarn store (eb57509); can the same work for
git worktrees of trezor-suite, and does it need changes in trezor-suite?

**Verdict: yes, with a store of their own, and no trezor-suite change.** A linked worktree costs 0.03-0.07 GiB of
its own instead of 6.4 GiB; a developer's `yarn` takes 56-60 s instead of 43 s. The store costs 4.4 GiB once.

## Worktrees before this change (probed 2026-12-12)

| Kind                                                               | node_modules today                                                                               | Used for                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| Copilot app (`~/dev/satoshilabs/copilot-worktrees/trezor-suite/*`) | none in all six; two have 3,483 zips from a past install                                         | code edits; no jest, ESLint or tsc possible |
| hand-made (`~/dev/satoshilabs/trezor-suite-worktrees/*`)           | t1, t2: a full classic `yarn` (3,483 zips, du 5.0 G); four have none                             | e2e authoring, PR work                      |
| perf-code-splitting's `prepare-worktree.sh`                        | clonefile of the main checkout's node_modules, which has none now: the script stopped with FATAL | builds, lint, jest, app checks              |
| build cache clones (`shared/builds.ts`)                            | linked to `yarn-global/store` (eb57509)                                                          | production builds, e2e, pr-deliver checks   |

## Trial

Throwaway worktrees of the main checkout at origin/develop 546a6516d0 under
`~/dev/satoshilabs/trezor-suite-worktrees/nmtrial/`, Node 24.8.0, yarn 4.18.0, each install under the machine lease.
Real disk from `df` deltas and per-inode accounting (du counts every link and clone in full). Plain `yarn` (the
allowlisted build scripts ran: 18 packages) unless noted.

| Install                                                                   | Time      | Real disk                                            |
| ------------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| classic                                                                   | 43 s      | 6.37 GiB: node_modules 4.8, zips 1.33                |
| linked, empty store (env vars)                                            | 112 s     | 6.32 GiB: store 4.44 once, zips 1.33                 |
| linked, filled store (parent `.yarnrc.yml`)                               | 60 s      | 1.44 GiB, of it the zips 1.33                        |
| linked, filled store, shared `cacheFolder`, zips cold / warm              | 57 / 56 s | 1.24 GiB (the shared folder's zips, once) / 0.03 GiB |
| clonefile seed from a classic worktree (node_modules, zips), then `yarn`  | 9 + 19 s  | 0.15 GiB                                             |
| clonefile seed from a linked worktree, then linked `yarn`                 | 14 + 16 s | 0.18 GiB; yarn keeps the clones, none in the store   |
| `--mode=skip-build`, node_modules removed first: linked / classic         | 36 / 26 s | -                                                    |
| a classic worktree switched to linked / a linked one to classic           | 73 / 76 s | every file replaced, none written through            |
| `worktree.ts install --link` (skip-build), empty / filled worktrees store | 79 / 43 s | 4.82 GiB (store) / 0.07 GiB, message-system built    |

Everyday tasks in a linked worktree (full install), all exit 0: `@suite-common/message-system build:lib` 5 s; jest
`@trezor/utils` 732 passed 7 s, `@suite-common/wallet-core` 1,379 passed 23 s, `@trezor/transport` 3 passed 10 s;
`ESLINT_RULE_SET=all` ESLint on 4 files 10 s; type-check `@trezor/utils` 3 s, `@suite-common/wallet-core` 8 s; web dev
server compiled in 37 s and served 200 (its 5 errors: the gitignored app-assets a fresh worktree lacks). Nothing under
node_modules changed, `.cache` included.

Store check, sha1 of every `*.dat` against its name, after the installs, after the tasks and after the switches:
191,667 files, 4.44 GiB, 0 mismatches; the tasks changed no store file's inode or mtime.

What writes node_modules files, of what the trial ran:

- **detox's postinstall rewrites `android/gradle/wrapper/gradle-wrapper.properties` in place** (`updateGradle.js`,
  `fs.writeFileSync`), through the link into the store: its mtime changed at the second worktree's install. Same bytes
  today (react-native 0.88 maps to the gradle the file names); a revision with react-native ≤ 0.79 and this detox
  would write other bytes for every worktree. `ENABLE_NEW_ARCH=false` would patch `android/gradle.properties` the same
  way (no line to change today).
- claude-code and opencode-ai replace `bin/*.exe` (rename: the store keeps its copy, unlinked); bcrypto, ttf2woff2 and
  node-gyp write new files; Playwright browsers go to `~/Library/Caches`; husky sets `core.hooksPath`, already set.
- No yarn patch is applied in place (`patch:` packages are patched zips); patch-package appears only in packages' own
  dev scripts.
- **An edit under node_modules** by an editor that saves in place: vim (`backupcopy=auto`) kept a linked file's inode
  when it saved. Shown with three tiny projects sharing a private store: an in-place append in one appeared in the
  second at once, a no-op `yarn` there kept it, and the third project's install made yarn re-hash the file (its mtime
  had moved) and put the original back, for all three.

## Decisions

- **Worktrees get a store of their own, not the build cache's** (the brief
  preferred the build cache's). The two in-place writers above would change files under the build cache's clones,
  whose installs skip scripts and whose files nobody edits, so a debugging `console.log` in a worktree would reach a
  perf A/B or an e2e verification build unseen. The cost is a second 4.4 GiB once. `cleanup.ts --auto` prunes both
  stores by the same rule (a file nothing links, unchanged for a day), so pruning covers it.
- **It lives in `~/.local/share/yarn-worktrees`** (`global/` for yarn's global folder, `zips/` for the cache folder;
  `$YARN_WORKTREES_HOME`), not in suite-perf-ab's home: every trezor-suite checkout and worktree depends on it, not
  a skill (Jiří, 2026-12-12; it began as `$PERF_AB_HOME/yarn-global-worktrees` and was moved, inodes and all).
- **`seed-worktree` no longer clones node_modules or install-state:** a linked install replaces every cloned file
  (73 s against 56 s for a bare worktree), and the main checkout has no node_modules anyway.
- **Zips:** `cacheFolder` points at `yarn-worktrees/zips`, for `install --link` and the parent `.yarnrc.yml` alike.
  yarn never cleans a cache folder outside the project (1,195 other revisions' zips survived), but `yarn cache clean`
  in any linked tree empties it for all of them; the next install copies the zips again from the mirror.
- Option C (`yarn workspaces focus`) stays rejected (eb57509).

## Applied in suite-skills

- `shared/worktree.ts`: `install --link` sets what the parent `.yarnrc.yml` sets, in every attempt (nmMode
  `hardlinks-global`, global folder `worktreesYarnGlobal()` or `--global-folder`, its mirror seeded from
  `~/.yarn/berry/cache`, cache folder `worktreesZips()`, which `--seed` fills); `seedMirror` and `sharedYarnCache`
  moved here from builds.ts; `seed-worktree` clones the gitignored build inputs only (`SEED_PATHS` without
  node_modules, no zips).
- `perf-code-splitting/scripts/prepare-worktree.sh`: `install --link`, no FATAL when the main checkout has no
  node_modules, no store in `$TMPDIR`.
- `suite-bundle-ab/scripts/ab.sh`: a checkout-mode run installs a linked worktree with `--link`, so perf-code-splitting's
  A/B step keeps it linked (3 s) instead of writing classic node_modules again (review finding).
- `shared/cleanup.ts`: `hardlinksStores()`, both stores pruned; `autoCleanup({ stores })`.
- `shared/docs/environment.md`: "Worktrees' node_modules".

## Applied outside suite-skills: `~/dev/satoshilabs/.yarnrc.yml` (Jiří's choice, 2026-12-12)

Every worktree, not only the skills': a `.yarnrc.yml` in the folder above them all. yarn 4.18 reads every
`.yarnrc.yml` from the project up to `/`, the nearest wins per key, and trezor-suite's sets none of these three
(checked with `yarn config get` and full installs in `nmtrial/rc/`). `~` is not expanded. Proposed for the two
worktree folders; Jiří chose the folder above, which also covers both main checkouts.

```yaml
# ~/dev/satoshilabs/.yarnrc.yml
nmMode: hardlinks-global
globalFolder: /Users/jiri.cermak/.local/share/yarn-worktrees/global
cacheFolder: /Users/jiri.cermak/.local/share/yarn-worktrees/zips
```

- Checked after it was written: `yarn config get` gives these three values in `~/dev/satoshilabs/trezor-suite`,
  `~/dev/satoshilabs/trezor/trezor-suite`, a Copilot worktree and a hand-made one; a build cache clone stays classic
  with its own cache (it lives in `$PERF_AB_HOME`, and builds.ts sets its store itself). A plain `yarn` in a fresh
  worktree linked 191,579 files to the empty store in 96 s and wrote no zips of its own (sha1 of the store clean).
  The worktrees' mirror was seeded from `~/.yarn/berry/cache` (APFS clones), so that first install stayed offline.
- Other yarn projects there: `next-app-template/template` (yarn 4, already `nmMode: hardlinks-global`) now uses
  this store too; `in-app-browsing`, `trezor-trade-api` and `trezor-trade-dashboard` are yarn 1, which ignores
  `.yarnrc.yml`.
- Not a shell `export YARN_*` nor `~/.yarnrc.yml`: both reach the build cache's clones too (builds.ts takes
  `$YARN_GLOBAL_FOLDER` as its store).
- The next `yarn` in t1, t2 and `~/dev/satoshilabs/trezor/trezor-suite` replaces their classic files (about 73 s
  each) and frees ~4.8 GiB each; their own `.yarn/cache` (1.3 GiB each) is unused from then on and can go.
- Optionally, so every new Copilot session can lint and test at once, a setup script in the app's repository
  settings for trezor-suite, made in the app's UI (a committed `.github/github-app.yml` would be a trezor-suite
  change). The app runs a `session.create` script when it creates a session, with `COPILOT_WORKSPACE_PATH` set. Not
  checked: whether it also runs for the app's prewarmed worktrees.

  ```yaml
  scripts:
    - name: Install
      command: cd "$COPILOT_WORKSPACE_PATH" && yarn && yarn workspace @suite-common/message-system build:lib
      triggers:
        - session.create
  ```

**trezor-suite needs no change** for any of it: nodeLinker `node-modules`, nmMode and globalFolder unset, scripts
allowlisted by `dependenciesMeta`, and yarn takes the rest from the parent `.yarnrc.yml` or `YARN_*` variables.
