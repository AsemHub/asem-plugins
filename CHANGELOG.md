# Changelog

Each plugin has its own version number, in its `plugin.json`.

## First public release

- `handoff` 1.0.0. Two saves in the same second keep both notes, also where `mkdir` is not a safe lock, and an `iconv`
  that stops early cannot shorten a note.
- `handoff-autopilot` 1.0.0. Its automatic notes, the idle note included, share one time limit (`preNoteTimeoutSec`).
- `iss-recall` 1.0.0. It also finds a failure inside a line that succeeds as a whole, when the line prints the exit status, as in
  `sh build.sh; echo "exit=$?"; git status`.
- `rule-guard` 1.0.0
