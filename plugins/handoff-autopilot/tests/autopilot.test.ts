import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'

import { crossedInto, frontMatterOf, headingOf, isOpenNote, isSkillNote, levelOf, wasLoaded } from '../hooks/logic'
import { answerBash, answerHandoff, FOLDER, INFO, LOADED_TEXT, NAMED_AGAIN, noteText, SAVE, withHandoff } from './fake-handoff'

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


/** The world beneath the plugin: context %, the note folder, and a record of slash commands run. */
function world(on: On, opts: { percent: number; info?: () => object }) {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME })
  const ran: string[] = []
  let percent = opts.percent
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: percent * 1000, window: 100_000, percent }, rateLimits: [] } }))
  on('session.root', () => ({ value: CWD }))
  let busy = false
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: busy ? 'busy' : 'idle' } } as never }))
  on('session.cwd', () => ({ value: CWD }))
  const listed: string[] = []
  const asked = answerHandoff(on, { info: opts.info })
  const files = new Map<string, { text: string; mtimeMs: number }>()
  /** Reads of a note until one is held, and what a held one waits for. */
  let readsLeft = Infinity
  let held: Promise<void> | undefined
  on('fs.read', async ($, e) => {
    const file = files.get(e.path)
    if (!file) return { deny: `ENOENT ${e.path}` }
    if (--readsLeft === 0) await held
    return { value: files.get(e.path)?.text ?? '' }
  })
  /** This session's Claude runs a Bash command that prints the text. */
  const runBash = answerBash(on)
  on('fs.list', ($, e) => {
    listed.push(e.path)
    const found = [...files].filter(([path]) => path.startsWith(`${e.path}/`))
    return { value: found.map(([path, f]) => ({ name: path.slice(e.path.length + 1), mtimeMs: f.mtimeMs, size: 1, kind: 'file' as const, isLink: false })) }
  })
  on('command.list', () => ({ value: [{ name: 'handoff:handoff', description: 'handoff', source: 'plugin' as const }] }))
  // After Esc, a plugin's command is refused until the person sends input.
  let stopped = false
  const failing = new Set<string>()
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
    if (failing.has(e.command)) throw new Error(`/${e.command} failed`)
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
  const statuses: (string | undefined)[] = []
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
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
  /** A note appears on disk: another session's, unless this one's skill printed its path. */
  const remove = (name: string) => void files.delete(`${FOLDER}/${name}`)
  const putAt = (path: string, text = noteText()) => void files.set(path, { text, mtimeMs: clock.now() })
  const put = (name: string, text?: string) => putAt(`${FOLDER}/${name}`, text)
  /** The handoff skill saves its note. */
  const save = async ($: Engine, name: string, o: { text?: string; agentId?: string } = {}) => {
    put(name, o.text)
    await runBash($, `${FOLDER}/${name}\n`, { agentId: o.agentId })
  }
  /** Holds the nth read of a note from now on, until the returned function is called. */
  const holdRead = (n: number) => {
    let release: () => void = () => undefined
    held = new Promise<void>(r => (release = r))
    readsLeft = n
    return () => release()
  }
  return { clock, ran, injected, toasts, statuses, listed, asked, failing, put, putAt, remove, runBash, save, holdRead, isHeld: () => readsLeft <= 0, setPercent: (p: number) => (percent = p), setBusy: (b: boolean) => (busy = b) }
}

const completeTurn = ($: Engine, turnId = 't') =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId, reason: 'answer' })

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
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])

  // The skill's turn ends with the note written.
  await w.save($, '20260102-030405-demo-work.md')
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
  expect(first.text).toMatch(/no open handoff note/)
  expect(w.ran).not.toContain('exit')
  await $.command.run({ command: 'exit', args: '', ...composer })
  expect(w.ran).toContain('exit')
})

test('if the note was not loaded after /clear, Claude is told where it is, as background', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, '20260102-030405-lost.md')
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

test('an idle session does not wait forever: the run ends at the note deadline', withHandoff(), async ($, on) => {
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
  expect(w.toasts.some(t => t.includes('no note in time'))).toBe(false)
  await w.clock.advance(60_000 + 100)
  expect(w.toasts.at(-1)).toContain('no note in time')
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

test('a turn.start with no main turn.complete cannot hold the run past the ceiling', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  await $.turn.start({ text: '', turnId: 'sub' })
  await w.clock.advance(5 * 60_000 + 60 * 60_000 + 31_000)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'cancel' })).toBeUndefined()
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('the quiet row runs the same handoff -> verify -> /clear at 5% context', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 5 })
  await $.session.start(START)
  await completeTurn($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
  await w.save($, '20260102-030405-early.md')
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
  on('store.set', { key: 'trace' }, () => ({ deny: 'store is full' }))
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, '20260102-030405-quiet.md')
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

