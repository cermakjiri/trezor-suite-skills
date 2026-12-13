---
name: suite-drive
description: >
  Drive, inspect and observe a running Trezor Suite build (web or desktop) the way an agent should: which MCP
  attaches to CDP :9222 for what, the app's own automation tools (`suite.*`: state, goto, thunk, testIds, find, seed)
  before any store poking, the emulator's buttons, and an observer that counts Redux actions, state changes, backend
  calls and console errors between marked steps so base and PR builds compare by numbers. Use it for exploring a
  build in the Chrome DevTools MCP (chrome-devtools-electron) or the Playwright MCP, clicking through a PR's flows,
  finding test ids for a test, checking what a flow leaves in the store, or counting how many syncs or requests a
  change causes. Start the app with suite-env (and a state with suite-states) first. Not for timing or profiling
  (suite-perf-ab: nothing measured through an MCP is a valid timing), nor for recording clips (record-changes).
---

# suite-drive

The app runs from `suite-env launch` (or `suite-states apply`) with its automation tools on, CDP on `127.0.0.1:9222`.

## Which tool for what

| Need                                  | Use                                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Read state, navigate, run a thunk     | `chrome-devtools-electron` → `execute_3p_developer_tool` with `suite.state`, `suite.goto`, `suite.thunk` |
| Find what a screen renders            | `suite.testIds` (`prefix`), `suite.find` (its uid is clickable with `click`)                             |
| Click, type, snapshot (trusted input) | `chrome-devtools-electron` `click` / `fill` / `take_snapshot`, or the `playwright` MCP                   |
| A device confirmation                 | the `trezor-user-env` MCP (`emulator_press_yes`, `emulator_get_debug_state` for the screen)              |
| Live objects (Connect, the store)     | `evaluate_script` with `window.__dtmcp.executeTool('suite.services', { name: 'connect' })`               |
| Counts between steps                  | the observer below                                                                                       |

- `list_pages` first: page ids change whenever the app restarts. `list_3p_developer_tools` shows the `suite` group
  and its version; no group means the gate is off (the app did not come from suite-env).
- Attach both MCPs if you like, but let only one of them click.
- Prefer a tool over `evaluate_script` poking `window.store`: the tools validate their input and survive refactors.
- Never time anything through an MCP: a page with a debugger attached runs slower, unevenly. Timings are
  suite-perf-ab's.

More in [references/mcp.md](references/mcp.md).

## Counting what a flow does

```bash
D=~/.claude/skills/suite-drive/scripts/suite-drive.sh
bash $D observe start --work $W --target web [--sample wallet.accounts] [--ws]
bash $D observe mark reconnect --work $W --target web       # before the step
#   … drive the step with the MCP …
bash $D observe mark done --work $W --target web
bash $D observe summary --work $W --target web --from reconnect --to done
bash $D observe stop --work $W --target web
bash $D observe text --work $W --target web --sel @wallet/account-details --sel 'h1'   # the visible text, once
```

The summary counts, for the window between the marks (without `--from`, from the observer's start):

- **actions**: Redux action types, from `suite.actions` in builds whose automation tools have it (v2); older builds
  say so and record none;
- **state changes** of each `--sample` path (its size, never its value);
- **backend calls at the mock**, by method, on both targets (`suite-env backend mock`);
- **websocket requests** by method with `--ws`, on web only: desktop's backends run in Electron's main process;
- **console errors**, with addresses and ids redacted;
- **text**: the last `observe text` read of each selector (a Suite test id such as `@wallet/account-details`, or CSS), long tokens and
  decimal numbers redacted. Pick elements with the app's own text (labels, headings), not addresses, amounts or user
  labels.

A reload of the page (Settings' resets, an MCP `navigate_page`) is noted, and actions are read from the new page's
log from then on. Observe both sides the same way (same state, same steps, same marks) and compare the summaries. Counts on real
backends move with every new block: count on the mock.

## Checking reactivity and coverage honestly

When driving the app to verify changes that can cause stale state, missed re-renders, or broken memoization (React
Compiler, hooks, selectors, providers, Redux), loading a screen once is not enough: exercise **repeated state
transitions** (toggle switches/discreet mode on and off, change chart ranges/tabs/themes/locales/accounts, edit and
resubmit forms) and verify the UI reflects every transition. Follow
[references/shared/testing-scope.md](references/shared/testing-scope.md): map the full affected runtime surface (not
only diffed files), ask up front if scope is wide or unclear, and separate runtime-tested areas from untested ones in
your report.
