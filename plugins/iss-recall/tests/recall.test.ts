import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, ToolCallResult } from 'claude-code'

import { errorWindow, parseIssues, score } from '../hooks/logic'
import { failedOutput } from '../hooks/printed-status'

const HOME = '/home/t'
const REPO = '/home/t/repos/app' // has docs/known-issues.md and .git
const BARE = '/home/t/repos/bare' // a repo with no known-issues file
const FILE = `${REPO}/docs/known-issues.md`

// An invented file in the documented format: headings, **Field**: lines, quoted error text.
const ISSUES = `# Known issues

## ISS-001: Report export crashes on orders without a \`shippingAddress\`

**Symptom**: \`npm run export\` stops with \`TypeError: Cannot read properties of undefined (reading 'postalCode')\`.
**Root cause**: \`formatAddress\` in the exporter expects every order to have a shippingAddress; pickup orders have none.
**Solution**: skip the address block for pickup orders.

## ISS-002: Integration tests refuse to start: "database schema is newer than this build"

**Symptom**: every integration test prints \`database schema is newer than this build: run the migrations of the current branch\`.
**Root cause**: the local database keeps the migrations of the branch that ran last.

## ISS-003: \`parseDuration\` returns \`null\`, not \`undefined\`, for empty input

**Symptom**: tsc TS2345 "Argument of type 'number | null' is not assignable to parameter of type 'number | undefined'" on \`parseDuration(raw)\`.
**Root cause**: \`parseDuration\` is declared as \`number | null\`.

## ISS-004 (was a duplicate ISS-002): \`EADDRINUSE\` when the preview server restarts

**Symptom**: \`Error: listen EADDRINUSE: address already in use :::4173\`.
**Root cause**: the old preview server is still running after a crash of the watcher.
`

const EXPORT_ERR =
  "Exit code 1\nsrc/export.ts:41\nTypeError: Cannot read properties of undefined (reading 'postalCode')\n    at formatAddress (src/export.ts:41:22)"

type World = { clock: ReturnType<typeof mock.clock>; files: Record<string, string>; mtime: number; failWith: string | undefined; prints: string; reads: number }

/** A file map behind $.fs, the session in REPO, and a bottom Bash stub that fails with `failWith`. */
function world(on: On, cwd = REPO): World {
  const w: World = { clock: mock.clock(on), files: { [FILE]: ISSUES }, mtime: 1, failWith: EXPORT_ERR, prints: 'ok', reads: 0 }
  mock.store(on)
  mock.env(on, { HOME })
  const dirs = [`${REPO}/.git`, `${BARE}/.git`]
  on('fs.exists', ($, e) => ({ value: dirs.includes(e.path) || e.path in w.files }))
  on('fs.stat', ($, e) =>
    e.path in w.files
      ? { value: { kind: 'file' as const, size: (w.files[e.path] ?? '').length, mtimeMs: w.mtime, isLink: false } }
      : { deny: 'ENOENT' },
  )
  on('fs.read', ($, e) => {
    w.reads++
    return e.path in w.files ? { value: w.files[e.path] ?? '' } : { deny: 'ENOENT' }
  })
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('tool.call', (): ToolCallResult =>
    w.failWith === undefined ? { result: w.prints, text: w.prints } : { isError: true, result: w.failWith, text: w.failWith },
  )
  return w
}

const START = { cwd: REPO, surface: 'terminal' as const, isInteractive: true }
const ctx = (r: unknown) => ((r as { context?: string[] }).context ?? []).join('\n')

