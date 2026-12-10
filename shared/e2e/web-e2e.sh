#!/usr/bin/env bash
# Production Suite WEB app for a hands-on check: the production build served with the repo's production security
# headers (vite preview, :8000), opened in a fresh Google Chrome whose CDP port :9222 the chrome-devtools MCP attaches to
# (the `chrome-devtools-electron` server, `--browserUrl http://127.0.0.1:9222`). Run from inside the session worktree,
# as ONE plain command with the sandbox OFF: `bash <skill>/scripts/…/web-e2e.sh <cmd> …` (record-changes: scripts/e2e/,
# perf-code-splitting: scripts/; both run this file in shared/e2e/).
# OUT is a scratch dir under /private/tmp/claude-<uid>/ (the session scratchpad) for logs and the Chrome profile.
#
#   web-e2e.sh build <OUT>          waits for the machine-wide heavy-work lock (heavy-lock.sh) and KEEPS it, empties
#                                   and builds the production web app into <app>/build (run_in_background: the wait can
#                                   be long while other sessions test)
#   web-e2e.sh chunk <string>       chunk files containing <string>; exit 1 when the entry chunk (main) has it. The rest
#                                   of the web boot set (the `app` chunk group) is checked at runtime.
#   web-e2e.sh serve <OUT>          re-enters the lock this OUT holds, takes CDP port 9222 (waiting while another
#                                   session's app or open.mjs exploration has it, but only when this OUT holds no lock
#                                   yet: after a build that kept it, a busy port stops the check and frees the lock),
#                                   serves the build on :8000 and launches Chrome with a fresh profile on about:blank;
#                                   refreshes the lock while Chrome runs, stops the server and frees the lock and the
#                                   port when Chrome quits (run_in_background)
#   web-e2e.sh wait <OUT>           returns once :8000 serves the app and CDP lists the Chrome page; prints the Chrome
#                                   version for the Test results
#   web-e2e.sh hide <OUT> <chunk>   failed-load check: hides build/js/<chunk> (an id like 9040 or the file name) and
#                                   prints what :8000 now answers for it (200 text/html = the SPA fallback, which
#                                   nosniff refuses as a script, so the chunk load fails)
#   web-e2e.sh restore <OUT>        puts every chunk `hide` took back and prints what :8000 answers again (quit does too)
#   web-e2e.sh headers <OUT> [path] the security headers :8000 sends for path (default /)
#   web-e2e.sh cdp <OUT>            the browser version and CDP targets with their websocket URLs (a raw CDP client's
#                                   way in when the MCP is not connected)
#   web-e2e.sh shot <OUT> <name>    the Suite page as <OUT>/evidence/<name>.png
#   web-e2e.sh record <OUT> <name> [seconds]
#                                   starts recording the Suite page in the background and returns (Chrome's own mp4
#                                   recorder); stops by itself after [seconds] (default 120)
#   web-e2e.sh record-stop <OUT>    stops it and saves <OUT>/evidence/<name>.mp4 (evidence.sh)
#   web-e2e.sh quit <OUT>           stops a recording, restores hidden chunks, closes this run's Chrome and preview
#                                   server, frees the lock and the port
#   web-e2e.sh release <OUT>        frees the lock without serving (a failed or abandoned check after build)
#   (quit and release also free the emulator lease `tenv.sh device` took for this worktree, as the app's exit does)
#
# Then drive it with the MCP: `navigate_page` to http://localhost:8000/ with `initScript: "window.Playwright = true"`
# (exposes window.store and window.TrezorConnect; pass it again on every reload). Sentry hosts do not resolve in this
# Chrome, so neither errors nor the CSP reports the production headers request leave the machine.
# Never curl, mv or kill by hand for these checks: those commands stop the session for an approval, the subcommands
# here do not. Env: CDP_PORT_KEY (the port's lease key; default cdp:<worktree>), PERF_WEB_CHROME (Chrome binary), PERF_WEB_PORT (default 8000; pass the same value to every
# subcommand of a run), PERF_WEB_CSP=deployed on `serve` (adds suite.trezor.io's 'unsafe-eval' to script-src, so
# WebAssembly works as in production), PERF_E2E_WAIT_MIN, heavy-lock.sh's variables.
set -uo pipefail

