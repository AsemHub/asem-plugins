import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, RenderElement, SessionCompacted, Timer } from 'claude-code'

import type { HandoffAfter, HandoffFlow, IdleState, PreCompactState, PreNoteKind } from '../types'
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
  isNewNote,
  isOpenNote,
  isSkillNote,
  kTokens,
  measureOf,
  preNoteAt,
  preNoteLead,
  preNoteSkip,
  noteBodyOf,
  pushStep,
  savedNotePath,
  statusText,
  traceId,
  traceRowsFor,
  wasLoaded,
} from './logic'
import type { CompactPoint, ForkKind, Gauge, IdleSetting, IdleSkip, Measure, PointRead, PointThresholds, PreNoteSkip, StepSample, Thresholds } from './logic'

type Engine = EngineInterface
/** What the `handoff` plugin answers. Its CONTRACT.md explains the fields; its folder and name rules stay there. */
type HandoffInfo = Awaited<ReturnType<Engine['handoff']['info']>>

/** The version of the `handoff` plugin's contract this code was written for. */
const CONTRACT = 1

const gaugeAtom = atom({ plugin: 'handoff-autopilot', key: 'gauge' } as const, null)
const snoozeAtom = atom({ plugin: 'handoff-autopilot', key: 'snoozedBelow' } as const, 0)
const flowAtom = atom({ plugin: 'handoff-autopilot', key: 'flow' } as const, null)
const savedAtom = atom({ plugin: 'handoff-autopilot', key: 'saved' } as const, null)
const idleAtom = atom({ plugin: 'handoff-autopilot', key: 'idle' } as const, null)
const preCompactAtom = atom({ plugin: 'handoff-autopilot', key: 'preCompact' } as const, null)

/** Main-loop turns to wait for the note before giving up (a press mid-turn spends one). */
const MAX_WAIT_TURNS = 3
/** How often a run past its note deadline looks again while a turn is still going. */
const DEADLINE_RECHECK_MS = 30_000
/** A turn may hold a run this long past its deadline: one that never reports its end must not hold it forever. */
const TURN_CEILING_MS = 60 * 60_000
/** Where a message comes from that a person may have written. The run's own skill command comes from `plugin`. */
const PERSON = new Set(['composer', 'bridge', 'sdk', 'slack-ping', 'channel', 'auto-continuation', 'unclassified'])
const EXIT_REARM_MS = 60_000
/** What the compaction hook keeps of its own time budget when it waits on a fork another hook started. */
const BUDGET_MARGIN_MS = 3_000
/** Trace rows kept. Every session shares them (each row carries its `sid`), so there is room for several. */
const TRACE_KEEP = 400

type PendingClear = { id: string; path: string; title: string; loadedText: string }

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
  /** Bound on the request for one automatic note; a compaction waits at most this long for each. */
  noteTimeoutMs: number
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
  noteTimeoutMs: num(o.preNoteTimeoutSec, 60) * 1_000,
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
/** Makes each run's id its own, also within one millisecond. */
let runCount = 0
/** The deadline of the run in progress. */
let noteTimer: Timer | null = null
/** The id of the main turn that runs: nothing is cleared meanwhile, and a run's deadline waits for the turn's end. */
let runningTurn: string | undefined
/** When the last main turn began: a note saved since then covers it. */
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
/** The approach in which the handoff plugin gave no usable answer: the early triggers do not ask again. */
let noHandoffIn: number | undefined
/** The /clear this plugin queued, until the new conversation has it. The module lives on through a /clear. */
let pendingClear: PendingClear | null = null

// Claude Code shows the plugin's name with every toast, status text and command answer: the texts here leave it out.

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

// ---- the notes this session saved, seen as the skill's Bash call or saved by this plugin

const readNote = ($: Engine, path: string): Promise<string> => $.fs.read(path).catch(() => '')

/** Does an open note that this session saved since `since` cover the work? Another session's does not. */
async function hasOwnNote($: Engine, since: number): Promise<boolean> {
  const saved = await read($, savedAtom)
  return saved !== null && saved.at >= since && isOpenNote(frontMatterOf(await readNote($, saved.path)))
}

async function rememberNote($: Engine, path: string) {
  const at = await $.clock.now()
  await update($, savedAtom, () => ({ path, at }))
}

// ---- the run: the skill saves a note -> the note is checked -> /clear, or /rename + /exit.
// The run in `flowAtom` is the only permission to clear or leave. Cancel, Esc, a new turn, a reload and
// the person's own /clear all take it away, and it is checked again right before each command.

