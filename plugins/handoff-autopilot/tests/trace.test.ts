import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionContextBreakdown } from 'claude-code'

import { compactPointOf, contextTokensOf, pushStep, traceRowsFor } from '../hooks/logic'

// The trace behind /handoff-autopilot: the auto-compact point, what each main request was answered
// over, when a summary is prepared ahead of time, and what preceded each compaction.

const HOME = '/home/t'
const CWD = '/home/t/repos/proj'
const SID = 'sid-this'

describe('trace logic', () => {
  test('the compact point comes from the breakdown, threshold absent when auto-compact is off', () => {
    expect(compactPointOf({ autoCompactThreshold: 367_000, rawMaxTokens: 400_000, autocompactSource: 'settings', isAutoCompactEnabled: true })).toEqual({
      threshold: 367_000,
      rawMaxTokens: 400_000,
      source: 'settings',
      isEnabled: true,
    })
    expect(compactPointOf({ rawMaxTokens: 1_000_000, autocompactSource: 'auto', isAutoCompactEnabled: false })?.threshold).toBeUndefined()
    expect(compactPointOf(undefined)).toBeUndefined()
  })
  test('a step reads the whole input side; the ring keeps the last five', () => {
    expect(contextTokensOf({ input_tokens: 10, cache_read_input_tokens: 360_000, cache_creation_input_tokens: 5_000 })).toBe(365_010)
    let ring = pushStep([], { t: 0, i: 0, tokens: 1 })
    for (let i = 1; i < 8; i++) ring = pushStep(ring, { t: i, i, tokens: i })
    expect(ring.map(s => s.i)).toEqual([3, 4, 5, 6, 7])
  })
  test('the report shows this session\'s rows unless asked for all', () => {
    const rows = [{ sid: 'a', n: 1 }, { sid: SID, n: 2 }, { n: 3 }, { sid: SID, n: 4 }]
    expect(traceRowsFor(rows, SID, false).map(r => r.n)).toEqual([2, 4])
    expect(traceRowsFor(rows, SID, true).map(r => r.n)).toEqual([1, 2, 3, 4])
    expect(traceRowsFor(rows, undefined, false)).toHaveLength(4)
  })
})

type Point = { threshold?: number; rawMaxTokens: number; source: string }
const SESSION_POINT: Point = { threshold: 367_000, rawMaxTokens: 400_000, source: 'settings' }
/** What Claude Code can report at session.start, before the session's own window is settled. */
const MODEL_DEFAULT: Point = { threshold: 967_000, rawMaxTokens: 1_000_000, source: 'model-default' }
const breakdown = (p: Point) =>
  ({
    autoCompactThreshold: p.threshold,
    rawMaxTokens: p.rawMaxTokens,
    autocompactSource: p.source,
    isAutoCompactEnabled: p.threshold !== undefined,
  }) as unknown as SessionContextBreakdown

/** The engine beneath: a session id, the auto-compact point, and model steps answered over `tokens`. */
function world(on: On, opts: { threshold?: number; point?: Point; noBreakdown?: boolean; tokens?: number; seed?: Record<string, unknown> }) {
  const clock = mock.clock(on)
  mock.store(on, opts.seed)
  mock.env(on, { HOME })
  let tokens = opts.tokens ?? 300_000
  let point: Point = opts.point ?? { ...SESSION_POINT, threshold: opts.threshold }
  const breakdownAsks: string[] = []
  on('session.id', () => ({ value: SID }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', ($, e) => {
    if (e.breakdown) breakdownAsks.push(e.breakdown)
    const context = { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }
    return {
      value: {
        startedAt: 0,
        context: e.breakdown && !opts.noBreakdown ? { ...context, breakdown: breakdown(point) } : context,
        rateLimits: [],
      },
    }
  })
  on('session.root', () => ({ value: CWD }))
  on('session.cwd', () => ({ value: CWD }))
  on('fs.read', ($, e) => ({ deny: `ENOENT ${e.path}` }))
  on('fs.list', () => ({ value: [] }))
  on('command.list', () => ({ value: [] }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('prompt.suggest', () => ({ isShown: true }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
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
  on('session.compact', ($, e) =>
    e.trigger === 'precompute'
      ? { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }], tokensBefore: tokens }
      : { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }], tokensBefore: tokens, tokensAfter: 60_000 },
  )
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  return { clock, breakdownAsks, setTokens: (n: number) => void (tokens = n), setPoint: (p: Point) => void (point = p) }
}

