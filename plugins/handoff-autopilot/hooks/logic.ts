// Pure decisions, no `$`: what level a context reading is, what the band shows, when a note is
// due, and whether a text is one.

export type Thresholds = { warnAt: number; bandAt: number; urgentAt: number }

export type Level = 'none' | 'quiet' | 'warn' | 'band' | 'urgent'

export const levelOf = (percent: number | null, t: Thresholds): Level => {
  if (percent === null) return 'none'
  if (percent >= t.urgentAt) return 'urgent'
  if (percent >= t.bandAt) return 'band'
  if (percent >= t.warnAt) return 'warn'
  return 'quiet'
}

/** Levels as a share of the auto-compact point (used whenever the point is known). */
export type PointThresholds = { warnAtPctOfCompact: number; bandAtPctOfCompact: number; urgentAtPctOfCompact: number }

/** One context reading: tokens, the window %, and the compact point it was measured against (known only). */
export type Gauge = { tokens: number | null; percent: number | null; threshold?: number }

/** Where a reading stands: by the compact point when known, else by the model's window. */
export type Measure = { basis: 'point' | 'window'; pct: number | null; level: Level; left?: number }

export const measureOf = (g: Gauge | null, t: Thresholds & PointThresholds): Measure => {
  if (!g) return { basis: 'window', pct: null, level: 'none' }
  if (g.threshold !== undefined && g.threshold > 0 && g.tokens !== null) {
    const pct = Math.round((g.tokens / g.threshold) * 100)
    const level = levelOf(pct, { warnAt: t.warnAtPctOfCompact, bandAt: t.bandAtPctOfCompact, urgentAt: t.urgentAtPctOfCompact })
    return { basis: 'point', pct, level, left: Math.max(0, g.threshold - g.tokens) }
  }
  return { basis: 'window', pct: g.percent, level: levelOf(g.percent, t) }
}

/** `63k`: token counts for the status line and the band. */
export const kTokens = (n: number): string => `${Math.round(n / 1000)}k`

const RANK: Record<Level, number> = { none: 0, quiet: 1, warn: 2, band: 3, urgent: 4 }

/** True when the reading crossed into `level` from below (fires a toast once per crossing). */
export const crossedInto = (from: Level, to: Level, level: Level): boolean =>
  RANK[from] < RANK[level] && RANK[to] >= RANK[level]

const NUDGE: Partial<Record<Level, string>> = { urgent: ' · handoff now', band: ' · handoff ready', warn: ' · handoff soon' }

/** `ctx 31% · compacts at 367k (63k left) · handoff ready`; the window's % alone when no point is known. */
export const statusText = (g: Gauge | null, m: Measure): string | undefined => {
  if (!g || g.percent === null) return undefined
  const point = m.basis === 'point' && g.threshold !== undefined && m.left !== undefined ? ` · compacts at ${kTokens(g.threshold)} (${kTokens(m.left)} left)` : ''
  return `ctx ${g.percent}%${point}${NUDGE[m.level] ?? ''}`
}

/** Front matter of a note: the `key: value` lines between the two `---` lines at the top. */
export type FrontMatter = Record<string, string>

export const frontMatterOf = (text: string): FrontMatter => {
  const block = /^---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/.exec(text)?.[1] ?? ''
  const pairs = block.split(/\r?\n/).map(line => /^([\w-]+):\s*(.*?)\s*$/.exec(line))
  return Object.fromEntries(pairs.flatMap(m => (m?.[1] ? [[m[1], m[2] ?? '']] : [])))
}

/** A note about work that goes on, whoever wrote it. */
export const isOpenNote = (f: FrontMatter): boolean => f.status === 'open'

/** The note a handoff run waits for: written by the skill, which checks the facts, not automatically. */
export const isSkillNote = (f: FrontMatter): boolean => isOpenNote(f) && f['written-by'] === 'skill'

/** The first `# heading` of a Markdown text, at most 60 characters. */
export const headingOf = (text: string): string | undefined => /^# +(.*\S)/m.exec(text)?.[1]?.slice(0, 60).trim()

/**
 * The note a Bash command saved: the command runs the handoff skill's save (not an automatic one), and
 * its output has exactly one line that is the path of a Markdown file. Text alone can be imitated: see `isNewNote`.
 */
