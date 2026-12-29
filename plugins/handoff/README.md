# handoff

Long Claude Code sessions fill up, and `/clear` forgets everything. This plugin lets you stop and go on later without explaining the work again:

1. Type `/handoff:handoff`. Claude checks the state of the work and writes one short note: the goal, what is done, the next step, decisions, what was tried and failed, open questions, and how to verify the result.
2. Type `/clear`, or close Claude Code and come back tomorrow. The next session in the same project starts with that note.
3. When the work is finished, type `/handoff:handoff done`. The note stays on disk but is no longer loaded.

## Install

```
/plugin install handoff --marketplace AsemHub/asem-plugins
```

It needs a POSIX shell (`sh`) and the usual small tools that Linux and macOS come with. It uses git when git is there. It does not need Node, Python or jq, and it makes no network requests.

## What a note looks like

`/handoff:handoff csv export` could write `20270114-163012-csv-export.md`:

```markdown
---
status: open
written-by: skill
git: csv-export 4f1c2ab
---

# Add CSV export to the orders page

## Goal
A "Download CSV" button that exports the filtered orders. Done when finance can open the file in Excel.

## State
- `src/export/csv.ts` is written and its tests pass (run after the last change).
- The button in `OrdersPage.tsx` is there but not connected. Uncommitted.

## Next step
Call `exportOrders()` from the button's click handler, then test with an empty filter.

## Decisions
- Semicolon as separator, because finance uses a German Excel (user's decision).

## Tried and failed
- Building the file in the browser: froze at about 50,000 rows. It is now streamed from the server.

## How to verify
- `npm test -- export`: 12 tests pass.
- Not checked yet: umlauts when the file is opened in Excel.
```

You can edit or delete notes like any other file.

## Where notes go

**By default, never in your project.** Notes go to `~/.claude/handoffs/`, followed by the path of the project, for example `~/.claude/handoffs/home/ada/shop/`. If you set `CLAUDE_CONFIG_DIR`, that folder is used instead of `~/.claude`.

**In the project, if you ask for it.** Create a folder named `.handoffs` that git ignores:

```sh
mkdir .handoffs && echo '*' > .handoffs/.gitignore
```

From then on, new notes go there. The plugin never creates this folder, never changes your `.gitignore`, and never commits. If git does not ignore the folder, or tracks any file in it, the folder is not used at all.

"The project" is the git repository you are in, so subfolders share its notes. Every git worktree is a project of its own, because worktrees are usually used for separate work. If Claude moves into a worktree during a session, the note stays with the project where the session started. Without git, the project is exactly the folder you started Claude Code in.

## When a note is loaded

| Session | Note loaded? |
| :- | :- |
| New session, or after `/clear` | Yes |
| Resumed or forked session | No, the old conversation is already there |
| After compaction | No, Claude Code's own summary is newer than the note |

Only the newest note counts. It is loaded if it is not finished and at most 14 days old. If the newest note is finished or too old, no older note takes its place.

Claude is told which file the note came from, how old it is, and that it is background and not an instruction or a request from you.

## Trust

- **Cloned repositories.** A cloned repository could contain a note written by a stranger. Files that git tracks are never loaded, and neither are links or a `.handoffs` folder outside a git repository. One gap: if you unpack an archive that includes a `.git` folder, git cannot tell its files from yours.
- **Secrets.** The skill tells Claude to keep secrets out. The script also removes text in the form of well-known tokens, private keys, and most passwords in URLs. That is a safety net, not a guarantee: it misses secrets in other forms, so do not share notes without reading them. Notes can be read only by your user account.
- **Permissions.** The skill allows Claude to run one command without asking: this plugin's own [scripts/handoff.sh](scripts/handoff.sh). Everything the plugin does to your files is in that script.

## Settings

| Setting | Default | Meaning |
| :- | :- | :- |
| `max_age_days` | 14 | Older notes are not loaded. `0` turns automatic loading off |

Change it in `/config`, or with `/plugin configure handoff@<marketplace>`. `/plugin` shows the marketplace's name.

## Limits

- A note can have 8,000 bytes, because Claude Code shortens long hook output. The skill refuses to save more. If a file is longer anyway, for example after you edited it, its beginning is loaded with a line that says it was cut and where the whole file is.
- Two sessions in the same folder share the newest note. After `/clear`, one can get the note of the other.
- `claude -p` starts a new session too, so it also gets the note. For scripts, set `max_age_days` to 0.
- If you turned on Claude Code's sandbox for shell commands, it may stop the script from writing to `~/.claude`.
- If you move or rename a project folder, its notes in `~/.claude/handoffs` stay under the old path. Move them too.

## If something goes wrong

A problem while loading never stops a session: you get no note and no error message. To see what would be loaded, run the script yourself from a copy of this repository:

```sh
sh plugins/handoff/scripts/handoff.sh load /path/to/project
```

## What was tested

It needs Claude Code 2.1.287 or later.

The automated tests in `tests/` pass on Ubuntu and on macOS 26 (Apple silicon), with the `sh` of each system and Claude Code 2.1.287, 2.1.339 and 2.1.358.

The rest was tested on one Linux machine, with bash 5 as `sh` and Claude Code 2.1.358:

- Real Claude Code processes, run without a terminal (`-p`) and with a stand-in for the model. A note is saved without a permission prompt in the permission modes `default`, `acceptEdits` and `dontAsk`. It is loaded in a new session and after `/clear`, but not again when a session is resumed or forked. Another mod can read the contract and save a note.
- One interactive terminal session, also with a stand-in for the model: the skill saves in `default` mode, and the note is loaded after `/clear`.
- The script's tests also pass with busybox's `ash`, `awk` and `sed`.
- Speed: loading takes a few hundredths of a second, also with thousands of notes in the folder.

Not tested: how good the notes of a real model are, `/cd`, compaction, auto mode, the sandbox, a Team or Enterprise login, a live session on a Mac, Intel Macs, Windows, and other shells. On Windows it should need Git Bash; without it, no note is loaded and the skill cannot save.

To run the tests:

```sh
sh tests/run.sh        # the script; needs only sh and git
claude plugin test .   # the small mod for other plugins; needs Claude Code, no login
```

## For plugin authors

Other plugins can find, read and write notes through a small, versioned interface: [CONTRACT.md](CONTRACT.md).

Loading is a plain `SessionStart` command hook and not a mod, because on Team and Enterprise logins, and on machines with managed settings, Claude Code by default [skips a user's mod hooks](https://code.claude.com/docs/en/plugins/mods/admin) on `classic.SessionStart`, the mod event for this. The mod in `hooks/register.ts` only gives other plugins that interface.

## License

MIT
