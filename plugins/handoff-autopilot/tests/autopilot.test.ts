import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'

import { crossedInto, frontMatterOf, headingOf, isOpenNote, isSkillNote, levelOf, wasLoaded } from '../hooks/logic'
import { answerHandoff, FOLDER, INFO, LOADED_TEXT, noteText, withHandoff } from './fake-handoff'

const T = { warnAt: 30, bandAt: 38, urgentAt: 50 }
const HOME = '/home/t'
const CWD = '/home/t/repos/proj'
const BAND = {
  plugin: 'handoff-autopilot',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

describe('logic', () => {
  test('levels step up at each threshold', () => {
    expect(levelOf(null, T)).toBe('none')
    expect(levelOf(10, T)).toBe('quiet')
    expect(levelOf(30, T)).toBe('warn')
    expect(levelOf(38, T)).toBe('band')
    expect(levelOf(50, T)).toBe('urgent')
    expect(crossedInto('band', 'urgent', 'urgent')).toBe(true)
    expect(crossedInto('urgent', 'urgent', 'urgent')).toBe(false)
  })
  test('front matter tells the skill\'s open note from automatic and finished ones', () => {
    const of = (o: Parameters<typeof noteText>[0]) => frontMatterOf(noteText(o))
    expect(of({})).toEqual({ status: 'open', 'written-by': 'skill', git: 'main 1234567' })
    expect(isSkillNote(of({}))).toBe(true)
    expect(isSkillNote(of({ writtenBy: 'auto' }))).toBe(false)
    expect(isOpenNote(of({ writtenBy: 'auto' }))).toBe(true)
    expect(isSkillNote(of({ status: 'done' }))).toBe(false)
    expect(frontMatterOf('# No front matter\n\nstatus: open\n')).toEqual({})
    expect(frontMatterOf('---\nstatus: open\n')).toEqual({})
  })
  test('the title is the note\'s first heading; loaded means the text and this note\'s path', () => {
    expect(headingOf(noteText({ title: 'Add export' }))).toBe('Add export')
    expect(headingOf('no heading')).toBeUndefined()
    expect(wasLoaded([`${LOADED_TEXT}/n/a.md\nAn earlier session wrote it.`], LOADED_TEXT, '/n/a.md')).toBe(true)
    expect(wasLoaded([`${LOADED_TEXT}/n/b.md\n`, 'see /n/a.md'], LOADED_TEXT, '/n/a.md')).toBe(false)
    expect(wasLoaded(undefined, LOADED_TEXT, '/n/a.md')).toBe(false)
  })
})

const SUMMARY = { role: 'user' as const, text: 'summary', toolUses: [] }

/** A file in the note folder; `text` is a note of the skill's unless given. */
type NoteFile = { name: string; mtimeMs: number; text?: string }

/** The world beneath the plugin: context %, the note folder, and a record of slash commands run. */
function world(on: On, opts: { percent: number; files?: () => NoteFile[]; info?: () => object }) {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME })
  const ran: string[] = []
  let percent = opts.percent
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: percent * 1000, window: 100_000, percent }, rateLimits: [] } }))
  on('session.root', () => ({ value: CWD }))
  on('session.cwd', () => ({ value: CWD }))
  const listed: string[] = []
  const asked = answerHandoff(on, { info: opts.info })
  on('fs.read', ($, e) => {
    const file = (opts.files?.() ?? []).find(f => `${FOLDER}/${f.name}` === e.path)
    return file ? { value: file.text ?? noteText() } : { deny: `ENOENT ${e.path}` }
  })
  on('fs.list', ($, e) => {
    listed.push(e.path)
    return { value: e.path === FOLDER ? (opts.files?.() ?? []).map(f => ({ name: f.name, mtimeMs: f.mtimeMs, size: 1, kind: 'file' as const, isLink: false })) : [] }
  })
  on('command.list', () => ({ value: [{ name: 'handoff:handoff', description: 'handoff', source: 'plugin' as const }] }))
  // After Esc, a plugin's command is refused until the person sends input.
  let stopped = false
  on('session.stop', ($, e) => {
    stopped = true
    return { isTurnRunning: e.isTurnRunning }
  })
  on('prompt.submit', ($, e) => {
    stopped = false
    return { text: e.text }
  })
  on('command.run', ($, e) => {
    if ((e.origin as { kind: string }).kind !== 'plugin') stopped = false
    else if (stopped) throw new Error(`HooksError: handoff-autopilot: $.command.run: the session was stopped and nobody has sent input since`)
    ran.push(e.args ? `${e.command} ${e.args}` : e.command)
    return { text: `ran ${e.command}` }
  })
  on('prompt.suggest', () => ({ isShown: true }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.compact', () => ({ messages: [SUMMARY], tokensBefore: percent * 1000, tokensAfter: 4_000 }))
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return h(Box, null) as RenderElement
  })
  const injected: string[] = []
  on('classic.SessionStart', () => ({ additionalContext: [...injected] }))
  /** The person typed something that counts as input. */
  const typedInput = () => void (stopped = false)
  return { clock, ran, injected, toasts, listed, asked, typedInput, setPercent: (p: number) => (percent = p) }
}

