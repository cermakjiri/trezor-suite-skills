---
name: pr-scenarios
description: >
  Turn a Trezor Suite pull request into user scenarios that show its effect, each confirmed on base and PR builds
  before anyone writes a test for it: direct edits, indirect blast radius (asking up front when scope is wide or
  unclear), which named state and backend to start from, what to do, what to count (Redux actions, backend calls,
  state changes), and what base and PR should each do. Use it when asked to define scenarios or test cases for a PR,
  to plan an end-to-end check or a walkthrough of a PR's flows, to find out what a change affects before writing
  Playwright tests, or as the "scenarios" step of a PR e2e workflow. Not for writing the tests (suite-e2e-author),
  running a comparison of test results (suite-ab-verify), timing (suite-perf-ab) or reviewing code
  (extended-code-review).
---

# pr-scenarios

A scenario is worth a test only when a user can see it and base and PR do it differently (or, for a control, the
same). This skill finds them from the diff and its wider runtime blast radius, and proves each one on real builds
with counts.

```bash
P=~/.claude/skills/pr-scenarios/scripts/pr-scenarios.sh   # or ~/.copilot/skills/…
W=/private/tmp/claude/pr-36028
bash ~/.claude/skills/suite-env/scripts/suite-env.sh variant 36028 --work $W   # builds first (suite-env)
bash $P context 36028 --work $W [--suite <checkout with suite/e2e/support/states>]
```

Run every command as one plain command with the sandbox off.

## 1. Read the context and check blast radius

`$W/scenarios/context.md` has the PR's description, its changed files, for each changed source file the functions it
touches with their callers and the tests that cover them, a `Scope & blast-radius check` section whenever the diff
touches cross-cutting configs, shared layers, or wide fan-out symbols (>10 callers), the networks the change mentions,
and the named states that match. Read the changed code itself too: the context points, it does not explain.

Read [references/shared/testing-scope.md](references/shared/testing-scope.md) whenever `Scope & blast-radius check`
appears or the PR modifies build/compiler/bundler config, allow-lists, dependencies, CSP, or shared primitives and
providers:

- `context.md`'s diff-stem `E2e tests of the same flows` list only matches directly named files and **misses
  untouched newly affected areas**.
- Compare base vs PR to enumerate every newly affected package or feature area, and **ask the user up front** if the
  testing scope is wide or unclear (full affected surface vs a specific subset) rather than quietly scoping down to
  the directly edited files.

## 2. Write the scenarios

Write `$W/scenarios/scenarios.json` (the shape is at the end of `context.md`). For each scenario:

- **state and mode**: a suite-states state; `seed` unless the flow needs the device (signing, pairing, discovery);
- **steps**: one action per entry, as an agent does it through the MCP (suite-drive), or `suite-env backend drop` for
  a lost backend connection and `suite-env backend block` for a new block; for compiler/hook/state changes, include
  repeated state transitions rather than a single initial render;
- **observe**: what differs between base and PR: action type prefixes, mock methods, state paths, and for a change
  users read, `text`: the elements (`@test-id` or a CSS selector) whose visible text `record` reads when the steps are
  done. Count on the mock backend; real backends push blocks and change counts between runs;
- **expect**: base and PR in words, specific enough to write an assertion from;
- **expectDifference: false** for a control, a nearby flow the PR must leave as it was;
- **existingTests**: tests that already cover it (the context lists them for direct edits; for wide-blast-radius PRs,
  include the existing `suite/e2e/tests/` specs of every affected area so `suite-ab-verify` covers them instead of
  only the diffed files).

Three to six scenarios usually cover a **localized** PR. For a wide-blast-radius PR, do not compress dozens of newly
affected packages into 3–6 diff-only scenarios and call it full coverage: list the full affected surface and pair
`existingTests` (for `suite-ab-verify`) with scenarios covering areas E2E lacks, or confirm a narrowed subset with the
user. `bash $P check --work $W` validates them against the states and writes `scenarios.md`.

## 3. Confirm each one

For every scenario and target, on base and then on the PR:

```bash
bash $P explore <id> --work $W --side base --target web     # applies the state, starts the observer, waits for the mock to go quiet, marks start
#   … do the steps (MCP, suite-env backend drop|block) …
bash $P record <id> --work $W --side base --target web      # marks end, saves the counts, quits the app
#   the same with --side pr
bash $P compare <id> --work $W --target web
```

`compare` prints what differs and stores it in `scenarios.json` as `confirmed`, with whether that is what the scenario
expects. A scenario that does not behave as expected is wrong: change its steps or what it observes, or drop it. Do
the steps the same way on both sides (same waits, same order); the observer counts, it does not judge.

Before handing the scenarios on, check one of them by hand on the real backends (`suite-env backend real`), so a mock
that no longer matches Blockbook does not hide a difference.

## Output

`scenarios.json` (for suite-e2e-author and suite-ab-verify) and `scenarios.md` (for people, and a PR comment).
