import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import { contentTokens, errorWindow, leadingCd, noteFor, parseIssues, resolvePath, score } from './logic'
import type { Index, Thresholds } from './logic'
import { failedOutput } from './printed-status'

type Engine = EngineInterface

const TRACE_KEEP = 200
const DIR_CACHE_MS = 60_000
const REPEAT_MS = 10 * 60_000
const MIN_ERROR_TOKENS = 3
const MAX_FILE_BYTES = 2 * 1024 * 1024
const ISSUES = 'docs/known-issues.md'

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d)

const configFrom = (o: PluginOptions): Thresholds => ({
  minShared: num(o.minShared, 3),
  minScore: num(o.minScore, 6),
  maxMatches: Math.min(num(o.maxMatches, 2), 5),
})

// Module state is the module's: a reload starts the caches over.
let cfg: Thresholds = configFrom({})
const fileOfDir = new Map<string, { at: number; file: string }>()
const indexOf = new Map<string, { mtimeMs: number; size: number; index: Index }>()
const lastNoted = new Map<string, number>()

// ---- a short local log of every decision on a failed call, shown by /iss-recall

async function trace($: Engine, decision: string, data: Record<string, unknown> = {}) {
  const entry = { t: new Date(await $.clock.now()).toISOString(), s: (await $.session.id()).slice(0, 8), decision, ...data }
  const prev = ((await $.store.get('trace')) as unknown[] | undefined) ?? []
  await $.store.set('trace', [...prev, entry].slice(-TRACE_KEEP))
}

async function homeDir($: Engine): Promise<string> {
  return (await $.env.get('HOME')) ?? ''
}

/** The nearest docs/known-issues.md at or above `start`, not past the repo root (a `.git`) or $HOME. */
async function findIssues($: Engine, start: string): Promise<string | null> {
  const now = await $.clock.now()
  const hit = fileOfDir.get(start)
  if (hit && now - hit.at < DIR_CACHE_MS) return hit.file
  const home = await homeDir($)
  let dir = start
  let file: string | null = null
  for (let depth = 0; depth < 12; depth++) {
    const candidate = `${dir === '/' ? '' : dir}/${ISSUES}`
    if (await $.fs.exists(candidate)) {
      file = candidate
      break
    }
    if (dir === '/' || dir === home || (await $.fs.exists(`${dir}/.git`))) break
    dir = dir.replace(/\/[^/]*$/, '') || '/'
  }
  // Only a hit is remembered, so that a file just created is found on the next failure.
  if (file) fileOfDir.set(start, { at: now, file })
  return file
}

/** The parsed file, re-read only when its mtime or size changed. */
async function loadIndex($: Engine, file: string): Promise<Index | undefined> {
  const st = await $.fs.stat(file).catch(() => undefined)
  if (!st || st.kind !== 'file' || st.size > MAX_FILE_BYTES) return undefined
  const cached = indexOf.get(file)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.index
  const text = await $.fs.read(file).catch(() => undefined)
  if (typeof text !== 'string') return undefined
  const index = parseIssues(text)
  indexOf.set(file, { mtimeMs: st.mtimeMs, size: st.size, index })
  await trace($, 'indexed', { file, entries: index.entries.length, bytes: st.size })
  return index
}

async function recall($: Engine, cmd: string, text: string): Promise<string | undefined> {
  if (text.startsWith('<tool_use_error>')) return undefined
  if (/known-issues/.test(cmd)) {
    await trace($, 'skip-reads-issues', { cmd: cmd.slice(0, 80) })
    return undefined
  }
  const cwd = await $.session.cwd()
  const home = await homeDir($)
  // `cd ~/x` and `cd $HOME/x` are the usual spellings; resolved as relative they would land back in the cwd's file.
  const cdTo = (leadingCd(cmd) ?? '.').replace(/^(?:~|\$\{HOME\}|\$HOME)(?=\/|$)/, home)
  const start = resolvePath(cdTo, cwd)
  const file = await findIssues($, start)
  if (!file) return undefined // no known-issues here: silent, and not worth a trace line per failure
  const index = await loadIndex($, file)
  if (!index || index.entries.length === 0) return undefined
  const window = errorWindow(text, [start, cwd, home])
  const tokens = contentTokens(window).size
  // Too few words to compare; only a quoted phrase, which is exact, can still match.
  const matches = score(index, window, cfg).filter(m => tokens >= MIN_ERROR_TOKENS || m.phrase)
  if (matches.length === 0 && tokens < MIN_ERROR_TOKENS) {
    await trace($, 'too-short', { tokens, head: text.slice(0, 60) })
    return undefined
  }
  if (matches.length === 0) {
    await trace($, 'no-match', { file, tokens, head: text.slice(0, 80) })
    return undefined
  }
  const now = await $.clock.now()
  const fresh = matches.filter(m => now - (lastNoted.get(`${m.id}\u0000${cmd}`) ?? -Infinity) >= REPEAT_MS)
  if (fresh.length === 0) {
    await trace($, 'repeat-suppressed', { ids: matches.map(m => m.id) })
    return undefined
  }
  for (const m of fresh) lastNoted.set(`${m.id}\u0000${cmd}`, now)
  const shown = file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file
  await trace($, 'matched', { file, matches: fresh.map(m => ({ id: m.id, score: m.score, shared: m.shared.slice(0, 6), phrase: m.phrase })) })
  return noteFor(fresh, shown)
}

async function report($: Engine): Promise<string> {
  const recent = (((await $.store.get('trace')) as unknown[] | undefined) ?? []).slice(-12)
  const file = await findIssues($, await $.session.cwd())
  return [
    `known-issues here: ${file ?? '(none found from the cwd up to the repo root)'}`,
    `match: ≥${cfg.minShared} shared tokens incl. one identifier-like, score ≥${cfg.minScore}, or a quoted Symptom phrase · at most ${cfg.maxMatches} per failure`,
    'recent decisions:',
    ...recent.map(r => `  ${JSON.stringify(r)}`),
  ].join('\n')
}

export const register: Register = (on, options) => {
  cfg = configFrom(options)

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'iss-recall', description: 'Show which known-issues file is used, the matching limits and the latest decisions.' })
    return next(e)
  })
  on('command.run', { command: 'iss-recall' }, async $ => ({ text: await report($) }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (typeof ran.text !== 'string') return ran
    try {
      const command = String(e.command ?? '')
      const failed = ran.isError === true ? ran.text : failedOutput(command, ran.text)
      // Success, or a deny: nothing to recall, and no $ call spent on it.
      if (failed === undefined) return ran
      const note = await recall($, command, failed)
      return note ? { ...ran, context: [...(ran.context ?? []), note] } : ran
    } catch (err) {
      await trace($, 'failed', { error: String(err).slice(0, 200), hint: 'see the recall() step that threw; the tool result went through unchanged' }).catch(() => undefined)
      return ran
    }
  })
}
