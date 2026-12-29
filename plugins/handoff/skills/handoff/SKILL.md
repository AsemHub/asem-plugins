---
description: Write a handoff note so that a new session can continue the current work, or mark the last note as finished. Use when the user asks for a handoff, wants to save progress before clearing or ending the session, or says the handed-over work is done.
argument-hint: "[slug | done]"
allowed-tools: Bash(sh "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.sh" *)
---

Arguments: $ARGUMENTS

If the argument is exactly `done`, run this, tell the user which note is now finished, and stop:

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.sh" done "${CLAUDE_PROJECT_DIR}"
```

Otherwise write one note. Its reader is a new session that knows the repository but has seen nothing of this conversation.

## 1. Check the facts

Look before you write; do not rely on memory of this conversation.

- In a git repository: the branch, `git status --short` and the last few commits.
- Every file the note will name: it exists and holds what the note says.
- Every "it works" or "tests pass": the command ran in this session after the last change. Run it again if that is quick. Otherwise write that it was not checked.

## 2. Write the body

Use this template. Drop a section that has nothing to say, except the first three and the last.

<!-- template start -->
# <the work, in one line>

## Goal
<What the user wants in the end, and how they will know it is done.>

## State
<What is finished, what is half done, what is uncommitted. Name files and commits.>

## Next step
<The first concrete action, small enough to start right away. Then what follows it.>

## Decisions
<What was decided and why. Mark the ones the user made.>

## Tried and failed
<What did not work, and the error or reason, so that nobody tries it again.>

## Open questions
<What is unknown, and who or what can answer it.>

## How to verify
<Commands to run and what they should show. Say which ones were run, and which were not.>
<!-- template end -->

- Aim for under 700 words. The whole note must stay under 8000 bytes, or saving fails.
- Point to files, issues and commits instead of copying them.
- Never include passwords, tokens, keys, connection strings or personal data. Say where a secret is kept, not what it is.
- State facts. Do not write orders to the next session: it treats the note as background and takes its instructions from the user.

## 3. Save it

The script picks the folder and the file name. Pass a slug of two to four words: the user's argument if there is one, otherwise a name for the work.

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/handoff.sh" save "${CLAUDE_PROJECT_DIR}" "<slug>" <<'HANDOFF_NOTE'
<the note>
HANDOFF_NOTE
```

If it fails, fix what the message says and run it again. Do not write the file another way.

Then give the user the path the script printed and the next step from the note, in one or two sentences. Do not commit the note.