describe('logic: parse and score', () => {
  test('headings, the duplicate-heading form, symptom lines and quoted phrases', () => {
    const idx = parseIssues(ISSUES)
    expect(idx.entries.map(e => e.id)).toEqual(['ISS-001', 'ISS-002', 'ISS-003', 'ISS-004'])
    expect(idx.entries[3]?.title).toBe('EADDRINUSE when the preview server restarts')
    expect(idx.entries[1]?.phrases).toContain('database schema is newer than this build')
  })
  test('common failures that no entry describes match nothing', () => {
    const idx = parseIssues(ISSUES)
    const th = { minShared: 3, minScore: 6, maxMatches: 2 }
    for (const err of [
      'Exit code 128\nfatal: not a git repository (or any of the parent directories): .git',
      "Exit code 1\nsed: -e expression #1, char 1: unknown command: ','",
      "Exit code 1\nTraceback (most recent call last):\n  File \"x.py\", line 3, in <module>\nModuleNotFoundError: No module named 'requests'",
      "Exit code 2\nls: cannot access '/home/t/repos/app/foo': No such file or directory",
      'Exit code 127\n/usr/bin/bash: line 1: tsc: command not found',
      "Exit code 2\nhooks/register.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      'Exit code 1\n✗ match test\n  expected "a" to contain "b"\n1 failed, 3 passed',
    ])
      expect(score(idx, errorWindow(err, [REPO, HOME]), th)).toEqual([])
  })
  test('real error text names its entry', () => {
    const idx = parseIssues(ISSUES)
    const th = { minShared: 3, minScore: 6, maxMatches: 2 }
    const top = (err: string) => score(idx, errorWindow(err, [REPO, HOME]), th)[0]?.id
    expect(top(EXPORT_ERR)).toBe('ISS-001')
    expect(top('Exit code 1\nFAIL tests/orders.int.ts\ndatabase schema is newer than this build: run the migrations of the current branch (found 41, expected 39)')).toBe('ISS-002')
    expect(top("Exit code 2\nsrc/timer.ts(88,9): error TS2345: Argument of type 'number | null' is not assignable to parameter of type 'number | undefined'.")).toBe('ISS-003')
  })
})

test('a failing Bash call whose error matches gets one note naming the entry', async ($, on) => {
  world(on)
  await $.session.start(START)
  const r = await $.tool.call({ tool: 'Bash', command: 'npm run export' })
  expect((r as { isError?: boolean }).isError).toBe(true)
  const note = ctx(r)
  expect(note).toContain('iss-recall: possible match: ISS-001 — ')
  expect(note).toContain('docs/known-issues.md')
  expect(note.split('\n').length).toBe(1)
  expect(note.length).toBeLessThan(400)
})

test('no match: a failure the file does not describe passes through untouched', async ($, on) => {
  const w = world(on)
  w.failWith = 'Exit code 128\nfatal: not a git repository (or any of the parent directories): .git'
  await $.session.start(START)
  const r = await $.tool.call({ tool: 'Bash', command: 'git status' })
  expect((r as { isError?: boolean }).isError).toBe(true)
  expect(ctx(r)).toBe('')
})

test('no known-issues file between the cwd and the repo root: silent, nothing read', async ($, on) => {
  const w = world(on, BARE)
  await $.session.start({ ...START, cwd: BARE })
  const r = await $.tool.call({ tool: 'Bash', command: 'npm run export' })
  expect(ctx(r)).toBe('')
  expect(w.reads).toBe(0)
})

test('a leading cd into the repo finds its file from elsewhere', async ($, on) => {
  world(on, BARE)
  await $.session.start({ ...START, cwd: BARE })
  const r = await $.tool.call({ tool: 'Bash', command: `cd ${REPO}/src && npm run export` })
  expect(ctx(r)).toContain('ISS-001')
})

test('a leading cd ~/… or $HOME/… resolves against HOME, not the cwd', async ($, on) => {
  world(on, BARE)
  await $.session.start({ ...START, cwd: BARE })
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'cd ~/repos/app && npm run export' }))).toContain('ISS-001')
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'cd $HOME/repos/app; npm run export' }))).toContain('ISS-001')
})

test('a successful call is ignored, even when its output reads like an entry', async ($, on) => {
  const w = world(on)
  w.failWith = undefined
  await $.session.start(START)
  const r = await $.tool.call({ tool: 'Bash', command: 'echo ok' })
  expect(ctx(r)).toBe('')
  expect(w.reads).toBe(0)
})

test('a bare exit code (grep with no hit) and a command reading known-issues itself get nothing', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  w.failWith = 'Exit code 1'
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'grep -n nothing src/a.ts' }))).toBe('')
  w.failWith = EXPORT_ERR
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'grep -n postalCode docs/known-issues.md && false' }))).toBe('')
})

