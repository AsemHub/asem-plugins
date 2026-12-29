# iss-recall

You solved this error three weeks ago and wrote it down. Today it is back, and Claude starts from zero.

`iss-recall` closes that gap. When a Bash command fails, it compares the error with the problems you have written down in
`docs/known-issues.md`. If one fits, Claude gets a one-line pointer to that entry along with the error:

```text
iss-recall: possible match: ISS-001 — npm run export stops with TypeError: Cannot read properties of undefined (reading 'postalCode'). (docs/known-issues.md; shared: "typeerror: cannot read properties of un…", export, typeerror, read, properties)
```

If nothing fits, it stays silent. It makes no network requests and no model calls.

## Install

```text
/plugin install iss-recall --marketplace AsemHub/asem-plugins
```

## Write your first entry

Create `docs/known-issues.md` in your repository. Each problem is one section:

```markdown
# Known issues

## ISS-001: Report export crashes on orders without a `shippingAddress`

**Symptom**: `npm run export` stops with `TypeError: Cannot read properties of undefined (reading 'postalCode')`.
**Root cause**: `formatAddress` in the exporter expects every order to have a shippingAddress; pickup orders have none.
**Solution**: skip the address block for pickup orders.
```

What the plugin reads:

| Part | Needed | Used for |
| --- | --- | --- |
| `## ISS-<number>: <title>` | yes | finding the entry and matching |
| `**Symptom**:` | recommended | matching, and the text shown in the note |
| `**Root cause**:` | recommended | matching |
| anything else, such as `**Solution**:` | no | Claude reads it when it opens the entry |

Put the exact error text between backticks or double quotes in the Symptom. A quoted piece of 20 characters or more
that appears in a new error is a match by itself, unless it holds only words that every error uses, such as "no such file or
directory".

## How it matches

- Only failed Bash commands are checked.
- The file is looked for from the folder the command runs in (a leading `cd` counts) up to the top of the
  repository, at most 12 folders.
- An error matches an entry when it shares enough words with it, rare words counting more, and at least one of them looks
  like a name from code. A quoted piece of the Symptom also matches.
- The same entry is not repeated for the same command within ten minutes.

`/iss-recall` shows which file is used, the limits, and the latest decisions with their reasons.

## Settings

Change them in `/config`.

| Setting | Default | Meaning |
| --- | --- | --- |
| Shared words (minimum) | 3 | Different words an error must share with an entry |
| Score (minimum) | 6 | How strong a match must be; raise it if you get notes that don't fit |
| Entries per failure | 2 | Most entries in one note (5 at most) |

## Limits

- The file name and the `ISS-<number>` headings are fixed.
- Matching compares words, not meaning. An entry that describes the problem without its error text is rarely found.
- Words are compared in the Latin alphabet, and the common words it ignores are English. For errors in other languages, quote the
  exact error text.
- Files over 2 MB are skipped.
- The Symptom's first line is passed to Claude. In a repository you don't trust, treat that file like any other text in it.
- The last 200 decisions are kept on your machine, with the first characters of errors that did not match.

## Requirements and tests

Needs Claude Code 2.1.287 or later, the first version with mods (plugins that run code inside Claude Code). The automated
tests pass on Linux with 2.1.287, 2.1.323 and 2.1.358. macOS and Windows are not tested.

## License

MIT
