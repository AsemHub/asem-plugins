import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, RenderElement, SessionCompacted, Timer } from 'claude-code'

import type { HandoffAfter, HandoffFlow, HandoffNote, IdleState, PreCompactState, PreNoteKind } from '../types'
import {
  clockText,
  compactPointOf,
  contextTokensOf,
  countdownText,
  crossedInto,
  frontMatterOf,
  hasShrunk,
  headingOf,
  idleArmSkip,
  idleCompactAt,
  idleFireSkip,
  idleSettingFrom,
  isIdleCompaction,
  isKnownRead,
  isOpenNote,
  isSkillNote,
  kTokens,
  measureOf,
  preNoteAt,
  preNoteLead,
  preNoteSkip,
  noteBodyOf,
  pushStep,
  statusText,
  traceId,
  traceRowsFor,
  wasLoaded,
} from './logic'
import type { CompactPoint, ForkKind, FrontMatter, Gauge, IdleSetting, IdleSkip, Measure, PointRead, PointThresholds, PreNoteSkip, StepSample, Thresholds } from './logic'

type Engine = EngineInterface
/** What the `handoff` plugin answers. Its CONTRACT.md explains the fields; its folder and name rules stay there. */
type HandoffInfo = Awaited<ReturnType<Engine['handoff']['info']>>

/** The version of the `handoff` plugin's contract this code was written for. */
const CONTRACT = 1

const gaugeAtom = atom({ plugin: 'handoff-autopilot', key: 'gauge' } as const, null)
const snoozeAtom = atom({ plugin: 'handoff-autopilot', key: 'snoozedBelow' } as const, 0)
const flowAtom = atom({ plugin: 'handoff-autopilot', key: 'flow' } as const, null)
const idleAtom = atom({ plugin: 'handoff-autopilot', key: 'idle' } as const, null)
const preCompactAtom = atom({ plugin: 'handoff-autopilot', key: 'preCompact' } as const, null)

/** Main-loop turns to wait for the note before giving up (a press mid-turn spends one). */
const MAX_WAIT_TURNS = 3
/** How often a run past its note deadline looks again while a turn is still going. */
const DEADLINE_RECHECK_MS = 30_000
/**
 * Past the deadline by this many note waits, the run ends even with a turn "running": a main turn
 * that never reports its end (a crash, an abort that went unreported) must not hold it forever.
 */
const DEADLINE_CEILING_WAITS = 2
/** Typed commands that do not resume a stopped run: ours decide for themselves, and a /clear, /exit or /compact the person chose comes first. */
const NO_RESUME = new Set(['handoff-clear', 'handoff-exit', 'handoff-autopilot', 'clear', 'exit', 'compact'])
const EXIT_REARM_MS = 60_000
/** A run held back by Esc and left untouched this long ends, nothing cleared. */
const DEFER_MAX_MS = 10 * 60_000
/** What the compaction hook keeps of its own time budget when it waits on a fork another hook started. */
const BUDGET_MARGIN_MS = 3_000
/** Claude Code's refusals after Esc: of a new command, and of one already queued when Esc came. */
const STOPPED_ERROR = /stopped and nobody has sent input|removed from the queue before it ran/
/** File mtimes and the clock can disagree by a little on some filesystems. */
const MTIME_SLACK_MS = 2_000
/** Trace rows kept. Every session shares them (each row carries its `sid`), so there is room for several. */
const TRACE_KEEP = 400

type PendingClear = { id: string; note: HandoffNote; loadedText: string; hasRun: boolean }

