// What a shell line actually runs: one argv per simple command. Quotes,
// backslash escapes, command separators and heredoc bodies are honoured, so a
// command named inside a quoted argument or a heredoc never reads as a command
// of its own. Deliberately small: it reads a line, it does not run one.

const SEPARATORS = new Set([';', '&', '|', '(', ')', '\n'])

type Heredoc = { delimiter: string; stripTabs: boolean }

const isAssignment = (word: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)

// argv without the leading VAR=value assignments and the `command` builtin.
export const commandWords = (argv: readonly string[]): string[] => {
  let i = 0
  while (i < argv.length && isAssignment(argv[i] ?? '')) i += 1
  if (argv[i] === 'command') i += 1

  return argv.slice(i)
}

export function splitCommands(line: string): string[][] {
  const commands: string[][] = []
  let argv: string[] = []
  let word = ''
  let inWord = false
  let heredocs: Heredoc[] = []

  const endWord = (): void => {
    if (inWord) {
      argv.push(word)
      word = ''
      inWord = false
    }
  }
  const endCommand = (): void => {
    endWord()
    if (argv.length > 0) commands.push(argv)
    argv = []
  }

  let i = 0
  while (i < line.length) {
    const c = line.charAt(i)

    // A backslash-newline continues the line; any other backslash escapes the
    // next character out of quoting.
    if (c === '\\') {
      const next = line.charAt(i + 1)
      if (next === '\n') {
        i += 2
        continue
      }
      if (next) {
        word += next
        inWord = true
        i += 2
        continue
      }
      i += 1
      continue
    }

    if (c === "'") {
      const close = line.indexOf("'", i + 1)
      word += close === -1 ? line.slice(i + 1) : line.slice(i + 1, close)
      inWord = true
      i = close === -1 ? line.length : close + 1
      continue
    }

    // A backslash keeps its meaning inside double quotes, and so does the quote
    // it protects: scan for the real closing quote.
    if (c === '"') {
      let j = i + 1
      while (j < line.length && line.charAt(j) !== '"') {
        const next = line.charAt(j + 1)
        if (line.charAt(j) === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
          word += next
          j += 2
          continue
        }
        if (line.charAt(j) === '\\' && next === '\n') {
          j += 2
          continue
        }
        word += line.charAt(j)
        j += 1
      }
      inWord = true
      i = j < line.length ? j + 1 : line.length
      continue
    }

    // A heredoc's body is input, never a command: remember its delimiter and
    // skip the body when the line ends.
    if (c === '<' && line.charAt(i + 1) === '<' && line.charAt(i + 2) !== '<') {
      endWord()
      i += 2
      let stripTabs = false
      if (line.charAt(i) === '-') {
        stripTabs = true
        i += 1
      }
      while (line.charAt(i) === ' ' || line.charAt(i) === '\t') i += 1
      const quote = line.charAt(i) === "'" || line.charAt(i) === '"' ? line.charAt(i) : ''
      let delimiter = ''
      if (quote) {
        i += 1
        while (i < line.length && line.charAt(i) !== quote) {
          if (line.charAt(i) === '\\' && quote === '"') i += 1
          delimiter += line.charAt(i)
          i += 1
        }
        i += 1
      } else {
        while (i < line.length && !/[\s;&|()<>]/.test(line.charAt(i))) {
          delimiter += line.charAt(i)
          i += 1
        }
      }
      if (delimiter) heredocs.push({ delimiter, stripTabs })
      continue
    }

    if (c === '\n') {
      endCommand()
      i += 1
      for (const heredoc of heredocs) {
        while (i <= line.length) {
          const newline = line.indexOf('\n', i)
          const raw = newline === -1 ? line.slice(i) : line.slice(i, newline)
          const text = heredoc.stripTabs ? raw.replace(/^\t+/, '') : raw
          i = newline === -1 ? line.length : newline + 1
          if (text === heredoc.delimiter || newline === -1) break
        }
      }
      heredocs = []
      continue
    }

    if (c === '#' && !inWord) {
      const newline = line.indexOf('\n', i)
      i = newline === -1 ? line.length : newline
      continue
    }

    if (SEPARATORS.has(c)) {
      endCommand()
      i += 1
      continue
    }

    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i += 1
      continue
    }

    word += c
    inWord = true
    i += 1
  }
  endCommand()

  return commands
}

export type ClaimWord = { ref: string; holder: string | null }

const holderIn = (words: readonly string[]): string | null => {
  const at = words.indexOf('--holder')
  if (at !== -1) return words[at + 1] ?? null
  const inline = words.find(w => w.startsWith('--holder='))
  if (inline === undefined) return null

  return inline.slice('--holder='.length) || null
}

// The last `sb issue claim <ref>` the line actually runs, if any. The ref sits
// right after the verb; a flag there fails closed.
export const claimIn = (commands: readonly string[][]): ClaimWord | null => {
  let found: ClaimWord | null = null
  for (const argv of commands) {
    const words = commandWords(argv)
    if (words[0] !== 'sb' || words[1] !== 'issue' || words[2] !== 'claim') continue
    const ref = words[3]
    if (!ref || ref.startsWith('-')) continue
    found = { ref, holder: holderIn(words) }
  }

  return found
}

export type MergeWord = { number: string | null }

// The last `gh pr merge [<number|url>]` the line actually runs, if any. A
// target that starts with '-' is a flag, not a PR: it carries no number, so
// `gh pr merge --repo=acme/app2` reports a bare merge, never PR #2.
export const mergeIn = (commands: readonly string[][]): MergeWord | null => {
  let found: MergeWord | null = null
  for (const argv of commands) {
    const words = commandWords(argv)
    if (words[0] !== 'gh' || words[1] !== 'pr' || words[2] !== 'merge') continue
    const target = words[3]
    const number = !target || target.startsWith('-') ? null : (/(\d+)\/?$/.exec(target)?.[1] ?? null)
    found = { number }
  }

  return found
}
