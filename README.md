# suite-skills

Agent skills for Trezor Suite work, and the scripts they share. Each skill is a directory an agent loads through
`~/.claude/skills/<name>` or `~/.copilot/skills/<name>`. The lock, trezor-user-env control and worktree/build
preparation they all need live once, in `shared/`, so several sessions running any mix of the skills share one
machine without measuring each other's builds, building into the same tree or wiping the emulator under each other.

## How the skills fit together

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

An arrow points from a skill to what it builds on. `pr-e2e-workflow` chains the four PR e2e steps, and
`perf-task-workflow` chains runtime perf triage, delivery, profiling and UI checks; `suite-env`, `suite-states` and
`suite-drive` are the foundation under them. Every skill takes the machine, the emulator and port 9222 through
`shared/lock.ts` ([Several sessions at once](#several-sessions-at-once)).

## Layout

```text
skills/
  suite-perf-ab/         runtime perf A/B of two Suite revisions (rig/, references/, assets/)
  suite-bundle-ab/       bundle size and load-time A/B (scripts/, references/)
  record-changes/        before/after UI clips of a change (scripts/rc.sh, references/)
  perf-code-splitting/   lazy-loading PR workflow (scripts/ are thin wrappers around shared/)
  perf-task-workflow/    runtime perf issues to evidenced draft PR: triage, pr-deliver, suite-perf-ab, record-changes
  suite-env/             builds of a PR's sides, an app with the automation tools on, a device (`scripts/tenv.sh`, the stable CLI for other skills needing `suite-tenv` and the `emulator` lease), a backend
  suite-states/          named starting states (trezor-suite's e2e states) applied by seed or on the emulator
  suite-drive/           driving and observing a running app: MCP roles, the suite.* tools, an action/call observer
  pr-scenarios/          a PR's user scenarios from its diff, each confirmed on base and PR builds by counts
  suite-e2e-author/      Playwright e2e tests from scenarios, and the gate (lint, type-check, repeats on both targets)
  suite-ab-verify/       a PR's e2e tests on base and PR builds, every outcome sorted (the change, the PR's, flakes)
  pr-deliver/            check against the base's tip (type-check, related unit tests, lint), push, comment, watch CI
  pr-e2e-workflow/       a PR from its diff to delivered e2e tests: the steps above chained, resumable after a kill
shared/
  lib.sh                 sourced by every bash script: finds shared/ by its real path, Node preflight, shared_node
  node-version.mjs       Node >= 26.14.0 preflight (plain JS so it runs, and explains, on an older Node)
  lock.ts                the one lock implementation: queue locks, the machine and emulator leases, the CLI
  heavy-lock.sh          bash adapter for lock.ts (heavy_*, emulator_*, lock_hold, tree_hold)
  tenv.ts                trezor-user-env: the one container (suite-tenv), up/down/regtest, websocket client, status
  worktree.ts            build preparation: app layout, .nvmrc Node, yarn install, message-system config, seeding
  builds.ts              the build cache: one clone per commit and profile, built in place, with provenance
  cleanup.ts             disk housekeeping of the shared homes: the automatic rule, and one session's share (--session)
  session.ts             the agent session a command runs in, and the sessions a run folder records
  suite-env.ts           suite-env's CLI: variant, build, launch (the Q1 take), device, backend, quit, status
  cdp.ts, app-keeper.ts  a minimal CDP client; the per-app CDP session that sets the automation tools' gate
  mock/                  trezor-suite's BlockbookMock served outside Playwright (a @playwright/test stub)
  drive.ts               the app over CDP with the checkout's Playwright: suite.* tools, emulator buttons, flows
  states.ts              suite-states' CLI: states from a checkout, the seed payload, device-mode flows, the check
  observe.ts             suite-drive's observer: actions, sampled state, websocket methods, console errors
  scenarios.ts           pr-scenarios' CLI: context from the diff, scenarios.json checks, explore/record/compare
  e2e-run.ts             suite/e2e Playwright runs against a cached build, under the locks; the e2e gate
  abverify.ts            suite-ab-verify's CLI: base and PR runs, the sorting, results.md for a PR comment
  deliver.ts             pr-deliver's CLI: check in a clone of HEAD on the base's tip, push, keyed comments, patch-body, CI
  workflow.ts            pr-e2e-workflow's CLI: the steps, their checkpoints in work.json, start/next/run
  perf-workflow.ts       perf-task-workflow's CLI: per-issue state in work.json, SHA sync & stale-evidence detection
  flakes.json            known e2e setup flakes by signature (described in docs/flakes.md)
  playwright-steps-reporter.mjs  the step each failed e2e run stopped in, inside hooks too (the JSON report drops them)
  errors.ts              PrepError and safe errorMessage / errorCode narrowing for unknown caught values
  parse.ts               Zod v4 schema-first JSON/JSONL/CLI parsers and shared domain primitives (Target, Profile, Model)
  workflow-state.ts      shared WorkflowState Zod schema (used by both suite-env.ts and workflow.ts)
  clonefile.py           APFS clonefile copies (whole tree, --missing)
  e2e/                   web-e2e.sh, desktop-e2e.sh, tenv.sh, evidence.sh: the build/serve/launch drivers
  docs/                  shared docs linked into every skill via references/shared/: environment.md, flakes.md, testing-scope.md
  test/                  node:test suites for the lock and tenv (fixtures/ holds the pre-monorepo copies, verbatim)
tools/                   pnpm check helpers (script syntax and shellcheck, Markdown link check, SKILL.md front matter; `--root <dir>` and `tools/run.mjs` let other skill repos reuse them as a devDependency)
docs/plans/              plans for larger changes across skills, with the decisions taken
```

The three git-tracked skills were imported with their history (`git log -- skills/<name>`); perf-code-splitting was
imported as a plain commit. Old documented script paths (`rig/locks.mjs`, `rig/tenv.mjs`, `rig/clone.py`,
`record-changes/scripts/e2e/*.sh`, `perf-code-splitting/scripts/{web-e2e,desktop-e2e,tenv}.sh`) are wrappers that
forward to `shared/`, so commands in SKILL.md files and running sessions keep working.

## How a skill reaches `shared/`

The skills are loaded through symlinks, so a script must find `shared/` from its **real** path:

- bash: `source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"` (adjust the `../` count
  to the script's depth). `lib.sh` sets `SHARED` to its own real path; call modules with `shared_node <module> args…`,
  which runs `shared/<module>.ts` with the Node that was first on PATH when `lib.sh` was sourced and fails with exit 3
  and the reason on a Node older than 26.14.0.
- Node ESM: import by relative path with the `.ts` extension, e.g. `import { acquire } from '../../../shared/lock.ts'`.
  Node resolves the entry script's symlinks, so `import.meta.url` is already the real path.
- Markdown: an agent opens a skill's files as `~/.claude/skills/<name>/…` and resolves `..` textually, so a link out of
  the skill (`../../../shared/docs/…`) points at nothing. Each skill links the shared docs in as
  `references/shared/` (a symlink to `shared/docs/`) and points at `references/shared/environment.md`;
  `pnpm check:links` refuses a skill link that leaves the skill.

JavaScript entry points that import `shared/*.ts` need Node >= 26.14.0 themselves: an older Node stops at load time with
`ERR_UNKNOWN_FILE_EXTENSION ".ts"` before any preflight can run.

## Several sessions at once

Every heavy or stateful step goes through `shared/lock.ts`. The resources, in the order a holder of several takes
them (a wait out of this order is refused with exit 5 instead of risking a deadlock):

| Resource                 | Held for                                                                               | Mechanism                                                         |
| ------------------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `clone-*`, `tree-<hash>` | one build or revision switch per clone or checkout                                     | queue lock                                                        |
| `machine`                | production builds, the A/B pipelines' installs, timed sessions, load boots, recordings | lease `/private/tmp/claude/perf-heavy.lock` + `machine` queue     |
| `emulator`               | wipes, seeding, chain resets, sessions relying on the seeded device                    | lease `/private/tmp/claude/tenv-emulator.lock` + `emulator` queue |
| `cdp`                    | CDP port 9222 for an app's whole life (the port the MCPs attach to)                    | lease `/private/tmp/claude/cdp-9222.lock` + `cdp` queue           |
| `tenv-up`, `cdp-port`, … | short mutexes                                                                          | queue lock                                                        |

- **Queue lock**: one ticket file per waiter in `$PERF_AB_HOME/locks/<name>/` (default
  `~/.local/share/suite-perf-ab/locks`), first come first served, the turn decided under a short mkdir gate. A ticket
  is live while its process runs and its heartbeat (20 s) is younger than 3 min.
- **Lease**: a directory taken with `mkdir`, with an `owner` file (key, label, then `pid= start= host= mode= wt=`).
  `mode=process` is broken as soon as its process is gone, `mode=lease` (a bash hold spanning several commands) after
  `PERF_HEAVY_STALE_MIN` (45) minutes without a refresh. Refreshing only touches a directory this key holds, so nothing
  is ever created at the path; a non-directory found there is reported (exit 4), never removed.
- A child runs inside its parent's hold when `PERF_HEAVY_KEY` / `TENV_EMULATOR_KEY` / `CDP_PORT_KEY` name the holding
  key.
- App launchers (`web-e2e.sh serve`, `desktop-e2e.sh run`, `rc.sh run`) wait for `cdp` before they take `machine`
  (holding nothing), then take it last without waiting: a launcher that already holds the machine stops on a busy
  port instead of holding the machine idle.
- The lease path and format are those of the pre-monorepo bash lock, and a bash hold also writes a ticket in the
  queue, so copies of the old scripts still running elsewhere and this code exclude each other.

See who holds what: `node shared/lock.ts status` (`--json` for scripts). Never `touch`, `rm` or `mkdir` a lock path by
hand: a stray file at `/private/tmp/claude/perf-heavy.lock` blocks every session's heavy work.

## Symlink setup

The agents load the skills from this checkout (not from a separate install), so every skill gets the same `shared/`:

```bash
repo=/Users/jiri.cermak/dev/satoshilabs/trezor/suite-skills
for root in ~/.claude/skills ~/.copilot/skills; do
  for name in suite-perf-ab suite-bundle-ab record-changes perf-code-splitting perf-task-workflow suite-env suite-states suite-drive pr-scenarios suite-e2e-author suite-ab-verify pr-deliver pr-e2e-workflow; do
    ln -sfn "$repo/skills/$name" "$root/.$name.tmp" && mv -fh "$root/.$name.tmp" "$root/$name"
  done
done
```

`ln -sfn` to a temporary name and `mv -fh` over the old link replaces each link in one rename, so a running agent
never sees a missing skill. A real directory in the way (perf-code-splitting and perf-task-workflow used to be ones)
has to be moved aside first, since `mv` would move the link into it. The pre-monorepo directories stay where they were
as a fallback; to roll back a skill, point its links back at its old directory the same way
(`~/.claude/skills.pre-monorepo/<name>` for perf-code-splitting and perf-task-workflow).

Because the links point at this working tree, an edit here reaches every running session at once. Make changes on a
branch in a separate `git worktree`, run `pnpm check` there, and merge into this checkout while
`node shared/lock.ts status` shows nobody holding anything.

## Adding a skill

1. Create `skills/<name>/SKILL.md` (front matter `name`, the directory's name, and `description`, at most 1,024
   characters: a longer one makes Copilot drop the skill; `pnpm check:skills` checks both) and its scripts, and link the shared docs
   into it: `ln -s ../../../shared/docs skills/<name>/references/shared`.
2. Reach shared code as above; take `machine` for heavy work, `emulator` before touching the device and `cdp` for an
   app on port 9222, in that order (`heavy_acquire` / `emulator_acquire` / `cdp_acquire` in bash, `acquire('machine')`
   in Node).
3. Link it: `ln -sfn "$repo/skills/<name>" ~/.claude/skills/<name>` and the same under `~/.copilot/skills`.
4. Run `pnpm check`.

## Development

Node >= 26.14.0 runs everything (TypeScript through Node's type stripping, no build step). Run `pnpm install` once in the
checkout (or worktree) to install `zod` (the sole runtime dependency for `shared/` and `skills/`) and the dev tooling:

```bash
pnpm install
pnpm check     # tsc, oxlint (type-aware), oxfmt --check, shellcheck + bash -n, node --check, link check,
               # SKILL.md front matter (name, description length), tests
pnpm format    # oxfmt over md, json, yaml, js and ts
```

`pnpm test` runs `shared/test/*.test.ts` with `node --test`; the lock tests use temporary lock paths and never touch
the real ones.

TypeScript in `shared/`, `skills/` and `tools/`:

- erasable syntax only (`erasableSyntaxOnly`): no `enum`, `namespace` or constructor parameter properties;
- explicit `.ts` extensions on relative imports, `import type` for types (`verbatimModuleSyntax`);
- runtime imports from `node:` built-ins plus `zod` (schema-first validation via `shared/parse.ts`); `tools/` and
  `shared/node-version.mjs` stay `node:` built-ins only so external repos can run `suite-skills-check` without extra
  runtime dependencies;
- no `*/` inside a comment, which ends it early.

All Node scripts in `shared/`, `skills/` and `tools/` are strict TypeScript (`strict`, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, and type-aware `oxlint` forbidding `any` and unsafe casts). Only runtime-constrained
loaders (`node-version.mjs`, `tools/run.mjs`, Playwright/`tsx`/Electron hooks), copied flow templates, browser-injected
`.js` scripts and frozen pre-monorepo test fixtures remain plain JS. One commit reformatted everything with oxfmt; set
`git config blame.ignoreRevsFile .git-blame-ignore-revs` so `git blame` skips it.
