# rule-guard

Three habits that are easy to forget in a long session, checked for you while Claude works:

1. **No edits on a protected branch.** When Claude tries to edit a file in a repository that is on `main` or `master`, the
   edit is blocked and Claude is told to create a branch first.
2. **Small commits.** After a commit that touches more than 10 files, Claude is asked to check that it is one logical change.
   Above 20 files it is told how to split it.
3. **Check what you changed outside your machine.** After a push, a deploy, a pull request, a write over HTTP and similar,
   Claude is reminded to look at the real result instead of trusting the success message.

**The first one starts working as soon as you install it.** If you commit straight to `main` in some repositories, list them
in the settings below.

## Install

```text
/plugin install rule-guard --marketplace AsemHub/asem-plugins
```

## What it does exactly

**Protected branches.** The repository that holds the file decides, not the folder Claude was started in. Worktrees are
judged by their own branch. Claude's own folder `~/.claude/` is never blocked. When a Bash command changes a tracked file on
a protected branch (`sed -i`, `>`, `tee`, a short Python script), Claude gets a note afterwards; the command itself is not
blocked.

**Commits.** Files are counted after the commit, so `git add . && git commit` in one command is counted correctly. Nothing is
blocked.

**Changes outside your machine.** The plugin recognises `git push`, merges and other history changes, writes with `gh`,
HTTP writes with `curl` or `wget`, `ssh` and `rsync`, service restarts, database writes, and common deploy and publish
commands. It reads the command itself and ignores text in quotes and heredocs, so `grep "git push"` gets no reminder.

`/rule-guard` shows the settings and the latest decisions.

## Settings

Change them in `/config`.

| Setting | Default | Meaning |
| --- | --- | --- |
| Protected branches | `main master` | Branches on which edits are blocked. Empty turns the block off |
| Repositories without the block | empty | Folder names (`my-notes`) or paths (`~/code/my-notes`) where you work directly on `main` |
| Files that may always be edited | empty | File names or path endings, such as `CHANGELOG.md docs/notes.md` |
| Note for commits above (files) | 10 | When the short note appears |
| Stronger note for commits above (files) | 20 | When the note suggests splitting the commit |
| Reminder after editing source files | empty | Your own text, given to Claude once per source file and session. Empty means off |

Lists are separated by spaces, so names with spaces can't be listed.

## Limits

- It is a helper, not a security boundary. If git is missing or an unexpected error occurs, the edit goes through. Use branch
  protection on your git host for rules that must hold.
- Commands are recognised by patterns. Unusual spellings, aliases and scripts are not recognised.
- It needs git 2.31 or later.
- The last 200 decisions are kept on your machine, with file paths and branch names.

## Requirements and tests

Needs Claude Code 2.1.287 or later, the first version with mods (plugins that run code inside Claude Code). The automated
tests pass on Linux with 2.1.287, 2.1.323 and 2.1.358. macOS and Windows are not tested.

## License

MIT
