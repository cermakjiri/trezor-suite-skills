#!/usr/bin/env bash
# Production Suite desktop app for a hands-on check over the chrome-devtools-electron MCP (CDP on :9222).
# Run from inside the session worktree, as ONE plain command with the sandbox OFF:
# `bash <skill>/scripts/…/desktop-e2e.sh <cmd> …` (record-changes: scripts/e2e/, perf-code-splitting: scripts/; both run
# this file in shared/e2e/). OUT is a scratch dir under
# /private/tmp/claude-<uid>/ (the session scratchpad) for logs and the Electron profile.
#
#   desktop-e2e.sh build <OUT>          waits for the machine-wide heavy-work lock (heavy-lock.sh) and KEEPS it,
#                                       empties and builds the production renderer + main into <app>/build and
#                                       <app>/dist (~2 min, run_in_background: the wait can be long)
#   desktop-e2e.sh chunk <string>       chunk files containing <string>; exit 1 when an initial chunk has it
#   desktop-e2e.sh run <OUT>            re-enters the lock this OUT holds, takes CDP port 9222 (waiting while
#                                       another session's app or open.mjs exploration has it, but only when this
#                                       OUT holds no lock yet: after a build that kept it, a busy port stops the
#                                       run and frees the lock), launches Electron with a fresh profile, refreshes
#                                       the lock while it runs and frees the lock and the port when Electron quits
#                                       (run_in_background); PERF_E2E_KEEP_PROFILE=1 keeps <OUT>/userdata from the
#                                       previous run (upgrade / migration checks across two builds)
#   desktop-e2e.sh wait <OUT>           returns once the app window is up and CDP lists the Suite page (file://…/build/
#                                       index.html, or suite://app/index.html since PR #34924); prints the
#                                       Electron/Chrome version
#   desktop-e2e.sh hide <OUT> <chunk>   failed-load check: hides build/js/<chunk> (an id like 9040 or the file name);
#                                       a file:// load of it then fails
#   desktop-e2e.sh restore <OUT>        puts every chunk `hide` took back (quit does too)
#   desktop-e2e.sh cdp <OUT>            the browser version and CDP targets with their websocket URLs (a raw CDP
#                                       client's way in when the MCP is not connected)
#   desktop-e2e.sh shot <OUT> <name>    the Suite window as <OUT>/evidence/<name>.png
#   desktop-e2e.sh record <OUT> <name> [seconds]
#                                       starts recording the Suite window in the background and returns; stops by
#                                       itself after [seconds] (default 120)
#   desktop-e2e.sh record-stop <OUT>    stops it and saves <OUT>/evidence/<name>.mp4 (Electron 44 has no mp4
#                                       recorder: frames encoded by frames2mp4.swift, compiled once per OUT)
#   desktop-e2e.sh quit <OUT>           stops a recording, restores hidden chunks, graceful quit of this run's
#                                       Electron (matched by its profile dir), frees the lock and the port
#   desktop-e2e.sh release <OUT>        frees the lock without running Electron (a failed or abandoned check)
#   (quit and release also free the emulator lease `tenv.sh device` took for this worktree, as the app's exit does)
#
# One check at a time on the machine: the lock spans build → run → the hands-on checks → quit, and bundle A/B runs
# (other skills' builds and checks) take the same lock. Never curl, mv, pgrep or kill by hand for these checks: those commands stop
# the session for an approval, the subcommands here do not. Env: CDP_PORT_KEY (the port's lease key; default
# cdp:<worktree>), PERF_E2E_WAIT_MIN, E2E_APP_MINUTES on `run` (the app quits by itself after that many minutes,
# default 90), E2E_AUTOMATION_TOOLS=1 on `run` (turns the app's automation tools on: --automation-tools),
# E2E_BRIDGE_PORT=<port> on `run` with the tools on (--bridge-port: the app's own bridge there, off tenv's 21328; a
# build without the switch, or a codesigned one, ignores it), heavy-lock.sh's variables.
set -uo pipefail

CMD="${1:-}"
ARG="${2:-}"
PORT=9222
WAIT_MIN="${PERF_E2E_WAIT_MIN:-30}"
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
# shellcheck source=../heavy-lock.sh
source "$SHARED/heavy-lock.sh"
EV_SCRIPT=desktop-e2e.sh
EV_PORT=$PORT
# Suffix of both renderer URLs: file://…/build/index.html and suite://app/index.html (PR #34924).
EV_MATCH=/index.html
# shellcheck source=evidence.sh
source "$SHARED/e2e/evidence.sh"

