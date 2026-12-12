# shellcheck shell=bash
# Sourced by every bash script that uses shared/. Defines:
#   SHARED          the real path of this directory, wherever the caller was reached from (the skills are loaded
#                   through ~/.claude/skills/<name> and ~/.copilot/skills/<name> symlinks)
#   shared_node <module> <args…>
#                   runs shared/<module>.ts with the Node that was first on PATH when this file was sourced (a
#                   later `nvm use` for a build does not change it); the first call checks that Node is new enough
#                   to run TypeScript (shared/node-version.mjs) and exits 3 with the reason when it is not
# Callers find this file from their own real path, e.g. in skills/<name>/scripts/:
#   source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
SHARED="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHARED_NODE="${SHARED_NODE:-$(command -v node)}"
SHARED_NODE_OK="${SHARED_NODE_OK:-}"

shared_node_check() {
  [ -z "$SHARED_NODE_OK" ] || return 0
  [ -n "$SHARED_NODE" ] || { echo "FATAL: no node on PATH (the suite skills need Node >= 26.14.0)" >&2; exit 3; }
  "$SHARED_NODE" "$SHARED/node-version.mjs" || exit 3
  SHARED_NODE_OK=1
}
shared_node() {
  local module="$1"
  shift
  shared_node_check
  "$SHARED_NODE" "$SHARED/$module.ts" "$@"
}

# shared_build_node <repo>: puts the Node the repo's .nvmrc pins first on PATH (the newest installed one of its major
# when that exact one is missing, as `nvm use 24` picked); shared_node keeps the Node it started with.
shared_build_node() {
  local bin
  bin="$(shared_node worktree node --repo "$1" --same-major 2>/dev/null)" && PATH="$(dirname "$bin"):$PATH"
}
