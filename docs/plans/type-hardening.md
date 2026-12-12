# Plan: TypeScript strictness, Zod validation, and JS → TS conversion (2026-12-12)

Request (Jiří): harden TypeScript strictness across `suite-skills`, add Zod runtime validation at parsing boundaries,
and convert JavaScript scripts to TypeScript. Approved to execute phase by phase; each phase ends with `pnpm run check`
and its own commit.

## Decisions (2026-12-12)

1. **Zod v4 (`zod`) in `shared/` and `skills/`** — pinned exact version in `package.json` `dependencies` (0 transitive
   deps, single source of truth via `z.infer<typeof ...>`). `tools/` (consumed externally via `tools/run.mjs` /
   `suite-skills-check`) and `shared/node-version.mjs` remain strictly `node:` built-ins only. `shared/node-version.mjs`
   / `shared/lib.sh` check that `zod` resolves and exit 3 with a `pnpm install` hint if a fresh worktree lacks
   `node_modules`.
2. **Convert JavaScript to TypeScript** — every Node CLI script in `shared/` and `skills/` (`cdp-evidence.mjs`,
   `record-changes`, `suite-bundle-ab`, `suite-perf-ab`) moves to `.ts`, with `skills/package.json`
   (`{ "private": true, "type": "module" }`) and `"skills/**/*.ts"` in `tsconfig.json`. Only files with a hard runtime
   constraint (Node < 22.18 preflight, `node_modules/` runner, external Playwright/`tsx` loaders, Electron `-r` `.cjs`
   preloads, raw browser-injected `.js` scripts, and frozen pre-monorepo test fixtures) remain plain JS, hardened with
   `// @ts-check` + JSDoc where applicable.

## Assessment ("WDYT?")

**Verdict: yes — high ROI, and the TS layer is much closer than it looks.** The repo's type gap splits into four
distinct layers with very different costs:

1. **Free compiler & linter locks on `shared/` and `tools/`** — several strict `tsc` flags (`noUncheckedIndexedAccess`,
   `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`, `noUncheckedSideEffectImports`) and 16 strict `oxlint`
   rules already have **0 errors** today and should be turned on immediately so regressions cannot slip in.
2. **Real validation holes behind `shared/guards.ts` and `as unknown as`** — the hand-written type guards already
   drift silently from their interfaces (concrete examples below), and `typescript/no-unsafe-type-assertion` flags **83**
   unsafe casts in TS. Replacing hand-written parsers with schema-first **Zod v4** (`z.infer<typeof ...>`) fixes real
   bugs, cuts ~200+ lines of boilerplate, and matches the schema-first Zod convention used in `trezor-suite` and
   `cloudflare-workers`.
3. **The zero-dependency policy trade-off** — `README.md`, `package.json`, and `shared/guards.ts` currently require
   `node:` built-ins only at runtime so skills run without `node_modules`. Relaxing that for a single zero-transitive-dep
   package (`zod` v4) in `shared/` is worth it because:
   - the live checkout already runs `pnpm install` for `pnpm check`, and a warm install in a fresh worktree takes ~0.4 s;
   - `tools/` (consumed externally via `tools/run.mjs` / `suite-skills-check`) and `shared/node-version.mjs` stay
     strictly zero-dep;
   - `shared/node-version.mjs` / `shared/lib.sh` can fail fast (exit 3) with a clear `pnpm install` hint if a fresh
     worktree runs a skill before installing.
   - If preserving zero runtime `node_modules` matters more than standard Zod ergonomics, the fallback is a ~150-line
     typed combinator in `shared/schema.ts` (inferred types, no `as unknown as`) — workable, but weaker error messages,
     no standard ecosystem tooling, and ongoing maintenance for discriminated unions, refinements, and recursive reports.
4. **Legacy JavaScript in `skills/` (70 files, 25,606 lines)** — `checkJs: false` and an `.oxlintrc.json` override
   disable 8 type-aware rules for all `skills/**/*.{js,mjs,cjs}`. Turning `checkJs: true` on globally produces **3,261**
   errors, and some files _cannot_ become `.ts` (browser-injected `page.js` / `core.js`, Electron `-r` `.cjs` hooks,
   Node < 22.18 preflight, `tools/run.mjs`, frozen test fixtures). Migrate Node CLI scripts skill-by-skill after
   `shared/` is hardened.

