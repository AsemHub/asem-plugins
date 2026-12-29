// A small stand-in for the handoff plugin. Like the real one it asks a script through `process.run`,
// so each test's world answers for it.
import type { On, Register } from 'claude-code'
import type { Engine } from 'claude-code/testing'

export const FOLDER = '/notes/proj'
export const LOADED_TEXT = 'Loaded note: '
export const INFO = {
  contract: 1,
  command: '/handoff:handoff',
  maxBytes: 8000,
  loadedText: LOADED_TEXT,
  folders: ['/work/proj/private-notes', FOLDER],
  template: '# <the work, in one line>\n\n## Goal\n<TEMPLATE-HINT>\n',
}

const register: Register = on => {
  on('engine.create', async ($, e, next) => {
    const beneath = await next(e)
    const ask = async (...args: string[]) => {
      const { exitCode, stdout, stderr } = await beneath.process.run(['fake-handoff', ...args])
      if (exitCode !== 0) throw new Error(stderr)
      return JSON.parse(stdout)
    }
    return { ...beneath, handoff: { info: () => ask('info'), save: input => ask('save', JSON.stringify(input)) } }
  })
}

/** Test options: the stand-in runs beside the plugin under test, which gets these settings. */
export const withHandoff = (options: Record<string, string | number | boolean> = {}) => ({ plugins: [{ name: 'handoff', register }], options })

export type Saved = { body: string; slug?: string }

/** Answers the stand-in's script. `info` may throw, as a failing script does; `save` returns the path. */
export function answerHandoff(on: On, script: { info?: () => object; save?: (input: Saved) => string } = {}) {
  const asked: string[] = []
  on('process.run', ($, e) => {
    const [, action = '', input = ''] = e.argv
    asked.push(action)
    const answer = (exitCode: number, stdout: string, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    try {
      if (action === 'info') return answer(0, JSON.stringify(script.info?.() ?? INFO))
      return answer(0, JSON.stringify({ path: script.save?.(JSON.parse(input) as Saved) ?? `${FOLDER}/saved.md` }))
    } catch (err) {
      return answer(1, '', err instanceof Error ? err.message : String(err))
    }
  })
  return asked
}

/** How the handoff skill saves its note. */
export const SAVE = `sh "/plugins/handoff/scripts/handoff.sh" save "/work/proj" "demo-work" <<'HANDOFF_NOTE'\n# Demo work\nHANDOFF_NOTE`

/** Answers Bash with what the test says it prints; by default Claude runs the skill's save. */
export function answerBash(on: On) {
  const says: { stdout: string; isError: boolean; during?: () => Promise<unknown> } = { stdout: '', isError: false }
  on('tool.call', { tool: 'Bash' }, async () => {
    await says.during?.()
    const answer = { result: { stdout: says.stdout, stderr: '', interrupted: false }, text: says.stdout }
    return says.isError ? { ...answer, isError: true } : answer
  })
  return ($: Engine, stdout: string, o: { command?: string; isError?: boolean; agentId?: string; during?: () => Promise<unknown> } = {}) => {
    Object.assign(says, { stdout, isError: o.isError ?? false, during: o.during })
    return $.tool.call({ tool: 'Bash' as const, command: o.command ?? SAVE, ...(o.agentId ? { agentId: o.agentId } : {}) })
  }
}

/** A note file as the handoff plugin writes it. */
export const noteText = (o: { title?: string; status?: string; writtenBy?: string; body?: string } = {}) =>
  `---\nstatus: ${o.status ?? 'open'}\nwritten-by: ${o.writtenBy ?? 'skill'}\ngit: main 1234567\n---\n\n${o.body ?? `# ${o.title ?? 'Demo work'}\n\n## Goal\nA demo.\n`}`

/** A text that starts with a name Claude Code already shows in front of it. */
export const NAMED_AGAIN = /^\s*handoff(-autopilot)?:/i
