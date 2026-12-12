---
name: pr-deliver
description: >
  Push a Trezor Suite branch and report on it safely: check the commit against the base branch's current tip (replayed
  onto it, conflicts caught before CI), run the changed packages' type-check, their related unit tests and ESLint with
  ESLINT_RULE_SET=all in a cached clone, push fast-forward (force-with-lease only when the user asked), post or update
  the PR comment with the agent prefix, and watch CI until it is green. Use it before pushing to a PR, when asked to
  push and comment results, to check a branch against current develop, or to watch and fix a PR's CI; also the
  delivery step of pr-e2e-workflow and perf-task-workflow. Not for writing the change or its tests, reviewing a PR
  (extended-code-review), or approving or merging, which only a human does.
---

# pr-deliver

```bash
D=~/.claude/skills/pr-deliver/scripts/pr-deliver.sh
bash $D check      --work $W --from <checkout> --pr <N>        # or --branch NAME [--base develop] for a PR not opened yet
bash $D push       --work $W --from <checkout> --pr <N> [--dry-run]
bash $D comment    --work $W --from <checkout> --pr <N> --agent "<Model> <Version>" [--key ID] [--body-file F] [--dry-run]
bash $D patch-body --work $W --from <checkout> --pr <N> --heading "## Description" --body-file F [--agent "<Model> <Version>"] [--dry-run]
bash $D ci         --work $W --from <checkout> --pr <N> --wait
bash $D status     --work $W
```

`$W` is a scratch dir under `/private/tmp/claude…/` (the same WORK as the rest of the PR's work). Run each as one plain
command with the sandbox off.

## Check before every push

`check` needs the change committed: changes in the tree are refused, because a push leaves them behind. When the base
branch moved on, HEAD is replayed onto its tip (merged into it, as CI does, when HEAD has merge commits) and the checks
run on that commit; a conflict stops here (rebase by hand, with the user). The checks run in a cached clone of that commit, under the machine lock:
the prerequisites (message-system, app-assets, transport-bridge `build:lib`), each changed package's `type-check`, the
unit tests related to its changed files (`--findRelatedTests`), Prettier on changed files, ESLint with
`ESLINT_RULE_SET=all` on changed code, and `yarn react-compiler:check` when any changed file is `.tsx`/`.jsx` or code
under `REACT_COMPILER_PATHS` (`suite-app/app/webpack/reactCompiler.ts`). Every check runs even after one failed, so one
run lists them all; a failure names its log under `$W/deliver/`: fix it in the checkout, commit, and check again.
Changed files under no package (the lockfile, root configs) are listed as not covered: say so to the user, CI checks
them.

## GitHub writes

Follow the repo's GitHub write rules (`skills/github-write-actions` in trezor-suite). Push, comment and edit descriptions
only when the user asked for that action; never approve or merge.

- `push` needs a passing check of this very HEAD, and the branch where the check saw it. It pushes fast-forward only.
  A branch HEAD does not contain (someone pushed, or a rebase) needs `--force-with-lease`, only when the user asked
  for it; the lease is the commit the check saw. `--rebase` (with the user's ask, and `--force-with-lease` for a pushed
  branch) rebases onto the checked tip first and pushes only the tree the check passed; a push it would refuse is
  refused before the rebase, and HEAD goes back if the push fails. Try `--dry-run` first.
- `comment` posts `$W/abverify/results.md` (default key `pr-deliver`) or `--body-file`. The text starts with
  `🤖 Agent <Model> <Version>:`, so `--agent` is the model's name as people write it ("Claude Opus 5.5"), not its id.
  `--key <id>` (e.g. `profiling`, `ui-check`) tags the comment with `<!-- suite-skills:<id> -->` so one PR can keep
  several independent auto-updated comments (`WORK/deliver/state.json` tracks each under `comments[key]`).
- `patch-body` fetches the live PR description, replaces one exact ATX heading section (refusing 0 or multiple matches
  outside fenced code blocks), preserves CRLF and every `<!-- ...:START -->` bot section onward verbatim, updates the
  PR, and re-fetches to verify. Use `--dry-run` first when unsure.

## CI

`ci --wait` polls the PR's checks for its current head, once that head contains the last push, until none is pending
(exit 0 green, 1 a failure, 3 still pending). For a failure it prints the job link and `gh run view <run> --log-failed`: read the log, fix what this change
broke, commit, `check`, `push`, and watch again. A failure the change did not cause (an infrastructure hiccup, a test
already failing on the base branch) goes to the user with its link, not into a fix.

Once CI is green and nothing more is coming, `bash ~/.claude/skills/suite-env/scripts/suite-env.sh cleanup --session` lists what this
session added to the shared homes (the check's clone among it) and what of it goes: tell the user the total and suggest
the removal, `cleanup --session --yes` when they agree. Then `cleanup --yes` removes the shared clones unused for a day
whose branch is gone.