test('where the hook after /clear is skipped, the record does not reach a later /clear', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, '20260102-030405-first.md')
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
  // No SessionStart reaches the plugin; the new conversation begins, and much later the person clears it.
  await $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } })
  await $.turn.start({ text: 'next task', turnId: 't2' })
  await completeTurn($, 't2')
  const later = await $.classic.SessionStart({ source: 'clear' })
  expect(later.sessionTitle).toBeUndefined()
  expect(later.additionalContext ?? []).toEqual([])
})

test('/handoff-exit names the session after the note, then leaves', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-exit', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, '20260102-030405-leave.md')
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

/** A /handoff-clear or /handoff-exit whose skill has run and saved its note; the turn has not ended yet. */
async function savedRun($: Engine, w: ReturnType<typeof world>, command = 'handoff-clear') {
  await $.session.start(START)
  await completeTurn($)
  await $.command.run({ command, args: '', ...composer })
  await w.clock.advance(100)
  await $.turn.start({ text: 'skill', turnId: 't' })
  await w.save($, NAME)
  expect(w.ran).toEqual(['handoff:handoff'])
}
const NAME = '20260102-030405-mine.md'
const typed = (text: string, turnId?: string) => ({ text, wait: false, origin: { kind: 'composer' as const }, ...(turnId ? { turnId } : {}) })
const clearedOrLeft = (w: { ran: string[] }) => w.ran.filter(c => c === 'clear' || c === 'exit')
async function press($: Engine, key: string) {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key })
  await ui.unmount()
}
const isRunning = async ($: Engine) => {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const cancel = await ui.find({ key: 'cancel' })
  await ui.unmount()
  return cancel !== undefined
}

// Whatever lands while a note is being read, at the turn's end or right before the command, ends the run.
const INTERRUPTIONS: Record<string, ($: Engine, w: ReturnType<typeof world>) => Promise<unknown>> = {
  Cancel: $ => press($, 'cancel'),
  Esc: $ => $.session.stop({ isTurnRunning: true, source: 'user', via: 'terminal' }),
  "the person's own /clear": $ => $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } }),
  'a typed message': $ => $.prompt.submit(typed('wait, one more thing', 't')),
  'a new turn': $ => $.turn.start({ text: 'one more thing', turnId: 't2' }),
  'a reload': $ => $.session.start(START),
  'the note marked as finished': async ($, w) => w.put(NAME, noteText({ status: 'done' })),
}
for (const [what, interrupt] of Object.entries(INTERRUPTIONS)) {
  for (const command of ['handoff-clear', 'handoff-exit']) {
    // The note is read at the turn's end, and again before /clear, or before /rename and /exit.
    for (const read of command === 'handoff-clear' ? [1, 2] : [1, 2, 3]) {
      test(`${what} during read ${read} of the note: /${command} neither clears nor leaves`, withHandoff(), async ($, on) => {
        const w = world(on, { percent: 41 })
        await savedRun($, w, command)
        const release = w.holdRead(read)
        const ended = completeTurn($)
        await w.clock.advance(200)
        expect(w.isHeld()).toBe(true)
        await interrupt($, w)
        release()
        await ended
        await w.clock.advance(200)
        expect(clearedOrLeft(w)).toEqual([])
        // Nor does it later, with the next message or after any wait.
        await $.prompt.submit(typed('go on'))
        await completeTurn($)
        await w.clock.advance(30 * 60_000)
        expect(clearedOrLeft(w)).toEqual([])
        expect(await isRunning($)).toBe(false)
      })
    }
  }
}

test("another session's note is not this run's, however new it is", withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  w.put('20260102-030405-theirs.md')
  await completeTurn($)
  await w.clock.advance(20 * 60_000)
  expect(w.ran).toEqual(['handoff:handoff'])
  expect(w.toasts.at(-1)).toContain('Nothing was cleared')
})

for (const [name, command, stdout, isError] of [
  ['a listing of the note folder', `ls ${FOLDER}/*.md`, `${FOLDER}/20260102-030405-theirs.md\n`, false],
  ['a save that failed', SAVE, `${FOLDER}/20260102-030405-theirs.md\n`, true],
  ['a save that printed two paths', `${SAVE}\nls ${FOLDER}/*.md`, `${FOLDER}/20260102-030405-mine.md\n${FOLDER}/20260102-030405-theirs.md\n`, false],
] as const) {
  test(`${name} does not name this run's note`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await $.session.start(START)
    await $.command.run({ command: 'handoff-clear', args: '', ...composer })
    await w.clock.advance(100)
    w.put('20260102-030405-mine.md')
    w.put('20260102-030405-theirs.md')
    await w.runBash($, stdout, { command, isError })
    await completeTurn($)
    await w.clock.advance(100)
    expect(w.ran).toEqual(['handoff:handoff'])
  })
}

