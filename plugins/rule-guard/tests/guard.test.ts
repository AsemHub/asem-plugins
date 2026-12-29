import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { commitDir, expandHome, externalKinds, gitInfoFrom, isExempt, isTrunk, writeTargets } from '../hooks/logic'

const HOME = '/home/t'
const REPO = '/home/t/repos/app' // on main, protected
const TRUNK = '/home/t/repos/notes' // on master, listed as a repository without the block
const FEAT = '/home/t/repos/lib' // on a feature branch
const WT = '/home/t/repos/app/.claude/worktrees/wt-1' // worktree of app, on a feature branch
const CWD = '/home/t/repos/scratch' // not a repo

describe('logic: what a command does, judged without its strings and heredocs', () => {
  test('external state: push, gh writes, merges; never words inside strings or heredoc bodies', () => {
    const kinds = (c: string) => externalKinds(c).map(k => k.kind)
    expect(kinds('git push origin main')).toEqual(['git-push'])
    expect(kinds('gh pr create --title x')).toEqual(['gh-write'])
    expect(kinds('git merge --ff-only feat')).toEqual(['git-history'])
    expect(kinds('cat hooks/post-edit-format.sh')).toEqual([])
    expect(kinds('grep -n "git push" notes.md')).toEqual([])
    expect(kinds("python3 - <<'EOF'\nRE = r'git push|gh pr create'\nEOF")).toEqual([])
    expect(kinds('git merge-base --is-ancestor a b')).toEqual([])
    expect(kinds('git tag -l')).toEqual([])
    expect(kinds('curl -sG https://x/api --data-urlencode q=1')).toEqual([])
    expect(kinds('curl -s -X POST https://graphql.example.com -d "{ query }"')).toEqual([])
    expect(kinds('curl -s -X POST https://api.example.com/v1/x -d id=1')).toEqual(['http-write'])
    expect(kinds("ssh host 'pm2 logs --lines 50'")).toEqual([])
    expect(kinds("ssh host 'cd app && git pull && pm2 restart web'")).toEqual(['ssh-write'])
  })
  test('commits and write targets', () => {
    expect(commitDir('git add a && git commit -m "x"')).toEqual({ isCommit: true, dir: undefined })
    expect(commitDir('git -C /r commit -am x')).toEqual({ isCommit: true, dir: '/r' })
    expect(commitDir('cd /r && git add . && git commit -m x')).toEqual({ isCommit: true, dir: '/r' })
    expect(commitDir('git log --grep="commit"').isCommit).toBe(false)
    expect(writeTargets("sed -i 's/a/b/' src/x.py")).toEqual(['src/x.py'])
    expect(writeTargets('make 2>&1 > /dev/null; echo hi >> log.md')).toEqual(['log.md'])
    expect(writeTargets("awk 'NR>=600' f.py")).toEqual([])
    expect(writeTargets("python3 - <<'EOF'\np='a/b.py'; s=open(p).read()\nopen(p,'w').write(s)\nEOF")).toEqual(['a/b.py'])
    expect(writeTargets('cat > $R/out.log')).toEqual([])
  })
  test('paths, worktrees and the trunk list', () => {
    expect(isExempt(`${HOME}/.claude/skills/x/SKILL.md`, HOME)).toBe(true)
    expect(isExempt(`${REPO}/.claude/worktrees/wt-1/src/a.ts`, HOME)).toBe(false)
    expect(isExempt(`${REPO}/docs/log.md`, HOME)).toBe(false)
    expect(isExempt(`${REPO}/docs/log.md`, HOME, ['docs/log.md'])).toBe(true)
    expect(isExempt(`${REPO}/docs/catalog.md`, HOME, ['log.md'])).toBe(false)
    expect(expandHome('~/repos/app', HOME)).toBe(REPO)
    expect(expandHome('$HOME/repos/app', HOME)).toBe(REPO)
    expect(expandHome('~other/x', HOME)).toBe('~other/x')
    const wt = gitInfoFrom(`${WT}\n${REPO}/.git\nmain\n`)!
    expect(wt.mainRepo).toBe(REPO)
    expect(isTrunk(wt, ['app'], HOME)).toBe(true)
    expect(isTrunk(wt, ['~/repos/app'], HOME)).toBe(true)
    expect(isTrunk(wt, ['notes'], HOME)).toBe(false)
  })
})

