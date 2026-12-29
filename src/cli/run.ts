// `longrun run` (and `jobrun`): waits for the command's turn when it is heavy, runs it with its
// output in a log the panel follows, and records how it ended and what it used. The queue never
// costs a run: when it cannot be read or written, as in a sandbox, the command runs at once.
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, fstatSync, mkdirSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { duration } from '../format'
import { commandOf } from '../procs'
import { Cap, capAsked, capWorks, ceilingMb } from './cap'
import { record } from './journal'
import { readMemory, treeMb } from './memory'
import { jobsDir, writeJson } from './paths'
import { planFor, remember, type Plan } from './peaks'
import { Place, reservationMb, type Decision, type Ticket } from './queue'
import { currentSession, currentShell } from './session'

export interface RunOptions {
  command: string[]
  name?: string
  dir?: string
  /** Undefined lets what is known of the command decide. */
  queue?: boolean
  /** Queued, with nothing else from the queue beside it. */
  alone?: boolean
  waitMs: number
  log: boolean
}

/** Nothing ran because there was no room: `EX_TEMPFAIL`, try again later. */
export const EXIT_BUSY = 75
const POLL_MS = 1_000
const SAMPLE_MS = 1_000
const SLOW_SAMPLE_MS = 3_000
const SETTLED_MS = 30_000

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`
const say = (text: string) => process.stderr.write(`longrun: ${text}\n`)

export function describeTicket(ticket: Ticket, now = Date.now()): string {
  const command = ticket.command.length > 70 ? `${ticket.command.slice(0, 69)}…` : ticket.command
  const left = ticket.state === 'running' && ticket.expectedMs && ticket.runningSince ? ticket.expectedMs - (now - ticket.runningSince) : undefined
  const time = left === undefined ? undefined : left > 0 ? `about ${duration(left)} left` : 'over its usual time'
  const about = [ticket.who, time].filter(Boolean).join(', ')
  return `\`${command}\`${about ? ` (${about})` : ''}`
}

export function whyWaiting(decision: Exclude<Decision, { go: true }>, own: Ticket, others: Ticket[]): string {
  const running = others.filter((ticket) => ticket.state === 'running')
  const list = running.map((ticket) => describeTicket(ticket)).join(', ')
  if (decision.reason === 'memory') return `needs ${gb(decision.needMb)} of memory and ${gb(decision.usableMb ?? 0)} can be used${list ? `; running: ${list}` : ', held by apps outside the queue'}`
  if (decision.reason === 'alone' && own.alone) return `${own.needMb === null ? 'first run, measured alone' : 'runs alone'}; running: ${list}`
  if (decision.reason === 'pressure') return `the machine is short of memory now; running: ${list}`
  const ahead = others.filter((ticket) => ticket.state === 'waiting' && ticket.order < own.order).length
  return [ahead ? `${ahead} ahead` : '', list ? `running: ${list}` : ''].filter(Boolean).join('; ')
}

function stamp(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
}

function openLog(options: RunOptions, title: string): string | undefined {
  try {
    const dir = options.dir ?? jobsDir()
    mkdirSync(dir, { recursive: true })
    const name = options.name ?? title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    const path = join(dir, `${name}-${stamp(new Date())}`)
    return existsSync(`${path}.log`) ? `${path}-${process.pid}.log` : `${path}.log`
  } catch {
    return undefined
  }
}

/** Whether stdout and stderr go to the same place, so their order can be kept through one pipe. */
function sameOutput(): boolean {
  try {
    const [out, err] = [fstatSync(1), fstatSync(2)]
    return out.dev === err.dev && out.ino === err.ino
  } catch {
    return true
  }
}

const codeOf = (code: number | null, signal: NodeJS.Signals | null) => code ?? 128 + (signal ? constants.signals[signal] : 1)

