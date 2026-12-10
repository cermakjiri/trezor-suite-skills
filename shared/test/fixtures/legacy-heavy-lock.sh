# shellcheck shell=bash
# Verbatim copy of the bash heavy-work lock before shared/ (skills/record-changes/scripts/e2e/heavy-lock.sh at f4760d535ab1^),
# kept so the tests prove the shared lock and copies still running in other sessions exclude each other.
# Machine-wide lock for heavy steps: production builds and an app driven over CDP. Parallel sessions take turns,
# so only one of these runs on the machine at a time. Other skills that build Suite take the same lock dir, so
# keep the default path to coordinate with them. Sourced by desktop-e2e.sh and web-e2e.sh; not run directly.
#
# The lock is a directory (mkdir is atomic). Its `owner` file holds the holder's key on line 1 and a readable
# label on line 2. The same key may re-acquire it (the desktop check holds it across several commands). A lock
# whose directory mtime is older than PERF_HEAVY_STALE_MIN was abandoned (holders refresh it) and is broken.
# Env: PERF_HEAVY_LOCK (lock dir), PERF_HEAVY_STALE_MIN (default 45).

HEAVY_LOCK="${PERF_HEAVY_LOCK:-/private/tmp/claude/perf-heavy.lock}"
HEAVY_STALE_MIN="${PERF_HEAVY_STALE_MIN:-45}"

heavy_owner() { tr '\n' ' ' < "$HEAVY_LOCK/owner" 2>/dev/null; }

heavy_holds() { [ "$(sed -n 1p "$HEAVY_LOCK/owner" 2>/dev/null)" = "$1" ]; }

# heavy_acquire <key> <label>: returns once this key holds the lock; waits while another key does.
heavy_acquire() {
  local key="$1" label="$2" waited=0
  mkdir -p "$(dirname "$HEAVY_LOCK")"
  if heavy_holds "$key"; then
    touch "$HEAVY_LOCK"
    echo "[lock] already held for this run"
    return 0
  fi
  until mkdir "$HEAVY_LOCK" 2>/dev/null; do
    if [ -n "$(find "$HEAVY_LOCK" -maxdepth 0 -mmin "+$HEAVY_STALE_MIN" 2>/dev/null)" ]; then
      echo "[lock] breaking a lock untouched for $HEAVY_STALE_MIN min: $(heavy_owner)"
      rm -rf "$HEAVY_LOCK"
      continue
    fi
    if [ $((waited % 120)) -eq 0 ]; then
      echo "[lock] waiting ${waited}s for the heavy-work lock, held by: $(heavy_owner)"
    fi
    sleep 10
    waited=$((waited + 10))
  done
  printf '%s\n%s since %s\n' "$key" "$label" "$(date '+%H:%M:%S')" > "$HEAVY_LOCK/owner"
  echo "[lock] acquired after ${waited}s"
}

# heavy_release <key>: frees the lock if this key holds it.
heavy_release() {
  if heavy_holds "$1"; then
    rm -rf "$HEAVY_LOCK"
    echo "[lock] released"
  fi
}
