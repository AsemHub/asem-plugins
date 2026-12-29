import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { countdownText, IDLE_SETTING_PATH, idleArmSkip, idleCompactAt, idleFireSkip, idleSettingFrom, idleSettingOf, isIdleCompaction, noteBodyOf } from '../hooks/logic'
import { answerBash, answerHandoff, FOLDER, INFO, noteText, withHandoff } from './fake-handoff'
import type { Saved } from './fake-handoff'

const HOME = '/home/t'
const CWD = '/home/t/repos/proj'
const MIN = 60_000

const NOTE = `# Demo work\n\n${'## Section\nnone\n\n'.repeat(60)}`

/** `.claude.json` with the idle setting at `value`. */
const claudeJson = (value: unknown) => JSON.stringify({ [IDLE_SETTING_PATH[0]]: { [IDLE_SETTING_PATH[1]]: value } })

describe('idle logic', () => {
  test('the setting reads within limits, and as unknown when missing or of another shape', () => {
    expect(idleSettingOf({ mode: 'compact' })).toEqual({ mode: 'compact', minTokens: 200_000, fraction: 0.9 })
    expect(idleSettingOf({ mode: 'compact', minTokens: 5, fireAtFraction: 2 })).toEqual({ mode: 'compact', minTokens: 100_000, fraction: 0.95 })
    for (const raw of [undefined, null, 'compact', 1, [], {}, { mode: 'other' }, { mode: 'compact', minTokens: 'many' }, { mode: 'compact', fireAtFraction: null }]) {
      expect(idleSettingOf(raw)).toBeUndefined()
    }
    expect(idleSettingFrom(claudeJson({ mode: 'compact' }))?.mode).toBe('compact')
    for (const text of ['', 'not json', 'null', '[]', '{}', `{"${IDLE_SETTING_PATH[0]}":null}`, `{"${IDLE_SETTING_PATH[0]}":"x"}`]) {
      expect(idleSettingFrom(text)).toBeUndefined()
    }
  })
  test('arm and fire gates', () => {
    const setting = { mode: 'compact' as const, minTokens: 200_000, fraction: 0.9 }
    const s = { lastRequestAt: 1, turnStartedAt: 0, contextTokens: 250_000 }
    expect(idleCompactAt(0, setting)).toBe(54 * MIN)
    expect(idleArmSkip({ ...s, contextTokens: 150_000 }, setting)).toBe('small')
    expect(idleArmSkip(s, { ...setting, mode: 'log' })).toBe('setting-off')
    expect(idleArmSkip(s, undefined)).toBe('setting-off')
    expect(idleArmSkip({ ...s, notedFor: 1 }, setting)).toBe('already-noted')
    expect(idleArmSkip(s, setting)).toBeUndefined()
    expect(idleFireSkip(1, s, false, 100, 100)).toBeUndefined()
    expect(idleFireSkip(0, s, false, 100, 100)).toBe('newer-request')
    expect(idleFireSkip(1, s, true, 100, 100)).toBe('handoff-running')
    expect(idleFireSkip(1, s, false, 100, 100 + 61_000)).toBe('late')
    expect(isIdleCompaction(53 * MIN, 0, setting)).toBe(true)
    expect(isIdleCompaction(20 * MIN, 0, setting)).toBe(false)
    expect(isIdleCompaction(53 * MIN, 0, { ...setting, mode: 'off' })).toBe(false)
    expect(isIdleCompaction(53 * MIN, 0, undefined)).toBe(false)
  })
  test('a reply is a note body when it starts like the template and has some length', () => {
    expect(noteBodyOf(NOTE, INFO.template)).toBe(NOTE.trim())
    expect(noteBodyOf('```markdown\n' + NOTE.trim() + '\n```', INFO.template)).toBe(NOTE.trim())
    expect(noteBodyOf('# Demo\n\nshort', INFO.template)).toBeUndefined()
    expect(noteBodyOf('I cannot do that. '.repeat(60), INFO.template)).toBeUndefined()
    expect(noteBodyOf(noteText({ body: NOTE }), INFO.template)).toBeUndefined()
  })
})

