// `longrun status`: what an agent needs before it plans heavy or long work, in a few lines.
import { cpus, loadavg } from 'node:os'
import { join } from 'node:path'
import { clock, duration } from '../format'
import type { UsageLine, UsageWindow } from '../protocol'
import { orcaCommand, orcaUsage, readUsageJson } from '../usage'
import { readMemory, type Memory } from './memory'
import { queueDir, readJson, writeJson } from './paths'
import { growthMb, readGpuStatus, readQueuePaused, readTickets, type GpuStatus, type Ticket } from './queue'
import { describeTicket } from './run'

export interface Status {
  memory: (Memory & { usableMb: number }) | null
  cpu: { cores: number; load: number }
  queue: { running: Ticket[]; waiting: Ticket[]; paused?: boolean }
  gpu?: GpuStatus
  limits: UsageLine[]
  advice: string[]
}

const USAGE_FRESH_MS = 60_000
const NEAR = 80
const FULL = 95
const LOW_MB = 2048
const LIMIT = { '5h': '5h', week: 'week', month: 'month' } as const satisfies Record<UsageWindow['kind'], string>

async function limits(): Promise<UsageLine[]> {
  const cache = join(queueDir(), 'usage')
  const last = readJson(cache) as { at?: number; answer?: unknown } | undefined
  if (last?.at && Date.now() - last.at < USAGE_FRESH_MS) return orcaUsage(last.answer)
  try {
    const answer = await readUsageJson(orcaCommand(), ['account', 'list', '--json'])
    const lines = orcaUsage(answer)
    // Only what the reading needs: the answer also names accounts.
    if (lines.length) writeJson(cache, { at: Date.now(), answer: { result: { rateLimits: Object.fromEntries(lines.map((line) => [line.id, limitsOf(line)])) } } })
    return lines
  } catch {
    return []
  }
}

function limitsOf(line: UsageLine): Record<string, unknown> {
  const key = { '5h': 'session', week: 'weekly', month: 'monthly' } as const
  return Object.fromEntries(line.windows.map((window) => [key[window.kind], { usedPercent: window.used, resetsAt: window.resetsAt }]))
}

export function resetsAt(at: number, now = Date.now()): string {
  const day = at - now < 20 * 60 * 60_000 ? '' : `${new Date(at).toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' })} `
  return `${day}${clock(at)}`
}

export function adviceFor(status: Omit<Status, 'advice'>, now = Date.now()): string[] {
  const advice: string[] = []
  for (const { name, windows } of status.limits) {
    for (const { kind, used, resetsAt: at } of windows) {
      if (used < NEAR) continue
      const left = 100 - used
      const until = at ? ` until ${resetsAt(at, now)}` : ''
      advice.push(used >= FULL
        ? `${name}'s ${LIMIT[kind]} limit is almost spent (${left}% left): finish and save what is open, start nothing long${until}.`
        : `${name}'s ${LIMIT[kind]} limit has ${left}% left: no subagents or broad reads${until}.`)
    }
  }
  if (status.memory && status.memory.usableMb < LOW_MB) advice.push('Little memory left: run one heavy command at a time, through `jobrun`.')
  if (status.queue.waiting.length) advice.push('Commands are waiting: run a new heavy one in the background, and work on something else meanwhile.')
  return advice
}

export async function readStatus(): Promise<Status> {
  const tickets = readTickets()
  const running = tickets.filter((ticket) => ticket.state === 'running')
  const memory = readMemory()
  const status = {
    memory: memory ? { ...memory, usableMb: Math.max(0, memory.availableMb - memory.floorMb - growthMb(running)) } : null,
    cpu: { cores: cpus().length, load: Math.round((loadavg()[0] ?? 0) * 10) / 10 },
    queue: { running, waiting: tickets.filter((ticket) => ticket.state === 'waiting'), paused: readQueuePaused() },
    gpu: readGpuStatus(),
    limits: await limits()
  }
  return { ...status, advice: adviceFor(status) }
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

export function statusText({ memory, cpu, queue, gpu, limits: lines, advice }: Status, now = Date.now()): string {
  const out: string[] = []
  if (memory) out.push(`Memory: ${gb(memory.usableMb)} for new commands (${gb(memory.availableMb)} of ${gb(memory.totalMb)} free, ${gb(memory.floorMb)} kept)${memory.pressure > 10 ? ', under pressure' : ''}`)
  out.push(`CPU: load ${cpu.load} on ${cpu.cores} cores`)
  out.push(gpu ? `GPU: ${gpu.name}, VRAM ${gb(gpu.totalMb - gpu.freeMb)} / ${gb(gpu.totalMb)} used${gpu.utilization === undefined ? '' : `, ${gpu.utilization}%`}` : 'GPU: unavailable')
  out.push(queue.paused ? `Queue: paused, ${queue.running.length} running, ${queue.waiting.length} waiting` : queue.running.length + queue.waiting.length === 0 ? 'Queue: empty' : `Queue: ${queue.running.length} running, ${queue.waiting.length} waiting`)
  for (const ticket of queue.running) out.push(`  running ${describeTicket(ticket, now)}, ${gb(ticket.currentMb)}`)
  for (const ticket of queue.waiting) out.push(`  waiting ${describeTicket(ticket, now)}${ticket.needMb === null ? '' : `, needs ${gb(ticket.needMb)}`}, for ${duration(now - ticket.order)}`)
  for (const { name, windows } of lines) out.push(`${name}: ${windows.map(({ kind, used, resetsAt: at }) => `${LIMIT[kind]} ${100 - used}% left${at ? ` (resets ${resetsAt(at, now)})` : ''}`).join(', ')}`)
  for (const line of advice) out.push(`! ${line}`)
  return out.join('\n')
}
