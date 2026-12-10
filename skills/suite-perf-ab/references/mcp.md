# Exploring a build with the MCPs

Three MCP servers are configured for this repo; none of them measures. They find selectors,
prototype scenario code against a live build, take traces and heap snapshots for attribution, and
drive device prompts. Timing comes from `run.mjs` / `plan.mjs` only.

| MCP                                                                                                                         | Attaches to                                 | Use it for                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playwright` (`playwright mcp --cdp-endpoint=http://127.0.0.1:9222`)                                                        | whatever listens on :9222                   | `browser_snapshot` (roles, testids, refs), `browser_click`/`type` (trusted input), `browser_evaluate` / `browser_run_code_unsafe` to run `window.__A.phases.x({ n: 0 })` against the live app                                                |
| `chrome-devtools-electron` (`chrome-devtools-mcp --browserUrl http://127.0.0.1:9222 --categoryExperimentalThirdParty=true`) | whatever listens on :9222 — web or Electron | `evaluate_script`, `performance_start_trace` / `stop_trace` (+ insights), `take_heapsnapshot`, `list_console_messages` (preserved over 3 navigations), `list_3p_developer_tools` / `execute_3p_developer_tool` (the page's own tools, below) |
| `chrome-devtools`                                                                                                           | its own Chrome                              | quick looks at deployed previews; never for timing                                                                                                                                                                                           |
| `trezor-emulator` (SSE :9003)                                                                                               | trezor-user-env                             | emulator screen, yes/no/swipe (references/emulator.md)                                                                                                                                                                                       |

## The session

```bash
node <skill>/rig/open.mjs --run=<id> --side=B [--target=desktop] [--minutes=90]   # sandbox off, run_in_background
```

It launches the side exactly like a timing session (same build, seed, mocks, route), with CDP on
`127.0.0.1:9222`, which it holds (the `cdp` lease) until it closes: while another session's app or
exploration has the port it waits, since the MCPs as configured attach to 9222 only. Then it prints `READY`, writes `<run>/open-<side>.json` (pid, port, URL) and stays up
until killed (`kill -TERM <pid from open-<side>.json>`), the minutes pass, or the window closes. It
registers as a user of the clone it serves (no other run can rebuild it underneath), holds the
emulator while open with `device: emulator`, and never takes the machine slot: its CPU is load to
another run's timing session, which the performance-core gate waits out or discards. In the page:
`window.__H` (store, connect, findThunk, goto, runPhase, probes) and `window.__A` (the scenario).
Web uses a persistent Chromium profile (`profiles/<run>-web-<side>`) — the browser's default
context, the only one CDP clients see. On desktop the window loads before the init script can be registered on a fixed port, so the
probes are injected after boot (no React commit counts in that session).

## Page-provided tools (`devtoolstooldiscovery`)

With `--categoryExperimentalThirdParty=true`, the DevTools MCP asks the page for tools: it
dispatches a `devtoolstooldiscovery` event on `window` and lists whatever the page's listener
passes to `event.respondWith(toolGroup)`. A Suite that ships the automation tools
(references/discovery.md; the Suite-side plan is `plans/suite-devtools-discovery.md`) answers with
group `suite`: `suite.ready`, `suite.goto`, `suite.thunk`, `suite.seed`, `suite.state`,
`suite.testIds`, `suite.find` … The gate is the one the rig already sets: `window.Playwright`
on web (the init script), `--expose-store` on desktop; an ungated page has no listener and
`list_3p_developer_tools` says so.

- `list_3p_developer_tools` prints every tool with its JSON schema; `execute_3p_developer_tool`
  validates the arguments and runs one. A tool that returns an element (`suite.find`) gives a uid
  that `click` accepts — trusted input, so Event Timing sees it.
- Results that must stay live (`suite.services` → the TrezorConnect object to mock a method on):
  `evaluate_script` with `window.__dtmcp.executeTool(name, params)`.
- The same tools serve the rig without the MCP: `window.__H.tool(name, args)` in a scenario,
  and `goto`, `thunk`, `suiteReady`, `connect` prefer them on their own. Prototype a phase in
  the open session with the MCP, keep the `__H.tool` calls in page.js.
- A page tool is still page code: a trace or a timing through the MCP stays off-limits.

## Facts that cost time when unknown

- **The debugger tax.** Once the DevTools MCP attaches, the page runs with the V8 Debugger domain
  on: a 10k-element spread loop takes ~650 ms instead of ~26 ms (slice is unaffected). Any number
  from that page is taxed, asymmetrically — the side that spreads more pays more. The env canary
  (`__H.env().canary`) shows it: spread/slice ≈ 1 normal, ≈ 25 attached.
- **Attach is lazy and survives restarts with new ids.** Start `open.mjs` first, then call the MCP.
  After the browser restarts, the DevTools MCP says page ids changed (call `list_pages` again);
  the Playwright MCP fails one call with "Target page, context or browser has been closed" and
  reconnects on the next.
- **Files only inside the session's working directory.** `performance_stop_trace` / snapshot
  `filePath` outside it is refused ("not within any of the configured workspace roots"). Save to
  `<cwd>/.perf-ab/…` (git-ignored) and move it into the run folder (`<run>/traces/`) right away.
- **One driver at a time.** Both MCPs can attach together; let only one of them click.
- **Traces**: `performance_start_trace` with `reload: false, autoStop: false`, run one iteration
  through `evaluate_script` (`__H.runPhase('load', { i: 0, n: 7, rate: 1 })`), stop with a
  `filePath`, then `node <skill>/scripts/analyze-trace.mjs <trace.json.gz>` for the category split.
  A trace is a supplement with n = 1, never a headline number (tracing overhead scales with
  commits and lands unevenly).
- **Heap**: `take_heapsnapshot` on both sides after the same number of iterations, compare retained
  sizes of the suspect class; `performance.memory` alone is allocation history, not live data.
- Port 9222 is shared machine-wide: `open.mjs`, and the other skills' app launchers (`web-e2e.sh
  serve`, `desktop-e2e.sh run`, record-changes), hold its lease while their app is up, and each waits
  for the others (`preflight.mjs` and `node <suite-skills>/shared/lock.ts status` say who has it). A
  browser outside these skills on 9222 makes `open.mjs` stop and say so. `--port=auto` takes the next
  free port instead of waiting (point the MCP there).
