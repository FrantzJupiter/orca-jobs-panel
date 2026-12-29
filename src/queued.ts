// What waits in the queue: the panel says so instead of drawing it as running.
import { commandWords } from './names'
import { runsUnder, type Proc } from './procs'
import type { Job } from './protocol'
import type { Ticket } from './cli/queue'

/** Marks each running job that holds a waiting place: it is the process in the queue, or runs it. */
export function markQueued(jobs: Job[], tickets: Ticket[], procs: Map<number, Proc>, now: number): void {
  const running = tickets.filter((ticket) => ticket.state === 'running')
  for (const ticket of tickets) {
    if (ticket.state !== 'waiting') continue
    const job = jobs.find((job) => job.status === 'running' && job.pid !== undefined && (job.pid === ticket.pid || runsUnder(ticket.pid, job.pid, procs)))
    if (!job) continue
    const [ahead] = running
    const left = ahead?.expectedMs && ahead.runningSince ? ahead.expectedMs - (now - ahead.runningSince) : 0
    job.queued = { since: ticket.order, behind: ahead ? commandWords(ahead.command) : undefined, leftMs: left > 0 ? left : undefined }
    job.estimate = undefined
  }
}
