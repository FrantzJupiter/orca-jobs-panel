// What a command used before: its peak memory and how long it took, by repository and command. The
// queue admits by it, so a command that proved light is never held back.
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { bare, mayBeHeavy } from '../command'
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

/** The repository a folder is in; a linked worktree counts as the repository it came from. */
export function repositoryOf(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const git = join(dir, '.git')
    try {
      if (statSync(git).isDirectory()) return dir
      const linked = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/i.exec(readFileSync(git, 'utf8'))?.[1]
      return linked ? resolve(linked) : dir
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
