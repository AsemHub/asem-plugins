# asem-plugins

Four plugins for [Claude Code](https://code.claude.com/docs) that help with long pieces of work: keeping the thread between
sessions, not solving the same problem twice, and not breaking things on the way.

| Plugin | What it does for you |
| --- | --- |
| [handoff](plugins/handoff) | Writes a note about where the work stands, and loads it when the next session starts |
| [handoff-autopilot](plugins/handoff-autopilot) | Shows how close you are to auto-compaction; writes the note, checks it and clears the session in one step |
| [iss-recall](plugins/iss-recall) | When a command fails, points Claude to the matching entry in your list of known problems |
| [rule-guard](plugins/rule-guard) | Blocks edits on protected branches, notes large commits, reminds Claude to check changes outside your machine |

Each one works alone, except that `handoff-autopilot` needs `handoff` and installs it with it.

## Install

In a Claude Code session in your terminal, install the ones you want:

```text
/plugin install handoff --marketplace AsemHub/asem-plugins
/plugin install handoff-autopilot --marketplace AsemHub/asem-plugins
/plugin install iss-recall --marketplace AsemHub/asem-plugins
/plugin install rule-guard --marketplace AsemHub/asem-plugins
```

The first time, Claude Code asks whether to add the marketplace. From a shell, use `claude plugin install <name>
--marketplace AsemHub/asem-plugins` instead; that needs Claude Code 2.1.292 or later.

To try them from a copy on your disk:

```sh
git clone https://github.com/AsemHub/asem-plugins
claude plugin marketplace add ./asem-plugins
claude plugin install iss-recall@asem-plugins
```

## Before you install

- **They run code on your machine**, as every plugin with hooks does. The code is plain TypeScript and shell without
  dependencies or a build step, so you can read it first.
- **They send nothing anywhere.** The one exception is `handoff-autopilot`, which can ask Claude to write a note through your
  own Claude Code session; that uses your normal Claude usage.
- **Company accounts:** on Team and Enterprise logins, and on machines with managed settings, Claude Code skips some plugin
  hooks by default. This limits parts of `handoff-autopilot`; its README says which.
  [Details in the Claude Code docs](https://code.claude.com/docs/en/plugins/mods/admin).
- **Tested:** the automated tests pass on Ubuntu and on macOS 26 (Apple silicon). Nobody has used the plugins in a live
  session on a Mac yet. Windows and Intel Macs are not tested. Each README names the Claude Code versions.

## Development

```sh
scripts/check.sh
```

This validates the marketplace and the plugins and runs all tests. It needs Claude Code on your PATH, but no login. The same
script runs on GitHub Actions. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
