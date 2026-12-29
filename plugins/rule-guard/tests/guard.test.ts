import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { commitDir, externalKinds, gitInfoFrom, isExempt, isTrunk, writeTargets } from '../hooks/logic'
import { expandHome, parseShell } from '../hooks/shell'

const HOME = '/home/t'
const REPO = '/home/t/repos/app' // on main, protected
const TRUNK = '/home/t/repos/notes' // on master, listed as a repository without the block
const FEAT = '/home/t/repos/lib' // on a feature branch
const WT = '/home/t/repos/app/.claude/worktrees/wt-1' // worktree of app, on a feature branch
const CWD = '/home/t/repos/scratch' // not a repo

describe('logic: what a command does, judged without its strings and heredocs', () => {
  const parse = (c: string) => parseShell(c, '/w', HOME)
  const kinds = (c: string) => externalKinds(parse(c)).map(k => k.kind)

  test('changes outside the machine are recognised, however they are spelled', () => {
    const cases: [string, string[]][] = [
      ['git push origin main', ['git-push']],
      ['cd "/my app" && git -C sub -c a=b push', ['git-push']],
      ['sudo -u deploy git push', ['git-push']],
      ['sudo -n git push', ['git-push']],
      ['bash -lc "npm test && git push"', ['git-push']],
      ['url=$(git push 2>&1)', ['git-push']],
      ["git commit -m \"$(cat <<'EOF'\nfix: don't do (it\nEOF\n)\" && git push", ['git-push']],
      ['$(echo "a ) b") && git push', ['git-push']],
      ['until git push; do sleep 1; done', ['git-push']],
      ['if a; then b; elif git push; then c; fi', ['git-push']],
      ['eval "git push" ; bash <<EOF\ngh pr merge 3\nEOF', ['git-push', 'gh-write']],
      ['echo main | xargs -n 1 git push origin', ['git-push']],
      ['git merge --ff-only feat', ['git-history']],
      ['git reset --hard HEAD~1; git tag v1', ['git-history']],
      ['gh pr create --title x', ['gh-write']],
      ['gh api repos/a/b/issues -f title=x', ['gh-write']],
      ['gh api -X DELETE repos/a/b', ['gh-write']],
      ["gh api graphql -f query='mutation { x }'", ['gh-write']],
      ['curl -s -X POST https://api.example.com/v1/x -d id=1', ['http-write']],
      ['curl -sXPOST https://api.example.com', ['http-write']],
      ['curl --request "DELETE" https://api.example.com', ['http-write']],
      ["curl --json '{}' https://api.example.com", ['http-write']],
      ['curl -F file=@a.png https://api.example.com', ['http-write']],
      ['wget --method=PUT https://api.example.com', ['http-write']],
      ['scp a.txt host:/srv/', ['remote-copy']],
      ["ssh -p 22 host 'cd app && git pull && pm2 restart web'", ['ssh-write']],
      ['sudo systemctl restart nginx', ['service']],
      ['psql app -c "DELETE FROM users"', ['database']],
      ["mysql -e 'DROP TABLE x'", ['database']],
      ['sqlite3 app.db "UPDATE users SET a = 1"', ['database']],
      ['psql app <<SQL\nINSERT INTO t VALUES (1);\nSQL', ['database']],
      ['vercel --prod', ['deploy']],
      ['vercel', ['deploy']],
      ['vercel ./dir', ['deploy']],
      ['vercel --cwd build --prod', ['deploy']],
      ['vercel --token x', ['deploy']],
      ['pnpm dlx vercel --prod', ['deploy']],
      ['docker build --push -t a/b .', ['deploy']],
      ['/usr/bin/sudo git push', ['git-push']],
      ['ssh host reboot', ['ssh-write']],
      ['ssh host "sudo reboot"', ['ssh-write']],
      ['npm --workspace a publish', ['deploy']],
      ['kubectl rollout restart deploy/web', ['deploy']],
      ["ssh host bash <<'EOF'\nsystemctl restart web\nEOF", ['ssh-write']],
      ['kubectl -n web apply -f x.yaml', ['deploy']],
      ['pnpm publish && docker push a/b', ['deploy']],
      ['terraform apply -auto-approve', ['deploy']],
    ]
    for (const [cmd, want] of cases) expect([cmd, kinds(cmd)]).toEqual([cmd, want])
  })
  test('commands that change nothing outside, and words in strings, heredocs and comments, are not', () => {
    for (const cmd of [
      'grep -n "git push" notes.md',
      "echo 'gh pr create' # git push",
      "python3 - <<'EOF'\nRE = r'git push|gh pr create'\nEOF",
      'git commit -m "prepare git push"',
      'git stash push',
      'git add src/push.ts && git checkout feat/push-notifications',
      'git diff src/merge.ts',
      'git config pull.rebase true',
      'git push --dry-run',
      'git merge-base --is-ancestor a b',
      'git merge --abort',
      'git tag -l',
      'git tag --sort=-creatordate',
      'git merge --help',
      'git rebase --show-current-patch',
      'vercel ls',
      'vercel env pull',
      'vercel rm x',
      'vercel -v',
      'rsync -avn a host:/b',
      'rsync --dry-run a host:/b',
      'kubectl describe create',
      'vercel --version',
      'npm run publish-docs',
      "ssh host 'ps aux | grep stop'",
      'gh pr view 3',
      'gh api repos/a/b',
      "gh api graphql -f query='{ viewer { login } }'",
      'curl -sG https://api.example.com --data-urlencode q=1',
      'curl -s -X POST https://graphql.example.com -d "{ query }"',
      'curl -o post.html https://example.com',
      'scp host:/srv/log.txt .',
      "ssh host 'pm2 logs --lines 50'",
      'systemctl status nginx',
      'psql app -c "SELECT * FROM updates"',
      'npm publish --dry-run',
      'kubectl get pods',
      'cat hooks/post-edit-format.sh',
    ])
      expect([cmd, kinds(cmd)]).toEqual([cmd, []])
  })
  test('the folder a commit runs in', () => {
    const dir = (c: string) => commitDir(parse(c))
    expect(dir('git add a && git commit -m "x"')).toBe('/w')
    expect(dir('git -C /r commit -am x')).toBe('/r')
    expect(dir('cd /r && git add . && git commit -m x')).toBe('/r')
    expect(dir('cd "/my app" && cd sub && git commit -m x')).toBe('/my app/sub')
    expect(dir('git -C "/my app" commit -m x')).toBe('/my app')
    expect(dir('cd ~/repos/lib; git commit -m x')).toBe(FEAT)
    expect(dir('cd "$HOME/repos/lib"; git commit -m x')).toBe(FEAT)
    expect(dir('cd "$DIR" && git commit -m x')).toBeUndefined()
    expect(dir('git log --grep="commit"')).toBeUndefined()
  })
  test('the files a command writes', () => {
    const files = (c: string) => writeTargets(parse(c))
    expect(files("sed -i 's/a/b/' src/x.py")).toEqual(['/w/src/x.py'])
    expect(files(`sed -i '' -e 's/a/b/' "src/my file.py" b.py`)).toEqual(['/w/src/my file.py', '/w/b.py'])
    expect(files("sed -n 's/a/b/p' src/x.py")).toEqual([])
    expect(files('make 2>&1 > /dev/null; echo hi >> log.md')).toEqual(['/w/log.md'])
    expect(files('cd sub && echo hi > "a b.md" 2>err.log')).toEqual(['/w/sub/a b.md', '/w/sub/err.log'])
    expect(files('echo hi | tee -a "f.md" >/dev/null')).toEqual(['/w/f.md'])
    expect(files('cat > /r/x.ts <<EOF\na > b\nEOF\necho done')).toEqual(['/r/x.ts'])
    expect(files("awk 'NR>=600' f.py")).toEqual([])
    expect(files('git commit -m "a <a@example.com> b"')).toEqual([])
    expect(files("python3 - <<'EOF'\np='a/b.py'; s=open(p).read()\nopen(p,'w').write(s)\nEOF")).toEqual(['/w/a/b.py'])
    expect(files('cat > $R/out.log')).toEqual([])
    expect(files('(cd a; ls); echo x > f')).toEqual(['/w/f'])
    expect(files('[[ $a > b ]] && echo $((a > 3)); ((a > 4))')).toEqual([])
    expect(files('cd "$R" && echo x > out.log')).toEqual([])
  })
  test('unfinished or very long input ends quickly', () => {
    for (const c of ['echo "a', "echo 'a", 'echo $(a', 'cat <<EOF\nx', 'a `b', '$('.repeat(5000), 'x\\', '$((', '(((', 'cd a;'.repeat(20000), '"$('.repeat(20000), 'ssh h '.repeat(3000)]) {
      expect(Array.isArray(parse(c))).toBe(true)
      expect(kinds(c)).toEqual([])
    }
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
  let hasFailed = false
  on('tool.call', () => {
    if (hasFailed) return { isError: true, result: 'Exit code 1', text: 'Exit code 1' }
    if (commitIn) {
      const r = repos.find(x => x.top === commitIn!.repo)!
      r.head = `${r.head}x`
      r.lastCommitFiles = commitIn.files
    }
    return { result: 'ok', text: 'ok' }
  })
  return { repos, gitCalls, fail: () => (hasFailed = true), willCommit: (repo: string, files: number) => (commitIn = { repo, files }) }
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
  const big = await $.tool.call({ tool: 'Bash', command: `git -C "${FEAT}" commit -am "y"` })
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
  w.fail()
  expect(ctx(await $.tool.call({ tool: 'Bash', command: 'git push origin feat/x' }))).toBe('')
})

test('notebooks are guarded like files, and /rule-guard shows the settings and decisions of this session', async ($, on) => {
  world(on)
  await $.session.start(START)
  const denied = await $.tool.call({ tool: 'NotebookEdit', notebook_path: `${REPO}/src/a.ipynb`, new_source: 'x' })
  expect((denied as { deny?: string }).deny).toContain('protected branch')
  const report = await $.command.run({ command: 'rule-guard', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(report.text).toContain('protected: main master')
  expect(report.text).toContain('a.ipynb')
})

test('a path that is not absolute does not hang the check', async ($, on) => {
  world(on)
  await $.session.start(START)
  const r = await $.tool.call({ tool: 'Write', file_path: 'C:\\repo\\new.ts', content: 'x' })
  expect((r as { deny?: string }).deny).toBeUndefined()
})

test('a Bash write to a tracked file on a protected branch warns (not blocks); untracked or feature-branch files pass', async ($, on) => {
  world(on)
  await $.session.start(START)
  const warned = await $.tool.call({ tool: 'Bash', command: `sed -i 's/a/b/' "${REPO}/src/x.py"` })
  expect((warned as { deny?: string }).deny).toBeUndefined()
  expect(ctx(warned)).toContain('on main (protected)')
  const untracked = await $.tool.call({ tool: 'Bash', command: `echo x > ${REPO}/src/new.py` })
  expect(ctx(untracked)).toBe('')
  const feature = await $.tool.call({ tool: 'Bash', command: `echo x >> ${FEAT}/lib.ts` })
  expect(ctx(feature)).toBe('')
})
