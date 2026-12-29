import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement, SessionContextBreakdown } from 'claude-code'

import { hasShrunk, IDLE_SETTING_PATH, measureOf, preNoteAt, preNoteLead, preNoteSkip, statusText } from '../hooks/logic'
import { answerHandoff, FOLDER, INFO, noteText, withHandoff } from './fake-handoff'
import type { Saved } from './fake-handoff'

// A handoff note before Claude Code compacts a nearly full conversation, once per approach to that point.

const HOME = '/home/t'
const CWD = '/home/t/repos/proj'

const breakdown = (threshold: number | undefined, rawMaxTokens = 400_000): SessionContextBreakdown =>
  ({
    autoCompactThreshold: threshold,
    rawMaxTokens,
    autocompactSource: 'settings',
    isAutoCompactEnabled: threshold !== undefined,
  }) as unknown as SessionContextBreakdown

const MIN = 60_000
const NOTE = `# Demo work\n\n${'## Section\nnone\n\n'.repeat(60)}`
const ANSWER = { isAnswered: true as const, text: NOTE, usage: { input_tokens: 60, output_tokens: 900, cache_read_input_tokens: 320_000, cache_creation_input_tokens: 0 } }
type ForkReply =
  | typeof ANSWER
  | { isAnswered: false; reason: 'api-error'; status: number; error: 'overloaded'; usage: typeof ANSWER.usage }
  | { isAnswered: false; reason: 'aborted'; usage: typeof ANSWER.usage }
const API_ERROR: ForkReply = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }

const ABORTED: ForkReply = { isAnswered: false, reason: 'aborted', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }

/**
 * The engine beneath: the auto-compact point, a context size, model steps, a fork that answers (or is
 * held, or fails), a recording file system, the handoff skill, and a session that compacts.
 */
function world(on: On, opts: { threshold?: number | null; tokens?: number; isIdleSettingMissing?: boolean; info?: () => object; isSaveRefused?: boolean } = {}) {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME })
  let tokens = opts.tokens ?? 100_000
  const threshold = opts.threshold === null ? undefined : (opts.threshold ?? 367_000)
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  files.set(`${HOME}/.claude.json`, JSON.stringify(opts.isIdleSettingMissing ? {} : { [IDLE_SETTING_PATH[0]]: { [IDLE_SETTING_PATH[1]]: { mode: 'compact' } } }))
  /** What happened, in order: `fork`, `fork-done`, `compact:<trigger>`, `ran:<command>`. */
  const events: string[] = []
  const replies: ForkReply[] = []
  let hold: Promise<void> | undefined
  let release: () => void = () => undefined
  const toasts: string[] = []
  on('session.id', () => ({ value: 'sid-pre' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', ($, e) => {
    const context = { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }
    return { value: { startedAt: 0, context: e.breakdown ? { ...context, breakdown: breakdown(threshold) } : context, rateLimits: [] } }
  })
  on('session.root', () => ({ value: CWD }))
  on('session.cwd', () => ({ value: CWD }))
  const saved: Saved[] = []
  const asked = answerHandoff(on, {
    info: opts.info,
    save: input => {
      if (opts.isSaveRefused) throw new Error('cannot write')
      saved.push(input)
      const path = `${FOLDER}/20260102-0304${String(saved.length).padStart(2, '0')}-auto.md`
      files.set(path, noteText({ writtenBy: 'auto', body: input.body }))
      mtimes.set(path, clock.now())
      return path
    },
  })
  on('fs.read', ($, e) => (files.has(e.path) ? { value: files.get(e.path) ?? '' } : { deny: `ENOENT ${e.path}` }))
  on('fs.list', ($, e) => {
    const prefix = `${e.path}/`
    const names = new Set<string>()
    for (const p of files.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0] ?? '')
    return {
      value: [...names].map(name => ({
        name,
        kind: files.has(`${prefix}${name}`) ? ('file' as const) : ('dir' as const),
        isLink: false,
        size: files.get(`${prefix}${name}`)?.length ?? 0,
        mtimeMs: mtimes.get(`${prefix}${name}`) ?? 0,
      })),
    }
  })
  on('model.fork', async ($, e, next) => {
    events.push('fork')
    // The engine answers `aborted` when the caller's signal aborts (Esc, or the plugin's own timer).
    const cut = new Promise<'cut'>(r => (next.signal.aborted ? r('cut') : next.signal.addEventListener('abort', () => r('cut'))))
    if (hold && (await Promise.race([hold, cut])) === 'cut') {
      events.push('fork-aborted')
      return { value: ABORTED }
    }
    events.push('fork-done')
    return { value: replies.shift() ?? ANSWER }
  })
  on('command.list', () => ({ value: [{ name: 'handoff:handoff', description: 'handoff', source: 'plugin' as const }] }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.run', ($, e) => {
    events.push(`ran:${e.command}`)
    return { text: `ran ${e.command}` }
  })
  on('prompt.suggest', () => ({ isShown: true }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'tool_use' as const,
      usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' },
    }
  })
  on('session.compact', ($, e) => {
    events.push(`compact:${e.trigger}`)
    return { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }], tokensBefore: tokens, ...(e.trigger === 'precompute' ? {} : { tokensAfter: 50_000 }) }
  })
  const statuses: (string | undefined)[] = []
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', () => ({ value: { isSent: false, reason: 'no-channel' } }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return h(Box, null) as RenderElement
  })
  const notes = () => [...files.keys()].filter(p => p.startsWith(`${FOLDER}/`))
  return {
    clock,
    saved,
    asked,
    events,
    toasts,
    statuses,
    notes,
    forks: () => events.filter(x => x === 'fork').length,
    setTokens: (n: number) => void (tokens = n),
    /** The next fork replies, in order; past them the fork answers with a note. */
    reply: (...r: ForkReply[]) => void replies.push(...r),
    /** Holds every fork until `release()`. */
    holdForks: () => {
      hold = new Promise<void>(r => (release = r))
    },
    release: () => {
      hold = undefined
      release()
    },
    /** A note the handoff skill wrote, at the clock's now. */
    handoff: (name: string, o?: Parameters<typeof noteText>[0]) => {
      files.set(`${FOLDER}/${name}`, noteText(o))
      mtimes.set(`${FOLDER}/${name}`, clock.now())
    },
  }
}

