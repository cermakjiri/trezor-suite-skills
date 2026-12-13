# Plan: honest testing scope, wide blast-radius checks, and screenshots

## Context

In trezor-suite PR #36401 (`feat(suite): enable React Compiler repo-wide on Web & Desktop`), the user asked to make
sure nothing broke, record before/after proof (preferring screenshots over clips), and verify both platforms across
production builds, `vite preview`, and Webpack/Vite/Desktop dev servers.

The verification session loaded `record-changes`, `suite-env`, `suite-drive`, `suite-states`, and `suite-ab-verify`,
then verified only the 4 directly edited UI components (`QrCode`, `Markdown`, `Timerange`, `LoadingContent`) plus
basic smoke checks (9 flows) and reported verification complete with zero regressions. It missed ~460 newly
React-compiled components and hooks across 418 untouched files in 35+ packages until the user asked what newly got
compiled and whether all of it had been tested.

## Root causes in `suite-skills`

1. **Diff-only tracing misses indirect blast radius.** `record-changes` ("only if the changed line executes in it")
   and `pr-scenarios` (`shared/scenarios.ts` drops symbols with `> 10` callers and matches E2E tests only by changed
   file stems) steer agents to test directly edited files, even when a config, compiler, bundler, allow-list,
   dependency, or shared-primitive change alters runtime behaviour across untouched packages.
2. **Up-front questions excluded testing scope.** `record-changes` explicitly limited up-front questions to rebase and
   synthetic state, discouraging asking when scope is wide or implicit. `suite-ab-verify`, `pr-scenarios`, and
   `pr-e2e-workflow` had no rule saying "ask before narrowing scope".
3. **False-confidence checks and optimistic verdicts.** Nothing warned agents that static checks, uncompiled Jest runs
   (`@swc/jest`), narrow CI E2E selection (a few LLM-chosen specs), or a handful of smoke flows do not prove a
   wide-impact change is regression-free, or barred reporting "nothing broke / complete" over untested affected areas.
4. **Screenshots and dev/preview gaps.** `record-changes` (`rc.sh`, `lib.ts`, templates) only supported `.mp4` video
   clips, forcing agents to bypass the rig when screenshots were preferred. `suite-env` lacked the traps for isolating
   Desktop dev `userData` (`appData` on macOS) and testing raw `vite build` separately from `vite preview` (which serves
   Webpack output).

## Changes

- **`shared/docs/testing-scope.md`** (new, reached from every skill via `references/shared/testing-scope.md`): one
  shared reference for mapping direct + indirect blast radius, avoiding false-confidence checks, asking up front when
  scope is wide or unclear (and defaulting to full affected coverage rather than diff-only subsets when unattended),
  exercising repeated state transitions, and reporting tested vs untested affected areas honestly.
- **`shared/scenarios.ts`** + **`shared/test/e2e.test.ts`**: detect cross-cutting/config/shared-primitive changed files
  and wide fan-out symbols (`> 10` callers) instead of silently dropping them, and emit a `## Scope & blast-radius
  check` section in `context.md`.
- **`skills/record-changes/`**: wire `references/shared/testing-scope.md`, add testing scope to up-front questions,
  add screenshot capture support (`RC_CAPTURE=shots|clip|both`, `shot()` in `lib.ts`, `collect` copying `*.png`,
  updated `ui-check-comment.md` and `upload.md`), add `evals/trigger-evals.json`, and update `SKILL.md` / `README.md`.
- **`skills/pr-scenarios/SKILL.md`**, **`skills/suite-ab-verify/SKILL.md`**, **`skills/pr-e2e-workflow/SKILL.md`**:
  wire `references/shared/testing-scope.md`, clarify scope selection for wide/indirect changes, require asking when
  scope is unclear, and separate tested vs untested affected areas in reports.
- **`skills/suite-env/SKILL.md`** + **`references/traps.md`**: clarify production builds vs dev servers / `vite
  preview` / raw `vite build` and document Desktop dev `appData` profile isolation.
- **`skills/suite-drive/SKILL.md`**: note repeated state-transition checks for reactivity/memoization/compiler changes
  and honest coverage reporting.
- **`README.md`**: list `shared/docs/testing-scope.md` in the layout overview.

## Verification

- `pnpm check` (`tsc`, `oxlint --type-aware`, `oxfmt --check`, `check:scripts`, `check:links`, `check:skills`,
  `node --test`).
- Unit tests for `blastRadiusSignals` in `shared/test/e2e.test.ts` and syntax/shellcheck on `rc.sh` / `lib.ts`.
