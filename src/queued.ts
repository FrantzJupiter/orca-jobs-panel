// What waits in the queue: the panel says so instead of drawing it as running.
import { commandWords } from './names'
import { runsUnder, type Proc } from './procs'
import type { Job, Queue } from './protocol'
import type { Memory } from './cli/memory'
import { decide, growthMb, orderedTickets, readQueuePaused, type GpuStatus, type Ticket } from './cli/queue'

/** The job a ticket belongs to: it is the process in the queue, or runs it. */
function jobFor({ pid }: Ticket, jobs: Job[], procs: Map<number, Proc>): Job | undefined {
  return jobs.find((job) => job.status === 'running' && job.pid !== undefined && (job.pid === pid || runsUnder(pid, job.pid, procs)))
}

/** The whole queue for the panel, with each command named as its own card is. */
export function queueOf(tickets: Ticket[], jobs: Job[], procs: Map<number, Proc>, memory: Memory | undefined, cores: number, now: number, gpu?: GpuStatus, cpuPercent?: number, paused = readQueuePaused()): Queue {
  tickets = orderedTickets(tickets)
  const running = tickets.filter((ticket) => ticket.state === 'running')
  const waiting = tickets.filter((ticket) => ticket.state === 'waiting')
  return {
    usableMb: memory && Math.max(0, memory.availableMb - memory.floorMb - growthMb(running)),
    paused,
    ...(gpu ? { gpu } : {}),
    entries: [...running, ...waiting].map((ticket) => {
      const { pid, who, state, order, runningSince, expectedMs, currentMb, reservedMb, command, cwd } = ticket
      const entry = { pid, who, state, order, command, cwd, expectedMs, reservedMb, title: ticket.name || jobFor(ticket, jobs, procs)?.title || commandWords(command, cwd), usedMb: currentMb, ...(ticket.resource ? { resource: ticket.resource, vramMb: ticket.vramMb } : {}) }
      if (state === 'running') {
        const since = runningSince ?? order
        return { ...entry, since, leftMs: expectedMs ? Math.max(0, expectedMs - (now - since)) : undefined }
      }
      const decision = decide(ticket, tickets.filter((other) => other !== ticket), memory, cores, gpu, cpuPercent, paused)
      if (decision.go) return { ...entry, since: order }
      const reason = decision.reason === 'alone' && ticket.alone ? 'self-alone' : decision.reason
      return { ...entry, since: order, reason, needMb: decision.needMb }
    })
  }
}

/** Marks each running job that holds a waiting place. */
export function markQueued(jobs: Job[], tickets: Ticket[], procs: Map<number, Proc>, now: number, queue?: Queue): void {
  const jobOf = (ticket: Ticket) => jobFor(ticket, jobs, procs)
  const ahead = tickets.find((ticket) => ticket.state === 'running')
  // By the name its own card has.
  const behind = ahead && (jobOf(ahead)?.title ?? commandWords(ahead.command))
  const left = ahead?.expectedMs && ahead.runningSince ? ahead.expectedMs - (now - ahead.runningSince) : 0
  for (const ticket of tickets) {
    const job = ticket.state === 'waiting' ? jobOf(ticket) : undefined
    if (!job) continue
    const reason = queue?.entries.find((entry) => entry.pid === ticket.pid)?.reason
    job.queued = { since: ticket.order, behind, leftMs: left > 0 ? left : undefined, ...(reason ? { reason } : {}) }
    job.estimate = undefined
  }
}