const START = { cwd: CWD, surface: 'terminal' as const, isInteractive: true }
const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 120 } }
const M = { role: 'user' as const, text: 'turn', toolUses: [] }

type Row = Record<string, unknown> & { stage: string }
async function report($: Engine): Promise<string> {
  return (await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })).text ?? ''
}
async function rows($: Engine): Promise<Row[]> {
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  return (report.text ?? '')
    .split('\n')
    .filter(l => l.startsWith('  {'))
    .map(l => JSON.parse(l) as Row)
}

test('every main compaction and every /clear starts a new approach', withHandoff(), async ($, on) => {
  world(on)
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  await $.session.compact({ trigger: 'manual', messages: [M, M] })
  await $.session.end({ reason: 'clear', sessionId: 'sid-pre', resume: { id: 'sid-pre' } })
  const epochs = (await rows($)).filter(r => r.stage === 'precompact-epoch')
  expect(epochs.map(r => [r.epoch, r.why])).toEqual([
    [1, 'compacted:auto'],
    [2, 'compacted:manual'],
    [3, 'clear'],
  ])
  // A subagent's compaction is not the main context's.
  await $.session.compact({ trigger: 'auto', messages: [M, M], agentId: 'a1' })
  expect((await rows($)).filter(r => r.stage === 'precompact-epoch')).toHaveLength(3)
})

let turnNo = 0
/** One main request answered over `tokens`: the step hook runs, as it does mid-turn. */
async function step($: Engine, w: { setTokens: (n: number) => void }, tokens: number, turnId = 't') {
  w.setTokens(tokens)
  const s = $.turn.step({ turnId, index: turnNo++, model: 'claude-opus-5-5', messageCount: 2 + turnNo })
  for await (const _ of s) void _
  return s.result
}
/** A session whose approach starts at 100k, before the work grows. */
async function begin($: Engine, w: { setTokens: (n: number) => void }) {
  await $.session.start(START)
  await step($, w, 100_000)
}
const completeTurn = ($: Engine, turnId = 't') => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
/** Let detached work (the fork, its write and read-back) settle. */
const settle = async ($: Engine) => {
  for (let i = 0; i < 6; i++) await report($)
}