/** The idle setting, a context size, the handoff plugin, a fork that answers, and a recording file system. */
function world(on: On, opts: { tokens: number; claudeJson?: string | null; configDir?: string; reply?: string; info?: () => object; isSaveRefused?: boolean; isNotifyDenied?: boolean }) {
  /** Every file read, and every timer asked for. */
  const reads: string[] = []
  const timers: string[] = []
  on('clock.after', {}, ($, e, next) => {
    timers.push(`after ${e.ms}`)
    return next(e)
  })
  on('clock.every', {}, ($, e, next) => {
    timers.push(`every ${e.ms}`)
    return next(e)
  })
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME, ...(opts.configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: opts.configDir }) })
  const files = new Map<string, string>()
  if (opts.claudeJson !== null) files.set(`${opts.configDir ?? HOME}/.claude.json`, opts.claudeJson ?? claudeJson({ mode: 'compact' }))
  const forks: string[] = []
  const toasts: string[] = []
  const tokens = opts.tokens
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }, rateLimits: [] } }))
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
      return path
    },
  })
  on('fs.read', ($, e) => {
    reads.push(e.path)
    return files.has(e.path) ? { value: files.get(e.path) ?? '' } : { deny: `ENOENT ${e.path}` }
  })
  let hold: Promise<void> | undefined
  let release: () => void = () => undefined
  on('model.fork', async ($, e, next) => {
    forks.push(e.prompt)
    // The engine answers `aborted` when the caller's signal aborts.
    const cut = new Promise<'cut'>(r => next.signal.addEventListener('abort', () => r('cut')))
    if (hold && (await Promise.race([hold, cut])) === 'cut') {
      return { value: { isAnswered: false, reason: 'aborted', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
    }
    return { value: { isAnswered: true, text: opts.reply ?? NOTE, usage: { input_tokens: 60, output_tokens: 900, cache_read_input_tokens: 250_000, cache_creation_input_tokens: 0 } } }
  })
  on('command.list', () => ({ value: [] }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('prompt.suggest', () => ({ isShown: true }))
  on('session.id', () => ({ value: 'sid-idle' }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }], tokensBefore: tokens, tokensAfter: 4_000 }))
  const statuses: (string | undefined)[] = []
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const notifications: { text: string; title?: string }[] = []
  on('ui.notify', ($, e) => {
    if (opts.isNotifyDenied) return { deny: 'no notifications here' }
    notifications.push({ text: e.text, title: e.title })
    return { value: { isSent: true, channel: 'client' } }
  })
  const notes = () => [...files.keys()].filter(p => p.startsWith(`${FOLDER}/`))
  /** A note the handoff skill wrote, at the clock's now. */
  const runBash = answerBash(on)
  const handoff = async ($: Engine, name: string) => {
    files.set(`${FOLDER}/${name}`, noteText())
    await runBash($, `${FOLDER}/${name}\n`)
  }
  /** Holds every fork until the returned function is called. */
  const holdForks = () => {
    hold = new Promise<void>(r => (release = r))
    return () => release()
  }
  return { clock, files, forks, holdForks, toasts, notes, handoff, statuses, reads, timers, notifications, saved, asked }
}

const START = { cwd: CWD, surface: 'terminal' as const, isInteractive: true }
const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 120 } }
/** The idle note is off unless the person turns it on. */
const IDLE_ON = withHandoff({ idleWatch: true })
const completeTurn = ($: Engine) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })

test('past 200k tokens, a note is written from a fork 10 min before the predicted idle compaction', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(43 * MIN)
  expect(w.forks).toHaveLength(0)
  await w.clock.advance(1 * MIN + 100)
  expect(w.forks).toHaveLength(1)
  expect(w.forks[0]).toContain(INFO.template)
  expect(w.forks[0]).toContain('under 8000 bytes')
  expect(w.saved).toEqual([{ body: NOTE.trim(), slug: 'Demo work' }])
  const notes = w.notes()
  expect(notes).toHaveLength(1)
  expect(w.toasts.at(-1)).toContain('Idle handoff note saved')
  // The timer and the status line's countdown.
  expect(w.timers.slice(0, 2)).toEqual([`after ${44 * MIN}`, `every ${MIN}`])
  // One note per idle stretch: no second fork later in the same stretch.
  await w.clock.advance(60 * MIN)
  expect(w.forks).toHaveLength(1)
})

test('below 200k tokens nothing is armed', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 150_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(120 * MIN)
  expect(w.forks).toHaveLength(0)
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('not armed (small')
})

