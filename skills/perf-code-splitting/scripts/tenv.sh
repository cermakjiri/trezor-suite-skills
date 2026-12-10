#!/usr/bin/env bash
# trezor-user-env (the emulated Trezor) for the app checks: runs shared/e2e/tenv.sh of the suite-skills repo (the
# same one record-changes uses), whose header lists the subcommands. Plain command, sandbox off:
# `bash ~/.claude/skills/perf-code-splitting/scripts/tenv.sh <cmd> …`.
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared/e2e" && pwd)/tenv.sh" "$@"
