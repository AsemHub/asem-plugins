// Pure parsing and scoring: no `$`, so the tests call it directly.

export type Entry = {
  id: string
  title: string
  /** The Symptom's first line or bullet, for the note. */
  symptom: string
  /** Lowercased tokens of title + Symptom + Root cause. */
  tokens: Set<string>
  /** The subset that looks like an identifier or an exact error word: what a real match shares. */
  distinct: Set<string>
  /** Quoted error text from the Symptom (≥ PHRASE_MIN chars), lowercased, whitespace folded. */
  phrases: string[]
}

export type Index = { entries: Entry[]; idf: Map<string, number> }

export type Match = { id: string; title: string; symptom: string; score: number; shared: string[]; phrase?: string }

export type Thresholds = { minShared: number; minScore: number; maxMatches: number }

export const PHRASE_MIN = 20
const RUNNER_UP = 0.5
const IDF_FLOOR_N = 16
const HEAD_CHARS = 2_000
const TAIL_CHARS = 6_000

// English function words, plus the words every error says (they tell one failure from another not at all).
const STOP = new Set(
  (
    'the and for with from this that these those was were are is be been being has have had but its into when then than only also ' +
    'which what who whom whose all any each one two out off our you your they them their there here after before over under again ' +
    'same other more most some such very just now not nor can cannot could would should will may might must does did done doing ' +
    "don't doesn't didn't isn't wasn't won't can't it's let's via per etc yes how why where while because about above below between " +
    'error errors exit code status line lines file files failed fail fails failure found no none such directory command commands ' +
    'fatal warning warn usage invalid unknown expected unexpected true false null undefined value values type types result results ' +
    'call called calls run ran runs running use used uses using see seen get got set new old last first next try tried returned return ' +
    'traceback recent most stdout stderr output input message messages exception reason path paths name names option options ' +
    'http https www com org json txt tmp home usr bin lib src repos dev var etc opt main test tests'
  ).split(/\s+/),
)

const NUMERICISH = /^[\d.\-:/x]+$/

