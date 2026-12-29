# handoff-autopilot

Long Claude Code sessions fill up. Then Claude Code summarizes the conversation ("auto-compact"), and details get lost. This plugin helps you move to a fresh session before that:

1. **It shows how much room is left** before Claude Code would compact.
2. **It hands off in one press.** Claude writes a handoff note, the plugin checks the note, and only then runs `/clear` or `/exit`. The next session starts with the note.
3. **It saves a note by itself** shortly before a nearly full conversation is compacted. Each one costs an extra model request. You can turn this off.

The [handoff](../handoff/README.md) plugin writes and stores the notes.

## Install

```
/plugin install handoff-autopilot --marketplace AsemHub/asem-plugins
```

This also installs `handoff`. It needs Claude Code 2.1.339 or later.

## Commands

| Command | What it does |
| :- | :- |
| `/handoff-clear` | Write a note, check it, then `/clear` |
| `/handoff-exit` | Write a note, check it, name the session after it, then `/exit` |
| `/handoff-autopilot` | Show the context level, the settings, the current run and this session's latest events (`all`: every session's) |

## What you see

- **Status line:** `ctx 30% · compacts at 367k (65k left) · handoff ready`. The percentage is of the context window.
- **A small row above the prompt** with the buttons `& clear` and `& exit`.
- **A bar** from 80% of the auto-compact point, with *Handoff & clear*, *Handoff & exit* and *Snooze*.
- **A message** at 92%.

**A run clears or leaves only with a new note.** During the run, a Bash command in this session has to call the handoff skill's save and print the note's path. The note has to be in the project's note folder, with a time in its name that is not before that command. Right before `/clear` or `/exit`, it still has to be open and marked as written by the skill. The run ends, and nothing is cleared, when:

- you press *Cancel* or Esc, send a message, or clear the conversation yourself
- a new turn begins after the note was checked
- there is no note after three turns, or after 5 minutes in which no turn ran. A single turn may take longer, up to about an hour
- the plugin is reloaded, a command fails, or the handoff plugin is missing or does not fit

A message says why, and where the note is if there is one.

**`/exit` is held once** when the context is past the warning level and this session has no open note. A second `/exit` within 60 seconds leaves.

## Notes it writes by itself

The plugin asks the model for a note when the context comes within 45,000 tokens of the auto-compact point. It does this once before each compaction, and not if this session already saved a note in the same turn. If the compaction comes first, it waits for the note, at most 60 seconds for each try.

- **Cost: one extra model request each time**, over the whole conversation. Most of that is normally read from the prompt cache. A failed or interrupted request counts, and there are at most three before each compaction.
- The model writes these notes without checking files or git. They are marked as automatic, and the next session is told so.
- **A note saved before a compaction is not loaded after it**, only in a new session or after `/clear`.

**Idle note, off by default.** Claude Code may also compact a large session that has been idle for most of an hour. With `idleWatch` on, a note is saved about 10 minutes before that. If the model has not answered after 60 seconds, there is no note for that pause. This relies on an undocumented Claude Code setting, which may disappear in any release. Without it, nothing happens.

## Settings

Change them in `/config`.

| Setting | Default | Meaning |
| :- | :- | :- |
| `warnAtPctOfCompact` | 70 | Suggest a handoff in the status line from this % of the auto-compact point |
| `bandAtPctOfCompact` | 80 | Show the bar from this % |
| `urgentAtPctOfCompact` | 92 | Show the message and suggest `/handoff-clear` from this % |
| `warnAt`, `bandAt`, `urgentAt` | 30, 38, 50 | The same levels as % of the context window, while the auto-compact point is not known |
| `snoozeStep` | 10 | *Snooze* hides the bar until the context has grown by this many percentage points |
| `alwaysOffer` | on | Keep the small row with the two buttons at any context size |
| `titleFromNote` | on | After a handoff and `/clear`, name the new session after the note |
| `exitGuard` | on | Hold the first `/exit` when this session has no open note |
| `noteWaitMin` | 5 | Minutes to wait for the note while no turn runs |
| `preCompactWatch` | on | Save a note before a compaction (one extra model request) |
| `preNoteLeadTokens` | 45000 | How many tokens before the auto-compact point. Shortened when the window is small |
| `preNoteTimeoutSec` | 60 | Give up on one try at an automatic note, also the idle note, after this many seconds |
| `idleWatch` | off | Save a note before a compaction of an idle session |
| `idleLeadMin` | 10 | Minutes before the expected idle compaction |

## On a company login

With a Team or Enterprise login, or managed settings, Claude Code by default [skips some hooks of plugins you installed yourself](https://code.claude.com/docs/en/plugins/mods/admin). For this plugin these are `session.compact` and `classic.SessionStart`. According to that page, most of it still works, and the note is still loaded after `/clear`. What is missing:

- A compaction does not wait for a note. If one request jumps past both the 45,000-token mark and the auto-compact point, no note is written.
- After a compaction, the status line shows the old number until the next turn ends.
- After `/clear`, the plugin does not check that the note was loaded and does not name the session.

If your organization allows only its own mods, this plugin does not run. The handoff plugin's skill, and loading its notes, still work.

## Limits

- **Another session in the same project** can save a newer note while you hand off. Your run ignores it, but the new conversation loads the newest note. Except on a company login, the plugin notices and tells Claude which file is yours.
- **After Esc**, Claude Code lets no plugin run a command until you send something. Type `/handoff-clear` instead of pressing the button.
- **While a background agent runs**, a run waits: it neither starts the skill nor clears. If that takes longer than the 5 minutes, the run ends and says where the note is.
- With `max_age_days` of the handoff plugin at 0, notes are not loaded by themselves. After *Handoff & clear*, Claude is told where the note is, except on a company login.
- The last 400 events of all sessions are kept on your machine: times, token counts, file paths, error messages, and the first 120 characters of a model reply that was not a note.

## What was tested

The automated tests in `tests/` pass on Ubuntu and on macOS 26 (Apple silicon) with Claude Code 2.1.339 and 2.1.358. They use Claude Code's own test kit, with stand-ins for the model and the handoff plugin. Run them with `claude plugin test .` (no login needed). Runs were also tried in a real terminal session on Linux with a fake model.

Not tested: a company login (the section above follows the documentation), a live session on a Mac, Intel Macs, Windows, and how good a real model's automatic notes are.

## License

MIT
