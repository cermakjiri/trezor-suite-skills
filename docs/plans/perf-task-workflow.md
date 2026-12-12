# Plan: incorporate `perf-task-workflow` into `suite-skills` (2026-12-12)

Source: `~/.claude/skills/perf-task-workflow/` (`SKILL.md`, `references/templates.md`, mirrored by a symlink from
`~/.copilot/skills/perf-task-workflow`). Nothing is changed until this plan is approved. Each implementation phase
ends with `pnpm run check` (`typecheck`, `lint`, `format:check`, `check:scripts`, `check:links`, `check:skills`,
`test`), developed in a separate `git worktree` of `suite-skills` and merged while `node shared/lock.ts status` is
idle.

## Problem

`perf-task-workflow` is the last suite workflow skill still living as a plain directory outside `suite-skills`. Since
it was written (2026-11-26, last touched 2026-12-11), both `suite-skills` (the `pr-e2e-skills` foundation, `pr-deliver`,
`shared/builds.ts`, `shared/cleanup.ts`, and `boot-ab-skill-fixes`) and `trezor-suite`'s own `skills/` (React Compiler
checks, `performance-*` rules, PR/QA templates) moved ahead of it.

Verified gaps in the current copy:

| Gap                                                        | Where in current skill                                                                                                                                                | Why it matters                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-skill backticked paths break `pnpm check:links`      | `SKILL.md:177` (`` `references/workflow-details.md` ``), `SKILL.md:185` (`` `rig/fnbench.mjs` ``), `references/templates.md:107` (`` `assets/ui-check-comment.md` ``) | `tools/check-links.ts` resolves bare `references/`, `rig/` and `assets/` paths inside the skill's own directory; all three fail `check:links` until qualified with `~/.claude/skills/<owner>/…`.                                                                                                                                                                                                                        |
| Missing monorepo wiring                                    | `~/.claude/skills/perf-task-workflow/`                                                                                                                                | No `references/shared` symlink to `shared/docs/`, no `evals/trigger-evals.json`, not listed in `README.md` (diagram, layout, symlink loop), and `~/.copilot/skills/perf-task-workflow` links to `~/.claude/skills/` instead of `suite-skills/skills/`.                                                                                                                                                                  |
| Partial `pr-deliver` reuse & duplicate validation          | `SKILL.md:81-97`, `:156-170`                                                                                                                                          | Step 2 runs per-package `type-check` on every commit, then Step 3 runs `pr-deliver check` which runs per-package `type-check` again in a cached clone. CI watching hardcodes Claude-only `ccd_pr` instead of `pr-deliver ci --wait`; fixup force-pushes and PR comments bypass `pr-deliver`.                                                                                                                            |
| Stale `suite-perf-ab` / `suite-bundle-ab` guidance         | `SKILL.md:183-203`                                                                                                                                                    | Missing desktop boot (`rig/boot.mjs`) and web cold load (`suite-bundle-ab --load`); unattended page-rig default is still `--accept-behind=merge-base` instead of `--accept-behind=replay` (`c1741d6`); omits synthetic desktop `"bridgePort": 21338` (`a39a751`); omits `house-rules.md` and React Compiler coverage; fnbench `--run` naming is unspecified.                                                            |
| Underused `record-changes`, `suite-states` & `suite-drive` | `SKILL.md:230-250`                                                                                                                                                    | Doesn't leverage `record-changes`'s P7 `RC_DEVICE=none` + `suite-states` (`flows/setup-synthetic.mjs`, `RC_STATE`) and `--bridge-port=21338` for render/selector changes, nor `suite-drive observe` (`suite.actions` + `suite-env backend mock`) for action/request-reduction fixes.                                                                                                                                    |
| Missing `shared/cleanup.ts` and unsafe container teardown  | `SKILL.md:252`                                                                                                                                                        | Says "containers down" without checking whether another session holds the shared `suite-tenv` emulator, and never runs `suite-env cleanup --session` (per-session disk report & removal suggestion, `373c278`) or `suite-env cleanup --yes` (`shared/cleanup.ts --auto --yes`).                                                                                                                                         |
| Hand-maintained `STATE.md` drifts on fixups/rebase         | `SKILL.md:72-76`, `:268-271`                                                                                                                                          | Rewriting commits via `--fixup` + `--autosquash` or rebase silently leaves recorded SHAs, fnbench `revs`, and `record-changes` pairs pointing at superseded commits.                                                                                                                                                                                                                                                    |
| Claude-only tool names & assumptions                       | `SKILL.md:49-65`, `:75`, `:100-102`, `:170`                                                                                                                           | Hardcodes `Explore`, `.claude/settings.json` `PostToolUse` hook (absent in `trezor-suite`), sandbox batching, and `ccd_pr` instead of `suite-skills`'s capability-first convention (`boot-ab-skill-fixes` Phase 6).                                                                                                                                                                                                     |
| Drift from `trezor-suite/skills/*`                         | `SKILL.md:107`, `:115-153`, `:164-169`; `references/templates.md:4`, `:51-72`                                                                                         | Doesn't reference `skills/performance-*` (especially `performance-react-hooks` & `yarn react-compiler:check`), `skills/defensive-programming` (`toSorted`), or `skills/tests`; `templates.md` writes `"No QA needed"` (contradicting `skills/qa-notes`), omits `## Screenshots:` from `.github/pull_request_template.md`, and says "no agent prefix" (conflicting with `skills/github-write-actions` and `pr-deliver`). |