const BAND = {
  plugin: 'handoff-autopilot',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const LEVELS = { warnAt: 30, bandAt: 38, urgentAt: 50, warnAtPctOfCompact: 70, bandAtPctOfCompact: 80, urgentAtPctOfCompact: 92 }

describe('levels relative to the compact point', () => {
  test('with the point at 367k: 250k quiet, 260k warn, 295k band, 340k urgent; no point falls back to window %', () => {
    const at = (tokens: number, threshold?: number) => measureOf({ tokens, percent: Math.round(tokens / 10_000), ...(threshold === undefined ? {} : { threshold }) }, LEVELS)
    expect([250_000, 260_000, 295_000, 340_000].map(t => at(t, 367_000).level)).toEqual(['quiet', 'warn', 'band', 'urgent'])
    expect(at(302_000, 367_000)).toMatchObject({ basis: 'point', pct: 82, left: 65_000 })
    // The same tokens by the 1M window's %: the band comes only past the compact point.
    expect([270_000, 302_000, 340_000, 390_000].map(t => at(t).level)).toEqual(['quiet', 'warn', 'warn', 'band'])
    expect(measureOf(null, LEVELS).level).toBe('none')
    expect(statusText({ tokens: 302_000, percent: 30, threshold: 367_000 }, at(302_000, 367_000))).toBe('ctx 30% · compacts at 367k (65k left) · handoff ready')
    expect(statusText({ tokens: 302_000, percent: 30 }, at(302_000))).toBe('ctx 30% · handoff soon')
  })
})

test('past 80% of the point the band offers a handoff and says how far auto-compact is', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await completeTurn($)
  const quiet = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await quiet.find({ key: 'snooze' })).toBeUndefined()
  await quiet.unmount()
  await step($, w, 302_000)
  await completeTurn($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'snooze' })).toBeDefined()
    expect(await ui.find({ text: /65k tokens from auto-compact/ })).toBeDefined()
    await ui.unmount()
  }
  expect(w.statuses.filter(x => x !== undefined && x.startsWith('ctx')).at(-1)).toMatch(/^ctx 30% · compacts at 367k \(65k left\) · handoff ready$/)
  expect(await report($)).toContain('context: 30% of the window, 82% of the compact point (band)')
})

test('auto-compact off: the levels fall back to the window %', withHandoff(), async ($, on) => {
  const w = world(on, { threshold: null })
  await begin($, w)
  await step($, w, 390_000)
  await completeTurn($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ text: /past the 38% handoff point/ })).toBeDefined()
  await ui.unmount()
  expect(await report($)).toContain('context: 39% (band) · warn 30% · band 38% · urgent 50% of the window (no known compact point)')
})

describe('pre-compact logic', () => {
  test('the gate sits the lead below the point, clamped to half the room above where the approach started', () => {
    expect(preNoteAt(367_000, 45_000)).toBe(322_000)
    expect(preNoteAt(367_000, 45_000, 60_000)).toBe(322_000)
    // A 100k window, point 67k over a 54k start: half the 13k room, not the 45k lead.
    expect(preNoteLead(67_000, 45_000, 54_000)).toBe(6_500)
    expect(preNoteAt(67_000, 45_000, 54_000)).toBe(60_500)
    expect(preNoteLead(67_000, 45_000, 80_000)).toBe(0)
  })
  test('gate decisions, in order', () => {
    const s = { epoch: 1, epochStartedAt: 0, failures: 0 }
    const o = { watch: true, threshold: 367_000, flowActive: false }
    expect(preNoteSkip(s, 'tokens', o)).toBeUndefined()
    expect(preNoteSkip(s, 'tokens', { ...o, watch: false })).toBe('off')
    expect(preNoteSkip(s, 'tokens', { ...o, threshold: undefined })).toBe('no-point')
    expect(preNoteSkip({ ...s, notedEpoch: 1 }, 'precompute', o)).toBe('already-noted')
    expect(preNoteSkip({ ...s, notedEpoch: 0 }, 'precompute', o)).toBeUndefined()
    expect(preNoteSkip({ ...s, failures: 2 }, 'tokens', o)).toBe('gave-up')
    expect(preNoteSkip({ ...s, failures: 2 }, 'backstop', o)).toBeUndefined()
    expect(preNoteSkip({ ...s, failures: 3 }, 'backstop', o)).toBe('gave-up')
    expect(preNoteSkip(s, 'tokens', { ...o, flowActive: true })).toBe('handoff-running')
  })
  test('a context that lost half of its growth was compacted', () => {
    expect(hasShrunk(50_000, 330_000, 100_000)).toBe(true)
    expect(hasShrunk(300_000, 330_000, 100_000)).toBe(false)
    expect(hasShrunk(50_000, undefined, 100_000)).toBe(false)
    expect(hasShrunk(100_000, 100_000, 100_000)).toBe(false)
  })
})

