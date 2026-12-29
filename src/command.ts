// What a command line does, read from the text an agent asked its shell to run: the command
// without what only sets it up, and the kind of work it is (tests, build, a wait…).
import { commandsIn, KEYWORDS } from './shell'

/** Long enough to tell commands apart and to read in the panel's details. */
const MAX = 240
/** `cat > a.mjs <<'EOF' … EOF`: the body is a file being written, not what runs. */
const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s*(?:\n|$))/g
/** What the queue's hook puts in front of a heavy command (`answer` in cli/hook.ts); the agent's own
 *  record has the line without it. */
const HOOKED = /(?<![\w/.-])jobrun (?:--wait \d+ )?-- /g
/** `cd <dir> || exit 1;`, `source <file> >/dev/null 2>&1 &&`, `VAR=value`, `timeout 240` and
 *  `nice -n 19` in front of a command only set it up. */
const SETUP =
  /^(?:(?:cd|source|\.|export|set|mkdir)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)(?:\s+(?:"[^"]*"|'[^']*'|\d*>&\d|[^\s;&|]+))*\s*(?:\|\|\s*exit(?:\s+\d+)?\s*)?(?:&&|;)\s*|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|()]*)\s*(?:;|&&)?\s+|timeout\s+\d+[smh]?\s+|nice\s+-n\s+-?\d+\s+|#[^\n;]*;\s*)/

/** One line, without the setup in front or the files written along the way. The same text gives the
 *  same line wherever it was read (`/proc`, an agent's transcript), so the two can be matched. */
export function cleanCommand(text: string): string {
  let command = text
    .replace(HOOKED, '')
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
  // By its program: the test files it is given are only read.
  ['check', /^(?:(?:bunx|npx|pnpm|yarn)\s+|\S*\/)?(?:biome|(?:ox|es)lint|(?:vue-)?tsc)\b/],
  ['install', /\b(?:bun|npm|pnpm|yarn)\s+(?:install|i|add|ci)\b|\bcargo fetch\b/],
  ['test', /\bplaywright test\b|\bvitest\b|\bjest\b|\b(?:bun|npm|pnpm|yarn|cargo|go)\s+(?:run\s+)?test\b|\btest:\w|\bpytest\b|\.(?:spec|test)\.[jt]sx?\b/],
  ['check', /\bci-local\b|\bfront-check\b|\b(?:ox|es)lint\b|\b(?:vue-)?tsc\b|\brun\s+(?:lint|check|typecheck|format)\b/],
  ['build', /\b(?:tauri|cargo|vite|docker|docker compose)\s+build\b|\brun\s+build\b|\bbuild-desktop\b|\brebuild\b/],
  ['server', /\b(?:run\s+dev|compose\s+up|vite\s+(?:--port|preview))\b|\bserve\b|\bdev:\w/],
  ['browser', /\bplaywright\b|\bchromium\b|\b(?:screen)?shots?\b|\bshoot\b/],
  ['git', /^(?:git|gh)\b/],
  ['lookup', /^(?:grep|rg|find|ls|cat|head|tail|sed\s+-n|wc|jq|which|curl|awk|ps|pgrep|df|du|stat|docker\s+(?:ps|logs|inspect))\b/]
]

/** A command asked to take its place in the queue: `jobrun -n app -- `. */
const QUEUED = /^(?:\S*\/)?(?:jobrun|longrun\s+run)\s+(?:.*?\s)??--\s+/

/** `jobrun -n app -- bun test` → `bun test`. */
export function unqueued(command: string): string {
  return command.replace(QUEUED, '')
}

function kindOf(command: string): Work {
  const words = skeleton(unqueued(command)).trim()
  return RULES.find(([, match]) => match.test(words))?.[0] ?? 'command'
}

/** Waits and lookups support other work: they never count as failures nor fill the history. */
export function isMinor(work: Work | undefined): boolean {
  return work === 'wait' || work === 'lookup'
}

const PREFIX = /^(?:(?:\S*\/)?heavy\.sh\s+|env(?:\s+\w+=\S*)+\s+|\w+=\S*\s+|timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+|nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+|nohup\s+|time\s+|command\s+)/
const REDIRECT = /\s*(?:\d*|&)(?:>>?|<)(?:&\d|\s*[^\s;&|]+)/g

/** The command itself, without what is put in front of it or where its output goes. */
export function bare(command: string): string {
  let text = cleanCommand(command).replace(REDIRECT, '').trim()
  for (let next = text.replace(PREFIX, ''); next !== text; next = text.replace(PREFIX, '')) text = next
  return text
}

const RUNNERS = /^(?:(?:\S*\/)?(?:bunx?|npm|npx|pnpm|yarn|node|deno|cargo|go|make|just|gradlew?|mvn|pytest|vitest|jest|playwright|(?:vue-)?tsc|eslint|oxlint|vite|tauri|docker)\b|python3?\s+-m\s+pytest\b|(?:(?:ba|z)?sh\s+)?\S*\/?[\w.-]+\.sh\b)/
/** Never ends by itself, or answers at once. */
const NOT_A_RUN = /\s--?(?:watch|ui|help|version)\b/
/** A check that takes a few MB, whatever it is given. */
const LIGHT = /^(?:(?:bunx|npx|pnpm|yarn)\s+|\S*\/)?biome\b/

/** `npm run -s check` is `npm run check`. */
const FLAGS = /\s--?[A-Za-z][\w-]*(?:=\S+)?/g

/** Whether a command nobody measured yet may be heavy: a test, build or check started by its runner. */
export function mayBeHeavy(command: string): boolean {
  const text = bare(command)
  return RUNNERS.test(text) && !NOT_A_RUN.test(text) && !LIGHT.test(text) && ['test', 'build', 'check'].includes(kindOf(text.replace(FLAGS, '')))
}

const SLEEPS = /\bsleep\s+\d/
const POLLS = /\b(?:pgrep|seq|while|until)\b/

/** The first command of a line that is work of its own: queued, or a test, build or check. */
function workIn(line: string): string | undefined {
  const parts = commandsIn(line)?.map(({ start, end }) => {
    let part = line.slice(start, end).trim()
    for (let next = part.replace(KEYWORDS, ''); next !== part; next = part.replace(KEYWORDS, '')) part = next
    return part
  })
  return parts?.find((part) => QUEUED.test(part) || mayBeHeavy(part))
}

/** What a line is for: of one that waits first (`until …; do sleep 5; done; bun test`), what it waits to run. */
export function mainCommand(line: string): string {
  return (SLEEPS.test(line) && workIn(line)) || line
}

/** An agent polling for something else to finish (`while pgrep …; do sleep 10; done; tail log`): the
 *  thing it waits on is the job, the loop is not another one. */
export function isWait(line: string): boolean {
  return SLEEPS.test(line) && POLLS.test(line) && !workIn(line)
}

export function workOf(line: string): Work {
  return kindOf(mainCommand(line))
}