Goal: make `perf-task-workflow` a first-class, thin orchestrator in `suite-skills` that delegates every build, check,
delivery, measurement, state, exploration, recording and cleanup concern to the monorepo's existing skills and
`shared/` modules, and defers every coding, performance, testing, commit and PR rule to `trezor-suite`'s own `skills/`.

## How it fits in `suite-skills`

```mermaid
flowchart TD
  PTW[perf-task-workflow<br/>orchestrator] --> PA[suite-perf-ab]
  PTW --> BA[suite-bundle-ab]
  PTW --> RC[record-changes]
  PTW --> DL[pr-deliver]
  PTW --> DR[suite-drive]
  PTW --> ENV[suite-env]
  RC --> ST[suite-states]
  DR & ST --> ENV
  ENV & RC --> L[shared/e2e]
  ENV & DL & RC & PA & BA --> B[(shared/builds.ts)]
  ENV & PA & RC & DL --> CL[(shared/cleanup.ts)]
```

Sibling boundaries (explicitly kept separate, never duplicated inside `perf-task-workflow`):

- **`perf-code-splitting`**: lazy-loading / code-splitting sub-issues of `#28882` (one fresh session per issue,
  `suite-bundle-ab`, web/desktop chunk-hide & CSP checks). `perf-task-workflow` handles runtime perf issues (one PR,
  one commit per related issue).
- **`pr-e2e-workflow`** (`pr-scenarios` + `suite-e2e-author` + `suite-ab-verify`): authoring and A/B-verifying new
  Playwright e2e tests in `suite/e2e`. When a runtime perf PR also needs permanent e2e regression tests, hand off to
  `pr-e2e-workflow` after Step 3 or Step 5.
- **`extended-code-review`**: full multi-lens PR review (optional user-requested step, not run inside every unattended
  perf loop).

## Reuse map

### 1. Reusing existing `suite-skills` skills & `shared/`

