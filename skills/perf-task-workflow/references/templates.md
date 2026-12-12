# Templates

Shapes for every artefact produced during a `perf-task-workflow` run. Fill the angle brackets; drop
rows and bullets that do not apply. Plain words, no severity labels, bare `#123` only for real
issue or PR references.

**GitHub write & privacy rules (mandatory):**

- Follow `trezor-suite`'s `skills/github-write-actions/SKILL.md`: every PR description and comment
  written by an agent starts with `🤖 Agent <Model> <Version>:` on line 1 (actual model name and
  version, never the model id). `pr-deliver comment` adds this prefix and the keyed HTML marker
  automatically when posting `--body-file`.
- Follow `trezor-suite`'s `skills/analytics-and-sentry-privacy/SKILL.md` and root `AGENTS.md`: use
  public test wallets or synthetic data only — never real addresses, balances, amounts, txids,
  labels, device ids, or secrets in any description, comment, dump, or clip.

## Contents

- `STATE.md`
- Commit message
- PR description
- Profiling comment
- UI check comment
- Final message

## `STATE.md` / `perf-task-workflow.sh status --md`

State lives in `<WORK>/work.json` under `perf` (alongside `suite-env` and `pr-deliver` state).
Run `bash ~/.claude/skills/perf-task-workflow/scripts/perf-task-workflow.sh status --work $W --md`
at stage boundaries to render the live table, `pr-deliver` comment URLs/CI status, and any stale
evidence warnings (or redirect it to `<WORK>/STATE.md` if you want a snapshot file):

```markdown
# <task> — state after <stage>

Branch `perf/<label>-<issue>` · PR <url> · base `<sha>` · WORK `/private/tmp/claude/<task>`

| issue | verdict                      | commit            | profiled            | recorded                                              |
| ----- | ---------------------------- | ----------------- | ------------------- | ----------------------------------------------------- |
| #<n>  | relevant                     | `<sha>` <subject> | yes, section posted | pair `i<n>`, flow `<flow>`: identical, clips uploaded |
| #<n>  | already fixed by <PR url>    | –                 | –                   | –                                                     |

Comments: profiling <comment url> (id <id>) · UI check <comment url> (id <id>)
Kept builds: <pair>-before `<sha>`, <pair>-after `<sha>` (web)
Asset URLs: <pair>-<flow>-before <url> · <pair>-<flow>-after <url>

Decisions taken: <what was chosen without asking, and why>
Pending: <what is not done; what waits for the user>
Next: <the next stage and its first command>
```

## Commit message

```text
perf(<scope>): <what the code does now, imperative>

<One or two sentences: what was copied or recomputed before and what happens now, with the cost
before → after.>

<Only when behaviour differs: what differs, in plain words, and what it did before.>

<the whole Co-authored-by: line required by the session's attribution rule, as the last line>
```

## PR description

Follows `trezor-suite`'s `.github/pull_request_template.md`, `skills/pr-description/SKILL.md`, and
`skills/qa-notes/SKILL.md`. Leave `## Notes for QA` empty when the `no-QA` label applies (never
write `"No QA needed"`), or list area names only. Keep `## Screenshots:`. Bots append
`<!-- ...:START -->` blocks below — later edits patch one heading at a time with
`pr-deliver patch-body`, never a full overwrite.

```markdown
🤖 Agent <Model> <Version>:

## Description

- `<function or module>`: <what it does now instead of what>, <cost before> → <cost after>. <Any
  behaviour difference, one sentence, and what it did before.>
- `<function>`: <…>

## Notes for QA

## Related Issue

Resolve #<n>
Resolve #<n>

## Screenshots:
```

## Profiling comment

One comment per PR, posted and updated with `pr-deliver comment --key profiling --agent "<Model> <Version>" --body-file <WORK>/profiling.md`
(`pr-deliver` prepends the `🤖 Agent <Model> <Version>:` line and appends
`<!-- suite-skills:profiling -->`). Method paragraph once, then one section per issue.

```markdown
## Profiling

<Runtime and machine, one line.> <How it was measured: suite-perf-ab's fnbench, one bundle per
variant from the real module path, before = the parent commit, after = the commit, separate module
instances and inputs, sessions × rounds.> Outputs are compared before timing. `A/A` is a second copy
of "before" timed against it; it should read 1.00.

### <What changed> (#<issue>)

Usual `n`: <what n counts>. <The everyday case and its size, with what fixes it.> <The large real
case: who reaches it and how.> <The limit, if the code or the protocol sets one.> <Where it runs:
UI thread, worker, behind a device call.>

| case | n | before | after | × | A/A |
| --- | --- | --- | --- | --- | --- |
| <the usual case, named> | 25 | <…> | <…> | <…> | 1.00 |
| <the large real case> | 2,000 | <…> | <…> | <…> | 1.00 |
| <a few added to a large stored collection> | 25 on 2,000 | <…> | <…> | <…> | 1.00 |

- <Where the time went before and where it goes now (profile), naming any repo rule from `skills/performance-*`.>
- <From which size it is noticeable, or that it is cold and what the rule/change is good for.>
- <What is left after the change, and whether it is a follow-up.>
- <Noise worth knowing: battery power (`PERF_AB_POWER=ac`), or a control reading off at one size and which way it bends the ratio.>
```

## UI check comment

Use `~/.claude/skills/record-changes/assets/ui-check-comment.md` as the body template (one row per
flow, naming the issue and function each flow covers) and post or update via
`pr-deliver comment --key ui-check --agent "<Model> <Version>" --body-file <WORK>/ui-check.md`. For
dispatch- or request-reduction fixes verified with `suite-drive observe` and `suite-env backend
mock`, include the before/after action and mock-call counts table in the same comment.

## Final message

Lead with the state of the PR, then only what the user needs to know or decide.

```markdown
<PR link> is a draft assigned to you with <N> commits, one per issue. <CI state in one clause.>

| issue | result |
| --- | --- |
| <issue link> | fixed in `<sha>`: <one clause> |
| <issue link> | already fixed by <PR link>; can be closed |

## Behaviour differences

<Only if any: what differs, where it is stated (commit, description) and what covers it (test).>

## Profiling

<Per change one line: the usual case and the large case, before → after.> Full tables: <comment link>.

## Recordings / verification

<Which flows (synthetic or emulator) or observe counts, the verdict (identical / what differed and
what was fixed), what they did not cover.> Clips: <comment link>, or the local paths when not
uploaded.

## Shared cache

<Output summary from `suite-env cleanup --session`, and whether `cleanup --session --yes` is recommended now.>

## For you

- <A decision or action that belongs to the user: a force-push, a stale commit message, an issue to close.>
- <Follow-ups found and not done.>
```