test('a save that began before the press is not the run\'s own', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  w.put(NAME)
  await w.runBash($, `${FOLDER}/${NAME}\n`, {
    during: () => $.command.run({ command: 'handoff-clear', args: '', ...composer }),
  })
  await w.clock.advance(100)
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('a note saved before the run is not taken', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await w.save($, '20260102-030405-before.md')
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

for (const [name, text] of [
  ['an automatic note', noteText({ writtenBy: 'auto' })],
  ['a finished note', noteText({ status: 'done' })],
  ['a file without front matter', '# Just a file\n'],
] as const) {
  test(`${name} is not taken, even when this session saved it`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await $.session.start(START)
    await $.command.run({ command: 'handoff-clear', args: '', ...composer })
    await w.clock.advance(100)
    await w.save($, NAME, { text })
    await completeTurn($)
    await w.clock.advance(100)
    expect(w.ran).toEqual(['handoff:handoff'])
  })
}

test('a skill that runs as a subagent saves this run\'s note too', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, NAME, { agentId: 'fork' })
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('two turn ends at once clear once', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  await Promise.all([completeTurn($), completeTurn($)])
  await w.clock.advance(6 * 60_000)
  expect(clearedOrLeft(w)).toEqual(['clear'])
})

test('Cancel right after the press: the skill does not run', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  await press($, 'clear')
  await press($, 'cancel')
  await w.clock.advance(60_000)
  expect(w.ran).toEqual([])
  expect(w.toasts.at(-1)).toContain('Nothing was cleared')
})

test('pressed during a turn, the skill waits for its end; Cancel before that means it never runs', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.turn.start({ text: 'long work', turnId: 't' })
  await press($, 'clear')
  // Longer than the wait for a note: the turn is still going.
  await w.clock.advance(16 * 60_000)
  expect(w.ran).toEqual([])
  expect(await isRunning($)).toBe(true)
  await press($, 'cancel')
  await completeTurn($)
  await w.clock.advance(60_000)
  expect(w.ran).toEqual([])
  await press($, 'clear')
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('/clear is handed over only when the session is idle, so Cancel works until then', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  w.setBusy(true)
  await completeTurn($)
  await w.clock.advance(1_000)
  expect(clearedOrLeft(w)).toEqual([])
  await press($, 'cancel')
  w.setBusy(false)
  await w.clock.advance(60_000)
  expect(clearedOrLeft(w)).toEqual([])
})

test('a new turn that begins at the check and ends while the session is still busy stops the run', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  w.setBusy(true)
  const release = w.holdRead(1)
  const ended = completeTurn($)
  await w.clock.advance(100)
  await $.turn.start({ text: 'one more thing', turnId: 't2' })
  release()
  await ended
  await w.clock.advance(100)
  await completeTurn($, 't2')
  await w.clock.advance(60_000)
  expect(clearedOrLeft(w)).toEqual([])
})

test('a session that stays busy, for example with a background agent, is not cleared: the run ends and says where the note is', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  w.setBusy(true)
  await completeTurn($)
  await w.clock.advance(6 * 60_000)
  expect(await isRunning($)).toBe(false)
  expect(w.toasts.at(-1)).toContain(`${FOLDER}/${NAME}`)
  w.setBusy(false)
  await w.clock.advance(60_000)
  expect(clearedOrLeft(w)).toEqual([])
})

test('a turn that begins and ends while the run waits to clear stops it', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  w.setBusy(true)
  await completeTurn($)
  await w.clock.advance(100)
  await $.turn.start({ text: 'one more thing', turnId: 't2' })
  await completeTurn($, 't2')
  w.setBusy(false)
  await w.clock.advance(60_000)
  expect(clearedOrLeft(w)).toEqual([])
  expect(w.toasts.at(-1)).toContain('A new turn began first')
})

test('Esc ends a run that still waits for the note', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await $.session.stop({ isTurnRunning: true, source: 'user', via: 'terminal' })
  expect(await isRunning($)).toBe(false)
})

