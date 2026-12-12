#!/usr/bin/env bash
# trezor-user-env (tenv) for the app checks: an emulated Trezor that the production apps reach through tenv's bridge
# on 127.0.0.1:21328, plus the `trezor-emulator` MCP that the same container serves on :9003/sse. Run from inside a
# git worktree, as ONE plain command with the sandbox OFF (Docker socket, host → localhost websocket):
# `bash <skill>/scripts/…/tenv.sh <cmd> …` (suite-env: scripts/, perf-code-splitting: scripts/, record-changes:
# scripts/e2e/; all run this file in shared/e2e/, which drives shared/tenv.ts).
#
#   tenv.sh up [--repo <dir>] [--pull]
#                                     Docker Desktop + the machine's one tenv container, suite-tenv (every suite skill
#                                     starts the same one, with every port they need; the image the trezor-suite repo's
#                                     e2e compose pins when it is pulled, else the newest local one with a warning;
#                                     --pull fetches the pin, ~5.5 GB; --repo or TENV_SUITE_REPO points at the
#                                     trezor-suite checkout when called from another repo, defaulting to this worktree);
#                                     reuses a container that already publishes 9001. Idempotent. Sessions started AFTER
#                                     this connect to the trezor-emulator MCP; earlier ones never do.
#   tenv.sh device [MODEL] [VERSION]  emulator-start MODEL (default T3T1) on VERSION (default 2-latest, 1-latest for
#                                     T1B1; `2-main` = firmware main, for features newer than the release), wiped,
#                                     screenshots on → bridge-stop → emulator-setup with the all-all test seed (no PIN
#                                     or passphrase) → bridge-start node-bridge → prints the devices the bridge lists.
#                                     Run it BEFORE desktop-e2e.sh run: the desktop app starts its own bridge on 21328
#                                     only when nothing answers there. Takes the emulator lease for this worktree first
#                                     (another session's wipe, re-seed or check waits for it, and this one waits for
#                                     theirs); the drivers' quit / release, or device-off, free it.
#   tenv.sh enumerate [ORIGIN]        the devices the bridge lists for ORIGIN (default http://localhost:8000)
#   tenv.sh firmwares [MODEL]         the firmware versions the container can start
#   tenv.sh yes | no                  press yes / no on the emulator
#   tenv.sh shot <file.png>           save the emulator screen (file under /private/tmp/claude-<uid>/ or build/e2e/)
#   tenv.sh ws '<json>' …             raw commands: '{"type":"emulator-press-yes"}', …
#   tenv.sh device-off                emulator-stop and free the lease; refused while another session holds the
#                                     emulator. The container and its bridge stay for the next session
#   tenv.sh down [--force]            remove suite-tenv (end of a batch); refused while another session holds the
#                                     emulator
#   tenv.sh status
#
# Never call docker or curl by hand for the device: those commands stop the session for an approval, the
# subcommands here do not. Env: TENV_NAME (container name, default suite-tenv; PERF_TENV_NAME too), TENV_PULL=1
# (as --pull), TENV_SUITE_REPO (default: this worktree, as --repo on `up`), PERF_TENV_SEED,
# TENV_EMULATOR_KEY (the emulator lease key; default tenv:<worktree>), the lock variables of shared/heavy-lock.sh.
set -uo pipefail

CMD="${1:-}"
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib.sh"
# shellcheck source=../heavy-lock.sh
source "$SHARED/heavy-lock.sh"
WT="$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null)" || { echo "FATAL: run inside the worktree" >&2; exit 2; }
SEED="${PERF_TENV_SEED:-all all all all all all all all all all all all}"
# One holder of the emulator at a time; the drivers and rc.sh pass theirs down in TENV_EMULATOR_KEY.
EMU_KEY="${TENV_EMULATOR_KEY:-tenv:$WT}"
export TENV_EMULATOR_KEY="$EMU_KEY"

ws() { shared_node tenv ws "$@"; }