test('a new turn before the fire moves the timer instead of writing', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(30 * MIN)
  await completeTurn($)
  await w.clock.advance(30 * MIN)
  expect(w.forks).toHaveLength(0)
  await w.clock.advance(15 * MIN)
  expect(w.forks).toHaveLength(1)
})

test('a reply that is not a note writes nothing and says so', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000, reply: 'Sorry, I cannot help with that.' })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(45 * MIN)
  expect(w.forks).toHaveLength(1)
  expect(w.notes()).toHaveLength(0)
  expect(w.toasts).toEqual(['Idle note not written: the model did not return a note.'])
})

test('an idle note the model does not answer in time is given up, once', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  const release = w.holdForks()
  await w.clock.advance(44 * MIN + 100)
  expect(w.forks).toHaveLength(1)
  await w.clock.advance(59_000)
  expect(w.toasts).toEqual([])
  await w.clock.advance(2_000)
  expect(w.toasts).toEqual(['Idle note not written: the model request ended with timeout.'])
  expect(await autopilotReport($)).toContain('"stage":"idle-fork","ok":false,"ms":60000,"reason":"timeout"')
  // A late answer changes nothing, and the same idle stretch gets no second request.
  release()
  await w.clock.advance(60 * MIN)
  expect(w.notes()).toHaveLength(0)
  expect(w.forks).toHaveLength(1)
})

test('the idle note has the time limit of the pre-compact note', withHandoff({ idleWatch: true, preNoteTimeoutSec: 10 }), async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  const release = w.holdForks()
  await w.clock.advance(44 * MIN + 100)
  await w.clock.advance(11_000)
  expect(w.toasts).toEqual(['Idle note not written: the model request ended with timeout.'])
  release()
})

test('a /handoff note written in the stretch\'s last turn covers it: no tool-less note buries it', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await w.clock.advance(1_000)
  await w.handoff($, '20260102-030405-real-work.md')
  await completeTurn($)
  await w.clock.advance(45 * MIN)
  expect(w.forks).toHaveLength(0)
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('"why":"already-handed-off"')
})

test('a session start with no turn of its own arms nothing (no idle clock borrowed from another session)', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await w.clock.advance(120 * MIN)
  expect(w.forks).toHaveLength(0)
})

test('the status line counts down to the idle note once a minute, with no turn in between', IDLE_ON, async ($, on) => {
  expect(countdownText(44 * MIN)).toBe('44m')
  expect(countdownText(30_000)).toBe('<1m')
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  expect(w.statuses.at(-1)).toContain('idle note in 44m')
  await w.clock.advance(10 * MIN)
  expect(w.statuses.at(-1)).toContain('idle note in 34m')
  await w.clock.advance(34 * MIN + 100)
  expect(w.statuses.at(-1)).not.toContain('idle note in')
})

test('with another contract version no idle note is tried', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000, info: () => ({ ...INFO, contract: 2 }) })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(60 * MIN)
  expect(w.forks).toHaveLength(0)
  expect(w.toasts).toEqual([])
  expect(await autopilotReport($)).toContain('"why":"no-handoff"')
})

// Claude Code sends an idle compaction as `auto`, like a full one. The idle one has no main turn
// running and lands at the predicted time; a full one runs mid-turn.
const M2 = { role: 'user' as const, text: 'turn', toolUses: [] }
const idleRows = async ($: Engine) =>
  ((await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })).text ?? '').split('\n').filter(l => l.includes('"stage":"idle-compacted"'))

test('the idle compaction is traced against its prediction; a /compact the person runs then is not it', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(54 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
  const rows = await idleRows($)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toContain('"noteWritten":true')
  await $.session.compact({ trigger: 'manual', messages: [M2, M2] })
  expect(await idleRows($)).toHaveLength(1)
})

test('an auto compaction while a main turn runs is not the idle one, even past the predicted time', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(54 * MIN)
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
  expect(await idleRows($)).toHaveLength(0)
})

test('after the idle note, the idle auto compaction writes no second note and says the note was written', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(44 * MIN + 100)
  expect(w.forks).toHaveLength(1)
  await w.clock.advance(10 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
  expect(w.forks).toHaveLength(1)
  expect(w.notes()).toHaveLength(1)
  expect((await idleRows($))[0]).toContain('"noteWritten":true')
})

