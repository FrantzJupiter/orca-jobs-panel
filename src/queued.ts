// What waits in the queue: the panel says so instead of drawing it as running.
import { commandWords } from './names'
import { runsUnder, type Proc } from './procs'
import type { Job } from './protocol'
import type { Ticket } from './cli/queue'

/** Marks each running job that holds a waiting place: it is the process in the queue, or runs it. */
export function markQueued(jobs: Job[], tickets: Ticket[], procs: Map<number, Proc>, now: number): void {
  const jobOf = ({ pid }: Ticket) =>
    jobs.find((job) => job.status === 'running' && job.pid !== undefined && (job.pid === pid || runsUnder(pid, job.pid, procs)))
  const ahead = tickets.find((ticket) => ticket.state === 'running')
  // By the name its own card has.
  const behind = ahead && (jobOf(ahead)?.title ?? commandWords(ahead.command))
  const left = ahead?.expectedMs && ahead.runningSince ? ahead.expectedMs - (now - ahead.runningSince) : 0
  for (const ticket of tickets) {
    const job = ticket.state === 'waiting' ? jobOf(ticket) : undefined
    if (!job) continue
    job.queued = { since: ticket.order, behind, leftMs: left > 0 ? left : undefined }
    job.estimate = undefined
  }
}
