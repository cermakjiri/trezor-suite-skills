#!/bin/bash
# Production bundle A/B for Trezor Suite: build revisions, measure them, restore everything.
#
#   bash ab.sh                       # HEAD~1 → HEAD, web + desktop
#   bash ab.sh --old <ref> --new <ref>
#   bash ab.sh --base                # also build merge-base(new, origin/develop) as "base"
#   bash ab.sh --compiler-control    # also build NEW with the React Compiler off ("new-nocompiler")
#   bash ab.sh --platform web        # or desktop; default is both
#   bash ab.sh --worktree            # the uncommitted working tree (new) vs HEAD (old)
#   bash ab.sh --no-install          # one node_modules for every side (a toolchain-fixed comparison)
#   bash ab.sh --clones [auto|rig|fresh]  # build in per-SHA clones; the working tree is never touched
#   bash ab.sh --load                # also release-profile builds per side, kept for scripts/load: web,
#                                    # and with desktop among the platforms the desktop app (renderer + main)
#   bash ab.sh --out <dir>           # default: $TMPDIR/suite-bundle-ab/<timestamp>-<pid>
#   (--upstream <ref> changes the --base upstream; --allow-stale-deps measures a mismatched tree)
#
# Every checkout — each side, and the return to the starting ref — is followed by
# `yarn install --immutable`, so a revision builds with the dependency tree its own lockfile
# declares; --no-install keeps one node_modules and refuses sides whose npm resolutions differ.
# Restores the starting checkout, stashed changes, pre-existing build output and node_modules
# through an EXIT trap, also on failure. Writes report.md, run.log, one summary JSON per build
# and a copy of each build's emitted JS into the output directory.
#
# --clones builds each side in its own clone instead (clones.ts): a clone of that commit in the
# build cache every skill shares (shared/builds.ts) when it has one (auto, rig), else an install-only
# clone of it made there (fresh), installed for its own lockfile. Use it
# whenever another session shares the working tree. A clone's build dir is parked and put back
# around each build.

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shared/ is found from this file's real path: the skill is reached through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
# shellcheck source=../../../shared/heavy-lock.sh
source "$SHARED/heavy-lock.sh"
shared_node_check
CALLER_PWD="$PWD"
REPO="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "not in a git repo"; exit 2; }
cd "$REPO" || exit 2

NEW=""; OLD=""; PLATFORMS="web desktop"; OUT=""; UPSTREAM="origin/develop"
WORKTREE=0; BASE=0; CONTROL=0; INSTALL=1; STALE_OK=0; CLONES=""; LOAD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --clones)
      case "${2:-}" in
        auto|rig|fresh) CLONES="$2"; shift 2 ;;
        *) CLONES=auto; shift ;;
      esac ;;
    --load) LOAD=1; shift ;;
    --new) NEW="${2:?--new needs a ref}"; shift 2 ;;
    --old) OLD="${2:?--old needs a ref}"; shift 2 ;;
    --base) BASE=1; shift ;;
    --upstream) UPSTREAM="${2:?--upstream needs a ref}"; shift 2 ;;
    --compiler-control) CONTROL=1; shift ;;
    --platform)
      case "${2:-}" in
        web|desktop) PLATFORMS="$2" ;;
        both) PLATFORMS="web desktop" ;;
        *) echo "--platform takes web, desktop or both"; exit 2 ;;
      esac
      shift 2 ;;
    --worktree) WORKTREE=1; shift ;;
    --install) INSTALL=1; shift ;;
    --no-install) INSTALL=0; shift ;;
    --allow-stale-deps) STALE_OK=1; shift ;;
    --out) OUT="${2:?--out needs a directory}"; shift 2 ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1"; exit 2 ;;
  esac
done

