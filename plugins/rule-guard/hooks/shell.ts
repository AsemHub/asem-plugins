// A small reader for shell commands. It splits a command line into the programs it runs and their
// arguments, with quotes resolved, so that `cd "/my app"` is a path and `grep "git push"` is no push.
// It does not run or expand anything: a word with a variable keeps its `$`.

export type Command = {
  /** Program (without its folder) and arguments. Assignments and wrappers such as `sudo` are left out. */
  argv: string[]
  /** Files named after `>`, `>>` and similar. */
  writes: string[]
  /** Text given with a heredoc or `<<<`. */
  stdin: string
  /** The folder it runs in, following earlier `cd`s; undefined after a `cd` that can't be followed. */
  dir: string | undefined
}

type Raw = { words: string[]; writes: string[]; stdin: string }

/** Words that come before the real program, each with its options that take a value. */
const WRAPPERS = new Map([
  ['sudo', /^-[ughpCT]$/],
  ['env', /^-[uC]$/],
  ['nice', /^-n$/],
  ['timeout', /^-[ks]$/],
  ['xargs', /^-[aEdILnPs]$/],
  ...['time', 'nohup', 'command', 'exec', 'npx', 'bunx', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{'].map(w => [w, /^$/] as const),
])
const MAX_LENGTH = 100_000
const MAX_DEPTH = 5
const MAX_PATH = 4096
const MAX_NESTING = 50

/** True for a path or word that is written out, without variables or substitutions. */
export const isNamed = (word: string): boolean => word !== '' && !/[$`]/.test(word)

/** Where the text inside double quotes that starts at `from` ends. */
const endOfQuoted = (s: string, from: number, level = 0): number => {
  let i = from
  for (; i < s.length && s[i] !== '"'; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '$' && s[i + 1] === '(') i = closing(s, i + 1, level + 1)
  }
  return i
}

/** The end of a `(...)` that opens at `start`. Quotes, comments and heredocs in it are respected. */
const closing = (s: string, start: number, level = 0): number => {
  if (level > MAX_NESTING) return s.length
  const isArithmetic = s[start + 1] === '('
  const tags: { tag: string; dash: boolean }[] = []
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')') {
      if (--depth === 0) return i
    } else if (isArithmetic) continue
    else if (c === "'") i = endOf(s, "'", i + 1)
    else if (c === '"') i = endOfQuoted(s, i + 1, level)
    else if (c === '#' && /\s/.test(s[i - 1] ?? '')) i = endOf(s, '\n', i) - 1
    else if (c === '<' && s.startsWith('<<<', i)) i += 2
    else if (c === '<' && s[i + 1] === '<') {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([^\s;&|<>()]+))/.exec(s.slice(i, i + 200))
      if (m) {
        tags.push({ tag: m[2] ?? m[3] ?? m[4] ?? '', dash: m[1] === '-' })
        i += m[0].length - 1
      }
    } else if (c === '\n') {
      for (const h of tags.splice(0)) i = heredocEnd(s, i, h.tag, h.dash)
    }
  }
  return s.length
}

/** Reads a heredoc whose first line follows the newline at `at`. Gives the end of its last line. */
const heredocEnd = (s: string, at: number, tag: string, dash: boolean, onLine?: (line: string) => void): number => {
  while (at < s.length) {
    const end = endOf(s, '\n', at + 1)
    const line = s.slice(at + 1, end)
    at = end
    if ((dash ? line.replace(/^\t+/, '') : line) === tag) break
    onLine?.(line)
  }
  return at
}

const endOf = (s: string, quote: string, from: number): number => {
  const i = s.indexOf(quote, from)
  return i < 0 ? s.length : i
}

/** `(` and `)` in the list mark a subshell, whose `cd` does not count after it. */
const split = (s: string): { commands: (Raw | '(' | ')')[]; nested: string[] } => {
  const commands: (Raw | '(' | ')')[] = []
  const nested: string[] = []
  let cur: Raw = { words: [], writes: [], stdin: '' }
  let word: string | undefined
  let next: 'word' | 'write' | 'skip' | 'text' | 'tag' | 'dashtag' = 'word'
  let heredocs: { tag: string; dash: boolean; of: Raw }[] = []

  const endWord = () => {
    if (word === undefined) return
    if (next === 'write') cur.writes.push(word)
    else if (next === 'text') cur.stdin += word
    else if (next === 'tag' || next === 'dashtag') heredocs.push({ tag: word, dash: next === 'dashtag', of: cur })
    else if (next === 'word') cur.words.push(word)
    word = undefined
    next = 'word'
  }
  const endCommand = () => {
    endWord()
    if (cur.words.length || cur.writes.length) commands.push(cur)
    cur = { words: [], writes: [], stdin: '' }
  }
  /** `$(...)` and backticks: kept in the word as written, and read as commands of their own. */
  const substitution = (i: number): number => {
    const end = s[i] === '`' ? endOf(s, '`', i + 1) : closing(s, i + 1)
    // `$((...))` is arithmetic and runs nothing.
    if (!s.startsWith('$((', i)) nested.push(s.slice(s[i] === '`' ? i + 1 : i + 2, end))
    word = (word ?? '') + s.slice(i, end + 1)
    return end
  }

  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (c === '\\') {
      i++
      if (s[i] !== '\n') word = (word ?? '') + (s[i] ?? '')
    } else if (c === "'") {
      const end = endOf(s, "'", i + 1)
      word = (word ?? '') + s.slice(i + 1, end)
      i = end
    } else if (c === '"') {
      word ??= ''
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\' && /["\\$`\n]/.test(s[i + 1] ?? '')) word += s[++i]
        else if (s[i] === '`' || (s[i] === '$' && s[i + 1] === '(')) i = substitution(i)
        else word += s[i]
      }
    } else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
      i = substitution(i)
    } else if (c === '#' && word === undefined) {
      i = endOf(s, '\n', i) - 1
    } else if (c === '\n') {
      endCommand()
      for (const h of heredocs) i = heredocEnd(s, i, h.tag, h.dash, line => (h.of.stdin += `${line}\n`))
      heredocs = []
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
    } else if ((c === '>' || c === '<') && cur.words.includes('[[')) {
      word = (word ?? '') + c // a comparison
    } else if (c === '>' || c === '<' || (c === '&' && s[i + 1] === '>')) {
      // `2>` and `10>`: the number belongs to the redirect, not to the arguments.
      if (word !== undefined && /^\d+$/.test(word)) word = undefined
      endWord()
      const op = /^(&>>?|>>|>\||>&|>\(|>|<<<|<<-|<<|<&|<\(|<)/.exec(s.slice(i, i + 3))?.[0] ?? c
      i += op.length - 1
      if (op === '<(' || op === '>(') i = closing(s, i)
      else if (op === '<<<') next = 'text'
      else if (op === '<<') next = 'tag'
      else if (op === '<<-') next = 'dashtag'
      else if (op.startsWith('<') || (op === '>&' && /[\d-]/.test(s[i + 1] ?? ''))) next = 'skip'
      else next = 'write'
    } else if (c === '(' && s[i + 1] === '(' && word === undefined && cur.words.length === 0) {
      i = closing(s, i)
    } else if (c === '(' || c === ')') {
      endCommand()
      commands.push(c)
    } else if (c === ';' || c === '&' || c === '|') {
      endCommand()
    } else {
      word = (word ?? '') + c
    }
  }
  endCommand()
  return { commands, nested }
}