function cancelNoteDeadline() {
  noteTimer?.cancel()
  noteTimer = null
}

async function armNoteDeadline($: Engine, flow: HandoffFlow) {
  cancelNoteDeadline()
  const wait = Math.max(0, flow.deadlineAt - (await $.clock.now()))
  noteTimer = $.clock.after(wait, () => void noteDeadline($, flow.id))
}

/** Changes the run and answers it, but only while it is still this one and in this phase. */
async function changeFlow($: Engine, id: string, phase: HandoffFlow['phase'], change: Partial<HandoffFlow>): Promise<HandoffFlow | undefined> {
  const changed: { flow?: HandoffFlow } = {}
  await update($, flowAtom, cur => {
    changed.flow = cur?.id === id && cur.phase === phase ? { ...cur, ...change } : undefined
    return changed.flow ?? cur
  })
  return changed.flow
}

/** Ends the run, if it is still this one, and says why and where its note is. */
async function endFlow($: Engine, id: string, stage: string, why: string) {
  const ended: { flow?: HandoffFlow } = {}
  await update($, flowAtom, cur => {
    ended.flow = cur?.id === id ? cur : undefined
    return ended.flow ? null : cur
  })
  if (!ended.flow) return
  const { after, path } = ended.flow
  cancelNoteDeadline()
  pendingClear = null
  await trace($, id, stage, stage === 'cancel', { why, path })
  const hasNote = path !== undefined && (await readNote($, path)) !== ''
  $.ui.toast(`${why.charAt(0).toUpperCase()}${why.slice(1)}. Nothing was cleared.${!hasNote ? '' : ` The note is saved at ${path}; type /${after} yourself to go on.`}`, { timeoutMs: 8_000 })
  await refreshStatus($)
}

/** Ends whatever run there is. */
async function endAnyFlow($: Engine, stage: string, why: string) {
  const flow = await read($, flowAtom)
  if (flow) await endFlow($, flow.id, stage, why)
}

/** The title of a note the skill wrote and nobody finished since; undefined when it is not one. */
async function skillNoteTitle($: Engine, path: string): Promise<string | undefined> {
  const text = await readNote($, path)
  return isSkillNote(frontMatterOf(text)) ? (headingOf(text) ?? path.replace(/^.*[\\/]|\.md$/g, '')) : undefined
}

/** Can Claude Code run a command at once? Not during a turn, a background agent or an open dialog. */
async function isIdle($: Engine): Promise<boolean> {
  if (runningTurn !== undefined) return false
  const info = await $.session.info().catch(() => undefined)
  return (info?.state?.status ?? 'idle') === 'idle'
}

/** The last check before a command that ends the conversation or leaves it: the run is still on, its note still open, no turn running. */
async function mayFinish($: Engine, flow: HandoffFlow): Promise<boolean> {
  const title = flow.path === undefined ? undefined : await skillNoteTitle($, flow.path)
  if (title === undefined) await endFlow($, flow.id, 'recheck', 'the note is no longer an open note')
  // Reading took time: only what is true now counts, and nothing is awaited between this and the command.
  const isOn = (await read($, flowAtom))?.id === flow.id
  if (isOn && runningTurn === undefined) return true
  await endFlow($, flow.id, 'recheck', 'a new turn began first')
  return false
}

/**
 * Runs a slash command of the run, unless the run ended. Outside the current dispatch, because a hook the
 * turn waits on may not. A command Claude Code has queued cannot be taken back, nor do a plugin's own
 * hooks hear it, so it is handed over only when it can run at once. Until then *Cancel* works, and the deadline ends the run.
 */
function runCommand($: Engine, id: string, command: string, args?: string): Promise<void> {
  /** Answers whether to look again later. */
  const attempt = async (): Promise<boolean> => {
    const idle = await isIdle($)
    const flow = await read($, flowAtom)
    if (flow?.id !== id) return false
    if (!idle) return true
    const isLast = flow.phase === 'finishing'
    if (isLast && !(await mayFinish($, flow))) return false
    try {
      await $.command.run(args === undefined ? { command } : { command, args })
      await trace($, id, `ran:/${command}`, true, { args })
    } catch (err) {
      await trace($, id, `ran:/${command}`, false, { args, error: String(err) })
      // A name for the session is a nicety: leave without it.
      const why = isLast ? `/${command} could not run` : `/${command} could not run (after Esc, Claude Code lets no plugin run a command until you send something); type /handoff-${flow.after} to try again`
      if (command !== 'rename') await endFlow($, id, 'run', why)
    }
    return false
  }
  return new Promise(resolve => {
    const later = (ms: number) => void $.clock.after(ms, () => void attempt().then(again => (again ? later(500) : resolve()), () => resolve()))
    later(50)
  })
}