## Current state (probed 2026-12-12)

Toolchain: Node 26.14.0 (`engines >= 22.18`), `typescript@7.0.2`, `oxlint@1.97.0` (`oxlint-tsgolint@7.0.2009`),
`oxfmt@0.82.0`. Baseline `pnpm run check` passes (172 tests).

| Area                               | Files | Lines  | Type-checked today |
| ---------------------------------- | ----- | ------ | ------------------ |
| `shared/*.ts`, `shared/mock/*.ts`  | 19    | 13,006 | Yes (`strict`)     |
| `tools/*.ts`                       | 4     | 428    | Yes (`strict`)     |
| `shared/test/*.test.ts`            | 12    | —      | Yes (`strict`)     |
| `shared/**/*.mjs` (incl. fixtures) | 8     | 600    | No                 |
| `tools/run.mjs`                    | 1     | 44     | No                 |
| `skills/record-changes` JS         | 6     | 419    | No                 |
| `skills/suite-bundle-ab` JS        | 15    | 4,917  | No                 |
| `skills/suite-perf-ab` JS          | 49    | 20,270 | No                 |

### Compiler flag probe (`tsc --noEmit -p . <flag>`)

| Flag                                    | Errors today | Plan                                                                    |
| --------------------------------------- | ------------ | ----------------------------------------------------------------------- |
| `noUncheckedIndexedAccess`              | 0            | Enable in Phase 1 (fixes blind spots like `w.sides.base` in abverify)   |
| `noImplicitReturns`                     | 0            | Enable in Phase 1                                                       |
| `noUnusedLocals` / `noUnusedParameters` | 0 / 0        | Enable in Phase 1                                                       |
| `noUncheckedSideEffectImports`          | 0            | Enable in Phase 1                                                       |
| `allowUnreachableCode: false`           | 0            | Enable in Phase 1                                                       |
| `allowUnusedLabels: false`              | 0            | Enable in Phase 1                                                       |
| `exactOptionalPropertyTypes`            | 31           | Enable in Phase 4 (12 files; align with Zod v4 `exactOptional`)         |
| `noPropertyAccessFromIndexSignature`    | 569          | Keep off (mostly `Obj` guards gone in Phase 3 + `process.env` noise)    |
| `checkJs`                               | 3,261        | Keep off globally; migrate Node scripts to `.ts` + per-file `@ts-check` |

### Linter rule probe (`oxlint --type-aware` on `shared/**/*.ts`, `tools/**/*.ts`)

| Rule                                                                                                                                                                                                                                                                                                                                                                                                                                     | TS errors | Plan                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------- |
| `no-explicit-any`, `explicit-module-boundary-types`, `only-throw-error`, `prefer-promise-reject-errors`, `no-misused-promises`, `restrict-template-expressions`, `no-base-to-string`, `consistent-type-imports`, `consistent-type-assertions`, `no-redundant-type-constituents`, `no-array-delete`, `no-deprecated`, `no-unnecessary-boolean-literal-compare`, `return-await`, `prefer-optional-chain`, `no-unnecessary-type-parameters` | 0         | Enable in Phase 1                                                           |
| `no-non-null-assertion`                                                                                                                                                                                                                                                                                                                                                                                                                  | 1         | Fix + enable in Phase 1 (`shared/test/abverify.test.ts:290`)                |
| `switch-exhaustiveness-check`                                                                                                                                                                                                                                                                                                                                                                                                            | 1         | Fix + enable in Phase 1 (`shared/abverify.ts:462`)                          |
| `no-unnecessary-type-arguments`                                                                                                                                                                                                                                                                                                                                                                                                          | 1         | Fix + enable in Phase 1 (`shared/states.ts:448`)                            |
| `no-unnecessary-type-assertion`                                                                                                                                                                                                                                                                                                                                                                                                          | 10        | Fix + enable in Phase 1                                                     |
| `no-unsafe-{assignment,call,member-access,return,argument}`                                                                                                                                                                                                                                                                                                                                                                              | 28        | Fix + enable in Phase 4 (4 in prod TS, 24 in 2 test files)                  |
| `no-unsafe-type-assertion`                                                                                                                                                                                                                                                                                                                                                                                                               | 83        | Fix + enable in Phase 4 (~30 catch casts, ~25 JSON/CDP, ~15 tests)          |
| `no-unnecessary-condition`                                                                                                                                                                                                                                                                                                                                                                                                               | 41        | Re-measure after `noUncheckedIndexedAccess`; fix + enable Phase 4           |
| `require-await`                                                                                                                                                                                                                                                                                                                                                                                                                          | 10        | Fix + enable in Phase 4                                                     |
| `strict-boolean-expressions`                                                                                                                                                                                                                                                                                                                                                                                                             | 395       | Skip (too noisy for CLI `if (dir)` / `if (!str)` checks)                    |
| `explicit-function-return-type`                                                                                                                                                                                                                                                                                                                                                                                                          | 63        | Skip (`explicit-module-boundary-types` covers exports cleanly)              |
| `no-confusing-void-expression`                                                                                                                                                                                                                                                                                                                                                                                                           | 59        | Skip (arrow shorthand style preference)                                     |
| `prefer-nullish-coalescing`                                                                                                                                                                                                                                                                                                                                                                                                              | 38        | Skip (hazard: `process.env.X \|\| dflt` intentionally treats `""` as unset) |
| `no-dynamic-delete`                                                                                                                                                                                                                                                                                                                                                                                                                      | 14        | Skip (used for env scrubbing `delete env[k]`)                               |

