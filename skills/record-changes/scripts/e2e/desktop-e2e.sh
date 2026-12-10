#!/usr/bin/env bash
# Kept at this path for older notes and RC_E2E_SCRIPTS setups: runs shared/e2e/desktop-e2e.sh of the suite-skills
# repo, whose header lists the subcommands (rc.sh calls it there directly).
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../../shared/e2e" && pwd)/desktop-e2e.sh" "$@"
