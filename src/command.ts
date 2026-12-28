// What a command line does, read from the text an agent asked its shell to run: the command
// without what only sets it up, and the kind of work it is (tests, build, a wait…).

/** Long enough to tell commands apart and to read in the panel's details. */
const MAX = 240
/** `cat > a.mjs <<'EOF' … EOF`: the body is a file being written, not what runs. */
const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s*(?:\n|$))/g
/** `cd <dir> &&`, `source <file> &&`, `VAR=value`, `timeout 240` and `nice -n 19` in front of a
 *  command only set it up. */
const SETUP =
  /^(?:(?:cd|source|\.|export|set|mkdir)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)(?:\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+))*\s*(?:&&|;)\s*|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|()]*)\s*(?:;|&&)?\s+|timeout\s+\d+[smh]?\s+|nice\s+-n\s+-?\d+\s+|#[^\n;]*;\s*)/

/** One line, without the setup in front or the files written along the way. The same text gives the
 *  same line wherever it was read (`/proc`, an agent's transcript), so the two can be matched. */
export function cleanCommand(text: string): string {
  let command = text
    .replace(HEREDOC, '<<$2$3')
    .replace(/\\\n/g, ' ')
    .replace(/([|&;{(]|\b(?:do|then|else))?[ \t]*\n\s*/g, (_, before: string | undefined) => (before ? `${before} ` : '; '))
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/;$/, '')
  for (let next = command.replace(SETUP, ''); next && next !== command; next = command.replace(SETUP, '')) command = next.trim()
  return command.slice(0, MAX)
}

/** The words that run, without quoted text: `node -e "import playwright"` is a node script, not a
 *  Playwright run. A quoted single word (`"$dir"`, `'lint'`) stays. */
export function skeleton(command: string): string {
  return command.replace(/'([^']*)'|"([^"]*)"/g, (_, single?: string, double?: string) => {
    const inner = single ?? double ?? ''
    return /\s/.test(inner) ? '' : inner
  })
}

export type Work = 'test' | 'build' | 'check' | 'install' | 'server' | 'browser' | 'git' | 'wait' | 'lookup' | 'command'

export const WORK_LABEL = {
  test: 'Testes',
  build: 'Build',
  check: 'Verificação',
  install: 'Instalação',
  server: 'Servidor',
  browser: 'Navegador',
  git: 'Git',
  wait: 'Espera',
  lookup: 'Consulta',
  command: 'Comando'
} as const satisfies Record<Work, string>

const RULES: [Work, RegExp][] = [
  // A wait comes first: what it waits for is another job.
  ['wait', /^(?:sleep\s+\d|until\b|while\b|wait\b|tail\s+-[fF]\b)/],
  ['wait', /^for\b.*\bsleep\s+\d/],
  ['install', /\b(?:bun|npm|pnpm|yarn)\s+(?:install|i|add|ci)\b|\bcargo fetch\b/],
  ['test', /\bplaywright test\b|\bvitest\b|\bjest\b|\b(?:bun|npm|pnpm|yarn|cargo|go)\s+(?:run\s+)?test\b|\btest:\w|\bpytest\b|\.(?:spec|test)\.[jt]sx?\b/],
  ['check', /\bci-local\b|\bfront-check\b|\b(?:ox|es)lint\b|\b(?:vue-)?tsc\b|\brun\s+(?:lint|check|typecheck|format)\b/],
  ['build', /\b(?:tauri|cargo|vite|docker|docker compose)\s+build\b|\brun\s+build\b|\bbuild-desktop\b|\brebuild\b/],
  ['server', /\b(?:run\s+dev|compose\s+up|twr\s+(?:up|front|dev)|vite\s+(?:--port|preview))\b|\bserve\b|\bdev:\w/],
  ['browser', /\bplaywright\b|\bchromium\b|\b(?:screen)?shots?\b|\bshoot\b/],
  ['git', /^(?:git|gh)\b/],
  ['lookup', /^(?:grep|rg|find|ls|cat|head|tail|sed\s+-n|wc|jq|which|curl|awk|ps|pgrep|df|du|stat|docker\s+(?:ps|logs|inspect))\b/]
]

export function workOf(command: string): Work {
  const words = skeleton(command).trim()
  return RULES.find(([, match]) => match.test(words))?.[0] ?? 'command'
}

/** Waits and lookups support other work: they never count as failures nor fill the history. */
export function isMinor(work: Work | undefined): boolean {
  return work === 'wait' || work === 'lookup'
}