### Verified runtime-validation holes in `shared/` today

There are 38 `JSON.parse` / `.json()` sites across 15 TS files. Key gaps found in the current hand-written guards:

- **`shared/deliver.ts:104-109` (`readState`)**: only checks `v.v === 1`, then casts `v as unknown as DeliverState`;
  `check`, `push`, `comment`, and `ci` are never validated.
- **`shared/suite-env.ts:154-204` (`parseWork`) & `:452` (`isToolsCheck`)**: `isSide` rejects `profile: 'release'` even
  though `Profile` includes `'release'`; `isApp` skips `device.passphrase`, `isolated`, `bridgePort`, and `tools` inner
  fields; `isBackend` skips `symbol`; `state` checks only `name` + `isObj(check)`; `pr` checks only `head` + `base`;
  `isToolsCheck` checks only `Array.isArray(v.tools)`; ends with `v as unknown as Work`.
- **`shared/scenarios.ts:88-130` (`parseScenarios`) & `:596` (`isSummaryFile`)**: `confirmed` is never validated before
  `v as unknown as ScenariosFile`; `isSummaryFile` checks only `isObj(v.summary.actions)`.
- **`shared/builds.ts:210-237` (`isRecord`)**: never checks that `v.env[t]` values are strings and never validates
  `v.rebased`.
- **`shared/observe.ts:39-48,276` (`ObservedLine`, `isLine`)**: `ObservedLine` is a flat optional-field bag instead of a
  discriminated union on `kind`; `isLine` only checks `typeof v.t === 'number' && isStr(v.kind)` (neither the `kind`
  union nor payload fields are checked).
- **`shared/lock.ts:230,1048` (`queue`, `cloneUsers`)**: `tryJson(...)` is cast directly to `TicketData | null` and
  `Ticket | null` with zero field validation, and `cloneUsers` reuses `Ticket` even though `.perf-ab-users/<pid>.json`
  has a different shape.
- **`shared/tenv.ts:549,554,662,683`**: raw `JSON.parse()` (`any`) is assigned directly to `Reply & { type?: string }`,
  cast to `Hello`, cast to bridge device array (non-array error JSON crashes inside `try`), and `wsCli` accepts any JSON
  value without checking `{ type: string }`.
- **`shared/cdp.ts:65` & `shared/drive.ts:84,102`**: generic `cdp.send<T>`, `suiteTool<T>`, and `projectState<T>` assert
  `as T` with no runtime check.
- **`shared/app-keeper.ts:68,110`**: `p.targetInfo as TargetInfo | undefined` is unvalidated and `Number(v.port)` is not
  checked as a valid port integer.
- **Unchecked `catch (e)` casts**: ~30 sites write `(e as Error).message` or `(e as NodeJS.ErrnoException).code` instead
  of narrowing `unknown` (while `shared/tenv.ts:47` already has `errorText`).

## Phase 1: Zero-error compiler & lint baseline + error helpers

Smallest possible PR that stops new looseness immediately.

**Steps**

