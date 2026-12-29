// The queue every agent and terminal of this user shares. Each heavy command is one file, written
// by the process that runs it, so nothing has to be running for the queue to work and a process that
// dies leaves only a file the next one removes.
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { birthOf, readMemory, type Memory } from './memory'
import { queueDir, readJson, writeJson } from './paths'

export interface Ticket {
  pid: number
  birth?: string
  /** Its place: the time it arrived. */
  order: number
  command: string
  cwd: string
  /** Who asked for it: `Claude · core`. */
  who?: string
  /** Null until measured. */
  needMb: number | null
  /** What is set aside for it now: it follows a command that outgrows what was expected. */
  reservedMb?: number
  /** Runs with nothing else from the queue: asked for, or nobody measured it and no ceiling holds it. */
  alone: boolean
  expectedMs?: number
  state: 'waiting' | 'running'
  runningSince?: number
  currentMb: number
  /** Waits for memory that nothing in the queue holds, so the ones behind it may pass. */
  stuck?: boolean
}

export type Reason = 'ahead' | 'alone' | 'cpu' | 'memory' | 'pressure'
export type Decision = { go: true } | { go: false; reason: Reason; needMb: number; usableMb?: number }

/** What a command nobody measured must find free, and what is first set aside for it. */
export const UNKNOWN_MB = 2048
const CORES_PER_JOB = 4
const PRESSURE_LIMIT = 10
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 5_000

/** What to set aside for a command that uses `currentMb` now: a measured one that outgrows its peaks gets a
 *  quarter more than it uses, and one nobody measured gets half more, before it reaches what it had. */
export function reservationMb(needMb: number | null, currentMb: number): number {
  if (needMb === null) return Math.round(Math.max(UNKNOWN_MB, currentMb * 1.5))
  return Math.round(currentMb > needMb ? currentMb * 1.25 : needMb)
}

/** What the running commands are still expected to grow by. */
export function growthMb(running: Ticket[]): number {
  return running.reduce((sum, ticket) => sum + Math.max(0, (ticket.reservedMb ?? ticket.needMb ?? 0) - ticket.currentMb), 0)
}

/** Whether `own` may start now, beside the tickets of the others. */
export function decide(own: Pick<Ticket, 'order' | 'needMb' | 'alone'>, others: Ticket[], memory: Memory | undefined, cores: number): Decision {
  const running = others.filter((ticket) => ticket.state === 'running')
  const needMb = own.needMb ?? UNKNOWN_MB
  const usableMb = memory && Math.max(0, memory.availableMb - memory.floorMb - growthMb(running))
  const wait = (reason: Reason): Decision => ({ go: false, reason, needMb, ...(usableMb === undefined ? {} : { usableMb }) })
  if (others.some((ticket) => ticket.state === 'waiting' && ticket.order < own.order && !ticket.stuck)) return wait('ahead')
  if (running.length > 0 && (own.alone || !memory || running.some((ticket) => ticket.alone))) return wait('alone')
  if (running.length >= Math.max(1, Math.floor(cores / CORES_PER_JOB))) return wait('cpu')
  if (usableMb !== undefined && needMb > usableMb) return wait('memory')
  if (running.length > 0 && memory && memory.pressure > PRESSURE_LIMIT) return wait('pressure')
  return { go: true }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function alive(ticket: Ticket): boolean {
  if (ticket.birth) return birthOf(ticket.pid) === ticket.birth
  try {
    process.kill(ticket.pid, 0)
    return true
  } catch {
    return false
  }
}

function isTicket(value: unknown): value is Ticket {
  return typeof value === 'object' && value !== null && 'pid' in value && typeof value.pid === 'number' && 'order' in value && 'state' in value
}

const fileOf = (dir: string, pid: number) => join(dir, `${pid}.json`)

/** The tickets of processes that still run, in order. */
export function readTickets(dir = queueDir()): Ticket[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const tickets: Ticket[] = []
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    const ticket = readJson(join(dir, name))
    if (!isTicket(ticket)) continue
    if (alive(ticket)) tickets.push(ticket)
    else rmSync(join(dir, name), { force: true })
  }
  return tickets.sort((a, b) => a.order - b.order || a.pid - b.pid)
}

/** One process decides at a time, or two would take the same free memory. */
async function locked<T>(dir: string, action: () => T): Promise<T> {
  const lock = join(dir, 'lock')
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; ) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          // Renamed first: of two processes that find it stale, only one removes it.
          const old = `${lock}.${process.pid}`
          renameSync(lock, old)
          rmSync(old, { recursive: true, force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > deadline) throw new Error('the queue is locked')
      await sleep(20)
    }
  }
  try {
    return action()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

export class Place {
  private readonly dir: string
  readonly ticket: Ticket

  constructor(ticket: Omit<Ticket, 'pid' | 'birth' | 'order' | 'state' | 'currentMb'>, dir = queueDir()) {
    this.dir = dir
    this.ticket = { ...ticket, pid: process.pid, birth: birthOf(process.pid), order: Date.now(), state: 'waiting', currentMb: 0 }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.save()
  }

  private save(): void {
    writeJson(fileOf(this.dir, this.ticket.pid), this.ticket)
  }

  /** Starts the command when it may, and says why not otherwise. */
  tryStart(): Promise<{ decision: Decision; others: Ticket[] }> {
    return locked(this.dir, () => {
      const others = readTickets(this.dir).filter((ticket) => ticket.pid !== this.ticket.pid)
      const decision = decide(this.ticket, others, readMemory(), cpus().length)
      const stuck = !decision.go && decision.reason === 'memory' && !others.some((ticket) => ticket.state === 'running')
      if (decision.go) Object.assign(this.ticket, { state: 'running', runningSince: Date.now(), stuck: false, reservedMb: reservationMb(this.ticket.needMb, 0) })
      if (decision.go || stuck !== Boolean(this.ticket.stuck)) {
        this.ticket.stuck = stuck
        this.save()
      }
      return { decision, others }
    })
  }

  measured(currentMb: number): void {
    this.ticket.currentMb = currentMb
    // Never smaller again: what it used once it may use again.
    this.ticket.reservedMb = Math.max(this.ticket.reservedMb ?? 0, reservationMb(this.ticket.needMb, currentMb))
    this.save()
  }

  leave(): void {
    rmSync(fileOf(this.dir, this.ticket.pid), { force: true })
  }
}
