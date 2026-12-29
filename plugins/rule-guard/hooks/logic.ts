// Pure decisions, no `$`: what a shell command does, and which edits and commits deserve a word.

import { gitCall, isNamed, options, parseShell, resolvePath } from './shell'
import type { Command } from './shell'

export type ExternalKind = { kind: string; hint: string }

const HINTS: Record<string, string> = {
  'git-push': 'a push: confirm the remote has it (`git ls-remote origin <branch>` or `git status -sb`)',
  'gh-write': 'a change on GitHub: read it back (`gh pr view`, `gh issue view` or a GET with `gh api`)',
  'git-history': 'a change to git history: check `git log --oneline -3` and `git status -sb`',
  'http-write': 'a write over HTTP: GET the resource back instead of trusting the response',
  'remote-copy': 'a copy to another machine: check the files there',
  'ssh-write': 'a change on another machine: check the result there',
  service: 'a change to a service: check its status (`systemctl status` or `pm2 status`)',
  database: 'a write to a database: SELECT the rows back',
  deploy: 'a deploy or release: check the live version or URL',
}

const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i
const SQL_WRITE = /\b(INSERT\s+(OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|TRUNCATE\s|(CREATE|DROP|ALTER)\s+\w)/i
/** Commands that change something on the machine they run on; looked for in what `ssh` runs. */
const MACHINE_WRITE: [RegExp, RegExp][] = [
  [/^(kill|pkill|rm|mv|cp|tee|reboot|poweroff|shutdown)$/, /^/],
  [/^sed$/, /^(-[a-zA-Z]*i|--in-place)/],
  [/^git$/, /^(pull|reset|checkout|merge|switch)$/],
  [/^pm2$/, /^save$/],
  [/^docker$/, /^(run|compose|pull|start|stop|restart|rm)$/],
  [/^(npm|pnpm|yarn)$/, /^(i|install|ci)$/],
  [/^(pip3?|apt|apt-get|dnf|brew)$/, /^(install|remove|upgrade)$/],
]

const changesMachine = (c: Command, depth: number): boolean => {
  const { argv, writes } = c
  if (kindOf(c, depth) !== undefined || writes.some(w => !w.startsWith('/dev/'))) return true
  return MACHINE_WRITE.some(([name, arg]) => name.test(argv[0] ?? '') && ['', ...argv.slice(1)].some(a => arg.test(a)))
}

/** What `vercel` does besides deploying; it deploys when none of these is named. */
const VERCEL_OTHER = 'alias|bisect|blob|build|cache|certs|curl|dev|dns|domains|env|flags|git|help|init|inspect|install|integration|link|list|login|logout|logs|ls|open|project|projects|pull|remove|rm|switch|target|teams|telemetry|whoami'

/** First words (after flags) that publish, deploy or change a remote system, per program. */
const DEPLOY = new Map(Object.entries({
  vercel: new RegExp(`^(deploy|redeploy|promote|rollback)\\b|--prod\\b|^(?!(.* )?(${VERCEL_OTHER}|--version)( |$))`),
  netlify: /^deploy\b/,
  firebase: /^deploy\b/,
  wrangler: /^(deploy|publish)\b/,
  fly: /^deploy\b/,
  flyctl: /^deploy\b/,
  npm: /^((?!run )\S+ )?publish\b/,
  pnpm: /^((?!run )\S+ )?publish\b/,
  yarn: /^(npm )?publish\b/,
  bun: /^publish\b/,
  cargo: /^publish\b/,
  gem: /^push\b/,
  twine: /^upload\b/,
  docker: /^(\S+ )?push\b| --push\b/,
  kubectl: /^((?!(get|describe|logs|explain|exec)\b)\S+ )?(apply|create|delete|patch|replace|scale|rollout (restart|undo))\b/,
  terraform: /^(apply|destroy)\b/,
  tofu: /^(apply|destroy)\b/,
}))

const isGitHistory = (sub: string, args: string[]): boolean => {
  const has = (re: RegExp) => args.some(a => re.test(a))
  if (sub === 'merge' || sub === 'rebase' || sub === 'cherry-pick' || sub === 'revert') return !has(/^--(abort|quit|show-current-patch)$/)
  if (sub === 'reset') return has(/^--hard$/)
  if (sub === 'branch') return has(/^(-[dDmM]|--delete|--move)$/)
  if (sub === 'tag') return args.length > 0 && !has(/^(-l|--list|-n\d*|-v|--verify|--contains|--no-contains|--points-at|--merged|--no-merged|--sort|--format)(=|$)/)
  return false
}

/** curl's one-letter options that take a value, so that `-sXPOST` and `-H x` are read as curl reads them. */
const CURL_WITH_VALUE = 'AbcCdDeEFHKmoPQrtTuUwxXyYz'

const isHttpWrite = ({ argv }: Command): boolean => {
  const opts = options(argv.slice(1), argv[0] === 'curl' ? CURL_WITH_VALUE : '')
  const method = opts.find(o => ['-X', '--request', '--method'].includes(o.name))?.value
  if (method !== undefined) return WRITE_METHOD.test(method)
  if (argv[0] === 'wget') return opts.some(o => /^--(post|body)-(data|file)$/.test(o.name))
  if (opts.some(o => o.name === '-G' || o.name === '--get')) return false
  return opts.some(o => /^(-d|-F|-T|--data(-\w+)*|--json|--form(-\w+)?|--upload-file)$/.test(o.name))
}

const GH_WRITE = /^(create|merge|close|edit|comment|delete|reopen|ready|review|upload|rename|archive|run|rerun|cancel|set)$/
const GH_THINGS = /^(pr|issue|release|repo|gist|label|workflow|run|secret|variable)$/

const isGhWrite = ({ argv }: Command): boolean => {
  if (argv[1] !== 'api') return GH_THINGS.test(argv[1] ?? '') && GH_WRITE.test(argv[2] ?? '')
  const opts = options(argv.slice(2), 'XfFHqtp')
  const method = opts.find(o => o.name === '-X' || o.name === '--method')?.value
  if (method !== undefined) return WRITE_METHOD.test(method)
  // With fields, `gh api` sends a POST unless told otherwise.
  return opts.some(o => /^(-f|-F|--field|--raw-field|--input)$/.test(o.name))
}

const isGraphqlRead = ({ argv, stdin }: Command): boolean => {
  const all = `${argv.join(' ')} ${stdin}`
  return /\bgraphql\b/i.test(all) && !/\bmutation\b/.test(all)
}

const kindOf = (c: Command, depth = 0): string | undefined => {
  const { argv, stdin } = c
  const name = argv[0] ?? ''
  if (argv.includes('--help') || (argv.length === 2 && /^(-h|-v)$/.test(argv[1] ?? ''))) return undefined
  const git = gitCall(c)
  if (git) {
    if (git.sub === 'push') return git.args.some(a => a === '-n' || a === '--dry-run') ? undefined : 'git-push'
    return isGitHistory(git.sub, git.args) ? 'git-history' : undefined
  }
  if (name === 'gh') return isGhWrite(c) && !isGraphqlRead(c) ? 'gh-write' : undefined
  if (name === 'curl' || name === 'wget') return isHttpWrite(c) && !isGraphqlRead(c) ? 'http-write' : undefined
  if (name === 'rsync' && argv.some(a => a === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return undefined
  if (name === 'scp' || name === 'rsync') return /^[^/]+:/.test(argv.at(-1) ?? '') && argv.length > 2 ? 'remote-copy' : undefined
  if (name === 'ssh') {
    const rest = argv.slice(1)
    while (rest[0]?.startsWith('-')) if (/^-[BbcDEeFIiJLlmOopQRSWw]$/.test(rest.shift() ?? '')) rest.shift()
    // ssh joins its arguments with spaces and gives them to the remote shell.
    const remote = parseShell(`${rest.slice(1).join(' ')}${stdin && `\n${stdin}`}`, undefined, '~')
    return depth < 3 && remote.some(r => changesMachine(r, depth + 1)) ? 'ssh-write' : undefined
  }
  const words = argv.slice(1).filter(a => !a.startsWith('-'))
  if (name === 'systemctl') return /^(start|stop|restart|reload|enable|disable)$/.test(words[0] ?? '') ? 'service' : undefined
  if (name === 'service') return /^(start|stop|restart|reload)$/.test(words[1] ?? '') ? 'service' : undefined
  if (name === 'pm2') return /^(start|stop|restart|delete|reload)$/.test(words[0] ?? '') ? 'service' : undefined
  if (/^(psql|mysql|mariadb|sqlite3)$/.test(name)) return SQL_WRITE.test(`${argv.join(' ')} ${stdin}`) ? 'database' : undefined
  if (argv.some(a => a.startsWith('--dry-run'))) return undefined
  return DEPLOY.get(name)?.test([...words, ...argv.filter(a => a.startsWith('--'))].join(' ')) ? 'deploy' : undefined
}

/** Kinds of outside state a command changes, each once. */
export const externalKinds = (commands: readonly Command[]): ExternalKind[] =>
  [...new Set(commands.map(c => kindOf(c)))].filter(k => k !== undefined).map(kind => ({ kind, hint: HINTS[kind] ?? '' }))

/** The folder of the first `git commit`, or undefined when there is none or its folder is not known. */
export const commitDir = (commands: readonly Command[]): string | undefined => {
  for (const c of commands) {
    const git = gitCall(c)
    if (git?.sub === 'commit') return git.dir
  }
  return undefined
}

/** Files a command writes, where it names them plainly: redirects, tee, sed -i, Python given inline. */
export const writeTargets = (commands: readonly Command[]): string[] => {
  const found = new Set<string>()
  for (const { argv, writes, stdin, dir } of commands) {
    const add = (p: string | undefined) => {
      // A path built from variables names nothing that can be checked here.
      if (p === undefined || !isNamed(p) || p === '-' || p.startsWith('/dev/')) return
      if (p.startsWith('/')) found.add(resolvePath(p, '/'))
      else if (dir !== undefined) found.add(resolvePath(p, dir))
    }
    writes.forEach(add)
    const args = argv.slice(1)
    if (argv[0] === 'tee') args.filter(a => !a.startsWith('-')).forEach(add)
    if (argv[0] === 'sed') sedFiles(args).forEach(add)
    if (/^python[\d.]*$/.test(argv[0] ?? '')) {
      const inline = args.indexOf('-c')
      pythonFiles(inline >= 0 ? (args[inline + 1] ?? '') : stdin).forEach(add)
    }
  }
  return [...found]
}

const sedFiles = (args: string[]): string[] => {
  if (!args.some(a => /^(-[a-zA-Z]*i|--in-place)/.test(a))) return []
  const files: string[] = []
  let hasScript = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (/^-[a-zA-Z]*[ef]$/.test(a) || a === '--expression' || a === '--file') {
      hasScript = true
      i++
    } else if (a !== '' && !a.startsWith('-')) files.push(a) // '' is the backup suffix of macOS's `sed -i ''`
  }
  return hasScript ? files : files.slice(1)
}

const pythonFiles = (code: string): string[] => {
  const files: string[] = []
  for (const m of code.matchAll(/open\(\s*(['"])([^'"]+)\1\s*,\s*['"][wax]/g)) files.push(m[2] ?? '')
  for (const m of code.matchAll(/Path\(\s*(['"])([^'"]+)\1\s*\)\s*\.write_(?:text|bytes)/g)) files.push(m[2] ?? '')
  for (const m of code.matchAll(/\b(\w+)\s*=\s*(?:pathlib\.)?(?:Path\()?\s*(['"])([^'"]+)\2\s*\)?/g)) {
    const v = m[1] ?? ''
    if (new RegExp(`open\\(\\s*${v}\\s*,\\s*['"][wax]|\\b${v}\\.write_(?:text|bytes)\\(`).test(code)) files.push(m[3] ?? '')
  }
  return files
}

export const isSourceFile = (p: string): boolean =>
  /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|go|rs|rb|php|java|kt|cs|swift|c|cc|cpp|h|qml|lua|sh|css|scss|sql)$/.test(p) && !/\.(test|spec)\.[a-z]+$/.test(p) && !/(^|\/)tests?\//.test(p)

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