1. **`tsconfig.json`**: add `noUncheckedIndexedAccess`, `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`,
   `noUncheckedSideEffectImports`, `allowUnreachableCode: false`, `allowUnusedLabels: false`.
2. **`.oxlintrc.json`**: enable the 16 zero-error `typescript/*` rules listed above (keep the `skills/` legacy JS
   override scoped to JS files, plus `shared/test/fixtures/`).
3. **`shared/errors.ts`**: add tiny pure helpers `errorMessage(e: unknown): string` and
   `errorCode(e: unknown): string | undefined` (using `e instanceof Error` and a plain property check for `code`).
   Replace the ~30 `(e as Error).message` / `(e as NodeJS.ErrnoException).code` casts across `shared/`.
4. **Fix the 13 trivial lint hits and enable their rules**:
   - `typescript/no-non-null-assertion` (1: `shared/test/abverify.test.ts:290`)
   - `typescript/switch-exhaustiveness-check` (1: `shared/abverify.ts:462`, make the cases explicit)
   - `typescript/no-unnecessary-type-arguments` (1: `shared/states.ts:448`)
   - `typescript/no-unnecessary-type-assertion` (10 across `shared/` and `shared/test/`)

**Verify**

- `pnpm run check` passes with 0 warnings/errors and all 172 tests green.

## Phase 2: Zod foundation, preflight, and parse utilities

**Steps**

1. **Install `zod` v4** (pinned exact version in `package.json` `dependencies`). Verify it works cleanly with
   `typescript@7.0.2`, `oxlint --type-aware`, Node >= 22.18 type stripping (`verbatimModuleSyntax`, `erasableSyntaxOnly`),
   and `exactOptionalPropertyTypes` (test `z.exactOptional()` vs `.optional()`).
2. **Benchmark hot-path CLI startup**: time `node shared/lock.ts status` with `zod` vs `zod/v4-mini` (bash lock wrappers
   in `shared/heavy-lock.sh` invoke `lock.ts` frequently). Pick whichever keeps startup overhead negligible, or lazy-load
   if needed.
3. **Preflight for missing `node_modules`**: update `shared/node-version.mjs` (or a sibling check called from
   `shared/lib.sh`) to verify `zod` resolves from `shared/` and exit 3 with `"run pnpm install in <repo>"` when missing
   in a fresh worktree. Keep `shared/node-version.mjs` and `tools/*.ts` strictly `node:` built-ins only.
4. **Add `shared/parse.ts`**:
   - `formatZodError(err: z.ZodError): string` — compact single-line / indented `path: message` formatter so CLI errors
     stay concise and readable.
   - `parseJson<S extends z.ZodType>(schema: S, text: string, context: string): z.infer<S>` (throws `PrepError` with
     file/context and formatted issues).
   - `readJsonFile<S extends z.ZodType>(schema: S, file: string): z.infer<S>` and
     `tryReadJsonFile<S extends z.ZodType>(schema: S, file: string): z.infer<S> | null`.
   - `readJsonLines<S extends z.ZodType>(schema: S, file: string): z.infer<S>[]` (skips truncated/invalid lines, as
     `observe.ts` and `e2e-run.ts` do for JSONL).
   - Small reusable primitives: `Sha40Schema` (`/^[0-9a-f]{40}$/`), `KebabIdSchema` (`/^[a-z0-9-]+$/`),
     `PositiveIntSchema`, `PortSchema` (1–65535), `TargetSchema`, `ProfileSchema`, `ModelSchema`.
5. **Update docs**: update `README.md`, `package.json` description, and `shared/docs/environment.md` (if mentioned) to
   document `zod` as the sole runtime dependency of `shared/` (and `tools/` remaining zero-dep).

**Verify**

- `pnpm run check` passes; add focused unit tests in `shared/test/parse.test.ts` covering `parseJson`, `readJsonLines`,
  `formatZodError`, and the missing-`node_modules` preflight behavior.

## Phase 3: Schema-first runtime validation & domain type tightening in `shared/`

Split into four focused commits so each diff is small and easy to review. **Rule for every schema:** the TypeScript
type is `export type Foo = z.infer<typeof FooSchema>` (no separate hand-maintained interface that can drift).

**Backward/forward compatibility rule for on-disk files:**