WT="$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null)" || { echo "FATAL: run inside the worktree" >&2; exit 2; }
# The desktop app's workspace at this revision: suite-app/ since November 2026, suite/ before (shared/worktree.ts).
# (captured first: `eval "$(…)" || exit` would never see the command fail)
LAYOUT="$(shared_node worktree layout --repo "$WT" --app desktop-app --sh)" || exit 2
eval "$LAYOUT"
# The emulator lease of this worktree's session (tenv.sh device takes it): refreshed while the app runs, freed with it.
EMU_KEY="${TENV_EMULATOR_KEY:-tenv:$WT}"
# CDP port 9222's lease (heavy-lock.sh): held by the app this script launches for its whole life.
CDP_KEY="${CDP_PORT_KEY:-cdp:$WT}"
ELECTRON="$WT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
JS="$APP/build/js"

need_out() {
  [ -n "$ARG" ] || { echo "usage: desktop-e2e.sh $CMD <OUT>" >&2; exit 2; }
  # Arguments are checked so the script can be allowlisted as a whole: OUT is only ever a scratch dir.
  case "$ARG" in
    *..*) echo "FATAL: no '..' in OUT" >&2; exit 2 ;;
    /private/tmp/claude*/?*|/tmp/claude*/?*) ;;
    *) echo "FATAL: OUT must be a scratch dir under /private/tmp/claude-<uid>/ (the session scratchpad)" >&2; exit 2 ;;
  esac
  mkdir -p "$ARG"
  OUT="$(cd "$ARG" && pwd)"
  KEY="e2e:$OUT"
}

port_busy() { curl -s -m 2 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; }
browser_version() {
  curl -s -m 3 "http://127.0.0.1:$PORT/json/version" |
    node -e 'let s="";process.stdin.on("data",d=>(s+=d)).on("end",()=>{try{console.log(JSON.parse(s).Browser)}catch{console.log("unknown")}})'
}

# shellcheck disable=SC2329 # run by app_locks_take's trap when `run` ends
run_cleanup() { restore_hidden >/dev/null; sweep_orphans; }

# Electron's crashpad handler runs in a process group of its own under launchd, and Suite's trezor-bluetooth outlives
# an Electron that dies without a graceful quit (an ended process group, a crash). Once this OUT's Electron is gone,
# end the handler of its profile and the clone's trezor-bluetooth processes that launchd adopted (ppid 1): a running
# app of the same clone keeps its own, whose parent is its Electron.
sweep_orphans() {
  local pids
  pgrep -f -- "--user-data-dir=$OUT/userdata" >/dev/null 2>&1 && return 0
  pids="$(pgrep -f -- "--database=$OUT/userdata/Crashpad" 2>/dev/null)
$(ps -axo pid=,ppid=,command= | awk -v p="$APP/build/static/bin/bluetooth/" '$2 == 1 && index($3, p) == 1 { print $1 }')"
  pids="$(printf '%s\n' "$pids" | grep -E '^[0-9]+$')"
  [ -n "$pids" ] || return 0
  # shellcheck disable=SC2086 # one pid per word
  kill -TERM $pids 2>/dev/null
  echo "ended $(printf '%s\n' "$pids" | grep -c .) leftover app process(es) (crashpad handler, trezor-bluetooth)"
}

