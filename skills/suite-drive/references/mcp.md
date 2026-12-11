# The MCPs on a Suite build

| MCP                        | Attaches to                          | Good for                                                                                                                                                          |
| -------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chrome-devtools-electron` | whatever listens on `127.0.0.1:9222` | the `suite.*` tools (`list_3p_developer_tools`, `execute_3p_developer_tool`), `take_snapshot`, `click`, `evaluate_script`, console and network lists, screenshots |
| `playwright`               | the same port over CDP               | `browser_snapshot` with refs, trusted clicks and typing, `browser_run_code_unsafe` for a few steps in a row                                                       |
| `chrome-devtools`          | a Chrome of its own                  | a deployed preview; it cannot reach the local bridge, so no device                                                                                                |
| `trezor-user-env`          | the tenv container                   | emulator buttons, its screen (`emulator_get_debug_state`), bridge start and stop                                                                                  |

`chrome-devtools-electron` needs `--categoryExperimentalThirdParty=true` in its MCP configuration to list the page's
tools. Without it `list_3p_developer_tools` is missing; the tools still work through
`evaluate_script` and `window.__dtmcp.executeTool(name, params)`.

## Facts that cost time when unknown

- **Page ids change** when the app restarts (a new launch, the 90-minute cap): `list_pages` again. The Playwright MCP
  fails one call with "Target page, context or browser has been closed" and reconnects on the next.
- **The tools load a moment after the page**: a `suite.*` call right after a navigation may find no group; ask again.
- **`suite.seed` wants a fresh profile**: some slices merge into what is there. suite-states launches a fresh app for
  every state.
- **A device prompt in Suite** ("Confirm on Trezor") waits for the emulator: press yes through the `trezor-user-env`
  MCP, after reading the screen to be sure which prompt it is.
- **Files the MCPs write** (screenshots, traces) must be inside the session's working directory.
- **Two sessions cannot share :9222**: suite-env holds the port for its app; another session's launch waits. Quit the
  app when the exploration is over.
- **The debugger tax**: with a DevTools client attached, the page runs slower, and unevenly between two builds. Never
  take a timing from it.