| Workflow stage                                | Reuse from `suite-skills`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | What `perf-task-workflow` keeps itself                                                                                                                                                                           |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Environment, locks, worktree prep**         | `references/shared/environment.md` (`shared/docs/environment.md`), `shared/lock.ts`, `shared/worktree.ts` (lock-safe `fetch`, `install --link` into `~/.local/share/yarn-worktrees` — never requiring `node_modules` in the main checkout, `9924e13` / `a503e16` / `6b1eb77` — and `message-system build:lib`)                                                                                                                                                                                                                                                                                                                                                                | Branch naming (`perf/<label>-<first-issue>`), multi-issue scope & unattended defaults.                                                                                                                           |
| **Step 2–3: Check, push, PR comments & CI**   | **`pr-deliver`** (`shared/deliver.ts`): `check` (replayed onto `origin/develop` tip in a cached clone: prereqs, per-package `type-check`, `--findRelatedTests` unit tests, `ESLINT_RULE_SET=all`, plus `prettier --check` & conditional `react-compiler:check` in P1), `push` (fast-forward, or `--rebase` / `--force-with-lease` only with user permission), keyed `comment` (`--key profiling`, `--key ui-check`), `ci --wait` (replaces Claude-only `ccd_pr`), `status`.                                                                                                                                                                                                   | Fast per-commit local loop (focused jest + `prettier` + `eslint.mjs` + `react-compiler:check`), `gh pr create --draft --assignee @me`, live-body PR description patching (or `pr-deliver patch-body` per D3).    |
| **Step 4: Profiling**                         | **`suite-perf-ab`**: `rig/fnbench.mjs` (`--run=<task>-i<issue>`), page rig (`revs.mjs --accept-behind=replay`, `build.mjs`, `plan.mjs`, `aggregate.mjs`, `report.mjs`, `attr.mjs`, `"bridgePort": 21338` for synthetic desktop), **`rig/boot.mjs`** (desktop boot milestones), `references/workflow-details.md` ("Input sizes in real use"), `references/house-rules.md`, `references/problem-classes.md`, `references/desktop.md`. **`suite-bundle-ab`**: bytes shipped & `--load` web cold load.                                                                                                                                                                            | Tool-selection table, unattended defaults (AC/battery override, `--accept-behind=replay` → `merge-base` fallback, synthetic default), per-issue `revs: { A: <sha>~1, B: <sha> }`, PR profiling comment template. |
| **Step 5: UI check & behaviour verification** | **`record-changes`**: `rc.sh init/pair/build/run/trial/compare/collect/quit` (already on `shared/builds.ts` `plain` profile and `shared/states.ts`), `assets/ui-check-comment.md`, `references/upload.md`. **`suite-states`**: `RC_DEVICE=none` + `flows/setup-synthetic.mjs` + `RC_STATE` (`remembered-evm-wallet`, `synthetic-many-accounts`, etc., with `--bridge-port=21338`). **`suite-drive`** + **`suite-env`**: finding testids (`suite.testIds`/`suite.find`), inspecting store (`suite.state`), and counting Redux actions (`suite.actions`) + mock backend calls (`suite-env backend mock`) when a perf fix reduces dispatches/requests with no visual pixel diff. | One pair per commit (`i<issue>`), reusing Step 4a call-site trace to pick flows, regression fixup loop (fixup → autosquash → `sync` stale SHAs → rebuild after → re-record / re-benchmark).                      |
| **Step 6: Cleanup**                           | **`suite-env cleanup --session`** (report this session's disk share & suggest `--session --yes`, `373c278`) + **`suite-env cleanup --yes`** (`shared/cleanup.ts --auto --yes`), `rc.sh quit <WORK>`, `suite-env quit --work <WORK>`, `rc.sh env down` / `suite-env/scripts/tenv.sh down` _only when this run started tenv and no other session holds the emulator_.                                                                                                                                                                                                                                                                                                           | Final summary message (verdicts, behaviour differences, headline numbers, coverage gaps, items awaiting user, session disk share).                                                                               |

### 2. Reusing existing `trezor-suite` monorepo skills (`skills/`)

Point to these by skill name and path rather than duplicating their prose (same pointer convention as
`skills/suite-perf-ab/references/house-rules.md`):

| Stage                                          | `trezor-suite` skill / doc                                                                                                                                                                                                | What it supplies                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Every edit**                                 | Root `AGENTS.md` + nearest `AGENTS.md` along each edited file's path                                                                                                                                                      | Package boundaries (app vs lego), verification gates, confidential data rules.                                                                                                                                                                                                                                                                                              |
| **Step 1–2 & 4c: Perf fixes & reading**        | `skills/performance-complexity/SKILL.md`, `skills/performance-react-hooks/SKILL.md`, `skills/performance-dom/SKILL.md`, `skills/performance-scheduling/SKILL.md`                                                          | Exact fix patterns (`Map`/keyed assign into Immer draft, `createWeakMapSelector`, `returnStableArrayIfEmpty`, `IntersectionObserver`, `requestIdleCallback` with timeout), React Compiler `REACT_COMPILER_PATHS` / bail-outs / frozen-read blockers (`watch()`, `getValues()`, `formState.errors`), and the mandatory **`yarn react-compiler:check`** gate for React edits. |
| **Step 2: Safe rewrites & tests**              | `skills/defensive-programming/SKILL.md`, `skills/redux/SKILL.md`, `skills/components/SKILL.md`, `skills/tests/SKILL.md` (+ `tests-common`, `tests-native`)                                                                | Non-mutating array methods (`toSorted`/`toReversed`/`toSpliced`/`with`, critical because `immutableCheck` is `false` in Suite stores), Immer draft vs frozen state, co-located `.test.ts(x)` (no `__tests__/`), translation IDs, simple mocks, branded constructors.                                                                                                        |
| **Step 2: Commits**                            | `skills/git-and-commit-guidelines/SKILL.md`                                                                                                                                                                               | Conventional Commits (`perf(<scope>): …`), explicit path staging (never pick up stray `submodules/trezor-common` changes), never commit scratch/plan files.                                                                                                                                                                                                                 |
| **Step 3–5: PR, QA notes, comments & privacy** | `.github/pull_request_template.md`, `skills/pull-requests/SKILL.md`, `skills/pr-description/SKILL.md`, `skills/qa-notes/SKILL.md`, `skills/github-write-actions/SKILL.md`, `skills/analytics-and-sentry-privacy/SKILL.md` | Exact template headings (keep `## Screenshots:`; preserve `<!-- ...:START -->` bot blocks), `## Notes for QA` empty or area-only bullets (no `"No QA needed"` text — use the `no-QA` label), no approve/merge, explicit user task for writes, agent-prefix rule (D2), public test wallets / synthetic data only in dumps, clips and comments.                               |

## Decisions (Phase 0)

All five decisions take the recommended defaults: **D1 = Option A** (`shared/perf-workflow.ts`), **D2 = Option A**
(follow `trezor-suite/skills/github-write-actions` with `--agent "<Model> <Version>"`), **D3 = all three `pr-deliver`
upgrades** (`--key`, `prettier` + conditional `react-compiler:check`, `patch-body`), **D4 = `RC_DEVICE=none` +
`suite-states` default / `suite-drive observe` for dispatch & request counts**, **D5 = explicit hand-offs**.

- **D1 — Structured state CLI (`shared/perf-workflow.ts`) vs Markdown-only `STATE.md`.**
  - _Option A (recommended):_ Add a thin `shared/perf-workflow.ts` (invoked via
    `skills/perf-task-workflow/scripts/perf-task-workflow.sh`) storing structured per-issue state under `perf` in
    `$W/work.json` (the same `Work` schema `shared/suite-env.ts` already uses for `pr-e2e-workflow`'s `workflow` key, so
    `suite-env`, `pr-deliver`, `record-changes` and `perf-task-workflow` share one `$W`). Commands:
    - `init --work $W --from <checkout> --issues 31123,31124 [--branch …] [--base develop] [--prep]`
    - `issue <N> --work $W [--verdict relevant|already-fixed|changed] [--commit <sha>] [--fixed-by <pr>] [--profile-run <id>] [--profile-status …] [--pair <name>] [--flow <name>] [--record-verdict …]`
    - `sync --work $W` — after an autosquash or rebase, re-resolves each issue's commit SHA from `git log` and marks
      any profiling run or recording pair tied to a superseded SHA as `stale`, preventing stale numbers or "identical"
      verdicts from being posted over rewritten code.
    - `status --work $W [--md | --json]` — renders the compact status table (replacing hand-edited `STATE.md`) by
      combining `work.json`, `deliver/state.json` and `record-changes` kept builds.
      Orchestration judgment stays in `SKILL.md` (unlike `pr-e2e-workflow`'s linear single-PR step runner, multi-issue
      per-commit perf work needs flexible agent control).
  - _Option B:_ Keep `perf-task-workflow` purely Markdown + hand-written `STATE.md`, adding no `shared/perf-workflow.ts`.
    Smaller first PR, but keeps manual SHA bookkeeping and stale-evidence risk.

- **D2 — Agent prefix on PR descriptions and comments.**
  There is an existing policy conflict across the two repos:
  - `trezor-suite/skills/github-write-actions/SKILL.md` (mandatory, "No other skill, workflow, default completion
    behavior or inferred intent overrides them") and `shared/deliver.ts:472-479` require `🤖 Agent <Model> <Version>:` on
    every comment and PR description written by an agent.
  - Current `perf-task-workflow/SKILL.md:107`, `record-changes/SKILL.md:266`, and `perf-code-splitting/SKILL.md:83`
    forbid any agent prefix (reflecting an older standing user instruction for draft PRs).
  - _Option A (recommended):_ Follow `trezor-suite/skills/github-write-actions` everywhere and post through `pr-deliver`
    with `--agent "<Model> <Version>"` (bringing `perf-task-workflow` in line with `pr-e2e-workflow` and `pr-deliver`,
    and noting `record-changes` / `perf-code-splitting` as a follow-up if desired).
  - _Option B:_ Keep draft PRs unprefixed for Jiří's own workflow by adding an explicit `--no-agent-prefix` opt-out to
    `pr-deliver comment` (default still prefixed so `github-write-actions` holds unless opted out), so
    `perf-task-workflow` and `record-changes` still reuse `pr-deliver` for keyed idempotent comment patching.

- **D3 — Shared upgrades in `pr-deliver` (`shared/deliver.ts`).**
  - _Recommended:_
    1. **Keyed idempotent comments:** add `--key <name>` to `pr-deliver comment` (default `pr-deliver`, marker
       `<!-- suite-skills:<key> -->`), storing per-key `{ id, url, action, at }` under `comments` in
       `WORK/deliver/state.json` (preserving top-level `comment` for backward compatibility). Allows one PR to maintain
       independent auto-updated `profiling`, `ui-check`, and `pr-deliver` comments without hand-rolled `gh api PATCH`
       scripts.
    2. **Pre-push formatting & React Compiler checks in `pr-deliver check`:** run `yarn prettier --check <changed>` on
       changed files and run `yarn react-compiler:check` when any changed file is `.tsx` or sits under a path listed in
       `suite-app/app/webpack/reactCompiler.ts`. Benefits both `perf-task-workflow` and `pr-e2e-workflow`.
    3. **Safe live-body PR description patching (`pr-deliver patch-body`, optional):** fetch live body via `gh pr view`,
       preserve `<!-- ...:START -->` bot sections and CRLF, verify the target section heading matches once, support
       `--dry-run`, update via `gh pr edit`, and re-fetch to verify. Reused by `perf-task-workflow` (and later
       `perf-code-splitting`).

- **D4 — Default recording environment & action-count checks in Step 5.**
  - _Recommended:_ For unattended runs, default render/selector/reducer UI checks to `record-changes` with
    `RC_DEVICE=none` + `suite-states` (`flows/setup-synthetic.mjs` + `RC_STATE`, e.g. `remembered-evm-wallet` or
    `synthetic-many-accounts`) — 5–10 s setup, deterministic dumps, zero emulator contention, and isolated on
    `--bridge-port=21338`. Keep the real emulator (`T2T1`, mainnet all-all / regtest / electrs) for changes in sync,
    discovery, backends, signing, or fiat rates. When a perf fix reduces Redux dispatches or backend calls without a
    visual diff, verify counts with `suite-drive observe` + `suite-env backend mock` instead of recording a decorative
    clip.

- **D5 — Keep review and Playwright e2e authoring as explicit hand-offs.**
  - _Recommended:_ Do not bolt `extended-code-review` or `pr-e2e-workflow` onto every unattended `perf-task-workflow`
    run. Keep Step 2's focused behaviour audit (aliasing, atomicity, missing values, order/duplicates) paired with
    `trezor-suite`'s `skills/performance-*` and `skills/defensive-programming`, and state clear hand-off rules to
    `pr-e2e-workflow`, `perf-code-splitting` and `extended-code-review`.

## Phases

| Phase | Content                                                                                                                                                                                                                                                                                                | Depends on | Done when                                                                                                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0    | Decide D1–D5                                                                                                                                                                                                                                                                                           | —          | Answers recorded below                                                                                                                                                                                  |
| P1    | Extend `shared/deliver.ts` (`--key`, `prettier` + conditional `react-compiler:check`, optional `patch-body` & D2 flag) + unit tests + `skills/pr-deliver/SKILL.md`                                                                                                                                     | P0         | `pnpm check` green; new cases pass in `shared/test/deliver.test.ts`                                                                                                                                     |
| P2    | Import `skills/perf-task-workflow/`, link `references/shared`, fix `check:links` paths, rewire Steps 1–6 onto `suite-skills` & `trezor-suite/skills/*`, update `references/templates.md`, add `evals/trigger-evals.json`                                                                               | P1         | `pnpm check` green; `description` ≤ 1,024 chars; zero broken links; triggers cleanly separated from sibling skills                                                                                      |
| P3    | Add `shared/perf-workflow.ts` (`init`, `issue`, `sync`, `status`) + `scripts/perf-task-workflow.sh` + `shared/test/perf-workflow.test.ts` (skip if D1 = Option B)                                                                                                                                      | P0, P2     | `pnpm check` green; unit tests cover `work.json` coexistence, SHA re-resolution after rebase/autosquash, and stale-evidence detection                                                                   |
| P4    | Monorepo coherence: update `README.md` (`How the skills fit together` Mermaid diagram + caption, `Layout`, `Symlink setup` loop), `record-changes/SKILL.md:252` non-interactive `--autosquash` (and optional `upload.md` → `pr-deliver comment --key ui-check`), `perf-code-splitting` cross-ref check | P2         | `pnpm check` green; `README.md` diagram, layout and symlink loop include `perf-task-workflow`                                                                                                           |
| P5    | Merge worktree to `main` (locks idle), move `~/.claude/skills/perf-task-workflow` to `~/.claude/skills.pre-monorepo/`, atomically swap both symlinks, verify discovery in fresh Copilot & Claude sessions, dogfood on one perf issue                                                                   | P1–P4      | Fresh sessions list `perf-task-workflow`; one end-to-end or dry-run replay exercises triage → commit → `pr-deliver check` → `fnbench` → `record-changes` (`RC_DEVICE=none`) → `suite-env cleanup --yes` |

### Phase details

#### P1: `shared/deliver.ts` (`pr-deliver`)

1. **`comment --key <id>`**:
   - Validate `<id>` (`/^[a-z0-9][a-z0-9-]*$/`), default `'pr-deliver'`, marker `<!-- suite-skills:${key} -->`.
   - Search existing comments matching that exact marker so `--key profiling` and `--key ui-check` never overwrite each
     other or `pr-e2e-workflow`'s default comment.
   - Store under `s.comments[key]` in `WORK/deliver/state.json` (and keep `s.comment` updated for backward compatibility).
   - Apply D2's prefix decision (`--agent` required by default; `--no-agent-prefix` only if D2 picks Option B).
2. **`check` additions**:
   - Run `prettier --check` on changed files that Prettier covers (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.json`,
     `.md`) inside the checked clone.
   - Run `yarn react-compiler:check` when any changed file is `.tsx` or sits under a compiled path in
     `suite-app/app/webpack/reactCompiler.ts` (and the clone's root `package.json` defines `react-compiler:check`).
3. **`patch-body` (if D3 includes it)**:
   - `pr-deliver patch-body --work $W --pr <N> --heading "## Description" --body-file <file> [--dry-run]`: fetches live
     PR body, keeps CRLF and everything from the first `<!-- ...:START -->` marker onward intact, asserts the target
     heading matches once, patches, re-fetches and confirms only the target section changed.
4. **Tests**: pure unit tests in `shared/test/deliver.test.ts` for keyed marker generation/idempotency, `comments` state
   migration, React Compiler trigger predicate, and `patch-body` bot-marker preservation + anchor uniqueness.

#### P2: `skills/perf-task-workflow/`

1. **Directory layout**:
   ```text
   skills/perf-task-workflow/
     SKILL.md
     references/
       templates.md
       shared -> ../../../shared/docs
     evals/
       trigger-evals.json
     scripts/
       perf-task-workflow.sh        # added in P3 if D1 = Option A
   ```
2. **`SKILL.md` updates**:
   - **Front matter**: keep `name: perf-task-workflow` and `description` ≤ 1,024 chars (currently 997 chars — verify with
     `pnpm check:skills`). Mention `pr-deliver` and `suite-perf-ab`/`record-changes` clearly without bloating.
   - **Shared environment**: link `references/shared/environment.md` (via the `references/shared` symlink) for locks,
     `suite-tenv`, `:21328`, `:9222`, and the shared build cache.
   - **Fix `check:links` paths**: replace bare `` `references/workflow-details.md` ``, `` `rig/fnbench.mjs` ``, and
     `` `assets/ui-check-comment.md` `` with `~/.claude/skills/suite-perf-ab/references/workflow-details.md`,
     `~/.claude/skills/suite-perf-ab/rig/fnbench.mjs`, and
     `~/.claude/skills/record-changes/assets/ui-check-comment.md`.
   - **Harness-agnostic phrasing**: replace Claude-only names with capability-first phrasing ("a read-only exploring
     subagent (Claude: Explore)", "watch CI with `pr-deliver ci --wait` (or the harness's PR-watch tool, e.g. Claude:
     `ccd_pr`)"; scope `.claude/settings.json` hook and sandbox batching notes to harnesses that have them; note
     `~/.claude/skills/…` or `~/.copilot/skills/…`).
   - **Step 1 (Triage)**: load the matching `trezor-suite` `skills/performance-*` skill during triage so relevance and
     proposed fix shape are checked against the repo's own rules (e.g., whether a file is already React-Compiler
     compiled before proposing manual memoization).
   - **Step 2 (Implement)**:
     - Reference `trezor-suite`'s `skills/performance-{complexity,react-hooks,dom,scheduling}`, `defensive-programming`,
       `redux`, `components`, `tests`, `git-and-commit-guidelines`, and nearest `AGENTS.md`.
     - Split checks cleanly: fast per-commit loop locally (focused jest with resolved `SWC_NATIVE_BINDING_CACHE` +
       `yarn prettier --check` + `ESLINT_RULE_SET=all node packages/eslint/bin/eslint.mjs <files>` +
       `yarn react-compiler:check` when React code changed), deferring the heavy per-package `type-check` to Step 3's
       `pr-deliver check` (which runs it once in a cached clone replayed onto `origin/develop`'s tip).
     - Use non-interactive `git -c core.fsmonitor=false rebase --autosquash <base>` (git ≥ 2.44) for fixups.
   - **Step 3 (Draft PR & delivery)**:
     - `pr-deliver check --work $W --branch <branch>` → `pr-deliver push --work $W --branch <branch>` → `gh pr create
       --draft --assignee @me` (using `.github/pull_request_template.md`, `skills/pr-description`, `skills/qa-notes`, and
       D2's prefix rule) → `pr-deliver ci --wait --work $W --pr <N>` in the background (or harness PR-watch).
     - After review/regression fixups: `pr-deliver check` again, and `pr-deliver push --force-with-lease` only after the
       user explicitly approves a force-push.
   - **Step 4 (Profile — `suite-perf-ab` + `suite-bundle-ab`)**:
     - Expand the 4b tool-selection table:
       - Pure function / reducer / selector / util / worker / connect / desktop main → `suite-perf-ab`'s `rig/fnbench.mjs`
         (`--run=<task>-i<issue>` so runs stay separate and preserved under `$PERF_AB_HOME/runs/`).
       - User-visible interaction (renders, commits, layout, INP, memory, IndexedDB) → `suite-perf-ab` page rig.
       - Desktop startup / boot milestones → `suite-perf-ab`'s `rig/boot.mjs`.
       - Web cold load & bundle bytes → `suite-bundle-ab` (`ab.sh` / `--load`).
     - Update unattended defaults: `--accept-behind=replay` first (fall back to `--accept-behind=merge-base` on conflict
       with caveat); set `"bridgePort": 21338` in `run.json` for synthetic desktop runs (`references/shared/environment.md`).
     - In 4c (honest reading): cite `suite-perf-ab/references/house-rules.md` (name the repo rule, check React Compiler
       coverage per side, and use the fixed stance for a rule-mandated fix on a cold call site).
     - In 4d (publish): post/update via `pr-deliver comment --key profiling --work $W --pr <N> --body-file …`.
   - **Step 5 (Record & verify UI — `record-changes` + `suite-states` + `suite-drive`)**:
     - State the environment choice per D4 (`RC_DEVICE=none` + `flows/setup-synthetic.mjs` + `RC_STATE` for render/selector
       changes; real emulator for sync/discovery/device/backend/fiat-rate changes; `suite-drive observe` + `suite-env
       backend mock` for dispatch/request-count fixes with no visual diff).
     - Point to `suite-drive` (`suite.testIds`, `suite.find`, `suite.state`) for finding selectors and inspecting store
       slices while writing flows.
     - Post/update the UI check comment via `pr-deliver comment --key ui-check` after `record-changes` uploads clips
       (preserving the non-blocking sign-in rule).
     - On regression fixups: fixup → non-interactive `--autosquash` → `perf-task-workflow.sh sync` (P3) to flag stale
       SHAs → rebuild after → re-record & re-benchmark if touched.
   - **Step 6 (Wrap up)**:
     - `rc.sh quit <WORK>` (and `suite-env quit --work <WORK>` if used), stop `suite-tenv` (via `rc.sh env down` or
       `~/.claude/skills/suite-env/scripts/tenv.sh down`) only if this run started it and no other session holds the
       emulator, run `bash ~/.claude/skills/suite-env/scripts/suite-env.sh cleanup --session` (report what this session
       added to the shared homes and suggest `cleanup --session --yes` unless more runs on this PR are coming, matching
       `pr-e2e-workflow`, `record-changes`, and `perf-code-splitting`), then `suite-env.sh cleanup --yes`, confirm clean
       tree and branch checked out, update state, send final message.
3. **`references/templates.md` updates**:
   - Align PR description template with `.github/pull_request_template.md`, `skills/pr-description`, and `skills/qa-notes`
     (leave `## Notes for QA` empty when `no-QA` applies instead of writing `"No QA needed"`, include `## Screenshots:`,
     apply D2's agent-prefix rule).
   - Reference `~/.claude/skills/record-changes/assets/ui-check-comment.md` (passes `check:links`).
   - Note privacy rule (`skills/analytics-and-sentry-privacy` + root `AGENTS.md`: no real addresses, balances, txids,
     labels or secrets in any template output).
4. **`evals/trigger-evals.json`**:
   - Positive queries: single/multi runtime perf issues, "fix and profile", "fix, measure and record", "same workflow for
     #N, add it to the PR", slow reducer/selector/re-render/desktop-boot issues.
   - Negative queries: lazy-load / `#28882` (`perf-code-splitting`), profile-only (`suite-perf-ab`), record-only
     (`record-changes`), bundle-only (`suite-bundle-ab`), Playwright e2e workflow (`pr-e2e-workflow`), push/CI-only
     (`pr-deliver`), PR review (`extended-code-review`).

#### P3: `shared/perf-workflow.ts` (if D1 = Option A)

- Erasable TypeScript, `node:` built-ins only, `import type`, explicit `.ts` relative imports (matching `README.md` and
  `shared/workflow.ts`).
- Extends `Work` in `shared/suite-env.ts` with `perf?: unknown` (mirroring `workflow?: unknown`), validated by a guard
  in `shared/perf-workflow.ts`.
- Data per issue: `{ number, verdict, fixedBy?, commit?, subject?, behaviourDiff?, profile?: { tool, run, revA, revB,
  status: 'ok' | 'stale' | 'skipped' }, record?: { pair, flows, revA, revB, verdict, status: 'ok' | 'stale' |
  'skipped' } }`, plus `decisions: string[]` and `pending: string[]`.
- `init --prep`: calls `shared/worktree.ts` (`fetch`, `install --link` into `~/.local/share/yarn-worktrees`,
  `message-system build:lib`) when the worktree lacks `node_modules` or the signed message-system config — matching
  `perf-code-splitting/scripts/prepare-worktree.sh` (`9924e13` / `a503e16` / `6b1eb77`) without cloning `node_modules`
  or requiring `node_modules` in the main checkout.
- `sync`: inspects `git log <base>..HEAD` in `--from`, matches rewritten commits by issue reference / subject, updates
  `commit`, and flips `profile.status` / `record.status` to `'stale'` whenever `revB !== commit` (or `revA !==
  <commit>~1`).
- `status --md`: prints the `STATE.md`-style summary table plus live `deliver/state.json` (check/push/comments/CI) and
  any `stale` evidence warnings.
- Unit tests in `shared/test/perf-workflow.test.ts` on temporary git repos (same `repoAt` pattern as
  `shared/test/deliver.test.ts`).

#### P4: Monorepo coherence

- **`README.md` — `How the skills fit together` Mermaid diagram & caption:** add `PTW[perf-task-workflow<br/>orchestrator]` pointing to `DL`, `PA`, `BA`, `RC`, `DR`, and `ENV`, and mention `perf-task-workflow` beside `pr-e2e-workflow` in the sentence below the diagram:
  ```mermaid
  flowchart TD
    WF[pr-e2e-workflow<br/>orchestrator] --> SC[pr-scenarios]
    WF --> EA[suite-e2e-author]
    WF --> AB[suite-ab-verify]
    WF --> DL[pr-deliver]
    PTW[perf-task-workflow<br/>orchestrator] --> DL
    PTW --> PA[suite-perf-ab]
    PTW --> BA[suite-bundle-ab]
    PTW --> RC[record-changes]
    PTW --> DR[suite-drive]
    PTW --> ENV[suite-env]
    SC --> ST[suite-states]
    SC --> DR
    RC --> ST
    SC & EA & AB & ST & DR --> ENV
    ENV & RC & PCS[perf-code-splitting] --> L[shared/e2e<br/>web and desktop launchers]
    ENV & DL & RC & PA & BA --> B[(shared/builds.ts<br/>one build cache)]
  ```
- **`README.md` — `Layout` and `Symlink setup`:** add `skills/perf-task-workflow/` (and `shared/perf-workflow.ts` if D1 = Option A) to `Layout`, and add `perf-task-workflow` to the `for name in …` symlink loop.
- `skills/record-changes/SKILL.md:252`: update `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash <base>` to
  `git -c core.fsmonitor=false rebase --autosquash <base>` (avoids approval prompts; matches `perf-code-splitting`).
- `skills/record-changes/references/upload.md`: note `pr-deliver comment --key ui-check` as the shared comment-posting
  path (subject to D2/D3).
- `skills/perf-code-splitting/SKILL.md`: verify description stays ≤ 1,024 chars (currently 1,005 chars) if adding a
  `perf-task-workflow` cross-reference.

#### P5: Cutover & verification

1. Run `pnpm check` in the feature worktree; verify `node shared/lock.ts status` shows no active leases; merge to `main`.
2. Preserve rollback copy and swap symlinks atomically:
   ```bash
   repo=/Users/jiri.cermak/dev/satoshilabs/trezor/suite-skills
   mkdir -p ~/.claude/skills.pre-monorepo
   mv ~/.claude/skills/perf-task-workflow ~/.claude/skills.pre-monorepo/perf-task-workflow
   for root in ~/.claude/skills ~/.copilot/skills; do
     ln -sfn "$repo/skills/perf-task-workflow" "$root/.perf-task-workflow.tmp" \
       && mv -fh "$root/.perf-task-workflow.tmp" "$root/perf-task-workflow"
   done
   ```
3. Open a fresh Copilot session and a fresh Claude session; confirm `perf-task-workflow` loads and its
   `references/shared/environment.md` resolves cleanly.
4. Dogfood on one real runtime perf issue (or dry-run replay on an already-closed issue without pushing) verifying:
   `perf-task-workflow.sh init` → triage against `trezor-suite/skills/performance-*` → commit → `pr-deliver check` →
   `fnbench.mjs --dry` → `record-changes` with `RC_DEVICE=none` + named state → `perf-task-workflow.sh sync` after a
   test fixup + autosquash → `suite-env cleanup --session` and `suite-env cleanup --yes`.

## Risks

- **Description cap (1,024 chars):** `perf-task-workflow` is already 997 chars; edits must stay under 1,024 or Copilot
  silently drops the skill (`pnpm check:skills` guards this).
- **Rule duplication drift:** Copying rules from `trezor-suite/skills/*` into `suite-skills` goes stale as the repo
  evolves (e.g. `REACT_COMPILER_PATHS` grows wave by wave). Keep only pointers in `perf-task-workflow`.
- **Policy mismatch on GitHub prefix (D2):** Until D2 is settled, `pr-deliver comment` and `perf-task-workflow`'s
  current "no prefix" rule directly contradict each other; resolve D2 before P1/P2.
- **Live symlink tree:** Because `~/.claude/skills/*` and `~/.copilot/skills/*` point directly into `suite-skills`,
  implement every phase in a separate `git worktree` and merge only when `shared/lock.ts status` is idle.