test('the same entry for the same command is not repeated within 10 minutes', async ($, on) => {
  world(on)
  await $.session.start(START)
  const cmd = 'npm run export'
  expect(ctx(await $.tool.call({ tool: 'Bash', command: cmd }))).toContain('ISS-001')
  expect(ctx(await $.tool.call({ tool: 'Bash', command: cmd }))).toBe('')
  expect(ctx(await $.tool.call({ tool: 'Bash', command: `${cmd} --verbose` }))).toContain('ISS-001')
})

test('an edit to the file is picked up on the next failure; an unchanged file is read once', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  w.failWith = 'Exit code 1\nZodError: invalid_union at payload.items[3].kind_v2 (expected "bundle" | "single")'
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run sync' }))).toBe('')
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run sync -- --dry' }))).toBe('')
  expect(w.reads).toBe(1)
  w.files[FILE] = `${ISSUES}\n## ISS-005: sync rejects bundles\n\n**Symptom**: \`ZodError: invalid_union at payload.items[3].kind_v2\` on every sync.\n**Root cause**: the schema has no bundle variant for kind_v2.\n`
  w.mtime = 2
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run sync' }))).toContain('ISS-005')
  expect(w.reads).toBe(2)
})

test('a quoted phrase in another alphabet matches by itself', async ($, on) => {
  const w = world(on)
  w.files[FILE] = `${ISSUES}\n## ISS-005: Импорт\n\n**Symptom**: \`не удалось прочитать файл настроек\`.\n`
  w.failWith = 'Exit code 1\nОшибка: не удалось прочитать файл настроек'
  await $.session.start(START)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: './import' }))).toContain('ISS-005')
})

test('a quoted phrase of words that every error uses is no match', async ($, on) => {
  const w = world(on)
  w.files[FILE] = `${ISSUES}\n## ISS-005: Missing fixture\n\n**Symptom**: \`No such file or directory\`.\n`
  w.failWith = 'Exit code 2\nls: cannot access data: No such file or directory'
  await $.session.start(START)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'ls data' }))).toBe('')
})

test('the repeat pause ends after 10 minutes', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  const cmd = 'npm run export'
  expect(ctx(await $.tool.call({ tool: 'Bash', command: cmd }))).toContain('ISS-001')
  await w.clock.advance(9 * 60_000)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: cmd }))).toBe('')
  await w.clock.advance(2 * 60_000)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: cmd }))).toContain('ISS-001')
})

test('the search stops at the top of the repository, and a new file is found at once', async ($, on) => {
  const w = world(on, BARE)
  w.files['/home/t/repos/docs/known-issues.md'] = ISSUES
  await $.session.start({ ...START, cwd: BARE })
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run export' }))).toBe('')
  w.files[`${BARE}/docs/known-issues.md`] = ISSUES
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run export' }))).toContain('ISS-001')
})

test('a file over 2 MB is skipped', async ($, on) => {
  const w = world(on)
  w.files[FILE] = ISSUES + ' '.repeat(2 * 1024 * 1024)
  await $.session.start(START)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'npm run export' }))).toBe('')
  expect(w.reads).toBe(0)
})

