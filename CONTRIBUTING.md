# Contributing

Bug reports and small fixes are welcome. For a larger change, please open an issue first.

- Run `scripts/check.sh` before you open a pull request. Add a test for every change in behaviour. The tests of `check.sh`
  itself are in `scripts/check.test.sh`.
- One logical change per commit, with a message such as `fix: ...`, `feat: ...` or `docs: ...`.
- A README states only what was tested. If you test on macOS or Windows, please say so in the pull request.
- Raise `version` in the plugin's `plugin.json` and add a line to `CHANGELOG.md` when users should get the change.

For type checking, load the plugin once with `claude --plugin-dir ./plugins/<name>`. Claude Code then writes its type
declarations to `.claude-plugin/types/` (ignored by git), and `npx -p typescript tsc -p plugins/<name>` uses them.
