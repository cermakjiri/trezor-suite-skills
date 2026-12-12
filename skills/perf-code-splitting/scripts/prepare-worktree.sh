#!/usr/bin/env bash
# Prepare THIS session worktree for one code-splitting issue, ready for builds, lint and jest.
# Usage (from inside the worktree): prepare-worktree.sh <issue> <label>
# Switches to branch perf/<label>-<issue> (created from origin/develop, or reused), clonefiles the gitignored build
# inputs from the main checkout where missing, installs with node_modules files linked to the worktrees' store and the
# main checkout's zips cloned into the shared ones (shared/worktree.ts install --link: ~0.1 GiB of its own instead of
# ~5 GiB), and builds the message-system config. Prints `BRANCH=<name>` and `BASE=<sha>` on success. Not under the
# machine-wide heavy-work lock, on purpose: a session's setup (copy-on-write seeding and a linked install) must not
# wait behind another session's long build, A/B run or recording.
# Bash allowed_domains: github.com, registry.npmjs.org, registry.yarnpkg.com.
set -euo pipefail
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"

ISSUE="$1"
LABEL="$2"
BRANCH="perf/${LABEL}-${ISSUE}"
GIT=(git -c core.fsmonitor=false -c submodule.recurse=false)

WT="$("${GIT[@]}" rev-parse --show-toplevel)"
COMMON_DIR="$("${GIT[@]}" rev-parse --path-format=absolute --git-common-dir)"
MAIN="${COMMON_DIR%/.git}"
[ "$WT" != "$MAIN" ] || { echo "FATAL: run this inside a session worktree, not the main checkout $MAIN" >&2; exit 2; }
[ -e "$WT/.git" ] || { echo "FATAL: $WT has no .git pointer; git would act on the main checkout" >&2; exit 2; }
[ -z "$("${GIT[@]}" status --porcelain --untracked-files=no)" ] || {
  echo "FATAL: $WT has tracked changes; commit or set them aside first" >&2
  exit 2
}

# Another session's fetch into the shared .git can hold a ref lock for a moment: shared/worktree.ts waits it out.
shared_node worktree fetch --repo "$WT" -- --quiet origin develop

if [ "$("${GIT[@]}" rev-parse --abbrev-ref HEAD)" = "$BRANCH" ]; then
  echo "already on $BRANCH"
elif "${GIT[@]}" show-ref --verify --quiet "refs/heads/$BRANCH"; then
  # Fails when another worktree has it checked out; the message names that worktree.
  "${GIT[@]}" switch "$BRANCH"
else
  # --no-track: an upstream would be written to the shared .git/config, which the sandbox denies.
  "${GIT[@]}" switch --no-track -c "$BRANCH" origin/develop
fi
[ "$("${GIT[@]}" rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || { echo "FATAL: not on $BRANCH" >&2; exit 2; }

# Copy-on-write clones: seconds, no extra disk.
shared_node worktree seed-worktree --from "$MAIN" --to "$WT"

cd "$WT"
LOG="${TMPDIR:-/tmp}/prepare-worktree-${ISSUE}.log"
# Offline first, then through the proxy, which aborts random downloads: fetched zips persist, so each of the six
# attempts gets further. yarn sometimes only reformats a manifest; the ones whose JSON is unchanged are put back.
# A later plain `yarn` here writes node_modules again (~5 GiB) unless a parent .yarnrc.yml links them
# (shared/docs/environment.md): rerun this install line instead.
shared_node worktree install --repo "$WT" --link --seed "$MAIN/.yarn/cache" --offline-first --fallback any \
  --attempts 6 --retry any --proxy always --registry https://registry.npmjs.org --repair-manifests --log "$LOG" ||
  exit 3
shared_node worktree message-system --repo "$WT" --script build:lib --log "$LOG" || exit 3

DIRTY="$("${GIT[@]}" status --porcelain --untracked-files=no)"
[ -z "$DIRTY" ] || { echo "WARNING: tracked files changed during setup:"; echo "$DIRTY"; }
echo "BRANCH=$BRANCH"
echo "BASE=$("${GIT[@]}" merge-base HEAD origin/develop)"
