// Active jobs show progress beneath each conversation. Other jobs stay folded until opened.
import {
  atom,
  Badge,
  Grid,
  Separator,
  Box,
  Button,
  Callout,
  CodeView,
  EmptyState,
  env,
  IconButton,
  Image,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  settings,
  Skeleton,
  Spinner,
  Stack,
  Text,
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import { isMinor, WORK_LABEL } from './command'
import { language, translate, type Message } from './locale'
import { about, ago, clock, duration, resetTime, when } from './format'
import { conversationId, matchesStatus } from './history'
import type { HistoryListing, HistoryQuery, Job, JobFilter, JobListing, JobStatus, Page, Queue, QueueEntry, Step, UsageLine, UsageWindow } from './protocol'

const listing = atom<{ answer: JobListing; history: HistoryListing | null; key: string } | null>(null)
const query = atom('')
const syncedLanguage = atom('')
const scope = atom<'all' | 'conversation'>('scope', 'all', { persist: 'plugin' })
const conversation = atom('conversation', '', { persist: 'plugin' })
const historyPage = atom(0)
const conversationPage = atom(0)
const error = atom<string | null>(null)
let reading = 0
let searching = 0
const open = atom('open', '', { persist: 'plugin' })
const tab = atom('tab', 'all', { persist: 'plugin' })
const tail = atom<{ path: string; text: string } | null>(null)
/** The keys cleared last, for the undo notice. */
const cleared = atom<{ count: number; keys?: string[] } | null>(null)
/** The job whose stop button was pressed once and now asks to be confirmed. */
const confirming = atom('')
const notice = atom<string | null>(null)

/** Whether the queue's card is open; null leaves it to open while something waits. */
const queueOpen = atom<boolean | null>('queueOpen', null, { persist: 'plugin' })
/** The command of the queue whose details are open, by pid. */
const queueEntry = atom(0)
const queueBusy = atom<number[]>([])

/** Conversations whose additional jobs the user opened in this panel. */
const expanded = atom<string[]>([])

/** How many additional jobs a conversation shows while it opens or closes, by id. */
const revealed = atom<Record<string, number>>({})
/** Jobs that just ended, by key: in sight for a moment before they fold with the rest. */
const endings = atom<Record<string, true>>({})
/** The height of a job's empty card while it enters or leaves, by key. */
const heights = atom<Record<string, number>>({})
/** How far the list is from its place while it slides in: from the right when positive. */
const slide = atom(0)
/** The `animations` setting: off, everything changes at once. */
const animated = atom(true)
/** The filled stretch of the bar of a job without an estimate, in percent of it. */
const sweep = atom({ from: 0, to: 0 })

/** How much of each agent's plan is used; null until the first reading. */
const usage = atom<UsageLine[] | null>(null)
const usageShown = atom('usage', true, { persist: 'plugin' })
const machineShown = atom('machine', true, { persist: 'plugin' })
let usageTimer: ReturnType<typeof setInterval> | undefined
let machineTimer: ReturnType<typeof setInterval> | undefined

/** What a pressed refresh button shows, until it goes back to its icon. */
type Refreshing = 'idle' | 'busy' | 'done' | 'failed'
const jobsRefresh = atom<Refreshing>('idle')
const usageRefresh = atom<Refreshing>('idle')
const queuePauseBusy = atom(false)


/** A running job that wrote nothing for this long is flagged: it may be stuck. */
const QUIET_MS = 2 * 60_000
/** A step this many times slower than its usual is flagged while it runs. */
const SLOW_FACTOR = 2
/** The worker may be restarting when the panel asks (after a reload): ask again before complaining. */
const RETRIES = 3
const RETRY_MS = 1_500
const SEARCH_DELAY_MS = 180
/** A pressed refresh button turns for at least `busy`, or a quick read would look like nothing happened, and
 *  then shows how it went for `result`. */
const REFRESH_MS = { busy: 500, result: 1_000 }
/** Opening and closing show the first few jobs one after another; the rest go with the last. */
const CASCADE_ROWS = 6
/** How long a job that ended stays in sight before it folds. */
const ENDING_MS = 4_500
// Orca has no transitions for a panel's boxes, so motion is drawn frame by frame, slowing as it arrives.
/** Just over Orca's 16 ms between renders: a render asked for sooner waits on a timer. */
const FRAME_MS = 17
/** No more than the panel's own margin: past it the list would need a scrolling box, which shows a scrollbar. */
const SLIDE = { px: 12, ms: 180 }
const CASCADE = 140
/** No taller than the shortest running card, so what follows never moves back. */
const ENTER = { px: 72, ms: 180 }
const LEAVE = { px: 48, ms: 180 }
/** A lap of a bar without an estimate: it fills from the left, then empties from the left, both in the same steps.
 *  Each one is a render, and Orca takes 200 from a panel every 10 s: these are 15 a second. */
const SWEEP = { steps: 10, frameMs: 66 }
const percents = Array.from({ length: SWEEP.steps }, (_, step) => Math.round((step + 1) / SWEEP.steps * 100))
const LAP = [...percents.map((to) => ({ from: 0, to })), ...percents.map((from) => ({ from, to: 100 }))]
/** When each moment is drawn, and then when the lap is over. */
const LAP_AT = Array.from({ length: LAP.length + 1 }, (_, step) => step * SWEEP.frameMs)
/** While the user types, the loop waits: its renders would hold back the ones of each key. */
const TYPING_MS = 400
/** How often an open panel asks for the agents' usage; the worker keeps the last reading for as long. */
const USAGE_MS = 3 * 60_000
/** Group of the jobs no agent could be tied to: logs without a meta.json, or commands run by hand. */
const t = (key: Message, values?: Record<string, string | number>) => translate(env.locale, key, values)
const whenLocal = (at: number, now: number) => when(at, now, env.locale)
const agoLocal = (at: number, now: number) => ago(at, now, env.locale)
const clockLocal = (at: number) => clock(at, env.locale)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Orca runs this module in a hidden window, where Chromium fires timers once a second. What must be quick
// waits on the worker instead, which answers after the time asked: messages are not held back.
async function pause(ms: number): Promise<void> {
  try {
    await plugin.request('jobs.pause', { ms })
  } catch {
    // The worker is restarting: go on at once.
  }
}

interface Play {
  startedAt: number
  ms: number
  show: (progress: number) => void
  done: () => void
}
/** What is moving, by name; one clock draws all of it in the same render. */
const plays = new Map<string, Play>()
let clockRun: Promise<void> | undefined
let queued: (() => void)[] = []

async function runClock(): Promise<void> {
  while (plays.size > 0 || queued.length > 0) {
    const asked = performance.now()
    await pause(FRAME_MS)
    // No worker to keep the pace: finish now rather than leave something halfway.
    const unpaced = performance.now() - asked < FRAME_MS - 2
    const actions = queued
    queued = []
    for (const action of actions) action()
    for (const [id, play] of [...plays]) {
      const spent = Math.min(1, (performance.now() - play.startedAt) / play.ms)
      if (spent < 1 && !unpaced) {
        play.show(1 - (1 - spent) ** 3)
        continue
      }
      plays.delete(id)
      play.done()
    }
  }
}

function startClock(): void {
  clockRun ??= runClock().finally(() => {
    holdSweep()
    clockRun = undefined
  })
}

/** Moves something from 0 to 1, by the time spent, so a late frame never makes it last longer. */
function play(id: string, ms: number, show: Play['show'], done: Play['done']): void {
  if (!read(animated)) {
    plays.delete(id)
    done()
    return
  }
  plays.set(id, { startedAt: performance.now(), ms, show, done })
  show(0)
  startClock()
}

/** Runs a change now, or with the next frame while something moves: between frames it would hold the render. */
function onFrame(change: () => void): void {
  if (!clockRun && performance.now() - sweptAt >= FRAME_MS) {
    holdSweep()
    return change()
  }
  queued.push(change)
  startClock()
}

/** Waits until nothing moves and the last render is old enough for the next to be drawn at once. */
async function calm(): Promise<void> {
  while (clockRun) await clockRun
  holdSweep()
  await pause(FRAME_MS)
  holdSweep()
}

let sweepRun: Promise<void> | undefined
let sweptAt = Number.NEGATIVE_INFINITY
let isVisible = () => true

let heldUntil = 0

/** Keeps the loop from drawing just before or after another render: the later of the two would wait on a timer. */
function holdSweep(ms = 2 * FRAME_MS): void {
  heldUntil = Math.max(heldUntil, performance.now() + ms)
}

function sweeping(): boolean {
  return read(animated) && isVisible() && (read(listing)?.answer.jobs.some((job) => job.status === 'running' && goesRound(job)) ?? false)
}

/** Draws one moment of the lap, unless another render is about to be or just was: the next one makes up for it. */
function sweepTo(step: number): void {
  const moment = LAP[step]
  // Two renders less than a frame apart leave the second waiting on a timer, which here fires once a second.
  if (!moment || performance.now() < heldUntil || performance.now() - sweptAt < 2 * FRAME_MS) return
  const change = () => {
    set(sweep, moment)
    sweptAt = performance.now()
  }
  if (clockRun) queued.push(change)
  else change()
}

async function runSweep(): Promise<void> {
  while (sweeping()) {
    const asked = performance.now()
    try {
      await plugin.request('jobs.beats', { at: LAP_AT })
    } catch {
      return
    }
    // Answered at once, nothing keeps the pace. The next refresh starts the loop again.
    if (performance.now() - asked < FRAME_MS) return
  }
}

/** Keeps the bars without an estimate moving while there is one to see. It is not one of the `plays`: those end,
 *  and a refresh waits for them. */
function startSweep(): void {
  if (sweeping()) sweepRun ??= runSweep().finally(() => {
    sweepRun = undefined
  })
}

const endingTimers = new Map<string, ReturnType<typeof setTimeout>>()

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))
}

