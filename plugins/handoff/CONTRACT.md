# Contract for other plugins

Contract version: 1

What a companion plugin may rely on. Anything not written here can change in any release. A change that breaks something below raises the contract version and the plugin's major version. `tests/run.sh` checks that this file and the code agree.

## Using it

Add `handoff` to `dependencies` in your `plugin.json`. Your mod can then call `$.handoff`; the types are in [types/index.d.ts](types/index.d.ts). The install path, plugin version and marketplace name are not needed.

| Call | Answer |
| :- | :- |
| `await $.handoff.info()` | `{ contract, command, maxBytes, loadedText, folders, template }` for the project the session started in |
| `await $.handoff.save({ body, slug })` | Saves a note marked as automatic and answers `{ path }`. Rejects with the reason when nothing was saved |

`body` is the Markdown body without front matter. `save` chooses the folder and name, adds the front matter, removes text that looks like a secret, and creates the file in one step, so a half-written note is never visible. Check `info().contract` before relying on the rest.

The project is the folder the session started in, for the skill, the loading and these calls alike. That is `CLAUDE_PROJECT_DIR`, not `$.session.root()`, which moves when Claude enters a worktree. If the plugin is enabled or reloaded in the middle of a session, these calls use the session's folder at that moment.

These calls need Claude Code to run this plugin's mod. An organization that refuses mods (`allowManagedModsOnly`) refuses yours too. The skill and the automatic loading keep working there, because neither is a mod.

## The skill

- `/handoff:handoff [slug]` writes a note. The command is `/handoff:handoff`.
- `/handoff:handoff done` marks the newest note as finished.
- The skill saves with one Bash call of `handoff.sh save`. When that succeeds, the last line of its output is the absolute path of the new note.

## Where notes are

`info().folders` lists every folder that can hold a note for this session. New notes go in the first one. When it was called before the skill ran, look in all of them.

1. `<root>/.handoffs`, only if the folder exists, is not a link, is ignored by git, and git tracks nothing in it.
2. `<config>/handoffs<root>`, always. `<config>` is `CLAUDE_CONFIG_DIR`, or `~/.claude`. Example: `~/.claude/handoffs/home/ada/shop`.

`<root>` is an absolute path without links: the nearest folder with a `.git` entry, from the project folder upwards, or that folder itself when there is none. A git worktree is a root of its own.

## A note

- File name: `YYYYMMDD-HHMMSS-<slug>.md`, in UTC. The name is the only record of the note's age, and names sort by age. The slug has `a-z`, `0-9` and `-`, at most 40 characters.
- Front matter, one `key: value` per line between two `---` lines at the top:
  - `status`: `open` or `done`
  - `written-by`: `skill`, or `auto` for a note written without the user asking
  - `git`: branch and short commit; missing outside git
- Size limit: 8000 bytes for the whole file (`info().maxBytes`). The skill cannot save a longer note. `$.handoff.save` keeps it whole, and it is cut when it is loaded.
- `info().template` is the template of the body as Markdown. Text in `<...>` is a hint to replace.

## Loading

- A note is loaded when a session starts (`startup`) and after `/clear` (`clear`). Not on `resume`, `fork` or `compact`.
- Only the newest note of all folders counts. It is loaded when its status is `open` and it is at most `max_age_days` old (a user setting, default 14, where 0 means never).
- When a note was loaded, the new session's context contains `Handoff note: <path>`, with the absolute path of the file, followed by a line break. The first part is `info().loadedText`.
- A mod finds that text in the `additionalContext` of the mod event `classic.SessionStart`, in what `next(e)` answers. It is a list with one entry per hook. On Team and Enterprise logins, and on machines with managed settings, Claude Code by default skips a user's mod hooks on this event. The note is still loaded there, but your mod cannot see it this way.