test('precompute starts one note, detached; a second precompute in the approach writes nothing', withHandoff(), async ($, on) => {
  const w = world(on, { tokens: 315_000 })
  await begin($, w)
  await step($, w, 315_000)
  w.holdForks()
  const r = await $.session.compact({ trigger: 'precompute', messages: [M, M, M] })
  expect(r.skip).toBeUndefined()
  await settle($)
  // Precompute ran and returned while the fork it started is still held.
  expect(w.events).toEqual(['compact:precompute', 'fork'])
  w.release()
  await settle($)
  expect(w.notes()).toHaveLength(1)
  expect(w.saved).toEqual([{ body: NOTE.trim(), slug: 'Demo work' }])
  expect(w.toasts.at(-1)).toContain('Pre-compact handoff note saved')
  const done = (await rows($)).find(x => x.stage === 'precompact-done')
  expect(done).toMatchObject({ ok: true, kind: 'precompute', epoch: 0 })
  await $.session.compact({ trigger: 'precompute', messages: [M, M, M] })
  await settle($)
  expect(w.forks()).toBe(1)
  expect((await rows($)).find(x => x.stage === 'precompact-gate')).toMatchObject({ kind: 'precompute', decision: 'skip', why: 'already-noted' })
})

test('the token gate fires mid-turn once the context passes the point minus the lead, and only once', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 300_000)
  await settle($)
  expect(w.forks()).toBe(0)
  await step($, w, 325_000)
  await settle($)
  expect(w.forks()).toBe(1)
  expect(w.notes()).toHaveLength(1)
  expect((await rows($)).find(x => x.stage === 'precompact-fire')).toMatchObject({ kind: 'tokens', contextTokens: 325_000, threshold: 367_000, gateAt: 322_000 })
  await step($, w, 335_000)
  await step($, w, 350_000)
  await completeTurn($)
  await settle($)
  expect(w.forks()).toBe(1)
  expect(await report($)).toContain('pre-compact note: approach 0 · note written · gate at 322000 tokens (lead 45000)')
})

test('with no earlier trigger, the auto compaction waits for the note: fork, then compaction', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 300_000)
  // One step jumps past the gate and the point together, straight into the compaction.
  w.setTokens(368_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.events).toEqual(['fork', 'fork-done', 'compact:auto'])
  expect(w.notes()).toHaveLength(1)
  const got = await rows($)
  expect(got.find(x => x.stage === 'backstop-wait')).toMatchObject({ ok: true, outcome: 'written' })
  expect(got.find(x => x.stage === 'compacted')).toMatchObject({ trigger: 'auto', idle: false, noteWritten: true })
})

test('the backstop joins a fork already out instead of starting a second', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 300_000)
  w.holdForks()
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(1)
  w.setTokens(368_000)
  const compacting = $.session.compact({ trigger: 'auto', messages: [M, M] })
  await settle($)
  // Held: the compaction waits for the fork the gate started.
  expect(w.events).toEqual(['fork'])
  w.release()
  await compacting
  expect(w.events).toEqual(['fork', 'fork-done', 'compact:auto'])
  expect((await rows($)).find(x => x.stage === 'precompact-gate')).toMatchObject({ kind: 'backstop', decision: 'join' })
})

test('a failed fork does not mark the approach: the gate retries, gives up after two, the backstop tries once more', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  w.reply(API_ERROR, API_ERROR, API_ERROR)
  await step($, w, 325_000)
  await settle($)
  expect(w.forks()).toBe(1)
  expect(w.notes()).toHaveLength(0)
  await step($, w, 330_000)
  await settle($)
  await step($, w, 335_000)
  await settle($)
  // Two failures: the early triggers stop trying (no fork every step).
  expect(w.forks()).toBe(2)
  w.setTokens(368_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.forks()).toBe(3)
  expect((await rows($)).find(x => x.stage === 'backstop-wait')).toMatchObject({ ok: false, outcome: 'failed' })
  // The backstop's failure never blocks the compaction.
  expect(w.events.at(-1)).toBe('compact:auto')

  // In a new approach (it starts near 50k after the compaction) a fork that fails once is retried by the backstop, which writes.
  w.reply(API_ERROR)
  await step($, w, 60_000)
  await step($, w, 330_000)
  await settle($)
  w.setTokens(368_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.notes()).toHaveLength(1)
})