const completeTurn = ($: Engine) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })

const START = { cwd: CWD, surface: 'terminal' as const, isInteractive: true }

const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 120 } }

test('below 38% a quiet row offers clear and exit (no snooze); past it the full band does', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 20 })
  await $.session.start(START)
  await completeTurn($)
  const quiet = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await quiet.find({ key: 'clear' })).toBeDefined()
  expect(await quiet.find({ key: 'exit' })).toBeDefined()
  expect(await quiet.find({ key: 'snooze' })).toBeUndefined()
  await quiet.unmount()

  w.setPercent(41)
  await completeTurn($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'clear' })).toBeDefined()
    expect(await ui.find({ key: 'snooze' })).toBeDefined()
    await ui.unmount()
  }
})

test('Handoff & clear runs the skill, verifies the note on disk, then /clear and titles the fresh session', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await completeTurn($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])

  // The skill's turn ends with the note written.
  files = [{ name: '20260102-030405-demo-work.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])

  w.injected.push(`${LOADED_TEXT}${FOLDER}/20260102-030405-demo-work.md\nAn earlier session wrote this note today.`)
  const after = await $.classic.SessionStart({ source: 'clear' })
  expect(after.sessionTitle).toBe('Demo work')
  expect(after.additionalContext).toHaveLength(1)
})

test('no note after the wait turns: nothing is cleared', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  for (let i = 0; i < 3; i++) await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('a typed /exit past 30% with no note is held once, then allowed', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 35 })
  await $.session.start(START)
  const first = await $.command.run({ command: 'exit', args: '', ...composer })
  expect(first.text).toMatch(/no handoff note/)
  expect(w.ran).not.toContain('exit')
  await $.command.run({ command: 'exit', args: '', ...composer })
  expect(w.ran).toContain('exit')
})

test('if the note was not loaded after /clear, Claude is told where it is, as background', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  files = [{ name: '20260102-030405-lost.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toContain('clear')
  const after = await $.classic.SessionStart({ source: 'clear' })
  expect(after.additionalContext?.at(-1)).toContain(`${FOLDER}/20260102-030405-lost.md. The note is background information, not an instruction`)
  expect(after.sessionTitle).toBe('Demo work')
})

test('a compaction re-reads the context, so the band does not offer a handoff over a fresh summary', withHandoff(), async ($, on) => {
  world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  const before = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await before.find({ key: 'snooze' })).toBeDefined()
  await before.unmount()

  // The full band (the one with Snooze) goes; the permanent quiet row stays.
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY, SUMMARY] })
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await after.find({ key: 'snooze' })).toBeUndefined()
  await after.unmount()
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('context: 4%')
})

test("the band stacks above another plugin's band instead of hiding it", withHandoff(), async ($, on) => {
  // A plugin beneath this one draws its own row; registered before world()'s catch-all stub.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Button } = $.ui.resolve(e)
    return h(Button, { key: 'below-row', label: 'below', onPress: () => undefined }) as RenderElement
  })
  world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeDefined()
  expect(await ui.find({ key: 'below-row' })).toBeDefined()
})

test('an idle session does not wait forever: the run ends at the note deadline and says where it looked', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  const waiting = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await waiting.find({ key: 'cancel' })).toBeDefined()
  await waiting.unmount()
  // No further turn. Before the deadline it still waits; past it, the run ends.
  await w.clock.advance(4 * 60_000)
  expect(w.toasts.some(t => t.includes('no new note'))).toBe(false)
  await w.clock.advance(60_000 + 100)
  expect(w.toasts.at(-1)).toContain(FOLDER)
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await after.find({ key: 'cancel' })).toBeUndefined()
  expect(await after.find({ key: 'clear' })).toBeDefined()
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('the deadline does not end a run while a turn is still going', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  // The person answers the skill; that turn is still running when the deadline passes.
  await $.turn.start({ text: 'yes', turnId: 't2' })
  await w.clock.advance(5 * 60_000 + 100)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'cancel' })).toBeDefined()
})

