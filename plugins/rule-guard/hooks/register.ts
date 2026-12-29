import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import {
  commitDir,
  commitNote,
  externalKinds,
  gitInfoFrom,
  isExempt,
  isSourceFile,
  isTrunk,
  words,
  writeTargets,
} from './logic'
import type { GitInfo } from './logic'
import { parseShell } from './shell'
import type { Command } from './shell'

type Engine = EngineInterface

const remindedAtom = atom({ plugin: 'rule-guard', key: 'reminded' } as const, [])
const countsAtom = atom({ plugin: 'rule-guard', key: 'counts' } as const, {})

const TRACE_KEEP = 200
const GIT_CACHE_MS = 2_000

type Config = { protected: string[]; trunk: string[]; allowed: string[]; warnAt: number; strongAt: number; reminder: string }

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d)

const configFrom = (o: PluginOptions): Config => ({
  protected: words(typeof o.protectedBranches === 'string' ? o.protectedBranches : 'main master'),
  trunk: words(typeof o.trunkRepos === 'string' ? o.trunkRepos : ''),
  allowed: words(typeof o.allowedFiles === 'string' ? o.allowedFiles : ''),
  warnAt: num(o.commitWarnAt, 10),
  strongAt: num(o.commitStrongAt, 20),
  reminder: typeof o.editReminder === 'string' ? o.editReminder.trim() : '',
})

// Module state is the module's: a reload starts the cache over.
let cfg: Config = configFrom({})
const gitCache = new Map<string, { at: number; info: GitInfo | null }>()

// ---- a short local log of every decision and what informed it, shown by /rule-guard

/** Never throws: a log line that cannot be written must not switch off the check that wrote it. */
async function trace($: Engine, check: string, decision: string, data: Record<string, unknown> = {}) {
  await record($, check, decision, data).catch(() => undefined)
}

async function record($: Engine, check: string, decision: string, data: Record<string, unknown>) {
  const entry = { t: new Date(await $.clock.now()).toISOString(), s: (await $.session.id()).slice(0, 8), check, decision, ...data }
  const prev = ((await $.store.get('trace')) as unknown[] | undefined) ?? []
  await $.store.set('trace', [...prev, entry].slice(-TRACE_KEEP))
  await update($, countsAtom, c => ({ ...c, [`${check}:${decision}`]: (c[`${check}:${decision}`] ?? 0) + 1 }))
}

async function home($: Engine): Promise<string> {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
}

// ---- git, through one rev-parse per directory (cached briefly, and dropped after every Bash call)

async function nearestDir($: Engine, path: string): Promise<string> {
  let dir = path.replace(/\/[^/]*$/, '') || '/'
  while (dir !== '/' && !(await $.fs.exists(dir))) {
    const up = dir.replace(/\/[^/]*$/, '') || '/'
    if (up === dir) break // not an absolute path with slashes
    dir = up
  }
  return dir
}

async function gitInfo($: Engine, dir: string): Promise<GitInfo | null> {
  const now = await $.clock.now()
  const hit = gitCache.get(dir)
  if (hit && now - hit.at < GIT_CACHE_MS) return hit.info
  const r = await $.process
    .run(['git', '-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--abbrev-ref', 'HEAD'], { timeoutMs: 5_000 })
    .catch(() => undefined)
  const info = r && r.exitCode === 0 ? (gitInfoFrom(r.stdout) ?? null) : null
  gitCache.set(dir, { at: now, info })
  return info
}

async function git($: Engine, dir: string, args: string[]): Promise<string | undefined> {
  const r = await $.process.run(['git', '-C', dir, ...args], { timeoutMs: 5_000 }).catch(() => undefined)
  return r && r.exitCode === 0 ? r.stdout : undefined
}

const isProtected = (info: GitInfo, h: string) => cfg.protected.includes(info.branch) && !isTrunk(info, cfg.trunk, h)

// ---- branch block: the repository that holds the edited file decides, not the current folder

async function branchDecision($: Engine, path: string): Promise<string | undefined> {
  const h = await home($)
  if (!path || isExempt(path, h, cfg.allowed)) return undefined
  const info = await gitInfo($, await nearestDir($, path))
  if (!info) {
    await trace($, 'branch', 'outside-repo', { path })
    return undefined
  }
  if (!isProtected(info, h)) {
    await trace($, 'branch', cfg.protected.includes(info.branch) ? 'trunk-allowed' : 'allowed', { path, repo: info.mainRepo, branch: info.branch })
    return undefined
  }
  await trace($, 'branch', 'denied', { path, repo: info.mainRepo, branch: info.branch })
  const name = info.mainRepo.split('/').pop()
  return `${path} is in ${info.top} on ${info.branch}, a protected branch. Create a branch first: \`git -C ${info.top} switch -c <name>\`. If you work directly on ${info.branch} in ${name}, the user can add it to rule-guard's "Repositories without the block" setting.`
}