CMD="${1:-}"
ARG="${2:-}"
CDP_PORT=9222
# Another session's preview may hold 8000; the bridge admits any localhost port, so PERF_WEB_PORT=8001 works too.
WEB_PORT="${PERF_WEB_PORT:-8000}"
WAIT_MIN="${PERF_E2E_WAIT_MIN:-30}"
CHROME="${PERF_WEB_CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
# shellcheck source=../heavy-lock.sh
source "$SHARED/heavy-lock.sh"
EV_SCRIPT=web-e2e.sh
EV_PORT=$CDP_PORT
EV_MATCH="http://localhost:$WEB_PORT/"
# shellcheck source=evidence.sh
source "$SHARED/e2e/evidence.sh"

WT="$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null)" || { echo "FATAL: run inside the worktree" >&2; exit 2; }
# The web app's workspace at this revision: suite-app/ since November 2026, suite/ before (shared/worktree.ts).
eval "$(shared_node worktree layout --repo "$WT" --app web-app --sh)" || exit 2
# The emulator lease of this worktree's session (tenv.sh device takes it): refreshed while the app runs, freed with it.
EMU_KEY="${TENV_EMULATOR_KEY:-tenv:$WT}"
# CDP port 9222's lease (heavy-lock.sh): held by the app this script launches for its whole life.
CDP_KEY="${CDP_PORT_KEY:-cdp:$WT}"
JS="$APP/build/js"

need_out() {
  [ -n "$ARG" ] || { echo "usage: web-e2e.sh $CMD <OUT>" >&2; exit 2; }
  # Arguments are checked so the script can be allowlisted as a whole: OUT is only ever a scratch dir.
  case "$ARG" in
    *..*) echo "FATAL: no '..' in OUT" >&2; exit 2 ;;
    /private/tmp/claude*/?*|/tmp/claude*/?*) ;;
    *) echo "FATAL: OUT must be a scratch dir under /private/tmp/claude-<uid>/ (the session scratchpad)" >&2; exit 2 ;;
  esac
  mkdir -p "$ARG"
  OUT="$(cd "$ARG" && pwd)"
  KEY="web:$OUT"
}

cdp_busy() { curl -s -m 2 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; }
# vite preview binds `localhost`, which is ::1 only on macOS: probe the name, not 127.0.0.1. The page must stay on
# http://localhost too, because the Trezor bridge admits only localhost and trezor.io origins.
web_busy() { curl -s -m 2 -o /dev/null "http://localhost:$WEB_PORT/" 2>/dev/null; }
pid_alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
served() { curl -s -m 5 -o /dev/null -w '%{http_code} %{content_type}' "http://localhost:$WEB_PORT/js/$1"; }
browser_version() {
  curl -s -m 3 "http://127.0.0.1:$CDP_PORT/json/version" |
    node -e 'let s="";process.stdin.on("data",d=>(s+=d)).on("end",()=>{try{console.log(JSON.parse(s).Browser)}catch{console.log("unknown")}})'
}

stop_server() {
  if pid_alive "$OUT/preview.pid"; then
    # yarn → node vite: end the whole process group the subshell started.
    kill -TERM -- "-$(cat "$OUT/preview.pid")" 2>/dev/null || kill -TERM "$(cat "$OUT/preview.pid")" 2>/dev/null
  fi
  rm -f "$OUT/preview.pid"
}

