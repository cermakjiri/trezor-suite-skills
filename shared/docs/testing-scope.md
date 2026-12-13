# Testing scope and blast radius

Every verification skill (`record-changes`, `pr-scenarios`, `suite-ab-verify`, `pr-e2e-workflow`, `suite-env`,
`suite-drive`) follows the same rule: **test the affected runtime surface, not only the files in `git diff`**, and
**if the testing scope is wide or unclear, ask before running an incomplete subset**.

## 1. Diffed files are not the affected runtime surface

Tracing only the lines in `git diff` works for a localized change (one component, one reducer, one account flow). It
fails whenever a small diff changes what runs in **untouched** files:

- **Compiler, transpiler, bundler, or build-config changes**: expanding or removing an allow-list (such as
  `REACT_COMPILER_PATHS`), switching Babel/SWC/oxc/Webpack/Vite/Rolldown plugins, changing workspace aliases,
  symlinks, worker resolution, tree-shaking, `sideEffects`, polyfills, or CSP/security headers.
- **Core dependency or runtime upgrades**: React, Redux/RTK, styled-components, router, Electron, Node, Connect, or
  build toolchains.
- **Shared primitives, hooks, providers, middleware, or shell code**: design-system components (`packages/components`,
  `packages/product-components`), shared hooks (`packages/react-utils`), `suite-common` slices/middleware, root
  providers (`Connected*Provider`), router/layout/error boundaries, or feature-flag/config rollouts that newly cover
  existing packages.

Before choosing flows or E2E specs, inventory **both**:

1. **Direct changes** — the files and functions edited in the diff.
2. **Indirect / newly affected surface** — compare base against PR to list every untouched package, component, hook,
   worker, or build mode whose compiled output or runtime behaviour changes (for example, every package newly inside a
   compiler scope, or every feature calling a changed shared provider or primitive). Group them into concrete feature
   areas so you can track coverage against the full list instead of sampling ad hoc.

## 2. Know what actually tests runtime behaviour

Do not treat compile-time, static, or mismatched-transform checks as runtime verification:

- **Static and compile checks** (`type-check`, ESLint, `react-compiler:check`, production build succeeding) catch
  syntax and static rules, not stale closures, missed re-renders, broken reactivity, or layout regressions.
- **Uncompiled unit tests**: Jest with `@swc/jest` (default `yarn test:unit`) does **not** apply React Compiler or
  production bundler transforms. Only tests run under the matching transform (such as compiled `babel-jest`) or real
  built/dev apps catch runtime compiler regressions.
- **Narrow CI E2E selection**: CI's LLM or diff-based test selector often runs only a few specs touching directly
  edited files. It does not cover a repo-wide or shared-layer change.
- **Handful of smoke flows**: recording 5–10 flows proves those flows, not 30 other newly affected packages.

## 3. Ask when the testing scope is unclear or wide

If a diff is tightly localized and every affected user flow is obvious and covered, proceed without extra questions.

Otherwise — whenever the change has a wide or indirect blast radius, or the user's prompt is open-ended ("make sure
nothing broke", "verify everything", "record proof it still works") without pinning exact areas, depth, or build modes
— **ask the user up front before building or running**, rather than silently shrinking scope to the directly edited
files. Present:

1. **The full affected surface**, grouped by feature area/package (direct edits and untouched newly affected areas
   separately).
2. **Concrete scope choices**:
   - **Full affected surface**: Playwright E2E specs (`suite-ab-verify` / `suite/e2e`) covering every affected area
     (or the full Web & Desktop E2E suite), plus live `suite-drive` state-transition checks for areas without E2E
     specs, plus before/after screenshots or clips (`record-changes`) for key or directly changed visual surfaces.
     Call out upfront any environment-limited areas (hardware-only BLE/NFC, live third-party OAuth) that can only be
     audited statically.
   - **Targeted subset**: only the specific areas, flows, or build modes the user picks, with the omitted areas
     explicitly marked out of scope.
3. **Any ambiguous axis** in the same message: build/server modes (production Web/Desktop, `vite preview`, raw `vite
   build`, Webpack/Vite/Desktop dev servers) and evidence format (screenshots vs clips), plus rebase/synthetic-state
   questions when applicable.

**Unattended, autopilot, or spawned sessions (no interactive user to answer):** never silently narrow to directly
diffed files and call verification complete. Default to covering the **full affected runtime surface** (broad E2E via
`suite-ab-verify` + live state-transition checks + compiled unit tests where applicable). When a parent session spawns
a verification child session, either confirm scope with the user first or include the complete affected-surface
inventory (including untouched newly affected packages) in the kickoff prompt.

## 4. Exercise state transitions, not just first paint

For compiler, memoization, hook, provider, selector, or state-management changes, opening a screen once and checking
that it renders is not enough — stale memos and broken reactivity show up when state changes. Drive **repeated
mutations** on each affected surface: toggle modes on and off (discreet mode, switches, modals), change timeframes,
tabs, filters, themes, locales, or accounts, and edit and resubmit inputs, confirming the UI updates every time.

## 5. Never report "nothing broke" over untested areas

Lead every verification report and PR comment with an explicit coverage breakdown rather than burying gaps in a
footnote after "all N flows passed":

- **Runtime-tested**: exact flows, E2E specs, build/server modes, and state transitions actually executed.
- **Static / compile-only (not runtime-tested)**: areas checked only by static gates, type-checks, or uncompiled unit
  tests.
- **Not tested / environment-limited / out of scope**: affected areas that were not exercised (and why, e.g.
  hardware-only BLE/NFC, live OAuth, or explicitly narrowed by the user).

If significant affected areas were not runtime-tested, state the verdict as **partial**, never "complete" or "nothing
broke".
