#!/usr/bin/env bash
# suite-e2e-author's command line: runs shared/e2e-run.ts of the suite-skills repo, whose header lists the commands.
# Plain command, sandbox off: `bash ~/.claude/skills/suite-e2e-author/scripts/suite-e2e.sh <command> …`.
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
shared_node e2e-run "$@"
