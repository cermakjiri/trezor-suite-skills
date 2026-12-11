#!/usr/bin/env bash
# pr-deliver's command line: runs shared/deliver.ts of the suite-skills repo, whose header lists the commands.
# Plain command, sandbox off: `bash ~/.claude/skills/pr-deliver/scripts/pr-deliver.sh <command> …`.
# shared/ is found from this file's real path: the skills reach it through ~/.claude/skills and ~/.copilot/skills links.
# shellcheck source=../../../shared/lib.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared" && pwd)/lib.sh"
shared_node deliver "$@"
