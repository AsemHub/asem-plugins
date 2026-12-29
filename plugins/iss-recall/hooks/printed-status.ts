// A line such as `cat build.sh && sh build.sh; echo "exit=$?"; git status` succeeds although `sh build.sh` failed.
// Its output alone cannot tell that failure from a log or a script that contains the same text, so only an exit
// status that the line itself prints counts, and only where it is clear which output belongs to it.
// Whatever is unclear gives no answer. No `$` here, so the tests call it directly.

/** One program of a pipe: its words without quotes and redirections. */
type Stage = { words: string[]; isToFile: boolean }
/** A pipe, or a single program. After `&&` or `||` it may be skipped. */
type Part = { stages: Stage[]; isConditional: boolean }

// What a word holds in place of a variable.
const STATUS = '\u0001' // $?
const FIRST_STATUS = '\u0002' // ${PIPESTATUS[0]}
const OTHER = '\u0003'

const VARIABLE = /\$(?:(\?|\{\?\})|(\{(?:PIPESTATUS\[0\]|pipestatus\[1\])\})|\{[^}$`]*\}|\w+|[!#$@*-])/y

const KEYWORDS = new Set('if then elif else fi for while until do done case esac select function coproc { } !'.split(' '))
/** Programs that print stored text: it may look like an error without being one. */
const READERS = new Set('cat tac bat nl less more head tail sed awk gawk cut sort uniq column strings jq yq find fd ls tree history journalctl dmesg'.split(' '))
/** Programs whose exit status 1 is an answer ("no match", "they differ"), and what they print is stored text too. */
const ANSWERERS = new Set('grep egrep fgrep zgrep rg ag ack diff cmp comm test [ [[ which type hash pgrep expr false'.split(' '))
const STORES = new Set('git gh docker podman kubectl'.split(' '))
const STORED = new Set('log logs reflog show diff grep blame view --log --log-failed'.split(' '))
/** Programs that start another one, named somewhere in their arguments. */
const WRAPPERS = new Set('sudo doas env time timeout nohup nice stdbuf command builtin exec xargs'.split(' '))

const MAX_LABEL = 200

/** The programs of a line, by pipe and by part between `;`, `&&`, `||` and newlines; undefined for anything beyond that. */
const readParts = (line: string): Part[] | undefined => {
  if (/[\u0001-\u0003]/.test(line)) return undefined
  const parts: Part[] = []
  let isConditional = false
  let stages: Stage[] = []
  let stage: Stage = { words: [], isToFile: false }
  let word: string | undefined
  let target: 'file' | 'other' | undefined
  const endWord = () => {
    if (word === undefined) return
    if (target === undefined) stage.words.push(word)
    else if (target === 'file') stage.isToFile = true
    target = undefined
    word = undefined
  }
  const endStage = () => {
    endWord()
    if (stage.words.length > 0) stages.push(stage)
    stage = { words: [], isToFile: false }
  }
  const endPart = (isNextConditional: boolean) => {
    endStage()
    // A newline after `&&` ends nothing.
    if (stages.length === 0 && !isNextConditional) return
    if (stages.length > 0) parts.push({ stages, isConditional })
    stages = []
    isConditional = isNextConditional
  }
  /** Adds the variable at `i` to the word and answers the index after it; undefined for a substitution. */
  const variable = (i: number): number | undefined => {
    VARIABLE.lastIndex = i
    const m = VARIABLE.exec(line)
    if (m) {
      word = (word ?? '') + (m[1] !== undefined ? STATUS : m[2] !== undefined ? FIRST_STATUS : OTHER)
      return VARIABLE.lastIndex
    }
    if (/["'({]/.test(line[i + 1] ?? '')) return undefined
    word = `${word ?? ''}$`
    return i + 1
  }

  let i = 0
  while (i < line.length) {
    const c = line[i] ?? ''
    const next = line[i + 1]
    if (c === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return undefined
      word = (word ?? '') + line.slice(i + 1, end)
      i = end + 1
    } else if (c === '"') {
      word ??= ''
      i++
      while (line[i] !== '"') {
        const q = line[i]
        if (q === undefined || q === '`') return undefined
        if (q === '$') {
          const after = line[i + 1] === '"' ? undefined : variable(i)
          if (after === undefined) return undefined
          i = after
        } else if (q === '\\' && /["$`\\\n]/.test(line[i + 1] ?? '')) {
          if (line[i + 1] !== '\n') word += line[i + 1]
          i += 2
        } else {
          word += q
          i++
        }
      }
      i++
    } else if (c === '$') {
      const after = variable(i)
      if (after === undefined) return undefined
      i = after
    } else if (c === '\\') {
      if (next === undefined) return undefined
      if (next !== '\n') word = (word ?? '') + next
      i += 2
    } else if (c === '`' || c === '(' || c === ')') {
      return undefined
    } else if (c === '#' && word === undefined) {
      const end = line.indexOf('\n', i)
      i = end < 0 ? line.length : end
    } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      if (c === '<' && next === '<') return undefined
      // The digits of `2>` belong to the redirection.
      if (word !== undefined && /^\d+$/.test(word) && target === undefined) word = undefined
      endWord()
      i += c === '&' ? 2 : 1
      if (line[i] === '>' || line[i] === '|') i++
      if (line[i] === '&') {
        target = 'other'
        i++
      } else target = c === '<' ? 'other' : 'file'
    } else if (c === '&' && next !== '&') {
      return undefined
    } else if (c === '|' && next !== '|') {
      endStage()
      i += next === '&' ? 2 : 1
    } else if (c === ';' || c === '\n' || c === '&' || c === '|') {
      endPart(c === '&' || c === '|')
      i += c === '&' || c === '|' ? 2 : 1
    } else if (c === ' ' || c === '\t') {
      endWord()
      i++
    } else {
      word = (word ?? '') + c
      i++
    }
  }
  endPart(false)
  return parts.some(p => p.stages.some(s => KEYWORDS.has(s.words[0] ?? ''))) ? undefined : parts
}