const START = { cwd: CWD, surface: 'terminal' as const, isInteractive: true }
const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 120 } }
const M = { role: 'user' as const, text: 'turn', toolUses: [] }

async function step($: Engine, index: number) {
  const s = $.turn.step({ turnId: 't', index, model: 'claude-opus-5-5', messageCount: 2 + index })
  for await (const _ of s) void _
  return s.result
}

type Row = Record<string, unknown> & { stage: string }
async function rows($: Engine, all = false): Promise<Row[]> {
  const report = await $.command.run({ command: 'handoff-autopilot', args: all ? 'all' : '', ...composer })
  return (report.text ?? '')
    .split('\n')
    .filter(l => l.startsWith('  {'))
    .map(l => JSON.parse(l) as Row)
}

test('the auto-compact point is read with the summary breakdown, known once a main turn has run, and the row carries the session', async ($, on) => {
  const w = world(on, { threshold: 367_000 })
  await $.session.start(START)
  expect(w.breakdownAsks).toEqual(['summary'])
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('compact point: 367000 tokens (window 400000, source settings')
  const point = (await rows($)).filter(r => r.stage === 'compact-point').at(-1)
  expect(point).toMatchObject({ sid: SID, ok: true, why: 'turn', provisional: false, threshold: 367_000, rawMaxTokens: 400_000, source: 'settings', isEnabled: true, model: 'claude-opus-5-5' })
})

test('the point is re-read each main turn but traced only when it changes', async ($, on) => {
  const w = world(on, { threshold: 367_000 })
  await $.session.start(START)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  expect(w.breakdownAsks).toHaveLength(3)
  // The start read (provisional) and the first turn's (known); the second turn's changed nothing.
  expect((await rows($)).filter(r => r.stage === 'compact-point').map(r => r.why)).toEqual(['start', 'turn'])
})

test('no breakdown: one failing row that says where to look, nothing else changes', async ($, on) => {
  world(on, { noBreakdown: true })
  await $.session.start(START)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  const points = (await rows($)).filter(r => r.stage === 'compact-point')
  expect(points).toHaveLength(1)
  expect(points[0]).toMatchObject({ ok: false })
  expect(String(points[0]?.hint)).toContain('$.session.usage({ breakdown })')
})

test('precompute is observed, passed through untouched, and timed', async ($, on) => {
  const w = world(on, { threshold: 367_000, tokens: 321_000 })
  await $.session.start(START)
  await step($, 0)
  const r = await $.session.compact({ trigger: 'precompute', messages: [M, M, M] })
  expect(r.skip).toBeUndefined()
  expect(r.messages?.[0]?.text).toBe('summary')
  const got = await rows($)
  expect(got.find(x => x.stage === 'precompute-start')).toMatchObject({ contextTokens: 321_000, threshold: 367_000, messages: 3, pointMs: 0 })
  expect(typeof got.find(x => x.stage === 'precompute-start')?.pointReadAt).toBe('string')
  expect(got.find(x => x.stage === 'precompute-done')).toMatchObject({ ok: true, messages: 1, tokensBefore: 321_000 })
  // A precompute installs nothing: no `compacted` row, the gauge is not reset.
  expect(got.some(x => x.stage === 'compacted')).toBe(false)
  void w
})

