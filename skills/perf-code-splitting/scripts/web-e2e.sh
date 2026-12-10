#!/usr/bin/env bash
# The production web app check: runs shared/e2e/web-e2e.sh of the suite-skills repo (the same driver record-changes
# uses), whose header lists the subcommands. Plain command, sandbox off:
# `bash ~/.claude/skills/perf-code-splitting/scripts/web-e2e.sh <cmd> …`.
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared/e2e" && pwd)/web-e2e.sh" "$@"