test('a subagent turn that starts after the main turn and never completes does not hide the idle compaction', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await $.turn.start({ text: 'background work', turnId: 'sub-1', agentId: 'a1' })
  await w.clock.advance(54 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
  expect(await idleRows($)).toHaveLength(1)
})

const autopilotReport = async ($: Engine) => (await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })).text ?? ''
const isClaudeJson = (path: string) => path.endsWith('.claude.json')

test('off by default: .claude.json is never read, no timer is armed, nothing is said about it', withHandoff(), async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(120 * MIN)
  await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
  await $.session.start(START)
  expect(w.reads.filter(isClaudeJson)).toEqual([])
  expect(w.timers).toEqual([])
  expect(w.forks).toHaveLength(0)
  expect(w.statuses.some(x => x?.includes('idle'))).toBe(false)
  const report = await autopilotReport($)
  expect(report).not.toMatch(/idle (note|watch)|"stage":"idle/)
})

for (const [name, text] of [
  ['missing file', null],
  ['not JSON', '{ nope'],
  ['setting missing', '{}'],
  ['another shape', claudeJson(['compact'])],
  ['unknown mode', claudeJson({ mode: 'later' })],
  ['wrong number type', claudeJson({ mode: 'compact', minTokens: 'many' })],
] as const) {
  test(`on, but the setting cannot be used (${name}): no timer, no note, no message`, IDLE_ON, async ($, on) => {
    const w = world(on, { tokens: 250_000, claudeJson: text })
    await $.session.start(START)
    await completeTurn($)
    await w.clock.advance(120 * MIN)
    expect(w.reads.some(isClaudeJson)).toBe(true)
    expect(w.timers).toEqual([])
    expect(w.forks).toHaveLength(0)
    expect(w.toasts).toEqual([])
    await $.session.compact({ trigger: 'auto', messages: [M2, M2] })
    expect(await idleRows($)).toHaveLength(0)
    expect(await autopilotReport($)).toContain('idle note: on, but Claude Code is not set to compact idle sessions here')
  })
}

test('CLAUDE_CONFIG_DIR, when set, is where .claude.json is read', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000, configDir: '/config/claude' })
  w.files.set(`${HOME}/.claude.json`, claudeJson({ mode: 'off' }))
  await $.session.start(START)
  await completeTurn($)
  expect([...new Set(w.reads.filter(isClaudeJson))]).toEqual(['/config/claude/.claude.json'])
  await w.clock.advance(45 * MIN)
  expect(w.forks).toHaveLength(1)
})

test('a saved note is announced through the person\'s notification channel', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(45 * MIN)
  expect(w.notifications).toEqual([{ text: w.notes()[0] ?? '', title: 'Idle handoff note saved' }])
})
test('a refused notification leaves the note saved', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000, isNotifyDenied: true })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(45 * MIN)
  expect(w.notes()).toHaveLength(1)
  expect(w.toasts.at(-1)).toContain('Idle handoff note saved')
})

test('a note that cannot be saved says why and announces nothing', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000, isSaveRefused: true })
  await $.session.start(START)
  await completeTurn($)
  await w.clock.advance(45 * MIN)
  expect(w.toasts).toEqual(['Idle note could not be saved: cannot write'])
  expect(w.notifications).toEqual([])
})

test('a /compact, a /clear or a /resume calls off the armed note, also after a reload', IDLE_ON, async ($, on) => {
  const w = world(on, { tokens: 250_000 })
  await $.session.start(START)
  const callOff = [
    () => $.session.compact({ trigger: 'manual', messages: [M2, M2] }),
    () => $.session.end({ reason: 'clear', sessionId: 'sid-idle', resume: { id: 'sid-idle' } }),
    () => $.session.end({ reason: 'resume', sessionId: 'sid-idle', resume: { id: 'sid-idle' } }),
  ]
  for (const act of callOff) {
    await completeTurn($)
    expect(w.statuses.at(-1)).toContain('idle note in')
    await act()
    await w.clock.advance(MIN)
    expect(w.statuses.at(-1) ?? '').not.toContain('idle note in')
    await $.session.start(START)
    await w.clock.advance(60 * MIN)
    expect(w.forks).toHaveLength(0)
  }
})
