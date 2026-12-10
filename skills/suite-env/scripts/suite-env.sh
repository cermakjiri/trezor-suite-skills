#!/usr/bin/env bash
# suite-env's command line: runs shared/suite-env.ts of the suite-skills repo, whose header lists the commands.
# Plain command, sandbox off: `bash ~/.claude/skills/suite-env/scripts/suite-env.sh <command> …`.
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
shared_node suite-env "$@"
