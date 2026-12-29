// Puts `jobrun --` in front of the heavy commands of a shell line, and leaves the rest of the line as
// it was: the `cd` before one still moves the agent's shell, and the pipe after it still reads it.
// A line the reader does not fully understand (a heredoc, a `case`, an open quote) is not touched.
import { commandsIn, KEYWORDS, skip } from '../shell'

const UNKNOWN = /^(?:case|function|select|coproc)\b/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/
/** They stop at the end of the shell's own job, so they stay in front. */
const STAYS_FIRST = /^(?:nohup|setsid|exec|command)\s+/
/** Lines that already take their place in the queue. */
const QUEUED = /(?:^|[\s/;&|('"])(?:jobrun|longrun|heavy\.sh)(?=["'\s]|$)/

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
