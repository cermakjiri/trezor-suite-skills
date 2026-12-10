# shellcheck shell=bash
# Machine-wide locks for bash scripts: thin wrappers over shared/lock.ts, whose header explains them. Source
# shared/lib.sh first. Set WT (the worktree) before heavy_acquire so a wait that would break the lock order is refused.
#
#   heavy_acquire <key> <label>     returns once <key> holds the heavy-work lock, waiting in line while another key
#                                   holds it; exits the script when the lock path is blocked (4) or the wait would
#                                   break the lock order (5)
#   heavy_hold <key> <label>        the same for a script holding it to its end: bound to its process, kept fresh,
#                                   passed down to its children (PERF_HEAVY_KEY)
#   heavy_release <key>             frees it if <key> holds it
#   heavy_holds <key>               exit 0 when <key> holds it
#   heavy_owner                     who holds it, on one line
#   heavy_keepalive <key>           refreshes the hold in the background until this script exits (or
#                                   heavy_keepalive_stop); never creates anything at the lock path
#   emulator_acquire / emulator_release / emulator_holds / emulator_owner / emulator_keepalive /
#   emulator_keepalive_stop         the same for the emulator lease (wipes, re-seeds, chain resets, container removal)
#   cdp_wait_free <key>             waits, holding nothing, until CDP port 9222 is free (or <key>'s): before the
#                                   machine lock, so a launcher does not hold the machine while another app has the port
#   cdp_acquire <key> <label> [--no-wait]
#                                   CDP port 9222 for an app's whole life, bound to this script's process (taken last,
#                                   after the machine and the emulator); RETURNS non-zero when it cannot (1 busy with
#                                   --no-wait), so the caller says why; cdp_release / cdp_holds / cdp_owner
#   lock_hold <queue> <label>       holds a queue lock (tree-…, tenv-up, …) until this script exits; returns once held
#   tree_hold <checkout> <label>    lock_hold for one checkout: one revision switch or in-place build at a time;
#                                   passed down to children (TREE_HOLD), which run inside it
#
# Env: PERF_HEAVY_LOCK (default /private/tmp/claude/perf-heavy.lock), PERF_HEAVY_STALE_MIN (45), TENV_EMULATOR_LOCK
# (default /private/tmp/claude/tenv-emulator.lock), CDP_PORT_LOCK (default /private/tmp/claude/cdp-9222.lock),
# PERF_HEAVY_KEY / TENV_EMULATOR_KEY / CDP_PORT_KEY (a parent's key to run inside).
_lease_acquire() { # lock key label
  shared_node lock acquire "$2" "$3" --lock "$1" --pid "$$" ${WT:+--wt "$WT"} || exit $?
}

heavy_acquire() { _lease_acquire machine "$1" "$2"; }
# heavy_hold <key> <label>: for a script that holds the lock from here to its end (an A/B run, an install). The hold is
# bound to this script's process (broken at once if it dies), kept fresh, and exported as PERF_HEAVY_KEY so the
# script's children run inside it instead of waiting for it. Inside a parent's hold it just goes on. Free it with
# heavy_keepalive_stop and heavy_release <key> (an EXIT trap).
heavy_hold() {
  if [ -n "${PERF_HEAVY_KEY:-}" ] && heavy_holds "$PERF_HEAVY_KEY"; then
    echo "[lock] already held for this run (by the caller: $PERF_HEAVY_KEY)"
    return 0
  fi
  shared_node lock acquire "$1" "$2" --lock machine --mode process --pid "$$" ${WT:+--wt "$WT"} || exit $?
  heavy_keepalive "$1"
  export PERF_HEAVY_KEY="$1"
}
heavy_release() { shared_node lock release "$1" --lock machine; }
heavy_holds() { shared_node lock holds "$1" --lock machine; }
heavy_owner() { shared_node lock owner --lock machine; }
# Node itself goes to the background (not a subshell running it), so $! is the refresher and stopping it stops it.
heavy_keepalive() {
  heavy_keepalive_stop
  shared_node_check
  "$SHARED_NODE" "$SHARED/lock.ts" keepalive "$1" --lock machine --parent "$$" &
  HEAVY_KEEPALIVE_PID=$!
  disown "$HEAVY_KEEPALIVE_PID" 2>/dev/null || true
}
heavy_keepalive_stop() {
  [ -z "${HEAVY_KEEPALIVE_PID:-}" ] || kill "$HEAVY_KEEPALIVE_PID" 2>/dev/null
  HEAVY_KEEPALIVE_PID=""
}

emulator_acquire() { _lease_acquire emulator "$1" "$2"; }
emulator_release() { shared_node lock release "$1" --lock emulator; }
emulator_holds() { shared_node lock holds "$1" --lock emulator; }
emulator_owner() { shared_node lock owner --lock emulator; }
emulator_keepalive() {
  emulator_keepalive_stop
  shared_node_check
  "$SHARED_NODE" "$SHARED/lock.ts" keepalive "$1" --lock emulator --parent "$$" &
  EMULATOR_KEEPALIVE_PID=$!
  disown "$EMULATOR_KEEPALIVE_PID" 2>/dev/null || true
}
emulator_keepalive_stop() {
  [ -z "${EMULATOR_KEEPALIVE_PID:-}" ] || kill "$EMULATOR_KEEPALIVE_PID" 2>/dev/null
  EMULATOR_KEEPALIVE_PID=""
}

cdp_wait_free() { shared_node lock wait-free "$1" --lock cdp || exit $?; }
cdp_acquire() {
  shared_node lock acquire "$1" "$2" --lock cdp --mode process --pid "$$" ${WT:+--wt "$WT"} "${@:3}"
}
cdp_release() { shared_node lock release "$1" --lock cdp; }
cdp_holds() { shared_node lock holds "$1" --lock cdp; }
cdp_owner() { shared_node lock owner --lock cdp; }

lock_hold() { # queue label
  local out pid rc
  out="$(mktemp "${TMPDIR:-/tmp}/lock-hold.XXXXXX")"
  shared_node lock hold "$1" --label "$2" --parent "$$" > "$out" 2>&1 &
  pid=$!
  until grep -q '^HELD$' "$out" 2>/dev/null; do
    if ! kill -0 "$pid" 2>/dev/null; then
      cat "$out" >&2
      rm -f "$out"
      wait "$pid"
      rc=$?
      echo "FATAL: could not hold the $1 lock" >&2
      # lock.ts's code: 5 when the wait would break the lock order
      exit "$((rc ? rc : 1))"
    fi
    sleep 0.3
  done
  rm -f "$out"
}

# tree_hold <checkout> <label>: one revision switch or in-place build per checkout at a time, until this script exits.
# The hold is passed down (TREE_HOLD), so a child working on the same checkout (ab.sh inside perf-code-splitting's
# ab-locked.sh) runs inside it instead of waiting for it.
tree_hold() {
  local id
  id="tree-$(cd -P "$1" && pwd | shasum | cut -c1-12)"
  if [ "${TREE_HOLD:-}" = "$id" ]; then
    echo "[lock] the checkout is already held for this run (by the caller)"
    return 0
  fi
  lock_hold "$id" "$2"
  export TREE_HOLD="$id"
}
