// Pure parsing and decisions, no `$`: what a shell command does, judged on its shell text
// with heredoc bodies and quoted strings taken out (an analysis script that mentions
// "git push" in a string pushes nothing), and the write targets a command names.

export type Heredoc = { interpreter: string; body: string }

/** The command with heredoc bodies removed, and the bodies with the program fed by each. */
export const splitHeredocs = (cmd: string): { shell: string; bodies: Heredoc[] } => {
  const lines = cmd.split('\n')
  const out: string[] = []
  const bodies: Heredoc[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    out.push(line)
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)
    if (!m) continue
    const tag = m[2] ?? ''
    const before = line.slice(0, m.index)
    const interpreter = /\b(python3?|node|bash|sh|ruby|perl|cat|tee)\b(?!.*\b(python3?|node|bash|sh|ruby|perl|cat|tee)\b)/.exec(before)?.[1] ?? ''
    const body: string[] = []
    i++
    while (i < lines.length && (lines[i] ?? '').trim() !== tag) body.push(lines[i++] ?? '')
    bodies.push({ interpreter, body: body.join('\n') })
    out.push(tag)
  }
  return { shell: out.join('\n'), bodies }
}

/** Quoted strings emptied: `grep "git push"` and `echo 'post'` say nothing about effects. */
export const stripQuoted = (shell: string): string =>
  shell.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')

export type ExternalKind = { kind: string; hint: string }

const EXTERNAL: { kind: string; re: RegExp; hint: string }[] = [
  { kind: 'git-push', re: /\bgit\b[^;&|\n]*\bpush\b/, hint: 'it pushed: confirm the remote has it (`git ls-remote origin <branch>` or `git status -sb`)' },
  { kind: 'gh-write', re: /\bgh\s+((pr|issue|release|repo)\s+(create|merge|close|edit|comment|delete|reopen|ready|review)|api\b[^;&|\n]*(-X|--method)\s*(POST|PUT|PATCH|DELETE))/i, hint: 'it changed GitHub: read it back (`gh pr view` / `gh issue view` / `gh api` GET)' },
  { kind: 'git-history', re: /\bgit\b[^;&|\n]*\b(merge(?![-\w])|rebase|reset\s+--hard|tag\s+(?!-l\b|--list\b|--contains\b)[-\w]|branch\s+-[dDmM]\b|cherry-pick|revert)/, hint: 'it rewrote or moved history: check `git log --oneline -3` and `git status -sb`' },
  { kind: 'http-write', re: /\b(curl|wget)\b(?![^;&|\n]*\s(-[a-zA-Z]*G[a-zA-Z]*|--get)\b)[^;&|\n]*(-X\s*(POST|PUT|PATCH|DELETE)|\s--data(-\w+)?\b|\s-d\s|--post-data|--method=(POST|PUT|PATCH|DELETE))/, hint: 'it wrote over HTTP: GET the resource back rather than trusting the response' },
  { kind: 'remote-shell', re: /(^|[;&|\s])(ssh|scp|rsync)\s+[^;&|\n]*@?[\w.-]+:/, hint: 'it ran on or copied to a remote host: check the result there' },
  { kind: 'service', re: /\b(systemctl\s+(--user\s+)?(start|stop|restart|enable|disable|reload)|pm2\s+(start|stop|restart|delete|reload))\b/, hint: 'it changed a service: check its status (`systemctl status` / `pm2 status`)' },
  { kind: 'database', re: /\b(psql|sqlite3|mysql)\b[^;&|\n]*\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/i, hint: 'it wrote to a database: SELECT the rows back' },
  { kind: 'deploy', re: /\b(vercel\s+(deploy|--prod|promote)|wrangler\s+(deploy|publish)|npm\s+publish|docker\s+push|fly\s+deploy)\b/, hint: 'it deployed or published: check the live version or URL' },
]

