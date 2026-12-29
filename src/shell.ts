// Reads a shell line far enough to tell its commands apart, with quotes, substitutions and groups kept whole.
// It is no shell: what it does not fully understand (a heredoc, a `case`, an open quote) it says so.

/** Text after which a new command starts, once any of them were read. */
export const KEYWORDS = /^(?:then|do|else|elif|if|while|until|time|!|\{)(?=\s)\s*/

/** Index after the quote, substitution or group that starts at `at`; -1 when it never closes. */
export function skip(text: string, at: number): number {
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