const isStoredText = (stage: Stage, isAnswerOnly = false): boolean => {
  const words = stage.words.map(w => w.replace(/^.*\/(?=.)/, ''))
  const start = stage.words.findIndex(w => !/^\w+=/.test(w))
  const name = words[start] ?? ''
  const names = WRAPPERS.has(name) ? words.slice(start) : [name]
  if (name === 'command' && /^-[vV]$/.test(words[start + 1] ?? '')) return true
  if (names.some(n => ANSWERERS.has(n))) return true
  if (isAnswerOnly) return false
  return names.some(n => READERS.has(n) || (STORES.has(n) && words.some(w => STORED.has(w))))
}

/** The line an `echo` prints, with a placeholder for the exit status; undefined when it is not known or not an `echo`. */
const labelOf = ({ stages: [stage, ...more] }: Part): string | undefined => {
  if (stage === undefined || more.length > 0 || stage.isToFile || stage.words[0] !== 'echo') return undefined
  let args = stage.words.slice(1)
  while (/^-[neE]+$/.test(args[0] ?? '')) {
    if (args[0]?.includes('n')) return undefined
    args = args.slice(1)
  }
  const label = args.join(' ').trim()
  if (label === '' || label.length > MAX_LABEL || /[\\\n\u0003]/.test(label)) return undefined
  const statuses = label.match(/[\u0001\u0002]/g)?.length ?? 0
  // A status without a word next to it could be any number the programs print.
  return statuses === 0 || (statuses === 1 && /\p{L}/u.test(label)) ? label : undefined
}

type Printed = { at: number; status: number }

/** Every line of the output by its text, and by its text with one number replaced by a placeholder. */
const indexLines = (lines: string[]): Map<string, Printed[]> => {
  const index = new Map<string, Printed[]>()
  const add = (key: string, printed: Printed) => {
    const all = index.get(key)
    if (all) all.push(printed)
    else index.set(key, [printed])
  }
  lines.forEach((raw, at) => {
    const text = raw.trim()
    if (text === '' || text.length > MAX_LABEL + 3) return
    add(text, { at, status: 0 })
    for (const m of text.matchAll(/\d+/g)) {
      if (m[0].length <= 3) add(text.slice(0, m.index) + STATUS + text.slice(m.index + m[0].length), { at, status: Number(m[0]) })
    }
  })
  return index
}

/**
 * What the failed parts of a command line printed, when the line itself prints their exit status, as in
 * `sh build.sh; echo "exit=$?"`. A part reaches back to the `echo` before it. It is left out when it also prints
 * stored text (a log, a source file, search hits), or when its `echo` lines cannot be told from the other output.
 */
export const failedOutput = (command: string, text: string): string | undefined => {
  if (!/\$\{?\?|pipestatus/i.test(command) || text.startsWith('<persisted-output>')) return undefined
  const parts = readParts(command)
  if (!parts) return undefined

  const lines = text.split('\n')
  const index = indexLines(lines)
  const seen = new Map<string, number>()
  const hasStoredText = parts.some(p => p.stages.some(s => isStoredText(s)))
  /** Labels that prove nothing: their echo may have been skipped, and stored text may hold the same line. */
  const doubtful = new Set<string>()
  const echoes = parts.map(part => {
    const label = labelOf(part)
    if (label === undefined) return undefined
    const key = label.replace(FIRST_STATUS, STATUS)
    const nth = seen.get(key) ?? 0
    seen.set(key, nth + 1)
    const isStatus = key.includes(STATUS)
    // A separator in words, as in `cat build.sh && echo "--- run ---" && sh build.sh`, is hardly ever in the file too.
    if (part.isConditional && hasStoredText && (isStatus || !/\p{L}/u.test(key))) doubtful.add(key)
    return { key, nth, isStatus, isFirst: label.includes(FIRST_STATUS) }
  })
  /** Where an echo printed its line: not at all, or unclear when the output has more or fewer such lines than there are echoes. */
  const find = (echo: { key: string; nth: number }): Printed | 'absent' | 'unclear' => {
    const printed = index.get(echo.key)
    if (!printed) return 'absent'
    return printed.length === seen.get(echo.key) && !doubtful.has(echo.key) ? (printed[echo.nth] ?? 'unclear') : 'unclear'
  }
  /** The first output line of the part that ends before line `end` with the echo at `last`; undefined when unclear. */
  const startOf = (last: number, end: number, isFirst: boolean): number | undefined => {
    for (let i = last - 1; i >= 0; i--) {
      const echo = echoes[i]
      const stages = parts[i]?.stages ?? []
      if (echo) {
        const printed = find(echo)
        // Skipped by `&&` or `||`: the part began earlier.
        if (printed === 'absent') continue
        return printed === 'unclear' || printed.at >= end ? undefined : printed.at + 1
      }
      const [first] = stages
      const final = stages.at(-1)
      if (first && isStoredText(first)) return undefined
      if (final && !(isFirst && i === last - 1) && isStoredText(final, true)) return undefined
    }
    return 0
  }

  const failed: string[] = []
  echoes.forEach((echo, i) => {
    if (!echo?.isStatus) return
    const printed = find(echo)
    if (printed === 'absent' || printed === 'unclear' || printed.status < 1 || printed.status > 255) return
    const start = startOf(i, printed.at, echo.isFirst)
    if (start !== undefined) failed.push(lines.slice(start, printed.at).join('\n'))
  })
  const output = failed.join('\n')
  return output.trim() === '' ? undefined : output
}
