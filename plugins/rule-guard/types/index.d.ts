/** Decisions per check this session, keyed `check:decision`. */
export type RuleGuardCounts = Record<string, number>

declare module 'claude-code' {
  interface PluginState {
    'rule-guard': {
      /** Source files that already got the edit reminder this session. */
      reminded: string[]
      counts: RuleGuardCounts
    }
  }
}
