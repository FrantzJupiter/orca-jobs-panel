// Puts `jobrun --` in front of the heavy commands of a shell line, and leaves the rest of the line as
// it was: the `cd` before one still moves the agent's shell, and the pipe after it still reads it.
// A line this reader does not fully understand (a heredoc, a `case`, an open quote) is not touched.

/** Text after which a new command starts, once any of them were read. */
const KEYWORDS = /^(?:then|do|else|elif|if|while|until|time|!|\{)(?=\s)\s*/
const UNKNOWN = /^(?:case|function|select|coproc)\b/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/
/** They stop at the end of the shell's own job, so they stay in front. */
const STAYS_FIRST = /^(?:nohup|setsid|exec|command)\s+/
/** Lines that already take their place in the queue. */
const QUEUED = /(?:^|[\s/;&|('"])(?:jobrun|longrun|heavy\.sh)(?=["'\s]|$)/

/** Index after the quote, substitution or group that starts at `at`; -1 when it never closes. */
function skip(text: string, at: number): number {
  const char = text[at]
  if (char === "'") return text.indexOf("'", at + 1) + 1 || -1
  if (char === '`') {
    for (let i = at + 1; i < text.length; i++) {
      if (text[i] === '\\') i++
      else if (text[i] === '`') return i + 1
    }
    return -1
  }
  const close = char === '"' ? '"' : text.startsWith('${', at) ? '}' : ')'
  for (let i = at + (char === '"' || char === '(' ? 1 : 2); i < text.length; ) {
    const here = text[i]
    if (here === '\\') i += 2
    else if (here === close) return i + 1
    else if (here === '`' || text.startsWith('$(', i) || text.startsWith('${', i) || (close !== '"' && (here === '"' || here === "'")) || (close === ')' && here === '(')) {
      i = skip(text, i)
      if (i < 0) return -1
    } else i++
  }
  return -1
}

/** Where each simple command starts and ends, or null when the line is not understood. */
export function commandsIn(text: string): { start: number; end: number }[] | null {
  const found: { start: number; end: number }[] = []
  let start = 0
  const cut = (end: number, next: number) => {
    if (text.slice(start, end).trim()) found.push({ start, end })
    start = next
  }
  for (let i = 0; i < text.length; ) {
    const char = text[i] ?? ''
    const fresh = !text.slice(start, i).trim()
    if (char === '\\') i += 2
    else if (char === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1] ?? ''))) {
      const end = text.indexOf('\n', i)
      cut(i, end < 0 ? text.length : end)
      i = start
    } else if (text.startsWith('<<', i)) {
      if (!text.startsWith('<<<', i)) return null
      i += 3
    } else if (char === "'" || char === '"' || char === '`' || /^(?:\$[({]|[<>]\()/.test(text.slice(i, i + 2))) {
      i = skip(text, i)
      if (i < 0) return null
    } else if (char === '(' || char === ')') {
      // A group; anywhere else it is an array or a function.
      if (char === '(' && !fresh) return null
      cut(i, i + 1)
      i++
    } else if (char === '&' && (/[<>]/.test(text[i - 1] ?? '') || text[i + 1] === '>')) i++
    else if (/[;&|\n]/.test(char)) {
      const length = /^(?:&&|\|\||\|&)/.test(text.slice(i, i + 2)) ? 2 : 1
      cut(i, i + length)
      i += length
    } else i++
  }
  cut(text.length, text.length)
  return found
}

/** The line with `prefix` before each command `heavy` picks, or null when there is nothing to change. */
export function wrapHeavy(text: string, prefix: string, heavy: (command: string) => boolean): string | null {
  if (QUEUED.test(text)) return null
  const commands = commandsIn(text)
  if (!commands) return null
  let out = ''
  let copied = 0
  let changed = false
  for (const { start, end } of commands) {
    let at = start + (/^\s*/.exec(text.slice(start, end))?.[0].length ?? 0)
    if (UNKNOWN.test(text.slice(at, end))) return null
    for (;;) {
      const rest = text.slice(at, end)
      const first = (KEYWORDS.exec(rest) ?? STAYS_FIRST.exec(rest))?.[0].length
      if (first) {
        at += first
        continue
      }
      const name = ASSIGNMENT.exec(rest)?.[0].length
      if (!name) break
      let i = at + name
      while (i < end && !/\s/.test(text[i] ?? '')) {
        i = /["'`]/.test(text[i] ?? '') || /^\$[({]/.test(text.slice(i, i + 2)) ? skip(text, i) : i + (text[i] === '\\' ? 2 : 1)
        if (i < 0) return null
      }
      at = i + (/^\s*/.exec(text.slice(i, end))?.[0].length ?? 0)
    }
    if (!heavy(text.slice(at, end).trim())) continue
    out += `${text.slice(copied, at)}${prefix}`
    copied = at
    changed = true
  }
  return changed ? out + text.slice(copied) : null
}