for (const [read, isDone] of [[1, false], [2, true]] as const) {
  test(`what is left of a run cancelled during read ${read} does not touch the next one`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await savedRun($, w)
    const release = w.holdRead(read)
    const ended = completeTurn($)
    await w.clock.advance(100)
    expect(w.isHeld()).toBe(true)
    if (isDone) w.put(NAME, noteText({ status: 'done' }))
    await press($, 'cancel')
    await press($, 'clear')
    release()
    await ended
    await w.clock.advance(1_000)
    // The second run is on, and waits for a note of its own.
    expect(await isRunning($)).toBe(true)
    expect(w.ran).toEqual(['handoff:handoff', 'handoff:handoff'])
  })
}

test('Cancel during the pre-command wait of a second run does not let the first one through', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  await press($, 'clear')
  await press($, 'cancel')
  await press($, 'clear')
  await w.clock.advance(1_000)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('an interrupted turn ends the run', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't', reason: 'aborted' })
  await w.clock.advance(20 * 60_000)
  expect(clearedOrLeft(w)).toEqual([])
  expect(await isRunning($)).toBe(false)
  expect(w.toasts.at(-1)).toContain(`${FOLDER}/${NAME}`)
})

for (const [command, fails] of [['handoff-clear', 'clear'], ['handoff-exit', 'exit']] as const) {
  test(`when /${fails} fails, the run ends and says where the note is`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await savedRun($, w, command)
    w.failing.add(fails)
    await completeTurn($)
    await w.clock.advance(300)
    expect(await isRunning($)).toBe(false)
    expect(w.toasts.at(-1)).toContain(`${FOLDER}/${NAME}`)
    expect(w.toasts.at(-1)).toContain(`/${fails}`)
    // It is not tried again, and a later /clear of the person's own is not taken for this one.
    w.failing.clear()
    await completeTurn($)
    await w.clock.advance(20 * 60_000)
    expect(clearedOrLeft(w)).toEqual([])
    expect((await $.classic.SessionStart({ source: 'clear' })).sessionTitle).toBeUndefined()
  })
}

test('a failed /rename does not stop /handoff-exit', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w, 'handoff-exit')
  w.failing.add('rename')
  await completeTurn($)
  await w.clock.advance(300)
  expect(w.ran).toEqual(['handoff:handoff', 'exit'])
})

test('when the skill cannot run, the run ends', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  w.failing.add('handoff:handoff')
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  expect(await isRunning($)).toBe(false)
  expect(w.toasts.at(-1)).toContain('Nothing was cleared')
})

test('pressed after Esc, the run ends at once and says to type the command', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await completeTurn($)
  await $.session.stop({ isTurnRunning: false, source: 'user', via: 'terminal' })
  await press($, 'clear')
  await w.clock.advance(100)
  expect(await isRunning($)).toBe(false)
  expect(w.toasts.at(-1)).toContain('type /handoff-clear')
  await $.prompt.submit(typed('go on'))
  await completeTurn($)
  await w.clock.advance(60_000)
  expect(w.ran).toEqual([])
  // Typed, it runs.
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  expect(w.ran).toEqual(['handoff:handoff'])
})

test('a run has a deadline from the start, also when reading the context fails', withHandoff(), async ($, on) => {
  let isBroken = false
  on('session.usage', {}, ($, e, next) => {
    if (isBroken) throw new Error('no usage')
    return next(e)
  })
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  isBroken = true
  await completeTurn($).catch(() => undefined)
  await w.clock.advance(200)
  expect(w.ran).toEqual(['handoff:handoff', 'clear'])
})

test('a run whose skill never reports a turn ends by itself', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(60 * 60_000)
  expect(await isRunning($)).toBe(false)
  expect(w.ran).toEqual(['handoff:handoff'])
})

for (const [name, prepare, isHeld] of [
  ['the session\'s own open note lets it go', ($: Engine, w: ReturnType<typeof world>) => w.save($, NAME), false],
  ['its own note, finished since, holds it', async ($: Engine, w: ReturnType<typeof world>) => {
    await w.save($, NAME)
    w.put(NAME, noteText({ status: 'done' }))
  }, true],
  ["another session's note holds it", async ($: Engine, w: ReturnType<typeof world>) => w.put('20260102-030405-theirs.md'), true],
  ['a note from before a /clear holds it', async ($: Engine, w: ReturnType<typeof world>) => {
    await w.save($, NAME)
    await $.session.end({ reason: 'clear', sessionId: 'sid', resume: { id: 'sid' } })
  }, true],
] as const) {
  test(`/exit past the warning level: ${name}`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await $.session.start(START)
    await completeTurn($)
    await prepare($, w)
    await $.command.run({ command: 'exit', args: '', ...composer })
    expect(w.ran.includes('exit')).toBe(!isHeld)
  })
}

