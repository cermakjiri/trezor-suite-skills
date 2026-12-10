# Web and desktop e2e checks: snippets and traps

The sections below were written for the desktop app; everything in "Driving it" applies to the web check too
(same MCP on CDP :9222, same snippets and test ids). Section 7 lists what differs on web.

First run: PR #34559 (react-select), 2026-11-06. A production desktop build is the realistic target: the
renderer loads from `file://`, chunks load as in a release, and the CSP is the release one
(`script-src 'self'`, `style-src 'self' 'nonce-<per launch>'`). A dev build serves from `localhost:8000`
instead and proves less.

## Driving it

All tools are `mcp__chrome-devtools-electron__*`; load them with ToolSearch first. Call `list_pages` after
every launch: page ids renumber when Electron restarts. If the MCP did not connect in your session (PR #34588),
a raw CDP client works: Node 24's global `WebSocket` to the page's `webSocketDebuggerUrl`, which
`desktop-e2e.sh cdp <OUT>` / `web-e2e.sh cdp <OUTW>` print (never curl :9222 by hand: it prompts),
`Runtime.evaluate` / `Input.dispatchMouseEvent` / `Page.captureScreenshot`. Name it in the Test results' Tools
line.

### 1. Instrument (once per page load, before the feature renders)

```js
() => {
    const key = Object.keys(window).find(k => k.startsWith('webpackChunk'));
    // Resource timing lists no file:// scripts; webpack's chunk registry is the record of what loaded.
    window.__loadedChunkIds = () => (window[key] || []).flatMap(entry => entry[0]);
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', e =>
        window.__csp.push({ directive: e.violatedDirective, blocked: e.blockedURI, line: e.lineNumber }),
    );
    window.__errors = [];
    window.addEventListener('error', e => window.__errors.push(String(e.message || e.target?.src)), true);
    window.addEventListener('unhandledrejection', e => window.__errors.push(`rejection: ${e.reason?.message ?? e.reason}`));
    return { chunkGlobal: key, loaded: window.__loadedChunkIds() };
}
```

Chunk ids are numbers: `9040.6c9693f1.js` is id 9040. `desktop-e2e.sh chunk '<string>'` names the files.

### 2. Consent screen and readiness

A fresh profile opens on the analytics consent screen. Click `[data-testid="@analytics/toggle-switch"]`
(the `button`; the inner `input[role=switch]` is 1×1), check it reads off, then
`[data-testid="@analytics/continue-button"]`. Ready means
`store.getState().suite.lifecycle.status === 'ready'` and no `[data-testid="@suite/loading"]`; poll it
inside one `evaluate_script` with `await new Promise(r => setTimeout(r, 250))` steps.

### 3. Navigate and interact

- Sidebar: `@suite/menu/settings`, `@suite/menu/<route name>` (dashboard is `@suite/menu/suite-index`).
  Click the element itself, or its closest `button` when the test id sits on a wrapper.
- Prefer real clicks (`take_snapshot` → `click uid`) for the feature under test; `evaluate_script` clicks
  skip pointer events some components rely on.
- Read outcomes from the store (`--expose-store` puts it on `window.store`): `router.route.name`,
  `suiteSettings.theme.variant`, … Slice actions are `<slice>/<reducer>`.
- Waiting for a lazy part: poll for its real content (for a `Select`, `[data-testid="<id>/input"]`),
  and keep a `MutationObserver` timeline when the fallback-then-content order matters.

### 4. Failed chunk load

`desktop-e2e.sh hide <OUT> <id>` (web: `web-e2e.sh hide <OUTW> <id>`) renames `build/js/<id>.<hash>.js` to
`….hidden` and remembers it. `navigate_page type=reload`, re-instrument, open the feature. Expect the step-2
error contract (a disabled control, an error result), never the app-wide error screen. Then
`desktop-e2e.sh restore <OUT>`, leave the feature and re-enter: it must load (a `React.lazy` rejection is
cached, so this proves the retry path). `quit` (and Chrome or Electron exiting) restores a forgotten file.

### 5. Evidence

Files to hand back come from the scripts: `shot <OUT> <name>` and `record <OUT> <name>` … `record-stop <OUT>`
on `web-e2e.sh` / `desktop-e2e.sh` write `<OUT>/evidence/<name>.png` / `.mp4` over a CDP connection of their
own beside the MCP (`evidence.sh`, `cdp-evidence.mjs` in the suite-skills repo's `shared/e2e/`). `record` returns at once and records in the
background until `record-stop` (`quit` stops it too).

- **Web** records with Chrome's own mp4 recorder (`Page.startScreenRecording`, Chrome 157).
- **Desktop:** Electron 44 (Chromium 152) has no such method, so the recorder streams JPEG frames
  (`Page.startScreencast`, at most 15 per second, each held until the next) and `frames2mp4.swift` encodes them
  with AVFoundation, since this Mac has no ffmpeg. It compiles once per OUT (~20 s) and needs the sandbox off,
  as the scripts always run.
- **The window must paint:** macOS stops rendering a window covered by others, and the first desktop test clip
  froze on its third frame (2026-11-10). Both launches pass `--disable-backgrounding-occluded-windows` against
  that; a clip with only a few frames still means the page did not repaint.
- The MCP's `take_screenshot` without `filePath` is for your own look. With `filePath` (and `screencast_start`)
  it writes only inside the workspace root: the scratchpad is refused, and a relative path resolves against the
  main checkout. Moving files out of the build output by hand prompts; use the subcommands instead.
- GitHub takes videos up to 10 MB and has no attachment API, so the clips and screenshots reach the PR only when
  the user drags them in; the skill sends them with `SendUserFile`.

### 6. Emulated Trezor (trezor-user-env)

`scripts/tenv.sh` runs the machine's one trezor-user-env container, `suite-tenv`, which the other suite skills
start and reuse too (the image `docker/docker-compose.suite-ci-e2e.yml` pins when it is pulled, else the newest
local one with a warning; `tenv.sh up --pull` fetches the pin, ~5.5 GB), with ports published, because macOS has
no host networking: 21328 bridge, 9001 websocket API, 9002 dashboard, 9003 the `trezor-emulator` MCP, 6080 the
dashboard's emulator view, and the regtest ports. All of it needs the sandbox off. First proven on PR #34556
(pako, Safe 3).

- **Order:** device up and `bridge-start` BEFORE `desktop-e2e.sh run`. The desktop main process starts its own
  bridge on 21328 only when nothing answers there; launched first, it owns the port and never sees tenv.
- **MCP or websocket:** the `trezor-emulator` MCP is in the user's settings and connects only when the
  container was up as the session started; nothing in the session can reconnect it (the user can, `/mcp`).
  `tenv.sh device [MODEL] [VERSION]` sends the same commands in one plain call and ends with the devices the
  bridge lists; `tenv.sh yes` / `no` / `shot <file.png>` / `device-off` cover the rest, and `tenv.sh ws '<json>'`
  anything else (`emulator-start`, `emulator-setup`, `bridge-start`, `emulator-get-screenshot`, …); each reply
  echoes the command's `id`.
- **Firmware versions:** tenv lists them newest first, `2-main` ahead of the releases; `2-latest` starts the
  newest release (T3T1 2.13.0 in the 2026-11 image). `tenv.sh firmwares <MODEL>` lists them. Until 2026-11-07
  the scripts printed the last entry of that list (T3T1 2.8.10) as if it were the latest.
- **Seed and model:** the all-all test seed (`all all … all`, 12 words) has history on real backends, so
  discovery finds accounts; it needs no regtest. Start the model the feature targets: `T3B1` for Safe 3
  homescreens, `T1B1` (firmware `1-latest`) for Trezor One paths, otherwise `T3T1`.
- **Device screen:** `emulator-get-screenshot` works only when the emulator was started with
  `save_screenshots: true` (`tenv.sh device` does); the reply is a base64 PNG of the framebuffer, so an
  outcome on the device (a homescreen, an address) can be compared pixel by pixel with the source.
- **Confirmations:** every on-device prompt (change homescreen, show address, sign) waits for
  `emulator-press-yes`. Stop before broadcasting anything.
- **Expected noise:** emulator firmware fails Suite's firmware hash check, so a "device may be compromised"
  banner or card appears; it is unrelated to the change and Settings still works.
- **Sharing:** a dispatcher keeps one container for the whole batch. Start the emulator only while you hold the
  heavy-work lock and stop it (`tenv.sh device-off`) when you quit, so the next session finds a clean slate.
  A container left running after the batch captures the next desktop app's 21328: `tenv.sh down` at the end.

### 7. Web app (`scripts/web-e2e.sh`)

First run 2026-11-07 on PR #34552 (dropbox, `bb2c8fee6f`): Chrome 157, emulated Safe 5 (T3T1 2.13.0) through
tenv's bridge, BTC discovery against real backends.

- **Why not the `chrome-devtools` MCP's own browser:** it launches Chrome with one persistent profile
  (`~/.cache/chrome-devtools-mcp/…`) that stays open for the life of the session's MCP server, so the next
  session cannot start it and state leaks between runs. `web-e2e.sh serve` starts a fresh-profile Chrome on CDP
  :9222 instead and the same chrome-devtools MCP attaches there (`chrome-devtools-electron`, `--browserUrl`).
- **`window.store`:** web exposes it (and `window.TrezorConnect`) only when `window.Playwright` is true before the
  app mounts (`suite-app/web-app/src/support/usePlaywright.ts`). Pass
  `initScript: "window.Playwright = true; <the instrument snippet>"` to `navigate_page`, on the first navigation
  AND on every reload: the MCP removes the script after that one navigation.
- **Origin:** keep the page on `http://localhost:8000`. The bridge admits `localhost` and `trezor.io` origins
  only, and vite preview binds `localhost`, which is `::1` only on macOS (`curl 127.0.0.1:8000` gets nothing).
  The production headers (`upgrade-insecure-requests`, CSP) do not block the bridge: BridgeTransport 3.3.0
  connected.
- **Fresh profile, in order:** consent (as in section 2) → `suiteSettings/toggleDeviceAuthenticityCheck` and
  `suiteSettings/toggleFirmwareHashCheck` with payload `false` → `@device-compromised/dismiss-button` → click the
  text "Yes, I've used this Trezor before." → `@onboarding/complete-onboarding` → no network is enabled on web,
  so dispatch `{ type: '@wallet-settings/change-networks', payload: { enabledNetworks: ['btc'],
  supportedNetworks: ['btc'] } }` (add the networks the feature needs). Discovery of all-all BTC took ~2 s.
- **Long waits:** an `evaluate_script` that polls for minutes dies with `Runtime.callFunctionOn timed out`;
  poll ≤ 60 s per call and call again.
- **Failed load:** a hidden chunk is not a 404 here: vite preview's SPA fallback answers `index.html` with 200
  `text/html`, and `x-content-type-options: nosniff` makes Chrome refuse it as a script, so webpack still
  rejects the chunk load (the error listener records the chunk URL). Restore the file before `quit`.
- **Nothing leaves the machine:** Chrome runs with `--host-resolver-rules=MAP *.sentry.io ~NOTFOUND`, which also
  stops the CSP reports the production headers address to Sentry.
- **Pre-existing noise:** `script-src` `eval` violations at boot (one per load in that run), as on desktop.
- **Known gap:** the repo's preview headers lack production's `'unsafe-eval'`, so WebAssembly compiles (Cardano
  send fees) fail in this check but not on suite.trezor.io; never report that as a regression.

## Traps seen in the first run

- **UI language follows macOS.** The app came up in Czech. Match test ids, not visible text.
- **A non-searchable react-select's combobox input is 0 px wide** (`inputMode: none`). `click` on the
  `combobox` uid times out ("did not become interactive"); click the visible value text instead.
- **Scrolled settings put controls under the sticky header.** A click there hits the header and nothing
  opens. `el.scrollIntoView({ block: 'center' })` first; `document.elementFromPoint` at the control's
  centre should return the control.
- **Snapshot uids go stale** after a re-render (theme switch, navigation). Take a fresh snapshot.
- **Pre-existing noise with no device and offline APIs:** `ERR_CONNECTION_REFUSED` (Bridge probes),
  `ERR_BLOCKED_BY_CLIENT`, two `script-src` `eval` violations at boot, and inline-style CSP violations from
  lottie-react's `<style>` (`@layer lottie-react`, once per load) and the `<style>` inside the
  `@connect-device-prompt` SVG illustration (each dashboard visit). Attribute any other violation: list
  `document.querySelectorAll('style')` whose `.nonce !== window.cspNonce`, with their parent and text.
  A `MutationObserver` only sees the top node of an inserted subtree, so a `<style>` nested in an SVG
  slips past it; query the DOM instead.
- **Device surfaces** (send, signing, account pages, device settings, labeling) are exercised with the
  emulated Trezor (section 6), not skipped. Only what an emulator cannot do (a physical USB or Bluetooth
  path) stays unverified.
- Electron, Chrome, the preview server, `pgrep` and anything on localhost need the sandbox off; the scripts run
  them, called as one plain command with the sandbox off (SKILL.md ground rules), which never prompts.
- **Keychain prompt freezes the app (Suite Sync, PR #34593).** The first `safeStorage` write (Suite Sync
  saves the delegated identity key right after `EvoluGetDelegatedIdentityKey`) opens a macOS Keychain
  password dialog (`SecurityAgent`) that blocks Electron's main process: CDP stops answering
  (`Runtime.evaluate timed out`, `curl :9222` hangs) and nothing logs. Only the user can answer it, so
  `run` passes `--use-mock-keychain`. Seen: `pgrep -fl SecurityAgent` started the second the key arrived.
- **Turning on Suite Sync with a device:** Evolu needs firmware ≥ 2.11.0; `tenv.sh device T3T1` starts the
  2.13.0 release, which has it (the "2.8.10" an earlier run read was the list-order bug above). A fresh profile then
  needs: `@device-compromised/dismiss-button`, tick "Yes, I've used this Trezor before." (click its text) +
  `@onboarding/complete-onboarding`, dispatch `suiteSettings/toggleDeviceAuthenticityCheck` and
  `suiteSettings/toggleFirmwareHashCheck` (payload false, what suite/e2e does), enable a network in the
  `@exception/discovery-empty/brand-button` modal (real click on the switch, then "Potvrdit"), then
  Settings → Labeling select (click the value text) → "Suite Sync", and press yes on the device.
- **Rewriting a script other sessions are running:** bash parses the whole `case` block before executing
  it and then reads on from its byte offset, so an in-place edit that changes the file's length made every
  running instance read stray bytes after `esac` (syntax error, exit 2 after a successful step). Since
  2026-11-07 the scripts end with `esac; exit $?` on one line, so bash never reads them again once the case
  runs and Edit/Write in place is safe. Keep that last line when you edit one.
