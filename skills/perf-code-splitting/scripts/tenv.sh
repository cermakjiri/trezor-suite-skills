#!/usr/bin/env bash
# trezor-user-env (tenv) for the app checks: an emulated Trezor that the production apps reach through tenv's bridge
# on 127.0.0.1:21328, plus the `trezor-emulator` MCP that the same container serves on :9003/sse. Run from inside a
# trezor-suite worktree, as ONE plain command with the sandbox OFF (Docker socket, host → localhost websocket):
# `bash ~/.claude/skills/perf-code-splitting/scripts/tenv.sh <cmd> …`.
#
#   tenv.sh up                        Docker Desktop + the tenv container (image pinned by the repo's suite e2e
#                                     compose); reuses a container that already publishes 9001. Idempotent. Sessions
#                                     started AFTER this connect to the trezor-emulator MCP; earlier ones never do.
#   tenv.sh device [MODEL] [VERSION]  emulator-start MODEL (default T3T1) on VERSION (default 2-latest, 1-latest for
#                                     T1B1; `2-main` = firmware main, for features newer than the release), wiped,
#                                     screenshots on → bridge-stop → emulator-setup with the all-all test seed (no PIN
#                                     or passphrase) → bridge-start node-bridge → prints the devices the bridge lists.
#                                     Run it BEFORE desktop-e2e.sh run: the desktop app starts its own bridge on 21328
#                                     only when nothing answers there.
#   tenv.sh enumerate [ORIGIN]        the devices the bridge lists for ORIGIN (default http://localhost:8000)
#   tenv.sh firmwares [MODEL]         the firmware versions the container can start
#   tenv.sh yes | no                  press yes / no on the emulator
#   tenv.sh shot <file.png>           save the emulator screen (file under /private/tmp/claude-<uid>/ or build/e2e/)
#   tenv.sh ws '<json>' …             raw commands: '{"type":"emulator-press-yes"}', …
#   tenv.sh device-off                emulator-stop; the container and its bridge stay for the next session
#   tenv.sh down                      remove the container this script started (end of a batch)
#   tenv.sh status
#
# Never call docker or curl by hand for the device: those commands stop the session for an approval, the
# subcommands here do not. Env: PERF_TENV_NAME (container name, default trezor-user-env-perf), PERF_TENV_SEED.
set -uo pipefail

CMD="${1:-}"
NAME="${PERF_TENV_NAME:-trezor-user-env-perf}"
DIR="$(cd "$(dirname "$0")" && pwd)"
WT="$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null)" || { echo "FATAL: run inside the worktree" >&2; exit 2; }
SEED="${PERF_TENV_SEED:-all all all all all all all all all all all all}"

ws() { node "$DIR/tenv-ws.mjs" "$@"; }
docker_ok() { docker info >/dev/null 2>&1; }
container_on_9001() { docker ps --filter publish=9001 --format '{{.Names}}' 2>/dev/null | head -1; }

# enumerate <origin>: the bridge answers only allowed origins (localhost, trezor.io); retries while it starts.
enumerate() {
  local origin="$1" out=""
  for _ in $(seq 1 10); do
    out="$(curl -s -m 5 -X POST -H "Origin: $origin" "http://127.0.0.1:21328/enumerate")" && [ -n "$out" ] && break
    sleep 1
  done
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", d => (s += d)).on("end", () => {
      try {
        const list = JSON.parse(s);
        console.log(`bridge lists ${list.length} device(s)` + list.map(d => ` [path ${d.path}, session ${d.session ?? "none"}]`).join(""));
        process.exitCode = list.length ? 0 : 1;
      } catch { console.log(`bridge did not answer the origin: ${s.slice(0, 120) || "nothing"}`); process.exitCode = 1; }
    });'
}

case "$CMD" in
  up)
    if ! docker_ok; then
      echo "Docker is not running; starting Docker Desktop"
      docker desktop start >/dev/null 2>&1 || open -a Docker
      for _ in $(seq 1 90); do docker_ok && break; sleep 2; done
      docker_ok || { echo "FATAL: Docker did not come up (is the sandbox off?)" >&2; exit 2; }
    fi
    existing="$(container_on_9001)"
    if [ -n "$existing" ]; then
      echo "reusing container $existing"
      docker port "$existing" 6080 >/dev/null 2>&1 ||
        echo "WARNING: $existing does not publish 6080, so the dashboard shows no emulator; recreate it with down + up"
    else
      if curl -s -m 2 -o /dev/null "http://127.0.0.1:21328/"; then
        echo "FATAL: 127.0.0.1:21328 already answers (a running Suite desktop or bridge); ask the user to close it" >&2
        exit 3
      fi
      IMAGE="$(grep -m1 -o -E 'ghcr\.io/trezor/trezor-user-env:[0-9a-f]{40}' "$WT/docker/docker-compose.suite-ci-e2e.yml")"
      [ -n "$IMAGE" ] || { echo "FATAL: no tenv image pin in docker/docker-compose.suite-ci-e2e.yml" >&2; exit 2; }
      docker rm -f "$NAME" >/dev/null 2>&1
      # macOS has no host networking: publish bridge, websocket API, dashboard, MCP and the dashboard's
      # noVNC emulator view (its iframe loads http://localhost:6080/vnc_embed.html) explicitly.
      docker run -d --name "$NAME" \
        -p 21328:21328 -p 9001:9001 -p 9002:9002 -p 9003:9003 -p 6080:6080 \
        -e SDL_VIDEODRIVER=dummy -e XDG_RUNTIME_DIR=/var/tmp \
        "$IMAGE" >/dev/null || { echo "FATAL: docker run failed" >&2; exit 2; }
      echo "started $NAME from $IMAGE"
    fi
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
    ws "{\"type\":\"emulator-start\",\"model\":\"$MODEL\",\"version\":\"$VERSION\",\"wipe\":true,\"save_screenshots\":true}" \
      '{"type":"bridge-stop"}' \
      "{\"type\":\"emulator-setup\",\"mnemonic\":\"$SEED\",\"pin\":\"\",\"passphrase_protection\":false,\"label\":\"My Trevor\",\"needs_backup\":false}" \
      '{"type":"bridge-start","version":"node-bridge"}' || exit 1
    enumerate "http://localhost:8000"
    ;;

  enumerate)
    ORIGIN="${2:-http://localhost:8000}"
    [[ "$ORIGIN" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || { echo "usage: tenv.sh enumerate [http://localhost:8000]" >&2; exit 2; }
    enumerate "$ORIGIN"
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
    ws '{"type":"emulator-stop"}'
    ;;

  down)
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$NAME"; then
      docker rm -f "$NAME" >/dev/null && echo "removed $NAME"
    else
      echo "no container named $NAME (a container started by someone else is left alone: $(container_on_9001))"
    fi
    ;;

  status)
    docker_ok || { echo "Docker not running"; exit 1; }
    docker ps --filter publish=9001 --format '{{.Names}} {{.Image}} {{.Status}}'
    ws
    ;;

  *)
    sed -n '2,/^set -uo/p' "$0" | sed '$d'
    exit 2
    ;;
# `exit` on the line bash reads with `esac`: bash never reads this file again once the case runs, so an edit to it
# cannot feed stray bytes to a run that is still going (other sessions run this script while it is being improved).
esac; exit $?
