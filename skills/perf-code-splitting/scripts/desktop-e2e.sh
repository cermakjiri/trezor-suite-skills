#!/usr/bin/env bash
# The production desktop app check: runs shared/e2e/desktop-e2e.sh of the suite-skills repo (the same driver
# record-changes uses), whose header lists the subcommands. Plain command, sandbox off:
# `bash ~/.claude/skills/perf-code-splitting/scripts/desktop-e2e.sh <cmd> …`.
exec bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../shared/e2e" && pwd)/desktop-e2e.sh" "$@"