test('after a compaction, and after /clear, a new approach writes its own note', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(1)
  await w.clock.advance(5 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  await w.clock.advance(1_000)
  await step($, w, 60_000)
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(2)
  await w.clock.advance(5 * MIN)
  await $.session.end({ reason: 'clear', sessionId: 'sid-pre', resume: { id: 'sid-pre' } })
  await w.clock.advance(1_000)
  await step($, w, 20_000)
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(3)
})

test('a /handoff note written in this turn covers it: no fork', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await $.turn.start({ text: 'save state', turnId: 't1' })
  await w.clock.advance(1_000)
  w.handoff('20260102-030500-real-work.md')
  await step($, w, 330_000, 't1')
  await settle($)
  expect(w.forks()).toBe(0)
  expect((await rows($)).find(x => x.stage === 'precompact-gate')).toMatchObject({ decision: 'skip', why: 'already-handed-off' })
  // A note from an earlier turn does not cover the next turn's work.
  await completeTurn($, 't1')
  await w.clock.advance(10_000)
  await $.turn.start({ text: 'more work', turnId: 't2' })
  await step($, w, 335_000, 't2')
  await settle($)
  expect(w.forks()).toBe(1)
})

test('auto-compact off: no gate, no backstop', withHandoff(), async ($, on) => {
  const w = world(on, { threshold: null })
  await begin($, w)
  await step($, w, 500_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  await settle($)
  expect(w.forks()).toBe(0)
  expect(await report($)).toContain('pre-compact note: approach 1 · no note yet · no known compact point yet')
})

test('the idle auto compaction runs no backstop; a mid-turn one does, even with a subagent turn left open', withHandoff({ idleWatch: true }), async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await step($, w, 250_000)
  await completeTurn($)
  // A background subagent starts after the main turn and never completes.
  await $.turn.start({ text: 'background', turnId: 'sub-1', agentId: 'a1' })
  await w.clock.advance(44 * MIN + 100)
  // That fork is the idle note's.
  expect(w.forks()).toBe(1)
  await w.clock.advance(10 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.forks()).toBe(1)
  expect((await rows($)).find(x => x.stage === 'compacted')).toMatchObject({ idle: true })
  // A threshold compaction mid-turn in the next approach is not the idle one: the backstop runs.
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await step($, w, 300_000, 't2')
  w.setTokens(368_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.forks()).toBe(2)
  expect((await rows($)).filter(x => x.stage === 'compacted').at(-1)).toMatchObject({ idle: false, noteWritten: true })
})

test('a fork note never completes a handoff run; the run waits for the fork, then for the skill\'s own note', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 300_000)
  w.holdForks()
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(1)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(200)
  // /handoff waits for the pre-compact fork.
  expect(w.events.filter(x => x.startsWith('ran:'))).toEqual([])
  w.release()
  await settle($)
  await w.clock.advance(200)
  expect(w.events.filter(x => x.startsWith('ran:'))).toEqual(['ran:handoff:handoff'])
  // The precompact note is on disk and newer than the run's start; the turn ends with no skill note.
  expect(w.notes()).toHaveLength(1)
  await completeTurn($)
  await w.clock.advance(200)
  expect(w.events).not.toContain('ran:clear')
  expect((await rows($)).find(x => x.stage === 'await-note')).toMatchObject({ ok: true, waited: 1 })
  // The skill's note lands: that one is taken, and /clear follows.
  await w.clock.advance(1_000)
  w.handoff('20260102-030500-real-work.md')
  await completeTurn($)
  await w.clock.advance(200)
  expect(w.events).toContain('ran:clear')
  expect((await rows($)).find(x => x.stage === 'note-found')?.path).toBe(`${FOLDER}/20260102-030500-real-work.md`)
})