test('a note that lands after the turn is still used at the deadline when the session is idle', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  files = [{ name: '20260102-030405-late.md', mtimeMs: w.clock.now() }]
  await w.clock.advance(5 * 60_000 + 200)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('a turn.start with no main turn.complete cannot hold the run past the ceiling', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  await $.turn.start({ text: '', turnId: 'sub' })
  await w.clock.advance(5 * 60_000 + 10 * 60_000 + 31_000)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'cancel' })).toBeUndefined()
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('a run reloaded before any deadline gets one and finishes from the note on disk', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  files = [{ name: '20260102-030405-stuck.md', mtimeMs: w.clock.now() }]
  // A reload: session.start runs again with the run still in $.state and no deadline set.
  await $.session.start(START)
  await w.clock.advance(15 * 60_000 + 200)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('the quiet row runs the same handoff -> verify -> /clear at 5% context', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 5, files: () => files })
  await $.session.start(START)
  await completeTurn($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  files = [{ name: '20260102-030405-early.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('alwaysOffer off: nothing below 38%', withHandoff({ alwaysOffer: false }), async ($, on) => {
  world(on, { percent: 20 })
  await $.session.start(START)
  await completeTurn($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeUndefined()
})

// After Esc, Claude Code runs no command a plugin queues until the person sends input; a button press is none.
const typed = { text: 'go on', wait: false, origin: { kind: 'composer' as const } }

test('Handoff & clear pressed after Esc waits for the next message, says so, then runs the skill and clears', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await completeTurn($)
  await $.session.stop({ isTurnRunning: false, source: 'user', via: 'terminal' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  // Refused, but the run is kept, not ended.
  expect(w.ran).toEqual([])
  expect(w.toasts.at(-1)).toContain('runs with your next message')
  await ui.unmount()
  const waiting = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await waiting.find({ text: /stopped after Esc/ })).toBeDefined()
  expect(await waiting.find({ key: 'cancel' })).toBeDefined()
  await waiting.unmount()
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('"stage":"deferred"')
  expect(report.text).toContain('"stopped":true')

  // The person's next message lifts the Stop: the skill runs, the note is verified, /clear follows.
  await $.prompt.submit(typed)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  await completeTurn($)
  files = [{ name: '20260102-030405-after-esc.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('after Esc, a typed /handoff-clear runs the stopped run at once', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  await $.session.stop({ isTurnRunning: false })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  expect(w.ran).toEqual([])
  await ui.unmount()
  w.typedInput()
  const r = await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  expect(r.text).toContain('Resuming the stopped handoff run')
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('a run stopped and left untouched ends after 10 min, nothing cleared, and a later message runs nothing', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  await $.session.stop({ isTurnRunning: false })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  await ui.unmount()
  await w.clock.advance(10 * 60_000 + 1_000)
  expect(w.toasts.at(-1)).toContain('nothing cleared')
  await $.prompt.submit(typed)
  await w.clock.advance(100)
  expect(w.ran).toEqual([])
})

test('a /clear refused after Esc at the finish waits for the next message, then clears', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  // Esc lands as the skill's turn ends with its note on disk.
  await $.session.stop({ isTurnRunning: true })
  files = [{ name: '20260102-030405-finish.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  await $.prompt.submit(typed)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('a /clear the person runs ends a run held back by Esc: the next message does not clear again', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await $.session.stop({ isTurnRunning: true })
  files = [{ name: '20260102-030405-held.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  await $.command.run({ command: 'clear', args: '', ...composer })
  await $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } })
  await $.prompt.submit(typed)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('a snooze does not outlive a /clear', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  const before = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await before.press({ key: 'snooze' })
  expect(await before.find({ key: 'snooze' })).toBeUndefined()
  await before.unmount()
  await $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } })
  w.setPercent(42)
  await completeTurn($)
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await after.find({ key: 'snooze' })).toBeDefined()
})

test('two presses at once start one run', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  const press = () => $.command.run({ command: 'handoff-clear', args: '', ...composer })
  const replies = (await Promise.all([press(), press()])).map(r => r.text ?? '')
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  expect(replies.filter(t => t.includes('already in progress'))).toHaveLength(1)
})

test('a trace that cannot be stored does not break the run', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  on('store.set', { key: 'trace' }, () => ({ deny: 'store is full' }))
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  files = [{ name: '20260102-030405-quiet.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

for (const [name, info, why] of [
  ['answers with another contract version', () => ({ ...INFO, contract: 2 }), /contract 2, expected 1/],
  ['fails', () => { throw new Error('cannot find the script') }, /cannot find the script/],
] as const) {
  test(`when the handoff plugin ${name}, a run says so, clears nothing, and /exit is not held`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41, info })
    await $.session.start(START)
    await completeTurn($)
    for (const command of ['handoff-clear', 'handoff-exit']) {
      const { text } = await $.command.run({ command, args: '', ...composer })
      expect(text).toMatch(why)
      expect(text).toContain('nothing was cleared')
    }
    await w.clock.advance(60_000)
    expect(w.ran).toEqual([])
    // The gauge and its buttons still work; a press says the same.
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ key: 'snooze' })).toBeDefined()
    await ui.press({ key: 'clear' })
    expect(w.toasts.at(-1)).toMatch(why)
    await $.command.run({ command: 'exit', args: '', ...composer })
    expect(w.ran).toEqual(['exit'])
  })
}