const withoutWrappers = (words: string[]): string[] => {
  let i = 0
  while (i < words.length) {
    const w = words[i] as string
    if (/^[A-Za-z_]\w*=/.test(w)) i++
    else if (/^(npm|pnpm|yarn|bun)$/.test(w) && /^(dlx|exec|x)$/.test(words[i + 1] ?? '')) i += 2
    else {
      const withValue = WRAPPERS.get(w.replace(/^.*\/(?=.)/, ''))
      if (!withValue) break
      i++
      while (words[i]?.startsWith('-')) if (withValue.test(words[i++] as string)) i++
      if (w === 'timeout') i++ // the duration
    }
  }
  return words.slice(i)
}

/** Shell code given to another shell: `bash -c '...'`, `bash <<EOF`, `eval '...'`. */
const scriptOf = (argv: string[], stdin: string): string | undefined => {
  if (argv[0] === 'eval') return argv.slice(1).join(' ')
  if (!/^(bash|sh|zsh|dash)$/.test(argv[0] ?? '')) return undefined
  const c = argv.findIndex(a => /^-[a-z]*c$/.test(a))
  if (c > 0) return argv[c + 1]
  return argv.slice(1).every(a => a.startsWith('-')) ? stdin : undefined
}

/** The programs a command line runs, in order, each with the folder it runs in. */
export const parseShell = (line: string, cwd: string | undefined, home: string, depth = 0): Command[] => {
  if (line.length > MAX_LENGTH || depth > MAX_DEPTH) return []
  const { commands, nested } = split(line)
  const out: Command[] = []
  let dir: string | undefined = cwd
  const outer: (string | undefined)[] = []
  for (const raw of commands) {
    if (raw === '(') {
      outer.push(dir)
      continue
    }
    if (raw === ')') {
      if (outer.length) dir = outer.pop()
      continue
    }
    const words = withoutWrappers(raw.words).map(w => expandHome(w, home))
    const argv = words.length ? [(words[0] as string).replace(/^.*\/(?=.)/, ''), ...words.slice(1)] : []
    if (argv[0] === 'cd') {
      const to = argv[1] ?? home
      dir = !isNamed(to) || to === '-' ? undefined : to.startsWith('/') || dir !== undefined ? resolvePath(to, dir ?? '/') : undefined
      if (dir !== undefined && dir.length > MAX_PATH) dir = undefined
    }
    out.push({ argv, writes: raw.writes.map(w => expandHome(w, home)), stdin: raw.stdin, dir })
    const script = scriptOf(argv, raw.stdin)
    if (script) out.push(...parseShell(script, dir, home, depth + 1))
  }
  for (const inner of nested) out.push(...parseShell(inner, cwd, home, depth + 1))
  return out
}