async function startFlow($: Engine, after: HandoffAfter): Promise<string> {
  if (await read($, flowAtom)) return 'A handoff run is already in progress.'
  const asked = await askHandoff($)
  const now = await $.clock.now()
  const id = `${traceId(now)}-${++runCount}`
  if ('why' in asked) {
    await trace($, id, 'start', false, { why: asked.why })
    return `No handoff, and nothing was cleared: ${asked.why}. /plugin shows whether it is installed and enabled.`
  }
  const { command, loadedText } = asked.info
  const cmd = command.replace(/^\//, '')
  const flow: HandoffFlow = { id, after, phase: 'writing', loadedText, turnsWaited: 0, deadlineAt: now + cfg.noteWaitMs }
  // Two quick presses can both get here: only the first starts a run.
  let isMine = false
  await update($, flowAtom, cur => {
    isMine = cur === null
    return cur ?? flow
  })
  if (!isMine) return 'A handoff run is already in progress.'
  await armNoteDeadline($, flow)
  await trace($, id, 'start', true, { after, cmd })
  $.ui.status('writing the handoff note…')
  // A pre-compact fork already out finishes first: two notes are not written at once.
  void Promise.resolve(preNoteRun).then(() => runCommand($, id, cmd))
  return `Writing the handoff note via /${cmd}; /${after} follows once the note is verified on disk.`
}

/** A button press has nowhere to show the answer, so it goes to a toast. */
async function pressStart($: Engine, after: HandoffAfter) {
  $.ui.toast(await startFlow($, after), { timeoutMs: 8_000 })
}

/** The note is on disk: clear, or name the session after the note (easy to find with `claude --resume`) and leave. */
async function finish($: Engine, id: string, title: string) {
  const flow = await changeFlow($, id, 'writing', { phase: 'finishing', deadlineAt: (await $.clock.now()) + cfg.noteWaitMs })
  if (flow?.path === undefined) return
  // One that began before this change of phase did not see a run to end.
  if (runningTurn !== undefined) return endFlow($, id, 'new-turn', 'a new turn began first')
  await armNoteDeadline($, flow)
  $.ui.status(`${title} · note saved · ${flow.after}…`)
  if (flow.after === 'exit') await runCommand($, id, 'rename', title)
  else pendingClear = { id, path: flow.path, title, loadedText: flow.loadedText }
  await runCommand($, id, flow.after)
}

/** A main turn ended: go on with the note the skill saved, or wait for another turn. */
async function advanceFlow($: Engine, isAborted: boolean) {
  const flow = await read($, flowAtom)
  if (flow?.phase !== 'writing') return
  const { id, path } = flow
  if (isAborted) return endFlow($, id, 'aborted', 'the turn was interrupted')
  const title = path === undefined ? undefined : await skillNoteTitle($, path)
  if (title !== undefined) {
    await trace($, id, 'note-found', true, { path })
    // Detached: /clear and /exit run once the session is idle, which it is not while this turn.complete hook waits.
    void finish($, id, title)
    return
  }
  const turnsWaited = flow.turnsWaited + 1
  await trace($, id, 'await-note', turnsWaited < MAX_WAIT_TURNS, { waited: turnsWaited, path })
  if (turnsWaited >= MAX_WAIT_TURNS) return endFlow($, id, 'await-note', `the skill saved no note in ${turnsWaited} turns`)
  const waiting = await changeFlow($, id, 'writing', { turnsWaited, deadlineAt: (await $.clock.now()) + cfg.noteWaitMs })
  if (waiting) await armNoteDeadline($, waiting)
}

/** The deadline passed: the run ends, or waits on for the end of a running turn. */
async function noteDeadline($: Engine, id: string) {
  noteTimer = null
  const flow = await read($, flowAtom)
  if (flow?.id !== id) return
  if (flow.phase === 'writing' && runningTurn !== undefined && (await $.clock.now()) - flow.deadlineAt < TURN_CEILING_MS) {
    noteTimer = $.clock.after(DEADLINE_RECHECK_MS, () => void noteDeadline($, id))
    return
  }
  await endFlow($, id, 'note-deadline', flow.phase === 'writing' ? 'the skill saved no note in time' : `/${flow.after} did not run in time`)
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
    `run: ${flow ? `${flow.id} ${flow.after} ${flow.phase}${flow.path === undefined ? '' : ` ${flow.path}`}` : 'none'}`,
    ...(idle === undefined ? [] : [idle]),
    await preCompactReport($),
    'why' in asked ? `notes: none can be written; ${asked.why}` : `notes: ${asked.info.folders.join(', ')}`,
    all ? 'recent trace (every session):' : 'recent trace (this session; /handoff-autopilot all for every session):',
    ...recent.map(r => `  ${JSON.stringify(r)}`),
  ].join('\n')
}