- Shared/external/legacy files written by other scripts or older versions (`build.json`, `lock` tickets, `run.json`,
  `open-*.json`, `plan-status.json`, `gh` JSON, `package.json`, Playwright JSON report): use default object parsing
  (unknown keys ignored) or `z.looseObject(...)` where extra keys must be preserved on read-modify-write (e.g.
  `TicketData`, `Work` when written back).
- Authored config/spec files (`scenarios.json`, `flakes.json`, `SuiteState`): validate strictly and report clear
  path-level errors (preserving the diagnostic clarity existing tests check).

### 3a. Core state & workflow schemas

- **`shared/builds.ts`**: `BuildRecordSchema`, `TargetRecordSchema`, `SessionUseSchema`, `CloneSourceSchema`,
  `RebasedSchema`; validates `env[target]` values as `Record<string, string>` and `rebased: { head, onto }`. Also
  validate `gh pr view` JSON in `prRevisions`.
- **`shared/workflow.ts` & `shared/suite-env.ts`**: move shared schemas (or `WorkflowStateSchema`) so `Work.workflow`
  is typed as `WorkflowState` instead of `unknown` without a circular runtime dependency.
  - `WorkflowStateSchema`: `models: Model[]`, `steps: Partial<Record<StepId, StepCheckpoint>>`, `running.step: StepId`.
  - `WorkSchema`: `SideSchema` accepts all `Profile` values (`e2e | plain | release`), full `AppStateSchema`,
    discriminated-union `BackendStateSchema` (`mock` | `regtest` | `real`), full `StateCheckSchema`, `PrRevisionsSchema`,
    full `ToolsCheckSchema`.
- **`shared/deliver.ts`**: full `DeliverStateSchema` (`CheckStateSchema`, `PushStateSchema`, `CommentStateSchema`,
  `CiStateSchema`), plus schemas for `gh pr view`, `gh api` comment replies, `gh pr checks`, and `package.json`.

### 3b. Scenarios, states, e2e & abverify

