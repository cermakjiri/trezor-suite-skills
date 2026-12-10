#!/usr/bin/env bash
# trezor-user-env for record-changes (references/environments.md): runs shared/e2e/tenv.sh of the suite-skills repo,
# whose header lists the subcommands. `bash ~/.claude/skills/record-changes/scripts/e2e/tenv.sh <cmd> …`
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../../shared/e2e" && pwd)/tenv.sh" "$@"
