// What the queue did, one line per queued run, on this machine only: how long it waited, what was set
// aside, what it used, and whether the ceiling ended it. `longrun report` adds it up.
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { duration } from '../format'
import { stateDir } from './paths'

export interface Entry {
  at: number
  command: string
  waitedMs: number
  why?: string
  /** Null when nobody had measured it. */
  needMb: number | null
  reservedMb: number
  peakMb: number
  ceilingMb?: number
  ms: number
  code: number
  hit?: boolean
}

const MAX_BYTES = 1_000_000
const file = () => join(stateDir(), 'runs.jsonl')

export function record(entry: Entry): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  if ((statSync(file(), { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) {
    const lines = readFileSync(file(), 'utf8').split('\n')
    writeFileSync(file(), lines.slice(Math.floor(lines.length / 2)).join('\n'))
  }
  appendFileSync(file(), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

export function readEntries(since: number): Entry[] {
  let text: string
  try {
    text = readFileSync(file(), 'utf8')
  } catch {
    return []
  }
  return text.split('\n').flatMap((line) => {
    try {
      const entry = JSON.parse(line) as Entry
      return entry.at >= since ? [entry] : []
    } catch {
      return []
    }
  })
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

export function reportText(entries: Entry[]): string {
  if (entries.length === 0) return 'No queued runs in the last 7 days.'
  const waited = entries.filter((entry) => entry.waitedMs >= 1000)
  const over = entries.filter((entry) => entry.needMb !== null && entry.peakMb > entry.needMb)
  const hits = entries.filter((entry) => entry.hit)
  const total = waited.reduce((sum, entry) => sum + entry.waitedMs, 0)
  return [
    `Last 7 days: ${entries.length} queued runs, ${entries.filter((entry) => entry.needMb === null).length} never measured before`,
    `Waited: ${waited.length} runs${waited.length ? `, ${duration(total)} in all, ${duration(Math.max(...waited.map((entry) => entry.waitedMs)))} at most` : ''}`,
    `Used more than was set aside: ${over.length}`,
    `Ended by the memory ceiling: ${hits.length}`,
    ...hits.slice(-5).map((entry) => `  ${new Date(entry.at).toLocaleString()}  ${gb(entry.ceilingMb ?? 0)}  ${entry.command.slice(0, 80)}`)
  ].join('\n')
}
