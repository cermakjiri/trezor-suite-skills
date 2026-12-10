#!/usr/bin/env bash
# Run the suite-bundle-ab skill's ab.sh under the machine-wide heavy-work lock (heavy-lock.sh), so parallel issue
# sessions never build at the same time — neither two A/B runs nor an A/B run and a desktop check.
# Run it from the worktree to measure, in the background.
# Usage: ab-locked.sh <ab.sh arguments…>
# Env: AB_SH (script to run), plus heavy-lock.sh's PERF_HEAVY_LOCK / PERF_HEAVY_STALE_MIN.
set -uo pipefail

# shellcheck source=heavy-lock.sh
source "$(dirname "$0")/heavy-lock.sh"
AB="${AB_SH:-$HOME/.claude/skills/suite-bundle-ab/scripts/ab.sh}"
KEY="ab:$(pwd):$$"

heavy_acquire "$KEY" "bundle A/B in $(pwd)"
trap 'heavy_release "$KEY"' EXIT INT TERM

bash "$AB" "$@"
