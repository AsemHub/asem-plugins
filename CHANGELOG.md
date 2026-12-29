# Changelog

Each plugin has its own version number, in its `plugin.json`.

## Unreleased

- `handoff-autopilot`: messages and status texts no longer repeat the plugin's name, which Claude Code already shows.
- `handoff-autopilot`: the idle note has a time limit, the same `preNoteTimeoutSec` as the pre-compact note. Before, a request
  that got no answer was waited for without end.
- `iss-recall`: finds a failure inside a line that succeeds as a whole, when the line prints the exit status, as in
  `sh build.sh; echo "exit=$?"; git status`.

## First public release

- `handoff` 1.0.0
- `handoff-autopilot` 1.0.0
- `iss-recall` 1.0.0
- `rule-guard` 1.0.0