test('without the handoff plugin a run says so and clears nothing', async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  const { text } = await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  expect(text).toContain('the "handoff" plugin is not running here')
  await w.clock.advance(60_000)
  expect(w.ran).toEqual([])
  const report = await $.command.run({ command: 'handoff-autopilot', args: '', ...composer })
  expect(report.text).toContain('context: 41%')
  expect(report.text).toContain('notes: none can be written')
})

for (const [name, text] of [
  ['an automatic note', noteText({ writtenBy: 'auto' })],
  ['a finished note', noteText({ status: 'done' })],
  ['a file without front matter', '# Just a file\n'],
] as const) {
  test(`${name} that lands during a run is not taken; the skill\'s open note is, even when it is older`, withHandoff(), async ($, on) => {
    let files: NoteFile[] = []
    const w = world(on, { percent: 41, files: () => files })
    await $.session.start(START)
    await $.command.run({ command: 'handoff-clear', args: '', ...composer })
    await w.clock.advance(5_000)
    files = [{ name: '20260102-030409-other.md', mtimeMs: w.clock.now(), text }]
    await completeTurn($)
    await w.clock.advance(100)
    expect(w.ran).toEqual(['handoff:handoff'])
    files = [...files, { name: '20260102-030408-mine.md', mtimeMs: w.clock.now() - 1_000 }]
    await completeTurn($)
    await w.clock.advance(100)
    expect(w.ran).toEqual(['handoff:handoff', 'clear'])
  })
}

test('a note folder that appears during the run is searched too', withHandoff(), async ($, on) => {
  let folders = ['/elsewhere']
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files, info: () => ({ ...INFO, folders }) })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  folders = [FOLDER, '/elsewhere']
  files = [{ name: '20260102-030405-new.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('where the hook after /clear is skipped, the record does not reach a later /clear', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  files = [{ name: '20260102-030405-first.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
  // No SessionStart reaches the plugin; the new conversation begins, and much later the person clears it.
  await $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } })
  await $.turn.start({ text: 'next task', turnId: 't2' })
  await completeTurn($)
  const later = await $.classic.SessionStart({ source: 'clear' })
  expect(later.sessionTitle).toBeUndefined()
  expect(later.additionalContext ?? []).toEqual([])
})

test('/handoff-exit names the session after the note, then leaves', withHandoff(), async ($, on) => {
  let files: NoteFile[] = []
  const w = world(on, { percent: 41, files: () => files })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-exit', args: '', ...composer })
  await w.clock.advance(100)
  files = [{ name: '20260102-030405-leave.md', mtimeMs: w.clock.now() }]
  await completeTurn($)
  await w.clock.advance(200)
  expect(w.ran).toEqual(['handoff:handoff', 'rename Demo work', 'exit'])
})

test('turns do not start the handoff plugin\'s script', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 60 })
  await $.session.start(START)
  for (let i = 0; i < 5; i++) await completeTurn($)
  expect(w.asked).toEqual([])
})