OUT="${OUT:-${TMPDIR:-/tmp}/suite-bundle-ab/$(date +%Y%m%d-%H%M%S)-$$}"
case "$OUT" in /*) ;; *) OUT="$CALLER_PWD/$OUT" ;; esac
mkdir -p "$OUT/orig" || exit 2
# the session's share of the shared homes (shared/cleanup.ts --session) counts the runs it made
shared_node session note "$OUT" || true
LOG="$OUT/run.log"
: > "$LOG"
say() { echo "[$(date +%T)] $*" | tee -a "$LOG"; }

# Checkout mode switches this checkout between the sides: one such run (or record-changes pair/build) per checkout.
# Taken before anything below reads the checkout, so the revisions, the clean-tree check and the ref to return to are
# the ones left by whoever held it before.
[ -n "$CLONES" ] || tree_hold "$REPO" "bundle A/B in $REPO"

# --- what we return to ------------------------------------------------------------------------
START_REF="$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)"
START_SHA="$(git rev-parse HEAD)"
git status --porcelain > "$OUT/status-before.txt"
TRACKED_DIRTY="$(git status --porcelain --untracked-files=no)"

# --- resolve revisions --------------------------------------------------------------------------
if [ "$WORKTREE" = 1 ]; then
  [ -n "$TRACKED_DIRTY" ] || { say "--worktree given but no tracked file is modified; nothing to compare"; exit 2; }
  [ -z "$NEW" ] || { say "--worktree builds the working tree as the new side; drop --new"; exit 2; }
  [ -z "$CLONES" ] || { say "--worktree measures the working tree itself; it cannot be built in a clone (drop --clones)"; exit 2; }
  NEW_SHA="$START_SHA"
  OLD="${OLD:-HEAD}"
else
  if [ -n "$TRACKED_DIRTY" ] && [ -n "$CLONES" ]; then
    say "note: the working tree has modified tracked files; --clones builds the committed revisions and never touches them"
  elif [ -n "$TRACKED_DIRTY" ]; then
    # Edits to files identical in both revisions would ride along into every build unseen.
    say "ABORT tracked files are modified. Commit or stash them, or pass --worktree to measure them:"
    echo "$TRACKED_DIRTY" | tee -a "$LOG"
    exit 2
  fi
  NEW="${NEW:-HEAD}"; OLD="${OLD:-HEAD~1}"
  NEW_SHA="$(git rev-parse --verify --quiet "$NEW^{commit}")" || { say "bad --new ref: $NEW"; exit 2; }
fi
OLD_SHA="$(git rev-parse --verify --quiet "$OLD^{commit}")" || { say "bad --old ref: $OLD"; exit 2; }
if [ "$WORKTREE" = 0 ] && [ "$NEW_SHA" = "$OLD_SHA" ]; then
  say "old and new are the same commit ($NEW_SHA)"; exit 2
fi

HAVE_UPSTREAM=0
git rev-parse --verify --quiet "$UPSTREAM^{commit}" >/dev/null && HAVE_UPSTREAM=1
BASE_SHA=""
if [ "$BASE" = 1 ]; then
  [ "$HAVE_UPSTREAM" = 1 ] || { say "--base: $UPSTREAM does not exist"; exit 2; }
  BASE_SHA="$(git merge-base "$NEW_SHA" "$UPSTREAM")" || { say "--base: no merge-base with $UPSTREAM"; exit 2; }
  if [ "$BASE_SHA" = "$OLD_SHA" ] || { [ "$WORKTREE" = 0 ] && [ "$BASE_SHA" = "$NEW_SHA" ]; }; then
    say "note: the merge-base with $UPSTREAM ($(git rev-parse --short "$BASE_SHA")) is already a side; not building it twice"
    BASE_SHA=""
  fi
elif [ "$WORKTREE" = 0 ] && [ "$HAVE_UPSTREAM" = 1 ]; then
  # On a multi-commit branch HEAD~1 → HEAD is only the last commit, rarely the change people mean.
  MB="$(git merge-base "$NEW_SHA" "$UPSTREAM" 2>/dev/null)"
  if [ -n "$MB" ] && [ "$MB" != "$OLD_SHA" ] && git merge-base --is-ancestor "$MB" "$OLD_SHA" 2>/dev/null; then
    say "note: old→new covers $(git rev-list --count "$OLD_SHA..$NEW_SHA") of the $(git rev-list --count "$MB..$NEW_SHA") commits since $UPSTREAM; --base also measures the whole branch"
  fi
fi

# Build order, oldest first: "label|sha|mode|variant" (mode: checkout or worktree).
SIDES=()
if [ "$WORKTREE" = 1 ]; then
  SIDES+=("new|$NEW_SHA|worktree|as-configured")
  [ "$CONTROL" = 1 ] && SIDES+=("new-nocompiler|$NEW_SHA|worktree|no-react-compiler")
  SIDES+=("old|$OLD_SHA|checkout|as-configured")
  [ -n "$BASE_SHA" ] && SIDES+=("base|$BASE_SHA|checkout|as-configured")
else
  [ -n "$BASE_SHA" ] && SIDES+=("base|$BASE_SHA|checkout|as-configured")
  SIDES+=("old|$OLD_SHA|checkout|as-configured")
  SIDES+=("new|$NEW_SHA|checkout|as-configured")
  [ "$CONTROL" = 1 ] && SIDES+=("new-nocompiler|$NEW_SHA|checkout|no-react-compiler")
fi

# --- preflight (nothing has been touched yet) ---------------------------------------------------
# A dev server writes into the working tree's build dir; clones have their own.
CODE=""
[ -z "$CLONES" ] && CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://localhost:8000/ 2>/dev/null)"
if [ "$CODE" = "200" ]; then
  # grep -q stops at the first match; fed from a pipe, curl's SIGPIPE would fail the test under pipefail
  if grep -q '@vite/client' < <(curl -s --max-time 3 http://localhost:8000/); then
    say "preflight: a Vite dev server is on :8000 — it serves from memory, harmless here"
  else
    say "ABORT a webpack dev server appears to be on :8000; it writes into the same build directory."
    say "      Ask the user to stop it (yarn suite:dev), then re-run."
    exit 2
  fi
fi

# The apps moved from suite/ to suite-app/ in November 2026 (6a2be617947 web, bec6238e066 desktop)
# and a run can straddle the move, so each side's layout is read from its own tree; build-one.ts
# probes the checked-out tree the same way.
APP_ROOTS="suite-app suite"
app_dir_at() { # sha platform → the repo-relative app directory holding webpack.config.ts, or nothing
  local name=web-app root
  [ "$2" = desktop ] && name=desktop-app-renderer
  for root in $APP_ROOTS; do
    git cat-file -e "$1:$root/$name/webpack.config.ts" 2>/dev/null && { echo "$root/$name"; return; }
  done
  # Before f7bbb3d9f4 (2026-09-21) packages/suite-build served both apps, selected by PROJECT.
  git cat-file -e "$1:packages/suite-build/webpack.config.ts" 2>/dev/null && echo "packages/suite-build (PROJECT=$2)"
}
# Every directory any layout builds into: pre-existing ones are parked, ours removed on restore.
build_dirs() { # platform
  if [ "$1" = web ]; then echo "suite-app/web-app/build suite/web-app/build packages/suite-web/build"
  else echo "suite-app/desktop-app/build suite/desktop-app/build packages/suite-desktop/build suite-app/desktop-app/dist suite/desktop-app/dist packages/suite-desktop/dist"; fi
}
# --load keeps release builds for scripts/load: web always (its page map names the page testids
# the desktop boots wait for too), the desktop app when desktop is among the platforms.
LOAD_PLATFORMS="web"
case " $PLATFORMS " in *" desktop "*) LOAD_PLATFORMS="web desktop desktop-main" ;; esac

for side in "${SIDES[@]}"; do
  IFS='|' read -r label sha mode variant <<< "$side"
  for p in $PLATFORMS; do
    app="$(app_dir_at "$sha" "$p")"
    if [ -z "$app" ]; then
      say "ABORT $label ($(git rev-parse --short "$sha")) has no $p webpack.config.ts under suite-app/, suite/ or packages/suite-build/"
      exit 2
    fi
    say "preflight: $label/$p builds from $app"
  done
done

# (clones.ts checks each clone for these instead)
[ -z "$CLONES" ] && case " $PLATFORMS " in
  *" desktop "*)
    for d in packages/connect-data/files/firmware packages/transport-bridge/dist/ui; do
      [ -e "$d" ] || { say "ABORT $d is missing (the desktop build copies it) — run yarn build:essential"; exit 2; }
    done ;;
esac

CONFIG_PATHS="packages/suite/webpack suite-app/app/webpack packages/suite-build/configs packages/suite-build/browserslist packages/suite-build/webpack.config.ts"
for root in $APP_ROOTS; do
  CONFIG_PATHS="$CONFIG_PATHS $root/web-app/webpack.config.ts $root/web-app/browserslist $root/desktop-app-renderer/webpack.config.ts $root/desktop-app-renderer/browserslist"
done
config_note() { # from-sha to-sha|worktree what
  local stat
  if [ "$2" = worktree ]; then stat="$(git diff --stat "$1" -- $CONFIG_PATHS)"
  else stat="$(git diff --stat "$1" "$2" -- $CONFIG_PATHS)"; fi
  if [ -n "$stat" ]; then
    say "preflight: build config DIFFERS ($3) — the delta includes a config change:"
    echo "$stat" | tee -a "$LOG"
  else
    say "preflight: build config identical ($3)"
  fi
}
NEW_KEY="$NEW_SHA"; [ "$WORKTREE" = 1 ] && NEW_KEY=worktree
config_note "$OLD_SHA" "$NEW_KEY" "old→new"
[ -n "$BASE_SHA" ] && config_note "$BASE_SHA" "$NEW_KEY" "base→new"

# With the per-checkout install every side builds with the node_modules its lockfile declares.
# Without it (--no-install) one node_modules serves every side only if they resolve identical npm
# packages; a lockfile diff that touches workspace entries alone does not matter.
lock_text() { if [ "$1" = worktree ]; then cat yarn.lock; else git show "$1:yarn.lock"; fi; }
FIRST_HASH=""; FIRST_KEY=""; FIRST_LABEL=""; LOCKS_DIFFER=0
for side in "${SIDES[@]}"; do
  IFS='|' read -r label sha mode variant <<< "$side"
  key="$sha"; [ "$mode" = worktree ] && key=worktree
  h="$(lock_text "$key" | "${SHARED_NODE:-node}" "$SCRIPT_DIR/deps.ts" hash -)"
  if [ -z "$FIRST_HASH" ]; then
    FIRST_HASH="$h"; FIRST_KEY="$key"; FIRST_LABEL="$label"
  elif [ "$h" != "$FIRST_HASH" ]; then
    LOCKS_DIFFER=1
    say "preflight: $FIRST_LABEL and $label resolve different npm packages:"
    "${SHARED_NODE:-node}" "$SCRIPT_DIR/deps.ts" diff <(lock_text "$FIRST_KEY") <(lock_text "$key") | tee -a "$LOG"
  fi
done
if [ "$LOCKS_DIFFER" = 1 ] && [ "$INSTALL" = 0 ] && [ -z "$CLONES" ]; then
  say "ABORT --no-install, but one node_modules cannot serve every side; drop --no-install (yarn install --immutable per checkout)"
  exit 2
fi
[ "$LOCKS_DIFFER" = 0 ] && say "preflight: every side resolves the same npm packages (lockfile hash $FIRST_HASH)"
if [ -n "$CLONES" ]; then say "preflight: --clones $CLONES — each side builds in its own clone with its own node_modules; the working tree is not touched"
elif [ "$INSTALL" = 1 ]; then say "preflight: yarn install --immutable follows every checkout, including the restore (--no-install skips it)"
else say "preflight: --no-install — one node_modules serves every side"; fi
if [ "$LOAD" = 1 ]; then
  say "preflight: --load — every side but new-nocompiler also builds web in the release profile (IS_CODESIGN_BUILD=true), kept as <label>-release-web-build for scripts/load"
  case " $LOAD_PLATFORMS " in *" desktop "*)
    say "preflight: --load — and the desktop app in the release profile: renderer (<label>-release-desktop-build) and main process with its runtime modules (<label>-release-desktop-main, build-main.ts)" ;;
  esac
fi

# --- helpers --------------------------------------------------------------------------------------
parked_as() { echo "$OUT/orig/$(echo "$1" | tr / _)"; } # repo-relative build dir → its parking spot

yarn_install() { # why
  # --mode=skip-build: the allowlisted install scripts (Playwright browser downloads, native
  # rebuilds of usb/sharp/better-sqlite3, …) play no part in a webpack production build, take minutes
  # and cannot finish inside the Claude sandbox; they stay pending until the next plain yarn install.
  say "yarn install --immutable --mode=skip-build ($1)"
  # A checkout whose node_modules files link to the worktrees' store (shared/worktree.ts install
  # --link), or whose yarn settings link them (a parent .yarnrc.yml), is installed linked: a classic
  # install would write all ~5 GiB of them again, and a store in $OUT would cost 4.4 GiB a run.
  local -a online link
  link=()
  if shared_node worktree linked --repo "$REPO" > /dev/null; then link=(--link); fi
  # Inside the Claude sandbox Yarn ignores HTTP(S)_PROXY, defaults to a non-allowlisted registry and
  # cannot write its global folder; these are inert elsewhere because no proxy is set. --link brings
  # its own global folder, which the sandbox lets it write.
  online=()
  if [ -n "${HTTPS_PROXY:-}${HTTP_PROXY:-}" ]; then
    online=(--registry https://registry.npmjs.org)
    [ ${#link[@]} -gt 0 ] || online+=(--global-folder "$OUT/yarn-global")
  fi
  # The repo keeps its zips in a project cache (enableGlobalCache: false). A linked worktree whose
  # node_modules was cloned rather than installed has a nearly empty .yarn/cache, so the fetch step
  # would download every package again. The install seeds the cache it uses with the main checkout's
  # zips (clonefile copies, no extra space): this worktree's, where yarn drops the ones this lockfile
  # does not use, or the one its settings name (shared/worktree.ts asks yarn), e.g. the shared zips
  # folder, which yarn never cleans; what is still missing is fetched into it, which is writable even
  # inside the Claude sandbox.
  local -a seed
  seed=()
  local common_dir main_cache
  common_dir="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
  main_cache="$(dirname "$common_dir")/.yarn/cache"
  if [ "$common_dir" != "$REPO/.git" ] && [ -d "$main_cache" ]; then seed=(--seed "$main_cache"); fi
  # The sandbox proxy aborts tarball streams at random ("ReadError: The server aborted pending
  # request"); every tarball that did arrive stays in the cache, so up to five attempts make progress
  # (shared/worktree.ts). Yarn rewrites some workspace manifests on install (e.g. a one-line
  # `sideEffects` array spread over several lines) without changing their content; build-one.ts then
  # refuses the tree because tracked files are modified, so the manifests whose JSON is unchanged are
  # put back. Not in --worktree mode, where tracked changes are the user's own.
  local -a repair
  repair=()
  [ "$WORKTREE" = 1 ] || repair=(--repair-manifests)
  local started=$SECONDS out rc line
  out="$(shared_node worktree install --repo "$REPO" --attempts 5 --retry transient ${link[@]+"${link[@]}"} \
    ${online[@]+"${online[@]}"} ${repair[@]+"${repair[@]}"} ${seed[@]+"${seed[@]}"} --log "$OUT/install-$1.log" 2>&1 < /dev/null)"
  rc=$?
  while IFS= read -r line; do
    [ -n "$line" ] && say "yarn install ($1): $line"
  done <<< "$out"
  if [ $rc -ne 0 ]; then
    say "[FAIL] yarn install ($1) exited $rc — see $OUT/install-$1.log"
    return 1
  fi
  say "yarn install ($1) took $((SECONDS - started))s"
}

# The message-system config the app bundles (suite-common/message-system/files/config.v1.ts, ~160 KB)
# is gitignored output generated from the tracked config.v1.json; without this every side ships
# whatever the last local build:lib produced, not its own revision's config.
regen_message_system() { # label
  local r
  if r="$(shared_node worktree message-system --repo "$REPO" --log "$OUT/msgsys-$1.log" 2>&1 < /dev/null)"; then
    case "$r" in *skipped*) return 0 ;; esac
    say "$1: regenerated the message-system config from this revision's config.v1.json"
  else
    say "[FAIL] $1: message-system sign-config — see $OUT/msgsys-$1.log"
    return 1
  fi
}

# The machine-wide lock around each checkout-mode install and build: either beside a timed session or another skill's
# build disturbs both (in --clones mode clones.ts takes it). Inside ab-locked.sh's hold (checkout, then machine)
# they just go on.
MACHINE_KEY="ab:$REPO:$$"
machine_take() { heavy_hold "$MACHINE_KEY" "bundle A/B $1 in $REPO"; }
machine_free() {
  heavy_keepalive_stop
  heavy_release "$MACHINE_KEY" >/dev/null
  [ "${PERF_HEAVY_KEY:-}" != "$MACHINE_KEY" ] || unset PERF_HEAVY_KEY
}

build() { # label platform sha mode variant [release] [clone dir]
  local label="$1" p="$2" sha="$3" mode="$4" variant="$5" release="${6:-}" clone="${7:-}" dirty="" nocompiler="" stale="" codesign="" keep="" rc
  [ "$mode" = worktree ] && dirty=1
  [ "$variant" = no-react-compiler ] && nocompiler=1
  [ "$STALE_OK" = 1 ] && stale=1
  # The loading part serves this one: the release profile users get, the whole build dir kept.
  [ "$release" = release ] && { codesign=1; keep=1; }
  say "$label/$p: building$([ -n "$clone" ] && echo " in $clone")$([ -n "$codesign" ] && echo ' (release profile, kept for scripts/load)')"
  if [ -n "$clone" ]; then
    ALLOW_STALE_DEPS="$stale" NO_REACT_COMPILER="$nocompiler" CODESIGN="$codesign" KEEP_BUILD="$keep" \
      "${SHARED_NODE:-node}" "$SCRIPT_DIR/clones.ts" build --clone "$clone" --sha "$sha" --platform "$p" --label "$label" --out "$OUT" \
      < /dev/null > "$OUT/$label-$p.log" 2>&1
    rc=$?
  else
    machine_take "$label/$p"
    if [ "$p" = desktop-main ]; then
      ALLOW_DIRTY="$dirty" CODESIGN="$codesign" NODE_OPTIONS=--max-old-space-size=8192 \
        "${SHARED_NODE:-node}" "$SCRIPT_DIR/build-main.ts" "$REPO" "$label" "$OUT" "$sha" \
        < /dev/null > "$OUT/$label-$p.log" 2>&1
    else
      ALLOW_DIRTY="$dirty" NO_REACT_COMPILER="$nocompiler" ALLOW_STALE_DEPS="$stale" CODESIGN="$codesign" KEEP_BUILD="$keep" \
        NODE_OPTIONS=--max-old-space-size=8192 \
        "${SHARED_NODE:-node}" "$SCRIPT_DIR/build-one.ts" "$REPO" "$p" "$label" "$OUT" "$sha" "$OUT/babel-cache" \
        < /dev/null > "$OUT/$label-$p.log" 2>&1
    fi
    rc=$?
    machine_free
  fi
  if [ $rc -ne 0 ] || ! grep -q '^OK ' "$OUT/$label-$p.log"; then
    say "[FAIL] $label/$p (exit $rc) — see $OUT/$label-$p.log"
    grep -E 'FATAL|ERROR in|Module not found|Error:' "$OUT/$label-$p.log" | head -15 | tee -a "$LOG"
    return 1
  fi
  say "$(grep '^OK ' "$OUT/$label-$p.log")"
}

# INSTALLED_FOR: the tree (sha, or "worktree") node_modules was last installed for.
STASHED=0; INSTALLED_FOR=""; REGEN_FOR=""; CHECKED_OUT=""; PARKED=""
START_KEY="$START_SHA"; [ "$WORKTREE" = 1 ] && START_KEY=worktree
restore() {
  trap - EXIT INT TERM
  local head_ref
  head_ref="$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)"
  if [ "$head_ref" != "$START_REF" ]; then
    if git checkout -q "$START_REF" 2>>"$LOG"; then say "[restore] back on $START_REF ($(git rev-parse --short HEAD))"
    else say "[restore] FAILED — recover with: git checkout $START_REF"; fi
  fi
  if [ "$STASHED" = 1 ]; then
    if [ "$(git rev-parse HEAD)" = "$START_SHA" ] && git stash pop -q 2>>"$LOG"; then
      say "[restore] uncommitted changes restored from the stash"
    else
      say "[restore] FAILED to pop the stash — your changes are safe in: git stash list"
    fi
  fi
  # The restored tree gets its own install too, so other sessions sharing node_modules find it
  # matching the checkout they see. Not under the machine lock: putting the user's checkout back must not
  # wait behind another session's run (a run that stopped mid-install still holds it here).
  if [ "$INSTALL" = 1 ] && [ -n "$INSTALLED_FOR" ] && [ "$INSTALLED_FOR" != "$START_KEY" ]; then
    if yarn_install restore; then INSTALLED_FOR="$START_KEY"
    else say "[restore] node_modules does not match the restored checkout — run yarn install --immutable"; fi
  fi
  if [ -n "$REGEN_FOR" ] && [ "$REGEN_FOR" != "$START_KEY" ]; then
    regen_message_system restore || say "[restore] run: yarn workspace @suite-common/message-system build:lib"
  fi
  for d in $PARKED; do
    rm -rf "${REPO:?}/$d"
    if [ -e "$(parked_as "$d")" ]; then
      mv "$(parked_as "$d")" "$REPO/$d" && say "[restore] put back the pre-existing $d"
    fi
  done
  git status --porcelain > "$OUT/status-after.txt"
  if diff -q "$OUT/status-before.txt" "$OUT/status-after.txt" >/dev/null; then
    say "[restore] git status identical to the start"
  else
    say "[restore] WARNING git status differs from the start:"
    diff "$OUT/status-before.txt" "$OUT/status-after.txt" | tee -a "$LOG"
  fi
}

# --- run ------------------------------------------------------------------------------------------
say "=== suite-bundle-ab: $(for s in "${SIDES[@]}"; do IFS='|' read -r l sha m v <<< "$s"; printf '%s=%s%s%s ' "$l" "$(git rev-parse --short "$sha")" "$([ "$m" = worktree ] && echo '+worktree')" "$([ "$v" = no-react-compiler ] && echo '(compiler off)')"; done)platforms='$PLATFORMS'"
say "out: $OUT"
if [ -n "$CLONES" ]; then
  say "if this run is killed: node $SCRIPT_DIR/clones.ts restore --clone <clone> puts a parked build dir back (the next build does it by itself)"
else
  say "if this run is killed: git checkout $START_REF$([ "$WORKTREE" = 1 ] && echo ' && git stash pop'), then move $OUT/orig/<build dir with / as _> back$([ "$INSTALL" = 1 ] && echo ', then yarn install --immutable')"
fi

trap restore EXIT
trap 'exit 130' INT TERM

if [ -n "$CLONES" ]; then
  # Nothing in the working tree changes: each side is prepared and built in its own clone.
  for side in "${SIDES[@]}"; do
    IFS='|' read -r label sha mode variant <<< "$side"
    clone_args=(prepare --sha "$sha" --source "$CLONES" --platforms "$PLATFORMS")
    [ "$INSTALL" = 0 ] && clone_args+=(--no-install)
    say "$label: preparing a clone of $(git rev-parse --short "$sha") (--clones $CLONES)"
    "${SHARED_NODE:-node}" "$SCRIPT_DIR/clones.ts" "${clone_args[@]}" < /dev/null > "$OUT/clone-$label.log" 2>&1
    rc=$?
    sed 's/^/    /' "$OUT/clone-$label.log" | grep -v '^    CLONE=' | tee -a "$LOG"
    clone="$(sed -n 's/^CLONE=//p' "$OUT/clone-$label.log" | tail -1)"
    if [ $rc -ne 0 ] || [ -z "$clone" ]; then say "ABORT no clone for $label (exit $rc) — see $OUT/clone-$label.log"; exit 1; fi
    for p in $PLATFORMS; do build "$label" "$p" "$sha" "$mode" "$variant" "" "$clone" || exit 1; done
    if [ "$LOAD" = 1 ] && [ "$variant" = as-configured ]; then
      for p in $LOAD_PLATFORMS; do build "$label-release" "$p" "$sha" "$mode" "$variant" release "$clone" || exit 1; done
    fi
  done
fi

# Park pre-existing build output instead of deleting it: it can belong to another session.
PARK_PLATFORMS="$PLATFORMS"
[ "$LOAD" = 1 ] && case " $PARK_PLATFORMS " in *" web "*) ;; *) PARK_PLATFORMS="web $PARK_PLATFORMS" ;; esac
[ -z "$CLONES" ] && for p in $PARK_PLATFORMS; do
  for d in $(build_dirs "$p"); do
    if [ -e "$REPO/$d" ]; then
      mv "$REPO/$d" "$(parked_as "$d")" || { say "ABORT could not park $d"; exit 1; }
      say "parked the pre-existing $d"
    fi
    PARKED="$PARKED $d"
  done
done

[ -z "$CLONES" ] && for side in "${SIDES[@]}"; do
  IFS='|' read -r label sha mode variant <<< "$side"
  if [ "$mode" = checkout ]; then
    # In --worktree mode the dirty changes ARE the thing under test, so set them aside first.
    if [ "$WORKTREE" = 1 ] && [ "$STASHED" = 0 ]; then
      git stash push -q -m "suite-bundle-ab baseline $(date +%T)" 2>>"$LOG" || { say "ABORT git stash failed"; exit 1; }
      STASHED=1
      say "stashed the uncommitted changes for the baseline build(s)"
    fi
    if [ "$CHECKED_OUT" != "$sha" ]; then
      git checkout -q --detach "$sha" 2>>"$LOG" || { say "ABORT checkout of $label ($sha) failed"; exit 1; }
      CHECKED_OUT="$sha"
      say "checked out $label=$(git rev-parse --short HEAD) $(git log -1 --format=%s | cut -c1-72)"
    fi
  fi
  [ "$(git rev-parse HEAD)" = "$sha" ] || { say "ABORT HEAD is not $label ($sha)"; exit 1; }
  # Install for every tree this run switches to, so each side builds with its own lockfile's
  # dependency tree (the same sha built twice, e.g. the compiler control, needs no second install).
  key="$sha"; [ "$mode" = worktree ] && key=worktree
  need_install=0; [ "$INSTALL" = 1 ] && [ "$INSTALLED_FOR" != "$key" ] && need_install=1
  need_regen=0; [ "$REGEN_FOR" != "$key" ] && need_regen=1
  if [ "$need_install" = 1 ] || [ "$need_regen" = 1 ]; then
    # The install and the message-system build hold the machine like the builds do: a cold or online install uses
    # minutes of CPU and disk, which another session's timed run would measure.
    machine_take "$label/install"
    if [ "$need_install" = 1 ]; then
      # Recorded before the attempt: a failed install may have relinked node_modules already, and
      # the restore then has to install for the starting tree.
      INSTALLED_FOR="$key"
      yarn_install "$label" || exit 1
    fi
    if [ "$need_regen" = 1 ]; then
      REGEN_FOR="$key"
      regen_message_system "$label" || exit 1
    fi
    machine_free
  fi
  for p in $PLATFORMS; do build "$label" "$p" "$sha" "$mode" "$variant" || exit 1; done
  if [ "$LOAD" = 1 ] && [ "$variant" = as-configured ]; then
    for p in $LOAD_PLATFORMS; do build "$label-release" "$p" "$sha" "$mode" "$variant" release || exit 1; done
  fi
done
say "=== builds done"

report() { # old new [platforms]
  echo
  echo "## $1 → $2"
  "${SHARED_NODE:-node}" "$SCRIPT_DIR/compare.ts" "$OUT" "$1" "$2" ${3:-$PLATFORMS}
}
{
  report old new
  [ -n "$BASE_SHA" ] && report base new
  [ "$CONTROL" = 1 ] && report new-nocompiler new
  if [ "$LOAD" = 1 ]; then
    echo
    echo "_The release-profile builds below are what scripts/load serves and launches; the delta should match the one above._"
    case " $LOAD_PLATFORMS " in
      *" desktop "*) report old-release new-release "web desktop"
        "${SHARED_NODE:-node}" "$SCRIPT_DIR/mainsize.ts" "$OUT" old-release new-release ;;
      *) report old-release new-release web ;;
    esac
  fi
} > "$OUT/report.md" 2>&1
cat "$OUT/report.md"
say "report, run log, per-build summaries and emitted JS: $OUT"
if [ "$LOAD" = 1 ]; then
  say "loading part (outside the sandbox, in the background; see SKILL.md):"
  say "  node $SCRIPT_DIR/load/prep.ts --out $OUT --device       # remembered-wallet profile (emulator)"
  say "  node $SCRIPT_DIR/load/prep.ts --out $OUT                # consent-only profile (connect screen)"
  case " $LOAD_PLATFORMS " in *" desktop "*)
    say "  node $SCRIPT_DIR/load/prep.ts --out $OUT --platform desktop --device   # desktop remembered-wallet profile" ;;
  esac
  say "  node $SCRIPT_DIR/load/plan.ts --out $OUT$([ "$LOAD_PLATFORMS" != web ] && echo ' --platform both') && node $SCRIPT_DIR/load/agg.ts --out $OUT"
fi
