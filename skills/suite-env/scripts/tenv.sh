#!/usr/bin/env bash
# Stable trezor-user-env (emulator + bridge + shared `emulator` lease) entry point for suite-env and external skills:
# runs shared/e2e/tenv.sh of the suite-skills repo, whose header lists the subcommands. Plain command, sandbox off:
# `bash ~/.claude/skills/suite-env/scripts/tenv.sh <cmd> …`.
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared/e2e" && pwd)/tenv.sh" "$@"