test('/iss-recall shows the file, the limits and the latest decisions', async ($, on) => {
  world(on)
  await $.session.start(START)
  await $.tool.call({ tool: 'Bash', command: 'npm run export' })
  const report = await $.command.run({ command: 'iss-recall', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(report.text).toContain(FILE)
  expect(report.text).toContain('at most 2 per failure')
  expect(report.text).toContain('"decision":"matched"')
})

test('at most maxMatches entries in one note', { options: { maxMatches: 1 } }, async ($, on) => {
  const w = world(on)
  w.failWith = `${EXPORT_ERR}\nError: listen EADDRINUSE: address already in use :::4173`
  await $.session.start(START)
  const note = ctx(await $.tool.call({ tool: 'Bash', command: 'npm run preview' }))
  expect(note.split('\n').length).toBe(1)
})

// ---- a failure inside a line that succeeds: only a printed exit status shows it

const SHOP = `# Known issues

## ISS-001: The build stops without a region

**Symptom**: \`sh build.sh\` prints \`Error: SHOP_REGION is not set in settings.ini\`.
**Root cause**: a fresh checkout has no SHOP_REGION in settings.ini.
`
const SOURCE = '#!/bin/sh\ngrep -q SHOP_REGION settings.ini || { echo "Error: SHOP_REGION is not set in settings.ini"; exit 1; }'
const SHOP_ERR = 'Error: SHOP_REGION is not set in settings.ini'

/** One Bash call that succeeds as a whole and prints `text`; answers the note. */
async function noteAfter($: Engine, on: On, command: string, text: string): Promise<string> {
  const w = world(on)
  w.files[FILE] = SHOP
  w.failWith = undefined
  w.prints = text
  await $.session.start(START)
  return ctx(await $.tool.call({ tool: 'Bash', command }))
}

const COMPOUND = 'cat build.sh && echo "--- run ---" && sh build.sh; echo "exit=$?"; git status -sb'

test('a failure in the middle of a line that succeeds is found by the exit status it prints', async ($, on) => {
  const note = await noteAfter($, on, COMPOUND, `${SOURCE}\n--- run ---\n${SHOP_ERR}\nexit=1\n## main`)
  expect(note).toContain('iss-recall: possible match: ISS-001 — ')
})

test('the same line with exit status 0 gets nothing, though it prints the error text of the script', async ($, on) => {
  expect(await noteAfter($, on, COMPOUND, `${SOURCE}\n--- run ---\nbuilt 3 pages\nexit=0\n## main`)).toBe('')
})

test('passing tests get nothing, though a test name holds the error text', async ($, on) => {
  const text = `✓ stops with "${SHOP_ERR}"\n12 passed, 0 failed\nexit=0`
  expect(await noteAfter($, on, 'npm test; echo "exit=$?"', text)).toBe('')
})

test('a line that succeeds and prints no exit status costs nothing', async ($, on) => {
  const w = world(on)
  w.files[FILE] = SHOP
  w.failWith = undefined
  w.prints = `${SHOP_ERR}\nexit=1`
  await $.session.start(START)
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'cat build.log' }))).toBe('')
  expect(w.reads).toBe(0)
})

test('the known-issues file in the same line still turns the check off', async ($, on) => {
  expect(await noteAfter($, on, 'sh build.sh; echo "exit=$?"; cat docs/known-issues.md', `${SHOP_ERR}\nexit=1\n${SHOP}`)).toBe('')
})