restore_hidden() {
  local f n=0
  if [ -f "$OUT/hidden.list" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [ -f "$JS/$f.hidden" ]; then
        mv "$JS/$f.hidden" "$JS/$f" && n=$((n + 1))
        echo "restored js/$f → :$WEB_PORT answers $(served "$f")"
      fi
    done < "$OUT/hidden.list"
    rm -f "$OUT/hidden.list"
  fi
  # A chunk hidden by hand (runs from before `hide` existed) comes back too.
  for f in "$JS"/*.js.hidden; do
    [ -e "$f" ] || continue
    f="$(basename "$f" .hidden)"
    mv "$JS/$f.hidden" "$JS/$f" && n=$((n + 1))
    echo "restored js/$f (hidden by hand) → :$WEB_PORT answers $(served "$f")"
  done
  [ "$n" -gt 0 ] || echo "nothing was hidden"
}

case "$CMD" in
  build)
    need_out
    heavy_acquire "$KEY" "web check in $WT"
    # Keep the hold fresh while the build runs (a slow build must not look abandoned).
    heavy_keepalive "$KEY"
    # .nvmrc pins Node 24; the shell default may be newer.
    shared_build_node "$WT"
    echo "node $(node -v), app $APP_PKG"
    # The package's build script empties ./build itself (rimraf), so no truncated chunk of an interrupted build survives.
    start=$(date +%s)
    # SENTRY_AUTH_TOKEN='' keeps the Sentry plugin from uploading source maps (set, not unset: .env.local refills).
    if ! (cd "$WT" && SENTRY_AUTH_TOKEN='' yarn workspace "$APP_PKG" build > "$OUT/build.log" 2>&1); then
      echo "FATAL: build failed, see $OUT/build.log" >&2
      tail -20 "$OUT/build.log" >&2
      heavy_keepalive_stop
      heavy_release "$KEY"
      exit 1
    fi
    heavy_keepalive_stop
    [ -f "$APP/build/index.html" ] || { echo "FATAL: no $APP/build/index.html" >&2; heavy_release "$KEY"; exit 1; }
    echo "build ok in $(( $(date +%s) - start ))s"
    echo "[lock] still held: serve and check now, it is freed when Chrome quits (or: web-e2e.sh release $OUT)"
    ;;

  chunk)
    [ -n "$ARG" ] || { echo "usage: web-e2e.sh chunk <string only the library ships>" >&2; exit 2; }
    cd "$APP/build" || { echo "FATAL: no $APP/build, run build first" >&2; exit 2; }
    matches="$(grep -rl -F --include='*.js' -- "$ARG" . 2>/dev/null | sed 's|^\./||' | sort)"
    [ -n "$matches" ] || { echo "no chunk contains the string"; exit 1; }
    echo "files containing it:"
    printf '  %s\n' $matches
    boot="$(printf '%s\n' $matches | grep -E '(^|/)main\.' || true)"
    if [ -n "$boot" ]; then
      echo "IN THE ENTRY CHUNK: $boot"
      exit 1
    fi
    echo "entry chunk containing it: none (check the app-group chunks at runtime: none of these ids may load at boot)"
    ;;

  serve)
    need_out
    [ -x "$CHROME" ] || { echo "FATAL: no Chrome at $CHROME (set PERF_WEB_CHROME)" >&2; exit 2; }
    [ -f "$APP/build/index.html" ] || { echo "FATAL: build first" >&2; exit 2; }
    # `wait` trusts chrome.pid: a dead one from the previous serve of this OUT must not stand for this one's Chrome.
    pid_alive "$OUT/chrome.pid" || rm -f "$OUT/chrome.pid"
    # Another session's app or exploration on :9222: waited for only while this run holds nothing. After a build that
    # kept the heavy-work lock (or inside rc.sh run) a busy port stops the check below instead of holding the lock idle.
    heavy_holds "$KEY" || cdp_wait_free "$CDP_KEY"
    heavy_acquire "$KEY" "web check in $WT"
    # Refreshes only a lock directory this run holds: a `touch` would create a FILE at the path once the directory is
    # gone, and that file blocks every session's heavy work.
    heavy_keepalive "$KEY"
    if emulator_holds "$EMU_KEY"; then emulator_keepalive "$EMU_KEY"; fi
    trap 'heavy_keepalive_stop; emulator_keepalive_stop; restore_hidden >/dev/null; stop_server; heavy_release "$KEY"; emulator_release "$EMU_KEY" >/dev/null; cdp_release "$CDP_KEY" >/dev/null' EXIT INT TERM
    cdp_acquire "$CDP_KEY" "web check in $WT" --no-wait || {
      rc=$?
      # 1 is a busy port; any other code (4: a non-directory at the lock path) the lock has already explained
      [ "$rc" = 1 ] || exit "$rc"
      echo "FATAL: CDP port 9222 is held by $(cdp_owner); this check holds the heavy-work lock, so it stops instead of waiting with it (the lock is freed now): serve again once \`node <suite-skills>/shared/lock.ts status\` shows cdp free" >&2
      exit 3
    }
    # Ports held outside these locks are someone else's (often the user's dev server or Chrome): never take them over.
    if cdp_busy; then echo "FATAL: :$CDP_PORT already answers and no session of these skills holds it (the user's Chrome?); ask the user to free it" >&2; exit 3; fi
    if web_busy; then echo "FATAL: :$WEB_PORT already answers (a dev server?); ask the user to stop it" >&2; exit 3; fi
    shared_build_node "$WT"
    # BROWSER=none: the preview config sets `open: true`, which would open the user's default browser.
    PREVIEW_CONFIG=./preview.vite.config.mts
    HEADERS_NOTE="the repo's production headers"
    # PERF_WEB_CSP=deployed: suite.trezor.io sends `script-src 'self' 'unsafe-eval'` (checked 2026-11-11), the
    # repo's headers only 'self': WebAssembly (Cardano fees, Evolu's SQLite) fails under the latter.
    # PERF_WEB_CACHE=no-store: Chrome otherwise serves a chunk it has fetched once from its disk cache on every
    # later page load, so a lazy loading state could only be filmed cold once. Same headers otherwise.
    WANT_EVAL=0; [ "${PERF_WEB_CSP:-repo}" = deployed ] && WANT_EVAL=1
    WANT_NOSTORE=0; [ "${PERF_WEB_CACHE:-}" = no-store ] && WANT_NOSTORE=1
    if [ "$WANT_EVAL" = 1 ] || [ "$WANT_NOSTORE" = 1 ]; then
      PREVIEW_CONFIG="$OUT/preview.generated.config.mts"
      cat > "$PREVIEW_CONFIG" <<EOF
import { getSecurityHeaders } from '$APP/constants/webSecurityHeaders';

const headers: Record<string, string> = { ...getSecurityHeaders(), 'Document-Policy': 'js-profiling' };
if ($WANT_EVAL) {
    for (const key of Object.keys(headers)) {
        if (/^content-security-policy\$/i.test(key)) {
            headers[key] = headers[key].replace("script-src 'self'", "script-src 'self' 'unsafe-eval'");
        }
    }
}
if ($WANT_NOSTORE) {
    headers['Cache-Control'] = 'no-store';
}

export default { preview: { headers } };
EOF
      [ "$WANT_EVAL" = 1 ] && HEADERS_NOTE="$HEADERS_NOTE plus the deployed 'unsafe-eval'"
      [ "$WANT_NOSTORE" = 1 ] && HEADERS_NOTE="$HEADERS_NOTE plus Cache-Control: no-store"
    fi
    set -m
    ( cd "$APP" && BROWSER=none exec yarn vite preview -c "$PREVIEW_CONFIG" --outDir ./build --mode production \
        --port "$WEB_PORT" --strictPort > "$OUT/preview.log" 2>&1 ) &
    echo $! > "$OUT/preview.pid"
    set +m
    for _ in $(seq 1 60); do web_busy && break; sleep 1; done
    web_busy || { echo "FATAL: preview server did not come up, see $OUT/preview.log" >&2; exit 1; }
    echo "serving $APP/build on http://localhost:$WEB_PORT/ with $HEADERS_NOTE"
    rm -rf "$OUT/chrome"
    "$CHROME" \
      --user-data-dir="$OUT/chrome" \
      --remote-debugging-port=$CDP_PORT \
      --no-first-run --no-default-browser-check --disable-search-engine-choice-screen \
      --window-size=1440,900 \
      --disable-backgrounding-occluded-windows \
      '--host-resolver-rules=MAP *.sentry.io ~NOTFOUND' \
      about:blank > "$OUT/chrome.log" 2>&1 &
    echo $! > "$OUT/chrome.pid"
    echo "launched Chrome (profile $OUT/chrome)"
    wait "$(cat "$OUT/chrome.pid")"
    echo "chrome exited with $?"
    ;;

  wait)
    need_out
    deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
    until web_busy && cdp_busy && pid_alive "$OUT/chrome.pid"; do
      [ "$(date +%s)" -lt "$deadline" ] || { echo "TIMEOUT after $WAIT_MIN min; lock: $(heavy_owner)" >&2; exit 1; }
      sleep 2
    done
    # grep -q stops at the first match; fed from a pipe, curl's SIGPIPE would fail the check under pipefail
    grep -q '<div id="app"\|<script' < <(curl -s -m 5 "http://localhost:$WEB_PORT/") || { echo "FATAL: :$WEB_PORT serves no Suite page" >&2; exit 1; }
    echo "READY http://localhost:$WEB_PORT/ (CDP :$CDP_PORT, $(browser_version))"
    ;;

  hide)
    need_out
    CH="${3:-}"
    [[ "$CH" =~ ^[A-Za-z0-9_-]+(\.[0-9a-f]+)?(\.js)?$ ]] || { echo "usage: web-e2e.sh hide <OUT> <chunk id or file name, e.g. 9040>" >&2; exit 2; }
    [ -d "$JS" ] || { echo "FATAL: no $JS, run build first" >&2; exit 2; }
    CH="${CH%.js}"
    files="$(cd "$JS" && ls 2>/dev/null | grep -E "^${CH//./\\.}(\.[0-9a-f]+)?\.js$")"
    [ "$(printf '%s\n' "$files" | grep -c .)" = 1 ] || { echo "FATAL: need exactly one build/js file for '$CH', found: ${files:-none}" >&2; exit 1; }
    mv "$JS/$files" "$JS/$files.hidden" || exit 1
    echo "$files" >> "$OUT/hidden.list"
    echo "hid js/$files → :$WEB_PORT answers $(served "$files") (200 text/html is the SPA fallback; nosniff makes the chunk load fail)"
    echo "restore with: web-e2e.sh restore $OUT"
    ;;

  restore)
    need_out
    restore_hidden
    ;;

  headers)
    need_out
    P="${3:-/}"
    [[ "$P" =~ ^/[A-Za-z0-9/_.-]*$ ]] || { echo "usage: web-e2e.sh headers <OUT> [/path]" >&2; exit 2; }
    curl -s -m 5 -D - -o /dev/null "http://localhost:$WEB_PORT$P" |
      grep -i -E '^(HTTP/|content-security-policy|x-content-type-options|x-frame-options|permissions-policy|cross-origin-|referrer-policy|strict-transport-security|content-type)' |
      awk '{ gsub(/; */, ";\n    "); print }'
    ;;

  cdp)
    need_out
    echo "browser: $(browser_version)"
    curl -s -m 3 "http://127.0.0.1:$CDP_PORT/json/list" |
      node -e 'let s="";process.stdin.on("data",d=>(s+=d)).on("end",()=>{try{for(const t of JSON.parse(s))console.log(t.type,t.url.slice(0,100),t.webSocketDebuggerUrl??"")}catch{console.log("CDP :9222 does not answer")}})'
    ;;

  shot)
    need_out
    ev_shot "${3:-}"
    ;;

  record)
    need_out
    ev_record "${3:-}" "${4:-120}"
    ;;

  record-stop)
    need_out
    ev_record_stop
    ;;

  quit)
    need_out
    # A recording still running would lose its clip when Chrome closes.
    [ ! -f "$OUT/recording" ] || ev_record_stop
    restore_hidden
    if pid_alive "$OUT/chrome.pid"; then
      pid="$(cat "$OUT/chrome.pid")"
      kill -TERM "$pid"
      for _ in $(seq 1 15); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      if kill -0 "$pid" 2>/dev/null; then echo "Chrome still running after 15 s (pid $pid); the lock stays held" >&2; exit 1; fi
      echo "Chrome closed"
    else
      echo "Chrome not running"
    fi
    stop_server
    # `serve` frees the lock as Chrome exits; free it here too in case `serve` is gone.
    for _ in $(seq 1 10); do heavy_holds "$KEY" || break; sleep 1; done
    heavy_release "$KEY"
    emulator_release "$EMU_KEY" >/dev/null
    cdp_release "$CDP_KEY" >/dev/null
    web_busy && echo "WARNING: :$WEB_PORT still answers" >&2
    true
    ;;

  release)
    need_out
    if heavy_holds "$KEY"; then heavy_release "$KEY"; else echo "this run does not hold the lock (holder: $(heavy_owner))"; fi
    emulator_release "$EMU_KEY"
    cdp_release "$CDP_KEY"
    ;;

  *)
    sed -n '2,/^set -uo/p' "$0" | sed '$d'
    exit 2
    ;;
# `exit` on the line bash reads with `esac`: bash never reads this file again once the case runs, so an edit to it
# cannot feed stray bytes to a run that is still going (other sessions run this script while it is being improved).
esac; exit $?
