export type HandoffAfter = 'clear' | 'exit'

/** A note file; `title` is its heading. */
export type HandoffNote = { path: string; title: string }

export type HandoffFlow = {
  /** trace id for this run, carried through every trace entry */
  id: string
  after: HandoffAfter
  /** writing: waiting for the skill's note; finishing: clear/exit queued */
  phase: 'writing' | 'finishing'
  /** what a session's context contains, before the note's path, when the handoff plugin loaded a note */
  loadedText: string
  startedAt: number
  /** main-loop turns completed since the run started with no new note found */
  turnsWaited: number
  /** set by a turn that ended with no note: past it, with no turn running, the run ends */
  deadlineAt?: number
  note?: HandoffNote
  /**
   * Set when Esc stopped the session: Claude Code then runs no queued command until the person sends input.
   * The step that runs again at their next input (the skill, or the finish), and since when.
   */
  deferred?: { step: 'skill' | 'finish'; command: string; since: number }
}

/** The last main request and its turn. Kept with the idle note off too: the pre-compact note needs the turn. */
export type IdleState = {
  /** when the last main request was sent, or the end of a turn that sent none */
  lastRequestAt: number
  /** when the turn that made that request began: a handoff note newer than this covers the stretch */
  turnStartedAt: number
  contextTokens: number
  /** `lastRequestAt` of the idle stretch a note was already written for */
  notedFor?: number
}

/**
 * What triggered a pre-compact note: Claude Code preparing its summary ahead of time, the context
 * crossing the token gate, or, as a last chance, the compaction itself.
 */
export type PreNoteKind = 'precompute' | 'tokens' | 'backstop'

/**
 * One approach to the auto-compact point: the span between two context resets (a main
 * compaction of any trigger, /clear or /resume). A pre-compact note is written at most once per epoch.
 */
export type PreCompactState = {
  /** bumped by every main compaction, /clear and /resume */
  epoch: number
  epochStartedAt: number
  /** the first context reading of this approach: a small window clamps the note's lead below it */
  baselineTokens?: number
  /** the epoch a note was written for */
  notedEpoch?: number
  /** forks that failed this epoch (an error, a timeout, no note in the reply; not Esc): capped, so a failing fork is not retried every step */
  failures: number
  /** the context when the last fork of this epoch started: a much smaller one later means a compaction went unseen */
  triedAtTokens?: number
  /** a fork is out for this epoch: a second trigger joins it instead of forking again */
  inFlight?: { id: string; kind: PreNoteKind; startedAt: number }
}

declare module 'claude-code' {
  interface PluginState {
    'handoff-autopilot': {
      /** the last context reading, and the compact point it was measured against, when known */
      gauge: { tokens: number | null; percent: number | null; threshold?: number } | null
      snoozedBelow: number
      flow: HandoffFlow | null
      idle: IdleState | null
      preCompact: PreCompactState | null
    }
  }
}
