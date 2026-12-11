---
name: suite-e2e-author
description: >
  Write Trezor Suite Playwright e2e tests (suite/e2e) from confirmed scenarios of a pull request, and prove them before
  they are committed: the repo's e2e rules (fixtures, page objects, mocked Blockbook, tags, waits), the named states as
  fixtures, assertions on counts the mock records, then a gate that lints with the type-aware rules, type-checks the e2e
  package and runs every new test repeatedly on both flagship models on web and desktop against the PR's build. Use it
  when asked to turn scenarios into e2e tests, add Playwright coverage for a PR, make a new e2e test non-flaky, or check
  that tests pass reliably on both platforms before pushing. Needs the builds from suite-env and, ideally, scenarios
  from pr-scenarios. Not for comparing base against PR results (suite-ab-verify), fixing unrelated flaky tests, or
  suite-native tests.
---

# suite-e2e-author

The tests go into the trezor-suite checkout of the PR; the gate runs them against the PR's cached build.

## 1. Before writing

- Read `suite/e2e/AGENTS.md` and every skill it lists (fixtures, page objects, locators, retries, tagging, agentic
  test creation). They are mandatory, and this skill does not repeat them.
- Read the scenarios (`$W/scenarios/scenarios.md`) and the tests they name as existing coverage. Extend a test file
  that covers the area instead of starting another.
- Starting states: take the parts from `suite/e2e/support/states/` (`test.use({ deviceSetup: state.deviceSetup })`,
  `state.networks`), so tests and explorations start from the same place.

## 2. Writing

- **One test per scenario, its assertions from the scenario.** Its state gives the setup, its steps the actions, and
  its `expect.pr` with the `confirmed` counts the assertions: a count the exploration saw differ is the count the test
  asserts (e.g. `getAccountInfo` once per account after a reconnect). Assert what the PR does; base failing those
  assertions is how suite-ab-verify shows the change.
- **The mocked backend for anything counted.** `blockbookMock` (fixtures.ts) serves fixtures; count requests on it,
  never on real backends, which push new blocks between runs.
- **Wait for the cause, not for time.** Wait for discovery, for the request count to settle, for the element; a sleep
  is a flake.
- **Counts with `expect.soft`** when a test checks several, so one run shows every difference.
- **Tags**: every model the test supports (`@T3W1`, `@T3T1`); `@webOnly` or `@desktopOnly` only when it is.
- The known flakes and their guards are in [references/shared/flakes.md](references/shared/flakes.md); use the guards in new tests.

## 3. The gate

```bash
G=~/.claude/skills/suite-e2e-author/scripts/suite-e2e.sh
bash $G gate --work $W --side pr --from <the checkout> --repeat 3 --model T3W1,T3T1 -- tests/wallet/<file>.test.ts
```

In the PR's build clone, with `suite/e2e` of `--from` mirrored in (the clone's own comes back afterwards):

1. ESLint on the files with `ESLINT_RULE_SET=all` (the type-aware rules CI enforces);
2. the `@trezor/suite-e2e` type-check, after what `yarn build:essential` would make (the clone's builds made all of
   it but the transport bridge's library when only web was built; the gate builds that one);
3. every test on web and on desktop, each model, `--repeat` times, under the machine and emulator locks: web served
   from the build on a free localhost port, desktop with a profile of its own (suite/e2e's launcher would remove your
   desktop Suite's).

It prints a table per target and `GATE PASSED` or `GATE FAILED`; the results stay in `$W/e2e/`. A test that fails
once among the repeats is flaky: find the race (references/shared/flakes.md), fix it and run the gate again. Do not commit a
test that has not passed it.

`bash $G run --work $W --side pr --target web --model T3W1 -- <files>` runs one target without the static checks;
`bash $G show --work $W` lists earlier results. Running the same tests on base and sorting the failures is
suite-ab-verify's job.