export const savedNotePath = (command: string, stdout: string): string | undefined => {
  if (!/handoff\.sh["']?\s+save\s+(?!--auto\b)/.test(command)) return undefined
  const paths = stdout.split(/\r?\n/).filter(line => /^(\/|[A-Za-z]:[\\/]).*\.md$/.test(line))
  return paths.length === 1 ? paths[0] : undefined
}

/** Is it a file directly in one of the note folders, named with a UTC time (whole seconds) not before `since`? */
export const isNewNote = (path: string, folders: readonly string[], since: number): boolean => {
  const [, folder = '', y, mo, d, h, mi, s] = /^(.*)[\\/](\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-[^\\/]*$/.exec(path) ?? []
  return folders.includes(folder) && Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`) >= Math.floor(since / 1000) * 1000
}

/** Did the new session get this note? Its context then has `loadedText` followed by the note's path. */
export const wasLoaded = (contexts: readonly string[] | undefined, loadedText: string, path: string): boolean =>
  (contexts ?? []).some(c => c.includes(loadedText + path))

export const traceId = (now: number): string => `ho-${now.toString(36)}`

// ---- idle note: predict when Claude Code compacts an idle session, and write a note first

export type IdleMode = 'off' | 'log' | 'compact'
export type IdleSetting = { mode: IdleMode; minTokens: number; fraction: number }

/**
 * Where `.claude.json` holds the setting for compacting idle sessions. It is undocumented and may
 * change or disappear in any release; the idle note then stays quiet.
 */
export const IDLE_SETTING_PATH = ['cachedGrowthBookFeatures', 'tengu_sunny_locket'] as const

/** The one-hour prompt cache lifetime the prediction assumes; the idle compaction comes at a fraction of it. */
export const IDLE_TTL_MS = 60 * 60_000
/** A timer that fires later than this (the machine slept) finds the prompt cache cold: no note then. */
export const IDLE_LATE_MS = 60_000

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The setting's value, or undefined when it has a shape this code does not know. Missing numbers get defaults. */
export const idleSettingOf = (raw: unknown): IdleSetting | undefined => {
  if (!isRecord(raw)) return undefined
  const { mode, minTokens = 200_000, fireAtFraction = 0.9 } = raw
  if (mode !== 'off' && mode !== 'log' && mode !== 'compact') return undefined
  if (!finite(minTokens) || !finite(fireAtFraction)) return undefined
  return { mode, minTokens: Math.max(100_000, minTokens), fraction: Math.min(0.95, Math.max(0.5, fireAtFraction)) }
}

/** The setting out of `.claude.json`'s text; undefined when it is missing or the text is not JSON. */
export const idleSettingFrom = (claudeJson: string): IdleSetting | undefined => {
  try {
    let at: unknown = JSON.parse(claudeJson)
    for (const key of IDLE_SETTING_PATH) at = isRecord(at) ? at[key] : undefined
    return idleSettingOf(at)
  } catch {
    return undefined
  }
}

/** When Claude Code would compact an idle session whose last request was sent at `lastRequestAt`. */
export const idleCompactAt = (lastRequestAt: number, setting: IdleSetting): number =>
  lastRequestAt + IDLE_TTL_MS * setting.fraction

import type { IdleState, PreCompactState, PreNoteKind } from '../types'

export type IdleSkip =
  | 'setting-off'
  | 'small'
  | 'newer-request'
  | 'already-noted'
  | 'handoff-running'
  | 'already-handed-off'
  | 'no-handoff'
  | 'late'

/** Why not to arm the timer, or undefined to arm it: only when Claude Code would compact this session at all. */
export const idleArmSkip = (s: IdleState, setting: IdleSetting | undefined): IdleSkip | undefined => {
  if (setting?.mode !== 'compact') return 'setting-off'
  if (s.contextTokens < setting.minTokens) return 'small'
  if (s.notedFor === s.lastRequestAt) return 'already-noted'
  return undefined
}

/** Why not to write the note now that the timer fired, or undefined to write it. */
export const idleFireSkip = (
  armedFor: number,
  s: IdleState,
  flowActive: boolean,
  scheduledAt: number,
  now: number,
  handedOff = false,
): IdleSkip | undefined => {
  if (s.lastRequestAt !== armedFor) return 'newer-request'
  if (s.notedFor === armedFor) return 'already-noted'
  if (flowActive) return 'handoff-running'
  if (handedOff) return 'already-handed-off'
  if (now - scheduledAt > IDLE_LATE_MS) return 'late'
  return undefined
}

/** A compaction that lands this close to (or after) the predicted time is the idle one, if there is one to expect. */
export const isIdleCompaction = (now: number, lastRequestAt: number, setting: IdleSetting | undefined): boolean =>
  setting?.mode === 'compact' && now >= idleCompactAt(lastRequestAt, setting) - 2 * 60_000

/** Why a fork writes a note: before an idle compaction, or before a full one. */
export type ForkKind = 'idle' | 'precompact'

/** Minimum size for a fork's reply to count as a note rather than a refusal or a stub. */
export const MIN_BODY_CHARS = 500

/**
 * The fork's reply as a note body (a fenced block is unwrapped), or undefined when it is not one:
 * too short, or not starting the way the template's title line does, before its first `<hint>`.
 */
export const noteBodyOf = (reply: string, template: string): string | undefined => {
  const trimmed = reply.trim()
  const text = /^```[a-z]*\n([\s\S]*?)\n```$/i.exec(trimmed)?.[1]?.trim() ?? trimmed
  const titleStart = /^[^<\n]*/.exec(template.trim())?.[0] ?? ''
  return text.length >= MIN_BODY_CHARS && text.startsWith(titleStart) ? text : undefined
}

// ---- compact point: the context size at which Claude Code compacts by itself

export type CompactPoint = {
  /** absent when auto-compaction is off */
  threshold?: number
  /** the window the threshold sits in: the model's limit or a smaller compaction window */
  rawMaxTokens: number
  /** who set that window: `env`, `settings`, `auto`, ... */
  source: string
  isEnabled: boolean
}

type BreakdownLike = {
  autoCompactThreshold?: number
  rawMaxTokens: number
  autocompactSource: string
  isAutoCompactEnabled: boolean
}

/** The compact point out of `$.session.usage({ breakdown })`'s breakdown, or undefined when there is none. */
export const compactPointOf = (b: BreakdownLike | undefined): CompactPoint | undefined =>
  b && {
    ...(typeof b.autoCompactThreshold === 'number' ? { threshold: b.autoCompactThreshold } : {}),
    rawMaxTokens: b.rawMaxTokens,
    source: b.autocompactSource,
    isEnabled: b.isAutoCompactEnabled,
  }

/** Where a reading of the compact point was taken. */
export type PointRead = 'start' | 'compacted' | 'turn' | 'step'

/**
 * Only a reading taken inside a main turn is the session's own: at session.start Claude Code can
 * still report the model's default window rather than the one the session will use.
 */
export const isKnownRead = (why: PointRead): boolean => why === 'turn' || why === 'step'

type UsageLike = { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

/** A request's whole input side: the context it was answered over. */
export const contextTokensOf = (u: UsageLike): number => u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens

export type StepSample = { t: number; i: number; tokens: number }

/** Keep the last `keep` main-loop step readings (what preceded a compaction, mid-turn). */
export const pushStep = (ring: readonly StepSample[], s: StepSample, keep = 5): StepSample[] => [...ring, s].slice(-keep)

/** The trace rows `/handoff-autopilot` shows: this session's unless `all`, newest `n`. */
export const traceRowsFor = <R extends { sid?: unknown }>(rows: readonly R[], sid: string | undefined, all: boolean, n = 10): R[] =>
  (all || sid === undefined ? rows : rows.filter(r => r.sid === sid)).slice(-n)

/** `HH:MM` local, for the status line countdown. */
export const clockText = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Time left until the idle note, for the status line: whole minutes rounded up, `<1m` at the end. */
export const countdownText = (ms: number): string => (ms <= 60_000 ? '<1m' : `${Math.ceil(ms / 60_000)}m`)

// ---- pre-compact note: one per approach to the auto-compact point

/**
 * How far before the point the token gate writes the note. A small window (the point close above
 * where this approach started) clamps it to half the room, so the note is not due before any work.
 */
export const preNoteLead = (threshold: number, lead: number, baselineTokens?: number): number =>
  baselineTokens === undefined ? lead : Math.max(0, Math.min(lead, Math.floor((threshold - baselineTokens) / 2)))

/** The context size at which the token gate writes the note. */
export const preNoteAt = (threshold: number, lead: number, baselineTokens?: number): number =>
  threshold - preNoteLead(threshold, lead, baselineTokens)

/**
 * Has the context shrunk by half or more of what it had grown when the note was tried? Then it was
 * compacted, even if no compaction hook of this plugin ran (some company logins skip those).
 */
export const hasShrunk = (tokens: number, triedAt: number | undefined, baseline: number | undefined): boolean =>
  triedAt !== undefined && baseline !== undefined && triedAt > baseline && tokens <= baseline + (triedAt - baseline) / 2

/** Forks that may fail per approach before the early triggers stop trying; the last one, at the compaction, gets one more. */
export const PRENOTE_TRIES = 2

export type PreNoteSkip = 'off' | 'no-point' | 'already-noted' | 'gave-up' | 'handoff-running' | 'already-handed-off' | 'no-handoff'

/** Why not to write the pre-compact note now, or undefined to write it. */
export const preNoteSkip = (
  s: PreCompactState,
  kind: PreNoteKind,
  o: { watch: boolean; threshold?: number; flowActive: boolean },
): PreNoteSkip | undefined => {
  if (!o.watch) return 'off'
  if (o.threshold === undefined) return 'no-point'
  if (s.notedEpoch === s.epoch) return 'already-noted'
  if (s.failures >= PRENOTE_TRIES + (kind === 'backstop' ? 1 : 0)) return 'gave-up'
  if (o.flowActive) return 'handoff-running'
  return undefined
}