/** A git call's subcommand, its arguments and the folder it works in. */
export const gitCall = ({ argv, dir }: Command): { sub: string; args: string[]; dir: string | undefined } | undefined => {
  if (argv[0] !== 'git') return undefined
  let i = 1
  let at = dir
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++] as string
    if (flag === '-C') {
      const to = argv[i++] ?? ''
      at = !isNamed(to) ? undefined : to.startsWith('/') || at !== undefined ? resolvePath(to, at ?? '/') : undefined
    } else if (flag === '-c' || flag === '--git-dir' || flag === '--work-tree') i++
  }
  return { sub: argv[i] ?? '', args: argv.slice(i + 1), dir: at }
}

/** Options with their values: `--a=b`, `--a b`, `-Xb`, `-X b` and `-sXb`, for letters that take a value. */
export const options = (args: readonly string[], lettersWithValue: string): { name: string; value: string }[] => {
  const out: { name: string; value: string }[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      out.push(eq > 0 ? { name: a.slice(0, eq), value: a.slice(eq + 1) } : { name: a, value: args[i + 1] ?? '' })
    } else if (a.startsWith('-')) {
      for (let j = 1; j < a.length; j++) {
        const takesValue = lettersWithValue.includes(a[j] as string)
        out.push({ name: `-${a[j]}`, value: takesValue ? a.slice(j + 1) || (args[++i] ?? '') : '' })
        if (takesValue) break
      }
    }
  }
  return out
}

/** `~/x`, `$HOME/x` and `${HOME}/x` written out, as the shell would. */
export const expandHome = (p: string, home: string): string => p.replace(/^(?:~|\$\{HOME\}|\$HOME)(?=\/|$)/, home)

export const resolvePath = (p: string, cwd: string): string => {
  if (!p.startsWith('/')) p = `${cwd}/${p}`
  const out: string[] = []
  for (const part of p.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return `/${out.join('/')}`
}