test('a message typed into the running turn ends the run and says where the note is', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  await $.prompt.submit(typed('also handle the empty case', 't'))
  expect(await isRunning($)).toBe(false)
  expect(w.toasts.at(-1)).toContain('You sent a message')
  expect(w.toasts.at(-1)).toContain(`${FOLDER}/${NAME}`)
  await completeTurn($)
  await w.clock.advance(20 * 60_000)
  expect(clearedOrLeft(w)).toEqual([])
})

for (const origin of [{ kind: 'channel' as const, server: 'chat' }, { kind: 'unclassified' as const }]) {
  test(`a message of origin ${origin.kind} ends the run too`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await savedRun($, w)
    await $.prompt.submit({ ...typed('wait', 't'), origin })
    await completeTurn($)
    await w.clock.advance(100)
    expect(clearedOrLeft(w)).toEqual([])
  })
}

for (const [name, prompt] of [
  ['the run\'s own skill command', { text: '/handoff:handoff', command: { name: 'handoff:handoff', args: '' }, wait: false, origin: { kind: 'plugin' as const, name: 'handoff-autopilot' } }],
  ['a background task\'s notice', { text: 'done', wait: false, origin: { kind: 'task-notification' as const }, turnId: 't' }],
] as const) {
  test(`${name} is no message of the person\'s: the run goes on`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await savedRun($, w)
    await $.prompt.submit(prompt)
    await completeTurn($)
    await w.clock.advance(100)
    expect(clearedOrLeft(w)).toEqual(['clear'])
  })
}

const at = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\..*/g, '').replace('T', '-')
for (const [name, seconds, folder, isTaken] of [
  ['of this second', 0, FOLDER, true],
  ['from the second before the save began', -1, FOLDER, false],
  ['from last year', -365 * 86_400, FOLDER, false],
  ['in another folder', 0, '/tmp/elsewhere', false],
  ['in a folder below the note folder', 0, `${FOLDER}/old`, false],
] as const) {
  test(`a printed note ${name} is ${isTaken ? '' : 'not '}taken`, withHandoff(), async ($, on) => {
    const w = world(on, { percent: 41 })
    await $.session.start(START)
    await w.clock.advance(400 * 86_400_000 + 700)
    await $.command.run({ command: 'handoff-clear', args: '', ...composer })
    await w.clock.advance(5_000)
    const path = `${folder}/${at(w.clock.now() + seconds * 1000)}-x.md`
    w.putAt(path)
    await w.runBash($, `${path}\n`, { command: `echo "sh handoff.sh save x"; echo ${path}` })
    await completeTurn($)
    await w.clock.advance(100)
    expect(clearedOrLeft(w)).toEqual(isTaken ? ['clear'] : [])
    // The hold on /exit goes by the same rule.
    if (!isTaken) {
      await $.command.run({ command: 'exit', args: '', ...composer })
      expect(clearedOrLeft(w)).toEqual([])
    }
  })
}

test('the end of an earlier turn does not hide that the next one runs', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  await $.turn.start({ text: 'next', turnId: 't2' })
  await completeTurn($, 't')
  await w.clock.advance(60_000)
  expect(clearedOrLeft(w)).toEqual([])
})

test('a run whose skill never starts ends after 5 minutes', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(5 * 60_000 + 100)
  expect(await isRunning($)).toBe(false)
})

test('when the note is gone, the message does not say that it is saved', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await savedRun($, w)
  w.remove(NAME)
  await press($, 'cancel')
  expect(w.toasts.at(-1)).toContain('Nothing was cleared')
  expect(w.toasts.at(-1)).not.toContain('saved')
})

// Claude Code puts the plugin's name in front of every toast and status text.
test('neither the status line nor the message at the end of a run says the plugin name again', withHandoff(), async ($, on) => {
  const w = world(on, { percent: 41 })
  await $.session.start(START)
  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  expect(w.statuses.at(-1)).toBe('writing the handoff note…')
  await w.clock.advance(100)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't', reason: 'aborted' })
  expect(w.toasts.at(-1)).toBe('The turn was interrupted. Nothing was cleared.')

  await $.command.run({ command: 'handoff-clear', args: '', ...composer })
  await w.clock.advance(100)
  await w.save($, '20260102-030405-demo-work.md')
  await completeTurn($)
  await w.clock.advance(100)
  expect(w.statuses).toContain('Demo work · note saved · clear…')
  expect([...w.toasts, ...w.statuses].filter(t => t !== undefined && NAMED_AGAIN.test(t))).toEqual([])
})