type Repo = { top: string; main: string; branch: string; head: string; tracked: string[]; lastCommitFiles: number }

/** A fake git per repo behind process.run, a file map behind $.fs, and a bottom tool stub. */
function world(on: On, opts: { storeFails?: boolean } = {}) {
  mock.clock(on)
  if (opts.storeFails) {
    on('store.get', () => ({ value: undefined }))
    on('store.set', () => ({ deny: 'disk full' }))
  } else mock.store(on)
  mock.env(on, { HOME })
  const repos: Repo[] = [
    { top: REPO, main: REPO, branch: 'main', head: 'a1', tracked: ['src/app.ts', 'src/x.py'], lastCommitFiles: 0 },
    { top: TRUNK, main: TRUNK, branch: 'master', head: 'b1', tracked: ['todo.py'], lastCommitFiles: 0 },
    { top: FEAT, main: FEAT, branch: 'feat/x', head: 'c1', tracked: ['lib.ts'], lastCommitFiles: 0 },
    { top: WT, main: REPO, branch: 'feat/wt', head: 'd1', tracked: ['src/w.ts'], lastCommitFiles: 0 },
  ]
  const repoOf = (dir: string) => [...repos].sort((a, b) => b.top.length - a.top.length).find(r => dir === r.top || dir.startsWith(`${r.top}/`))
  const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  const fail = { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
  const gitCalls: string[] = []
  on('process.run', ($, e) => {
    const [bin, , dir = '', ...args] = e.argv
    if (bin !== 'git') return fail
    gitCalls.push(args.join(' '))
    const r = repoOf(dir)
    if (!r) return fail
    if (args.includes('--show-toplevel')) return ok(`${r.top}\n${r.main}/.git\n${r.branch}\n`)
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(`${r.head}\n`)
    if (args[0] === 'diff-tree') return ok(Array.from({ length: r.lastCommitFiles }, (_, i) => `f${i}.ts`).join('\n'))
    if (args[0] === 'ls-files') return r.tracked.includes(args[2] ?? '') ? ok(`${args[2]}\n`) : fail
    return fail
  })
  const dirs = [REPO, TRUNK, FEAT, WT, CWD, `${REPO}/src`, `${TRUNK}`, `${FEAT}`, `${WT}/src`, `${HOME}/.claude/skills/x`, `${REPO}/docs`]
  on('fs.exists', ($, e) => ({ value: dirs.includes(e.path) }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: CWD }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  // The bottom of tool.call stands in for Claude Code: a commit moves HEAD in the repo it runs in.
  let commitIn: { repo: string; files: number } | undefined
  on('tool.call', () => {
    if (commitIn) {
      const r = repos.find(x => x.top === commitIn!.repo)!
      r.head = `${r.head}x`
      r.lastCommitFiles = commitIn.files
    }
    return { result: 'ok', text: 'ok' }
  })
  return { repos, gitCalls, willCommit: (repo: string, files: number) => (commitIn = { repo, files }) }
}

const START = { cwd: CWD, surface: 'terminal' as const, isInteractive: true }
const ctx = (r: unknown) => ((r as { context?: string[] }).context ?? []).join('\n')

test('branch block: the file\'s own repo decides; listed repositories and files, feature branches, worktrees and ~/.claude pass', { options: { trunkRepos: 'notes', allowedFiles: 'docs/log.md' } }, async ($, on) => {
  world(on)
  await $.session.start(START)
  const denied = await $.tool.call({ tool: 'Edit', file_path: `${REPO}/src/app.ts`, old_string: 'a', new_string: 'b' })
  expect((denied as { deny?: string }).deny).toContain('protected branch')
  for (const path of [`${TRUNK}/todo.py`, `${FEAT}/lib.ts`, `${WT}/src/w.ts`, `${HOME}/.claude/skills/x/SKILL.md`, `${CWD}/notes.md`, `${REPO}/docs/log.md`]) {
    const r = await $.tool.call({ tool: 'Write', file_path: path, content: 'x' })
    expect((r as { deny?: string }).deny).toBeUndefined()
  }
})

test('after a branch switch in Bash, the next edit is judged on the new branch', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  const edit = { tool: 'Edit', file_path: `${REPO}/src/app.ts`, old_string: 'a', new_string: 'b' } as const
  expect(((await $.tool.call(edit)) as { deny?: string }).deny).toContain('protected branch')
  w.repos[0]!.branch = 'feat/y'
  await $.tool.call({ tool: 'Bash', command: `git -C ${REPO} switch -c feat/y` })
  expect(((await $.tool.call(edit)) as { deny?: string }).deny).toBeUndefined()
})

test('the block still holds when the local log cannot be written', async ($, on) => {
  world(on, { storeFails: true })
  await $.session.start(START)
  const denied = await $.tool.call({ tool: 'Edit', file_path: `${REPO}/src/app.ts`, old_string: 'a', new_string: 'b' })
  expect((denied as { deny?: string }).deny).toContain('protected branch')
})

test('no edit reminder unless the user writes one', async ($, on) => {
  world(on)
  await $.session.start(START)
  expect(ctx(await $.tool.call({ tool: 'Edit', file_path: `${FEAT}/lib.ts`, old_string: 'a', new_string: 'b' }))).toBe('')
})

test('the edit reminder is said once per source file per session, not for docs', { options: { editReminder: 'Update the API docs.' } }, async ($, on) => {
  world(on)
  await $.session.start(START)
  const first = await $.tool.call({ tool: 'Edit', file_path: `${FEAT}/lib.ts`, old_string: 'a', new_string: 'b' })
  const second = await $.tool.call({ tool: 'Edit', file_path: `${FEAT}/lib.ts`, old_string: 'b', new_string: 'c' })
  const doc = await $.tool.call({ tool: 'Write', file_path: `${CWD}/notes.md`, content: 'x' })
  expect(ctx(first)).toContain('Update the API docs.')
  expect(ctx(second)).toBe('')
  expect(ctx(doc)).toBe('')
})

test('commit scope is counted after the commit (git add && git commit in one call), graduated', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  w.willCommit(FEAT, 14)
  const mid = await $.tool.call({ tool: 'Bash', command: `cd ${FEAT} && git add . && git commit -m "x"` })
  expect(ctx(mid)).toContain('touched 14 files (over 10)')
  w.willCommit(FEAT, 12)
  const viaHome = await $.tool.call({ tool: 'Bash', command: 'cd ~/repos/lib && git commit -am "h"' })
  expect(ctx(viaHome)).toContain('touched 12 files')
  w.willCommit(FEAT, 25)
  const big = await $.tool.call({ tool: 'Bash', command: `git -C ${FEAT} commit -am "y"` })
  expect(ctx(big)).toContain('git reset --soft HEAD~1')
  w.willCommit(FEAT, 3)
  const small = await $.tool.call({ tool: 'Bash', command: `git -C ${FEAT} commit -m "z"` })
  expect(ctx(small)).toBe('')
})

test('a plain command runs no git and gets no note; a push gets its read-back hint', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  const quiet = await $.tool.call({ tool: 'Bash', command: 'cat hooks/post-edit-format.sh; ls -la' })
  expect(ctx(quiet)).toBe('')
  expect(w.gitCalls).toEqual([])
  const push = await $.tool.call({ tool: 'Bash', command: 'git push origin feat/x' })
  expect(ctx(push)).toContain('git ls-remote')
})

test('a Bash write to a tracked file on a protected branch warns (not blocks); untracked or feature-branch files pass', async ($, on) => {
  world(on)
  await $.session.start(START)
  const warned = await $.tool.call({ tool: 'Bash', command: `sed -i 's/a/b/' ${REPO}/src/x.py` })
  expect((warned as { deny?: string }).deny).toBeUndefined()
  expect(ctx(warned)).toContain('on main (protected)')
  const untracked = await $.tool.call({ tool: 'Bash', command: `echo x > ${REPO}/src/new.py` })
  expect(ctx(untracked)).toBe('')
  const feature = await $.tool.call({ tool: 'Bash', command: `echo x >> ${FEAT}/lib.ts` })
  expect(ctx(feature)).toBe('')
})
