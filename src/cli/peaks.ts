// What a command used before: its peak memory and how long it took, by repository and command. The
// queue admits by it, so a command that proved light is never held back.
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cleanCommand, skeleton, workOf } from '../command'
import { commandFamily } from '../procs'
import { readJson, stateDir, writeJson } from './paths'

export interface Run {
  mb: number
  ms: number
  at: number
}
export interface Known {
  /** What to set aside: the highest recent peak and a little more. */
  needMb: number
  ms: number
}

/** Below this a command never waits: an ordinary lint or a single test file. */
export const LIGHT_MB = 700
const KEPT = 5
const MARGIN = 1.1
/** Older runs say little about today's code; the command is measured again. */
const FRESH_MS = 30 * 24 * 60 * 60_000
const FAMILIES_KEPT = 400

const PREFIX = /^(?:(?:\S*\/)?heavy\.sh\s+|env(?:\s+\w+=\S*)+\s+|\w+=\S*\s+|timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+|nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+|nohup\s+|time\s+|command\s+)/
const REDIRECT = /\s*(?:\d*|&)(?:>>?|<)(?:&\d|\s*[^\s;&|]+)/g

/** The command itself, without what is put in front of it or where its output goes. */
export function bare(command: string): string {
  let text = cleanCommand(command).replace(REDIRECT, '').trim()
  for (let next = text.replace(PREFIX, ''); next !== text; next = text.replace(PREFIX, '')) text = next
  return text
}

/** The repository a folder is in; a linked worktree counts as the repository it came from. */
export function repositoryOf(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const git = join(dir, '.git')
    try {
      if (statSync(git).isDirectory()) return dir
      return /^gitdir: (.+)\/\.git\/worktrees\//.exec(readFileSync(git, 'utf8'))?.[1] ?? dir
    } catch {
      if (dirname(dir) === dir) return resolve(cwd)
    }
  }
}

export function keyOf(command: string, cwd: string): string {
  return `${repositoryOf(cwd)} | ${commandFamily(bare(command).replace(/['"]/g, ''))}`
}

const file = () => join(stateDir(), 'peaks.json')

function readAll(): Record<string, Run[]> {
  const all = readJson(file())
  return typeof all === 'object' && all !== null && !Array.isArray(all) ? (all as Record<string, Run[]>) : {}
}

export function knownOf(runs: Run[] | undefined, now = Date.now()): Known | undefined {
  const fresh = (Array.isArray(runs) ? runs : []).filter((run) => now - run.at < FRESH_MS)
  if (fresh.length === 0) return undefined
  const times = fresh.map((run) => run.ms).sort((a, b) => a - b)
  return { needMb: Math.round(Math.max(...fresh.map((run) => run.mb)) * MARGIN), ms: times[Math.floor(times.length / 2)] ?? 0 }
}

export function known(command: string, cwd: string): Known | undefined {
  return knownOf(readAll()[keyOf(command, cwd)])
}

/** A run cut short says only that the command needs at least that much, never that it is light. */
export function withRun(runs: Run[] | undefined, run: Run, passed: boolean): Run[] | undefined {
  if (!passed && !(runs?.length && run.mb > Math.max(...runs.map(({ mb }) => mb)))) return runs
  return [run, ...(runs ?? [])].slice(0, KEPT)
}

export function remember(command: string, cwd: string, run: Run, passed: boolean): void {
  const all = readAll()
  const key = keyOf(command, cwd)
  const runs = withRun(all[key], run, passed)
  if (!runs || runs === all[key]) return
  const latest = Object.entries({ ...all, [key]: runs }).sort(([, a], [, b]) => (b[0]?.at ?? 0) - (a[0]?.at ?? 0))
  writeJson(file(), Object.fromEntries(latest.slice(0, FAMILIES_KEPT)))
}

const RUNNERS = /^(?:(?:\S*\/)?(?:bunx?|npm|npx|pnpm|yarn|node|deno|cargo|go|make|just|gradlew?|mvn|pytest|vitest|jest|playwright|(?:vue-)?tsc|eslint|oxlint|vite|tauri|docker)\b|python3?\s+-m\s+pytest\b|(?:(?:ba|z)?sh\s+)?\S*\/?[\w.-]+\.sh\b)/
/** Never ends by itself, or answers at once. */
const NOT_A_RUN = /\s--?(?:watch|ui|help|version)\b/

/** `npm run -s check` is `npm run check`. */
const FLAGS = /\s--?[A-Za-z][\w-]*(?:=\S+)?/g

/** Whether a command nobody measured yet may be heavy: a test, build or check started by its runner. */
export function mayBeHeavy(command: string): boolean {
  const text = bare(command)
  return RUNNERS.test(text) && !NOT_A_RUN.test(text) && ['test', 'build', 'check'].includes(workOf(skeleton(text).replace(FLAGS, '')))
}

export interface Plan {
  queue: boolean
  /** Null until measured: it runs with nothing else from the queue. */
  needMb: number | null
  ms?: number
}

export function planFor(command: string, cwd: string): Plan {
  const past = known(command, cwd)
  if (past) return { queue: past.needMb >= LIGHT_MB, ...past }
  return { queue: mayBeHeavy(command), needMb: null }
}