function resize(key: string, ms: number, height: (progress: number) => number, done?: () => void): void {
  play(`height:${key}`, ms, (progress) => set(heights, { ...read(heights), [key]: Math.round(height(progress)) }), () => {
    set(heights, without(read(heights), key))
    done?.()
  })
}

// A list that must be read first slides in when it arrives, not while its placeholder shows.
let arriving: 1 | -1 | undefined

/** Slides the list in from the side of the filter that was pressed. */
function slideIn(from: 1 | -1): void {
  if (read(listing)?.key !== JSON.stringify(historyRequest())) {
    arriving = from
    return
  }
  arriving = undefined
  play('slide', SLIDE.ms, (progress) => set(slide, Math.round(from * SLIDE.px * (1 - progress))), () => set(slide, 0))
}

/** Opens or closes a conversation's additional jobs as a short cascade. */
function toggleConversation(id: string, total: number): void {
  const opening = !read(expanded).includes(id)
  set(expanded, opening ? [...read(expanded), id] : read(expanded).filter((other) => other !== id))
  const rows = Math.min(total, CASCADE_ROWS)
  // A press midway turns back from where it was.
  const from = Math.min(read(revealed)[id] ?? (opening ? 0 : rows), rows)
  const to = opening ? rows : 0
  play(`cascade:${id}`, CASCADE, (progress) => set(revealed, { ...read(revealed), [id]: Math.ceil(from + (to - from) * progress) }), () => {
    set(revealed, without(read(revealed), id))
  })
}

/** Brings in the jobs that started since the last read, and keeps those that ended in sight for a moment. */
function animateChanges(before: Job[], after: Job[]): void {
  const known = new Set(before.map((job) => job.key))
  const present = new Set(after.map((job) => job.key))
  const running = new Set(before.flatMap((job) => job.status === 'running' ? [job.key] : []))
  // A command found as a process goes on as its log: the card changes hands, nothing starts.
  const handedOver = new Set(before.flatMap((job) => job.status === 'running' && !present.has(job.key) ? [conversationId(job.session)] : []))
  for (const { key, status, session } of after) {
    if (!key) continue
    if (status === 'running') {
      if (!known.has(key) && !handedOver.has(conversationId(session))) resize(key, ENTER.ms, (progress) => ENTER.px * progress)
    } else if (running.has(key)) {
      set(endings, { ...read(endings), [key]: true })
      clearTimeout(endingTimers.get(key))
      endingTimers.set(key, setTimeout(() => {
        endingTimers.delete(key)
        onFrame(() => resize(key, LEAVE.ms, (progress) => LEAVE.px * (1 - progress), () => set(endings, without(read(endings), key))))
      }, ENDING_MS))
    }
  }
}

function justEnded(job: Job): boolean {
  return job.status !== 'running' && job.key !== undefined && read(endings)[job.key] === true
}

/** While a job enters or leaves, its empty card grows or shrinks in its place. Cutting the job itself
 *  would need a scrolling box, whose scrollbar space makes the card jump sideways. */
function Entering({ job, children }: { job: Job; children: OrcaNode }) {
  const height = job.key === undefined ? undefined : read(heights)[job.key]
  return height === undefined ? <Box>{children}</Box> : <Box height={height} background="muted" radius="sm" />
}

function Sliding({ children }: { children: OrcaNode }) {
  const offset = read(slide)
  // Always as wide as the panel, so cards and bars move without changing size.
  return (
    <Box direction="row" align="start" justify={offset < 0 ? 'end' : 'start'}>
      <Box width={Math.max(offset, 0)} shrink={false} />
      <Box width="100%" shrink={false} minWidth={0}>{children}</Box>
      <Box width={Math.max(-offset, 0)} shrink={false} />
    </Box>
  )
}

function selectedStatus(): JobFilter {
  const value = read(tab)
  return value === 'running' || value === 'failed' || value === 'completed' ? value : 'all'
}

function historyRequest(): HistoryQuery | null {
  const text = read(query).trim()
  const scoped = read(scope) === 'conversation'
  if (!text && !scoped) return null
  return {
    text,
    status: selectedStatus(),
    page: read(historyPage),
    ...(scoped ? { conversation: read(conversation) || null, conversationPage: read(conversationPage) } : {})
  }
}

function queueSearch(value: string): void {
  holdSweep(TYPING_MS)
  set(query, value)
  set(error, null)
  set(historyPage, 0)
  const typed = ++searching
  if (!value.trim()) void refresh()
  else void pause(SEARCH_DELAY_MS).then(() => {
    if (typed === searching) void refresh()
  })
}

async function refresh(force = false): Promise<void> {
  searching++
  const serial = ++reading
  const request = historyRequest()
  const key = JSON.stringify(request)
  const current = () => serial === reading && key === JSON.stringify(historyRequest())
  for (let attempt = 1; attempt <= RETRIES && current(); attempt++) {
    try {
      const locale = language(env.locale)
      if (read(syncedLanguage) !== locale) {
        try {
          await plugin.request('jobs.locale', { locale })
          set(syncedLanguage, locale)
        } catch {
          // The worker may be restarting; try again at the next refresh.
        }
      }
      if (!current()) return
      if (force) await plugin.request('jobs.refresh')
      const history = request ? await plugin.request('jobs.history', request) : null
      const answer = history ?? await plugin.request('jobs.list')
      await calm()
      if (!current()) return
      const previous = read(listing)
      set(listing, { answer, history, key })
      if (previous?.key === key) animateChanges(previous.answer.jobs, answer.jobs)
      if (arriving) slideIn(arriving)
      startSweep()
      set(error, null)
      const path = read(open)
      if (answer.jobs.some((job) => job.path === path)) await loadTail(path)
      return
    } catch (cause) {
      if (!current()) return
      if (attempt < RETRIES) {
        await sleep(RETRY_MS)
        continue
      }
      const detail = cause instanceof Error ? cause.message : String(cause)
      set(error, t('{detail}. Toque em atualizar para tentar de novo.', { detail }))
    }
  }
}

async function loadUsage(now = false): Promise<boolean> {
  if (!read(usageShown)) return true
  try {
    const { lines, failed } = now ? await plugin.request('usage.refresh') : { ...await plugin.request('usage.get'), failed: false }
    await calm()
    set(usage, lines)
    return !failed
  } catch {
    // Kept as it was; the next reading may work.
    return false
  }
}

async function loadMachine(): Promise<void> {
  try {
    const machine = await plugin.request('jobs.machine')
    const current = read(listing)
    if (current) set(listing, { ...current, answer: { ...current.answer, machine } })
  } catch { /* Retain the last machine reading if a refresh fails. */ }
}

/** Runs the reading a refresh button asks for, and shows on the button that it runs and how it went. */
async function pressRefresh(state: typeof jobsRefresh, load: () => Promise<boolean>): Promise<void> {
  if (read(state) === 'busy') return
  set(state, 'busy')
  const [worked] = await Promise.all([load(), pause(REFRESH_MS.busy)])
  const result = worked ? 'done' : 'failed'
  set(state, result)
  await pause(REFRESH_MS.result)
  if (read(state) === result) set(state, 'idle')
}

const refreshJobs = () => pressRefresh(jobsRefresh, async () => {
  // The old problem goes away while it tries again: the same one coming back is then seen as new.
  set(error, null)
  await refresh(true)
  return read(error) === null
})
const refreshUsage = () => pressRefresh(usageRefresh, () => loadUsage(true))

async function loadTail(path: string): Promise<void> {
  try {
    const { text } = await plugin.request('jobs.tail', { path, lines: 80 })
    await calm()
    if (read(open) === path) set(tail, text.trim() ? { path, text } : null)
  } catch {
    if (read(open) === path) set(tail, null)
  }
}

