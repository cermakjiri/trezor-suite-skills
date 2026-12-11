---
name: pr-scenarios
description: >
  Turn a Trezor Suite pull request into a short list of user scenarios that show its effect, each confirmed on base
  and PR builds before anyone writes a test for it: what the diff changes and who calls it, which named state and
  backend to start from, what to do, what to count (Redux actions, backend calls, state changes), and what base and PR
  should each do. Use it when asked to define scenarios or test cases for a PR, to plan an end-to-end check or a
  walkthrough of a PR's flows, to find out what a change does for users before writing Playwright tests, or as the
  "scenarios" step of a PR e2e workflow. Not for writing the tests (suite-e2e-author), running a comparison of test
  results (suite-ab-verify), timing (suite-perf-ab) or reviewing the code (extended-code-review).
---

# pr-scenarios

A scenario is worth a test only when a user can see it and base and PR do it differently (or, for a control, the
same). This skill finds them from the diff and proves each one on real builds with counts.

```bash
P=~/.claude/skills/pr-scenarios/scripts/pr-scenarios.sh   # or ~/.copilot/skills/…
W=/private/tmp/claude/pr-36028
bash ~/.claude/skills/suite-env/scripts/suite-env.sh variant 36028 --work $W   # builds first (suite-env)
bash $P context 36028 --work $W [--suite <checkout with suite/e2e/support/states>]
```

Run every command as one plain command with the sandbox off.

## 1. Read the context

`$W/scenarios/context.md` has the PR's description, its changed files, for each changed source file the functions it
touches with their callers and the tests that cover them, the networks the change mentions and the named states that
match. Read the changed code itself too: the context points, it does not explain.

## 2. Write the scenarios

Write `$W/scenarios/scenarios.json` (the shape is at the end of `context.md`). For each scenario:

- **state and mode**: a suite-states state; `seed` unless the flow needs the device (signing, pairing, discovery);
- **steps**: one action per entry, as an agent does it through the MCP (suite-drive), or `suite-env backend drop` for
  a lost backend connection and `suite-env backend block` for a new block;
- **observe**: what differs between base and PR: action type prefixes, mock methods, state paths, and for a change
  users read, `text`: the elements (`@test-id` or a CSS selector) whose visible text `record` reads when the steps are
  done. Count on the mock backend; real backends push blocks and change counts between runs;
- **expect**: base and PR in words, specific enough to write an assertion from;
- **expectDifference: false** for a control, a nearby flow the PR must leave as it was;
- **existingTests**: tests that already cover it (the context lists them), so the author extends instead of
  duplicating.

Three to six scenarios usually cover a PR. `bash $P check --work $W` validates them against the states and writes
`scenarios.md`.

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
