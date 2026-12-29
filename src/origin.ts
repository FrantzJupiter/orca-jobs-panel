// Puts on each job what its agent said of it: the conversation, what the command is for and, once
// it ended, the exit code. Kept apart from reading logs, which knows nothing of agents.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Agents } from './agents'
import { cleanCommand } from './command'
import { ended, reasonOf } from './jobs'
import { ruleOf, type NameRule } from './names'
import type { Job } from './protocol'

/** The output file of a Claude command names its session: …/<session>/tasks/<id>.output. */
const TASK_FILE = /\/([0-9a-f-]{36})\/tasks\/[^/]+\.output$/
/** How long after a command ended its result may still be on its way to the transcript. */
const SETTLE_MS = 12_000

const repos = new Map<string, string>()

/** The repository a folder is in, by name; outside of one, the folder's last two parts. */
export function whereOf(dir: string): string {
  if (!dir) return ''
  const known = repos.get(dir)
  if (known !== undefined) return known
  let name = ''
  for (let at = dir; at !== dirname(at) && at !== homedir(); at = dirname(at)) {
    if (!existsSync(join(at, '.git'))) continue
    name = basename(at)
    break
  }
  name ||= dir === homedir() ? '~' : dir.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
  repos.set(dir, name)
  return name
}

/** Ended a moment ago with no result yet, though its agent will write one. */
export function unsettled(job: Job, now: number): boolean {
  const agent = job.session?.agent
  return job.status === 'ended' && job.exitCode === undefined && (agent === 'claude' || agent === 'codex') && now - job.modifiedAt < SETTLE_MS
}

/** `own`: the user's naming rules, which win over what the agent wrote. */
export function describeJobs(jobs: Job[], agents: Agents, own: NameRule[]): void {
  agents.begin()
  for (const job of jobs) {
    // A log's folder is where logs go, not where the command ran.
    const ranIn = job.source === 'process' ? job.dir : job.cwd
    if (ranIn) job.where = whereOf(ranIn)
    const session = job.session
    if (!session?.agent) continue
    const pid = Number(session.id.split(':')[1])
    if (session.agent === 'claude') {
      session.sessionId ??= TASK_FILE.exec(job.output ?? '')?.[1] ?? (pid ? agents.sessionOfPid(pid, job.startedAt) : undefined)
    }
    if (!session.sessionId) continue
    const command = job.asked ?? cleanCommand(job.command ?? '')
    const { title, ask, helper } = agents.origin(session.agent, session.sessionId, command, job.shell?.startedAt ?? job.startedAt)
    session.title = title ?? session.title
    job.helper = helper ?? job.helper
    if (ask) job.asked = ask.command
    if (ask?.description && !ruleOf(job, own)) job.title = ask.description
    // The agent's record of the end beats what the output seems to say; a wrapper's own code beats both.
    if (ask?.end && job.source === 'process' && job.exitCode === undefined && job.status !== 'running' && job.status !== 'cancelled') {
      const text = ask.end.text || (/exit(ed)? (with )?code/i.test(job.lastLine) ? '' : job.lastLine)
      if (ask.end.exitCode !== undefined) Object.assign(job, ended(job, ask.end.exitCode, text))
      else if (ask.end.status) {
        job.status = ask.end.status
        job.reason = job.status === 'failed' ? reasonOf(text) : undefined
      }
      if (job.status !== 'failed') job.reason = undefined
    }
  }
}