/** Kinds of external state a command changes, judged on its shell text with quotes and heredocs out. */
export const externalKinds = (cmd: string): ExternalKind[] => {
  const shell = splitHeredocs(cmd).shell
  const plain = stripQuoted(shell)
  const hits: ExternalKind[] = EXTERNAL.filter(x => x.re.test(plain)).map(({ kind, hint }) => ({ kind, hint }))
  // A GraphQL POST that only queries reads; only a mutation writes.
  if (/\bgraphql\b/i.test(cmd) && !/\bmutation\b/.test(cmd)) {
    const i = hits.findIndex(h => h.kind === 'http-write')
    if (i >= 0) hits.splice(i, 1)
  }
  // ssh by itself is mostly reading logs; the remote command (quoted) decides.
  const ssh = /(?:^|[;&|\s])ssh\s+(.*)$/s.exec(shell)
  if (ssh && !hits.some(h => h.kind === 'remote-shell') && REMOTE_WRITE.test(ssh[1] ?? '')) {
    hits.push({ kind: 'ssh-write', hint: 'it changed state on a remote host: check the result there' })
  }
  return hits
}

const REMOTE_WRITE = /\b(restart|reload|stop|start|kill|rm|mv|cp|tee|sed\s+-i|git\s+(pull|reset|checkout|merge|switch)|pm2\s+(restart|stop|start|delete|reload|save)|systemctl\s+(restart|stop|start|enable|disable)|docker\s+(run|compose|stop|rm|restart|pull)|npm\s+(i|install|ci)|pip\s+install|apt(-get)?\s+install)\b|(?<![0-9&<>])>>?\s*(?!\/dev\/)[\w/~.]/

/** A `git commit` and the directory it runs in (`git -C d` or a leading `cd d &&`), relative or absolute. */
export const commitDir = (cmd: string): { isCommit: boolean; dir?: string } => {
  const plain = stripQuoted(splitHeredocs(cmd).shell)
  const m = /\bgit\b((?:\s+-C\s+(\S+))?(?:\s+-c\s+\S+)*)\s+commit\b/.exec(plain)
  if (!m) return { isCommit: false }
  if (m[2]) return { isCommit: true, dir: unquote(m[2]) }
  const cd = /(?:^|[;&|]\s*)cd\s+(\S+)\s*(?:&&|;)/.exec(plain.slice(0, m.index))
  return { isCommit: true, dir: cd?.[1] ? unquote(cd[1]) : undefined }
}

/** The directory a command runs in, from a leading `cd d &&`. */
export const leadingCd = (cmd: string): string | undefined => {
  const m = /^\s*cd\s+(\S+)\s*(?:&&|;)/.exec(splitHeredocs(cmd).shell)
  return m?.[1] ? unquote(m[1]) : undefined
}