test('a compaction records the main steps before it, the point, and whether an earlier summary was reused', async ($, on) => {
  const w = world(on, { threshold: 367_000, tokens: 360_000 })
  await $.session.start(START)
  await step($, 0)
  w.setTokens(365_000)
  await step($, 1)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  const c = (await rows($)).find(x => x.stage === 'compacted')
  expect(c).toMatchObject({ trigger: 'auto', threshold: 367_000, rawMaxTokens: 400_000, reused: true, tokensAfter: 60_000 })
  expect((c?.lastSteps as { i: number; tokens: number }[]).map(s => [s.i, s.tokens])).toEqual([
    [0, 360_000],
    [1, 365_000],
  ])
  expect(typeof c?.nextMs).toBe('number')
  expect(c?.pointMs).toBe(0)
  expect(typeof c?.pointReadAt).toBe('string')
  // The ring starts over for the next approach.
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  const second = (await rows($)).filter(x => x.stage === 'compacted').at(-1)
  expect(second?.lastSteps).toEqual([])
})

test('subagent steps and compactions stay out of the main loop\'s record', async ($, on) => {
  world(on, { threshold: 367_000 })
  await $.session.start(START)
  const s = $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 2, agentId: 'a1' })
  for await (const _ of s) void _
  await $.session.compact({ trigger: 'auto', messages: [M, M], agentId: 'a1' })
  await $.session.compact({ trigger: 'precompute', messages: [M, M], agentId: 'a1' })
  const got = await rows($)
  expect(got.some(x => x.stage === 'compacted' || x.stage === 'precompute-start')).toBe(false)
})

test('/handoff-autopilot shows this session\'s rows by default and every session\'s with all', async ($, on) => {
  world(on, { threshold: 367_000, seed: { trace: [{ t: 'x', sid: 'other', id: '-', stage: 'level', ok: true }] } })
  await $.session.start(START)
  expect((await rows($)).some(r => r.sid === 'other')).toBe(false)
  expect((await rows($, true)).some(r => r.sid === 'other')).toBe(true)
})

test('a start-time compact point is provisional: traced, never acted on, replaced by the first in-turn read', async ($, on) => {
  const w = world(on, { point: MODEL_DEFAULT, tokens: 261_000 })
  await $.session.start(START)
  const start = (await rows($)).find(r => r.stage === 'compact-point')
  expect(start).toMatchObject({ why: 'start', provisional: true, threshold: 967_000, source: 'model-default' })
  const before = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(before.text).toContain('compact point: not known until the first request (provisional 967000, source model-default, read at start)')
  // A compaction before any turn records no threshold: the provisional one is not acted on.
  await $.session.compact({ trigger: 'manual', messages: [M, M] })
  expect((await rows($)).find(r => r.stage === 'compacted')).toMatchObject({ pointKnown: false })
  expect((await rows($)).find(r => r.stage === 'compacted')?.threshold).toBeUndefined()
  // The session's window is settled; the first main step of the next turn reads again, once for that turn.
  w.setPoint(SESSION_POINT)
  const asked = w.breakdownAsks.length
  await step($, 0)
  await step($, 1)
  expect(w.breakdownAsks.length - asked).toBe(1)
  const known = (await rows($)).filter(r => r.stage === 'compact-point').at(-1)
  expect(known).toMatchObject({ why: 'step', provisional: false, threshold: 367_000, rawMaxTokens: 400_000, source: 'settings' })
  const after = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(after.text).toContain('compact point: 367000 tokens (window 400000, source settings')
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  expect((await rows($)).filter(r => r.stage === 'compacted').at(-1)).toMatchObject({ pointKnown: true, threshold: 367_000 })
})

test('a later provisional read (after a compaction) does not replace the known point', async ($, on) => {
  const w = world(on, { threshold: 367_000 })
  await $.session.start(START)
  await step($, 0)
  w.setPoint(MODEL_DEFAULT)
  await $.session.compact({ trigger: 'auto', messages: [M, M] })
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('compact point: 367000 tokens')
  expect((await rows($)).filter(r => r.stage === 'compact-point').at(-1)).toMatchObject({ why: 'compacted', provisional: true, threshold: 967_000 })
})