- **`shared/scenarios.ts`**: `ScenariosFileSchema`, `ScenarioSchema` (with `.refine()` for "at least one non-empty
  `observe` key" and unique scenario `id`s), `ConfirmationSchema` (previously unvalidated!), `SummaryFileSchema`
  reusing `SummarySchema` from `observe.ts`, and `gh pr view` JSON schema.
- **`shared/states.ts`**: `SuiteStateSchema` (including `.superRefine()` for no `-` in `descriptor`, `walletPassphrases[0] === ''`,
  `0 <= account.wallet < walletPassphrases.length`, and `syntheticAccounts.count` 0..1000). Define explicit
  `SeedDevice`, `SeedAccount`, `SeedPayload` types instead of `Obj` (removes casts in `shared/test/states.test.ts`).
- **`shared/e2e-run.ts`**: export `type Model = (typeof MODELS)[number]`; `RunSummarySchema`, `TestResultSchema`,
  `FailedStepLineSchema`, `E2eGroupsSchema`, and a loose recursive `PlaywrightReportSchema` for `summarizeReport`.
- **`shared/abverify.ts`**: `FlakesFileSchema` / `FlakeSchema` (with `.refine()` checking `step || message` and regex
  compilation, `models?: Model[]`), `ResultsSchema`.

### 3c. Observer, CDP, drive & mock

- **`shared/observe.ts`**: replace flat `ObservedLine` with a **discriminated union** `ObservedLineSchema` on `kind`
  (`action`, `state`, `ws`, `console`, `info`, `mark`, `text`), plus `MockCallSchema`, `SummarySchema`, `ActionProbeSchema`,
  `SamplerResultSchema`.
- **`shared/cdp.ts` & `shared/app-keeper.ts`**: schemas for `/json/version`, incoming CDP messages (response vs event),
  `TargetInfoSchema`, `AttachResultSchema`, `EvaluateResultSchema`. Change `cdp.send` to return `Promise<Record<string, unknown>>`
  (or accept an optional schema) instead of unvalidated `<T>` (`v as T`). Validate `--port` with `PortSchema` in
  `app-keeper.ts`.
- **`shared/drive.ts`**: make `suiteTool` and `projectState` return `Promise<unknown>` by default and accept an optional
  `z.ZodType<T>` schema parameter to validate at the browser boundary instead of blindly casting `as T`.
- **`shared/mock/blockbook.ts`**: narrow dynamic imports with small structural schemas/guards (no `as ServerLike` /
  `as new () => ...` casts where avoidable; isolate any unavoidable dynamic constructor boundary to one helper).

### 3d. Locks, tenv, worktree, cleanup & CLI arg helpers

- **`shared/lock.ts`**: `TicketDataSchema` (`z.looseObject` to keep arbitrary caller fields and legacy tickets),
  separate `CloneUserSchema` / `CloneUser` type (distinct from `Ticket`), and typed `CloneUserInfo` for
  `markCloneUser` / `useClone`.
- **`shared/tenv.ts`**: schemas for `HelloSchema`, `ReplySchema`, `DockerPortsSchema`, `BridgeDeviceListSchema`,
  `WsCliCommandSchema` (requires `type: string`, optional `_out: string`).
- **`shared/worktree.ts`**: `PackageJsonSchema` (`name`, `scripts`, `workspaces`) shared with `deliver.ts`.
- **`shared/cleanup.ts`**: loose schemas for `RunJsonSchema`, `OpenSessionSchema`, `StatusFileSchema`, `GhPrSchema` —
  replaces ad-hoc `isObj(s) && typeof s.sha === 'string'` chains.
- **CLI arg helpers**: small helpers for `parseArgs` values (`positiveIntArg`, `portArg`, `enumArg`) so invalid flags
  always exit 2 with a clear message instead of propagating `NaN`.
- **Retire `shared/guards.ts`**: remove once all 11 callers move to Zod schemas (verify nothing in `skills/` imports it).

**Verify**

- `pnpm run check` passes after each sub-phase (3a–3d).
- Add focused negative-case unit tests for the previously unvalidated holes: malformed `deliver/state.json` `check`/`push`
  fields, malformed `work.json` `state`/`pr`/`app.tools`, malformed `scenarios.json` `confirmed` & observation summary,
  malformed `observe` JSONL lines, non-array bridge `/enumerate` body, non-object `tenv ws` CLI arg, invalid `--port`
  in `app-keeper.ts`.

## Phase 4: Lock down remaining strict TS compiler & lint rules

With Phase 3's schemas and Phase 1's error helpers in place, almost all remaining unsafe casts and `any` leaks are gone.

**Steps**

1. **`tsconfig.json`**: enable `exactOptionalPropertyTypes: true` and fix the remaining call sites (~31 today, fewer
   after Zod schema alignment).
2. **`.oxlintrc.json`** (for `shared/**/*.ts` and `tools/**/*.ts`): enable:
   - `typescript/no-unsafe-assignment`
   - `typescript/no-unsafe-call`
   - `typescript/no-unsafe-member-access`
   - `typescript/no-unsafe-return`
   - `typescript/no-unsafe-argument`
   - `typescript/no-unsafe-type-assertion`
   - `typescript/no-unnecessary-condition`
   - `typescript/require-await`
3. **Clean up remaining narrowings and test casts**:
   - Replace `Object.keys(...) as Target[]`, `hits as [...]`, `want as string`, and `{}`-as-`Record<Bridged, ...>` with
     type-safe helpers (`TARGETS.filter(...)`, destructuring checks, `Object.fromEntries` / explicit literal).
   - Clean up `shared/test/*.test.ts`: remove `as never` in `states.test.ts` (validation functions accept `unknown`), type
     test helpers in `deliver.test.ts` and `lock.test.ts` instead of untyped `JSON.parse()` / `any`.
   - Fix `tools/check-skills.ts:50` (`JSON.parse` returning `any` → narrow with `typeof === 'string'`).
4. **Re-check `noPropertyAccessFromIndexSignature`**: re-measure after `Obj` guards are gone; enable only if the
   remaining hits are small and worthwhile (otherwise document `process.env` ergonomics as the reason it stays off).

**Verify**

- `pnpm run check` passes with zero overrides for `shared/**/*.ts` and `tools/**/*.ts` (other than the existing
  `node:test` `no-floating-promises` override in `shared/test/`).

## Phase 5: Convert JavaScript to TypeScript (`shared/*.mjs` and `skills/`)

Add `skills/package.json` (`{ "private": true, "type": "module" }`) and `"skills/**/*.ts"` to `tsconfig.json` `include`
so every converted script is unambiguous ESM under `module: "nodenext"` and fully type-checked and linted under the
Phase 1–4 rules. Each sub-phase is an independent commit with `pnpm run check` green (`pnpm check:links` verifies every
updated path in `SKILL.md`, `references/`, and `.sh` scripts; pre-monorepo compat shims like `rig/locks.mjs`,
`rig/tenv.mjs`, `rig/cleanup.mjs`, and `tenv-ws.mjs` stay as thin forwarders where documented).

### Classification of non-TS JS files

| Category                            | Files                                                                                                                                                                                                                                                                                         | Strategy                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Convert to `.ts` (Node scripts)** | `shared/e2e/cdp-evidence.mjs` (270 L); `skills/record-changes/{scripts/{lib,compare},assets/*}.mjs` (415 L); `skills/suite-bundle-ab/scripts/**/*.{js,mjs}` (14 files, 4,689 L, 4 CJS → ESM); `skills/suite-perf-ab/{rig,scripts}/**/*.mjs` & `examples/*/scenario*.mjs` & helpers (~15.5k L) | Convert batch-by-batch to strict `.ts` with Zod schemas for JSON contracts (`run.json`, `plan.json`, `summary.json`, bundle summaries) |
| **Compat forwarder shims**          | `shared/e2e/tenv-ws.mjs`, `skills/record-changes/scripts/e2e/tenv-ws.mjs`, `skills/suite-perf-ab/rig/{locks,tenv,cleanup}.mjs`                                                                                                                                                                | Keep tiny thin forwarders to `shared/*.ts` for documented legacy paths                                                                 |
| **Must stay JS (runtime loaders)**  | `shared/node-version.mjs` (Node < 22.18 preflight); `tools/run.mjs` (`node_modules/` runner); `shared/playwright-steps-reporter.mjs`; `shared/mock/{hooks,playwright-stub}.mjs`; `skills/suite-perf-ab/rig/desktop-gate.cjs`; `skills/suite-bundle-ab/scripts/load/desktop-hook.cjs`          | Keep `.mjs`/`.cjs`; add `// @ts-check` + JSDoc types                                                                                   |
| **Must stay JS (browser-injected)** | `skills/suite-perf-ab/{rig/page/core.js,assets/*.js,examples/*/page.js,rig/templates/page.js}` (~4.5k L, concatenated raw into `addInitScript` / `cat`)                                                                                                                                       | Keep plain `.js`; optionally type-check later with a dedicated browser-DOM `tsconfig`                                                  |
| **Frozen fixtures**                 | `shared/test/fixtures/legacy-*.mjs` (208 L)                                                                                                                                                                                                                                                   | Keep untouched and excluded from strict lint                                                                                           |

### Sub-phases

- **5a. `shared/e2e/cdp-evidence.mjs` → `shared/e2e/cdp-evidence.ts`**: reuse `shared/cdp.ts` (removes duplicated
  WebSocket/CDP plumbing), update `shared/e2e/evidence.sh` and docs.
- **5b. `skills/record-changes` → `.ts`**: convert `scripts/{lib,compare}.mjs` and `assets/*.mjs` to `.ts`, add Zod
  schema for the dumped UI state JSON compared by `compare.ts`, update `rc.sh` (accept both `.ts` and `.mjs` flows,
  forward `$WORK/flows/lib.ts` / `lib.mjs` to `scripts/lib.ts`) and docs; drop `skills/record-changes/**` from the
  legacy lint override.
- **5c. `skills/suite-bundle-ab/scripts/` → `.ts`**: convert the 14 Node scripts (including CJS `build-main.js`,
  `build-one.js`, `compare.js`, `deps.js` → ESM `.ts` using `createRequire` for target-repo modules), add Zod schemas
  for bundle `summary.json`, `main.json`, load `plan.json`, and session JSON files; update `ab.sh` + docs; add
  `// @ts-check` to `desktop-hook.cjs`; narrow `.oxlintrc.json` legacy override.
- **5d. `skills/suite-perf-ab/` → `.ts`**: start with `rig/lib.ts` + shared Zod schemas for `run.json`, `plan.json`,
  `summary.json`, `narrative.json`, and `plan-status.json` (unifying them with `shared/cleanup.ts`), then convert
  `rig/*.mjs`, `scripts/*.mjs`, `rig/templates/scenario.mjs`, and `examples/*/*.mjs` in small thematic commits; update
  `SKILL.md` / `references/`; add `// @ts-check` to `desktop-gate.cjs`.
- **5e. Harden permanent `.mjs`/`.cjs` loaders**: add `// @ts-check` + JSDoc to `shared/node-version.mjs`,
  `tools/run.mjs`, `shared/playwright-steps-reporter.mjs`, `shared/mock/{hooks,playwright-stub}.mjs`, and the two
  Electron `.cjs` hooks; restrict `.oxlintrc.json`'s legacy JS override to only browser-injected `.js` files and frozen
  test fixtures.

## Summary of expected outcomes

- **Compile time (`shared/` + `tools/`)**: `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` +
  `noImplicitReturns` + `noUnusedLocals/Parameters`, plus type-aware `oxlint` forbidding `any`, unsafe `any`
  operations, unsafe type assertions, non-null assertions, and non-exhaustive switches.
- **Runtime boundaries**: every JSON file, JSONL stream, CDP reply, `gh`/Docker/bridge output, browser `suite.*` return,
  and CLI numeric/enum flag validated through a single Zod schema that is also the source of its TypeScript type.
- **Zero disruption to running skills**: `pnpm check` stays green at every commit, `tools/` stays zero-dep for external
  consumers, and legacy `skills/` JS migrates incrementally without breaking documented CLI paths.

## Applied (2026-12-12)

All phases (1–5e) executed on branch `type-hardening` with `pnpm run check` passing after every phase (180 tests):

- **Phase 1**: enabled zero-error `tsconfig.json` strict flags (`noUncheckedIndexedAccess`, `noImplicitReturns`,
  `noUnusedLocals`, `noUnusedParameters`, `noUncheckedSideEffectImports`, `allowUnreachableCode: false`,
  `allowUnusedLabels: false`) and 20 strict `oxlint` rules on `**/*.ts`; added `shared/errors.ts` (`errorMessage`,
  `errorCode`).
- **Phase 2**: pinned `zod@4.6.7` (`+17 ms` cold start vs bare Node, same as `zod/mini`), moved `PrepError` to
  `shared/errors.ts`, added `shared/parse.ts` + `shared/test/parse.test.ts`, added `depsProblem` preflight to
  `shared/node-version.mjs` (exit 3 if `node_modules/zod` missing), updated `README.md` and `package.json`.
- **Phase 3 (3a–3d)**: replaced all hand-written parsers and casts across `shared/` with schema-first Zod v4 schemas
  (`workflow-state.ts`, `builds.ts`, `suite-env.ts`, `workflow.ts`, `deliver.ts`, `e2e-run.ts`, `abverify.ts`,
  `states.ts`, `scenarios.ts`, `observe.ts`, `cdp.ts`, `app-keeper.ts`, `drive.ts`, `mock/blockbook.ts`, `lock.ts`,
  `tenv.ts`, `worktree.ts`, `cleanup.ts`), retired `shared/guards.ts`, added regression tests for previously
  unvalidated holes.
- **Phase 4**: enabled `exactOptionalPropertyTypes: true` and the remaining 8 strict `oxlint` rules (`no-unsafe-*`,
  `no-unsafe-type-assertion`, `no-unnecessary-condition`, `require-await`) across all `**/*.ts`; cleaned up all
  remaining narrowing and test casts.
- **Phase 5 (5a–5e)**: converted `shared/e2e/cdp-evidence.ts`, `skills/record-changes/scripts/{lib,compare}.ts`, all 14
  `skills/suite-bundle-ab/scripts/` Node scripts (4 CJS → ESM + `scripts/schemas.ts`), and all 34 `skills/suite-perf-ab/`
  Node scripts (3 waves: foundation + `rig/schemas.ts`, runners/reporting, `fnbench.ts` with `vm.compileFunction` +
  `scripts/*.ts` + `rig/templates/scenario.ts` + `examples/*/*.ts`); switched `suite-bundle-ab/scripts/load/lib.ts` to
  static `import * as rig from '../../../suite-perf-ab/rig/lib.ts'`; added `// @ts-check` + JSDoc to all permanent
  `.mjs`/`.cjs` loaders and forwarders and narrowed `.oxlintrc.json`'s legacy JS override to browser-injected `.js`,
  copied flow templates, and frozen fixtures.
