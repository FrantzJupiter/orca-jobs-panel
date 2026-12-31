// Watches the folders in the `dirs` setting and answers the panel with the jobs they hold.
// A write to any log posts jobs.changed, at most once a second, so an open panel re-reads it;
// while a job runs it also posts every TICK_MS, so progress and the estimate keep moving.
import { existsSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { cpus, freemem, totalmem } from 'node:os'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { runCleanup } from './cleanup'
import { alive, closePhases, findRunning, jobOf, mergePhases, readProcs } from './procs'
import { stopJob } from './stop'
import { Agents } from './agents'
import { recordedJobs } from './recorded'
import { markQueued, queueOf } from './queued'
import { readMemory } from './cli/memory'
import { dropWaitingTicket, moveWaitingTicket, readGpuStatus, readQueuePaused, readTickets, setQueuePaused } from './cli/queue'
import { JobHistory } from './history'
import { describeJobs, unsettled } from './origin'
import { namesForLocale, parseNames } from './names'
import { expandDirs, ignoreMatcher, listJobs, readTail, runKey, RUNNING_WINDOW_MS, type PastRun } from './jobs'
import { language } from './locale'
import { sampleCpu } from './machine'
import { finishedNow, notice, statusBar } from './report'
import type { GpuReading, HistoryListing, Job, JobListing, JobStatus, MachineUsage, Queue, UsageLine } from './protocol'
import { readUsage } from './usage'

const DEFAULT_LIMIT = 60
export const TICK_MS = 5_000
/** Durations kept per family, for logs that each run overwrites (build-head.log). */
const KEPT = 10
const DAY_MS = 24 * 60 * 60_000
/** How long durations are kept after the last run: one that never repeated is no norm worth keeping. */
const HISTORY_MS = { repeated: 30 * DAY_MS, once: 7 * DAY_MS }
/** Orca refuses a stored value over 256 KB: the durations stay well under it. */
const HISTORY_MAX_BYTES = 200 * 1024
/** v2: one entry per run, so a finished log is never part of its own estimate. */
const HISTORY_KEY = 'runs-v2'
/** Process jobs that ended, kept so the panel still lists them: a process leaves no log behind. */
const ENDED_KEY = 'ended-v1'
const CANCELLED_KEY = 'cancelled-v1'
/** `runKey`s of the jobs the user cleared from the panel. */
const HIDDEN_KEY = 'hidden-v1'
const HIDDEN_KEPT = 500
const CLEARED_KEY = 'cleared-history'
const LOCALE_KEY = 'locale'
type ClearHistory = { through: number; keep: string[] }
type ClearState = { current: ClearHistory; previous: ClearHistory | null }
const ENDED_KEPT = 60
/** A process shorter than this is a quick command, not a job worth listing or timing. */
const MIN_PROCESS_MS = 20_000
/** Seconds a job must run before its end is notified, unless the `notifyAfter` setting says otherwise. */
const DEFAULT_NOTIFY_SECONDS = 60
/** A read the panel asks for this soon after the worker's own is answered from it. */
const FRESH_MS = 1_500
/** Where the cleanup last ran, so opening Orca twice in a day cleans once. */
const CLEANUP_KEY = 'cleanup-v1'
const CLEANUP_EVERY_MS = 20 * 60 * 60_000
const DEFAULT_WATCH = 'tauri build\ncargo build\ncargo test\nbun run build\nbuild-desktop\nci-local\nplaywright test\nvitest\ndocker build\ndocker compose build\nnpm run build\nnpm test\nyarn build\nyarn test\nbun test\nnext build\nvite build\nturbo run\njest\ncypress run\npytest\ngo build\ngo test\ngradlew\ngradle build\nmvn \ndotnet build\ndotnet test\ncmake --build\ndocker buildx build'

/** A usage reading younger than this is answered again. */
const USAGE_FRESH_MS = 150_000
/** The longest the panel may ask to wait. */
const PAUSE_MAX_MS = 1_000
/** Bounds of one `jobs.beats`: Orca drops a worker's posts past 200 every 10 s, `jobs.changed` among them. */
const BEATS = { max: 24, ms: 3_000 }

type History = Record<string, PastRun[]>
type Snapshot = {
  listing: JobListing
  index: () => JobHistory
  through: number
  keep: string[]
  finished: number
}

// The worker's handles, so deactivate can release them: a watcher or timer left open keeps the
// worker (and a test run) alive.
let watchers: FSWatcher[] = []
let pending: ReturnType<typeof setTimeout> | undefined
let ticker: ReturnType<typeof setInterval> | undefined
let cleanupTimer: ReturnType<typeof setInterval> | undefined

/** When a remembered run started, from its `runKey`. */
const ranAt = ({ run }: PastRun) => Number(run.slice(run.lastIndexOf('@') + 1)) || 0

/**
 * The history without the commands nobody runs any more: all of it is read on every read. Past
 * `maxBytes`, the ones that ran only once go first, then the ones that ran longest ago.
 */
export function withoutStale(history: History, now: number, maxBytes = HISTORY_MAX_BYTES): History {
  const recent = Object.entries(history)
    .map(([family, runs]) => ({ family, runs, repeated: runs.length > 1, at: Math.max(0, ...runs.map(ranAt)) }))
    .filter(({ repeated, at }) => now - at < (repeated ? HISTORY_MS.repeated : HISTORY_MS.once))
    .sort((a, b) => Number(b.repeated) - Number(a.repeated) || b.at - a.at)
  const kept = new Set<string>()
  let left = maxBytes - 2
  for (const { family, runs } of recent) {
    // The key, its colon, the runs and a comma.
    left -= Buffer.byteLength(JSON.stringify(family)) + Buffer.byteLength(JSON.stringify(runs)) + 2
    if (left < 0) break
    kept.add(family)
  }
  return Object.fromEntries(Object.entries(history).filter(([family]) => kept.has(family)))
}

function uniqueByPath(jobs: Job[]): Job[] {
  return [...new Map([...jobs].reverse().map((job) => [job.path, job] as const)).values()].reverse()
}

export function deactivate(): void {
  for (const watcher of watchers) watcher.close()
  watchers = []
  clearTimeout(pending)
  pending = undefined
  clearInterval(ticker)
  ticker = undefined
  clearInterval(cleanupTimer)
  cleanupTimer = undefined
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  let running = false
  // The ticker and panel share one read of the processes and logs at a time.
  let last: Snapshot | undefined
  let inFlight: Promise<Snapshot> | undefined
  const agents = new Agents(undefined, process.env.CODEX_HOME || undefined)
  sampleCpu()
  let gpuSample: { at: number; gpu?: GpuReading } | undefined
  function readMachine(memory = readMemory()): MachineUsage {
    const now = Date.now()
    if (!gpuSample || now - gpuSample.at >= (gpuSample.gpu ? 4_000 : 30_000)) gpuSample = { at: now, gpu: readGpuStatus() }
    const totalMb = memory?.totalMb ?? Math.round(totalmem() / 1024 ** 2)
    const availableMb = memory?.availableMb ?? Math.round(freemem() / 1024 ** 2)
    const cpuPercent = sampleCpu()
    return {
      ...(cpuPercent === undefined ? {} : { cpuPercent }),
      ram: { usedMb: Math.max(0, totalMb - availableMb), totalMb },
      ...(gpuSample.gpu ? { gpu: gpuSample.gpu } : {})
    }
  }

  // A setting the host cannot read (a new key before the manifest reloads) reads as empty, so
  // the panel keeps working on the defaults instead of failing the whole list.
  const setting = async (key: string) => {
    try {
      return String((await orca.settings.get(key)) ?? '')
    } catch {
      return ''
    }
  }
  // The local workspaces Orca has open, for the relative lines of `dirs`. Without the
  // workspace:read approval, or on an older Orca, relative lines simply match nothing.
  const workspaces = async (): Promise<string[]> => {
    try {
      const { workspaces: list } = await orca.host.call('workspace.list')
      return list.filter((ws) => ws.hostId === 'local' || ws.hostId === null).map((ws) => ws.path)
    } catch {
      return []
    }
  }
  const dirs = async () => expandDirs(await setting('dirs'), await workspaces())
  let watching = ''
  const changed = () => {
    if (pending) return
    pending = setTimeout(() => {
      pending = undefined
      orca.panels.post('jobs.changed', { at: Date.now() })
    }, 1000)
  }
  const filesChanged = () => {
    last = undefined
    changed()
  }
  const rewatch = async () => {
    for (const watcher of watchers) watcher.close()
    watchers = []
    const list = await dirs()
    watching = list.join('\n')
    for (const dir of list) {
      if (!existsSync(dir)) continue
      try {
        // Recursive, so a step log written inside a run folder counts as a change.
        watchers.push(watch(dir, { recursive: true }, filesChanged))
      } catch {
        try {
          watchers.push(watch(dir, filesChanged))
        } catch {
          // A folder we cannot watch is still listed on each request.
        }
      }
    }
  }

  // Through JSON, so optional fields left undefined are dropped: the host refuses non-JSON values
  // ("value: Invalid input"), and a Job read from /proc carries undefined fields.
  const store = (key: string, value: unknown) =>
    orca.storage.set(key, JSON.parse(JSON.stringify(value)) as Parameters<typeof orca.storage.set>[1])

  const readHistory = async (): Promise<History> => {
    const stored = await orca.storage.get(HISTORY_KEY)
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as unknown as History) : {}
  }
  /** Counts each finished single log once, so the next run of it has an estimate. */
  const remember = async (jobs: Job[], history: History) => {
    let dirty = false
    for (const job of jobs) {
      const ms = job.modifiedAt - job.startedAt
      const run = runKey(job)
      const past = history[job.family] ?? []
      const counts = job.status === 'passed' || (job.status === 'ended' && ms >= MIN_PROCESS_MS)
      if (job.kind !== 'file' || !counts || ms <= 0 || past.some((entry) => entry.run === run)) continue
      history[job.family] = [{ run, ms }, ...past].slice(0, KEPT)
      // Filed under its command too, so the next run of it under another name finds this one.
      const byCommand = job.commandFamily ? (history[job.commandFamily] ?? []) : undefined
      if (job.commandFamily && byCommand && !byCommand.some((entry) => entry.run === run)) {
        history[job.commandFamily] = [{ run, ms }, ...byCommand].slice(0, KEPT)
      }
      dirty = true
    }
    if (!dirty) return
    try {
      await store(HISTORY_KEY, withoutStale(history, Date.now()))
    } catch (cause) {
      // Without the durations the panel loses estimates, never the list.
      console.warn(`durations not saved: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  // Opt-in: the user supplies a cleanup script relative to each workspace. A workspace that
  // does not contain the script is skipped.
  const cleanup = async () => {
    const script = (await setting('cleanup')).trim()
    if (!script || script.includes('..')) return
    const previous = (await orca.storage.get(CLEANUP_KEY)) as { at?: number } | null
    if (previous?.at && Date.now() - previous.at < CLEANUP_EVERY_MS) return
    const { done, errors } = await runCleanup(await workspaces(), script)
    // A failure is kept for the panel to show, and `at` stays unset so the next check tries again.
    await store(CLEANUP_KEY, errors.length > 0 ? { error: errors.join(' | ').slice(0, 400) } : { at: Date.now(), result: done.join(' | ').slice(0, 400) })
    // The panel must read the outcome now, not the list cached before the script finished.
    last = undefined
    changed()
  }
  void cleanup().catch(() => undefined)
  const daily = setInterval(() => void cleanup().catch(() => undefined), CLEANUP_EVERY_MS / 4)
  daily.unref?.()
  cleanupTimer = daily

  void rewatch()
  orca.settings.onDidChange(() => {
    void rewatch()
    filesChanged()
  })
  // While something runs, re-read often; otherwise only often enough to see a quiet log stop.
  let quiet = 0
  // The worker reads on its own, not only when the panel asks: the status bar and the
  // notifications must follow a build with the panel closed.
  ticker = setInterval(() => {
    quiet += TICK_MS
    // A queued command without a log changes no watched folder.
    if (running || quiet >= RUNNING_WINDOW_MS / 3 || readTickets().length > 0) {
      quiet = 0
      void read()
        .then(changed)
        .catch(() => undefined)
    }
  }, TICK_MS)

  // Processes seen on the last read: one that is gone now has ended, and is kept as such.
  let seen = new Map<string, Job>()
  // When the processes were last read: a phase gone now lasted until then.
  let lastRead = Date.now()
  // Only paths returned to a panel may be stopped or used to read process output.
  const listed = new Map<string, Job>()
  // Jobs stopped from the panel: when their process is gone they were cancelled, not ended or failed.
  const cancelled = new Set<string>()
  const cancelledReady = orca.storage.get(CANCELLED_KEY).then((stored) => {
    if (Array.isArray(stored)) for (const key of stored) if (typeof key === 'string') cancelled.add(key)
  }).catch(() => undefined)
  async function rememberCancelled(jobs: Job[]): Promise<void> {
    if (!jobs.length) return
    await changeHistory(async () => {
      await cancelledReady
      for (const job of jobs) cancelled.add(runKey(job))
      for (const key of [...cancelled].slice(0, Math.max(0, cancelled.size - HIDDEN_KEPT))) cancelled.delete(key)
      await store(CANCELLED_KEY, [...cancelled]).catch(() => undefined)
    })
  }
  const readEnded = async (): Promise<Job[]> => {
    const stored = await orca.storage.get(ENDED_KEY)
    // An older version could keep one process twice.
    return Array.isArray(stored) ? uniqueByPath(stored as unknown as Job[]) : []
  }

  const readHidden = async (): Promise<string[]> => {
    const stored = await orca.storage.get(HIDDEN_KEY)
    return Array.isArray(stored) ? (stored as unknown as string[]) : []
  }
  const writeHidden = async (keys: string[]) => {
    await store(HIDDEN_KEY, keys.slice(0, HIDDEN_KEPT))
    // The panel reads again right after: it must not get the list from before the change.
    last = undefined
    changed()
    return { hidden: Math.min(keys.length, HIDDEN_KEPT) }
  }
  orca.panels.handle('jobs.dismiss', async ({ keys }) => writeHidden([...new Set([...keys, ...(await readHidden())])]))
  orca.panels.handle('jobs.restore', async ({ keys }) => writeHidden((await readHidden()).filter((key) => !keys.includes(key))))

  // Each job's status on the last read, by run: a job seen running that is not now has just ended.
  let before: Map<string, JobStatus> | undefined
  // The recorded commands already taken from the agents, by path.
  const taken = new Set<string>()
  /** Nobody used the plugin here before: what the agents ran today is in no list yet. */
  let isNew: Promise<boolean> | undefined
  let localeRead: Promise<'pt' | 'en'> | undefined
  let historyChange: Promise<unknown> = Promise.resolve()
  async function readCleared(): Promise<ClearState | null> {
    return await orca.storage.get(CLEARED_KEY) as ClearState | null
  }

  function changeHistory<T>(change: () => Promise<T>): Promise<T> {
    const result = historyChange.then(change)
    historyChange = result.catch(() => undefined)
    return result
  }

  const currentLocale = () => (localeRead ??= orca.storage.get(LOCALE_KEY).then((value) =>
    language(typeof value === 'string' ? value : Intl.DateTimeFormat().resolvedOptions().locale),
    () => language(Intl.DateTimeFormat().resolvedOptions().locale)
  ))

  const report = async (jobs: Job[], now: number, locale: string, queue: Queue) => {
    try {
      await orca.host.call('statusBar.update', statusBar(jobs, now, locale, queue))
    } catch (cause) {
      // Not in the desktop app, or an Orca without the item: the panel still works.
      console.warn(`status bar not updated: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    const notifySetting = await setting('notifyAfter')
    const notifyAfter = (notifySetting === '' ? DEFAULT_NOTIFY_SECONDS : Number(notifySetting)) * 1000
    // A command that just ended may not have its result in the transcript yet: told on the next read.
    const settled = jobs.filter((job) => !unsettled(job, now))
    const ended = before && notifyAfter > 0 ? finishedNow(before, settled, notifyAfter) : []
    before = new Map(jobs.flatMap((job) => (job.key ? [[job.key, unsettled(job, now) ? 'running' : job.status] as const] : [])))
    for (const job of ended) {
      try {
        await orca.host.call('notifications.show', notice(job, locale))
      } catch {
        // Notifications not approved or not delivered: the panel and the status bar still say it.
      }
    }
  }

  const read = (): Promise<Snapshot> => {
    inFlight ??= readAll().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  const readLatest = () => last && Date.now() - last.listing.readAt < FRESH_MS ? Promise.resolve(last) : read()

  const readAll = async (): Promise<Snapshot> => {
    const limit = Math.max(1, Math.min(200, Math.floor(Number(await orca.settings.get('limit'))) || DEFAULT_LIMIT))
    const watched = await dirs()
    // A workspace opened or closed since the last read: watch the folders that now match.
    if (watched.join('\n') !== watching) void rewatch()
    const history = await readHistory()
    await cancelledReady
    const now = Date.now()
    const agentSetting = await setting('agentSeconds')
    const agentSeconds = agentSetting === '' ? MIN_PROCESS_MS / 1000 : Number(agentSetting)
    const patterns = (await setting('watch')).split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    // The phases of a process job are what its scripts did over the reads: carried from the last one.
    const procs = readProcs()
    const live = new Map(
      findRunning(patterns.length ? patterns : DEFAULT_WATCH.split('\n'), undefined, procs, { agentMinMs: agentSeconds > 0 ? agentSeconds * 1000 : Infinity, now }).map((found) => {
        const job = jobOf(found, now)
        return [job.path, jobOf(found, now, mergePhases(seen.get(job.path)?.steps, found.phases, lastRead))] as const
      })
    )
    let ended = await readEnded()
    isNew ??= Promise.all([orca.storage.get(ENDED_KEY), orca.storage.get(HISTORY_KEY)]).then((kept) => kept.every((value) => value === null || value === undefined))
    // Without /proc, what the agents write down is the only way to see their commands.
    const blind = procs.size === 0
    if (agentSeconds > 0 && (blind || (await isNew && before === undefined))) {
      const recorded = await recordedJobs(agents, { now, minMs: agentSeconds * 1000, running: blind })
      for (const job of recorded) if (job.status === 'running') live.set(job.path, job)
      const known = new Set(ended.map((job) => job.path))
      const over = recorded.filter((job) => job.status !== 'running' && !known.has(job.path) && !taken.has(job.path))
      for (const { path } of over) {
        taken.add(path)
        // It has its own end: it did not vanish at this read.
        seen.delete(path)
      }
      if (over.length) {
        ended = [...over, ...ended].sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, ENDED_KEPT)
        await store(ENDED_KEY, ended)
      }
    }
    const finished = [...seen.values()].filter((job) => !live.has(job.path) && !job.merged).map((job): Job => ({ ...job, status: cancelled.has(runKey(job)) ? 'cancelled' : 'ended', modifiedAt: now, lastLine: '', steps: closePhases(job.steps, lastRead) }))
    if (finished.length > 0) {
      // A part of a command that goes on, or the command while a known one runs inside it, has not
      // ended: its shell is the job, listed once when it does. The part still sets its own norm.
      const goesOn = (job: Job) => !cancelled.has(runKey(job)) && job.shell !== undefined && alive(job.shell.pid, job.shell.startedAt)
      await remember(finished.filter(goesOn), history)
      const over = finished.filter((job) => !goesOn(job) && (job.status === 'cancelled' || job.modifiedAt - job.startedAt >= MIN_PROCESS_MS))
      const again = new Set(over.map((job) => job.path))
      ended = [...over, ...ended.filter((job) => !again.has(job.path))].slice(0, ENDED_KEPT)
      await store(ENDED_KEY, ended)
    }
    seen = live
    lastRead = now
    const extra = [...live.values(), ...ended.filter((job) => !live.has(job.path))]
    const hidden = new Set(await readHidden())
    const cleared = (await readCleared())?.current
    const locale = await currentLocale()
    const nameSetting = await setting('names')
    let visible: Job[] = []
    const jobs = listJobs(watched, {
      limit, ignore: ignoreMatcher(await setting('ignore')), history, extra, now, hidden,
      names: namesForLocale(nameSetting, locale), locale, procs,
      cleared: cleared ? { through: cleared.through, keep: new Set(cleared.keep) } : undefined,
      onVisible: (all) => { visible = all }
    })
    const ownNames = parseNames(nameSetting)
    describeJobs(jobs, agents, ownNames)
    const tickets = readTickets()
    const memory = readMemory()
    const machine = readMachine(memory)
    const queue = queueOf(tickets, visible, procs, memory, cpus().length, now, machine.gpu, machine.cpuPercent, readQueuePaused())
    markQueued(visible, tickets, procs, now, queue)
    // A run stopped from the panel whose script wrote no end line: it was cancelled, it did not stall.
    for (const job of visible) {
      if (cancelled.has(runKey(job)) && (job.pid === undefined || !alive(job.pid, job.processStartedAt ?? job.startedAt))) {
        job.status = 'cancelled'
        for (const step of job.steps) if (step.state === 'running') step.state = 'cancelled'
        for (const step of job.steps) if (step.state === 'pending') step.state = 'skipped'
      }
    }
    running = tickets.length > 0 || jobs.some((job) => job.status === 'running' || unsettled(job, now))
    if (listed.size) {
      const byPath = new Map(visible.map((job) => [job.path, job] as const))
      for (const [path, previous] of listed) {
        const current = byPath.get(path)
        if (current && current.key === previous.key) listed.set(path, current)
        else listed.delete(path)
      }
    }
    await remember(jobs, history)
    const cleaned = (await setting('cleanup')).trim()
      ? (await orca.storage.get(CLEANUP_KEY)) as { error?: string } | null
      : null
    const keep = visible.filter((job) => job.status === 'running').map(runKey)
    const finishedCount = visible.length - keep.length
    const listing = { jobs, dirs: watched, readAt: now, finishedCount, cleanupError: cleaned?.error, queue, machine }
    let index: JobHistory | undefined
    const snapshot: Snapshot = {
      listing, through: now, keep, finished: finishedCount,
      index: () => {
        if (!index) {
          // Only a history query enriches jobs beyond the recent list.
          describeJobs(visible.slice(jobs.length), agents, ownNames)
          index = new JobHistory(visible, limit, locale)
        }
        return index
      }
    }
    last = snapshot
    await report(jobs, now, locale, queue)
    return snapshot
  }

  orca.panels.handle('jobs.locale', async ({ locale }) => {
    const selected = language(locale)
    const existing = await currentLocale()
    if (existing !== selected) {
      localeRead = Promise.resolve(selected)
      await inFlight?.catch(() => undefined)
      await store(LOCALE_KEY, selected)
      last = undefined
    }
    return { ok: true } as const
  })
  function toPanel<T extends JobListing>(answer: T): T {
    for (const job of answer.jobs) listed.set(job.path, job)
    // The bridge accepts JSON; drop optional fields that are undefined on a job.
    return JSON.parse(JSON.stringify(answer)) as T
  }

  orca.panels.handle('jobs.pause', ({ ms }) => new Promise((resolve) => {
    setTimeout(() => resolve({ ok: true }), Math.max(0, Math.min(PAUSE_MAX_MS, ms)))
  }))
  let beats: Promise<{ ok: true }> | undefined
  // Every open panel hears each beat, so one that asks midway joins what is playing.
  orca.panels.handle('jobs.beats', ({ at }) => {
    beats ??= (async () => {
      let previous = 0
      for (const [step, offset] of at.slice(0, BEATS.max).entries()) {
        // Counted from the beat before, not from the start: after a read that held this process, the late ones
        // would otherwise come all at once and the animation would jump.
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(offset, BEATS.ms) - previous)))
        previous = offset
        // The last time is the end, when the panel may ask again.
        if (step < at.length - 1) orca.panels.post('jobs.beat', { step })
      }
      return { ok: true } as const
    })().finally(() => {
      beats = undefined
    })
    return beats
  })
  let usage: { lines: UsageLine[]; readAt: number } | undefined
  let usageRead: Promise<{ lines: UsageLine[]; failed: boolean }> | undefined
  const readUsageNow = () => {
    usageRead ??= readUsage().then((lines) => {
      // A reading that failed whole keeps the last one, and is tried again at the next request.
      if (lines.length) usage = { lines, readAt: Date.now() }
      return { lines: usage?.lines ?? [], failed: lines.length === 0 }
    }).finally(() => {
      usageRead = undefined
    })
    return usageRead
  }
  orca.panels.handle('usage.get', async () => {
    if (usage && Date.now() - usage.readAt < USAGE_FRESH_MS) return { lines: usage.lines }
    return { lines: (await readUsageNow()).lines }
  })
  orca.panels.handle('usage.refresh', readUsageNow)
  orca.panels.handle('jobs.list', async () => toPanel((await readLatest()).listing))
  orca.panels.handle('jobs.refresh', async () => {
    last = undefined
    return toPanel((await read()).listing)
  })
  orca.panels.handle('jobs.machine', () => readMachine())
  orca.panels.handle('jobs.queue.list', async () => toPanel((await readLatest()).listing).queue ?? { entries: [] })
  orca.panels.handle('jobs.history', async (query) => {
    const snapshot = await readLatest()
    const result: HistoryListing = { ...snapshot.listing, ...snapshot.index().find(query) }
    return toPanel(result)
  })
  orca.panels.handle('jobs.dismissAll', () => changeHistory(async () => {
    const { through, keep, finished } = await read()
    if (finished === 0) return { hidden: 0 }
    const previous = (await readCleared())?.current ?? null
    await store(CLEARED_KEY, { current: { through, keep }, previous })
    last = undefined
    changed()
    return { hidden: finished }
  }))
  orca.panels.handle('jobs.restoreAll', () => changeHistory(async () => {
    const cleared = await readCleared()
    if (!cleared) return { restored: false }
    const current = cleared.previous
    await store(CLEARED_KEY, current ? { current, previous: null } : null)
    last = undefined
    changed()
    return { restored: true }
  }))
  orca.panels.handle('jobs.stop', async ({ path }) => {
    const job = listed.get(path)
    if (!job || job.status !== 'running' || job.pid === undefined) throw Object.assign(new Error('Not a running job with a process'), { code: 'not_stoppable' })
    const processStart = job.processStartedAt ?? (job.shell?.pid === job.pid ? job.shell.startedAt : undefined)
    const stopped = await stopJob(job.pid, processStart ?? job.startedAt, processStart !== undefined || path.startsWith('proc:'))
    if (stopped > 0) {
      await rememberCancelled([job])
      await inFlight?.catch(() => undefined)
    }
    filesChanged()
    return { stopped }
  })
  orca.panels.handle('jobs.queue.move', async ({ pid, order, direction }) => {
    if (direction !== 'up' && direction !== 'down') return { moved: false }
    const moved = await moveWaitingTicket(pid, order, direction)
    if (moved) {
      await inFlight?.catch(() => undefined)
      filesChanged()
    }
    return { moved }
  })
  orca.panels.handle('jobs.queue.drop', async ({ pid, order, targetPid, targetOrder, side }) => {
    const moved = await dropWaitingTicket(pid, order, targetPid, targetOrder, side)
    if (moved) {
      await inFlight?.catch(() => undefined)
      filesChanged()
    }
    return { moved }
  })
  orca.panels.handle('jobs.queue.stop', async ({ pid, order }) => {
    const ticket = readTickets().find((entry) => entry.pid === pid && entry.order === order)
    if (!ticket) return { stopped: 0 }
    const stopped = await stopJob(ticket.pid, ticket.processStartedAt ?? ticket.order, ticket.processStartedAt !== undefined)
    if (stopped > 0) {
      await rememberCancelled([...listed.values()].filter((job) => job.pid === pid && job.status === 'running'))
      await inFlight?.catch(() => undefined)
      filesChanged()
    }
    return { stopped }
  })
  orca.panels.handle('jobs.queue.pause', async ({ paused }) => {
    const next = await setQueuePaused(paused)
    filesChanged()
    return { paused: next }
  })
  orca.panels.handle('jobs.tail', async ({ path, lines }) => {
    if (path.startsWith('proc:')) {
      // The file its output was redirected to, as found in /proc: only for a job the panel lists.
      const job = listed.get(path)
      const count = Math.min(Math.max(lines, 1), 400)
      if (job?.output) {
        try {
          return readTail(job.output, count)
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
        }
      }
      const session = job?.session
      const command = job?.asked ?? job?.command
      const recorded = job && session?.sessionId && command
        ? agents.origin(session.agent, session.sessionId, command, job.shell?.startedAt ?? job.startedAt).ask?.end?.text
        : undefined
      return { text: recorded?.split('\n').slice(-count).join('\n') ?? '', file: 'process' }
    }
    // Only logs in the watched folders: the panel never reads an arbitrary file.
    const watched = await dirs()
    let inside = false
    try {
      const file = realpathSync(path)
      inside = watched.some((dir) => {
        const fromDir = relative(dir, file)
        return fromDir !== '' && fromDir !== '..' && !fromDir.startsWith(`..${sep}`) && !isAbsolute(fromDir)
      })
    } catch {
      // The log went away after the list, or the requested path cannot be opened.
    }
    if (!inside) throw Object.assign(new Error('Not a watched log'), { code: 'not_watched' })
    const count = Math.min(Math.max(lines, 1), 400)
    const logs = listed.get(path)?.logs
    if (!logs) return readTail(path, count)
    // A call of several commands: their outputs one after the other, as the agent read them.
    const text = logs.flatMap((log) => {
      try {
        return [readTail(log, count).text]
      } catch {
        // Cleaned up since the list was read.
        return []
      }
    }).filter(Boolean).join('\n')
    return { text: text.split('\n').slice(-count).join('\n'), file: basename(path) }
  })
  // The first read sets what later reads compare with, and the status bar, without waiting a tick.
  void read().catch(() => undefined)
}
