#!/usr/bin/env bash
# Run the suite-bundle-ab skill's ab.sh under the machine-wide heavy-work lock (shared/heavy-lock.sh), so parallel issue
# sessions never build at the same time — neither two A/B runs nor an A/B run and a desktop check.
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

heavy_acquire "$KEY" "bundle A/B in $(pwd)"
trap 'heavy_release "$KEY"' EXIT INT TERM

bash "$AB" "$@"
