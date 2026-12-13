---
name: pr-e2e-workflow
description: >
  Take a Trezor Suite pull request from its diff to Playwright e2e tests that show its effect, verified against its
  base on web and desktop and delivered: builds (suite-env), scenarios confirmed on both builds (pr-scenarios), tests
  (suite-e2e-author) and their gate, base-vs-PR verification (suite-ab-verify), then check, push, comment and CI
  (pr-deliver), with a checkpoint after each step so a killed session resumes where it stopped. Use it when asked to
  test a PR end to end, to define scenarios and turn them into e2e tests for a PR, to "do the whole e2e workflow" on a
  PR, or to resume such work. Not for one step alone (use that step's skill), timing (suite-perf-ab), before/after clips
  (record-changes), or reviewing a PR (extended-code-review).
---

# pr-e2e-workflow

One WORK dir per PR holds everything; `work.json` keeps the options and a checkpoint per step.

```bash
F=~/.claude/skills/pr-e2e-workflow/scripts/pr-e2e-workflow.sh
bash $F start <pr> --work $W --from <checkout of the PR's branch> [--target web,desktop] [--model T3W1,T3T1] \
    [--repeat 3] [--suite <checkout with suite/e2e/support/states>]
bash $F next --work $W     # where it stands and what comes next
bash $F run  --work $W     # runs the steps it can, until one needs you
```

Run each as one plain command with the sandbox off. After a session was killed, `next` (or `run`) says which step it
was in, and `run` repeats that step: each one is safe to repeat. A second `run` of the same WORK waits for the first.

`--from` is the PR's branch: the builds are of the PR's head, and only its `suite/e2e` (the tests) is taken from the
checkout, so other changes there stop the workflow at `tests`.

## The loop

1. `run`. It does what needs no judgment (builds, the PR's context, the gate, the base-vs-PR run, the checks) and stops
   at the first step that needs you, printing the task.
2. Do the task with its skill, then `run` again:
   - **scenarios:** write `$W/scenarios/scenarios.json` from `context.md` (pr-scenarios). When `context.md` flags a
     wide or indirect blast radius (compiler/bundler/config/shared-layer changes) or the user's testing scope is
     unclear, follow [references/shared/testing-scope.md](references/shared/testing-scope.md) and **ask the user up
     front** whether to test the full affected surface (including untouched newly affected areas' existing E2E specs in
     `existingTests` for `suite-ab-verify`) or a chosen subset;
   - **confirm:** confirm each scenario on base and PR (pr-scenarios `explore`, drive it with suite-drive, `record`,
     `compare`); one that is not as expected is fixed or reported to the user;
   - **tests:** write the tests in the checkout (suite-e2e-author), then
     `bash $F tests --work $W -- tests/<area>/<file>.test.ts`;
   - **check:** commit the tests (the repo's commit rules);
   - **push:** ask the user whether to push and comment. With a yes:
     `bash $F start <pr> --work $W --from <checkout> --push [--comment --agent "<Model> <Version>"]`, then `run`.
3. A step that fails stops the run with its log: fix the cause (a failing test, a lint error, a check) and `run` again.
   Steps after a changed input run again by themselves: an edited test reruns the gate and the verification, new
   app commits on the PR rebuild and recheck (the workflow's own push of the tests does not). Exit 3: CI is still
   pending, `run` again later.

When the workflow is done, `bash ~/.claude/skills/suite-env/scripts/suite-env.sh cleanup --session` lists what this session added to the
shared homes and what of it goes (this PR's clones too: they rebuild in minutes). Tell the user the total and suggest the
removal, unless more runs on this PR are coming; `cleanup --session --yes` when they agree. Then `cleanup --yes`
removes the shared clones unused for a day whose branch is gone.

Nothing is pushed or commented unless `start` was given `--push` / `--comment`, which says the user asked. Follow the
repo's GitHub write rules; never approve or merge.

## Results

- `$W/scenarios/scenarios.md`: the scenarios and what base and PR did in each;
- `$W/e2e/gate-<target>.json`: the gate;
- `$W/abverify/results.md`: the base-vs-PR table (the comment's body);
- `$W/deliver/state.json` (`pr-deliver status`): the check, the push, the comment and CI.