/** Raw tokens with their original case: runs of letters, digits and `_ . $ -`, edges trimmed. */
const rawTokens = (text: string): string[] =>
  (text.match(/[A-Za-z0-9_.$'-]+/g) ?? []).map(t => t.replace(/^[.'-]+|[.'-]+$/g, '')).filter(t => t.length >= 3)

/** A token that names something (an identifier, a code, a file) rather than a word of prose. */
// Not hyphenated prose (top-level, in-memory), not a number with a unit (60s, 0ms, 2kb), not e.g/i.e.
export const isDistinctive = (raw: string): boolean =>
  !/^\d+[a-z]{1,3}$/i.test(raw) &&
  !/^[a-z]\.[a-z]$/i.test(raw) &&
  (/[_.$]/.test(raw) || (/\d/.test(raw) && /[a-z]/i.test(raw)) || /[a-z][A-Z]/.test(raw))

// An entry's references to other entries (ISS-004) say nothing about the failure.
const keep = (t: string) => !STOP.has(t) && !NUMERICISH.test(t) && !/^iss-\d+$/.test(t)

/** Lowercased content tokens; a compound (`claude-code.d.ts`) also yields its parts. */
export const tokenize = (text: string): string[] => {
  const out: string[] = []
  for (const raw of rawTokens(text)) {
    const low = raw.toLowerCase()
    if (keep(low)) out.push(low)
    if (/[_.$-]/.test(raw)) for (const p of low.split(/[_.$-]+/)) if (p.length >= 4 && keep(p)) out.push(p)
  }
  return out
}

const fold = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

const stripMd = (s: string) => s.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim()

/** The body of `**Field**:` up to the next `**Field**:`. */
const field = (body: string, name: string): string => {
  const m = new RegExp(`\\*\\*${name}[^*]*\\*\\*:?([\\s\\S]*?)(?=\\n\\*\\*[A-Z][^*]*\\*\\*|$)`).exec(body)
  return m?.[1]?.trim() ?? ''
}

/** The Symptom's first line, or its first bullet when it is a list. */
const firstLine = (symptom: string): string => {
  const lines = symptom.split('\n').map(l => l.trim()).filter(Boolean)
  return stripMd((lines[0] ?? '').replace(/^[-*]\s+/, ''))
}

/** Not only words that every error uses ("no such file or directory"). Other scripts have no such list, so they count. */
const saysSomething = (s: string): boolean => tokenize(s).length > 0 || /[^\u0000-\u024f\u2000-\u2bff]/.test(s)

/** Quoted spans (backticks, double quotes) split at ellipses: exact error text worth a substring test. */
const phrasesOf = (symptom: string): string[] => {
  const spans = [...symptom.matchAll(/`([^`\n]+)`|"([^"\n]+)"/g)].map(m => m[1] ?? m[2] ?? '')
  return spans
    // Error text in a quote often runs on past what one failure prints: test each clause on its own too.
    .flatMap(s => s.split(/\.\.\.|…/))
    .flatMap(s => [s, ...s.split(/[.:;]\s+/)])
    .map(fold)
    .filter((s, i, all) => s.length >= PHRASE_MIN && all.indexOf(s) === i && saysSomething(s))
}

export const parseIssues = (md: string): Index => {
  const entries: Entry[] = []
  const heads = [...md.matchAll(/^##\s+(ISS-\d+)[^:\n]*:\s*(.*)$/gm)]
  heads.forEach((h, i) => {
    const start = (h.index ?? 0) + h[0].length
    const end = heads[i + 1]?.index ?? md.length
    const body = md.slice(start, end)
    const title = stripMd(h[2] ?? '')
    const symptomRaw = field(body, 'Symptom')
    const text = `${title}\n${symptomRaw}\n${field(body, 'Root cause')}`
    const tokens = new Set(tokenize(text))
    const distinct = new Set<string>()
    for (const raw of rawTokens(text)) if (isDistinctive(raw) && keep(raw.toLowerCase())) distinct.add(raw.toLowerCase())
    entries.push({ id: h[1] ?? '', title, symptom: firstLine(symptomRaw) || title, tokens, distinct, phrases: phrasesOf(symptomRaw) })
  })
  const df = new Map<string, number>()
  for (const e of entries) for (const t of e.tokens) df.set(t, (df.get(t) ?? 0) + 1)
  // Floored so a young file (4 entries) weighs a one-entry word as a 16-entry file does; else minScore is out of reach.
  const n = Math.max(entries.length, IDF_FLOOR_N)
  const idf = new Map<string, number>()
  for (const [t, d] of df) idf.set(t, Math.log(1 + n / d))
  return { entries, idf }
}

/** The part of an error worth reading: head and tail, the `Exit code N` line and machine paths removed. */
export const errorWindow = (text: string, prefixes: string[]): string => {
  let t = text.replace(/^Exit code \d+\s*\n?/, '')
  if (t.length > HEAD_CHARS + TAIL_CHARS) t = `${t.slice(0, HEAD_CHARS)}\n${t.slice(-TAIL_CHARS)}`
  // Longest first: the cwd before $HOME, so `/home/me/repos/x` does not leave `repos/x` behind.
  for (const p of [...prefixes].filter(p => p.length > 1).sort((a, b) => b.length - a.length)) t = t.split(p).join(' ')
  return t
}

export const contentTokens = (window: string): Set<string> => new Set(tokenize(window))

export const score = (index: Index, window: string, th: Thresholds): Match[] => {
  const errTokens = contentTokens(window)
  const folded = fold(window)
  const out: Match[] = []
  for (const e of index.entries) {
    const shared = [...e.tokens].filter(t => errTokens.has(t))
    const phrase = e.phrases.find(p => folded.includes(p))
    if (shared.length === 0 && !phrase) continue
    const s = shared.reduce((sum, t) => sum + (index.idf.get(t) ?? 0), 0) + (phrase ? 3 : 0)
    const hasDistinct = shared.some(t => e.distinct.has(t))
    const byTokens = shared.length >= th.minShared && s >= th.minScore && hasDistinct
    if (!byTokens && !phrase) continue
    shared.sort((a, b) => (index.idf.get(b) ?? 0) - (index.idf.get(a) ?? 0))
    out.push({ id: e.id, title: e.title, symptom: e.symptom, score: Math.round(s * 10) / 10, shared, phrase })
  }
  out.sort((a, b) => b.score - a.score)
  // A runner-up far below the best is noise riding on shared names (a plugin's name in both entries).
  const best = out[0]?.score ?? 0
  return out.filter((m, i) => i === 0 || m.score >= best * RUNNER_UP).slice(0, th.maxMatches)
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** One line per match: the entry, where to read it, and why it matched. */
export const noteFor = (matches: Match[], file: string): string =>
  matches
    .map(m => `iss-recall: possible match: ${m.id} — ${cut(m.symptom, 140)} (${file}; shared: ${[...(m.phrase ? [`"${cut(m.phrase, 40)}"`] : []), ...m.shared.slice(0, 4)].join(', ')})`)
    .join('\n')

export const leadingCd = (cmd: string): string | undefined => {
  const m = /^\s*cd\s+(\S+)\s*(?:&&|;)/.exec(cmd)
  return m?.[1]?.replace(/^(['"])(.*)\1$/, '$2')
}

export const resolvePath = (p: string, cwd: string): string => {
  if (p.startsWith('/')) return p
  const out: string[] = []
  for (const part of `${cwd.replace(/\/$/, '')}/${p}`.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return `/${out.join('/')}`
}
