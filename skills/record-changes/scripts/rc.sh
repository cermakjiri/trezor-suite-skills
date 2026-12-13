#!/usr/bin/env bash
# record-changes rig: one scripted UI flow replayed on a production build without a change ("before") and on one
# with it ("after"), recorded with a visible pointer, the visible state dumped after every step and compared.
# Run from inside the trezor-suite worktree, as ONE plain command with the sandbox OFF (Docker, localhost, Chrome):
#   bash ~/.claude/skills/record-changes/scripts/rc.sh <cmd> <WORK> …
# WORK is a task dir under /private/tmp/claude/ (it survives a session restart; the session scratchpad does not).
#
#   rc.sh init <WORK>                    folders, flows/lib.mjs, the setup templates (setup.mjs with the emulator,
#                                        setup-synthetic.mjs seeding a named state, RC_DEVICE=none) and the flow template; checks what
#                                        the rig needs
#   rc.sh pair <WORK> <web|desktop> <pair> <before-rev> [after-rev]
#                                        builds both revisions (after defaults to HEAD) in the build cache every
#                                        skill shares (shared/builds.ts, profile plain: a clone per commit, this
#                                        checkout never switched) and keeps them under the labels <pair>-before
#                                        and <pair>-after (run_in_background, minutes). A build of HEAD needs a
#                                        clean tracked tree.
#   rc.sh build <WORK> <web|desktop> <label> [rev]
#                                        builds one revision and keeps it (a rebuilt "after" once a fix landed)
#   rc.sh use <WORK> <web|desktop> <label>
#                                        the clone a label runs from (`run` starts the app there)
#   rc.sh ls <WORK>                      kept builds with their commits and clones, flows, dumps and clips
#   rc.sh behind <rev> [target]          how far <rev> is behind the target branch (default origin/develop) and
#                                        whether to suggest a rebase first (exit 3 when over RC_BEHIND_MAX)
#   rc.sh env up [--pull]                Docker Desktop if needed, then the machine's one trezor-user-env container
#                                        (emulator, bridge 21328, websocket API 9001, the regtest ports); --pull
#                                        fetches the image the repo pins when it is not pulled
#   rc.sh env regtest-reset              a fresh regtest bitcoind + blockbook (http://localhost:19121) beside tenv
#   rc.sh env electrs-reset              a fresh electrs regtest chain on 127.0.0.1:50001 (desktop only)
#   rc.sh env electrs-fund <bcrt1…> <btc> | electrs-mine
#   rc.sh env ws '<json>' …              raw tenv commands: '{"type":"regtest-mine-blocks","block_amount":1}'
#   rc.sh env info | down
#   rc.sh run <WORK> <web|desktop> <label> <setup.mjs|-> [flow-<flow>.mjs …]
#                                        clean state (apps of this WORK quit, fresh profile, wiped emulator, fresh
#                                        chain) → the kept build → setup → each flow captured. For the label
#                                        <pair>-before it leaves <WORK>/out/<pair>-<flow>-before.mp4 (and/or
#                                        <pair>-<flow>-before.<step>.png) and .json.
#                                        With no flow it stops after setup and leaves the app up on CDP :9222.
#   rc.sh trial <WORK> <web|desktop> <flow-<flow>.mjs>
#                                        runs a flow against the app `run` left up, unrecorded, for writing it;
#                                        its dump goes to <WORK>/out/trial-<flow>.json
#   rc.sh compare <WORK> <pair> <flow>   the two dumps of a flow: identical, or the values that differ (exit 1)
#   rc.sh collect <WORK> <dir>           copies clips, screenshots and dumps into <dir> inside the worktree (the MCP
#                                        upload reads only files under the workspace root; use the gitignored tmp/)
#   rc.sh quit <WORK>                    closes the apps this WORK started and frees the heavy-work lock
#
# Names: <pair> and <flow> are lowercase letters, digits and dashes, and "<pair>-<flow>-before" must fit 48
# characters (the recorder's limit). Env for `run`: RC_CAPTURE (`clip` default, `shots` for PNG screenshots via shot()
# with no mp4 recorder, or `both`), RC_DEVICE (emulator model, default T2T1; `none` for no
# device: the app kept off the bridge, web by blocking its URLs, desktop by holding the emulator stopped), RC_STATE
# (the named state setup-synthetic.mjs seeds, with SUITE_STATES_CHECKOUT where the states are), RC_DEVICE_KEEP=1 (use the running emulator as it is: no wipe, no re-seed), RC_CHAIN (`regtest`,
# `electrs` or both, comma separated: a fresh chain before the run; default none =
# live backends), RC_SECONDS (longest clip, 5–600, default 300), RC_CSP (web, default `deployed`).
# The helpers that build, serve, launch and record (web-e2e.sh, desktop-e2e.sh, tenv.sh, the recorder) are the suite-skills
# repo's shared/e2e/ (RC_E2E_SCRIPTS overrides; scripts/e2e/ keeps wrappers at their old paths). Several sessions share
# the machine: a run waits for the machine-wide heavy-work lock (other sessions' builds, checks, timed sessions) and,
# with a device or a chain, for the emulator; `[lock] waiting … held by:` lines name the holder.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# shared/ is found from this file's real path: the skill is reached through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
# shellcheck source=../../../shared/heavy-lock.sh
source "$SHARED/heavy-lock.sh"
E2E="${RC_E2E_SCRIPTS:-$SHARED/e2e}"
ELECTRS="${RC_ELECTRS_NAME:-rc-electrs}"
CMD="${1:-}"
[ $# -eq 0 ] || shift

die() { echo "FATAL: $1" >&2; exit "${2:-2}"; }
step() { echo; echo "== $* =="; }
abs() { case "$1" in /*) printf '%s\n' "$1" ;; *) printf '%s\n' "$PWD/$1" ;; esac; }

# How far a revision is behind the target branch. A clip of a stale base proves little about what will merge,
# and an old base may need packages the main checkout's yarn cache lacks (the build fetches them). Prints a rebase
# suggestion past the limit.
behind_check() {
  local rev="$1" target="${2:-origin/develop}" max="${RC_BEHIND_MAX:-100}" n days base
  git -C "$WT" rev-parse -q --verify "$rev^{commit}" >/dev/null || { echo "behind: unknown revision $rev" >&2; return 2; }
  git -C "$WT" rev-parse -q --verify "$target^{commit}" >/dev/null || { echo "behind: unknown target $target (fetch it)" >&2; return 2; }
  base="$(git -C "$WT" merge-base "$rev" "$target")"
  n="$(git -C "$WT" rev-list --count "$rev..$target")"
  days=$(( ( $(git -C "$WT" log -1 --format=%ct "$target") - $(git -C "$WT" log -1 --format=%ct "$base") ) / 86400 ))
  echo "behind: $rev is $n commits ($days days) behind $target (merge-base ${base:0:11}; $target as last fetched)"
  if [ "$n" -gt "$max" ]; then
    echo "SUGGEST REBASE: more than $max commits behind. Recording an old base shows code that will not merge as is."
    echo "  Ask the user before rebasing (it rewrites the branch and needs a force-push); otherwise record and say"
    echo "  in the comment which base the clips ran on."
    return 3
  fi
}

# Processes other than the emulator container holding a connection to the bridge: another session's app.
bridge_clients() {
  lsof -nP -iTCP:21328 -sTCP:ESTABLISHED 2>/dev/null | awk 'NR>1 && $1 !~ /^com\.dock/ {print $1"("$2")"}' | sort -u | tr '\n' ' '
}

WT="$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null)" || die "run inside the trezor-suite worktree"

need_work() {
  WORK="${1:-}"
  case "$WORK" in
    *..*) die "no '..' in WORK" ;;
    /private/tmp/claude*/?*|/tmp/claude*/?*) ;;
    *) die "WORK must be a task dir under /private/tmp/claude/, for example /private/tmp/claude/pr-12345" ;;
  esac
  mkdir -p "$WORK/flows" "$WORK/out" "$WORK/logs" "$WORK/builds" || die "cannot create $WORK"
  WORK="$(cd "$WORK" && pwd)"
}