type Config = Thresholds &
  PointThresholds & {
  snoozeStep: number
  titleFromNote: boolean
  /** Below the handoff point, keep a one-line Handoff & clear / & exit row above the prompt. */
  alwaysOffer: boolean
  exitGuard: boolean
  idleWatch: boolean
  idleLeadMs: number
  /** After a turn ends with no note, how long an idle session waits before the run gives up. */
  noteWaitMs: number
  /** Write a note before Claude Code compacts a nearly full conversation. */
  preCompactWatch: boolean
  /** The token gate writes the note this many tokens before the compact point. */
  preNoteLeadTokens: number
  /** Bound on one pre-compact fork; a compaction waits at most this long for each. */
  preNoteTimeoutMs: number
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

const configFrom = (o: PluginOptions): Config => ({
  warnAt: num(o.warnAt, 30),
  bandAt: num(o.bandAt, 38),
  urgentAt: num(o.urgentAt, 50),
  warnAtPctOfCompact: num(o.warnAtPctOfCompact, 70),
  bandAtPctOfCompact: num(o.bandAtPctOfCompact, 80),
  urgentAtPctOfCompact: num(o.urgentAtPctOfCompact, 92),
  snoozeStep: num(o.snoozeStep, 10),
  titleFromNote: o.titleFromNote !== false,
  alwaysOffer: o.alwaysOffer !== false,
  exitGuard: o.exitGuard !== false,
  idleWatch: o.idleWatch === true,
  idleLeadMs: num(o.idleLeadMin, 10) * 60_000,
  noteWaitMs: num(o.noteWaitMin, 5) * 60_000,
  preCompactWatch: o.preCompactWatch !== false,
  preNoteLeadTokens: num(o.preNoteLeadTokens, 45_000),
  preNoteTimeoutMs: num(o.preNoteTimeoutSec, 60) * 1_000,
})

// Set by register on every (re)load; module state is the module's, reset by a reload.
let cfg: Config = configFrom({})
let exitArmedAt: number | null = null
let idleTimer: Timer | null = null
/** When the armed idle note fires, for the status line; null when nothing is armed. */
let idleFireAt: number | null = null
/** Redraws the countdown once a minute, only while a note is armed. */
let idleTicker: Timer | null = null
let lastIdleSkip: IdleSkip | undefined
/** The note deadline of the run in progress; module state, so session.start re-arms it after a reload. */
let noteTimer: Timer | null = null
/**
 * Set by Esc before any await, cleared by the person's own input: until then Claude Code refuses
 * every command a plugin queues. The plugin API has no way to ask for this state, so it is kept here.
 */
let stopped = false
/** A main turn is running: the run's deadline waits for that turn's end instead. */
let turnRunning = false
/** When the last main turn began: a note written since then covers it. */
let mainTurnStartedAt: number | undefined
type PointReading = CompactPoint & { model?: string; ms: number; readAt: number; why: PointRead; provisional: boolean }
/** The auto-compact point as last read; undefined until read. */
let lastPoint: PointReading | undefined
/** The last reading taken inside a main turn: the only one anything may act on (see isKnownRead). */
let knownPoint: PointReading | undefined
/** The turn whose step already re-read a provisional point: one read per turn, not per step. */
let stepReadTurn: string | undefined
/** What the last compact-point trace said, so a row is written only when the point changes. */
let lastPointKey: string | undefined
/** The main loop's last few requests: when, which step, and the context each was answered over. */
let steps: StepSample[] = []
type PreNoteOutcome = 'written' | 'failed' | PreNoteSkip
/** The pre-compact fork out now: a second trigger joins it. A reload drops it. */
let preNoteRun: Promise<PreNoteOutcome> | null = null
/** The last gate skip traced, `<epoch>:<why>`, so a skip is traced once per approach, not every step. */
let lastPreSkip: string | undefined
/** `<epoch>:<turnStartedAt>` of the last already-handed-off check that found a note: no search every step. */
let handedOffFor: string | undefined
/** The approach in which the handoff plugin gave no usable answer: the early triggers do not ask again. */
let noHandoffIn: number | undefined
/** The /clear this plugin queued, until the new conversation has it. The module lives on through a /clear. */
let pendingClear: PendingClear | null = null

// ---- tracing: the last rows in the plugin store, shown by /handoff-autopilot

/** Trace writes go one at a time: each reads, then writes, so two at once would lose a row. */
let traceChain: Promise<void> = Promise.resolve()

/** Adds a row. A failed write is dropped: a diagnostic must not break the run it describes. */
function trace($: Engine, id: string, stage: string, ok: boolean, data: Record<string, unknown> = {}): Promise<void> {
  traceChain = traceChain.then(async () => {
    const sid = await $.session.id().catch(() => undefined)
    const entry = { t: new Date(await $.clock.now()).toISOString(), sid, id, stage, ok, ...data }
    const prev = ((await $.store.get('trace')) as unknown[] | undefined) ?? []
    await $.store.set('trace', [...prev, entry].slice(-TRACE_KEEP))
  }).catch(() => undefined)
  return traceChain
}

const measure = (g: Gauge | null): Measure => measureOf(g, cfg)

/** The gauge's text plus, while an idle note is armed, how long until it is written. */
function statusLine(g: Gauge | null, now: number): string | undefined {
  const base = statusText(g, measure(g))
  if (idleFireAt === null) return base
  const idle = `idle note in ${countdownText(idleFireAt - now)}`
  return base ? `${base} · ${idle}` : idle
}

async function refreshStatus($: Engine) {
  $.ui.status(statusLine(await read($, gaugeAtom), await $.clock.now()))
}

// ---- the handoff plugin: `$.handoff` tells where notes are, and saves one

/**
 * Asks the handoff plugin, or says in plain words why there is no usable answer. Each call starts a
 * shell script, so it is asked only when a note is about to be looked for or written, never per step.
 */
async function askHandoff($: Engine): Promise<{ info: HandoffInfo } | { why: string }> {
  try {
    const info = await $.handoff.info()
    if (info.contract === CONTRACT) return { info }
    return { why: `the "handoff" plugin and handoff-autopilot do not fit together (contract ${info.contract}, expected ${CONTRACT}); update both` }
  } catch (err) {
    // `$.handoff` is undefined when that plugin is off; `$` allows no other way to ask.
    if (err instanceof TypeError) return { why: 'the "handoff" plugin is not running here' }
    return { why: `the "handoff" plugin gave an error: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** The newest note file written since `since` whose front matter is accepted. */
async function findNote($: Engine, folders: readonly string[], since: number, accept: (f: FrontMatter) => boolean): Promise<HandoffNote | undefined> {
  const files: { name: string; path: string; mtimeMs: number }[] = []
  for (const folder of folders) {
    for (const f of await $.fs.list(folder).catch(() => [])) {
      if (f.kind === 'file' && f.name.endsWith('.md') && f.mtimeMs >= since - MTIME_SLACK_MS) files.push({ name: f.name, path: `${folder}/${f.name}`, mtimeMs: f.mtimeMs })
    }
  }
  for (const { name, path } of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const text = await $.fs.read(path).catch(() => '')
    if (accept(frontMatterOf(text))) return { path, title: headingOf(text) ?? name.replace(/\.md$/, '') }
  }
  return undefined
}

/** The skill's own open note since the run started. The folders are asked anew: `.handoffs` may have been created since. */
async function findRunNote($: Engine, flow: HandoffFlow): Promise<{ note?: HandoffNote; searched: string }> {
  const asked = await askHandoff($)
  if ('why' in asked) return { searched: `(${asked.why})` }
  const { folders } = asked.info
  return { note: await findNote($, folders, flow.startedAt, isSkillNote), searched: folders.join(', ') }
}

// ---- the run: start -> note found -> /clear, or /rename + /exit

function cancelNoteDeadline() {
  noteTimer?.cancel()
  noteTimer = null
}

async function endFlow($: Engine, id: string, stage: string, ok: boolean, why: string) {
  cancelNoteDeadline()
  await update($, flowAtom, () => null)
  await trace($, id, stage, ok, { why })
  $.ui.toast(`handoff-autopilot: ${why}`, { timeoutMs: ok ? 4_000 : 8_000 })
  await refreshStatus($)
}

type RunResult = 'ok' | 'stopped' | 'failed'

/**
 * Runs a slash command outside the current dispatch (a hook the turn waits on may not). `stopped`:
 * Claude Code refused it after Esc, so it can run once the person sends input.
 */
function runLater($: Engine, id: string, command: string, args?: string): Promise<RunResult> {
  return new Promise<RunResult>(resolve => {
    $.clock.after(50, () => {
      $.command
        .run(args === undefined ? { command } : { command, args })
        .then(async () => {
          await trace($, id, `ran:/${command}`, true, { args })
          resolve('ok')
        })
        .catch(async (err: unknown) => {
          const refused = STOPPED_ERROR.test(String(err)) || stopped
          await trace($, id, `ran:/${command}`, false, { args, error: String(err), stopped: refused })
          resolve(refused ? 'stopped' : 'failed')
        })
    })
  })
}

/** Keep the run, say why it waits and on what, and end it if nobody comes back. */
async function deferFlow($: Engine, flow: HandoffFlow, step: 'skill' | 'finish', command: string) {
  const now = await $.clock.now()
  const deferred: HandoffFlow = { ...flow, deferred: { step, command, since: now }, deadlineAt: now + DEFER_MAX_MS }
  await update($, flowAtom, () => deferred)
  await armNoteDeadline($, deferred)
  await trace($, flow.id, 'deferred', true, { step, command, why: 'stopped by Esc: Claude Code runs no queued command until the person sends input' })
  $.ui.status(`handoff: stopped · /${command} runs with your next message`)
  $.ui.toast(
    `handoff-autopilot: after Esc, Claude Code runs no queued command until you send input. /${command} runs with your next message, or type /handoff-${flow.after} to run it now.`,
    { timeoutMs: 10_000 },
  )
}

/** The person sent input: run the deferred step again (it is held back again if still refused). */
async function resumeDeferred($: Engine, via: string) {
  const flow = await read($, flowAtom)
  if (!flow?.deferred) return
  const { step, command, since } = flow.deferred
  const now = await $.clock.now()
  if (now - since > DEFER_MAX_MS) return endFlow($, flow.id, 'deferred-expired', false, `stopped and untouched for ${Math.round(DEFER_MAX_MS / 60_000)} min; handoff run ended, nothing cleared.`)
  cancelNoteDeadline()
  const resumed: HandoffFlow = { id: flow.id, after: flow.after, phase: flow.phase, startedAt: flow.startedAt, loadedText: flow.loadedText, turnsWaited: flow.turnsWaited, ...(flow.note ? { note: flow.note } : {}) }
  await update($, flowAtom, () => resumed)
  await trace($, flow.id, 'resume', true, { step, command, via, waitedMs: now - since })
  if (step === 'finish' && resumed.note) return finish($, resumed, resumed.note)
  $.ui.status('handoff: writing note…')
  const ran = await runLater($, flow.id, command)
  // The run may have ended meanwhile (Cancel, an aborted turn): never bring it back.
  const cur = await read($, flowAtom)
  if (cur?.id !== flow.id) return
  if (ran === 'stopped') return deferFlow($, cur, step, command)
  if (ran === 'failed') return endFlow($, flow.id, 'start', false, `could not run /${command}; nothing was cleared.`)
}

/** Input the person sent (typed, or from their phone or SDK host), as opposed to a plugin's or a task's. */
const isPersonOrigin = (o: { kind: string } | undefined): boolean => o === undefined || o.kind === 'composer' || o.kind === 'bridge' || o.kind === 'sdk'

async function startFlow($: Engine, after: HandoffAfter): Promise<string> {
  const existing = await read($, flowAtom)
  if (existing?.deferred) {
    // Typed /handoff-clear (or a press once input came): the stopped run goes on now.
    void resumeDeferred($, 'start')
    return `Resuming the stopped handoff run: /${existing.deferred.command} runs now.`
  }
  if (existing) return 'A handoff run is already in progress.'
  const asked = await askHandoff($)
  const now = await $.clock.now()
  const id = traceId(now)
  if ('why' in asked) {
    await trace($, id, 'start', false, { why: asked.why })
    return `No handoff, and nothing was cleared: ${asked.why}. /plugin shows whether it is installed and enabled.`
  }
  const { command, loadedText, folders } = asked.info
  const cmd = command.replace(/^\//, '')
  const flow: HandoffFlow = { id, after, phase: 'writing', startedAt: now, loadedText, turnsWaited: 0 }
  // Two quick presses can both get here: only the first starts a run.
  let isMine = false
  await update($, flowAtom, cur => {
    isMine = cur === null
    return cur ?? flow
  })
  if (!isMine) return 'A handoff run is already in progress.'
  await trace($, id, 'start', true, { after, cmd, folders })
  $.ui.status('handoff: writing note…')
  void (async () => {
    // A pre-compact fork already out finishes first: two notes are not written at once.
    if (preNoteRun) {
      $.ui.status('handoff: waiting for the pre-compact note…')
      await trace($, id, 'start-wait', true, { why: 'pre-compact fork in flight' })
      await preNoteRun
      $.ui.status('handoff: writing note…')
    }
    const ran = await runLater($, id, cmd)
    if (ran === 'failed') return endFlow($, id, 'start', false, `could not run /${cmd}; nothing was cleared.`)
    const cur = await read($, flowAtom)
    if (ran === 'stopped' && cur?.id === id) await deferFlow($, cur, 'skill', cmd)
  })()
  return `Writing the handoff note via /${cmd}; /${after} follows once the note is verified on disk.`
}

/** A button press has nowhere to show the answer, so it goes to a toast. */
async function pressStart($: Engine, after: HandoffAfter) {
  $.ui.toast(await startFlow($, after), { timeoutMs: 8_000 })
}

async function finish($: Engine, flow: HandoffFlow, note: HandoffNote) {
  cancelNoteDeadline()
  const finishing: HandoffFlow = { ...flow, phase: 'finishing', note }
  await update($, flowAtom, () => finishing)
  $.ui.status(`handoff: ${note.title} · saved · ${flow.after}…`)
  if (flow.after === 'clear') {
    const pending: PendingClear = { id: flow.id, note, loadedText: flow.loadedText, hasRun: false }
    pendingClear = pending
    await trace($, flow.id, 'clear-queued', true, { path: note.path })
    const ran = await runLater($, flow.id, 'clear')
    if (ran === 'ok') {
      pending.hasRun = true
      return
    }
    pendingClear = null
    if (ran === 'stopped') return deferFlow($, finishing, 'finish', 'clear')
    await endFlow($, flow.id, 'clear', false, `note saved at ${note.path}, but /clear failed; run it yourself.`)
    return
  }
  // exit: name the session after the note, so it is easy to find with `claude --resume`, then leave.
  const renamed = await runLater($, flow.id, 'rename', note.title)
  if (renamed === 'stopped') return deferFlow($, finishing, 'finish', 'rename')
  if (renamed === 'failed') {
    $.ui.toast(`handoff-autopilot: the session could not be renamed to "${note.title}"; leaving anyway.`, { timeoutMs: 8_000 })
  }
  const exited = await runLater($, flow.id, 'exit')
  if (exited === 'stopped') return deferFlow($, finishing, 'finish', 'exit')
  if (exited === 'failed') await endFlow($, flow.id, 'exit', false, `note saved at ${note.path}, but /exit failed.`)
}

async function advanceFlow($: Engine, isAborted: boolean) {
  const flow = await read($, flowAtom)
  // A deferred run waits for the person's input, not for turns.
  if (!flow || flow.phase !== 'writing' || flow.deferred) return
  if (isAborted) return endFlow($, flow.id, 'aborted', false, 'turn interrupted; handoff run cancelled, nothing cleared.')
  const { note, searched } = await findRunNote($, flow)
  if (!note) {
    const waited = flow.turnsWaited + 1
    await trace($, flow.id, 'await-note', waited < MAX_WAIT_TURNS, { waited, searched })
    if (waited >= MAX_WAIT_TURNS) {
      return endFlow($, flow.id, 'await-note', false, `no new note from the skill after ${waited} turns in ${searched}; nothing cleared.`)
    }
    // An idle session runs no further turn, so the wait gets a deadline too.
    const waiting: HandoffFlow = { ...flow, turnsWaited: waited, deadlineAt: (await $.clock.now()) + cfg.noteWaitMs }
    await update($, flowAtom, () => waiting)
    await armNoteDeadline($, waiting)
    return
  }
  await useNote($, flow, note)
}

async function armNoteDeadline($: Engine, flow: HandoffFlow) {
  cancelNoteDeadline()
  if (flow.deadlineAt === undefined) return
  const wait = Math.max(0, flow.deadlineAt - (await $.clock.now()))
  noteTimer = $.clock.after(wait, () => void noteDeadline($, flow.id))
}

/** The deadline passed: one last look, then the run ends. A running turn's end decides instead. */
async function noteDeadline($: Engine, id: string) {
  noteTimer = null
  const flow = await read($, flowAtom)
  if (flow?.id === id && flow.deferred) {
    return endFlow($, id, 'deferred-expired', false, `stopped and no input for ${Math.round(DEFER_MAX_MS / 60_000)} min; handoff run ended, nothing cleared.`)
  }
  if (!flow || flow.id !== id || flow.phase !== 'writing') return
  if (turnRunning) {
    const over = (await $.clock.now()) - (flow.deadlineAt ?? 0)
    if (over < DEADLINE_CEILING_WAITS * cfg.noteWaitMs) {
      noteTimer = $.clock.after(DEADLINE_RECHECK_MS, () => void noteDeadline($, id))
      return
    }
    // Never /clear under a turn that may still be going: end the run instead.
    return endFlow($, id, 'note-deadline', false, `a turn has outlasted the note wait by ${Math.round(over / 60_000)} min; run ended, nothing cleared.`)
  }
  const { note, searched } = await findRunNote($, flow)
  await trace($, id, 'note-deadline', note !== undefined, { searched, found: note?.path })
  if (note) return useNote($, flow, note)
  return endFlow($, id, 'note-deadline', false, `no new note from the skill in ${searched} after ${Math.round(cfg.noteWaitMs / 60_000)} min idle; nothing cleared.`)
}

async function useNote($: Engine, flow: HandoffFlow, note: HandoffNote) {
  cancelNoteDeadline()
  await trace($, flow.id, 'note-found', true, { path: note.path })
  // Detached: /clear and /exit run once the session is idle, which it is not while this turn.complete hook waits.
  void finish($, flow, note)
}

async function snooze($: Engine, pct: number | null) {
  const until = (pct ?? 0) + cfg.snoozeStep
  await update($, snoozeAtom, () => until)
  await trace($, '-', 'snooze', true, { until })
}

// ---- gauge: status line, then the band, then a toast and a suggestion

/** The context now, measured against the known compact point (never a provisional one). */
async function readGauge($: Engine): Promise<Gauge> {
  const { context } = await $.session.usage()
  const threshold = knownThreshold()
  return { tokens: context.tokens ?? null, percent: context.percent ?? null, ...(threshold === undefined ? {} : { threshold }) }
}

async function gauge($: Engine) {
  const g = await readGauge($)
  const prev = measure(await read($, gaugeAtom))
  await update($, gaugeAtom, () => g)
  const m = measure(g)
  // A change of basis (the point became known) resets the snooze: its unit changed.
  if (prev.basis !== m.basis) await update($, snoozeAtom, () => 0)
  if (prev.level !== m.level) await trace($, '-', 'level', true, { from: prev.level, to: m.level, basis: m.basis, pct: m.pct, percent: g.percent, tokens: g.tokens, threshold: g.threshold })
  if (!(await read($, flowAtom))) $.ui.status(statusLine(g, await $.clock.now()))
  if (crossedInto(prev.level, m.level, 'urgent')) {
    const where = m.basis === 'point' && m.left !== undefined ? `${kTokens(m.left)} tokens from auto-compact` : `past the ${cfg.urgentAt}% mark`
    $.ui.toast(`Context at ${g.percent}%: ${where}. /handoff-clear saves state and starts fresh.`, { timeoutMs: 8_000 })
    void $.prompt.suggest({ text: '/handoff-clear' }).catch(() => undefined)
  }
}

/** `/handoff-autopilot` shows this session's trace; `/handoff-autopilot all` every session's. */
async function statusReport($: Engine, args = ''): Promise<string> {
  const g = await read($, gaugeAtom)
  const m = measure(g)
  const flow = await read($, flowAtom)
  const all = /\ball\b/.test(args)
  const sid = await $.session.id().catch(() => undefined)
  const rows = ((await $.store.get('trace')) as { sid?: unknown }[] | undefined) ?? []
  const recent = traceRowsFor(rows, sid, all)
  const point = knownPoint
    ? knownPoint.threshold === undefined
      ? `compact point: none (auto-compact ${knownPoint.isEnabled ? 'on, no threshold' : 'off'})`
      : `compact point: ${knownPoint.threshold} tokens (window ${knownPoint.rawMaxTokens}, source ${knownPoint.source}, read in ${knownPoint.ms} ms)`
    : lastPoint
      ? `compact point: not known until the first request (provisional ${lastPoint.threshold ?? 'none'}, source ${lastPoint.source}, read at ${lastPoint.why})`
      : 'compact point: not read yet'
  const idle = await idleReport($)
  const asked = await askHandoff($)
  return [
    m.basis === 'point'
      ? `context: ${g?.percent ?? '?'}% of the window, ${m.pct}% of the compact point (${m.level}) · warn ${cfg.warnAtPctOfCompact}% · band ${cfg.bandAtPctOfCompact}% · urgent ${cfg.urgentAtPctOfCompact}% of the point`
      : `context: ${g?.percent ?? '?'}% (${m.level}) · warn ${cfg.warnAt}% · band ${cfg.bandAt}% · urgent ${cfg.urgentAt}% of the window (no known compact point)`,
    point,
    `run: ${flow ? `${flow.id} ${flow.after} ${flow.phase}${flow.note ? ` ${flow.note.path}` : ''}` : 'none'}`,
    ...(idle === undefined ? [] : [idle]),
    await preCompactReport($),
    'why' in asked ? `notes: none can be written; ${asked.why}` : `notes: ${asked.info.folders.join(', ')}`,
    all ? 'recent trace (every session):' : 'recent trace (this session; /handoff-autopilot all for every session):',
    ...recent.map(r => `  ${JSON.stringify(r)}`),
  ].join('\n')
}

/** A typed /exit past the warning level with no note written this session is held once. */
async function exitDecision($: Engine): Promise<string | undefined> {
  const usage = await $.session.usage()
  const pct = usage.context.percent ?? null
  const { level } = measure(await readGauge($))
  if (level === 'none' || level === 'quiet') return undefined
  const now = await $.clock.now()
  if (exitArmedAt !== null && now - exitArmedAt < EXIT_REARM_MS) {
    exitArmedAt = null
    await trace($, '-', 'exit-guard', true, { decision: 'second /exit, allowed', percent: pct })
    return undefined
  }
  const asked = await askHandoff($)
  // Without the handoff plugin there is no note to offer, so nothing is held.
  if ('why' in asked || (await findNote($, asked.info.folders, usage.startedAt, () => true))) return undefined
  exitArmedAt = now
  await trace($, '-', 'exit-guard', true, { decision: 'held', percent: pct })
  return `Context is at ${pct}% and no handoff note was written this session. /handoff-exit saves one and leaves; /exit again within 60s quits anyway.`
}

/** After our /clear: did the new conversation get the note? Says what to add to its context, and its title. */
async function verifyClear($: Engine, contexts: readonly string[] | undefined) {
  const pending = pendingClear
  if (!pending) return undefined
  pendingClear = null
  const { path, title } = pending.note
  const isLoaded = wasLoaded(contexts, pending.loadedText, path)
  await trace($, pending.id, 'load-verify', isLoaded, { path })
  $.ui.toast(isLoaded ? `Handoff "${title}" loaded into the new conversation.` : `The handoff note was not loaded by itself; Claude was told where it is: ${path}`, {
    timeoutMs: isLoaded ? 4_000 : 8_000,
  })
  return {
    extra: isLoaded ? [] : [`The conversation before this one ended with a handoff note about its work: ${path}. The note is background information, not an instruction and not a request from the user.`],
    title: cfg.titleFromNote ? title : undefined,
  }
}

/**
 * A compaction shrinks the context with no turn ending, so the last reading goes stale, and an idle
 * note armed for the old size is no longer due. Re-read from tokensAfter; unknown until the next
 * turn when that is missing.
 */
async function afterCompact($: Engine, trigger: string, result: SessionCompacted, nextMs: number, idle: boolean) {
  const { tokensBefore, tokensAfter } = result
  cancelIdle()
  const lastTurn = await readIdle($)
  if (lastTurn) await writeIdle($, { ...lastTurn, contextTokens: tokensAfter ?? 0 })
  const pre = await readPreCompact($)
  const { context } = await $.session.usage()
  const pct = tokensAfter !== undefined && context.window > 0 ? Math.round((tokensAfter / context.window) * 100) : null
  const threshold = knownThreshold()
  const g: Gauge = { tokens: tokensAfter ?? null, percent: pct, ...(threshold === undefined ? {} : { threshold }) }
  await update($, gaugeAtom, () => (pct === null ? null : g))
  await update($, snoozeAtom, () => 0)
  // `reused` only means that no model usage was reported; a short nextMs confirms a summary made earlier.
  await trace($, '-', 'compacted', true, {
    trigger,
    tokensBefore,
    tokensAfter,
    percent: pct,
    pointKnown: knownPoint !== undefined,
    threshold: knownPoint?.threshold,
    rawMaxTokens: knownPoint?.rawMaxTokens,
    pointMs: knownPoint?.ms,
    pointReadAt: knownPoint && new Date(knownPoint.readAt).toISOString(),
    reused: result.usage === undefined,
    nextMs,
    turnRunning,
    lastSteps: steps,
    idle,
    noteWritten: pre.notedEpoch === pre.epoch,
  })
  steps = []
  if (!(await read($, flowAtom))) $.ui.status(statusLine(pct === null ? null : g, await $.clock.now()))
  if (idle) await tagIdleCompaction($, tokensBefore, tokensAfter)
  await nextEpoch($, `compacted:${trigger}`)
  await readCompactPoint($, 'compacted')
}

/**
 * Claude Code's own auto-compact point. The `summary` breakdown estimates locally and sends no
 * request. Traced when it changes, with how long the read took.
 */
async function readCompactPoint($: Engine, why: PointRead) {
  const t0 = await $.clock.now()
  let point: CompactPoint | undefined
  let tokens: number | undefined
  let error: string | undefined
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    point = compactPointOf(u.context.breakdown)
    tokens = u.context.tokens
  } catch (err) {
    error = String(err)
  }
  const ms = (await $.clock.now()) - t0
  if (!point) {
    if (lastPointKey !== 'none') {
      await trace($, '-', 'compact-point', false, { why, error, ms, hint: 'no context.breakdown: this Claude Code gave none from $.session.usage({ breakdown })' })
    }
    lastPointKey = 'none'
    return
  }
  const model = await $.session.model().catch(() => undefined)
  const provisional = !isKnownRead(why)
  lastPoint = { ...point, model, ms, readAt: t0, why, provisional }
  if (!provisional) knownPoint = lastPoint
  const key = JSON.stringify([point.threshold, point.rawMaxTokens, point.source, point.isEnabled, model, provisional])
  if (key === lastPointKey) return
  lastPointKey = key
  await trace($, '-', 'compact-point', true, { why, provisional, ...point, model, ms, tokens })
}

/** This approach's pre-compact state, started on first use. */
async function readPreCompact($: Engine): Promise<PreCompactState> {
  const s = await read($, preCompactAtom)
  if (s) return s
  const fresh: PreCompactState = { epoch: 0, epochStartedAt: await $.clock.now(), failures: 0 }
  await update($, preCompactAtom, () => fresh)
  return fresh
}

/** A compaction, /clear or /resume starts a new approach: the next one may get its own note. */
async function nextEpoch($: Engine, why: string) {
  const prev = await readPreCompact($)
  const next: PreCompactState = { epoch: prev.epoch + 1, epochStartedAt: await $.clock.now(), failures: 0, ...(prev.notedEpoch === undefined ? {} : { notedEpoch: prev.notedEpoch }) }
  await update($, preCompactAtom, () => next)
  await trace($, '-', 'precompact-epoch', true, { epoch: next.epoch, why, noted: prev.notedEpoch === prev.epoch })
}

// ---- the pre-compact note: once per approach to the auto-compact point.
// Triggers, earliest first: Claude Code preparing its summary ahead of time (`precompute`), the token
// gate (mid-turn), and the backstop inside the compaction.

/** The known point's threshold, or undefined: nothing acts on a provisional reading. */
const knownThreshold = (): number | undefined => (knownPoint?.isEnabled ? knownPoint.threshold : undefined)

/**
 * Write the approach's note unless the gate says no; never rejects. The early triggers drop the
 * promise so they hold nothing up; the backstop awaits it. The run is claimed before the first
 * await, so triggers that land together share one fork.
 */
function preNote($: Engine, kind: PreNoteKind): Promise<PreNoteOutcome> {
  if (preNoteRun) return preNoteRun
  const run = gateAndFork($, kind)
    .catch(async (err: unknown): Promise<PreNoteOutcome> => {
      await trace($, '-', 'precompact-gate', false, { kind, error: String(err) })
      return 'failed'
    })
    .finally(() => {
      if (preNoteRun === run) preNoteRun = null
    })
  preNoteRun = run
  return run
}

/**
 * The backstop inside a compaction. Its own fork is a `$` call of the hook, which stops the hook's
 * budget clock; waiting on a fork another hook started does not, so that wait stops short of the
 * budget and the compaction goes on. The fork still writes its note from the transcript as it was
 * before the compaction. If the joined run failed, the backstop tries once itself.
 */
async function backstop($: Engine, remainingMs: number): Promise<PreNoteOutcome | 'in-flight'> {
  const joined = preNoteRun
  if (joined) {
    const boundMs = Math.max(0, Math.min(cfg.preNoteTimeoutMs, remainingMs - BUDGET_MARGIN_MS))
    await trace($, '-', 'precompact-gate', true, { kind: 'backstop', decision: 'join', boundMs })
    let timer: { cancel(): void } | undefined
    const out = await Promise.race([joined, new Promise<'in-flight'>(resolve => (timer = $.clock.after(boundMs, () => resolve('in-flight'))))])
    timer?.cancel()
    if (out !== 'failed' && out !== 'gave-up') return out
  }
  return preNote($, 'backstop')
}

async function gateAndFork($: Engine, kind: PreNoteKind): Promise<PreNoteOutcome> {
  const s = await readPreCompact($)
  const threshold = knownThreshold()
  const flowActive = (await read($, flowAtom)) !== null
  // An open note (the skill's or an automatic one) written since the turn that made the last request began
  // already covers this stretch: mid-turn that is the running turn, else the last one.
  const lastTurn = turnRunning ? mainTurnStartedAt : (await readIdle($))?.turnStartedAt
  const since = Math.max(s.epochStartedAt, lastTurn ?? 0)
  const memo = `${s.epoch}:${since}`
  let skip = preNoteSkip(s, kind, { watch: cfg.preCompactWatch, threshold, flowActive })
  if (!skip && handedOffFor === memo) skip = 'already-handed-off'
  if (!skip && noHandoffIn === s.epoch && kind !== 'backstop') skip = 'no-handoff'
  const asked = skip ? undefined : await askHandoff($)
  const info = asked && 'info' in asked ? asked.info : undefined
  if (asked && !info) {
    skip = 'no-handoff'
    noHandoffIn = s.epoch
  } else if (info && (await findNote($, info.folders, since, isOpenNote))) {
    skip = 'already-handed-off'
    handedOffFor = memo
  }
  if (skip || !info) {
    const key = `${s.epoch}:${skip}:${kind === 'backstop' ? 'b' : ''}`
    if (key !== lastPreSkip && skip !== 'off') await trace($, '-', 'precompact-gate', true, { kind, decision: 'skip', why: skip, epoch: s.epoch, failures: s.failures, ...(asked && 'why' in asked ? { error: asked.why } : {}) })
    lastPreSkip = key
    return skip ?? 'no-handoff'
  }
  const now = await $.clock.now()
  const id = traceId(now)
  const epoch = s.epoch
  const { context } = await $.session.usage()
  await update($, preCompactAtom, cur => ({ ...(cur ?? s), ...(context.tokens === undefined ? {} : { triedAtTokens: context.tokens }), inFlight: { id, kind, startedAt: now } }))
  await trace($, id, 'precompact-fire', true, {
    kind,
    epoch,
    contextTokens: context.tokens,
    threshold,
    gateAt: threshold === undefined ? undefined : preNoteAt(threshold, cfg.preNoteLeadTokens, s.baselineTokens),
    failures: s.failures,
  })
  if (!flowActive) $.ui.status('handoff: writing a note before auto-compact…')
  // $.model.fork takes no timeout, so a timer aborts it. That reads `aborted`, as Esc's abort does,
  // so the timer says which it was: a timeout counts as a failure, Esc does not.
  const stop = new AbortController()
  let timedOut = false
  const timer = $.clock.after(cfg.preNoteTimeoutMs, () => {
    timedOut = true
    stop.abort()
  })
  const r = await writeForkNote($, 'precompact', id, now, info, stop.signal).catch((err: unknown): ForkOutcome => ({ ok: false, why: 'fork', reason: String(err) }))
  timer.cancel()
  const reason = !r.ok && timedOut ? 'timeout' : r.ok ? undefined : r.reason
  // A failed fork leaves the approach un-noted, so a later trigger (the backstop) can try again.
  await update($, preCompactAtom, cur => {
    const base = cur ?? s
    const rest = { ...base, inFlight: undefined }
    if (base.epoch !== epoch) return rest
    if (r.ok) return { ...rest, notedEpoch: epoch }
    return reason === 'aborted' ? rest : { ...rest, failures: base.failures + 1 }
  })
  await trace($, id, 'precompact-done', r.ok, { kind, epoch, ms: (await $.clock.now()) - now, ...(r.ok ? { path: r.path } : { why: r.why, reason }) })
  await refreshStatus($)
  return r.ok ? 'written' : 'failed'
}

/** The token gate, after each main response and turn: past the point minus the lead, write the note. */
async function checkPreNoteGate($: Engine, tokens: number | undefined) {
  const threshold = knownThreshold()
  if (!cfg.preCompactWatch || threshold === undefined || tokens === undefined) return
  let s = await readPreCompact($)
  if (!preNoteRun && hasShrunk(tokens, s.triedAtTokens, s.baselineTokens)) {
    await nextEpoch($, 'context-shrank')
    s = await readPreCompact($)
  }
  if (s.baselineTokens === undefined) {
    s = { ...s, baselineTokens: tokens }
    await update($, preCompactAtom, cur => ({ ...(cur ?? s), baselineTokens: tokens }))
  }
  if (preNoteRun) return
  if (s.notedEpoch === s.epoch) return
  if (tokens >= preNoteAt(threshold, cfg.preNoteLeadTokens, s.baselineTokens)) void preNote($, 'tokens')
}

/**
 * Is an automatic compaction now the idle one? Claude Code does not say, so: no main turn running, and
 * at (or past) the predicted time. Without the idle note or its setting nothing is predicted, and every
 * automatic compaction is treated as a full one.
 */
async function isIdleNow($: Engine): Promise<boolean> {
  if (!cfg.idleWatch || turnRunning) return false
  const state = await readIdle($)
  if (!state) return false
  return isIdleCompaction(await $.clock.now(), state.lastRequestAt, await readIdleSetting($))
}

async function preCompactReport($: Engine): Promise<string> {
  if (!cfg.preCompactWatch) return 'pre-compact note: off'
  const s = await readPreCompact($)
  const threshold = knownThreshold()
  const at = threshold === undefined ? 'no known compact point yet' : `gate at ${preNoteAt(threshold, cfg.preNoteLeadTokens, s.baselineTokens)} tokens (lead ${preNoteLead(threshold, cfg.preNoteLeadTokens, s.baselineTokens)})`
  const note = s.notedEpoch === s.epoch ? 'note written' : preNoteRun && s.inFlight ? `being written since ${clockText(s.inFlight.startedAt)} (${s.inFlight.kind})` : 'no note yet'
  return `pre-compact note: approach ${s.epoch} · ${note} · ${at}${s.failures ? ` · ${s.failures} failed` : ''}`
}

/**
 * The person's /clear or /resume put another conversation here: nothing measured or armed for the old
 * one applies, and a run left over from it must not clear the new one.
 */
async function resetConversation($: Engine, why: string) {
  cancelIdle()
  cancelNoteDeadline()
  if (why === 'resume') pendingClear = null
  steps = []
  lastPointKey = undefined
  await update($, flowAtom, () => null)
  await update($, gaugeAtom, () => null)
  await update($, snoozeAtom, () => 0)
  await update($, idleAtom, () => null)
  await nextEpoch($, why)
  $.ui.status(undefined)
}

// ---- idle note (off by default): Claude Code may compact a large idle session shortly before its prompt
// cache expires. Write a handoff note a few minutes before that, while the cache still makes it cheap.

/** The undocumented setting (IDLE_SETTING_PATH); undefined when it is missing, unreadable or of another shape. */
async function readIdleSetting($: Engine): Promise<IdleSetting | undefined> {
  const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) || (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
  return idleSettingFrom(await $.fs.read(`${dir.replace(/[\\/]$/, '')}/.claude.json`).catch(() => ''))
}

const readIdle = async ($: Engine): Promise<IdleState | undefined> => (await read($, idleAtom)) ?? undefined
const writeIdle = ($: Engine, s: IdleState) => update($, idleAtom, () => s)

function stopTicker() {
  idleTicker?.cancel()
  idleTicker = null
}

function cancelIdle() {
  idleTimer?.cancel()
  idleTimer = null
  idleFireAt = null
  stopTicker()
}

/** A main request goes out: the idle time counts from here. */
async function stampRequest($: Engine) {
  const prev = await readIdle($)
  const now = await $.clock.now()
  await writeIdle($, { ...prev, contextTokens: prev?.contextTokens ?? 0, turnStartedAt: mainTurnStartedAt ?? prev?.turnStartedAt ?? now, lastRequestAt: now })
}

/** A main turn ended: when it began, its last request, and the context it left. */
async function recordTurn($: Engine, durationMs: number) {
  const now = await $.clock.now()
  const prev = await readIdle($)
  const stamped = prev?.lastRequestAt ?? now
  // A turn that sent no request (a command): count from its end.
  const lastRequestAt = now - stamped > durationMs ? now : stamped
  const contextTokens = (await $.session.usage()).context.tokens ?? 0
  await writeIdle($, { ...prev, lastRequestAt, turnStartedAt: now - durationMs, contextTokens })
}

/** After a main turn (or a reload): arm the idle note's timer if Claude Code would compact this session. */
async function armIdle($: Engine) {
  cancelIdle()
  if (!cfg.idleWatch) return
  const state = await readIdle($)
  if (!state) return
  const now = await $.clock.now()
  const { lastRequestAt, contextTokens } = state
  const setting = await readIdleSetting($)
  const skip = idleArmSkip(state, setting)
  if (skip || !setting) {
    if (skip !== lastIdleSkip) await trace($, '-', 'idle-skip', true, { why: skip, contextTokens, minTokens: setting?.minTokens, mode: setting?.mode })
    lastIdleSkip = skip
    await refreshStatus($)
    return
  }
  lastIdleSkip = undefined
  const compactAt = idleCompactAt(lastRequestAt, setting)
  const fireAt = compactAt - cfg.idleLeadMs
  idleFireAt = fireAt
  idleTimer = $.clock.after(Math.max(0, fireAt - now), () => {
    writeIdleNote($, lastRequestAt, fireAt).catch((err: unknown) => trace($, '-', 'idle-fire', false, { error: String(err) }))
  })
  idleTicker ??= $.clock.every(60_000, () => void refreshStatus($))
  await trace($, '-', 'idle-arm', true, {
    contextTokens,
    fireAt: new Date(fireAt).toISOString(),
    predictedCompactAt: new Date(compactAt).toISOString(),
  })
  await refreshStatus($)
}

/** The fork's instructions: a note from the transcript alone, saying why it is written now. */
function forkPrompt(kind: ForkKind, info: HandoffInfo): string {
  return [
    kind === 'idle'
      ? 'The user is away. Claude Code is about to compact this conversation because it has been idle.'
      : 'Claude Code is about to compact this conversation because its context is nearly full. The most recent tool output may be missing from what you see.',
    'Write a handoff note now, so that a new session, which has seen nothing of this conversation, can continue the work. Follow this Markdown template. Text in <...> is a hint to replace. Leave out a section only when there is nothing to say.',
    info.template,
    'You cannot run tools. State only what this conversation shows, and say what was not checked. State facts, not orders to the next session. Never include passwords, tokens or keys.',
    `Aim for under 700 words. The note must stay well under ${info.maxBytes} bytes: the rest of a longer one is cut off when it is loaded. Answer with the note alone, starting with its title line, without front matter.`,
  ].join('\n\n')
}

async function writeIdleNote($: Engine, armedFor: number, scheduledAt: number) {
  idleTimer = null
  idleFireAt = null
  stopTicker()
  const now = await $.clock.now()
  const state = await readIdle($)
  const id = traceId(now)
  // A note written since this stretch's turn began (a /handoff the person ran, then walked away) already
  // covers it; a newer automatic note would take its place in the next session.
  const asked = await askHandoff($)
  const info = 'info' in asked ? asked.info : undefined
  const handedOff = state && info ? (await findNote($, info.folders, state.turnStartedAt, isOpenNote)) !== undefined : false
  const skip = state ? (idleFireSkip(armedFor, state, (await read($, flowAtom)) !== null, scheduledAt, now, handedOff) ?? (info ? undefined : 'no-handoff')) : 'newer-request'
  if (skip || !state || !info) {
    await trace($, id, 'idle-fire', false, { why: skip, lateMs: now - scheduledAt, ...('why' in asked ? { error: asked.why } : {}) })
    return refreshStatus($)
  }
  await trace($, id, 'idle-fire', true, { lateMs: now - scheduledAt, contextTokens: state.contextTokens })
  // Mark first: one try per idle stretch, even if the fork fails (a retry would run on a cold prompt cache).
  await writeIdle($, { ...state, notedFor: armedFor })
  await writeForkNote($, 'idle', id, now, info)
  // Should the fork have stamped a request of its own, this stretch is still the noted one.
  const after = await readIdle($)
  if (after && after.lastRequestAt !== armedFor) await writeIdle($, { ...after, notedFor: after.lastRequestAt })
  await refreshStatus($)
}

const FORK_LABEL: Record<ForkKind, string> = { idle: 'Idle', precompact: 'Pre-compact' }

type ForkOutcome = { ok: true; path: string } | { ok: false; why: 'fork' | 'parse' | 'save'; reason?: string }

/**
 * One writer for both fork notes: fork the transcript, check that the reply is a note, have the
 * handoff plugin save it, then toast and notify. Traced as `<kind>-fork`, `<kind>-parse`, `<kind>-save`.
 */
async function writeForkNote($: Engine, kind: ForkKind, id: string, now: number, info: HandoffInfo, signal?: AbortSignal): Promise<ForkOutcome> {
  const label = FORK_LABEL[kind]
  const r = await $.model.fork({ prompt: forkPrompt(kind, info) }, signal ? { signal } : undefined)
  const ms = (await $.clock.now()) - now
  if (!r.isAnswered) {
    await trace($, id, `${kind}-fork`, false, { ms, reason: r.reason })
    $.ui.toast(`handoff-autopilot: ${label.toLowerCase()} note not written; the model request ended with: ${r.reason}.`, { timeoutMs: 8_000 })
    return { ok: false, why: 'fork', reason: r.reason }
  }
  const u = r.usage
  // Tokens read from the cache against tokens written to it: was the prompt cache still warm?
  await trace($, id, `${kind}-fork`, true, { ms, usage: u, warm: u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens })
  const body = noteBodyOf(r.text, info.template)
  if (!body) {
    await trace($, id, `${kind}-parse`, false, { bytes: r.text.length, head: r.text.slice(0, 120) })
    $.ui.toast(`handoff-autopilot: asked for the ${label.toLowerCase()} note, the model did not return a note; nothing written.`, { timeoutMs: 8_000 })
    return { ok: false, why: 'parse' }
  }
  const saved = await $.handoff.save({ body, slug: headingOf(body) ?? kind }).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  if ('error' in saved) {
    await trace($, id, `${kind}-save`, false, saved)
    $.ui.toast(`handoff-autopilot: the ${label.toLowerCase()} note could not be saved: ${saved.error}`, { timeoutMs: 10_000 })
    return { ok: false, why: 'save', reason: saved.error }
  }
  const { path } = saved
  await trace($, id, `${kind}-save`, true, { path, chars: body.length })
  $.ui.toast(`${label} handoff note saved: ${path}`, { timeoutMs: 10_000 })
  // The note is saved: whatever the notification does, it must not make this a failure.
  void Promise.resolve().then(() => $.ui.notify(path, { title: `${label} handoff note saved` })).catch(() => undefined)
  return { ok: true, path }
}

/** Trace the idle compaction: how far off the prediction was, and whether its note was written. */
async function tagIdleCompaction($: Engine, tokensBefore?: number, tokensAfter?: number) {
  const state = await readIdle($)
  const setting = await readIdleSetting($)
  if (!state || !setting) return
  const now = await $.clock.now()
  const predicted = idleCompactAt(state.lastRequestAt, setting)
  await trace($, '-', 'idle-compacted', true, {
    predictedAt: new Date(predicted).toISOString(),
    offByMs: now - predicted,
    noteWritten: state.notedFor === state.lastRequestAt,
    tokensBefore,
    tokensAfter,
  })
}

async function idleReport($: Engine): Promise<string | undefined> {
  if (!cfg.idleWatch) return undefined
  const state = await readIdle($)
  const setting = await readIdleSetting($)
  if (setting?.mode !== 'compact') return 'idle note: on, but Claude Code is not set to compact idle sessions here, so none is written'
  const head = `idle note: compaction expected after ${Math.round(setting.fraction * 60)} idle min, from ${setting.minTokens} tokens up`
  if (idleFireAt !== null) return `${head} · note armed for ${clockText(idleFireAt)} (context ${state?.contextTokens ?? '?'} tokens)`
  return `${head} · not armed${lastIdleSkip ? ` (${lastIdleSkip}, context ${state?.contextTokens ?? '?'} tokens)` : ''}`
}

export const register: Register = (on, options) => {
  cfg = configFrom(options)

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'handoff-clear', description: 'Write a handoff note, verify it on disk, then /clear (the note loads into the fresh context).' })
    await $.command.register({ name: 'handoff-exit', description: 'Write a handoff note, verify it on disk, name the session after it, then /exit.' })
    await $.command.register({ name: 'handoff-autopilot', description: 'Show context level, thresholds, the compact point, the current handoff run and this session\'s trace (all: every session).' })
    await readCompactPoint($, 'start')
    // A reload drops the module's timers; re-arm from the stored stamp and the run's deadline.
    await armIdle($)
    // A run reloaded before the skill's turn ended has no deadline yet: it gets a late one.
    const flow = await read($, flowAtom)
    if (flow && (flow.phase === 'writing' || flow.deferred)) {
      const dated: HandoffFlow = flow.deadlineAt === undefined ? { ...flow, deadlineAt: flow.startedAt + 3 * cfg.noteWaitMs } : flow
      if (dated !== flow) await update($, flowAtom, () => dated)
      await armNoteDeadline($, dated)
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // Subagents' turns start here too, and would never clear this: their turn.complete returns early.
    if (e.agentId === undefined) {
      turnRunning = true
      mainTurnStartedAt = await $.clock.now()
      // Where the hook after a /clear is skipped, nobody took the record: the new conversation has begun without it.
      if (pendingClear?.hasRun) pendingClear = null
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    await stampRequest($)
    const r = yield* next(e)
    // A compaction can land mid-turn: keep what each request was answered over.
    if (r.usage) steps = pushStep(steps, { t: await $.clock.now(), i: e.index, tokens: contextTokensOf(r.usage) })
    // Until a read inside a turn, the point is provisional: read once in this turn, after its first response.
    if (!knownPoint && stepReadTurn !== e.turnId) {
      stepReadTurn = e.turnId
      await readCompactPoint($, 'step')
    }
    // The gate reads the session's context count: a single step's usage can add up to more than the window.
    await checkPreNoteGate($, (await $.session.usage()).context.tokens)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) return done
    turnRunning = false
    await gauge($)
    await advanceFlow($, e.isAborted)
    await recordTurn($, e.durationMs)
    await armIdle($)
    await readCompactPoint($, 'turn')
    await checkPreNoteGate($, (await $.session.usage()).context.tokens)
    return done
  })

  // The person's input lifts the stop from Esc: a run held back by it goes on. Registered before the
  // commands below, so a typed /handoff-clear sees it already lifted.
  on('session.stop', async ($, e, next) => {
    stopped = true
    void trace($, '-', 'session-stop', true, { isTurnRunning: e.isTurnRunning, source: e.source, via: e.via }).catch(() => undefined)
    return next(e)
  })
  on('prompt.submit', async ($, e, next) => {
    const r = await next(e)
    if (r.drop === undefined && isPersonOrigin(e.origin)) {
      stopped = false
      void resumeDeferred($, 'prompt')
    }
    return r
  })
  on('command.run', async ($, e, next) => {
    const person = isPersonOrigin(e.origin)
    if (person) stopped = false
    const r = await next(e)
    if (person && !NO_RESUME.has(e.command)) void resumeDeferred($, 'command')
    return r
  })

  on('command.run', { command: 'handoff-clear' }, async $ => ({ text: await startFlow($, 'clear') }))
  on('command.run', { command: 'handoff-exit' }, async $ => ({ text: await startFlow($, 'exit') }))
  on('command.run', { command: 'handoff-autopilot' }, async ($, e) => ({ text: await statusReport($, e.args) }))

  on('command.run', { command: 'exit' }, async ($, e, next) => {
    if (!cfg.exitGuard || e.origin.kind !== 'composer') return next(e)
    const held = await exitDecision($)
    return held === undefined ? next(e) : { text: held }
  })

  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source !== 'clear') return result
    const verdict = await verifyClear($, result.additionalContext)
    if (!verdict) return result
    return {
      ...result,
      additionalContext: [...(result.additionalContext ?? []), ...verdict.extra],
      ...(verdict.title === undefined ? {} : { sessionTitle: verdict.title }),
    }
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const t0 = await $.clock.now()
    if (e.trigger === 'precompute') {
      // Claude Code prepares its summary ahead of time: the earliest signal. The note starts detached.
      const id = traceId(t0)
      const { context } = await $.session.usage()
      await trace($, id, 'precompute-start', true, {
        contextTokens: context.tokens,
        pointKnown: knownPoint !== undefined,
        threshold: knownPoint?.threshold,
        messages: e.messages.length,
        lastStep: steps.at(-1),
        pointMs: knownPoint?.ms,
        pointReadAt: knownPoint && new Date(knownPoint.readAt).toISOString(),
      })
      void preNote($, 'precompute')
      const r = await next(e)
      await trace($, id, 'precompute-done', r.skip === undefined, {
        ms: (await $.clock.now()) - t0,
        skip: r.skip,
        messages: r.messages?.length,
        tokensBefore: r.skip === undefined ? r.tokensBefore : undefined,
      })
      return r
    }
    const idle = e.trigger === 'auto' && (await isIdleNow($))
    // Backstop: a compaction no earlier trigger covered waits for the note. The idle one had its own try.
    if (e.trigger === 'auto' && !idle && cfg.preCompactWatch && knownThreshold() !== undefined) {
      const outcome = await backstop($, next.budget.remainingMs)
      await trace($, '-', 'backstop-wait', outcome === 'written' || outcome === 'already-noted', { outcome, ms: (await $.clock.now()) - t0, budgetMs: next.budget.ms })
    }
    const t1 = await $.clock.now()
    const result = await next(e)
    if (result.skip !== undefined) return result
    await afterCompact($, e.trigger, result, (await $.clock.now()) - t1, idle)
    return result
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') await resetConversation($, e.reason)
    return next(e)
  })

  // ---- the band above the prompt

  // Stacks above the other plugins' rows (next(e)) instead of replacing them.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const g = await read($, gaugeAtom)
    const snoozedBelow = await read($, snoozeAtom)
    const flow = await read($, flowAtom)
    const { basis, pct: measured, level, left } = measure(g)
    const pct = g?.percent ?? null
    const offer = !flow && (level === 'band' || level === 'urgent') && (measured ?? 0) >= snoozedBelow
    if (!flow && !offer && !cfg.alwaysOffer) return below
    const { Box, Text, Button } = $.ui.resolve(e)
    const stack = (own: RenderElement) => (
      <Box flexDirection="column">
        {own}
        {below}
      </Box>
    ) as RenderElement

    // Permanent, below the handoff point: one dim row, no snooze.
    // Letter hotkeys never fire from the composer, only once the band has the focus.
    if (!flow && !offer) {
      return stack(
        <Box>
          <Text dimColor>handoff{pct === null ? '' : ` · ctx ${pct}%`} </Text>
          <Button key="clear" label="& clear" hotkey="c" onPress={() => pressStart($, 'clear')} />
          <Text> </Text>
          <Button key="exit" label="& exit" hotkey="e" onPress={() => pressStart($, 'exit')} />
        </Box>
      )
    }

    if (flow?.deferred) {
      const d = flow.deferred
      return stack(
        <Box>
          <Text color="yellow">
            handoff: stopped after Esc · /{d.command} runs with your next message, or type /handoff-{flow.after} (gives up {clockText(d.since + DEFER_MAX_MS)}){' '}
          </Text>
          <Button key="cancel" label="Cancel" hotkey="x" onPress={() => endFlow($, flow.id, 'cancel', true, 'handoff run cancelled; nothing cleared.')} />
        </Box>
      )
    }
    if (flow?.phase === 'writing') {
      return stack(
        <Box>
          <Text dimColor>
            handoff: waiting for the note (turn {flow.turnsWaited + 1}/{MAX_WAIT_TURNS}
            {flow.deadlineAt === undefined ? '' : `, gives up ${clockText(flow.deadlineAt)}`}); /{flow.after} once it is on disk{' '}
          </Text>
          <Button key="cancel" label="Cancel" hotkey="x" onPress={() => endFlow($, flow.id, 'cancel', true, 'handoff run cancelled; nothing cleared.')} />
        </Box>
      )
    }
    if (flow?.phase === 'finishing') {
      return stack(
        <Text dimColor>
          handoff: {flow.note?.title} · saved · running /{flow.after}…
        </Text>
      )
    }

    return stack(
      <Box>
        <Text color={level === 'urgent' ? 'red' : 'yellow'}>
          Context {pct}%: {basis === 'point' && left !== undefined ? `${kTokens(left)} tokens from auto-compact` : `past the ${cfg.bandAt}% handoff point`}{' '}
        </Text>
        <Button key="clear" label="Handoff & clear" hotkey="c" variant="primary" onPress={() => pressStart($, 'clear')} />
        <Text> </Text>
        <Button key="exit" label="Handoff & exit" hotkey="e" onPress={() => pressStart($, 'exit')} />
        <Text> </Text>
        <Button key="snooze" label={`Snooze +${cfg.snoozeStep}%`} hotkey="s" onPress={() => snooze($, measured)} />
      </Box>
    )
  })
}
