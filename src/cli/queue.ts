// The queue every agent and terminal of this user shares. Each heavy command is one file, written
// by the process that runs it, so nothing has to be running for the queue to work and a process that
// dies leaves only a file the next one removes.
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { cpus } from 'node:os'
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { join } from 'node:path'
import { birthOf, readMemory, type Memory } from './memory'
import { queueDir, readJson, writeJson } from './paths'
import { processCreationTime } from './gpu'

export interface Ticket {
  pid: number
  birth?: string
  /** OS process creation time, used to distinguish a reused PID on Windows. */
  processStartedAt?: number
  /** Its place: the time it arrived. */
  order: number
  /** Mutable position among waiting tickets. `order` remains the original arrival timestamp and identity. */
  position?: number
  resource?: 'cpu' | 'gpu'
  vramMb?: number
  command: string
  name?: string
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

export type Reason = 'ahead' | 'alone' | 'cpu' | 'memory' | 'pressure' | 'gpu-busy' | 'gpu-memory' | 'paused'
export type Decision = { go: true } | { go: false; reason: Reason; needMb: number; usableMb?: number }

/** What a command nobody measured must find free, and what is first set aside for it. */
export const UNKNOWN_MB = 2048
export interface GpuStatus { name: string; freeMb: number; totalMb: number; utilization?: number }
const ticketPosition = (ticket: Pick<Ticket, 'order' | 'position'>) => ticket.position ?? ticket.order
const comparePlace = (a: Pick<Ticket, 'order' | 'position'> & Partial<Pick<Ticket, 'pid'>>, b: Pick<Ticket, 'order' | 'position'> & Partial<Pick<Ticket, 'pid'>>) => ticketPosition(a) - ticketPosition(b) || a.order - b.order || (a.pid ?? Number.MAX_SAFE_INTEGER) - (b.pid ?? Number.MAX_SAFE_INTEGER)
export function orderedTickets(tickets: Ticket[]): Ticket[] { return [...tickets].sort((a, b) => a.state === b.state ? comparePlace(a, b) : a.state === 'running' ? -1 : 1) }
export function movedWaitingOrder(tickets: Ticket[], pid: number, order: number, direction: 'up' | 'down'): Ticket[] | undefined {
  const waiting = orderedTickets(tickets).filter((ticket) => ticket.state === 'waiting')
  const at = waiting.findIndex((ticket) => ticket.pid === pid && ticket.order === order)
  if (at < 0) return undefined
  const next = at + (direction === 'up' ? -1 : 1)
  if (next < 0 || next >= waiting.length) return undefined
  ;[waiting[at], waiting[next]] = [waiting[next]!, waiting[at]!]
  waiting.forEach((ticket, position) => { ticket.position = position })
  return waiting
}

/** Reads a single NVIDIA device without shell interpolation; unavailable runtimes are simply absent. */
export function readGpuStatus(): GpuStatus | undefined {
  const windows = process.platform === 'win32'
  // Orca's worker has a reduced environment. NVML needs ProgramFiles even when System32 is on PATH.
  const programFiles = process.env.ProgramFiles || process.env.ProgramW6432 || `${process.env.SystemDrive || 'C:'}\\Program Files`
  const env = windows ? { ...process.env, ProgramFiles: programFiles } : process.env
  const binaries = windows
    ? [join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'nvidia-smi.exe'), join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'), 'nvidia-smi']
    : ['nvidia-smi']
  for (const binary of binaries) try {
    let row: string
    const options: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf8', timeout: 5000, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] }
    try { row = execFileSync(binary, ['--query-gpu=name,memory.free,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], options).trim().split(/\r?\n/)[0] ?? '' }
    catch { row = execFileSync(binary, ['--query-gpu=name,memory.free,memory.total', '--format=csv,noheader,nounits'], options).trim().split(/\r?\n/)[0] ?? '' }
    const [name, free, total, use] = row.split(',').map((part) => part.trim())
    const freeMb = Number(free), totalMb = Number(total)
    const utilization = Number(use)
    if (name && Number.isFinite(freeMb) && Number.isFinite(totalMb)) return { name, freeMb, totalMb, ...(Number.isFinite(utilization) && utilization >= 0 && utilization <= 100 ? { utilization } : {}) }
  } catch { /* Try the next Windows binary path, then report no GPU. */ }
  return undefined
}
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
export function decide(own: Pick<Ticket, 'order' | 'needMb' | 'alone'> & Partial<Pick<Ticket, 'position' | 'pid' | 'resource' | 'vramMb'>>, others: Ticket[], memory: Memory | undefined, cores: number, gpu?: GpuStatus, cpuPercent?: number, paused = false): Decision {
  const running = others.filter((ticket) => ticket.state === 'running')
  const needMb = own.needMb ?? UNKNOWN_MB
  const usableMb = memory && Math.max(0, memory.availableMb - memory.floorMb - growthMb(running))
  const wait = (reason: Reason): Decision => ({ go: false, reason, needMb, ...(usableMb === undefined ? {} : { usableMb }) })
  if (paused) return wait('paused')
  if (others.some((ticket) => ticket.state === 'waiting' && comparePlace(ticket, own) < 0 && !ticket.stuck)) return wait('ahead')
  if (own.resource === 'gpu' && !gpu) return wait('gpu-busy')
  if (own.resource === 'gpu' && gpu && (own.vramMb ?? 0) > gpu.freeMb) return wait('gpu-memory')
  if (own.resource === 'gpu' && running.some((ticket) => ticket.resource === 'gpu')) return wait('gpu-busy')
  if (running.length > 0 && (own.alone || !memory || running.some((ticket) => ticket.alone))) return wait('alone')
  if (cpuPercent !== undefined && cpuPercent >= 90) return wait('cpu')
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
const pauseFile = (dir: string) => join(dir, 'paused.json')

export function readQueuePaused(dir = queueDir()): boolean {
  const value = readJson(pauseFile(dir))
  return typeof value === 'object' && value !== null && 'paused' in value && value.paused === true
}

export async function setQueuePaused(paused: boolean, dir = queueDir()): Promise<boolean> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return locked(dir, () => { writeJson(pauseFile(dir), { paused }); return paused })
}
const orderingOf = (dir: string) => join(dir, 'waiting-order.json')
const identityOf = (pid: number, order: number) => `${pid}:${order}`

/** The tickets of processes that still run, in order. */
export function readTickets(dir = queueDir()): Ticket[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const ordered = readJson(orderingOf(dir))
  const positions = new Map<string, number>()
  if (Array.isArray(ordered)) ordered.forEach((identity, position) => {
    if (typeof identity === 'string') positions.set(identity, position)
  })
  const tickets: Ticket[] = []
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    const ticket = readJson(join(dir, name))
    if (!isTicket(ticket)) continue
    if (alive(ticket)) {
      if (ticket.state === 'waiting') ticket.position = positions.get(identityOf(ticket.pid, ticket.order))
      tickets.push(ticket)
    }
    else rmSync(join(dir, name), { force: true })
  }
  return orderedTickets(tickets)
}

/** Moves one waiting ticket under the queue lock. `order` is its immutable arrival identity. */
export async function moveWaitingTicket(pid: number, order: number, direction: 'up' | 'down', dir = queueDir()): Promise<boolean> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return locked(dir, () => {
    const tickets = readTickets(dir)
    const waiting = movedWaitingOrder(tickets, pid, order, direction)
    if (!waiting) return false
    writeJson(orderingOf(dir), waiting.map((ticket) => identityOf(ticket.pid, ticket.order)))
    return true
  })
}

export async function dropWaitingTicket(pid: number, order: number, targetPid: number, targetOrder: number, side: 'before' | 'after', dir = queueDir()): Promise<boolean> {
  if (pid === targetPid || (side !== 'before' && side !== 'after')) return false
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return locked(dir, () => {
    const waiting = readTickets(dir).filter((ticket) => ticket.state === 'waiting')
    const from = waiting.findIndex((ticket) => ticket.pid === pid && ticket.order === order)
    if (from < 0) return false
    const [moved] = waiting.splice(from, 1)
    const target = waiting.findIndex((ticket) => ticket.pid === targetPid && ticket.order === targetOrder)
    if (target < 0 || !moved) return false
    waiting.splice(target + (side === 'after' ? 1 : 0), 0, moved)
    writeJson(orderingOf(dir), waiting.map((ticket) => identityOf(ticket.pid, ticket.order)))
    return true
  })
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
    this.ticket = { ...ticket, pid: process.pid, birth: birthOf(process.pid), processStartedAt: ticket.processStartedAt ?? processCreationTime(process.pid), order: Date.now(), state: 'waiting', currentMb: 0 }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.save()
  }

  private save(): void {
    writeJson(fileOf(this.dir, this.ticket.pid), this.ticket)
  }

  /** Starts the command when it may, and says why not otherwise. */
  tryStart(gpu?: GpuStatus, cpuPercent?: number): Promise<{ decision: Decision; others: Ticket[] }> {
    return locked(this.dir, () => {
      const tickets = readTickets(this.dir)
      const persisted = tickets.find((ticket) => ticket.pid === this.ticket.pid && ticket.order === this.ticket.order)
      if (persisted) this.ticket.position = persisted.position
      const others = tickets.filter((ticket) => ticket.pid !== this.ticket.pid)
      const decision = decide(this.ticket, others, readMemory(), cpus().length, gpu, cpuPercent, readQueuePaused(this.dir))
      const stuck = !decision.go && (decision.reason === 'gpu-memory' || decision.reason === 'gpu-busy' || (decision.reason === 'memory' && !others.some((ticket) => ticket.state === 'running')))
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