need_target() {
  TARGET="${1:-}"
  case "$TARGET" in
    web) DRIVER="$E2E/web-e2e.sh" ;;
    desktop) DRIVER="$E2E/desktop-e2e.sh" ;;
    *) die "the target is web or desktop" ;;
  esac
  [ -f "$DRIVER" ] || die "missing $DRIVER (shared/e2e of the suite-skills repo; RC_E2E_SCRIPTS overrides the folder)"
  OUT="$WORK/$TARGET"
  STORE="$WORK/builds/$TARGET"
  # The drivers name their machine hold after their OUT.
  case "$TARGET" in
    web) APP_KEY="web:$OUT" ;;
    *) APP_KEY="e2e:$OUT" ;;
  esac
}

need_label() {
  [[ "${1:-}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "a label is lowercase letters, digits and dashes"
  LABEL="$1"
}

# A build waits for the machine, which this WORK's own app (web or desktop) holds for as long as it is up: it would
# wait for `rc.sh quit` instead of building.
need_apps_down() {
  local k
  for k in "web:$WORK/web" "e2e:$WORK/desktop"; do
    heavy_holds "$k" && die "this WORK's app ($k) is up or starting and holds the machine a build needs: rc.sh quit $WORK first" 1
  done
  return 0
}

# use_clone <clone> <pid>: <pid> serves the clone's build (shared/lock.ts cloneUsers), so no build, builds rm or
# cleanup.mjs takes the clone from under it; unuse_clone <clone> <pid> once the process is done with it.
use_clone() {
  shared_node lock clone-user "$1" --pid "$2" --label "record-changes $LABEL ($TARGET)" --run "$WORK"
}
unuse_clone() { shared_node lock clone-user "$1" --pid "$2" --drop; }

# flow_name <file>: flow-send.mjs or flow-send.ts → send
flow_name() {
  local name
  name="$(basename "$1")"
  name="${name%.ts}"
  name="${name%.mjs}"
  name="${name#flow-}"
  [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "the flow file is flow-<flow>.ts or .mjs, <flow> in lowercase letters, digits and dashes: $1"
  printf '%s\n' "$name"
}

# The driver `run` started in the background (serve / run), by its pid file. Its process group goes too: a driver
# still queued on the heavy-work lock has no app yet, so the driver's own quit cannot stop it, and it would take
# the lock and the port long after this run gave up.
stop_driver() {
  local f="$1/driver.pid" pid
  [ -f "$f" ] || return 0
  pid="$(cat "$f")"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && echo "WARNING: the driver (pid $pid) did not stop" >&2
  fi
  # the clone it served is free again (a driver that did not stop keeps its entry)
  if [ -n "$pid" ] && [ -f "$1/clone" ] && ! kill -0 "$pid" 2>/dev/null; then
    unuse_clone "$(cat "$1/clone")" "$pid" >/dev/null
  fi
  rm -f "$f"
}

# Both apps of this WORK: either one would hold CDP :9222 and the heavy-work lock against the other.
quit_apps() {
  local d t
  for t in web desktop; do
    d="$WORK/$t"
    [ -d "$d" ] || continue
    # from the clone the app runs from (the driver knows its app by it), else this checkout
    (cd "$(cat "$d/clone" 2>/dev/null || echo "$WT")" && bash "$E2E/$t-e2e.sh" quit "$d" 2>&1 | tail -2)
    stop_driver "$d"
  done
}

# ---------------------------------------------------------------- kept builds (the shared build cache)
# A label names a build of one commit in the build cache every skill shares (shared/builds.ts): a clone of the main
# checkout per commit, built there, reused by any WORK and session. <WORK>/builds/<target>/<label>.rev and .clone say
# which; this checkout is never switched or rebuilt.
# Whether a kept desktop build has Suite's --bridge-port switch (trezor-suite 46181c7f25): its main bundle names it.
has_bridge_port_switch() {
  local d
  [ -n "${1:-}" ] || return 1
  for d in "$1/suite-app/desktop-app/dist" "$1/suite/desktop-app/dist" "$1/packages/suite-desktop/dist"; do
    [ -d "$d" ] && grep -rqsF -- bridge-port "$d" && return 0
  done
  return 1
}

label_clone() {
  local clone
  [ -f "$STORE/$LABEL.clone" ] || { echo "FATAL: no kept $TARGET build $LABEL (rc.sh ls $WORK; rc.sh pair or build makes one)" >&2; return 1; }
  clone="$(cat "$STORE/$LABEL.clone")"
  if [ ! -d "$clone" ] || ! shared_node builds path "$(basename "$clone")" --target "$TARGET" >/dev/null 2>&1; then
    echo "FATAL: the $TARGET build of $LABEL is gone from the cache ($clone): rc.sh build $WORK $TARGET $LABEL $(cat "$STORE/$LABEL.rev")" >&2
    return 1
  fi
  printf '%s\n' "$clone"
}

# A run holds the machine (and with a device or a chain the emulator) from before it touches the build folder until
# its driver has the app up and takes them over; if it stops before that, they are freed here.
RC_HOLD=""
hold_machine_and_emulator() { # key, then whether the emulator is needed (1/0)
  local out rc
  RC_HOLD="$1"
  while :; do
    # First another session's app or exploration on :9222, waited for before the machine and never while holding it
    # (the driver takes the port once the device is up), then the machine.
    step "CDP port 9222, then the machine"
    app_machine_take "$RC_HOLD" "record-changes $LABEL ($TARGET) in $WT" "$CDP_PORT_KEY"
    [ "$2" = 1 ] || return 0
    # The emulator without waiting while the machine is held (Q1): when another session has it, the machine goes back
    # until the emulator is free, then both are taken again.
    step "emulator"
    out="$(shared_node lock acquire "$TENV_EMULATOR_KEY" "record-changes $LABEL in $WORK" --lock emulator --pid "$$" \
      ${WT:+--wt "$WT"} --no-wait 2>&1)"
    rc=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    if [ "$rc" = 0 ]; then
      emulator_keepalive "$TENV_EMULATOR_KEY"
      return 0
    fi
    case "$out" in *"[lock] BUSY"*) ;; *) exit "$rc" ;; esac
    heavy_keepalive_stop
    heavy_release "$RC_HOLD" >/dev/null
    echo "the emulator is busy ($(emulator_owner)): the machine goes back while this run waits for it"
    shared_node lock wait-free "$TENV_EMULATOR_KEY" --lock emulator || exit $?
  done
}
handed_over() {
  heavy_keepalive_stop
  emulator_keepalive_stop
  RC_HOLD=""
}
# shellcheck disable=SC2329 # called by the EXIT trap below
on_exit() {
  local key="$RC_HOLD"
  if [ -n "$key" ]; then
    handed_over
    # Stopped before the hand-over (a failure, or killed): a driver it started has re-entered these holds under the
    # same keys, and its app would run on without them. It goes first (its trap frees the port), then the holds.
    if [ -n "${WAIT_PID:-}" ]; then
      pkill -TERM -P "$WAIT_PID" 2>/dev/null
      kill "$WAIT_PID" 2>/dev/null
    fi
    stop_driver "$OUT"
    heavy_release "$key" >/dev/null
    emulator_release "$TENV_EMULATOR_KEY" >/dev/null
  fi
  [ -z "${RC_CMD_EMU:-}" ] || emulator_release "$RC_CMD_EMU" >/dev/null
  [ -z "${RC_CLONE_USED:-}" ] || unuse_clone "$RC_CLONE_USED" "$$" >/dev/null
}
trap on_exit EXIT

# build_at <rev or empty>: builds that revision (empty: HEAD) in the shared build cache (profile plain: no test knobs,
# as the drivers built it) and keeps it as $LABEL. HEAD's tracked tree must be clean, so the build has a commit to name.
build_at() {
  local rev="${1:-HEAD}" sha log rc clone
  sha="$(git -C "$WT" rev-parse --verify -q "$rev^{commit}")" || { echo "FATAL: unknown revision $rev" >&2; return 2; }
  if [ "$sha" = "$(git -C "$WT" rev-parse HEAD)" ] && [ -n "$(git -C "$WT" status --porcelain --untracked-files=no)" ]; then
    echo "FATAL: tracked changes in the worktree: commit them first, so the build has a commit to name" >&2
    return 2
  fi
  echo "== build $TARGET $LABEL @ ${sha:0:11}"
  log="$WORK/logs/build-$TARGET-$LABEL.log"
  # The build waits for the machine-wide heavy-work lock (other sessions' builds, checks and timed runs) and says so:
  # passed on as it comes, with the step lines; its last line is the clone.
  shared_node builds build "$sha" --target "$TARGET" --profile plain --repo "$WT" 2>&1 | tee "$log" |
    grep --line-buffered -E '\[lock\] waiting|cached|built in|done in|FATAL|rror'
  rc=${PIPESTATUS[0]}
  clone="$(tail -1 "$log")"
  if [ "$rc" -ne 0 ] || [ ! -d "$clone" ]; then echo "FATAL: the build failed, see $log" >&2; return 1; fi
  mkdir -p "$STORE" || return 1
  printf '%s\n' "$sha" > "$STORE/$LABEL.rev"
  printf '%s\n' "$clone" > "$STORE/$LABEL.clone"
  echo "kept $TARGET build $LABEL @ $sha ($clone)"
}

# ---------------------------------------------------------------- environment (containers)
ws() { shared_node tenv ws "$@"; }
# The container that serves the emulator API: whichever publishes 9001 (suite-tenv, another session's, a manual one).
tenv_name() { shared_node tenv serving 2>/dev/null; }
# Docker Desktop if needed, then the machine's one tenv container, suite-tenv (shared/tenv.ts).
tenv_up() { shared_node tenv up --profile rc --repo "$WT" "$@"; }
# A fresh regtest bitcoind + blockbook in the tenv container's network namespace, once blockbook is in sync (refused
# when the chain on 19121 is another container's: these skills never reset a chain they did not start).
regtest_reset() { shared_node tenv regtest --profile rc --fresh; }
# A standalone chain reset holds the emulator lease for the command and frees it on exit (inside a run, which passes
# its key down, it re-enters the run's hold and leaves it to the run).
RC_CMD_EMU=""
emulator_for_command() {
  shared_node lock acquire "${TENV_EMULATOR_KEY:-rc-env:$$}" "rc.sh env $SUB in $WT" --lock emulator --mode process --pid "$$" ||
    exit $?
  [ -n "${TENV_EMULATOR_KEY:-}" ] || RC_CMD_EMU="rc-env:$$"
}

electrs_image() {
  local img=rc-electrs-native:v0.9.7
  [ -z "${RC_ELECTRS_IMAGE:-}" ] || { echo "$RC_ELECTRS_IMAGE"; return 0; }
  [ "$(docker version -f '{{.Server.Arch}}' 2>/dev/null)" != amd64 ] || { echo ghcr.io/trezor/electrs:latest; return 0; }
  # ghcr.io/trezor/electrs is amd64 only and runs emulated here, so build the same image natively once
  if ! docker image inspect "$img" >/dev/null 2>&1; then
    echo "building $img natively (one time, ~6 min)" >&2
    docker build -q -t "$img" "$HERE/../assets/electrs" >/dev/null || { echo "FATAL: building $img failed" >&2; return 2; }
  fi
  echo "$img"
}

electrs_reset() {
  local image
  image="$(electrs_image)" || return 2
  docker rm -f "$ELECTRS" >/dev/null 2>&1
  docker run -d --name "$ELECTRS" -p 50001:50001 "$image" >/dev/null 2>&1 || return 2
  for _ in $(seq 1 90); do
    # not `docker logs | grep -q`: grep stops at the first match, docker logs gets SIGPIPE, and pipefail fails the test
    if grep -q 'serving Electrum RPC\|finished full compaction' < <(docker logs "$ELECTRS" 2>&1) && nc -z 127.0.0.1 50001 2>/dev/null; then
      echo "electrs ready on 127.0.0.1:50001"
      return 0
    fi
    sleep 2
  done
  echo "FATAL: electrs not ready" >&2
  docker logs --tail 5 "$ELECTRS" >&2
  return 1
}

electrs_cli() { docker exec "$ELECTRS" bitcoin-cli -regtest -rpcport=18021 -rpccookiefile=/root/.cookie -rpcwallet=tenv-test "$@"; }

case "$CMD" in
  init)
    need_work "${1:-}"
    printf "export * from '%s/lib.ts';\n" "$HERE" > "$WORK/flows/lib.mjs"
    printf "export * from '%s/lib.ts';\n" "$HERE" > "$WORK/flows/lib.ts"
    for f in setup.mjs setup-synthetic.mjs flow-example.mjs; do
      [ -f "$WORK/flows/$f" ] || cp "$HERE/../assets/$f" "$WORK/flows/$f"
    done
    echo "work dir: $WORK (flows/, out/, logs/, builds/)"
    for f in web-e2e.sh desktop-e2e.sh tenv.sh tenv-ws.mjs; do
      [ -f "$E2E/$f" ] || echo "MISSING: $E2E/$f (shared/e2e of the suite-skills repo)"
    done
    [ -x "${PERF_WEB_CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}" ] || echo "MISSING: Google Chrome (web flows)"
    command -v docker >/dev/null 2>&1 || echo "MISSING: docker (emulator, regtest, electrs)"
    exit 0
    ;;

  pair)
    need_work "${1:-}"; need_target "${2:-}"
    PAIR="${3:-}"; BEFORE="${4:-}"; AFTER="${5:-}"
    [ -n "$BEFORE" ] || die "usage: rc.sh pair <WORK> <web|desktop> <pair> <before-rev> [after-rev]"
    need_apps_down
    behind_check "${AFTER:-HEAD}" "${RC_TARGET_BRANCH:-origin/develop}"
    need_label "$PAIR-before"; build_at "$BEFORE" || exit 1
    need_label "$PAIR-after"; build_at "$AFTER" || exit 1
    ;;

  build)
    need_work "${1:-}"; need_target "${2:-}"; need_label "${3:-}"
    need_apps_down
    build_at "${4:-}" || exit 1
    ;;

  behind)
    [ -n "${1:-}" ] || die "usage: rc.sh behind <rev> [target, default origin/develop]"
    behind_check "$1" "${2:-origin/develop}"; exit $?
    ;;

  use)
    # kept builds are not copied anywhere any more: `run` starts the app from the label's clone
    need_work "${1:-}"; need_target "${2:-}"; need_label "${3:-}"
    CLONE="$(label_clone)" || exit 1
    echo "$TARGET build $LABEL @ $(cat "$STORE/$LABEL.rev"): $CLONE (rc.sh run starts the app from it)"
    ;;

  ls)
    need_work "${1:-}"
    for t in web desktop; do
      for rev in "$WORK/builds/$t"/*.rev; do
        [ -e "$rev" ] || continue
        echo "build $t $(basename "$rev" .rev) @ $(cat "$rev") $(cat "${rev%.rev}.clone" 2>/dev/null)"
      done
    done
    ls -la "$WORK/flows" "$WORK/out" 2>/dev/null
    ;;

  env)
    SUB="${1:-}"
    [ $# -eq 0 ] || shift
    case "$SUB" in
      up)
        case "${1:-}" in "" | --pull) ;; *) die "usage: rc.sh env up [--pull]" ;; esac
        tenv_up "$@" || exit $?
        ;;
      regtest-reset) emulator_for_command; regtest_reset || exit $? ;;
      electrs-reset) emulator_for_command; electrs_reset || exit $? ;;
      electrs-fund)
        [[ "${1:-}" =~ ^bcrt1[0-9a-z]+$ && "${2:-}" =~ ^[0-9.]+$ ]] || die "usage: rc.sh env electrs-fund <bcrt1 address> <btc>"
        electrs_cli sendtoaddress "$1" "$2"
        ;;
      electrs-mine) electrs_cli -generate 1 | tr -d ' \n'; echo ;;
      ws) ws "$@" ;;
      info)
        docker info --format 'docker {{.ServerVersion}}' 2>&1 | tail -1
        docker ps -a --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}'
        ;;
      down)
        # refused while another session holds the emulator (--force removes them anyway)
        shared_node tenv down --profile rc ${1:+"$1"} || exit $?
        if docker rm -f "$ELECTRS" >/dev/null 2>&1; then echo "removed $ELECTRS"; fi
        ;;
      *) die "rc.sh env up [--pull] | regtest-reset | electrs-reset | electrs-fund <addr> <btc> | electrs-mine | ws '<json>'… | info | down [--force]" ;;
    esac
    ;;

  run)
    need_work "${1:-}"; need_target "${2:-}"; need_label "${3:-}"
    [ $# -ge 4 ] || die "usage: rc.sh run <WORK> <web|desktop> <label> <setup.mjs|-> [flow-<flow>.mjs …]"
    SETUP="$4"
    shift 4
    PAIR="$LABEL"; VARIANT=""
    case "$LABEL" in
      *-before) PAIR="${LABEL%-before}"; VARIANT=before ;;
      *-after) PAIR="${LABEL%-after}"; VARIANT=after ;;
    esac
    CAPTURE="${RC_CAPTURE:-clip}"
    case "$CAPTURE" in clip | shots | both) ;; *) die "RC_CAPTURE is clip, shots or both, not '$CAPTURE'" ;; esac
    SECONDS_MAX="${RC_SECONDS:-300}"
    [[ "$SECONDS_MAX" =~ ^[0-9]+$ ]] && [ "$SECONDS_MAX" -ge 5 ] && [ "$SECONDS_MAX" -le 600 ] || die "RC_SECONDS is 5–600 (the recorder's limit); split a longer flow"
    FLOWS=()
    CLIPS=" "
    for f in "$@"; do
      [ -f "$f" ] || die "no such flow: $f"
      # `die` inside $(…) only leaves the subshell: stop here too
      name="$(flow_name "$f")" || exit 2
      clip="$PAIR-$name${VARIANT:+-$VARIANT}"
      [ "$CAPTURE" = shots ] || [ ${#clip} -le 48 ] || die "the clip name $clip is over 48 characters (the recorder's limit): shorten the pair or the flow name"
      case "$CLIPS" in *" $clip "*) die "two flows record as $clip (the second would replace the first's clip and dump): name them apart" ;; esac
      CLIPS="$CLIPS$clip "
      FLOWS+=("$(abs "$f")")
    done
    # Nothing from an earlier run may pass as this run's evidence, also for flows a run that fails never reaches.
    for clip in $CLIPS; do
      rm -f "$OUT/evidence/$clip.mp4" "$WORK/out/$clip.mp4" "$WORK/out/$clip.json" "$WORK/out/$clip".*.png
    done
    if [ "$SETUP" != - ]; then
      [ -f "$SETUP" ] || die "no such setup script: $SETUP"
      SETUP="$(abs "$SETUP")"
    elif [ "$TARGET" = web ] && [ ${#FLOWS[@]} -gt 0 ]; then
      # A fresh Chrome sits on about:blank, and the recorder attaches to the app's page.
      die "a recorded web flow needs a setup script that opens the app (to record onboarding itself: a setup that only does page.goto(APP))"
    fi
    DEVICE="${RC_DEVICE:-T2T1}"
    # regtest, electrs or both, comma separated; a misspelt one would hold the emulator and reset no chain
    CHAIN=""
    RC_CHAIN="${RC_CHAIN:-}"
    for c in ${RC_CHAIN//[, ]/ }; do
      case "$c" in regtest | electrs) ;; *) die "RC_CHAIN is regtest, electrs or both (regtest,electrs), not '$RC_CHAIN'" ;; esac
      CHAIN="$CHAIN${CHAIN:+,}$c"
    done
    export RC_WORK="$WORK" RC_TARGET="$TARGET" RC_VARIANT="$VARIANT" RC_E2E_SCRIPTS="$E2E" RC_SH="$HERE/rc.sh" RC_WT="$WT"
    # the desktop app with Suite's automation tools on (--automation-tools; a runtime gate, off in codesign builds):
    # setups seed through suite.seed, as web turns them on from its init script
    export E2E_AUTOMATION_TOOLS=1

    # This WORK's emulator lease and CDP port 9222 (which the drivers hold while its app is up) go by its own keys.
    export TENV_EMULATOR_KEY="rc:$WORK" CDP_PORT_KEY="rc:$WORK"
    step "quit this WORK's apps"
    quit_apps
    # Before anything touches the build folder, the emulator or a chain: the machine-wide heavy-work lock under the key
    # the driver takes it with (it re-enters it), then, with a device or a chain, the emulator (the lock order every
    # skill follows). Another session's build, check or timed run, and another session's device, wait for this run.
    NEED_EMULATOR=0
    if [ "$DEVICE" != none ] || [ -n "$CHAIN" ]; then NEED_EMULATOR=1; fi
    # RC_DEVICE=none keeps the app off the bridge, so another session's emulator never shows up in it (as suite-states'
    # seed mode does): web blocks the bridge's URLs below; desktop, whose main process reaches the bridge where CDP
    # cannot block it, runs its own bridge on 21338 when its build has the --bridge-port switch (the driver passes
    # E2E_BRIDGE_PORT), else holds the emulator with the emulator stopped.
    OWN_BRIDGE=""
    if [ "$DEVICE" = none ] && [ "$TARGET" = desktop ]; then
      if has_bridge_port_switch "$(cat "$STORE/$LABEL.clone" 2>/dev/null)"; then
        OWN_BRIDGE=21338
        export E2E_BRIDGE_PORT="$OWN_BRIDGE"
      else
        NEED_EMULATOR=1
      fi
    fi
    hold_machine_and_emulator "$APP_KEY" "$NEED_EMULATOR"
    step "build"
    CLONE="$(label_clone)" || exit 1
    use_clone "$CLONE" "$$" || die "cannot register in $CLONE/.perf-ab-users"
    RC_CLONE_USED="$CLONE"
    echo "using $TARGET build $LABEL @ $(cat "$STORE/$LABEL.rev") ($CLONE)"
    mkdir -p "$OUT" || die "cannot create $OUT"
    printf '%s\n' "$CLONE" > "$OUT/clone"
    # the drivers serve and run the app from its clone, and setup and flows take the clone's Playwright
    cd "$CLONE" || die "cannot enter $CLONE"
    if [ "$DEVICE" != none ] || [ -n "$CHAIN" ]; then
      # A regtest chain lives in the tenv container's network namespace, so tenv comes first. A running
      # emulator (this rig's, tenv.sh's or another session's) is reused; with none, this rig starts its own.
      # A second, parallel one is not possible: Suite always talks to the bridge on 21328.
      if [ -n "$(tenv_name)" ]; then echo "reusing the running emulator container $(tenv_name)"; else step "tenv"; tenv_up || exit 1; fi
    fi
    if [ "$DEVICE" != none ]; then
      # This WORK's apps were just quit, so any client left on the bridge is another session's app.
      OTHERS="$(bridge_clients)"
      [ -z "$OTHERS" ] || echo "WARNING: the bridge is in use by $OTHERS. That session and this run share one emulator: whichever wipes or re-seeds it next disconnects the other's app. Say so in the report; re-record if the clip shows a disconnect."
    fi
    case ",$CHAIN," in *,regtest,*) step "fresh regtest chain"; regtest_reset || exit 1 ;; esac
    case ",$CHAIN," in *,electrs,*) step "fresh electrs chain"; electrs_reset || exit 1 ;; esac
    if [ "$DEVICE" != none ] && [ "${RC_DEVICE_KEEP:-}" = 1 ]; then
      step "device: the running emulator as it is (RC_DEVICE_KEEP=1, not wiped)"
      LISTED="$(bash "$E2E/tenv.sh" enumerate "http://localhost:${PERF_WEB_PORT:-8000}" 2>&1 | tail -1)"
      echo "$LISTED"
      case "$LISTED" in *path*) ;; *) die "RC_DEVICE_KEEP=1 but the bridge lists no device; run without it to start and seed one" 1 ;; esac
    elif [ "$DEVICE" != none ]; then
      # Before the desktop app starts: it runs its own bridge on 21328 only when nothing answers there.
      step "device $DEVICE (wiped, all-all seed)"
      bash "$E2E/tenv.sh" device "$DEVICE" 2>&1 | tail -1
      [ "${PIPESTATUS[0]}" -eq 0 ] || die "the emulator did not start" 1
    elif [ "$TARGET" = desktop ] && [ -n "$OWN_BRIDGE" ]; then
      step "no device: the app's own bridge on :$OWN_BRIDGE (--bridge-port), off tenv's :21328"
    elif [ "$TARGET" = desktop ] && [ -n "$(tenv_name)" ]; then
      step "no device: the emulator stopped while this run holds it (the app finds none on the bridge)"
      ws '{"type":"emulator-stop"}' >/dev/null || die "could not stop the emulator" 1
    fi
    step "start $TARGET"
    # `wait` below starts beside the driver and trusts these files: the previous app's must be gone first, or it could
    # take them for this one's (the drivers clear them too, but only once they get that far).
    rm -f "$OUT/electron.log"
    if [ -f "$OUT/chrome.pid" ] && ! kill -0 "$(cat "$OUT/chrome.pid")" 2>/dev/null; then rm -f "$OUT/chrome.pid"; fi
    # Job control keeps the app alive after this script returns; bash only (zsh refuses `set -m` here).
    set -m
    if [ "$TARGET" = web ]; then
      APP_LOG="$WORK/logs/serve-$LABEL.log"
      PERF_WEB_CSP="${RC_CSP:-deployed}" nohup bash "$DRIVER" serve "$OUT" > "$APP_LOG" 2>&1 &
    else
      APP_LOG="$WORK/logs/run-$LABEL.log"
      nohup bash "$DRIVER" run "$OUT" > "$APP_LOG" 2>&1 &
    fi
    echo $! > "$OUT/driver.pid"
    disown
    set +m
    # the driver serves the clone for the app's whole life
    use_clone "$CLONE" "$(cat "$OUT/driver.pid")" || die "cannot register in $CLONE/.perf-ab-users"
    # `wait` polls for the port, CDP and the browser; it cannot tell that the driver already gave up (a port held by
    # someone else still answers). So watch the driver beside it and stop at once when it exits.
    WAIT_LOG="$WORK/logs/wait-$LABEL.log"
    rm -f "$OUT/wait.rc"
    ( bash "$DRIVER" wait "$OUT" > "$WAIT_LOG" 2>&1; echo $? > "$OUT/wait.rc" ) &
    WAIT_PID=$!
    disown
    until [ -f "$OUT/wait.rc" ]; do
      if ! kill -0 "$(cat "$OUT/driver.pid")" 2>/dev/null; then
        pkill -TERM -P "$WAIT_PID" 2>/dev/null
        kill "$WAIT_PID" 2>/dev/null
        rm -f "$OUT/driver.pid"
        why="$(grep -m1 -E 'FATAL|TIMEOUT' "$APP_LOG")"
        die "the app exited before it came up: ${why:-see $APP_LOG}" 1
      fi
      sleep 1
    done
    tail -1 "$WAIT_LOG"
    if [ "$(cat "$OUT/wait.rc")" != 0 ]; then
      # A driver still queued on the lock would take it, and the port, long after this run gave up.
      stop_driver "$OUT"
      die "the app did not come up: $(tail -1 "$WAIT_LOG"); see $WORK/logs/" 1
    fi
    # The driver holds the machine (and the emulator) from here, and frees them when its app quits.
    handed_over
    if [ -n "$OWN_BRIDGE" ]; then
      # the main log proves the port: `bridge: Starting (Test: No, port: 21338)`
      own_bridge_logged() { grep -qE "Starting \(Test: [A-Za-z]+, port: $OWN_BRIDGE\)" "$OUT/electron.log" 2>/dev/null; }
      for _ in $(seq 1 20); do own_bridge_logged && break; sleep 0.5; done
      if ! own_bridge_logged; then
        stop_driver "$OUT"
        die "the app did not log its bridge starting on :$OWN_BRIDGE ($OUT/electron.log): it may be on tenv's :21328" 1
      fi
    fi
    if [ "$DEVICE" = none ] && [ "$TARGET" = web ]; then
      # Before setup opens the app: the keeper blocks the bridge's URLs in every page of this Chrome for its lifetime
      # (shared/app-keeper.ts, as suite-env launch does for a seeded state). It ends with the app.
      step "no device: the bridge blocked in the app"
      KEEPER_LOG="$OUT/keeper.log"
      : > "$KEEPER_LOG"
      set -m
      nohup "$SHARED_NODE" "$SHARED/app-keeper.ts" --out "$OUT" \
        --block 'http://127.0.0.1:21328/*' --block 'http://localhost:21328/*' > "$KEEPER_LOG" 2>&1 &
      disown
      set +m
      for _ in $(seq 1 60); do grep -q -E 'KEEPING|FATAL' "$KEEPER_LOG" && break; sleep 0.5; done
      grep -q KEEPING "$KEEPER_LOG" || die "the app keeper did not start, see $KEEPER_LOG" 1
    fi
    if [ "$SETUP" != - ]; then
      step "setup (not recorded)"
      node "$SETUP" || die "SETUP FAILED on $LABEL" 1
    fi
    if [ ${#FLOWS[@]} -eq 0 ]; then
      echo "no flow given: the app stays up on CDP :9222; rc.sh trial $WORK $TARGET <flow.mjs> runs a flow against it, rc.sh quit $WORK ends it"
      exit 0
    fi
    for flow in "${FLOWS[@]}"; do
      name="$(flow_name "$flow")" || exit 2
      stem="$PAIR-$name"
      clip="$stem${VARIANT:+-$VARIANT}"
      if [ "$CAPTURE" = shots ]; then
        step "capture screenshots $clip"
        (RC_FLOW="$name" RC_STEM="$stem" node "$flow")
        rc=$?
        [ "$rc" -eq 0 ] || die "FLOW $name FAILED on $LABEL" 1
        shopt -s nullglob
        shots=( "$WORK/out/$clip".*.png )
        shopt -u nullglob
        [ ${#shots[@]} -gt 0 ] || die "the flow $name saved no screenshots (call shot(page, '<step>') from flows/lib.mjs, or use RC_CAPTURE=clip)" 1
        [ -f "$WORK/out/$clip.json" ] || die "the flow $name wrote no dump (call dump() from flows/lib.mjs)" 1
        ls -la "${shots[@]}" "$WORK/out/$clip.json"
      else
        step "record $clip"
        bash "$DRIVER" record "$OUT" "$clip" "$SECONDS_MAX" | tail -1
        [ "${PIPESTATUS[0]}" -eq 0 ] || die "the recording did not start" 1
        sleep 1
        (RC_FLOW="$name" RC_STEM="$stem" node "$flow")
        rc=$?
        sleep 1
        bash "$DRIVER" record-stop "$OUT" 2>&1 | tail -3
        stopped=${PIPESTATUS[0]}
        [ ! -f "$OUT/evidence/$clip.mp4" ] || cp "$OUT/evidence/$clip.mp4" "$WORK/out/"
        [ "$rc" -eq 0 ] || die "FLOW $name FAILED on $LABEL (the clip up to the failure, if any, is in $WORK/out/)" 1
        [ "$stopped" -eq 0 ] && [ -f "$WORK/out/$clip.mp4" ] || die "the recording of $clip was not saved" 1
        [ -f "$WORK/out/$clip.json" ] || die "the flow $name wrote no dump (call dump() from flows/lib.mjs)" 1
        shopt -s nullglob
        shots=( "$WORK/out/$clip".*.png )
        shopt -u nullglob
        if [ "$CAPTURE" = both ] && [ ${#shots[@]} -eq 0 ]; then
          die "RC_CAPTURE=both but the flow $name saved no screenshots (call shot(page, '<step>') from flows/lib.mjs)" 1
        fi
        ls -la "$WORK/out/$clip.mp4" "${shots[@]}" "$WORK/out/$clip.json"
      fi
    done
    exit 0
    ;;

  trial)
    need_work "${1:-}"; need_target "${2:-}"
    [ -f "${3:-}" ] || die "usage: rc.sh trial <WORK> <web|desktop> <flow-<flow>.mjs>"
    FLOW_FILE="$(abs "$3")"
    name="$(flow_name "$FLOW_FILE")" || exit 2
    # Only this WORK's app of this target: whatever else is on :9222 is another session's (or this WORK's other
    # target). Its driver holds the port under rc:<WORK> and the machine under this target's app key.
    if ! cdp_holds "rc:$WORK" || ! heavy_holds "$APP_KEY"; then
      die "this WORK's $TARGET app is not up on CDP :9222 (rc.sh run $WORK $TARGET <label> <setup> starts it); :9222 is held by $(cdp_owner)" 1
    fi
    # A flow's rc('env', …) then runs inside this WORK's holds, as in `run`.
    export TENV_EMULATOR_KEY="rc:$WORK" CDP_PORT_KEY="rc:$WORK"
    export RC_WORK="$WORK" RC_TARGET="$TARGET" RC_VARIANT="" RC_E2E_SCRIPTS="$E2E" RC_SH="$HERE/rc.sh" RC_WT="$WT" RC_FLOW="$name" RC_STEM="trial-$name"
    # from the clone the app runs from: its Playwright
    (cd "$(cat "$OUT/clone" 2>/dev/null || echo "$WT")" && node "$FLOW_FILE") || die "the flow $name failed (the error is above)" 1
    ;;

  compare)
    need_work "${1:-}"
    [ -n "${3:-}" ] || die "usage: rc.sh compare <WORK> <pair> <flow>"
    "${SHARED_NODE:-node}" "$HERE/compare.ts" "$WORK/out/$2-$3-before.json" "$WORK/out/$2-$3-after.json"
    ;;

  collect)
    need_work "${1:-}"
    [ -n "${2:-}" ] || die "usage: rc.sh collect <WORK> <dir inside the worktree>"
    DEST="$(abs "$2")"
    case "$DEST" in "$WT"/*) ;; *) die "the folder must be inside the worktree ($WT), for example tmp/pr-12345" ;; esac
    mkdir -p "$DEST" || die "cannot create $DEST"
    for f in "$WORK/out"/*.mp4 "$WORK/out"/*.png "$WORK/out"/*.json; do
      [ -e "$f" ] || continue
      cp "$f" "$DEST/"
    done
    ls -la "$DEST"
    ;;

  quit)
    need_work "${1:-}"
    # the drivers free this WORK's emulator lease and CDP port with the machine
    export TENV_EMULATOR_KEY="rc:$WORK" CDP_PORT_KEY="rc:$WORK"
    quit_apps
    emulator_release "rc:$WORK" >/dev/null
    cdp_release "rc:$WORK" >/dev/null
    ;;

  *)
    sed -n '2,/^set -uo/p' "$0" | sed '$d'
    exit 2
    ;;
# `exit` on the line bash reads with `esac`: an edit to this file cannot feed stray bytes to a run that is still going.
esac; exit $?
