/** What `$.handoff.info()` answers. CONTRACT.md explains each field. */
export type HandoffInfo = {
  contract: number;
  command: string;
  maxBytes: number;
  loadedText: string;
  /** Every folder that can hold a note for this session; new notes go in the first. */
  folders: string[];
  /** The headings and hints of the note body, as Markdown. */
  template: string;
};

export type HandoffSaveInput = {
  /** The note body in Markdown, without front matter. */
  body: string;
  /** A few words for the file name. */
  slug?: string;
};

export type Handoff = {
  info: () => Promise<HandoffInfo>;
  /** Saves a note marked as written automatically. Rejects when nothing was saved. */
  save: (input: HandoffSaveInput) => Promise<{ path: string }>;
};

declare module 'claude-code' {
  interface EngineInterface {
    handoff: Handoff;
  }
}