export async function run(options: RunOptions): Promise<number> {
  const [program = '', ...args] = options.command
  const title = options.command.join(' ')
  const cwd = process.cwd()
  // Already inside a job (a script that wraps itself, run by another that does): one job, one place.
  const nested = Boolean(process.env.LONGRUN_HELD || process.env.JOBRUN_LOG)
  const held = Boolean(process.env.LONGRUN_HELD) || process.env.LONGRUN_QUEUE === '0'

  let stopped: NodeJS.Signals | undefined
  let child: ReturnType<typeof spawn> | undefined
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      // A terminal already sent Ctrl-C to the command.
      if (child && !(signal === 'SIGINT' && process.stdin.isTTY)) child.kill(signal)
      stopped = signal
    })
  }

  const plan: Plan = planFor(title, cwd)
  const queued = !held && (options.alone || (options.queue ?? (!nested && plan.queue)))
  const session = nested && !queued ? undefined : currentSession(cwd)
  let place: Place | undefined
  let waited: { ms: number; why?: string } = { ms: 0 }
  const capped = queued && capAsked() && capWorks()
  if (queued) {
    try {
      place = new Place({ command: title, cwd, needMb: plan.needMb, alone: options.alone || (plan.needMb === null && !capped), who: session?.label, expectedMs: plan.ms })
      const arrived = Date.now()
      for (let told = ''; ; ) {
        const { decision, others } = await place.tryStart()
        if (decision.go) {
          waited = { ms: Date.now() - arrived, ...(told ? { why: told } : {}) }
          if (told) say(`started after ${duration(Date.now() - arrived)}`)
          break
        }
        if (stopped) {
          place.leave()
          return codeOf(null, stopped)
        }
        const why = whyWaiting(decision, place.ticket, others)
        if (Date.now() - arrived >= options.waitMs) {
          place.leave()
          say(`NOT RUN: no room after ${duration(options.waitMs)} (${why}). Run it again later, or in the background so it can wait; \`longrun status\` shows the queue.`)
          return EXIT_BUSY
        }
        if (!told) say(`queued: ${why}`)
        told = why
        await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      }
    } catch (error) {
      say(`queue unavailable (${error instanceof Error ? error.message : String(error)}); running now`)
      place?.leave()
      place = undefined
    }
  }

  const path = options.log && !nested ? openLog(options, title) : undefined
  const shell = path ? currentShell() : undefined
  const call = shell && { shell: { pid: shell.pid, startedAt: shell.startedAt }, asked: commandOf(shell) }
  const meta = { session: session ?? null, ...call, command: title, cwd, pid: process.pid, startedAt: Date.now() }
  let log: ReturnType<typeof createWriteStream> | undefined
  if (path) {
    try {
      writeJson(`${path}.meta.json`, meta)
      log = createWriteStream(path)
      log.on('error', () => undefined)
    } catch {
      say('cannot write the log; running without it')
    }
  }

  const env = { ...process.env, ...(log && path ? { JOBRUN_LOG: path } : {}), ...(place ? { LONGRUN_HELD: '1' } : {}) }
  const memory = capped && place ? readMemory() : undefined
  const cap = memory && place ? new Cap(ceilingMb(0, reservationMb(plan.needMb, 0), memory)) : undefined
  const [run = '', ...rest] = cap ? cap.command([program, ...args]) : [program, ...args]
  const merged = Boolean(log) && sameOutput()
  // One pipe for both keeps the order of the lines; `exec` leaves the command with the pid spawned.
  child = merged
    ? spawn('sh', ['-c', 'exec "$@" 2>&1', 'sh', run, ...rest], { env, stdio: ['inherit', 'pipe', 'inherit'] })
    : spawn(run, rest, { env, stdio: log ? ['inherit', 'pipe', 'pipe'] : 'inherit' })
  if (stopped) child.kill(stopped)
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    if (!from) continue
    from.pipe(to, { end: false })
    if (log) from.pipe(log, { end: false })
    // The reader left (`… | head`): the command hears it as it would without the log between.
    to.on('error', () => from.destroy())
  }

  let peak = 0
  let sampler: ReturnType<typeof setTimeout> | undefined
  const sample = () => {
    const used = child?.pid ? treeMb(child.pid) : 0
    peak = Math.max(peak, used)
    try {
      place?.measured(used)
      const now = cap && readMemory()
      if (cap && now && child?.pid) cap.follow(child.pid, place?.ticket.reservedMb ?? 0, now)
    } catch {
      // The place stays with its last reading.
    }
    sampler = setTimeout(sample, cap || Date.now() - meta.startedAt < SETTLED_MS ? SAMPLE_MS : SLOW_SAMPLE_MS)
  }
  if (!nested || place) sampler = setTimeout(sample, SAMPLE_MS / 4)

  const running = child
  const code = await new Promise<number>((resolve) => {
    running.on('error', (error: NodeJS.ErrnoException) => {
      say(error.message)
      resolve(error.code === 'ENOENT' ? 127 : 126)
    })
    // `close` waits for the output too, which a process left in the background may still hold.
    running.on('close', (exit, signal) => resolve(stopped ? codeOf(null, stopped) : codeOf(exit, signal)))
  })
  clearTimeout(sampler)
  const hit = cap?.hit(code) ?? false
  if (hit) say(`STOPPED: it reached the ${gb(cap?.mb ?? 0)} of memory this machine could give it. The command did not fail by itself; close other apps or run less at once, then try again.`)
  if (place) {
    try {
      record({
        at: meta.startedAt, command: title.slice(0, 200), waitedMs: waited.ms, why: waited.why, needMb: plan.needMb,
        reservedMb: place.ticket.reservedMb ?? 0, peakMb: peak, ceilingMb: cap?.mb, ms: Date.now() - meta.startedAt, code, ...(hit ? { hit } : {})
      })
    } catch {
      // Only the report misses it.
    }
  }
  place?.leave()
  if (!nested || place) {
    try {
      // Over before the first sample: too quick to have used much.
      // Ended by the ceiling: it needs at least that much, whether or not it was measured before.
      if (peak > 0 || code === 0) remember(title, cwd, { mb: Math.max(peak, hit ? cap?.mb ?? 0 : 1), ms: Date.now() - meta.startedAt, at: Date.now() }, code === 0 || hit)
    } catch {
      // Measured again next time.
    }
  }
  if (log && path) {
    const written = log
    await new Promise((resolve) => written.end(resolve))
    try {
      writeJson(`${path}.meta.json`, { ...meta, ...(peak ? { peakMb: peak } : {}), ...(hit ? { ceilingMb: cap?.mb } : {}), exitCode: code, endedAt: Date.now() })
    } catch {
      // The log's last lines still say how it ended.
    }
  }
  return code
}
