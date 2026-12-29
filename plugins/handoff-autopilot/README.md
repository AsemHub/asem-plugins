# handoff-autopilot

A long Claude Code session fills up. Then either Claude Code summarizes it by itself ("auto-compact"), or you clear it and explain the work again. This plugin helps you move to a fresh session before that hurts:

1. **It shows how much room is left**, measured against the point where Claude Code would compact, not only against the size of the model's context window.
2. **It hands off in one press.** Claude writes a handoff note, the plugin checks that the note is on disk, and only then runs `/clear` or `/exit`. The next session starts with the note.
3. **It saves a note by itself** shortly before Claude Code compacts a nearly full conversation. This costs one extra model request each time, and you can turn it off.

The notes themselves come from the [handoff](../handoff/README.md) plugin. Its README explains what a note looks like and where it is stored.

## Install

```
/plugin install handoff-autopilot --marketplace AsemHub/asem-plugins
```

This also installs `handoff`. It needs Claude Code 2.1.339 or later.

## Commands

| Command | What it does |
| :- | :- |
| `/handoff-clear` | Write a note, check it, then `/clear`. The new conversation starts with the note |
| `/handoff-exit` | Write a note, check it, name the session after it, then `/exit` |
| `/handoff-autopilot` | Show the context level, the settings in use, the current run and the latest events of this session. `/handoff-autopilot all` shows the events of every session |

## What you see

- **Status line:** `ctx 30% · compacts at 367k (65k left) · handoff ready`. The percentage is of the model's context window.
- **A small row above the prompt** with the buttons `& clear` and `& exit`, at any time.
- **A bar** from 80% of the auto-compact point, with *Handoff & clear*, *Handoff & exit* and *Snooze*.
- **A message** at 92%, and `/handoff-clear` is suggested in the prompt.

If the auto-compact point is not known, because auto-compact is off or the session has not sent a request yet, the levels are shares of the context window instead.

During a run, a line above the prompt says what it is waiting for, with a *Cancel* button. A run accepts only a new, open note written by the handoff skill. If none appears within three turns, or within 5 minutes after Claude stopped working, the run ends and **nothing is cleared**.

When the context is past the warning level and no note was written in this session, the first `/exit` is held and you are told why. A second `/exit` within 60 seconds leaves.

## Notes it writes by itself

When the context comes within 45,000 tokens of the auto-compact point, the plugin asks the model for a note, based on the conversation so far, and saves it. It does this at most once before each compaction, and not if a note was already written in the same turn. If the compaction comes first, it waits for the note, at most 60 seconds for each try.

- **It costs one extra model request each time**, over the whole conversation. Most of that is normally read from the prompt cache. If it fails it is tried again, three tries at most.
- These notes are written without checking files or git, and are marked as automatic. The next session is told so.
- **A note saved before a compaction is not loaded after it.** The conversation goes on with Claude Code's own summary. The note is for a new session, or for the time after `/clear`.

**Idle note, off by default.** Claude Code may also compact a large session that has been idle for most of an hour. With this setting on, a note is saved about 10 minutes before that. It relies on an undocumented Claude Code setting, read from `.claude.json`, which may change or disappear in any release. Where it is missing, nothing happens.

## Settings

Change them in `/config`.

| Setting | Default | Meaning |
| :- | :- | :- |
| `warnAtPctOfCompact` | 70 | Suggest a handoff in the status line from this % of the auto-compact point |
| `bandAtPctOfCompact` | 80 | Show the bar from this % |
| `urgentAtPctOfCompact` | 92 | Show the message and suggest `/handoff-clear` from this % |
| `warnAt` | 30 | The same three levels as % of the context window, used only while the auto-compact point is not known |
| `bandAt` | 38 | |
| `urgentAt` | 50 | |
| `snoozeStep` | 10 | *Snooze* hides the bar until the context has grown by this many percentage points |
| `alwaysOffer` | on | Keep the small row with the two buttons at any context size |
| `titleFromNote` | on | After a handoff and `/clear`, name the new session after the note |
| `exitGuard` | on | Hold the first `/exit` when no note was written |
| `noteWaitMin` | 5 | Minutes to wait for the note after Claude stopped working |
| `preCompactWatch` | on | Save a note before a compaction (one extra model request) |
| `preNoteLeadTokens` | 45000 | How many tokens before the auto-compact point that note is written. Shortened when the window is small |
| `preNoteTimeoutSec` | 60 | Give up on one try after this many seconds |
| `idleWatch` | off | Save a note before a compaction of an idle session |
| `idleLeadMin` | 10 | Minutes before the expected idle compaction |

## On a company login

With a Team or Enterprise login, or on a machine with managed settings, Claude Code by default [skips some hooks of plugins that you installed yourself](https://code.claude.com/docs/en/plugins/mods/admin). For this plugin these are `session.compact` and `classic.SessionStart`. According to that page, this means:

| Still works | Does not work |
| :- | :- |
| Status line, buttons, all three commands, holding `/exit` | A compaction does not wait for a note. If one request jumps from below the 45,000-token mark past the auto-compact point, no note is written |
| Writing the note before a compaction, from the token count | After a compaction, the status line shows the old number until the next turn ends |
| Loading the note after `/clear`, which the handoff plugin does in another way | The check after `/clear` that the note was loaded, and the name of the new session |

If your organization allows only its own mods, this plugin does not run at all. The handoff plugin's skill, and loading its notes, still work.

## Limits

- **Two sessions in one project share the newest note.** If another session writes a note during your run, the new conversation may load that one. Outside a company login the plugin notices this and tells Claude which file is yours.
- **After Esc**, Claude Code runs no command from a plugin until you send something. A run then waits, says so, and goes on with your next message. After 10 minutes it ends and nothing is cleared.
- If you set `max_age_days` of the handoff plugin to 0, notes are not loaded by themselves. After *Handoff & clear*, Claude is then told where the note is, as background information. This does not work on a company login.
- The last 400 events of all sessions are kept on your machine: times, token counts, file paths and error messages, and the first 120 characters of a model reply that was not a note.

## If something goes wrong

`/handoff-autopilot` shows whether the handoff plugin answers, where notes go, and what happened last. If the handoff plugin is missing or does not fit this version, `/handoff-clear` and `/handoff-exit` say so and clear nothing, and no automatic note is tried. The status line keeps working.

## What was tested

The automated tests in `tests/` pass on Linux with Claude Code 2.1.339 and 2.1.358. They use Claude Code's own test kit with stand-ins for the model and for the handoff plugin.

Not tested: a company login (the table above follows the documentation), macOS, Windows, and how good the automatic notes of a real model are.

To run the tests:

```sh
claude plugin test .   # needs Claude Code, no login
```

## License

MIT