test('dedupe across kinds: a pre-compact note makes the idle note skip, and an idle note covers a precompute', withHandoff({ idleWatch: true }), async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await begin($, w)
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, w, 330_000, 't1')
  await settle($)
  expect(w.forks()).toBe(1)
  await completeTurn($, 't1')
  await w.clock.advance(45 * MIN)
  expect(w.forks()).toBe(1)
  expect((await rows($)).find(x => x.stage === 'idle-fire')).toMatchObject({ ok: false, why: 'already-handed-off' })

  // The reverse, in a new approach: the idle note is written, then the summary is prepared ahead with no new turn.
  await $.session.compact({ trigger: 'manual', messages: [M, M] })
  await w.clock.advance(1_000)
  await $.turn.start({ text: 'work', turnId: 't2' })
  await step($, w, 250_000, 't2')
  await completeTurn($, 't2')
  await w.clock.advance(44 * MIN + 100)
  expect(w.forks()).toBe(2)
  w.setTokens(330_000)
  await $.session.compact({ trigger: 'precompute', messages: [M, M] })
  await settle($)
  expect(w.forks()).toBe(2)
  expect((await rows($)).filter(x => x.stage === 'precompact-gate').at(-1)).toMatchObject({ kind: 'precompute', why: 'already-handed-off' })
})

test('a small window clamps the lead: point 67k over a 54k start fires above 54k, not at 22k', withHandoff(), async ($, on) => {
  const w = world(on, { threshold: 67_000 })
  await $.session.start(START)
  await step($, w, 54_000)
  await settle($)
  expect(w.forks()).toBe(0)
  await step($, w, 60_000)
  await settle($)
  expect(w.forks()).toBe(0)
  await step($, w, 61_000)
  await settle($)
  expect(w.forks()).toBe(1)
  expect((await rows($)).find(x => x.stage === 'precompact-fire')).toMatchObject({ gateAt: 60_500 })
})

test('a fork cut by Esc (aborted) keeps the approach\'s tries: the next step writes the note', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  w.reply(ABORTED, ABORTED)
  await step($, w, 325_000)
  await settle($)
  await step($, w, 330_000)
  await settle($)
  expect(w.notes()).toHaveLength(0)
  // Two api-errors would have used both tries; two aborts used none.
  await step($, w, 335_000)
  await settle($)
  expect(w.forks()).toBe(3)
  expect(w.notes()).toHaveLength(1)
})

test('triggers that land together share one fork: precompute and the gate, the gate and the backstop', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  // Precompute starts as the context passes the gate: both fire within one step, nothing settled between.
  w.holdForks()
  w.setTokens(325_000)
  const stepping = step($, w, 325_000)
  const precomputing = $.session.compact({ trigger: 'precompute', messages: [M, M, M] })
  await Promise.all([stepping, precomputing])
  await settle($)
  expect(w.forks()).toBe(1)
  // The context jumps past the point: the auto compaction lands on the step's fork and joins it.
  w.setTokens(368_000)
  const compacting = $.session.compact({ trigger: 'auto', messages: [M, M] })
  await settle($)
  expect(w.forks()).toBe(1)
  w.release()
  await compacting
  expect(w.events).toEqual(['compact:precompute', 'fork', 'fork-done', 'compact:auto'])
  expect(w.notes()).toHaveLength(1)
})

test('the step and the compaction in one tick: one fork, the compaction after it', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  w.holdForks()
  const stepping = step($, w, 368_000)
  const compacting = $.session.compact({ trigger: 'auto', messages: [M, M] })
  await stepping
  await settle($)
  expect(w.forks()).toBe(1)
  w.release()
  await compacting
  await settle($)
  expect(w.forks()).toBe(1)
  expect(w.events.indexOf('compact:auto')).toBeGreaterThan(w.events.indexOf('fork-done'))
})

test('a fork past preNoteTimeoutSec is cut and counts as a failure (an Esc does not): two, and the gate gives up', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  w.holdForks()
  for (const t of [325_000, 330_000]) {
    await step($, w, t)
    await settle($)
    await w.clock.advance(61_000)
    await settle($)
  }
  const done = (await rows($)).filter(r => r.stage === 'precompact-done')
  expect(done.map(r => [r.ok, r.reason])).toEqual([
    [false, 'timeout'],
    [false, 'timeout'],
  ])
  await step($, w, 335_000)
  await settle($)
  expect(w.forks()).toBe(2)
  expect((await rows($)).find(r => r.stage === 'precompact-gate')).toMatchObject({ kind: 'tokens', decision: 'skip', why: 'gave-up' })
  w.release()
})