case "$CMD" in
  up)
    shift
    SUITE_REPO="${TENV_SUITE_REPO:-$WT}"
    PULL_FLAG=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --pull)
          PULL_FLAG="--pull"
          shift
          ;;
        --repo)
          case "${2:-}" in ""|-*) echo "usage: tenv.sh up [--repo <dir>] [--pull]" >&2; exit 2 ;; esac
          SUITE_REPO="$2"
          shift 2
          ;;
        --repo=*)
          SUITE_REPO="${1#--repo=}"
          [ -n "$SUITE_REPO" ] || { echo "usage: tenv.sh up [--repo <dir>] [--pull]" >&2; exit 2; }
          shift
          ;;
        *)
          echo "usage: tenv.sh up [--repo <dir>] [--pull]" >&2
          exit 2
          ;;
      esac
    done
    shared_node tenv up --profile e2e --repo "$SUITE_REPO" ${PULL_FLAG:+"$PULL_FLAG"} || exit $?
    ws || exit 1
    echo "tenv ready: dashboard http://127.0.0.1:9002, MCP http://127.0.0.1:9003/sse"
    ;;

  device)
    MODEL="${2:-T3T1}"
    VERSION="${3:-}"
    # The old signature was `device [MODEL] [SEED]`: a third word with spaces is a seed.
    case "$VERSION" in *" "*) SEED="$VERSION"; VERSION="" ;; esac
    [ -n "$VERSION" ] || { VERSION=2-latest; [ "$MODEL" = T1B1 ] && VERSION=1-latest; }
    [[ "$MODEL" =~ ^[A-Z0-9]{4}$ ]] || { echo "usage: tenv.sh device [MODEL like T3T1] [VERSION like 2-latest]" >&2; exit 2; }
    [[ "$VERSION" =~ ^[0-9A-Za-z.-]+$ ]] || { echo "FATAL: bad VERSION '$VERSION'" >&2; exit 2; }
    [[ "$SEED" =~ ^[a-z\ ]+$ ]] || { echo "FATAL: PERF_TENV_SEED must be lowercase words" >&2; exit 2; }
    emulator_acquire "$EMU_KEY" "emulator $MODEL for $WT"
    ws "{\"type\":\"emulator-start\",\"model\":\"$MODEL\",\"version\":\"$VERSION\",\"wipe\":true,\"save_screenshots\":true}" \
      '{"type":"bridge-stop"}' \
      "{\"type\":\"emulator-setup\",\"mnemonic\":\"$SEED\",\"pin\":\"\",\"passphrase_protection\":false,\"label\":\"My Trevor\",\"needs_backup\":false}" \
      '{"type":"bridge-start","version":"node-bridge"}' || exit 1
    shared_node tenv enumerate "http://localhost:8000"
    ;;

  enumerate)
    ORIGIN="${2:-http://localhost:8000}"
    [[ "$ORIGIN" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || { echo "usage: tenv.sh enumerate [http://localhost:8000]" >&2; exit 2; }
    shared_node tenv enumerate "$ORIGIN"
    ;;

  firmwares)
    MODEL="${2:-}"
    [[ "$MODEL" =~ ^[A-Z0-9]{0,4}$ ]] || { echo "usage: tenv.sh firmwares [MODEL like T3T1]" >&2; exit 2; }
    TENV_LIST="${MODEL:-all}" ws
    ;;

  yes) ws '{"type":"emulator-press-yes"}' ;;
  no) ws '{"type":"emulator-press-no"}' ;;

  shot)
    F="${2:-}"
    [[ "$F" =~ ^/[A-Za-z0-9/_.@-]+\.png$ ]] || { echo "usage: tenv.sh shot </absolute/file.png>" >&2; exit 2; }
    ws "{\"type\":\"emulator-get-screenshot\",\"_out\":\"$F\"}"
    ;;

  ws)
    shift
    ws "$@"
    ;;

  device-off)
    # Never stop an emulator another session is using: take the lease without waiting, or leave it running.
    shared_node lock acquire "$EMU_KEY" "device-off for $WT" --lock emulator --no-wait || exit 1
    ws '{"type":"emulator-stop"}'
    emulator_release "$EMU_KEY"
    ;;

  down)
    case "${2:-}" in --force) shared_node tenv down --profile e2e --force ;; *) shared_node tenv down --profile e2e ;; esac
    ;;

  status)
    shared_node tenv status --profile e2e
    # The controller's firmware line. With no container serving it (Docker down, tenv not up) `ws` would retry for
    # 5 minutes; say so at once instead.
    if shared_node tenv serving >/dev/null; then ws; else echo "emulator API :9001: no container serves it (tenv.sh up starts one)"; fi
    ;;

  *)
    sed -n '2,/^set -uo/p' "$0" | sed '$d'
    exit 2
    ;;
# `exit` on the line bash reads with `esac`: bash never reads this file again once the case runs, so an edit to it
# cannot feed stray bytes to a run that is still going (other sessions run this script while it is being improved).
esac; exit $?
