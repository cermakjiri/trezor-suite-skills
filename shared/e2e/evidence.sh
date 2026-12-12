# shellcheck shell=bash
# Screenshots and screen recordings of the Suite page for the app checks, saved to <OUT>/evidence/ — the
# `shot`, `record` and `record-stop` subcommands of web-e2e.sh and desktop-e2e.sh, which source this file and set OUT
# (via need_out), EV_SCRIPT (their name), EV_PORT (CDP) and EV_MATCH (a prefix or suffix of the Suite page's URL).
# The capture runs over a CDP connection of its own (cdp-evidence.ts), so it works beside the MCP and writes
# straight to the scratchpad (the MCP's take_screenshot / screencast_start only write inside the workspace root).
#
#   shot <OUT> <name>               the Suite page as <OUT>/evidence/<name>.png
#   record <OUT> <name> [seconds]   starts recording the Suite page in the background and returns; stops by itself
#                                   after [seconds] (default 120, at most 600)
#   record-stop <OUT>               stops it and writes <OUT>/evidence/<name>.mp4 (Chrome records the mp4 itself;
#                                   Electron streams frames that frames2mp4.swift encodes with AVFoundation)
EV_HERE="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ev_alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

ev_name() {
  [[ "${1:-}" =~ ^[a-z0-9][a-z0-9-]{0,47}$ ]] ||
    { echo "usage: $EV_SCRIPT $CMD <OUT> <name: a-z, 0-9 and -, e.g. send-form-loads>" >&2; exit 2; }
}

ev_shot() {
  ev_name "${1:-}"
  mkdir -p "$OUT/evidence"
  "${SHARED_NODE:-node}" "$EV_HERE/cdp-evidence.ts" shot "$EV_PORT" "$EV_MATCH" "$OUT/evidence/$1.png"
}

ev_record() {
  ev_name "${1:-}"
  local name="$1" max="${2:-120}" dir
  [[ "$max" =~ ^[0-9]+$ ]] && [ "$max" -ge 5 ] && [ "$max" -le 600 ] ||
    { echo "usage: $EV_SCRIPT record <OUT> <name> [5–600 seconds]" >&2; exit 2; }
  if [ -f "$OUT/recording" ] && ev_alive "$OUT/recording.pid"; then
    echo "FATAL: already recording '$(cat "$OUT/recording")'; $EV_SCRIPT record-stop $OUT first" >&2
    exit 1
  fi
  dir="$OUT/evidence/$name.rec"
  rm -rf "$dir"
  mkdir -p "$dir"
  echo "$name" > "$OUT/recording"
  # Detached in its own process group: it outlives this call and records until record-stop.
  set -m
  nohup "${SHARED_NODE:-node}" "$EV_HERE/cdp-evidence.ts" record "$EV_PORT" "$EV_MATCH" "$dir" "$max" > "$dir/recorder.log" 2>&1 &
  echo $! > "$OUT/recording.pid"
  disown
  set +m
  for _ in $(seq 1 50); do
    [ -f "$dir/STARTED" ] || [ -f "$dir/DONE" ] && break
    sleep 0.2
  done
  if [ ! -f "$dir/STARTED" ]; then
    echo "FATAL: the recorder did not start:" >&2
    tail -5 "$dir/recorder.log" >&2
    rm -f "$OUT/recording" "$OUT/recording.pid"
    exit 1
  fi
  echo "recording '$name' ($(cat "$dir/STARTED"), stops by itself after ${max}s): drive the flow now, then $EV_SCRIPT record-stop $OUT"
}

ev_record_stop() {
  local name dir mode secs bin mp4 size
  [ -f "$OUT/recording" ] || { echo "nothing is recording"; return 0; }
  name="$(cat "$OUT/recording")"
  dir="$OUT/evidence/$name.rec"
  touch "$dir/STOP"
  # Reading Chrome's mp4 back takes a moment; give it up to 60 s.
  for _ in $(seq 1 300); do
    [ -f "$dir/DONE" ] && break
    ev_alive "$OUT/recording.pid" || break
    sleep 0.2
  done
  rm -f "$OUT/recording" "$OUT/recording.pid"
  [ -f "$dir/DONE" ] || { echo "FATAL: the recorder ended without finishing:" >&2; tail -5 "$dir/recorder.log" >&2; return 1; }
  read -r mode secs _ < "$dir/DONE"
  mp4="$OUT/evidence/$name.mp4"
  case "$mode" in
    native)
      mv "$dir/clip.mp4" "$mp4" || return 1
      ;;
    frames)
      bin="$OUT/.frames2mp4"
      if [ ! -x "$bin" ] || [ "$EV_HERE/frames2mp4.swift" -nt "$bin" ]; then
        echo "compiling frames2mp4 (once per OUT, ~20 s)"
        swiftc -O -module-cache-path "$OUT/.swift-module-cache" -o "$bin" "$EV_HERE/frames2mp4.swift" > "$OUT/frames2mp4-build.log" 2>&1 ||
          { echo "FATAL: swiftc failed, see $OUT/frames2mp4-build.log; frames kept in $dir" >&2; return 1; }
      fi
      "$bin" "$dir/frames.txt" "$mp4" || { echo "FATAL: encoding failed; frames kept in $dir" >&2; return 1; }
      ;;
    *)
      echo "FATAL: recording failed: $(cat "$dir/DONE")" >&2
      tail -5 "$dir/recorder.log" >&2
      return 1
      ;;
  esac
  rm -rf "$dir"
  size="$(stat -f %z "$mp4")"
  echo "saved $mp4 (${secs}s, $((size / 1024)) KB)"
  # GitHub takes videos up to 10 MB on free plans; a clip that size is too long to watch anyway.
  [ "$size" -le 10485760 ] || echo "WARNING: over 10 MB; record a shorter flow" >&2
}
