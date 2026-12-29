// Jobs known only from what an agent wrote down: what it ran before the plugin was installed, and, where there
// is no /proc (macOS, Windows), everything it runs. Kept apart from the worker so tests give it a home folder.
import { basename } from 'node:path'
import type { Agents, Recorded } from './agents'
import { isWait } from './command'
import { commandFamily } from './procs'
import type { Job } from './protocol'

/** How far back the first read looks: today's work, not a history nobody asked for. */
export const RECORDED_MS = 24 * 60 * 60_000

const NAMES = { claude: 'Claude', codex: 'Codex' }

function jobOfRecord({ agent, sessionId, helper, ask }: Recorded, now: number): Job {
  const cwd = ask.cwd ?? ''
  const where = basename(cwd)
  return {
    path: `proc:${agent}:${sessionId}:${ask.id}`,
    kind: 'file',
    name: ask.command.slice(0, 160),
    family: commandFamily(ask.command.slice(0, 160)),
    dir: cwd,
    status: ask.end ? 'ended' : 'running',
    startedAt: ask.at,
    modifiedAt: ask.end?.at ?? now,
    size: 0,
    lastLine: '',
    steps: [],
    session: { id: `${agent}:${sessionId}`, agent, sessionId, label: where ? `${NAMES[agent]} · ${where}` : NAMES[agent] },
    source: 'process',
    command: ask.command,
    asked: ask.command,
    output: ask.output,
    helper
  }
}

/** The commands that ran for at least `minMs`, newest first. One still going counts only while its session is open. */
export async function recordedJobs(agents: Agents, { now, minMs, running }: { now: number; minMs: number; running: boolean }): Promise<Job[]> {
  const jobs: Job[] = []
  for (const record of await agents.recorded(now - RECORDED_MS)) {
    const { ask } = record
    if (ask.at < now - RECORDED_MS || !ask.command || isWait(ask.command)) continue
    if (ask.end ? ask.end.at === undefined : !running || !record.open) continue
    if ((ask.end?.at ?? now) - ask.at < minMs) continue
    jobs.push(jobOfRecord(record, now))
  }
  return jobs.sort((a, b) => b.modifiedAt - a.modifiedAt)
}