const unquote = (s: string): string => s.replace(/^(['"])(.*)\1$/, '$2')

const NOT_A_FILE = /^(\/dev\/|&|\d|-$)/

/** Files a command writes, where it names them plainly (shell redirects, sed -i, tee, Python in a heredoc). */
export const writeTargets = (cmd: string): string[] => {
  const { shell, bodies } = splitHeredocs(cmd)
  // Quoted text is not a redirect: awk 'NR>=600', a commit message's <a@b>, sed's /p'.
  const plain = stripQuoted(shell.replace(/<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1/g, ' '))
  const found = new Set<string>()
  const add = (p?: string) => {
    if (!p) return
    const f = unquote(p).replace(/[;&|)]+$/, '')
    // A path built from variables names nothing checkable here.
    if (f && !NOT_A_FILE.test(f) && !f.includes('$')) found.add(f)
  }
  for (const m of plain.matchAll(/(?<![0-9&<>])>>?\s*(?!&)(\S+)/g)) add(m[1])
  for (const m of plain.matchAll(/\btee\s+(?:-a\s+)?(\S+)/g)) add(m[1])
  for (const m of plain.matchAll(/\bsed\s+(?:-[a-zA-Z]*i[a-zA-Z]*|--in-place)\b((?:\s+(?:-[a-zA-Z]+|-e\s+\S+|'[^']*'|"[^"]*"))*)\s+([^\s;&|]+(?:\s+[^\s;&|-][^\s;&|]*)*)/g)) {
    for (const f of (m[2] ?? '').split(/\s+/)) add(f)
  }
  for (const b of bodies.filter(x => /python/.test(x.interpreter))) {
    for (const m of b.body.matchAll(/open\(\s*(['"])([^'"]+)\1\s*,\s*['"][wax]/g)) add(m[2])
    for (const m of b.body.matchAll(/Path\(\s*(['"])([^'"]+)\1\s*\)\s*\.write_(?:text|bytes)/g)) add(m[2])
    const named = [...b.body.matchAll(/\b(\w+)\s*=\s*(?:pathlib\.)?(?:Path\()?\s*(['"])([^'"]+)\2\s*\)?/g)]
    for (const n of named) {
      const v = n[1] ?? ''
      if (new RegExp(`open\\(\\s*${v}\\s*,\\s*['"][wax]|\\b${v}\\.write_(?:text|bytes)\\(`).test(b.body)) add(n[3])
    }
  }
  return [...found]
}

export const isSourceFile = (p: string): boolean =>
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|qml|lua|sh)$/.test(p) && !/\.(test|spec)\.[a-z]+$/.test(p) && !/(^|\/)tests?\//.test(p)

/**
 * Paths the branch block never applies to: Claude's own folder in the home directory (its settings
 * and memory, not a repository's `.claude/`), and the file names or path endings the user allows.
 */
export const isExempt = (p: string, home: string, allowed: readonly string[] = []): boolean =>
  (home !== '' && p.startsWith(`${home.replace(/\/$/, '')}/.claude/`)) || allowed.some(a => p === a || p.endsWith(`/${a.replace(/^\/+/, '')}`))

export type GitInfo = { top: string; mainRepo: string; branch: string }

/** `rev-parse --path-format=absolute --show-toplevel --git-common-dir --abbrev-ref HEAD` -> the three facts. */
export const gitInfoFrom = (stdout: string): GitInfo | undefined => {
  const [top, common, branch] = stdout.trim().split('\n').map(s => s.trim())
  if (!top || !common || !branch) return undefined
  return { top, mainRepo: common.replace(/\/\.git\/?$/, '').replace(/\/$/, ''), branch }
}

export const isTrunk = (info: GitInfo, trunkRepos: readonly string[], home: string): boolean =>
  trunkRepos.some(t => {
    const p = t.replace(/^~(?=\/|$)/, home).replace(/\/$/, '')
    return p.includes('/') ? p === info.mainRepo || p === info.top : info.mainRepo.split('/').pop() === p
  })

export const words = (s: string): string[] => s.split(/\s+/).filter(Boolean)

/** Nothing, a note, or a stronger note; never a block, since the commit already exists. */
export const commitNote = (files: number, warnAt: number, strongAt: number): string | undefined => {
  if (files > strongAt) return `This commit touched ${files} files (over ${strongAt}). If it holds more than one logical change, split it now (\`git reset --soft HEAD~1\`, then commit in parts) before it is pushed.`
  if (files > warnAt) return `This commit touched ${files} files (over ${warnAt}). Check that it is one logical change.`
  return undefined
}

/** `~/x`, `$HOME/x` and `${HOME}/x` written out, as the shell would. */
export const expandHome = (p: string, home: string): string => p.replace(/^(?:~|\$\{HOME\}|\$HOME)(?=\/|$)/, home)

export const resolvePath = (p: string, cwd: string): string => {
  if (p.startsWith('/')) return p
  const parts = `${cwd.replace(/\/$/, '')}/${p}`.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return `/${out.join('/')}`
}
