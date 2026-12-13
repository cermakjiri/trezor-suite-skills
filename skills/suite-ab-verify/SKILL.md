---
name: suite-ab-verify
description: >
  Run a Trezor Suite pull request's e2e tests (and the existing tests across its affected surface) on the base build
  and on the PR build, on web and desktop, and sort every outcome: new tests showing the change, failures caused by the
  PR, failures on base too, known setup flakes, or rerun flakes. Produces a table ready for a PR comment. Use when
  asked whether a PR breaks e2e tests, "make sure nothing broke" across affected areas (including wide
  compiler/bundler/config or shared-layer changes), to compare base vs PR e2e results, to prove new tests catch the
  change, or for the verify step of pr-e2e-workflow. Needs suite-env's builds of both sides. Not for writing or fixing
  tests (suite-e2e-author), timing (suite-perf-ab), or CI results.
---

# suite-ab-verify

Both sides run the PR's tests: its `suite/e2e` is mirrored into each side's build clone, so only the app differs.

```bash
V=~/.claude/skills/suite-ab-verify/scripts/suite-ab-verify.sh
bash $V run --work $W --from <the PR's checkout> --model T3W1 [--target web,desktop] [--repeat 1] \
    -- tests/wallet/<the PR's file>.test.ts tests/<related existing>.test.ts
bash $V show --work $W --md
bash $V sort --work $W --from <the PR's checkout>   # sorts the saved runs again, no test runs
```

Run it as one plain command with the sandbox off; it takes the machine and the emulator per run (suite-e2e's runner)
and runs a while (each file on each side and target).

## Choosing test scope (before running)

Read [references/shared/testing-scope.md](references/shared/testing-scope.md) before picking which spec files to run:

- **Localized PR:** run the PR's new/changed tests plus the related existing tests from `pr-scenarios` (`existingTests`
  / tests near the changed code).
- **Wide or indirect blast-radius PR** (compiler/bundler/build config, allow-list removal such as
  `REACT_COMPILER_PATHS`, dependency upgrades, CSP, or shared primitives/providers/hooks): "tests near the changed
  code" only hits directly diffed files — just like CI's narrow test selection — and misses untouched newly affected
  packages. Map every newly affected area to its `suite/e2e/tests/` specs (or plan the full Web & Desktop E2E suite),
  plus live `suite-drive` checks for affected areas without E2E specs.
- **Ask before running an incomplete scope:** when the affected surface is wide or the user's prompt is open-ended
  ("make sure nothing broke"), **ask the user up front** with the full list of affected areas and propose either full
  affected E2E coverage or a specific subset (and confirm models/targets), rather than silently running a handful of
  diff-adjacent specs and reporting "nothing broke". In unattended runs with no user to answer, cover all affected
  areas rather than only directly diffed files.

## The outcomes

Two failures are the same when they stopped in the same step (the deepest `test.step`, inside hooks too) at the same
line. Each failure on the PR runs once more, unless an existing test fails the same way on base; so does a base
failure with a known flake's signature where the PR passed.

| Outcome                 | Means                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| shows the change        | a test the PR adds or changes fails on base and passes on the PR: what it should do                                                                                                                                      |
| passes on base too      | a test the PR adds or changes passes on base: it does not show the change (fine for a control, else rewrite)                                                                                                             |
| ok                      | an existing test passes on both                                                                                                                                                                                          |
| FAILS on the PR         | fails on the PR, also when run once more, and base does not fail the same way: the PR's problem                                                                                                                          |
| flaky (passed on rerun) | failed on the PR, passed when run once more: find the race before trusting the test                                                                                                                                      |
| fails on base too       | an existing test fails on both the same way: not the PR's                                                                                                                                                                |
| known flake             | a known setup flake ([references/shared/flakes.md](references/shared/flakes.md)): on the PR, passed when run once more; "on base", base failed with it (also once more) while the PR passed, so nothing shows the change |
| fixed by the PR         | an existing test fails on base and passes on the PR                                                                                                                                                                      |
| no result on base       | passes on the PR, and base has no result (the file did not load there, or the test was skipped)                                                                                                                          |
| skipped                 | no run of it passed or failed on the PR (skipped, or tagged for the other target)                                                                                                                                        |

A test is "(new)" when base's copy of its file lacks it, "(changed)" when its own text differs, and "(in a changed
file)" when its title is not in the file as written (built in a loop) and the file changed; a change to a hook, a
helper or another test marks none. A run that failed before any test is listed above the table. The command exits 1
when anything FAILS on the PR or a PR run did not start. `$W/abverify/results.md` is the table, with base's failing
step for the tests that show the change; `results.json` (`{ v, base, head, setup, verdicts }`) has every detail. A new
failure that turns out to come from the setup, not the change: add it to `shared/flakes.json` (its step and message
patterns, the models) and to `shared/docs/flakes.md` (cause, guard, where it was seen), then `sort` to apply it to
the saved runs.

## For the PR comment

`results.md` is written to be pasted under a short summary of what was run **and** what affected areas had no E2E spec
(or were left out of scope / environment-limited) per [references/shared/testing-scope.md](references/shared/testing-scope.md):
never report "nothing broke" across untested affected areas. Posting it is a GitHub write: only when the user asked
for it, following the repo's rules for comments (pr-deliver does it).