/** Clears finished jobs from the list (their logs stay on disk) and offers to undo it. */
async function clear(list?: Job[]): Promise<void> {
  const keys = list?.flatMap((job) => job.status !== 'running' && job.key ? [job.key] : [])
  if (keys?.length === 0) return
  try {
    let count: number
    if (keys) {
      await plugin.request('jobs.dismiss', { keys })
      count = keys.length
    } else {
      const result = await plugin.request('jobs.dismissAll')
      count = result.hidden
    }
    if (count > 0) set(cleared, { count, keys })
    set(notice, null)
    await refresh()
  } catch (cause) {
    set(notice, t('Não consegui limpar ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
  }
}

/** For a running job the panel has no process of: it can only be hidden, nothing is stopped. */
async function dismissRunning(job: Job): Promise<void> {
  if (!job.key) return
  try {
    await plugin.request('jobs.dismiss', { keys: [job.key] })
    set(cleared, { count: 1, keys: [job.key] })
    set(notice, null)
    await refresh()
  } catch (cause) {
    set(notice, t('Não consegui limpar ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
  }
}

async function undo(): Promise<void> {
  const removed = read(cleared)
  if (!removed) return
  try {
    if (removed.keys) await plugin.request('jobs.restore', { keys: removed.keys })
    else await plugin.request('jobs.restoreAll')
    set(cleared, null)
    await refresh()
  } catch (cause) {
    set(notice, t('Não consegui desfazer ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
  }
}

async function stop(job: Job): Promise<void> {
  set(confirming, '')
  try {
    const { stopped } = await plugin.request('jobs.stop', { path: job.path })
    set(notice, stopped > 0 ? t('Parando {title}…', { title: title(job) }) : t('O processo já tinha terminado.'))
  } catch (cause) {
    set(notice, t('Não consegui parar ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
  }
  await refresh()
}

function toggle(path: string, isOpen: boolean): void {
  onFrame(() => {
    set(open, isOpen ? path : '')
    set(confirming, '')
    set(tail, null)
    if (isOpen) void loadTail(path)
  })
}

export function setup(ctx: PanelContext): () => void {
  let closed = false
  isVisible = () => !closed && read(ctx.visible)
  ctx.subscriptions.push(plugin.on('jobs.changed', () => void refresh()))
  ctx.subscriptions.push(plugin.on('jobs.beat', ({ step }) => sweepTo(step)))
  const readAnimated = () => settings.get('animations').then((value) => {
    set(animated, value !== false)
    startSweep()
  }, () => undefined)
  ctx.subscriptions.push(settings.onDidChange(() => void readAnimated()))
  void readAnimated()
  void refresh()
  void loadUsage()
  usageTimer = setInterval(() => void loadUsage(), USAGE_MS)
  machineTimer = setInterval(() => { if (!closed && read(ctx.visible) && read(machineShown)) void loadMachine() }, 5_000)
  return () => {
    closed = true
    searching++
    clearInterval(usageTimer)
    clearInterval(machineTimer)
    for (const timer of endingTimers.values()) clearTimeout(timer)
    endingTimers.clear()
    plays.clear()
    queued = []
    reading++
  }
}

function title(job: Job): string {
  return job.title ?? (job.kind === 'run' ? job.family : job.name)
}

// ── Details ────────────────────────────────────────────────────────────────────────────────

const MARK: Record<Step['state'], string> = { done: '✓', failed: '✗', running: '●', pending: '○', cancelled: '⊘', skipped: '–' }
const MARK_TONE: Record<Step['state'], 'success' | 'danger' | 'accent' | 'warning' | undefined> = {
  done: 'success',
  failed: 'danger',
  running: 'warning',
  pending: undefined,
  cancelled: 'warning',
  skipped: undefined
}

function stepTime(step: Step, now: number): string {
  if (step.state === 'running') {
    const spent = step.startedAt ? duration(now - step.startedAt) : '…'
    return step.expectedMs ? t('{spent} de {expected}', { spent, expected: about(step.expectedMs) }) : spent
  }
  if (step.state === 'skipped') return t('não rodou')
  if (step.unseen) return t('antes da leitura')
  if (step.state === 'cancelled') return t('cancelada')
  if (step.durationMs !== undefined) return duration(step.durationMs)
  return step.expectedMs ? about(step.expectedMs) : ''
}

function StatusMark({ mark, tone }: { mark: string; tone?: Tone }) {
  return (
    <Box width={14} shrink={false} align="center">
      <Text size="xs" tone={tone} muted={!tone} weight="semibold">{mark}</Text>
    </Box>
  )
}

function StepRow({ step, now }: { step: Step; now: number }) {
  const current = step.state === 'running'
  return (
    <Box direction="row" align="center" justify="between" paddingX="xs" gap="xs">
      <Box direction="row" grow minWidth={0} gap="xs">
        <StatusMark mark={MARK[step.state]} tone={MARK_TONE[step.state]} />
        <Text size="xs" tone={current ? 'warning' : undefined} muted={step.state === 'pending' || step.state === 'skipped'}
          weight={current ? 'medium' : 'regular'} truncate>{step.name}</Text>
      </Box>
      <Box shrink={false}><Text size="xs" muted>{stepTime(step, now)}</Text></Box>
    </Box>
  )
}

function Steps({ steps, now }: { steps: Step[]; now: number }) {
  return (
    <Box background="muted" radius="sm" padding="xs" gap="xs">
      {steps.map((step) => <StepRow step={step} now={now} />)}
    </Box>
  )
}

/** `7/8 passaram · 1 falhou`, or `667/668 testes passaram`: passed of the total counted. */
function countText(tally: Job['tally']): string {
  if (!tally || tally.total === 0) return ''
  const failed = tally.failed ? t(tally.failed === 1 ? '{count} falhou' : '{count} falharam', { count: tally.failed }) : ''
  const passed = t(tally.unit === 'tests' ? '{passed}/{total} testes passaram' : '{passed}/{total} passaram', { passed: tally.passed, total: tally.total })
  return [passed, failed].filter(Boolean).join(' · ')
}

/** The steps' tally, then the tests' when the job counts both: `7/8 passaram · 667/667 testes passaram`. */
function tallyText(job: Job): string {
  return [countText(job.tally), countText(job.tests)].filter(Boolean).join(' · ')
}

function jobHasFailures(job: Job): boolean {
  return job.status === 'failed' || Boolean(job.tally?.failed || job.tests?.failed) ||
    job.steps.some((step) => step.state === 'failed')
}

/** How a job ended, in a few words: the tests or steps that failed, or all that passed, or else its state. */
function outcomeOf(job: Job, label: string, tone?: Tone) {
  const counts = [job.tests, job.tally].filter((tally) => tally !== undefined && tally.total > 0)
  const counted = counts.find((tally) => tally?.failed) ?? counts[0]
  const failed = counted?.failed
  const text = failed
    ? counted.unit === 'tests'
      ? t(failed === 1 ? '{count} teste falhou' : '{count} testes falharam', { count: failed })
      : t(failed === 1 ? '{count} falhou' : '{count} falharam', { count: failed })
    : job.status === 'passed' && counted ? countText(counted) : label
  return { text, tone: failed ? ('danger' as const) : tone, passed: failed ? t('{passed} de {total} passaram', { passed: counted.passed, total: counted.total }) : '' }
}

/** The whole result of an open job: what failed and how much passed, and why on a block of its own. */
function JobResult({ job, label, tone, reason }: { job: Job; label: string; tone?: Tone; reason?: string }) {
  const outcome = outcomeOf(job, label, tone)
  return (
    <Box gap="xs">
      <Row justify="between" gap="xs">
        <Text size="xs" weight="semibold" tone={outcome.tone} muted={!outcome.tone}>{outcome.text}</Text>
        {outcome.passed ? <Text size="xs" muted>{outcome.passed}</Text> : null}
      </Row>
      {reason ? <Box background="muted" radius="sm" padding="xs"><Text size="xs" muted>{reason}</Text></Box> : null}
    </Box>
  )
}

/** A small heading and what it names. */
function Field({ label, children }: { label: string; children: OrcaNode }) {
  return (
    <Box gap="xs" minWidth={0}>
      <Text size="xs" muted weight="medium">{label}</Text>
      {children}
    </Box>
  )
}

/** What a job is, for whoever wants more than its line: the command, where and when, the output. */
function Details({ job, now }: { job: Job; now: number }) {
  const shown = read(tail)
  const output = shown?.path === job.path ? shown.text : ''
  const command = job.asked ?? job.command
  const running = job.status === 'running'
  const facts: { label: string; value: string | number; tone?: Tone }[] = [
    { label: t('Tipo'), value: localizedWork(job) ?? t('Comando') },
    ...(job.helper ? [{ label: t('Subagente'), value: job.helper }] : []),
    ...(job.where ? [{ label: t('Projeto'), value: job.where }] : []),
    { label: running ? t('Início') : t('Quando'), value: running ? whenLocal(job.startedAt, now) : `${whenLocal(job.startedAt, now)} – ${clockLocal(job.modifiedAt)}` },
    ...(running ? [] : [{ label: t('Duração'), value: duration(job.modifiedAt - job.startedAt) }]),
    ...(job.expectedMs ? [{ label: t('Costuma levar'), value: about(job.expectedMs) }] : []),
    ...(job.estimate?.basis ? [{ label: t('Previsão'), value: job.estimate.basis }] : []),
    ...(job.exitCode !== undefined
      ? [{ label: t('Código de saída'), value: job.exitCode, tone: job.status === 'failed' ? ('danger' as const) : job.status === 'passed' ? ('success' as const) : undefined }]
      : running
        ? []
        : [{ label: t('Código de saída'), value: t('desconhecido') }])
  ]
  return (
    <Box paddingX="sm" paddingY="sm" gap="md">
      <Separator />
      {command ? <Field label={t('Comando')}><CodeView code={command} language="bash" wrap maxHeight="sm" label={t('Comando')} /></Field> : null}
      <Grid columns={2} gap="sm">
        {facts.map(({ label, value, tone }) => <Field label={label}><Text size="sm" tone={tone}>{String(value)}</Text></Field>)}
      </Grid>
      {job.steps.length > 0 ? <Field label={t('Etapas')}><Steps steps={job.steps} now={now} /></Field> : null}
      {output ? <Field label={t('Últimas linhas')}><CodeView code={output} wrap maxHeight="md" label={t('Últimas linhas')} /></Field> : null}
      {running ? <StopControl job={job} /> : (
        <Row justify="end">
          <Button size="xs" variant="ghost" icon="close" tooltip={t('O log continua no disco')} onPress={() => void clear([job])}>
            {t('Tirar da lista')}
          </Button>
        </Row>
      )}
    </Box>
  )
}

/** Stop is two presses: the first asks here, so a stray click does not kill a long build. */
function StopControl({ job }: { job: Job }) {
  if (job.pid === undefined) {
    if (job.source !== 'process') return null
    return (
      <Row justify="end">
        <Button size="xs" variant="ghost" icon="close" tooltip={t('Sem processo para parar: só sai do painel')} onPress={() => void dismissRunning(job)}>
          {t('Tirar da lista')}
        </Button>
      </Row>
    )
  }
  if (read(confirming) !== job.path) {
    return (
      <Row justify="end">
        <Button size="xs" variant="ghost" icon="stop" onPress={() => onFrame(() => set(confirming, job.path))}>{t('Parar')}</Button>
      </Row>
    )
  }
  return (
    <Row justify="between" gap="sm" wrap>
      <Text size="xs" tone="danger">
        {t('Parar este job e o que ele iniciou?')}
      </Text>
      <Row gap="xs">
        <Button size="xs" variant="ghost" onPress={() => onFrame(() => set(confirming, ''))}>
          {t('Cancelar')}
        </Button>
        <Button size="xs" tone="danger" onPress={() => void stop(job)}>
          {t('Parar')}
        </Button>
      </Row>
    </Row>
  )
}

// ── Jobs ───────────────────────────────────────────────────────────────────────────────────

const AGENTS = {
  claude: { name: 'Claude', icon: 'assets/claude.png' },
  codex: { name: 'Codex', icon: 'assets/codex.png' },
  other: { name: 'Agente', icon: 'assets/agent.png' },
  local: { name: 'Local', icon: 'assets/local.png' }
} as const

function localizedWork(job: Job): string | undefined {
  if (!job.work) return job.what
  const label = WORK_LABEL[job.work]
  if (job.what && job.what !== label) return job.what
  return label === 'Build' || label === 'Git' ? label : t(label)
}

function jobOrigin(job: Job) {
  const owner = job.session?.agent
  const style = AGENTS[owner ?? 'local']
  const agent = { ...style, name: job.session?.provider ?? (style.name === 'Agente' || style.name === 'Local' ? t(style.name) : style.name) }
  // The conversation's header already names the agent and its project.
  const project = job.where === job.session?.label.split(' · ')[1] ? undefined : job.where
  const work = localizedWork(job)
  const kind = work === title(job) || work === t('Comando') ? undefined : work
  const details = [
    project,
    job.helper ? `via ${job.helper}` : undefined
  ].filter(Boolean).join(' · ')
  return { agent, kind, details, metadata: [kind, details].filter(Boolean).join(' · ') }
}

/** The agent's icon and name, then what is muted beside it. */
function AgentLine({ job, name, detail }: { job: Job; name?: string; detail?: string }) {
  const { agent } = jobOrigin(job)
  const icon = job.session?.agent === 'codex' && env.theme.colorScheme === 'light' ? 'assets/codex-light.png' : agent.icon
  return (
    <Row gap="xs">
      <Box width={17} height={17} shrink={false}><Image src={icon} alt="" size="full" /></Box>
      <Text size="xs" weight="medium" truncate>{name ?? agent.name}</Text>
      {detail ? <Text size="xs" muted truncate>· {detail}</Text> : null}
    </Row>
  )
}

/** A filled block. The light theme's fill is also its hover colour, so there it is outlined instead. */
function Surface({ children }: { children: OrcaNode }) {
  const light = env.theme.colorScheme === 'light'
  return <Box radius="md" background={light ? 'card' : 'muted'} border={light}>{children}</Box>
}

/** A block that lights up under the pointer and answers a press anywhere on it; it cannot hold controls. */
function Pressable({ label, current, onPress, children }: { label: string; current?: boolean; onPress?: () => void; children: OrcaNode }) {
  return (
    <List label={label}>
      <ListItem current={current} onPress={onPress}>
        <Box gap="xs">{children}</Box>
      </ListItem>
    </List>
  )
}

/** Which way a press goes. Not a button: the whole block around it answers the press. */
function Chevron({ open: isOpen }: { open: boolean }) {
  return <Box shrink={false}><Text size="xs" muted>{isOpen ? '▴' : '▾'}</Text></Box>
}

/** A job's name on a line of its own, and under it its kind in a badge, the rest muted and when it was. */
function JobIdentity({ job, time }: { job: Job; time?: string }) {
  const { kind, details } = jobOrigin(job)
  return (
    <Box grow minWidth={0} gap="none">
      <Text size="sm" weight="semibold">{title(job)}</Text>
      <Box direction="row" justify="between" align="center" gap="xs">
        <Box direction="row" grow minWidth={0} align="center" gap="xs">
          {kind ? <Box shrink={false}><Badge>{kind}</Badge></Box> : null}
          {details ? <Text size="xs" muted truncate>{details}</Text> : null}
        </Box>
        {time ? <Box shrink={false}><Text size="xs" muted>{time}</Text></Box> : null}
      </Box>
    </Box>
  )
}

/** More slices than this would be too thin to tell apart beside a card of two lines. */
const MAX_SLICES = 12

/** One slice each while they fit; past that, each colour keeps its share of the bar, and none is left out. */
export function slicesOf(tones: (Tone | undefined)[]): (Tone | undefined)[] {
  if (tones.length <= MAX_SLICES) return tones
  const counts = new Map<Tone | undefined, number>()
  for (const tone of tones) counts.set(tone, (counts.get(tone) ?? 0) + 1)
  return [...counts].flatMap(([tone, count]) => Array.from({ length: Math.max(1, Math.round(count / tones.length * MAX_SLICES)) }, () => tone))
}

/** The coloured bar on the left of a card: slices from top to bottom, with a line of space where the colour changes. */
function SideBar({ tones }: { tones: (Tone | undefined)[] }) {
  const slices = slicesOf(tones)
  // Orca paints a box's full colour only on its 1 px border, so a solid bar 4 px wide is two boxes side by side.
  const line = (tone: Tone | undefined) => <Box width={2} shrink={false} border={tone ?? true} background={tone ?? 'muted'} />
  return (
    <Box width={4} shrink={false}>
      {slices.flatMap((tone, index) => [
        index > 0 && tone !== slices[index - 1] ? <Box height={1} shrink={false} /> : null,
        <Box direction="row" align="stretch" gap="none" grow>{line(tone)}{line(tone)}</Box>
      ])}
    </Box>
  )
}

/** One job inside its task's card: only its bar sets it apart. */
function JobFrame({ tones, children }: { tones: (Tone | undefined)[]; children: OrcaNode }) {
  return (
    <Box direction="row" align="stretch" gap="xs">
      <SideBar tones={tones} />
      <Box gap="xs" grow minWidth={0}>{children}</Box>
    </Box>
  )
}

/** A job's colour as a whole. While it runs, a failed step only makes it amber: it can still go on. */
function jobTone(job: Job, now: number): Tone | undefined {
  // Grey: neither running nor in need of attention.
  if (job.queued) return undefined
  if (job.status === 'running') {
    return jobHasFailures(job) || warning(job, now) || job.work === 'wait' || job.estimate?.overdue ? 'warning' : 'accent'
  }
  return job.status === 'passed' && jobHasFailures(job) ? 'danger' : STATE[job.status].tone
}

/** One colour per step while a job runs, or when it passed with a step that failed; otherwise the job's own. */
function jobTones(job: Job, now: number): (Tone | undefined)[] {
  const tone = jobTone(job, now)
  const split = job.queued ? false : job.status === 'running' ? job.steps.length > 0 : job.status === 'passed' && job.steps.some((step) => step.state === 'failed')
  if (!split) return [tone]
  return job.steps.map(({ state }) => state === 'running' ? tone : state === 'done' ? 'success' : state === 'failed' ? 'danger' : undefined)
}

/** The one thing worth a warning while a job runs. */
function warning(job: Job, now: number): string {
  if (job.queued) return ''
  const slow = job.steps.find(
    (step) => step.state === 'running' && step.expectedMs && step.expectedMs > 10_000 && step.startedAt && now - step.startedAt > step.expectedMs * SLOW_FACTOR
  )
  if (slow) return t('{step} está {factor}× mais lenta que o normal ({time}).', { step: slow.name, factor: SLOW_FACTOR, time: about(slow.expectedMs ?? 0) })
  // A process has no last write to go quiet.
  if (job.source !== 'process' && now - job.modifiedAt > QUIET_MS) return t('Sem saída há mais de {minutes} min: pode estar travado.', { minutes: QUIET_MS / 60_000 })
  return ''
}

/** How far a running job is, by its estimate or else by its plan; no percentage when it has neither. */
function progressOf({ estimate, steps }: Job) {
  const observed = steps.filter((step) => step.state === 'done' || step.state === 'failed')
  // Open-ended logs and process output can reveal new steps later.
  const hasPlan = steps.some((step) => step.state === 'pending')
  const estimated = estimate && !estimate.overdue
    ? Math.min(99, Math.round(estimate.progress * 100))
    : undefined
  return { observed, hasPlan, estimated, percent: estimated ?? (hasPlan ? Math.round(observed.length / steps.length * 100) : undefined) }
}

/** Whether a running job's bar goes round: nothing says how far it is, and it is expected to end. A server is not. */
function goesRound(job: Job): boolean {
  return !job.queued && job.work !== 'server' && progressOf(job).percent === undefined
}

/** A stretch of the thin bar, 4 px high. Orca paints a box's full colour only on its 1 px border, so a solid line
 *  is a box 2 px high, and this is two of them. */
function Stretch({ tone }: { tone?: Tone }) {
  const line = <Box height={2} shrink={false} radius="full" border={tone ?? true} />
  return <Box>{line}{line}</Box>
}

/** The grey of the bar without an estimate, which Orca has no tone for: a picture of it, cut to the bar's height. */
function Grey() {
  return (
    <Box direction="row" align="stretch" height={4}>
      <Image src="assets/bar.png" alt="" size="full" fit="cover" rounded />
    </Box>
  )
}

/** The bar of a running job, filled from `from` to `to` percent. It is drawn here, since Orca's is 8 px high and
 *  cannot empty from the left. */
function Bar({ from = 0, to, grey = false }: { from?: number; to: number; grey?: boolean }) {
  // The three stretches are always there, so the picture is not read again each time the fill comes back. An empty
  // one draws nothing, as its border alone would show as a dot.
  return (
    <Box direction="row" gap="none" paddingY="xs">
      <Box width={`${from}%`} shrink={false}>{from > 0 ? <Stretch /> : null}</Box>
      <Box width={`${to - from}%`} shrink={false}>{grey ? <Grey /> : to > from ? <Stretch tone="accent" /> : null}</Box>
      <Box grow minWidth={0}>{to < 100 ? <Stretch /> : null}</Box>
    </Box>
  )
}

/** The bar of a job with no end in sight goes round: it fills from the left, then empties from the left. */
function EndlessProgress({ moving }: { moving: boolean }) {
  const { from, to } = moving && read(animated) ? read(sweep) : { from: 0, to: 0 }
  return <Bar from={from} to={to} grey />
}

/** How long a running job still has, or why there is no saying. */
function headline(job: Job): { value: string; tone?: Tone; number?: string } {
  const { estimate, steps } = job
  const { observed, hasPlan, estimated } = progressOf(job)
  const number = estimated !== undefined
    ? t('≈{percent}% estimado', { percent: estimated })
    : hasPlan ? t('{done}/{total} etapas', { done: observed.length, total: steps.length }) : undefined
  if (!estimate) return { value: t('Sem previsão'), number }
  return estimate.overdue
    ? { value: t('Passou do previsto'), tone: 'warning', number }
    : { value: t('Faltam {time}', { time: about(estimate.remainingMs) }), tone: 'accent', number }
}

function RunningProgress({ job, now }: { job: Job; now: number }) {
  const { steps } = job
  const current = steps.find((step) => step.state === 'running')
  const { observed, percent } = progressOf(job)
  const { value, tone, number } = headline(job)
  const shown = observed.slice(current ? -2 : -3)
  if (current) shown.push(current)

  return (
    <Box paddingX="xs" gap="xs">
      {goesRound(job) && !read(animated) ? <Spinner label={t('Em andamento, sem previsão')} labelHidden /> : null}
      <Row justify="between" gap="xs">
        <Text size="xs" weight="semibold" tone={tone}>{value}</Text>
        {number ? <Text size="xs" muted>{number}</Text> : null}
      </Row>
      {percent === undefined ? <EndlessProgress moving={goesRound(job)} /> : <Bar to={percent} />}
      {shown.map((step) => <StepRow step={step} now={now} />)}
      {job.lastLine && job.lastLine !== current?.name ? <Text size="xs" muted truncate>{job.lastLine}</Text> : null}
    </Box>
  )
}

/** A job of a card: a press anywhere on it, bar included, opens or closes its details under it. */
function JobBlock({ job, now, children }: { job: Job; now: number; children: OrcaNode }) {
  const isOpen = read(open) === job.path
  return (
    <Box gap="none">
      <Pressable label={t(isOpen ? 'Fechar detalhes de {title}' : 'Ver detalhes de {title}', { title: title(job) })} onPress={() => toggle(job.path, !isOpen)}>
        <JobFrame tones={jobTones(job, now)}>
          <Box direction="row" align="start" gap="xs" paddingX="xs">
            <Box grow minWidth={0} gap="xs">{children}</Box>
            <Chevron open={isOpen} />
          </Box>
        </JobFrame>
      </Pressable>
      {isOpen ? <Details job={job} now={now} /> : null}
    </Box>
  )
}

function RunningCard({ job, now }: { job: Job; now: number }) {
  const waiting = job.work === 'wait'
  const isOpen = read(open) === job.path
  const alert = warning(job, now)
  const counted = tallyText(job)
  // Red belongs to jobs that ended: a script can go on after one of its steps fails.
  const failing = jobHasFailures(job)
  const since = <Text size="xs" muted>{job.queued ? `${t('Na fila')} ` : waiting ? `${t('Em espera')} · ` : `${t('Iniciou')} `}<RelativeTime at={job.queued?.since ?? job.startedAt} /></Text>
  return (
    <JobBlock job={job} now={now}>
      <JobIdentity job={job} />
      {job.queued ? (
        <Text size="xs" muted>
          {job.queued.reason && job.queued.reason !== 'memory' && job.queued.reason !== 'ahead' ? t(WHY[job.queued.reason])
            : job.queued.reason === 'memory' ? t('Esperando memória livre')
            : job.queued.behind ? t('Atrás de: {job}', { job: job.queued.behind }) : t('Na fila')}
          {job.queued.leftMs && (!job.queued.reason || job.queued.reason === 'ahead') ? ` · ${t('falta {time}', { time: about(job.queued.leftMs) })}` : ''}
        </Text>
      ) : <RunningProgress job={job} now={now} />}
      {failing ? <Text size="xs" tone="warning" weight="medium">{t('Já teve falha, mas continua rodando')}</Text> : null}
      {counted ? <Text size="xs" muted truncate={!isOpen}>{counted}</Text> : null}
      {alert ? <Text size="xs" tone="warning">{alert}</Text> : null}
      {since}
    </JobBlock>
  )
}

// The word identifies the state without relying on colour.
const STATE: Record<Exclude<JobStatus, 'running'>, { tone?: Tone; label: Message; short?: Message }> = {
  passed: { tone: 'success', label: 'Passou' },
  failed: { tone: 'danger', label: 'Falhou' },
  cancelled: { label: 'Cancelado' },
  idle: { tone: 'warning', label: 'Parou de emitir saída', short: 'Sem saída' },
  ended: { label: 'Encerrado' }
}

function JobRow({ job, now }: { job: Job; now: number }) {
  if (job.status === 'running') return <RunningCard job={job} now={now} />

  const isOpen = read(open) === job.path
  const { label, short } = STATE[job.status]
  const tone = jobTone(job, now)
  const outcome = outcomeOf(job, t(short ?? label), tone)
  const time = agoLocal(job.modifiedAt, now)
  const failed = job.status === 'failed'
  const reason = failed && job.ceilingMb ? t('Encerrado ao chegar a {size} GB de memória, para não travar o computador', { size: (job.ceilingMb / 1024).toFixed(1) }) : failed ? job.reason ?? (job.exitCode === undefined ? '' : `${t('Código de saída')} ${job.exitCode}`) : ''
  return (
    <JobBlock job={job} now={now}>
      {isOpen ? (
        <Box gap="xs">
          <JobIdentity job={job} time={time} />
          <JobResult job={job} label={t(short ?? label)} tone={tone} reason={reason} />
        </Box>
      ) : (
        <Box gap="none">
          <Text size="sm" weight="semibold" truncate>{title(job)}</Text>
          <Box direction="row" justify="between" align="center" gap="xs">
            <Text size="xs" weight="medium" tone={outcome.tone} muted={!outcome.tone} truncate>{outcome.text}</Text>
            <Box shrink={false}><Text size="xs" muted>{time}</Text></Box>
          </Box>
        </Box>
      )}
    </JobBlock>
  )
}

// ── Conversations ──────────────────────────────────────────────────────────────────────────

/** How many run, failed and went well, each in its state's colour; `brief` leaves only the numbers. */
function Counts({ list, brief = false }: { list: Job[]; brief?: boolean }) {
  const of = (status: JobStatus) => list.filter((job) => job.status === status).length
  const queued = list.filter((job) => job.status === 'running' && job.queued).length
  const [running, failed, passed] = [of('running') - queued, of('failed'), of('passed')]
  const parts: { text: string; tone?: 'accent' | 'danger' | 'success' }[] = []
  if (running) parts.push({ text: `● ${running}${brief ? '' : ` ${t('rodando')}`}`, tone: 'accent' })
  if (queued) parts.push({ text: `◷ ${queued}${brief ? '' : ` ${t('na fila')}`}` })
  if (failed) parts.push({ text: `✗ ${failed}${brief ? '' : ` ${t(failed === 1 ? 'falha' : 'falhas')}`}`, tone: 'danger' })
  if (passed) parts.push({ text: `✓ ${passed}`, tone: 'success' })
  return (
    <Row gap="sm">
      {parts.map(({ text, tone }) => (
        <Text size="xs" weight="medium" tone={tone} muted={!tone}>
          {text}
        </Text>
      ))}
    </Row>
  )
}

interface Group {
  id: string
  title: string
  /** The agent and its folder, or where jobs without one come from. */
  from: string
  jobs: Job[]
}

/** Whether a task has something running or waiting, or a job that ended a moment ago. */
const isActive = (group: Group) => group.jobs.some((job) => job.status === 'running' || justEnded(job))

/** Jobs by the conversation that started them: those with something running first, then the newest. */
function conversations(list: Job[]): Group[] {
  const groups = new Map<string, Group>()
  for (const job of list) {
    const { session } = job
    const id = conversationId(session) ?? 'none'
    const label = session?.agent ? session.label : ''
    const group = groups.get(id) ?? { id, title: label || t('Fora de um agente'), from: label ? '' : t('Terminal, rotina ou aplicativo'), jobs: [] }
    if (session?.agent && session.title) Object.assign(group, { title: session.title, from: label })
    group.jobs.push(job)
    groups.set(id, group)
  }
  const active = (group: Group) => Number(isActive(group))
  // By start, which never changes: by the last write, running jobs swapped places on every line.
  const newest = (group: Group) => Math.max(...group.jobs.map((job) => job.startedAt))
  return [...groups.values()].sort((a, b) => active(b) - active(a) || newest(b) - newest(a))
}

/** The heading of a group of cards: its colour, its name and how many there are. */
function SectionTitle({ label, count, tone }: { label: string; count: number; tone?: Tone }) {
  return (
    <Row justify="between" gap="sm">
      <Row gap="xs">
        <Text size="xs" tone={tone} muted={!tone}>●</Text>
        <Text size="sm" weight="semibold">{label}</Text>
      </Row>
      <Badge>{String(count)}</Badge>
    </Row>
  )
}

/** One card: whatever belongs to a task stays inside its border. No margin of its own, so all of it answers a press. */
function Wrapper({ children }: { children: OrcaNode }) {
  return <Box background="card" border radius="lg" gap="none">{children}</Box>
}

/** A task with all its jobs in one card: its name and agent, what runs, and the ended ones when opened. */
function Conversation({ group, now, browsingHistory }: { group: Group; now: number; browsingHistory: boolean }) {
  const { jobs: list } = group
  const running: Job[] = []
  const waiting: Job[] = []
  const ended: Job[] = []
  const failed: Job[] = []
  const finished: Job[] = []
  for (const job of list) {
    if (job.status === 'running') (isMinor(job.work) ? waiting : running).push(job)
    else if (justEnded(job)) ended.push(job)
    else if (job.status === 'failed') failed.push(job)
    else finished.push(job)
  }
  running.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path))
  waiting.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path))
  const additionalCount = failed.length + finished.length
  const isExpanded = read(expanded).includes(group.id)
  const agentJob = list.find((job) => job.session?.agent)
  const toggleJobs = () => onFrame(() => toggleConversation(group.id, additionalCount))
  const shownCount = read(revealed)[group.id] ?? (isExpanded ? additionalCount : 0)
  const active = [
    ...running.map((job) => <Entering job={job}><RunningCard job={job} now={now} /></Entering>),
    ...ended.map((job) => <Entering job={job}><JobRow job={job} now={now} /></Entering>),
    ...waiting.map((job) => <Entering job={job}><JobRow job={job} now={now} /></Entering>)
  ]
  const shown = additionalCount > 0 ? [...failed, ...finished].slice(0, shownCount).map((job) => <JobRow job={job} now={now} />) : []
  const updated = Math.max(...list.map((job) => job.modifiedAt))
  const label = t(isExpanded ? 'Fechar {title}' : 'Abrir {title}', { title: group.title })
  const more = <Text size="xs" weight="medium">{isExpanded ? t('Ver menos') : t(additionalCount === 1 ? 'Ver mais 1 job' : 'Ver mais {count} jobs', { count: additionalCount })}</Text>
  // With nothing hidden, the name opens the details of the first job, or closes the one that is open.
  const first = list.find((job) => job.path === read(open)) ?? running[0] ?? ended[0] ?? waiting[0]
  const press = additionalCount > 0 ? toggleJobs : first ? () => toggle(first.path, read(open) !== first.path) : undefined
  // Closed and with nothing running, the card is one block; otherwise the way to the other jobs is at its end.
  const folded = active.length === 0 && shown.length === 0
  return (
    <Wrapper>
      <Pressable label={label} onPress={press}>
        <Box paddingX="xs" paddingY="xs" gap="xs">
          <Box direction="row" align="start" justify="between" gap="xs">
            <Box grow minWidth={0}><Text weight="semibold">{group.title}</Text></Box>
            <Chevron open={additionalCount > 0 ? isExpanded : first !== undefined && read(open) === first.path} />
          </Box>
          {agentJob ? (
            <AgentLine job={agentJob} detail={agentJob.session?.label.split(' · ')[1]} />
          ) : list[0] ? <AgentLine job={list[0]} name={group.from} /> : null}
          <Box direction="row" justify="between" align="center" gap="xs">
            <Counts list={list} brief />
            {/* What runs says when it started. */}
            {active.length ? null : <Text size="xs" muted>{t('Atualizado {time}', { time: agoLocal(updated, now) })}</Text>}
          </Box>
          {folded ? more : null}
        </Box>
      </Pressable>
      {[...active, ...shown].map((row) => <Box gap="none"><Separator />{row}</Box>)}
      {additionalCount > 0 && !folded ? (
        <Box gap="none">
          <Separator />
          <Pressable label={label} onPress={toggleJobs}>
            <Box direction="row" justify="between" align="center" gap="xs" paddingX="xs">{more}<Chevron open={isExpanded} /></Box>
          </Pressable>
        </Box>
      ) : null}
      {isExpanded && additionalCount > 0 && !browsingHistory ? (
        <Box direction="row" justify="end" paddingX="sm" paddingY="xs">
          <Button size="xs" variant="ghost" icon="delete" tooltip={t('Limpar o histórico desta conversa')} onPress={() => void clear(list)}>{t('Limpar histórico')}</Button>
        </Box>
      ) : null}
    </Wrapper>
  )
}

const NOTHING: Record<JobFilter, Message> = { all: 'Nenhum job', running: 'Nada rodando', failed: 'Nenhuma falha', completed: 'Nenhum job concluído' }

function Pagination({ page, pages, label, change }: Page & { label: Message; change: (page: number) => void }) {
  if (pages <= 1) return null
  const detail = t('Página {page} de {pages}', { page: page + 1, pages })
  return (
    <Row justify="between" gap="sm">
      <Button size="xs" variant="ghost" tooltip={t(label)} disabled={page === 0} onPress={() => change(page - 1)}>{t('Anterior')}</Button>
      <Text size="xs" muted>{detail}</Text>
      <Button size="xs" variant="ghost" tooltip={t(label)} disabled={page >= pages - 1} onPress={() => change(page + 1)}>{t('Próxima')}</Button>
    </Row>
  )
}

function Body({ filter, list, now, browsingHistory }: { filter: JobFilter; list: Job[]; now: number; browsingHistory: boolean }) {
  const shown = browsingHistory ? list : list.filter((job) => matchesStatus(job, filter) || (filter === 'running' && justEnded(job)))
  if (shown.length === 0) {
    return (
      <EmptyState
        icon={filter === 'failed' ? 'check' : 'activity'}
        title={browsingHistory ? t('Nenhum resultado') : t(NOTHING[filter])}
        description={filter === 'all' && !browsingHistory ? t('Os comandos longos dos agentes aparecem aqui sozinhos. Para acompanhar um seu, rode com `jobrun -- comando`.') : undefined}
      />
    )
  }
  const groups = conversations(shown)
  const active = groups.filter(isActive)
  const over = groups.filter((group) => !isActive(group))
  const sections: { label: Message; tone: Tone; groups: Group[] }[] = [
    { label: 'Em andamento', tone: 'accent', groups: active },
    { label: 'Histórico', tone: 'success', groups: over }
  ]
  return (
    <Stack gap="md">
      {sections.filter((section) => section.groups.length > 0).map((section) => (
        <Stack gap="sm">
          <SectionTitle label={t(section.label)} tone={section.tone} count={section.groups.length} />
          {section.groups.map((group) => <Conversation group={group} now={now} browsingHistory={browsingHistory} />)}
        </Stack>
      ))}
    </Stack>
  )
}

/** Something the panel has to say, with at most one thing to do about it. */
function Notices({ problem, cleanup }: { problem: string | null; cleanup?: string }) {
  const gone = read(cleared)?.count ?? 0
  const note = read(notice)
  if (!gone && !note && !cleanup && !problem) return null
  return (
    <Stack gap="sm">
      {gone ? (
        <Row justify="between" gap="sm">
          <Text size="xs" muted>
            {t(gone === 1 ? '1 job tirado da lista' : '{count} jobs tirados da lista', { count: gone })}
          </Text>
          <Button size="xs" variant="ghost" onPress={() => void undo()}>
            {t('Desfazer')}
          </Button>
        </Row>
      ) : null}
      {note ? (
        <Text size="xs" muted>
          {note}
        </Text>
      ) : null}
      {cleanup ? (
        <Callout tone="warning" title={t('A limpeza de logs antigos falhou')}>
          <Text size="xs">{cleanup}</Text>
          <Text size="xs" muted>
            {t('Tenta de novo sozinha. O script fica em Settings → Plugins → Longrun.')}
          </Text>
        </Callout>
      ) : null}
      {problem ? (
        <Callout tone="danger" title={t('Não foi possível ler os jobs')}>
          <Text size="xs">{problem}</Text>
        </Callout>
      ) : null}
    </Stack>
  )
}

// ── Usage ──────────────────────────────────────────────────────────────────────────────────

const WINDOW: Record<UsageWindow['kind'], { short: Message; long: Message }> = {
  '5h': { short: '5h', long: 'Limite de 5 horas' },
  week: { short: '7d', long: 'Limite semanal' },
  month: { short: '30d', long: 'Limite mensal' }
}
const WINDOWS = ['5h', 'week', 'month'] as const satisfies readonly UsageWindow['kind'][]
/** Drawn by `npm run rings`, one for every 2%; amber and red as the text beside it. */
const RING_STEP = 2
/** What is left of a limit, in percent, when it is amber and when it is red. */
const LOW_LEFT = 20
const EMPTY_LEFT = 5
const RING_PX = 20
/** An `xs` icon button, so the spinner in its place moves nothing. */
const REFRESH_PX = 24
/** How the width is split: a weekly reset also names its day. */
const SHARES = { name: 24, '5h': 33, week: 43, month: 43 } as const

/** The ring for what is left: rounded up, so never empty while something remains nor in a worse colour than
 *  its text, and never whole once something was used. */
export function ringOf(left: number): string {
  const step = Math.min(Math.ceil(left / RING_STEP) * RING_STEP, left < 100 ? 100 - RING_STEP : 100)
  const shown = left <= EMPTY_LEFT ? Math.min(step, EMPTY_LEFT - 1) : step
  return `assets/rings/${String(shown).padStart(3, '0')}.png`
}

function UsageCell({ line, window }: { line: UsageLine; window: UsageWindow }) {
  const { kind, used, resetsAt } = window
  const reset = resetsAt === undefined ? '' : resetTime(resetsAt, Date.now(), env.locale)
  // What is left is what one plans by.
  const left = 100 - used
  const limit = `${line.name}, ${t(WINDOW[kind].long)}: ${t('resta {left}%', { left })}`
  return (
    <Row gap="xs">
      <Box width={RING_PX} height={RING_PX} shrink={false}>
        <Image src={ringOf(left)} alt={reset ? t('{limit}, redefine {time}', { limit, time: reset }) : limit} size="full" />
      </Box>
      <Box shrink={false}>
        <Text size="xs" weight="medium" tone={left <= EMPTY_LEFT ? 'danger' : left <= LOW_LEFT ? 'warning' : undefined}>{left}%</Text>
      </Box>
      {reset ? <Text size="xs" muted truncate>{reset}</Text> : null}
    </Row>
  )
}

/** One line for each agent and one column for each kind of limit: how much is left and when it resets. */
function UsageTable({ lines }: { lines: UsageLine[] }) {
  const kinds = WINDOWS.filter((kind) => lines.some(({ windows }) => windows.some((window) => window.kind === kind)))
  const whole = kinds.reduce<number>((sum, kind) => sum + SHARES[kind], SHARES.name)
  const share = (column: keyof typeof SHARES) => `${Math.floor((SHARES[column] / whole) * 100)}%` as const
  return (
    <Box gap="xs">
      <Box direction="row" gap="xs">
        <Box width={share('name')} />
        {kinds.map((kind) => <Box width={share(kind)} minWidth={0}><Text size="xs" muted>{t(WINDOW[kind].short)}</Text></Box>)}
      </Box>
      {lines.map((line) => {
        const { icon: agentIcon } = AGENTS[line.agent]
        const icon = line.agent === 'codex' && env.theme.colorScheme === 'light' ? 'assets/codex-light.png' : agentIcon
        return (
          <Box direction="row" align="center" gap="xs">
            <Box direction="row" align="center" gap="xs" width={share('name')} minWidth={0}>
              <Box width={14} height={14} shrink={false}><Image src={icon} alt="" size="full" /></Box>
              <Text size="xs" weight="medium" truncate>{line.name}</Text>
            </Box>
            {kinds.map((kind) => {
              const window = line.windows.find((item) => item.kind === kind)
              return <Box width={share(kind)} minWidth={0}>{window ? <UsageCell line={line} window={window} /> : null}</Box>
            })}
          </Box>
        )
      })}
    </Box>
  )
}

function RefreshButton({ state, label, tooltip, onPress }: { state: Refreshing; label: string; tooltip: string; onPress: () => void }) {
  if (state === 'busy') {
    return (
      <Box width={REFRESH_PX} height={REFRESH_PX} align="center" justify="center" shrink={false}>
        <Spinner label={t('Atualizando')} labelHidden />
      </Box>
    )
  }
  if (state === 'done') return <IconButton icon="check" tone="success" label={label} tooltip={t('Atualizado')} size="xs" onPress={onPress} />
  if (state === 'failed') return <IconButton icon="warning" tone="danger" label={label} tooltip={t('Não consegui atualizar')} size="xs" onPress={onPress} />
  return <IconButton icon="refresh" label={label} tooltip={tooltip} size="xs" onPress={onPress} />
}

function Usage() {
  const shown = read(usageShown)
  const lines = read(usage)
  const label = t(shown ? 'Esconder o uso' : 'Mostrar o uso')
  // The oldest one: the others are at least as recent.
  const times = (lines ?? []).flatMap(({ readAt }) => readAt === undefined ? [] : [readAt])
  const change = () => onFrame(() => {
    set(usageShown, !shown)
    if (!shown) void loadUsage()
  })
  return (
    <Box gap="xs">
      <Row justify="between" gap="sm">
        <Text size="xs" muted weight="semibold">{t('Limite restante').toLocaleUpperCase(env.locale)}</Text>
        <Row gap="none">
          {shown ? <RefreshButton state={read(usageRefresh)} label={t('Atualizar os limites')} onPress={() => void refreshUsage()}
            tooltip={times.length ? t('Atualizar os limites (lidos às {time})', { time: clockLocal(Math.min(...times)) }) : t('Atualizar os limites')} /> : null}
          <IconButton icon={shown ? 'collapse' : 'expand'} label={label} tooltip={label} size="xs" onPress={change} />
        </Row>
      </Row>
      {!shown ? null : lines === null ? <Skeleton shape="text" lines={2} label={t('Lendo o uso')} />
        : lines.length === 0 ? <Text size="xs" muted>{t('Nenhum plano pôde ser lido.')}</Text>
          : <UsageTable lines={lines} />}
    </Box>
  )
}

function MachineUsage({ machine }: { machine: NonNullable<JobListing['machine']> }) {
  const shown = read(machineShown)
  const label = t(shown ? 'Ocultar uso da máquina' : 'Mostrar uso da máquina')
  const percent = (value: number | undefined) => value === undefined ? '—' : `${Math.round(value)}%`
  const capacity = (used: number, total: number) => `${gigabytes(used)} / ${gigabytes(total)} GB`
  const gpu = machine.gpu
  const readings = [
    ['CPU', percent(machine.cpuPercent)],
    ['RAM', capacity(machine.ram.usedMb, machine.ram.totalMb)],
    ['GPU', gpu ? percent(gpu.utilization) : t('Indisponível')],
    ['VRAM', gpu ? capacity(Math.max(0, gpu.totalMb - gpu.freeMb), gpu.totalMb) : '—']
  ]
  return <Box gap="xs">
    <Row justify="between" gap="sm">
      <Text size="xs" muted weight="semibold">{t('Uso da máquina').toLocaleUpperCase(env.locale)}</Text>
      <IconButton icon={shown ? 'collapse' : 'expand'} label={label} tooltip={label} size="xs" onPress={() => onFrame(() => set(machineShown, !shown))} />
    </Row>
    {shown ? <Grid columns={2} gap="xs">
      {readings.map(([resource, value]) => <Row justify="between" gap="xs">
        <Text size="xs" muted>{resource}</Text>
        <Text size="xs" weight="medium">{value}</Text>
      </Row>)}
    </Grid> : null}
  </Box>
}

// ── Queue ──────────────────────────────────────────────────────────────────────────────────

const gigabytes = (mb: number) => (mb / 1024).toLocaleString(env.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })

const WHY: Record<Exclude<NonNullable<QueueEntry['reason']>, 'memory'>, Message> = {
  ahead: 'Espera os da frente',
  'self-alone': 'Precisa rodar sozinho',
  alone: 'O atual precisa rodar sozinho',
  cpu: 'Processador ocupado',
  pressure: 'Pouca memória no momento',
  'gpu-busy': 'GPU ocupada',
  'gpu-memory': 'Memória de GPU insuficiente',
  paused: 'Fila pausada'
}

function whyQueued({ reason, needMb = 0 }: QueueEntry, usableMb = 0): string {
  if (!reason) return t('Prestes a começar')
  return reason === 'memory' ? t('Precisa de {need} GB, há {free} GB', { need: gigabytes(needMb), free: gigabytes(usableMb) }) : t(WHY[reason])
}

/** A command of the queue: a press anywhere on it shows what it runs, where and what is set aside for it. */
function QueueRow({ entry, place, usableMb, firstWaiting, lastWaiting }: { entry: QueueEntry; place: number; usableMb?: number; firstWaiting: boolean; lastWaiting: boolean }) {
  const active = entry.state === 'running'
  const isOpen = read(queueEntry) === entry.pid
  const busy = read(queueBusy).includes(entry.pid)
  const setBusy = (value: boolean) => set(queueBusy, value ? [...new Set([...read(queueBusy), entry.pid])] : read(queueBusy).filter((pid) => pid !== entry.pid))
  const detail = active ? entry.usedMb > 0 ? t('usa {size} GB', { size: gigabytes(entry.usedMb) }) : '' : whyQueued(entry, usableMb)
  const left = entry.leftMs === undefined ? '' : entry.leftMs > 0 ? t('falta {time}', { time: about(entry.leftMs) }) : t('Passou do previsto')
  const kept = active ? entry.reservedMb : entry.needMb
  const facts = [
    ...(entry.cwd ? [{ label: t('Pasta'), value: entry.cwd }] : []),
    { label: t(active ? 'Início' : 'Na fila desde'), value: clockLocal(active ? entry.since : entry.order ?? entry.since) },
    ...(entry.resource ? [{ label: t('Recurso'), value: t(entry.resource === 'gpu' ? 'GPU' : 'CPU') }] : []),
    ...(entry.vramMb ? [{ label: t('VRAM necessária'), value: `${gigabytes(entry.vramMb)} GB` }] : []),
    ...(kept ? [{ label: t(active ? 'Memória reservada' : 'Memória necessária'), value: `${gigabytes(kept)} GB` }] : []),
    ...(entry.expectedMs ? [{ label: t('Costuma levar'), value: about(entry.expectedMs) }] : [])
  ]
  const move = async (direction: 'up' | 'down') => {
    setBusy(true)
    try {
      const result = await plugin.request('jobs.queue.move', { pid: entry.pid, order: entry.order ?? entry.since, direction })
      if (!result.moved) set(notice, t('A posição da fila mudou; atualize e tente de novo.'))
      else set(notice, null)
      await refresh(true)
    } catch (cause) {
      set(notice, t('Não consegui mover ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
    } finally { setBusy(false) }
  }
  const cancel = async () => {
    setBusy(true)
    try {
      const { stopped } = await plugin.request('jobs.queue.stop', { pid: entry.pid, order: entry.order ?? entry.since })
      set(notice, stopped ? t('Parando {title}…', { title: entry.title }) : t('O processo já tinha terminado.'))
      await refresh()
    } catch (cause) {
      set(notice, t('Não consegui parar ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
    } finally { setBusy(false) }
  }
  return (
    <Box gap="none" minWidth={0}>
      <Box direction="row" align="center" gap="none">
        <Box grow minWidth={0}>
        <Pressable label={t(isOpen ? 'Fechar detalhes de {title}' : 'Ver detalhes de {title}', { title: entry.title })} onPress={() => onFrame(() => set(queueEntry, isOpen ? 0 : entry.pid))}>
        <Box direction="row" align="start" gap="xs" paddingX="sm" paddingY="xs">
          <StatusMark mark={active ? '●' : String(place)} tone={active ? 'accent' : undefined} />
          <Box grow minWidth={0} gap="none">
            <Box direction="row" justify="between" align="start" gap="xs">
              <Box grow minWidth={0}><Text size="xs" weight="medium" truncate>{entry.title}</Text></Box>
              <Box shrink={false}><Text size="xs" muted>{left || <RelativeTime at={active ? entry.since : entry.order ?? entry.since} />}</Text></Box>
              <Chevron open={isOpen} />
            </Box>
            {/* The reason on its own line: beside a long project name it would be cut. */}
            {entry.who ? <Text size="xs" muted truncate>{entry.who}</Text> : null}
            {detail ? <Text size="xs" muted>{detail}</Text> : null}
          </Box>
        </Box>
      </Pressable>
        </Box>
        {active ? <Box shrink={false}>
          <IconButton icon="stop" label={t('Cancelar {title}', { title: entry.title })} tooltip={t('Cancelar')} size="xs" disabled={busy} onPress={() => void cancel()} />
        </Box> : null}
      </Box>
      {!active ? <Box paddingX="sm" paddingY="xs">
        <Row gap="xs" wrap>
          <Button size="xs" variant="outline" tooltip={t('Mover {title} para cima', { title: entry.title })} disabled={busy || firstWaiting} onPress={() => void move('up')}>{t('Subir')}</Button>
          <Button size="xs" variant="outline" tooltip={t('Mover {title} para baixo', { title: entry.title })} disabled={busy || lastWaiting} onPress={() => void move('down')}>{t('Descer')}</Button>
          <IconButton icon="stop" label={t('Cancelar {title}', { title: entry.title })} tooltip={t('Cancelar')} size="xs" disabled={busy} onPress={() => void cancel()} />
        </Row>
      </Box> : null}
      {isOpen ? (
        <Box paddingX="sm" paddingY="sm" gap="md">
          {entry.command ? <Field label={t('Comando')}><CodeView code={entry.command} language="bash" wrap maxHeight="sm" label={t('Comando')} /></Field> : null}
          <Grid columns={2} gap="sm">
            {facts.map(({ label, value }) => <Field label={label}><Text size="sm">{value}</Text></Field>)}
          </Grid>
        </Box>
      ) : null}
    </Box>
  )
}

/** Every heavy command of this user in the queue, in one card that is always there and opens with a press. */
function QueueSection({ queue }: { queue: Queue }) {
  const active = queue.entries.filter(({ state }) => state === 'running').length
  const waiting = queue.entries.filter(({ state }) => state === 'waiting')
  const waits = queue.entries.length - active
  const isOpen = read(queueOpen) ?? waits > 0
  const summary = queue.paused ? t('Fila pausada') : [active ? `${active} ${t('rodando')}` : '', waits ? `${waits} ${t('na fila')}` : ''].filter(Boolean).join(' · ')
  const togglePause = async () => {
    if (read(queuePauseBusy)) return
    set(queuePauseBusy, true)
    try {
      await plugin.request('jobs.queue.pause', { paused: !queue.paused })
      set(notice, null)
      await refresh(true)
    } catch (cause) {
      set(notice, t('Não consegui alterar a fila ({detail}).', { detail: cause instanceof Error ? cause.message : String(cause) }))
    } finally { set(queuePauseBusy, false) }
  }
  return (
    <Wrapper>
      <Pressable label={t(isOpen ? 'Fechar a fila' : 'Ver a fila')} onPress={() => onFrame(() => set(queueOpen, !isOpen))}>
        <Box paddingX="xs" paddingY="xs" gap="xs">
          <Row justify="between" gap="sm">
            <Row gap="xs">
              <Text size="xs" tone={waits ? 'warning' : active ? 'accent' : undefined} muted={!waits && !active}>●</Text>
              <Text size="sm" weight="semibold">{t('Fila')}</Text>
            </Row>
            <Chevron open={isOpen} />
          </Row>
          <Row justify="between" gap="sm">
            <Text size="xs" muted>{summary || t('Vazia')}</Text>
            <Box align="end" gap="none">
              {queue.gpu ? <Text size="xs" muted>{t('{name}: {free} de {total} GB livres', { name: queue.gpu.name, free: gigabytes(queue.gpu.freeMb), total: gigabytes(queue.gpu.totalMb) })}</Text> : null}
              {queue.usableMb === undefined ? null : <Text size="xs" muted>{t('{size} GB livres', { size: gigabytes(queue.usableMb) })}</Text>}
            </Box>
          </Row>
        </Box>
      </Pressable>
      <Box direction="row" justify="between" align="center" gap="xs" paddingX="xs" paddingY="xs">
        <Text size="xs" muted>{isOpen && waits > 1 ? t('Arraste na aba Fila') : ''}</Text>
        <Button size="xs" variant="ghost" disabled={read(queuePauseBusy)} onPress={() => void togglePause()}>
          {t(queue.paused ? 'Retomar fila' : 'Pausar fila')}
        </Button>
      </Box>
      {!isOpen ? null : queue.entries.length ? queue.entries.map((entry, index) => (
        <Box gap="none">
          <Separator />
          <QueueRow entry={entry} place={index - active + 1} usableMb={queue.usableMb} firstWaiting={entry.state === 'waiting' && waiting[0]?.pid === entry.pid} lastWaiting={entry.state === 'waiting' && waiting.at(-1)?.pid === entry.pid} />
        </Box>
      )) : (
        <Box gap="none">
          <Separator />
          <Box padding="sm"><Text size="xs" muted>{t('Os comandos pesados esperam a vez aqui, um de cada vez ou até caberem na memória.')}</Text></Box>
        </Box>
      )}
    </Wrapper>
  )
}

export default function Panel() {
  const state = read(listing)
  const request = historyRequest()
  const current = state?.key === JSON.stringify(request) ? state : null
  const list = current?.answer.jobs ?? []
  const history = current?.history
  const scoped = read(scope) === 'conversation'
  const chosen = scoped ? (history ?? state?.history)?.conversations : undefined
  const lastCounts = state?.history?.counts
  const lastJobs = state?.answer.jobs ?? []
  const problem = read(error)
  const at = state?.answer.readAt
  const selected = selectedStatus()
  // The time of the last read, not the clock: the worker re-reads every few seconds while a job runs.
  const now = at ?? Date.now()
  const running = lastCounts?.running ?? lastJobs.filter((job) => job.status === 'running').length
  const failures = lastCounts?.failed ?? lastJobs.filter((job) => job.status === 'failed').length
  const totalFinished = state?.answer.finishedCount ?? lastJobs.length - running
  const completed = lastCounts?.completed ?? totalFinished
  const filters: { value: JobFilter; label: string; count: number; tone?: Tone }[] = [
    { value: 'all', label: t('Todos'), count: running + completed },
    { value: 'running', label: t('Rodando'), count: running, tone: 'accent' },
    { value: 'completed', label: t('Concluídos'), count: completed, tone: 'success' },
    { value: 'failed', label: t('Falhas'), count: failures, tone: failures ? 'danger' : undefined }
  ]
  const setScope = (next: 'all' | 'conversation') => {
    if (next === read(scope)) return
    set(scope, next)
    set(historyPage, 0)
    set(conversationPage, 0)
    slideIn(next === 'conversation' ? 1 : -1)
    void refresh()
  }
  const setStatus = (next: JobFilter) => {
    if (next === selected) return
    const place = (filter: JobFilter) => filters.findIndex(({ value }) => value === filter)
    set(tab, next)
    set(historyPage, 0)
    slideIn(place(next) > place(selected) ? 1 : -1)
    if (historyRequest()) void refresh()
  }
  return (
    <Box width="100%" minWidth={0}>
    <Stack gap="md">
      <Usage />
      {state?.answer.machine ? <MachineUsage machine={state.answer.machine} /> : null}
      <Box gap="sm">
        <Row justify="between" gap="sm">
          <Text size="xs" muted weight="semibold">{t('Atividade dos agentes').toLocaleUpperCase(env.locale)}</Text>
          <Row gap="none">
            <RefreshButton state={read(jobsRefresh)} label={t('Atualizar')} onPress={() => void refreshJobs()}
              tooltip={at ? t('Atualizar (lido às {time})', { time: clockLocal(at) }) : t('Atualizar')} />
            <IconButton icon="delete" label={t('Limpar histórico')} tooltip={t('Limpar todo o histórico')} size="xs" disabled={totalFinished === 0} onPress={() => void clear()} />
          </Row>
        </Row>
        <Grid columns={2} gap="xs">
          {filters.map(({ value, label, count, tone }) => (
            <Surface>
              <Pressable label={`${t('Filtro')}: ${label}`} current={selected === value} onPress={() => onFrame(() => setStatus(value))}>
                <Row justify="between" gap="xs">
                  <Text size="xs" muted={selected !== value} weight={selected === value ? 'semibold' : undefined} truncate>{label}</Text>
                  <Box shrink={false}><Text size="sm" tone={tone} weight="semibold">{count}</Text></Box>
                </Row>
              </Pressable>
            </Surface>
          ))}
        </Grid>
      </Box>
      <Box gap="xs">
        <Row gap="xs" wrap>
          <Button size="xs" variant={scoped ? 'ghost' : 'solid'} onPress={() => onFrame(() => setScope('all'))}>{t('Todas as conversas')}</Button>
          <Button size="xs" variant={scoped ? 'solid' : 'ghost'} onPress={() => onFrame(() => setScope('conversation'))}>{t('Esta conversa')}</Button>
        </Row>
        {scoped && chosen?.options.length ? (
          <Select label={t('Escolher conversa')} labelHidden placeholder={t('Escolher conversa')} value={chosen.selected ?? ''}
            options={chosen.options} onChange={(value) => {
              set(conversation, value)
              set(historyPage, 0)
              void refresh()
            }} />
        ) : null}
        {scoped && chosen ? <Pagination label="Páginas de conversas" {...chosen} change={(page) => {
          set(conversationPage, page)
          void refresh()
        }} /> : null}
        <Input type="search" label={t('Buscar no histórico')} labelHidden placeholder={t('Buscar no histórico')}
          maxLength={240} value={read(query)} onChange={queueSearch} onSubmit={() => void refresh()} />
      </Box>
      <Notices problem={problem} cleanup={state?.answer.cleanupError} />
      {state?.answer.queue ? <QueueSection queue={state.answer.queue} /> : null}
      <Sliding>
        {current === null ? (
          problem ? null : <Skeleton shape="block" label={t('Lendo os jobs')} />
        ) : scoped && !chosen?.selected ? (
          <EmptyState icon="agent" title={t(chosen?.options.length ? 'Escolher conversa' : 'Nenhuma conversa com jobs')}
            description={chosen?.options.length ? t('Escolha uma conversa para ver os jobs.') : undefined} />
        ) : (
          <Stack gap="sm">
            <Body filter={selected} list={list} now={now} browsingHistory={Boolean(history)} />
            {history ? <Pagination label="Páginas de jobs" {...history} change={(page) => {
              set(historyPage, page)
              void refresh()
            }} /> : null}
          </Stack>
        )}
      </Sliding>
    </Stack>
    </Box>
  )
}
