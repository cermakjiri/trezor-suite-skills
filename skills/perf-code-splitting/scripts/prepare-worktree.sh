#!/usr/bin/env bash
# Prepare THIS session worktree for one code-splitting issue, ready for builds, lint and jest.
# Usage (from inside the worktree): prepare-worktree.sh <issue> <label>
# Switches to branch perf/<label>-<issue> (created from origin/develop, or reused), clonefiles node_modules,
# the yarn cache and the gitignored build inputs from the main checkout where missing, relinks, and builds
# the message-system config. Prints `BRANCH=<name>` and `BASE=<sha>` on success.
# Bash allowed_domains: github.com, registry.npmjs.org, registry.yarnpkg.com.
set -euo pipefail

ISSUE="$1"
LABEL="$2"
BRANCH="perf/${LABEL}-${ISSUE}"
GIT=(git -c core.fsmonitor=false -c submodule.recurse=false)

WT="$("${GIT[@]}" rev-parse --show-toplevel)"
COMMON_DIR="$("${GIT[@]}" rev-parse --path-format=absolute --git-common-dir)"
MAIN="${COMMON_DIR%/.git}"
[ "$WT" != "$MAIN" ] || { echo "FATAL: run this inside a session worktree, not the main checkout $MAIN" >&2; exit 2; }
[ -e "$WT/.git" ] || { echo "FATAL: $WT has no .git pointer; git would act on the main checkout" >&2; exit 2; }
[ -d "$MAIN/node_modules" ] || { echo "FATAL: main checkout $MAIN has no node_modules to clone" >&2; exit 2; }
[ -z "$("${GIT[@]}" status --porcelain --untracked-files=no)" ] || {
  echo "FATAL: $WT has tracked changes; commit or set them aside first" >&2
  exit 2
}

"${GIT[@]}" fetch --quiet origin develop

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

# Copy-on-write clones: seconds, no extra disk. Relative workspace symlinks inside node_modules stay valid.
python3 - "$MAIN" "$WT" <<'PY'
import ctypes, os, sys
main, wt = sys.argv[1], sys.argv[2]
libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
CLONE_NOFOLLOW = 1

def clone(src, dst):
    if libc.clonefile(src.encode(), dst.encode(), CLONE_NOFOLLOW) != 0:
        raise OSError(ctypes.get_errno(), f'clonefile {src} -> {dst}')

for rel in [
    'node_modules',
    'suite/web-app/node_modules',
    'suite/desktop-app-renderer/node_modules',
    '.yarn/install-state.gz',
    'suite/app-assets/files/browser-detection',
    'suite/app-assets/files/favicon.js',
    'suite/app-assets/files/guide',
    'packages/transport-bridge/dist',
]:
    src, dst = os.path.join(main, rel), os.path.join(wt, rel)
    if os.path.lexists(src) and not os.path.lexists(dst):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        clone(src, dst)
        print(f'cloned {rel}')

cache_src, cache_dst = os.path.join(main, '.yarn/cache'), os.path.join(wt, '.yarn/cache')
os.makedirs(cache_dst, exist_ok=True)
seeded = 0
for name in os.listdir(cache_src):
    dst = os.path.join(cache_dst, name)
    if name.endswith('.zip') and not os.path.exists(dst):
        clone(os.path.join(cache_src, name), dst)
        seeded += 1
print(f'seeded {seeded} yarn cache zips')
PY

cd "$WT"
YARN_JS="$(awk '/^yarnPath:/ {print $2}' .yarnrc.yml)"
yarn_() { node "$YARN_JS" "$@"; }
LOG="${TMPDIR:-/tmp}/prepare-worktree-${ISSUE}.log"

if ! YARN_ENABLE_NETWORK=0 yarn_ install --immutable --mode=skip-build > "$LOG" 2>&1; then
  echo "offline install failed, fetching the missing zips through the proxy"
  ok=0
  for attempt in 1 2 3 4 5 6; do
    # The proxy aborts random downloads; fetched zips persist, so each attempt gets further.
    if YARN_GLOBAL_FOLDER="${TMPDIR:-/tmp}/yarn-global" YARN_HTTP_PROXY="${HTTP_PROXY:-}" YARN_HTTPS_PROXY="${HTTPS_PROXY:-}" \
      YARN_NPM_REGISTRY_SERVER="https://registry.npmjs.org" \
      yarn_ install --immutable --mode=skip-build > "$LOG" 2>&1; then ok=1; break; fi
    echo "install attempt $attempt failed: $(grep -m1 -E 'YN[0-9]+|Error' "$LOG" || true)"
  done
  [ "$ok" = 1 ] || { echo "FATAL: yarn install failed, see $LOG" >&2; exit 3; }
fi

# yarn sometimes only reformats a manifest; put back the ones whose JSON is unchanged.
for f in $("${GIT[@]}" diff --name-only -- '*package.json'); do
  if node -e 'const fs=require("fs"),cp=require("child_process");const a=JSON.parse(fs.readFileSync(process.argv[1]));const b=JSON.parse(cp.execSync("git -c core.fsmonitor=false show HEAD:"+process.argv[1]));process.exit(JSON.stringify(a)===JSON.stringify(b)?0:1)' "$f"; then
    "${GIT[@]}" checkout -- "$f"
  fi
done

yarn_ workspace @suite-common/message-system build:lib > "$LOG" 2>&1 \
  || { echo "FATAL: message-system build:lib failed, see $LOG" >&2; exit 3; }

DIRTY="$("${GIT[@]}" status --porcelain --untracked-files=no)"
[ -z "$DIRTY" ] || { echo "WARNING: tracked files changed during setup:"; echo "$DIRTY"; }
echo "BRANCH=$BRANCH"
echo "BASE=$("${GIT[@]}" merge-base HEAD origin/develop)"