/** A typed /exit past the warning level is held once, unless this session saved a note that is still open. */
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
  // Without the handoff plugin there is no note to offer, so nothing is held.
  if ((await hasOwnNote($, 0)) || 'why' in (await askHandoff($))) return undefined
  exitArmedAt = now
  await trace($, '-', 'exit-guard', true, { decision: 'held', percent: pct })
  return `Context is at ${pct}% and this session has no open handoff note. /handoff-exit saves one and leaves; /exit again within 60s quits anyway.`
}

/** After our /clear: did the new conversation get the note? Says what to add to its context, and its title. */
async function verifyClear($: Engine, contexts: readonly string[] | undefined) {
  const pending = pendingClear
  if (!pending) return undefined
  pendingClear = null
  const { path, title } = pending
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
    turnRunning: runningTurn !== undefined,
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
    const boundMs = Math.max(0, Math.min(cfg.noteTimeoutMs, remainingMs - BUDGET_MARGIN_MS))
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
  // An open note this session saved (the skill's or an automatic one) since the turn that made the last request began
  // already covers this stretch: mid-turn that is the running turn, else the last one.
  const lastTurn = runningTurn !== undefined ? mainTurnStartedAt : (await readIdle($))?.turnStartedAt
  const since = Math.max(s.epochStartedAt, lastTurn ?? 0)
  let skip = preNoteSkip(s, kind, { watch: cfg.preCompactWatch, threshold, flowActive })
  if (!skip && (await hasOwnNote($, since))) skip = 'already-handed-off'
  if (!skip && noHandoffIn === s.epoch && kind !== 'backstop') skip = 'no-handoff'
  const asked = skip ? undefined : await askHandoff($)
  const info = asked && 'info' in asked ? asked.info : undefined
  if (asked && !info) {
    skip = 'no-handoff'
    noHandoffIn = s.epoch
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
  if (!flowActive) $.ui.status('writing a handoff note before auto-compact…')
  // A request cut short, by its time limit or by Esc, counts as a failed try: it has cost a request.
  const r = await writeForkNote($, 'precompact', id, now, info).catch((err: unknown): ForkOutcome => ({ ok: false, why: 'fork', reason: String(err) }))
  // A failed fork leaves the approach un-noted, so a later trigger (the backstop) can try again.
  await update($, preCompactAtom, cur => {
    const base = cur ?? s
    const rest = { ...base, inFlight: undefined }
    if (base.epoch !== epoch) return rest
    if (r.ok) return { ...rest, notedEpoch: epoch }
    return { ...rest, failures: base.failures + 1 }
  })
  await trace($, id, 'precompact-done', r.ok, { kind, epoch, ms: (await $.clock.now()) - now, ...(r.ok ? { path: r.path } : { why: r.why, reason: r.reason }) })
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
  if (!cfg.idleWatch || runningTurn !== undefined) return false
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
  await update($, savedAtom, () => null)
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
  // A note saved since this stretch's turn began (a /handoff the person ran, then walked away) already
  // covers it; a newer automatic note would take its place in the next session.
  const asked = await askHandoff($)
  const info = 'info' in asked ? asked.info : undefined
  const handedOff = state ? await hasOwnNote($, state.turnStartedAt) : false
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
 * The one request behind an automatic note. $.model.fork takes no timeout, and one that a timer started has no
 * turn whose end would stop it, so a timer aborts it. That reads `aborted`, as Esc's abort does: say `timeout` instead.
 */
async function forkWithLimit($: Engine, prompt: string) {
  const stop = new AbortController()
  let isTimedOut = false
  const timer = $.clock.after(cfg.noteTimeoutMs, () => {
    isTimedOut = true
    stop.abort()
  })
  try {
    const r = await $.model.fork({ prompt }, { signal: stop.signal })
    return r.isAnswered || !isTimedOut ? r : { ...r, reason: 'timeout' as const }
  } finally {
    timer.cancel()
  }
}

/**
 * One writer for both fork notes: fork the transcript, check that the reply is a note, have the
 * handoff plugin save it, then toast and notify. Traced as `<kind>-fork`, `<kind>-parse`, `<kind>-save`.
 */
async function writeForkNote($: Engine, kind: ForkKind, id: string, now: number, info: HandoffInfo): Promise<ForkOutcome> {
  const label = FORK_LABEL[kind]
  const r = await forkWithLimit($, forkPrompt(kind, info))
  const ms = (await $.clock.now()) - now
  if (!r.isAnswered) {
    await trace($, id, `${kind}-fork`, false, { ms, reason: r.reason })
    $.ui.toast(`${label} note not written: the model request ended with ${r.reason}.`, { timeoutMs: 8_000 })
    return { ok: false, why: 'fork', reason: r.reason }
  }
  const u = r.usage
  // Tokens read from the cache against tokens written to it: was the prompt cache still warm?
  await trace($, id, `${kind}-fork`, true, { ms, usage: u, warm: u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens })
  const body = noteBodyOf(r.text, info.template)
  if (!body) {
    await trace($, id, `${kind}-parse`, false, { bytes: r.text.length, head: r.text.slice(0, 120) })
    $.ui.toast(`${label} note not written: the model did not return a note.`, { timeoutMs: 8_000 })
    return { ok: false, why: 'parse' }
  }
  const saved = await $.handoff.save({ body, slug: headingOf(body) ?? kind }).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  if ('error' in saved) {
    await trace($, id, `${kind}-save`, false, saved)
    $.ui.toast(`${label} note could not be saved: ${saved.error}`, { timeoutMs: 10_000 })
    return { ok: false, why: 'save', reason: saved.error }
  }
  const { path } = saved
  await rememberNote($, path)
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
    // A reload drops the module's timers: the idle note is armed again, and a run ends.
    await armIdle($)
    await endAnyFlow($, 'reload', 'the plugin was reloaded')
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // Subagents' turns start here too, and would never clear this: their turn.complete returns early.
    if (e.agentId === undefined) {
      runningTurn = e.turnId
      mainTurnStartedAt = await $.clock.now()
      // Where the hook after a /clear is skipped, nobody took the record: the new conversation has begun without it.
      pendingClear = null
      const flow = await read($, flowAtom)
      if (flow?.phase === 'finishing') await endFlow($, flow.id, 'new-turn', 'a new turn began first')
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
    // The next turn may have begun already.
    if (runningTurn === e.turnId) runningTurn = undefined
    // First, so that no failure below strands the run.
    await advanceFlow($, e.isAborted)
    await gauge($)
    await recordTurn($, e.durationMs)
    await armIdle($)
    await readCompactPoint($, 'turn')
    if (!e.isAborted) await checkPreNoteGate($, (await $.session.usage()).context.tokens)
    return done
  })

  // The skill's own save says which note is this session's, and this run's if one was waiting when it began.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const flow = await read($, flowAtom)
    const since = await $.clock.now()
    const r = await next(e)
    if (r.deny !== undefined || r.isError || r.result?.interrupted) return r
    const path = savedNotePath(e.command, String(r.result?.stdout ?? ''))
    if (path === undefined) return r
    const asked = await askHandoff($)
    if ('why' in asked || !isNewNote(path, asked.info.folders, since)) return r
    await rememberNote($, path)
    if (flow) await changeFlow($, flow.id, 'writing', { path })
    return r
  })

  on('session.stop', async ($, e, next) => {
    await endAnyFlow($, 'stopped', 'stopped')
    return next(e)
  })

  // Heard at Enter, also when it only joins the running turn. The note cannot tell of it, so the person decides.
  on('prompt.submit', async ($, e, next) => {
    if (PERSON.has(e.origin.kind)) await endAnyFlow($, 'message', 'you sent a message')
    return next(e)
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

    if (flow) {
      const state = flow.phase === 'writing' ? `waiting for the note (turn ${flow.turnsWaited + 1}/${MAX_WAIT_TURNS}); /${flow.after} once it is on disk` : `note saved · running /${flow.after}…`
      return stack(
        <Box>
          <Text dimColor>handoff: {state} </Text>
          <Button key="cancel" label="Cancel" hotkey="x" onPress={() => endFlow($, flow.id, 'cancel', 'cancelled')} />
        </Box>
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
