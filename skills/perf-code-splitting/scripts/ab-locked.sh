#!/usr/bin/env bash
# Run the suite-bundle-ab skill's ab.sh holding this checkout and the machine-wide heavy-work lock (shared/heavy-lock.sh)
# for the whole run, so parallel issue sessions never build at the same time and none switches this checkout under it.
# Run it from the worktree to measure, in the background.
# Usage: ab-locked.sh <ab.sh arguments…>
# Env: AB_SH (script to run; default the suite-bundle-ab skill beside this one), plus shared/heavy-lock.sh's
# PERF_HEAVY_LOCK / PERF_HEAVY_STALE_MIN.
set -uo pipefail

# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
# shellcheck source=../../../shared/heavy-lock.sh
source "$SHARED/heavy-lock.sh"
AB="${AB_SH:-$(dirname "$SHARED")/skills/suite-bundle-ab/scripts/ab.sh}"
KEY="ab:$(pwd):$$"

# With --clones the checkout is never touched and the clones are picked inside: ab.sh and clones.mjs take each clone's
# lock, then the machine, around every install and build themselves. A whole-run machine hold here would make them
# wait for a clone while holding the machine, which the lock order refuses.
case " $* " in
  *" --clones "* | *" -h "* | *" --help "*) exec bash "$AB" "$@" ;;
esac

# The order every skill takes them in: the checkout first (ab.sh switches it between the sides; it runs inside this
# hold), then the machine. Both are bound to this script; the machine hold is kept fresh (an A/B run with --load
# outlasts the 45 min after which an untouched lock is broken) and ab.sh's own installs and builds run inside it.
REPO="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "not in a git repo"; exit 2; }
tree_hold "$REPO" "bundle A/B in $REPO"
heavy_hold "$KEY" "bundle A/B in $(pwd)"
trap 'heavy_keepalive_stop; heavy_release "$KEY"' EXIT INT TERM

bash "$AB" "$@"
