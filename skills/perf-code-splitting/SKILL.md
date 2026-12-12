---
name: perf-code-splitting
description: >
  Run trezor-suite code-splitting issues ("Lazy load <library>", sub-issues of #28882 "Reduce bundle size")
  end to end, one fresh session per issue so each has a clean context and the whole story of its change:
  branch perf/<label>-<issue> from origin/develop, a localized lazy load, a suite-bundle-ab measurement, a
  draft PR assigned to the user when the boot set shrinks, a code-review pass, fixes for medium-or-worse
  findings, and hands-on checks of the production web app (fresh Chrome, production headers) and desktop app
  over the chrome-devtools MCP with a trezor-user-env emulator, results posted to the PR, and a video and
  screenshots of each flow for the user. Use it whenever someone wants to run, dispatch,
  start, continue or retry the lazy-load / code-splitting / bundle-size issues, lists such issue
  numbers, or a session's brief says "run perf-code-splitting for issue #N". Not for measuring an
  existing change (suite-bundle-ab), runtime perf (perf-task-workflow, suite-perf-ab), or suite-native bundles.
---

# Code-splitting issues, one session each

Two modes. Pick by what you were given:

- **Dispatch** — several issues, or "run the lazy-load issues": start one fresh session per issue and stop.
  Implement nothing yourself; your context would mix issues, and every issue deserves its own.
- **Issue** — your brief names exactly one issue: run the steps below in your own worktree, start to end.

## Dispatch

1. **Issue list.** Use the numbers you were given. Asked for "the lazy-load issues" without numbers, list
   the open sub-issues of #28882 whose title starts with "Lazy load":
   `gh api graphql -f query='query{repository(owner:"trezor",name:"trezor-suite"){issue(number:28882){subIssues(first:100){nodes{number title state}}}}}'`.
   Drop the ones an open PR already resolves (`gh pr list --repo trezor/trezor-suite --state open --search "<n> in:body"`,
   counting bodies that say `Resolve #<n>`) and say which you dropped.
2. **Label** per issue: the title without a leading "Lazy load " (any case), lowercased, every run of
   characters other than a-z/0-9 turned into "-", outer "-" trimmed: `@blockaid/client` → `blockaid-client`.
   The branch will be `perf/<label>-<issue>`. If that branch is checked out in some worktree
   (`git worktree list`), the session cannot switch to it — say so instead of starting that one.
3. **Bring up the emulated Trezor before any session starts.** `bash ~/.claude/skills/perf-code-splitting/scripts/tenv.sh up`
   (sandbox off; from any trezor-suite worktree; starts Docker Desktop and the trezor-user-env container if
   needed). The sessions' desktop checks connect a virtual Trezor through it, and the `trezor-emulator` MCP
   (`http://127.0.0.1:9003/sse`, configured in the user's settings) connects only in sessions started AFTER
   the container is up — a session started earlier falls back to `tenv.sh ws`, and only the user can reconnect
   the MCP (`/mcp`). If `up` fails because 21328 is taken (a running Suite desktop), ask the user to close it.
4. **Start the sessions** in one message (call `mark_chapter` first when there are two or more), one
   `mcp__ccd_session__start_session` each:
   - `initiation: "user_asked"`, `context: "fresh"`, `use_worktree: true`
   - `name`: `lazy-<label>` cut to 24 characters, `title`: `Lazy load <library> (#<issue>)`,
     `branch_name`: `<label>-<issue>`
   - `prompt`: `Run the perf-code-splitting skill in issue mode for trezor/trezor-suite issue #<issue> "<title>"
     (label <label>, branch perf/<label>-<issue>).`
   - `background`: `One of the "Lazy load …" sub-issues of #28882 (Reduce bundle size). Each issue runs in its own
     session; the skill holds the whole flow. The heavy steps (bundle A/B builds and the web and desktop app
     checks) share one machine-wide lock and run one session at a time, so waiting for it is normal.
     trezor-user-env is already running for the checks' emulated Trezor (shared by all sessions; drive it only
     while holding the lock). Draft PRs are assigned to cermakjiri; force pushes need the user's OK.`
5. Report the started sessions as links and stop. Do not poll them; each one reports back when it ends a turn.
6. When every session has reported its web and desktop checks (step 8), remove the container: `tenv.sh down`
   (sandbox off). Leave Docker Desktop as you found it if you can tell; say what you left running.

The app stops a session after 10 messages to other sessions without a user message in between: send follow-ups
to at most 10 sessions per user turn and say which are still pending.

Cost to mention up front: the pilot (#34540) took ~37 min and ~1M tokens, before the app checks existed; the
desktop check adds ~15 min and the web check ~10–15 min. Sessions implement and review in parallel, but every
heavy step — a bundle A/B run (~5 min), a web check or a desktop check (build to quit) — queues on ONE
machine-wide lock (`shared/heavy-lock.sh` of the suite-skills repo, `/private/tmp/claude/perf-heavy.lock`), so only
one of them runs on the machine at a time: parallel production builds, Chrome and Electron instances overload its CPU
and memory. suite-perf-ab timing sessions and suite-bundle-ab builds and boots wait on the same lock, and waiters
go first come, first served; the `[lock] waiting … held by:` lines name the holder.
With N sessions the last check can wait ~N × 35 min.

## Issue mode

### Ground rules for the whole run

- Work in your session worktree (your cwd). Run git as `git -c core.fsmonitor=false …`. Never `git config`
  (the shared `.git/config` is write-denied), never a bare `git stash`, never `git push -u`.
- **Write repo files through Bash, not Edit/Write**, once node_modules exists: the untracked
  `.claude/settings.json` carries a PostToolUse Edit|Write hook that runs `yarn lint --fix` and `yarn type-check`
  (= `nx affected` type-check) on every edit. Use a small python replace (assert one match) or a heredoc, then run
  prettier and eslint yourself. Check with `grep -A8 '"hooks"' .claude/settings.json`; if the hook is gone,
  Edit/Write are fine.
- Jest in the sandbox: `--watchman=false` and `SWC_NATIVE_BINDING_CACHE="$(cd "$TMPDIR" && pwd -P)/swc-native-cache"`
  (mkdir it). Resolve the path: swc refuses a cache root under a symlink, and `$TMPDIR` can be `/tmp/…`.
- GitHub: no `🤖 Agent …` prefix and no "Generated with Claude Code" footer anywhere (the user's standing
  instruction, overriding the CLAUDE.md prefix rule). No PR comments, no review requests, keep it draft.
- **`#` and a number is a link on GitHub**: in PR titles, bodies and commit messages `#<n>` points at issue or PR n.
  Write it bare only for a real reference (`Resolve #34540`, PR #34552); anywhere else wrap it in backticks
  (Bitcoin `#1`, React error `#185`, chunk `#9040`) or rephrase. The user un-linked such strays by hand on the
  November 2026 PRs.
- **Run unattended: no approval prompts, no questions.** A prompt stops the session until the user comes back,
  and during the app checks it also holds the machine-wide lock, so every other session waits with it (2026-11-06/07:
  46 approvals, single waits up to 7.7 h). Every one came from a hand-written compound command with `curl`,
  `docker`, `mv`, `chmod` or `git rebase -i` in it; plain calls of this skill's scripts never prompted (0 of 60+,
  sandbox off). So:
  - Call the scripts as ONE plain command, written out in full, with `dangerouslyDisableSandbox: true`:
    `bash ~/.claude/skills/perf-code-splitting/scripts/<script>.sh <subcommand> <args>`, and nothing before or
    after it: no `W=` / `OUT=` variables, no `cd … &&`, `;`, `&&`, pipes, `2>&1` or `$(…)`. OUT paths are written
    out absolute. The scripts print short output. `build`, `serve`, `run` and `ab-locked.sh` also take
    `run_in_background: true`.
  - No hand-written `curl`, `docker`, `mv` / `cp` / `rm` in build output, `pgrep` / `kill` or `chmod` in steps 3
    and 8; the subcommands cover what earlier runs did by hand:

    | Need                                           | Subcommand                                                                                                                                                  |
    | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | the bridge sees the device                     | `tenv.sh device` prints it; `tenv.sh enumerate`                                                                                                             |
    | firmware versions; one that is not the release | `tenv.sh firmwares [MODEL]`; `tenv.sh device MODEL 2-main`                                                                                                  |
    | press yes / no, the device screen              | `tenv.sh yes`, `tenv.sh no`, `tenv.sh shot <file.png>` (or the MCP)                                                                                         |
    | screenshot or video of the app                 | `web-e2e.sh shot <OUTW> <name>`; `web-e2e.sh record <OUTW> <name>` … `web-e2e.sh record-stop <OUTW>`; same on `desktop-e2e.sh` (files in `<OUT>/evidence/`) |
    | Chrome / Electron version for Test results     | printed by `web-e2e.sh wait` / `desktop-e2e.sh wait`                                                                                                        |
    | failed load                                    | `web-e2e.sh hide <OUTW> <chunk id>` → `web-e2e.sh restore <OUTW>`; same on `desktop-e2e.sh` (`quit` restores too)                                           |
    | security headers                               | `web-e2e.sh headers <OUTW> [path]`                                                                                                                          |
    | CDP targets (raw CDP client fallback)          | `web-e2e.sh cdp <OUTW>`, `desktop-e2e.sh cdp <OUT>`                                                                                                         |
    | container state                                | `tenv.sh status`                                                                                                                                            |

    Need something else? Add a subcommand to the script (with Edit) instead of running the raw command.

  - Fold fixups with `git -c core.fsmonitor=false rebase --autosquash <BASE>`: no `-i`, no `GIT_SEQUENCE_EDITOR`
    (git ≥ 2.44 autosquashes non-interactively). Write commit messages to a file with Write, then `git commit -F`.
  - Change skill files only with Edit/Write, never from Bash (`chmod`, `mv`, `cp` under `~/.claude` prompt). The
    scripts end with `esac; exit $?`, so an in-place edit cannot break a run another session has going.
  - The `chrome-devtools-electron` and `trezor-emulator` MCP servers and these three scripts are allowlisted in
    the user's `~/.claude/settings.json`; a prompt for one of them means the call strayed from the plain form.
  - Never stop to ask during the run. When something is ambiguous, take the conservative option, write down why,
    and carry on; it goes into the hand-back. The only stops are the ones this skill names: a port someone else
    holds (8a/8b) and the force push (step 9).

### 1. Issue, branch, dependencies

1. `gh issue view <issue> --repo trezor/trezor-suite --json title,body,labels,state`. Closed → stop and say so.
   An open PR that already resolves it → stop and link it.
2. `bash ~/.claude/skills/perf-code-splitting/scripts/prepare-worktree.sh <issue> <label>` with Bash
   `allowed_domains: ["github.com", "registry.npmjs.org", "registry.yarnpkg.com"]`, timeout 600000.
   It switches this worktree to `perf/<label>-<issue>` from origin/develop (or reuses the branch), clonefiles
   the yarn cache and the gitignored build inputs from the main checkout, installs with node_modules files linked
   to the worktrees' yarn store (~0.1 GiB of its own), builds the message-system config, and prints `BRANCH=` and
   `BASE=`. Keep BASE: every comparison below uses it. To reinstall later, run the script's `worktree install
   --link …` line with all its flags rather than a plain `yarn`, which writes node_modules again (~5 GiB) unless a
   parent `.yarnrc.yml` links them (`shared/docs/environment.md`); suite-bundle-ab's installs keep them linked.
   Never edit a file under node_modules: the store shares it with every linked worktree.
   If the branch already has commits from an earlier run, read them (`git log -p <BASE>..HEAD`) and continue
   from them rather than starting over.

### 2. Localized code splitting

Goal: the library leaves the **boot set** — what a user downloads before the app renders (web: `main` plus
the `app` chunk group; desktop renderer: the initial chunks) — and loads when the feature that needs it is
used. Behaviour stays the same.

- Put `import()` at the narrowest point that needs the library: `React.lazy` + `Suspense` around the smallest
  subtree that renders it, or `await import()` inside the async function or thunk that calls it. No webpack
  config changes, no new dependencies, no unrelated refactors.
- Trace every static import path from the app shell first. The issue lists the known ones; confirm with a
  grep over `packages/ suite/ suite-app/ suite-common/ networks/` (skip node_modules and suite-native*). A
  barrel re-exporting the heavy module keeps it in the boot set; `import type` is fine. Code shared with
  suite-native must keep working there.
- Mirror the earlier lazy-load commits: `f6466f0f0ce` (@zxing/library: Suspense only around the tab content
  that needs it), `f8c2d78af70` (recharts), `6cb53466382` (@reown/walletkit), `d03a26198a8` (@walletconnect/*),
  and PR #34552 (dropbox, from this flow).
- Lessons from the dropbox pilot — each one cost a review round there:
  - **Keep `import()` tree-shakable.** Destructure at the call (`const { A, B } = await import('x')`) or
    name the exports (`import(/* webpackExports: ['A', 'B'] */ 'x')`). A helper returning the whole
    namespace shipped +7.8 KB gzip of exports the static named import had dropped.
  - **A failed chunk load follows the API's existing error contract.** Where callers expect a `Result`,
    return the error result (e.g. `CONNECTIVITY_ERROR`); where they expect a boolean, return false. A raw
    rejection where none was possible before strands UI state (a modal stuck loading, a disconnect that
    never flushes). Never swallow it into a cached fallback either: the next call must load again.
  - **A lazy component retries once per mount, never per render.** Re-arming a module-level `lazy()` in the
    import's catch makes every re-render download again: react-select requested its chunk 67× in 269 ms on
    the first mount after a reload (2026-11-07; qrcode.react, react-date-range and react-markdown had the
    same loader). Keep the lazy each instance mounted with (`useState(() => Lazy)`), and re-arm it in a
    commit-phase effect of the failure component, guarded by identity so only the first one swaps it — see
    `Select.tsx` in `@trezor/components` (b54d5ea4d5). Unit test: one mount, several re-renders → 1 import.
    In the app checks, count the chunk's requests over 30 s on the failed load.
  - **User-activation work must not wait for a download.** An OAuth popup, clipboard write or fullscreen
    request started by a click is blocked if the chunk is fetched after the click; preload on mount or hover
    of the surface that offers the action.
  - Keep a loading state from shifting layout where the old code rendered synchronously.
- Follow the repo skills CLAUDE.md lists for the touched code.

Verify per touched package: `ESLINT_RUN_EXPENSIVE_CHECKS=true yarn workspace <pkg> g:eslint <files>`,
`yarn prettier --check <files>`, the co-located jest tests (update tests a now-async render breaks:
`findBy…`), and one `yarn workspace <pkg> type-check` at the end (read the first non-TS6305 error). A
failure that also happens on a clean tree is pre-existing: note it, move on.

Commit once (pre-commit hooks run, never `--no-verify`), message per `skills/git-and-commit-guidelines/SKILL.md`:
subject like `perf(<scope>): lazy load <library> to decrease initial bundle size`, short body, trailer
`Co-Authored-By: <your model> <noreply@anthropic.com>`. Do not push yet.

### 3. Measure with suite-bundle-ab

Read `~/.claude/skills/suite-bundle-ab/SKILL.md` and `~/.claude/skills/suite-bundle-ab/references/pitfalls.md`, then run through the lock
wrapper, from the worktree, with `run_in_background: true` and `allowed_domains: ["registry.npmjs.org", "registry.yarnpkg.com"]`:

```bash
bash ~/.claude/skills/perf-code-splitting/scripts/ab-locked.sh --old <BASE> --new HEAD --out <scratchpad>/bundle-ab/<issue>-1
```

Wait for the completion notice (it may queue behind other sessions first), then read `report.md`. Record
HEAD and `git status` before; confirm both are unchanged after. If the skill's scripts break, fix them in
place and say what changed.

- **Positive control:** the report's module/area lists show the library's modules left the boot set into
  an on-demand chunk.
- **Decision:** the boot set _decreased_ when it shrinks by ≥ 1 KB (gzip or raw) on at least one platform
  and grows by ≥ 1 KB on neither. Two builds of one revision differ by a few bytes; that is noise.
- Not decreased → find the static path still pulling the library in (the report's "Modules added/removed" and
  "Source bytes by area"), fix it, `git commit --amend`, measure again (`-2`). Still not decreased → stop:
  leave the branch local and unpushed and report what keeps it in the boot set.
- Also note the all-JS total: a lazy load costs ~1–2 KB gzip of loader overhead; much more means something
  stopped tree-shaking.

### 4. Push and open the draft PR

1. `git push origin HEAD:refs/heads/<BRANCH>` (`allowed_domains: ["github.com"]`; a "failed to store" credential
   line is harmless; confirm with `git ls-remote origin <BRANCH>`).
2. `gh pr create --repo trezor/trezor-suite --base develop --head <BRANCH> --draft --assignee cermakjiri
   --title "<commit subject>" --label <each label of the issue except no-QA> --body-file <file>` with this body.
   The issues carry `no-QA`, but a lazy load changes when and how a feature loads, so the user wants QA
   notes and drops `no-QA` (PR #34552):

   ```
   ## Description

   - `<function or component>`: <what now loads on demand and where the boundary sits>   (one bullet each, terse)

   ## Compared against prev. commit (`develop`)

   **Web** — `<web build dir as the report prints it>`; gzip is the real metric (served over the wire)

   | metric | old | new | delta |
   |---|---|---|---|
   | **Boot set, gzip** | … | … | **… (…%)** |
   | Boot set, raw | … | … | … |
   | All JS, gzip | … | … | … |
   | All JS, raw | … | … | … |

   **Desktop renderer** — `<desktop build dir>`; raw is the real metric (read from disk inside the asar, no transport compression)

   | metric | old | new | delta |
   |---|---|---|---|
   | **Boot set, raw** | … | … | **… (…%)** |
   | Boot set, gzip | … | … | … |
   | All JS, raw | … | … | … |
   | All JS, gzip | … | … | … |

   ## Notes for QA

   - <area> (web, desktop): <the flows that now load the library on demand>   (1–2 bullets, areas only, per skills/qa-notes)

   ## Related Issue

   Resolve #<issue>

   ## Screenshots:
   ```

3. `gh pr view <n> --json url,isDraft,assignees,labels,title` and fix what does not match. Then
   `mcp__ccd_pr__get_status`; if it does not report this PR, `mcp__ccd_pr__bind_pr` with its URL so Auto-fix
   watches it from this session.

### 5. Code review

Invoke the code-review skill on the PR: Skill `code-review`, args `medium <PR url>` — never `--comment` or
`--fix`. Give each verified finding a severity:

- **critical** — crash, data loss, security or privacy leak
- **high** — a broken feature or wrong behaviour on a common path
- **medium** — wrong behaviour on an edge path (chunk-load failure, unmount during load, a race), a guard a
  caller can hit, a lint/type/test failure CI would hit
- **low** — style, naming, comments, nits, speculative perf

### 6. Fix medium and worse

Re-check each against the code (leave a wrong one alone and say why), fix, verify as in step 2, then
`git commit --fixup=<the PR commit>` and fold it locally:
`git -c core.fsmonitor=false rebase --autosquash <BASE>` (one commit must remain). Adjust the commit body if it no longer describes the code (`--fixup=amend:<sha>`). **Do not push**:
replacing the pushed commit is a force push, and the user confirms those (CLAUDE.md).

### 7. Re-measure when the fix touched imports

Any added, removed or moved `import` / `import()` → measure again (`-after-fix`). Compare with step 3: the
boot set must still decrease, and all-JS gzip must not grow more than ~2 KB beyond step 3's. Otherwise repair
it (usually tree-shaking), amend, and measure once more.

### 8. Exercise it in the web and desktop apps

The bundle report proves where bytes went, not that the feature still works. Run BOTH production builds of
HEAD with an **emulated Trezor connected** (trezor-user-env), the web app first (8a), then the desktop app (8b).
The web app matters most for "nothing broke": its chunks really travel over the network, its CSP comes from the
production headers, and web users are most of the user base; the desktop app adds `file://` loading and the
release CSP. Drive both with the chrome-devtools MCP attached to CDP on `127.0.0.1:9222` (the
`chrome-devtools-electron` server; the web check opens its own Chrome on that port) and the device with the
`trezor-emulator` MCP. Read `references/desktop-e2e.md` first: in-page snippets, test ids, the web and device
sections, and the traps that cost time in earlier runs. Below, `web-e2e.sh <cmd>`, `desktop-e2e.sh <cmd>` and
`tenv.sh <cmd>` stand for the plain command `bash ~/.claude/skills/perf-code-splitting/scripts/<script> <cmd> …`
with the sandbox off, written out in full each time (ground rules: that form never prompts). `<OUTW>` is
`<scratchpad>/web-e2e` and `<OUT>` is `<scratchpad>/desktop-e2e`, as absolute paths.

**One session at a time.** (The machine every suite skill shares, from the tenv container to port 9222 and the
locks: `references/shared/environment.md`.) Each `build` first waits for the machine-wide heavy-work lock — the one bundle A/B
runs take too — and keeps it through its checks; `serve` / `run` refresh it while Chrome / Electron runs and
free it when that quits. So go straight from `build` to `quit` without pausing for other work, never start a
second build, Chrome or Electron while you hold it, and if you abandon a check after `build` (a failed build, a
blocker), free it with `web-e2e.sh release <OUTW>` / `desktop-e2e.sh release <OUT>`. Never break or delete another
session's lock. Each check starts the emulator after its `build` and stops it at its `quit`, so the next holder
of the lock always finds a clean slate. `tenv.sh device` also holds the emulator for this worktree until `quit`,
`release` or `tenv.sh device-off`: another session's `device` waits for it instead of wiping the emulator under
your check. Take the device after `build`, never before it: a `build` that would have to wait while this
worktree holds the emulator stops at once (exit 5) instead of risking two sessions waiting for each other.

#### 8a. Web app (fresh Chrome on :9222, production headers)

1. `web-e2e.sh build <OUTW>` with `run_in_background: true`: waits for the lock, then builds the production web
   app (Node 24, Sentry upload off) into the gitignored `suite-app/web-app/build` of this worktree.
2. `web-e2e.sh chunk '<a string only the library ships>'`: the on-demand chunk files to watch (web ids differ from
   desktop's); exits 1 when the entry chunk `main` has the string. The rest of the web boot set (the `app` chunk
   group) is checked at runtime: none of the ids may load at boot.
3. **Device, once `build` holds the lock:** `tenv.sh up`, then the device exactly as in 8b step 3, always afresh —
   the container is shared and the previous lock holder may have left the emulator wiped or stopped (seen
   2026-11-07: Suite connected to the bridge but saw no device). Web Suite starts no bridge of its own; the line
   `bridge lists 1 device(s)` that `tenv.sh device` ends with (or `tenv.sh enumerate`) confirms it.
4. `web-e2e.sh serve <OUTW>` with `run_in_background: true`: serves the build on `http://localhost:8000/` with
   the repo's production security headers (vite preview) and opens a fresh Chrome on `about:blank` with CDP on
   :9222 and Sentry hosts unresolvable. Then `web-e2e.sh wait <OUTW>` until `READY` (it prints the Chrome version
   for the Test results). Your `build` kept the heavy-work lock, so when another session's app or exploration holds
   :9222 (its lease), `serve` does not wait with it: it stops, frees the lock and the device, and says who has the
   port. Once `lock.ts status` shows `cdp` free, take them again in the order the locks allow: `build` (it waits
   for the lock and keeps it), `tenv.sh device`, then `serve`. With the device taken first, the wait for the lock
   would come after the emulator, and `serve` stops instead (exit 5). If :8000 or :9222 answers outside these
   skills (the user's dev server or Chrome), it stops: ask the user.
5. `list_pages`, select the `about:blank` page, then `navigate_page` to `http://localhost:8000/` with
   `initScript: "window.Playwright = true"` — that exposes `window.store` and `window.TrezorConnect`, and it
   applies to that one navigation only, so pass it again on every reload. Then the same checks as 8b step 5:
   boot, on demand (every Notes-for-QA area, device flows confirmed on the emulator), CSP (`web-e2e.sh headers
   <OUTW>` shows the policy served), failed load (`web-e2e.sh hide <OUTW> <chunk id>`: the preview server's SPA
   fallback then answers `index.html` as `text/html`, which `nosniff` refuses as a script, so the chunk load
   fails; `web-e2e.sh restore <OUTW>` puts it back), evidence (`web-e2e.sh record` / `shot`, files in
   `<OUTW>/evidence/`). The reference's
   web section has the setup a fresh profile needs (consent, firmware checks off for the emulator, a network). Known gap: the preview CSP lacks production's `'unsafe-eval'`, so WebAssembly compiles (Cardano
   send fees, Evolu's SQLite for Suite Sync) fail here and not in production — never report that as a regression.
   For those flows serve with `PERF_WEB_CSP=deployed` (adds suite.trezor.io's `'unsafe-eval'`, nothing else) and say so.
   If another session's server holds :8000, pass `PERF_WEB_PORT=8001` to every `web-e2e.sh` subcommand (the bridge
   admits any `localhost` port). Another session's Suite tab on the same trezor-user-env bridge takes the device
   ("Use here", THP pairing prompts that are not yours): take it back with "Use Trezor here" in your tab.
6. `web-e2e.sh quit <OUTW>` (stops a recording still running, restores hidden chunks, closes this run's Chrome and preview server, frees the
   lock), then `tenv.sh device-off`.

#### 8b. Desktop app (Electron, `file://`, release CSP)

1. `desktop-e2e.sh build <OUT>` with `run_in_background: true`: it may first wait a long time for the lock,
   then builds (~2 min) the production renderer and main, Node 24, Sentry off. It overwrites the gitignored
   `suite-app/desktop-app/{build,dist}` of this worktree only.
2. `desktop-e2e.sh chunk '<a string only the library ships>'`: the on-demand chunk ids to watch, and the static
   positive control: it exits 1 when one of the initial chunks (`main`, `vendors`, `react`, `components`)
   contains the string.
3. **Connect a virtual Trezor — before `run`.** The desktop app starts its own bridge on 21328 only when
   nothing answers there, so tenv's bridge must be up first or the app never sees the emulator.
   `tenv.sh up` (a no-op when the dispatcher already started it), then `tenv.sh device [MODEL] [VERSION]`: emulator
   start (latest release, wiped, screenshots on), bridge stop, emulator setup (the all-all seed, no PIN, no
   passphrase), bridge start (`node-bridge`), and it ends with the devices the bridge lists. One plain command
   instead of four MCP calls; the `trezor-emulator` MCP (ToolSearch `trezor-emulator`) does the same steps when
   you need finer control. Model: the one the feature targets (`T3B1` Safe 3 for homescreens, `T1B1` for Trezor
   One paths), otherwise `T3T1` (Safe 5); VERSION `2-main` only for a feature newer than the release
   (`tenv.sh firmwares <MODEL>` lists them). Say which you used.
4. `desktop-e2e.sh run <OUT>` with `run_in_background: true` (Electron dies in the sandbox). It re-enters the
   lock `build` took and starts Electron with a fresh profile under OUT. Then `desktop-e2e.sh wait <OUT>` until
   it prints `READY` (with the Electron version), and `list_pages`. When another session's app or exploration
   holds :9222, `run` stops as `serve` does (8a step 4), freeing the lock and the device: once `cdp` is free,
   `build`, `tenv.sh device` and `run` again, in that order.
5. Instrument the page (chunk registry, CSP and error listeners), pass the consent screen, wait until the
   emulated device is connected and discovery has finished (`window.store` → `device`, `wallet.discovery`),
   then check and record each:
   - **Boot:** on the dashboard, none of the library's chunk ids has loaded.
   - **On demand:** open every Notes-for-QA area, including the device ones (account pages, send up to the
     on-device confirmation, device settings, labeling with the device). The ids load, the fallback gives way
     to the real UI, and the feature works as a user would use it: click, pick, type, confirm on the device
     (`tenv.sh yes`, or MCP press-yes), and read the outcome from `window.store`, the DOM, or the device
     screen (`tenv.sh shot <OUT>/evidence/device-<name>.png`, or the MCP screenshot) — not only that something
     rendered. Never broadcast a transaction.
   - **CSP:** no violation the library causes. The reference lists the pre-existing ones; attribute any
     other.
   - **Failed load:** `desktop-e2e.sh hide <OUT> <chunk id>`, reload, open the feature: the step-2 error
     contract holds and the app never falls to its error screen, and the chunk is requested once per mount
     (count its requests over 30 s, first mount after the reload included). `desktop-e2e.sh restore <OUT>`,
     leave and re-enter: it loads again.
   - **Evidence**, so the user sees at a glance that it works and what changed — on each platform:
     - **A video of the main on-demand flow:** on the dashboard, before the chunk has loaded,
       `desktop-e2e.sh record <OUT> <area>-flow`; then drive the first Notes-for-QA flow at a human pace (pause
       ~1 s on each state) from the click that opens the feature through the fallback to the outcome (the
       picked value, the confirmed device prompt, the rendered result); then `desktop-e2e.sh record-stop <OUT>`.
       One flow per clip, no reload inside it, at most ~60 s (GitHub takes videos up to 10 MB). `record-stop`
       prints the length and, on desktop, the frame count: a handful of frames over many seconds means the window
       stopped painting, so record it again.
     - **The viewer sees every action** (the user asked for it, 2026-11-11): `record` injects a pointer overlay (red
       dot that follows the mouse, a ripple on each click, a badge for Enter/Esc/arrows, an outline on the focused
       input) and `window.__aim(el)`. Before each click, `evaluate_script` with the target's uid as an argument and
       `async (el) => window.__aim(el, 900)`: it scrolls the target into the middle of the viewport and parks the dot
       on it, so the opener of each step is on screen before it happens. Replace a field's text with `el.select()`
       then `type_text` (`Meta+A` does not select all over CDP on macOS).
     - **Screenshots:** `desktop-e2e.sh shot <OUT> <name>` of the working feature and of the failed-load state
       (`failed-load-<area>`, taken while the chunk is hidden), plus the device screen when the outcome is on the
       device. Read each PNG yourself before handing it back: it must show what its name says.
6. `desktop-e2e.sh quit <OUT>` (stops a recording still running, restores hidden chunks; in the sandbox it refuses rather than free the lock
   blindly), then `tenv.sh device-off` (stops the emulator, keeps the container and bridge for the next
   session), which together free the machine for the next session; then `git status` must be clean. If this
   session ran `tenv.sh up` itself because no dispatcher did (a single-issue run), finish with `tenv.sh down`. Name what
   the emulator could not cover (a physical USB or Bluetooth path, another model's flow).

A bug found here is fixed as in step 6 (fixup, fold locally, no push) after `quit` has freed the lock, and
step 7 applies when the fix touched imports.

7. **Post the test results to the PR description**, always and without asking (the user asked for it on
   2026-11-07, PRs #34552–#34596). Patch the LIVE body block-wise as in step 9 — `gh pr view --json body`,
   keep trezor-bot's marker sections and CRLF, assert the anchor matches once, `gh pr edit --body-file`,
   re-fetch and diff — inserting this section right before `## Related Issue` (or replacing an existing
   `## Test results` block). Report only what actually ran, from your own notes; a check you skipped goes
   under "Not tested", never as passed. No agent prefix, no footer.

   ```
   ## Test results

   Production builds of `<sha tested>`, driven over CDP with the chrome-devtools MCP.

   - **Tools:** chrome-devtools MCP (`chrome-devtools-electron` server, CDP :9222) for web (Chrome <version>) and desktop renderer; device via <`trezor-emulator` MCP | trezor-user-env websocket API (`tenv.sh`) | none>
   - **Wallet:** <emulated Trezor Safe 5 (`T3T1`, firmware x.y.z) on trezor-user-env, all-all test seed, real backends | synthetic state via `window.store` dispatches | no device>

   **Web** (`vite preview` with the repo's production headers, fresh Chrome profile)
   - ✅ Boot: chunk(s) `<ids>` not loaded on the dashboard
   - ✅ <area>: <what was done> → <observed outcome>   (one line per Notes-for-QA flow exercised)
   - ✅ Failed load (chunk file hidden → load refused): <what the user saw>; file restored → loads on re-entry
   - ✅ CSP: no new violations

   **Desktop** (unpacked Electron, `file://`, fresh profile)
   - ✅ Boot / <area> / Failed load / CSP, as above
   - ❌ <anything that failed, on either platform, and what happened to it>

   ----

   - Not tested: <physical USB/BLE, flows the emulator or the seed could not reach, …>
   ```

   Terse, one line per check, outcomes not intentions. Keep the empty line above `----`: directly under a text
   line markdown turns that line into a heading instead of drawing the divider. Before `gh pr edit`, check every
   `#` followed by a digit in the section you add (ground rules: backticks unless it is an issue or PR). When the
   PR head differs from the tested commit (an unpushed fixup, a later push), name both and say which checks the
   difference could affect.

### 9. Hand back

Wrap up with: the PR link, the boot/total numbers per platform, the positive control, findings fixed and left
(with reasons), the web and desktop app checks (what loaded when, the flows exercised, the failed-load result,
the clips and screenshots, per platform) and what stayed unverified, that the `## Test results` section is in the PR body (step 8.7), and
any skill script change. Then `bash ~/.claude/skills/suite-env/scripts/suite-env.sh cleanup --session`: tell the user what this session
added to the shared homes and suggest removing what it marks (`cleanup --session --yes` when they agree); then
`cleanup --yes`: the cleanup every skill shares removes the build cache's clones unused for a day whose branch is gone
(suite-bundle-ab's `--clones` runs leave clones there).

Show the evidence: one `SendUserFile` call with `display: "render"` and `status: "proactive"` carrying both
platforms' flow videos and the screenshots that show the change (the working feature, the failed-load state, the
device screen when it matters) from `<OUTW>/evidence/` and `<OUT>/evidence/`, captioned with what each shows. GitHub
has no API for attachments (`gh` 2.92 has no `--attach`), so leave the PR's `## Screenshots:` empty for the user to
drag them in, and say so; never commit them or upload them elsewhere to get a URL. Only when the user asks to put them
in the PR and signs in to GitHub themselves in a scratch-profile Chrome on CDP :9222: upload each through the PR page's
comment box with the MCP's `upload_file` (memory/github-attachment-videos), patch the URL into `## Screenshots:`
block-wise with a covered / not-covered note, then close that Chrome and delete its profile.

When step 6 or 8 left a local commit, ask whether to force-push. On a yes:
`git push --force-with-lease=refs/heads/<BRANCH>:<remote sha> origin HEAD:refs/heads/<BRANCH>`, then patch
the PR body **block-wise** (the Description bullets, the tables, and the Test results' tested commit) into the live body — trezor-bot appends
marker sections and the user may have trimmed it, so never re-upload a whole local draft; assert one match,
`gh pr edit --body-file`, re-fetch and diff.