// ---- the user's own reminder, once per source file per session

async function editReminder($: Engine, path: string): Promise<string | undefined> {
  if (!cfg.reminder || !isSourceFile(path)) return undefined
  if ((await read($, remindedAtom)).includes(path)) return undefined
  await update($, remindedAtom, list => [...list, path].slice(-500))
  await trace($, 'reminder', 'sent', { path })
  return `Reminder for ${path} (once per file this session): ${cfg.reminder}`
}

// ---- Bash: commit size after the commit, read-back reminders, writes on a protected branch

async function headOf($: Engine, dir: string): Promise<string | undefined> {
  return (await git($, dir, ['rev-parse', 'HEAD']))?.trim()
}

async function bashNotes($: Engine, commands: Command[], before: { dir?: string; head?: string }, hasFailed: boolean): Promise<string[]> {
  const notes: string[] = []
  const h = await home($)

  if (before.dir && before.head !== undefined) {
    const after = await headOf($, before.dir)
    if (after && after !== before.head) {
      const files = (await git($, before.dir, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', 'HEAD']))?.split('\n').filter(Boolean).length ?? 0
      const note = commitNote(files, cfg.warnAt, cfg.strongAt)
      await trace($, 'commit', note ? (files > cfg.strongAt ? 'strong' : 'note') : 'ok', { dir: before.dir, files })
      if (note) notes.push(note)
    }
  }

  // A failed command already has Claude's attention, and may have changed nothing.
  const kinds = hasFailed ? [] : externalKinds(commands)
  if (kinds.length) {
    await trace($, 'read-back', 'hint', { kinds: kinds.map(k => k.kind) })
    notes.push(`Check the result before relying on it: ${kinds.map(k => k.hint).join('; ')}.`)
  }

  for (const path of writeTargets(commands).slice(0, 12)) {
    if (isExempt(path, h, cfg.allowed)) continue
    const info = await gitInfo($, await nearestDir($, path))
    if (!info || !isProtected(info, h)) continue
    const tracked = await git($, info.top, ['ls-files', '--error-unmatch', path.slice(info.top.length + 1)])
    if (tracked === undefined) continue
    await trace($, 'bash-write', 'warned', { path, repo: info.mainRepo, branch: info.branch })
    notes.push(`That command wrote ${path}, a tracked file in ${info.top} on ${info.branch} (protected). Edits there belong on a branch; move this change to one (\`git -C ${info.top} stash && git -C ${info.top} switch -c <name> && git -C ${info.top} stash pop\`).`)
  }
  return notes
}

async function report($: Engine): Promise<string> {
  const counts = await read($, countsAtom)
  // The stored log is shared by all sessions.
  const session = (await $.session.id()).slice(0, 8)
  const recent = (((await $.store.get('trace')) as { s?: string }[] | undefined) ?? []).filter(r => r.s === session).slice(-12)
  return [
    `protected: ${cfg.protected.join(' ') || '(none)'} · without the block: ${cfg.trunk.join(' ') || '(none)'} · always allowed: ${cfg.allowed.join(' ') || '(none)'} · commit note >${cfg.warnAt}, stronger >${cfg.strongAt} · edit reminder ${cfg.reminder ? 'on' : 'off'}`,
    `this session: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  ') || 'nothing yet'}`,
    'recent decisions:',
    ...recent.map(r => `  ${JSON.stringify(r)}`),
  ].join('\n')
}

/** The tool's result with notes added for the model, kept whole otherwise. */
const withContext = <R extends { context?: readonly string[] }>(ran: R, notes: (string | undefined)[]): R => {
  const add = notes.filter((n): n is string => !!n)
  return add.length ? { ...ran, context: [...(ran.context ?? []), ...add] } : ran
}

export const register: Register = (on, options) => {
  cfg = configFrom(options)

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'rule-guard', description: 'Show rule-guard\'s settings and its latest decisions in this session.' })
    return next(e)
  })
  on('command.run', { command: 'rule-guard' }, async $ => ({ text: await report($) }))

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const input = e as unknown as { file_path?: string; notebook_path?: string }
    const path = String(input.file_path ?? input.notebook_path ?? '')
    const denied = await branchDecision($, path)
    if (denied) return { deny: denied }
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError) return ran
    return withContext(ran, [await editReminder($, path)])
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const cmd = String((e as unknown as { command?: string }).command ?? '')
    const commands = parseShell(cmd, await $.session.cwd(), await home($))
    const before: { dir?: string; head?: string } = {}
    const dir = commitDir(commands)
    if (dir !== undefined) {
      before.dir = dir
      before.head = (await headOf($, before.dir)) ?? ''
    }
    const ran = await next(e)
    // The command may have switched branches: the next edit must see the new one.
    gitCache.clear()
    if (ran.deny !== undefined) return ran
    return withContext(ran, await bashNotes($, commands, before, ran.isError === true))
  })
}