for (const [name, options, isIdleSettingMissing] of [
  ['the idle note is off', { idleWatch: false }, false],
  ['the idle note is on but its setting is missing', { idleWatch: true }, true],
] as const) {
  test(`when ${name}, an automatic compaction after a long pause still gets its note`, withHandoff(options), async ($, on) => {
    const w = world(on, { isIdleSettingMissing })
    await begin($, w)
    await completeTurn($)
    await w.clock.advance(60 * MIN)
    await $.session.compact({ trigger: 'auto', messages: [M, M] })
    expect(w.events).toEqual(['fork', 'fork-done', 'compact:auto'])
    expect(w.notes()).toHaveLength(1)
    expect((await rows($)).find(x => x.stage === 'compacted')).toMatchObject({ idle: false, noteWritten: true })
  })
}

test('a handoff note from an earlier turn does not cover a compaction between later turns', withHandoff(), async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.turn.start({ text: 'save state', turnId: 't1' })
  await step($, w, 100_000, 't1')
  w.handoff('20260102-030500-first.md')
  await completeTurn($, 't1')
  await w.clock.advance(5 * MIN)
  await $.turn.start({ text: 'more work', turnId: 't2' })
  await step($, w, 300_000, 't2')
  await completeTurn($, 't2')
  await w.clock.advance(1_000)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect(w.forks()).toBe(1)
})

for (const [name, info] of [
  ['answers with another contract version', () => ({ ...INFO, contract: 2 })],
  ['fails', () => { throw new Error('no script') }],
] as const) {
  test(`when the handoff plugin ${name}, no note is tried, it is not asked at every step, and compaction goes on`, withHandoff(), async ($, on) => {
    const w = world(on, { info })
    await begin($, w)
    for (const t of [325_000, 330_000, 335_000, 340_000]) {
      await step($, w, t)
      await w.clock.settle()
    }
    expect(w.asked).toEqual(['info'])
    const report = await rows($)
    expect(report.filter(x => x.stage === 'precompact-gate')).toHaveLength(1)
    expect(report.find(x => x.stage === 'precompact-gate')).toMatchObject({ why: 'no-handoff' })
    await $.session.compact({ trigger: 'auto', messages: [M, M] })
    expect(w.events).toEqual(['compact:auto'])
    expect(w.toasts.filter(t => t.includes('note'))).toEqual([])
  })
}

test('steps do not start the handoff plugin\'s script, only a note does', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  for (const t of [200_000, 250_000, 300_000]) await step($, w, t)
  expect(w.asked).toEqual([])
  await step($, w, 325_000)
  await w.clock.settle()
  for (const t of [330_000, 335_000, 340_000]) await step($, w, t)
  expect(w.asked).toEqual(['info', 'save'])
})

test('once a note covers the turn, further steps do not look for it again', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await $.turn.start({ text: 'save state', turnId: 't1' })
  w.handoff('20260102-030500-mine.md')
  for (const t of [325_000, 330_000, 335_000]) {
    await step($, w, t, 't1')
    await w.clock.settle()
  }
  expect(w.asked).toEqual(['info'])
  expect(w.forks()).toBe(0)
})

test('a note that cannot be saved counts as a failed try and says why', withHandoff(), async ($, on) => {
  const w = world(on, { isSaveRefused: true })
  await begin($, w)
  await step($, w, 325_000)
  await settle($)
  expect(w.toasts.at(-1)).toContain('could not be saved: cannot write')
  expect((await rows($)).find(x => x.stage === 'precompact-done')).toMatchObject({ ok: false, why: 'save' })
})

test('a finished note does not cover the turn', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await $.turn.start({ text: 'done', turnId: 't1' })
  w.handoff('20260102-030500-old.md', { status: 'done' })
  await step($, w, 330_000, 't1')
  await settle($)
  expect(w.forks()).toBe(1)
})

test('where compaction hooks are skipped, the token gate still writes one note per approach', withHandoff(), async ($, on) => {
  const w = world(on)
  await begin($, w)
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(1)
  await w.clock.advance(5 * MIN)
  // A compaction this plugin never hears of: the next request is answered over a much smaller context.
  await step($, w, 50_000)
  await step($, w, 200_000)
  await settle($)
  expect(w.forks()).toBe(1)
  await step($, w, 330_000)
  await step($, w, 340_000)
  await settle($)
  expect(w.forks()).toBe(2)
  // And a second one.
  await w.clock.advance(5 * MIN)
  await step($, w, 50_000)
  await step($, w, 330_000)
  await settle($)
  expect(w.forks()).toBe(3)
  expect((await rows($)).filter(x => x.stage === 'precompact-epoch').map(x => x.why)).toEqual(['context-shrank', 'context-shrank'])
})