restore_hidden() {
  local f n=0
  if [ -f "$OUT/hidden.list" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [ -f "$JS/$f.hidden" ]; then
        mv "$JS/$f.hidden" "$JS/$f" && n=$((n + 1)) && echo "restored build/js/$f"
      fi
    done < "$OUT/hidden.list"
    rm -f "$OUT/hidden.list"
  fi
  # A chunk hidden by hand (runs from before `hide` existed) comes back too.
  for f in "$JS"/*.js.hidden; do
    [ -e "$f" ] || continue
    f="$(basename "$f" .hidden)"
    mv "$JS/$f.hidden" "$JS/$f" && n=$((n + 1)) && echo "restored build/js/$f (hidden by hand)"
  done
  [ "$n" -gt 0 ] || echo "nothing was hidden"
}

case "$CMD" in
  build)
    need_out
    heavy_acquire "$KEY" "desktop check in $WT"
    # Keep the hold fresh while the build runs (a slow build must not look abandoned).
    heavy_keepalive "$KEY"
    # .nvmrc pins Node 24; the shell default may be newer.
    shared_build_node "$WT"
    echo "node $(node -v), app $APP_PKG"
    # Start from empty output: webpack never rewrites an existing content-hashed file, so a chunk an interrupted
    # build left truncated (a 0-byte 6434.<hash>.js on 2026-11-06) survives every later build and fails to load.
    rm -rf "$APP/build" "$APP/dist"
    for target in build:ui build:app; do
      start=$(date +%s)
      # SENTRY_AUTH_TOKEN='' keeps the Sentry plugin from uploading source maps (set, not unset: .env.local refills).
      if ! (cd "$WT" && SENTRY_AUTH_TOKEN='' yarn workspace "$APP_PKG" "$target" > "$OUT/$target.log" 2>&1); then
        echo "FATAL: $target failed, see $OUT/$target.log" >&2
        tail -20 "$OUT/$target.log" >&2
        heavy_keepalive_stop
        heavy_release "$KEY"
        exit 1
      fi
      echo "$target ok in $(( $(date +%s) - start ))s"
    done
    heavy_keepalive_stop
    ls "$APP/build/index.html" "$APP/dist" >/dev/null || { heavy_release "$KEY"; exit 1; }
    echo "[lock] still held: run the check now, it is freed when Electron quits (or: desktop-e2e.sh release $OUT)"
    ;;

  chunk)
    [ -n "$ARG" ] || { echo "usage: desktop-e2e.sh chunk <string only the library ships>" >&2; exit 2; }
    cd "$JS" || { echo "FATAL: no $JS, run build first" >&2; exit 2; }
    matches="$(grep -l -F -- "$ARG" ./*.js 2>/dev/null | sed 's|^\./||')"
    [ -n "$matches" ] || { echo "no chunk contains the string"; exit 1; }
    echo "chunks containing it (id.hash.js):"
    printf '  %s\n' $matches
    # Desktop's initial chunks: the react/vendors/components cacheGroups plus main.
    boot="$(printf '%s\n' $matches | grep -E '^(main|vendors|react|components)\.' || true)"
    if [ -n "$boot" ]; then
      echo "IN BOOT SET: $boot"
      exit 1
    fi
    echo "boot chunks containing it: none"
    ;;

  run)
    need_out
    [ -x "$ELECTRON" ] || { echo "FATAL: no Electron binary at $ELECTRON" >&2; exit 2; }
    [ -f "$APP/build/index.html" ] && [ -d "$APP/dist" ] || { echo "FATAL: build first" >&2; exit 2; }
    # `wait` trusts this log: the previous run's must be gone before anything here can wait, or another app on
    # :9222 would read as this one.
    rm -f "$OUT/electron.log"
    # The machine, then CDP port 9222, kept fresh however long the check takes and freed when Electron quits
    # (heavy-lock.sh). Another session's app or exploration on :9222 is waited for only while this run holds nothing;
    # after a build that kept the heavy-work lock (or inside rc.sh run) a busy port stops the run instead of holding
    # the lock idle.
    app_locks_take "$KEY" "desktop check in $WT" "$EMU_KEY" "$CDP_KEY" run_cleanup
    if port_busy; then
      # Someone else's Chrome or Electron (often the user's dev app) holds the port outside these locks.
      echo "FATAL: :$PORT already answers and no session of these skills holds it (the user's dev app?); ask the user to free it" >&2
      exit 3
    fi
    FRESH=(--remove-user-data-on-start)
    if [ "${PERF_E2E_KEEP_PROFILE:-}" = 1 ]; then FRESH=(); echo "keeping the profile from the previous run"; fi
    TOOLS=()
    if [ "${E2E_AUTOMATION_TOOLS:-}" = 1 ]; then TOOLS=(--automation-tools); echo "automation tools on (--automation-tools)"; fi
    if [ -n "${E2E_BRIDGE_PORT:-}" ] && [ ${#TOOLS[@]} -gt 0 ]; then
      TOOLS+=("--bridge-port=$E2E_BRIDGE_PORT")
      echo "the app's own bridge on :$E2E_BRIDGE_PORT (--bridge-port)"
    fi
    app_watchdog "$OUT" "$0"
    echo "launching $APP (profile $OUT/userdata)"
    # ${FRESH[@]+…}: macOS bash 3.2 treats an empty array as unbound under `set -u`.
    cd "$APP" && "$ELECTRON" . ${FRESH[@]+"${FRESH[@]}"} ${TOOLS[@]+"${TOOLS[@]}"} \
      --use-mock-keychain \
      --remote-debugging-port=$PORT \
      --expose-store \
      --user-data-dir="$OUT/userdata" \
      --width=1440 --height=900 \
      --disable-backgrounding-occluded-windows \
      --log-level=debug \
      '--host-resolver-rules=MAP *.sentry.io ~NOTFOUND' \
      > "$OUT/electron.log" 2>&1
    echo "electron exited with $?"
    sweep_orphans
    ;;

  wait)
    need_out
    deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
    until grep -q "Main window initialized" "$OUT/electron.log" 2>/dev/null; do
      [ "$(date +%s)" -lt "$deadline" ] || { echo "TIMEOUT: no window after $WAIT_MIN min; lock: $(heavy_owner)" >&2; exit 1; }
      sleep 2
    done
    # Attaching before the first load finishes binds the MCP to a renderer that navigation discards.
    sleep 2
    page=""
    for _ in $(seq 1 30); do
      page="$(curl -s -m 2 "http://127.0.0.1:$PORT/json/list" | node -e '
        let s = ""; process.stdin.on("data", d => (s += d)).on("end", () => {
          try {
            const p = JSON.parse(s).find(t => t.type === "page" &&
              (t.url.endsWith("/build/index.html") || t.url === "suite://app/index.html"));
            if (p) console.log(p.url);
          } catch {}
        });')"
      [ -n "$page" ] && break
      sleep 1
    done
    [ -n "$page" ] || { echo "FATAL: CDP lists no Suite page" >&2; exit 1; }
    echo "READY $page ($(browser_version))"
    ;;

  hide)
    need_out
    CH="${3:-}"
    [[ "$CH" =~ ^[A-Za-z0-9_-]+(\.[0-9a-f]+)?(\.js)?$ ]] || { echo "usage: desktop-e2e.sh hide <OUT> <chunk id or file name, e.g. 9040>" >&2; exit 2; }
    [ -d "$JS" ] || { echo "FATAL: no $JS, run build first" >&2; exit 2; }
    CH="${CH%.js}"
    files="$(cd "$JS" && ls 2>/dev/null | grep -E "^${CH//./\\.}(\.[0-9a-f]+)?\.js$")"
    [ "$(printf '%s\n' "$files" | grep -c .)" = 1 ] || { echo "FATAL: need exactly one build/js file for '$CH', found: ${files:-none}" >&2; exit 1; }
    mv "$JS/$files" "$JS/$files.hidden" || exit 1
    echo "$files" >> "$OUT/hidden.list"
    echo "hid build/js/$files (a file:// load of it now fails); restore with: desktop-e2e.sh restore $OUT"
    ;;

  restore)
    need_out
    restore_hidden
    ;;

  cdp)
    need_out
    echo "browser: $(browser_version)"
    curl -s -m 3 "http://127.0.0.1:$PORT/json/list" |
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
    # A recording still running would lose its last frames when Electron quits.
    [ ! -f "$OUT/recording" ] || ev_record_stop
    restore_hidden
    pids="$(pgrep -f -- "--user-data-dir=$OUT/userdata" 2>/dev/null)"
    # pgrep exits 3 when it cannot list processes (the sandbox); never take that for "not running".
    [ $? -le 1 ] || { echo "FATAL: pgrep cannot list processes; run quit with the sandbox off" >&2; exit 2; }
    pid="$(printf '%s\n' "$pids" | head -1)"
    if [ -z "$pid" ]; then
      echo "not running"
      sweep_orphans
      cdp_release "$CDP_KEY" >/dev/null
      emulator_release "$EMU_KEY" >/dev/null
      heavy_release "$KEY"
      exit 0
    fi
    kill -TERM "$pid"
    for _ in $(seq 1 15); do
      pgrep -f -- "--user-data-dir=$OUT/userdata" >/dev/null || break
      sleep 1
    done
    if pgrep -f -- "--user-data-dir=$OUT/userdata" >/dev/null; then
      echo "still running after 15 s (pid $pid); the lock stays held" >&2
      exit 1
    fi
    grep -q "Stopping (app quit)" "$OUT/electron.log" && echo "quit gracefully" || echo "quit (no graceful-stop line in the log)"
    sweep_orphans
    # `run` frees the lock as Electron exits; free it here too in case `run` is gone.
    for _ in $(seq 1 10); do heavy_holds "$KEY" || break; sleep 1; done
    cdp_release "$CDP_KEY" >/dev/null
    emulator_release "$EMU_KEY" >/dev/null
    heavy_release "$KEY"
    ;;

  release)
    need_out
    sweep_orphans
    cdp_release "$CDP_KEY"
    emulator_release "$EMU_KEY"
    if heavy_holds "$KEY"; then heavy_release "$KEY"; else echo "this run does not hold the lock (holder: $(heavy_owner))"; fi
    ;;

  *)
    sed -n '2,/^set -uo/p' "$0" | sed '$d'
    exit 2
    ;;
# `exit` on the line bash reads with `esac`: bash never reads this file again once the case runs, so an edit to it
# cannot feed stray bytes to a run that is still going (other sessions run this script while it is being improved).
esac; exit $?