describe('failedOutput: the output of the part whose printed exit status is not 0', () => {
  const found: [name: string, command: string, text: string, output: string][] = [
    ['only the part after the separator', COMPOUND, `${SOURCE}\n--- run ---\nboom\nexit=1\n## main`, 'boom'],
    ['a chain is one part', 'cd app && npm run lint && npm test; echo "EXIT: $?"', 'lint ok\nboom\nEXIT: 2', 'lint ok\nboom'],
    ['${PIPESTATUS[0]} behind a pipe', 'npm test 2>&1 | tail -20; echo "exit=${PIPESTATUS[0]}"', 'boom\nexit=1', 'boom'],
    ['an echo that did not run', 'npm run build && echo "BUILD OK"; echo "exit=$?"', 'boom\nexit=1', 'boom'],
    ['|| echo', "sh a.sh || echo 'failed with' $?", 'boom\nfailed with 3', 'boom'],
    ['the second of two with the same label', 'sh a.sh; echo "exit=$?"\nsh b.sh; echo "exit=$?"', 'fine\nexit=0\nboom\nexit=1', 'boom'],
    ['both of two', 'sh a.sh; echo "a=$?"; sh b.sh; echo "b=$?"', 'boom a\na=1\nboom b\nb=1', 'boom a\nboom b'],
    ['comments, wrappers and assignments', '# build it\nCI=1 timeout 60 sh a.sh 2>&1; echo "exit=$?" # status', 'boom\nexit=1', 'boom'],
    ['git, when it does not print stored text', 'git push; echo "exit=$?"', 'boom\nexit=1', 'boom'],
  ]
  for (const [name, command, text, output] of found) test(name, () => expect(failedOutput(command, text)).toBe(output))

  const nothing: [name: string, command: string, text: string][] = [
    ['every status is 0', 'sh a.sh; echo "exit=$?"', 'boom\nexit=0'],
    ['no status is printed', 'sh a.sh; sh b.sh', 'boom\nexit=1'],
    ['a log is printed in the same part', 'cat build.log; sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['a log is printed by a pipe', 'cat build.log | sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['a log is printed behind a wrapper', 'sudo /usr/bin/tail -5 build.log; sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['a stored log is printed', 'docker logs web && sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['git history is printed', 'git -C app log -3; sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['1 is the answer of grep', 'npm test; grep -q x a.txt; echo "exit=$?"', 'boom\nexit=1'],
    ['1 is the answer of grep behind a pipe', 'npm test | grep FAIL; echo "exit=$?"', 'boom\nexit=1'],
    ['1 is the answer of test', 'npm test; [ -f out.js ]; echo "exit=$?"', 'boom\nexit=1'],
    ['1 is the answer of test in front of &&', 'npm test; test -f out.js && sh a.sh; echo "exit=$?"', 'boom\nexit=1'],
    ['the output holds the label too', 'sh a.sh; echo "exit=$?"', 'boom\nexit=1\nmore\nexit=0'],
    ['the output holds the separator too', 'sh a.sh; echo "---"; sh b.sh; echo "exit=$?"', 'boom\n---\nmore\n---\nboom\nexit=1'],
    ['a skipped echo, and a log with the same label after it', 'sh a.sh || echo "exit=$?"; cat build.log', 'fine\nboom\nexit=1'],
    ['a skipped echo, and a log with the same label before it', 'cat build.log\nsh a.sh && echo "exit=$?"; echo done', 'boom\nexit=1\ndone'],
    ['a skipped echo over two lines', 'sh a.sh ||\n  echo "exit=$?"; cat build.log', 'fine\nboom\nexit=1'],
    ['a skipped separator that the printed file holds too', 'cat notes.md && test -f x && echo "---" && sh a.sh; echo "exit=$?"', 'notes\n---\nboom\nexit=1'],
    ['the label is not a line of its own', 'sh a.sh; echo "exit=$?"', 'boomexit=1'],
    ['a status without a label', 'sh a.sh; echo $?', 'boom\n1'],
    ['a status in single quotes', "sh a.sh; echo 'exit=$?'", 'boom\nexit=1'],
    ['a status that goes to a file', 'sh a.sh; echo "exit=$?" > status.txt', 'boom\nexit=1'],
    ['a label with another variable', 'sh a.sh; echo "$NAME exit=$?"', 'boom\nexit=1'],
    ['the output starts as a stored file', 'sh a.sh; echo "exit=$?"', '<persisted-output>\nboom\nexit=1'],
    ['not a possible status', 'sh a.sh; echo "exit=$?"', 'boom\nexit=256'],
    ['a loop', 'for f in a b; do sh $f; echo "exit=$?"; done', 'boom\nexit=1'],
    ['a subshell', '(sh a.sh; echo "exit=$?")', 'boom\nexit=1'],
    ['a substitution', 'sh "$(pick)"; echo "exit=$?"', 'boom\nexit=1'],
    ['a heredoc', 'sh <<X\necho boom\nX\necho "exit=$?"', 'boom\nexit=1'],
    ['a background job', 'sh a.sh & echo "exit=$?"', 'boom\nexit=1'],
    ['an open quote', 'sh a.sh; echo "exit=$?', 'boom\nexit=1'],
  ]
  for (const [name, command, text] of nothing) test(`nothing: ${name}`, () => expect(failedOutput(command, text)).toBeUndefined())

  test('a long line is read in a moment', () => {
    const many = Array.from({ length: 5_000 }, (_, i) => `sh a${i}.sh; echo "s${i}=$?"`).join('; ')
    const out = Array.from({ length: 5_000 }, (_, i) => `s${i}=0`).join('\n')
    const t0 = Date.now()
    expect(failedOutput(many, out)).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(1_000)
  })
})
