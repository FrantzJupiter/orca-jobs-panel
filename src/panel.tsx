// Active jobs show progress beneath each conversation. Other jobs stay folded until opened.
import {
  atom,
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
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import { isMinor, WORK_LABEL } from './command'
import { language, translate, type Message } from './locale'
import { about, ago, clock, duration, when } from './format'
import { conversationId, matchesStatus } from './history'
import type { HistoryListing, HistoryQuery, Job, JobFilter, JobListing, JobStatus, Page, Step } from './protocol'

const listing = atom<{ answer: JobListing; history: HistoryListing | null; key: string } | null>(null)
const query = atom('')
const syncedLanguage = atom('')
const scope = atom<'all' | 'conversation'>('scope', 'all', { persist: 'plugin' })
const conversation = atom('conversation', '', { persist: 'plugin' })
const historyPage = atom(0)
const conversationPage = atom(0)
const error = atom<string | null>(null)
let reading = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
const open = atom('open', '', { persist: 'plugin' })
const tab = atom('tab', 'all', { persist: 'plugin' })
const tail = atom<{ path: string; text: string } | null>(null)
/** The keys cleared last, for the undo notice. */
const cleared = atom<{ count: number; keys?: string[] } | null>(null)
/** The job whose stop button was pressed once and now asks to be confirmed. */
const confirming = atom('')
const notice = atom<string | null>(null)

/** Conversations whose additional jobs the user opened in this panel. */
const expanded = atom<string[]>([])

/** Conversations whose whole name is shown, by id. */
const named = atom<string[]>([])

/** A conversation name longer than this is cut in the header, so it gets a button to show it whole. */
const NAME_FITS = 30

/** A running job that wrote nothing for this long is flagged: it may be stuck. */
const QUIET_MS = 2 * 60_000
/** A step this many times slower than its usual is flagged while it runs. */
const SLOW_FACTOR = 2
/** The worker may be restarting when the panel asks (after a reload): ask again before complaining. */
const RETRIES = 3
const RETRY_MS = 1_500
const SEARCH_DELAY_MS = 180
/** Group of the jobs no agent could be tied to: logs without a meta.json, or commands run by hand. */
const t = (key: Message, values?: Record<string, string | number>) => translate(env.locale, key, values)
const whenLocal = (at: number, now: number) => when(at, now, env.locale)
const agoLocal = (at: number, now: number) => ago(at, now, env.locale)
const clockLocal = (at: number) => clock(at, env.locale)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
  set(query, value)
  set(error, null)
  set(historyPage, 0)
  clearTimeout(searchTimer)
  if (!value.trim()) void refresh()
  else searchTimer = setTimeout(() => void refresh(), SEARCH_DELAY_MS)
}

async function refresh(): Promise<void> {
  clearTimeout(searchTimer)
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
      const history = request ? await plugin.request('jobs.history', request) : null
      const answer = history ?? await plugin.request('jobs.list')
      if (!current()) return
      set(listing, { answer, history, key })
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

async function loadTail(path: string): Promise<void> {
  try {
    const { text } = await plugin.request('jobs.tail', { path, lines: 80 })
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
  set(open, isOpen ? path : '')
  set(tail, null)
  if (isOpen) void loadTail(path)
}

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(plugin.on('jobs.changed', () => void refresh()))
  void refresh()
  return () => {
    clearTimeout(searchTimer)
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

function JobResult({ job, text, reason, expanded }: { job: Job; text: string; reason?: string; expanded: boolean }) {
  if (!text && !reason) return null
  const tone = jobHasFailures(job) ? 'danger' : job.status === 'passed' ? 'success' :
    job.status === 'running' ? 'accent' : undefined
  return (
    <Text size="xs" truncate={!expanded}>
      <Text size="xs" tone={tone} muted={!tone}>{text || t('Falhou')}</Text>
      {reason ? <Text size="xs" muted> · {reason}</Text> : null}
    </Text>
  )
}

/** What a job is, for whoever wants more than its line: the command, where and when, the output. */
function Details({ job, now }: { job: Job; now: number }) {
  const shown = read(tail)
  const output = shown?.path === job.path ? shown.text : ''
  const command = job.asked ?? job.command
  const running = job.status === 'running'
  const facts = [
    { label: t('Tipo'), value: localizedWork(job) ?? t('Comando') },
    ...(job.helper ? [{ label: t('Subagente'), value: job.helper }] : []),
    ...(job.where ? [{ label: t('Projeto'), value: job.where }] : []),
    { label: running ? t('Início') : t('Quando'), value: running ? whenLocal(job.startedAt, now) : `${whenLocal(job.startedAt, now)} – ${clockLocal(job.modifiedAt)}` },
    ...(running ? [] : [{ label: t('Duração'), value: duration(job.modifiedAt - job.startedAt) }]),
    ...(job.expectedMs ? [{ label: t('Costuma levar'), value: about(job.expectedMs) }] : []),
    ...(job.exitCode !== undefined
      ? [{ label: t('Código de saída'), value: job.exitCode, tone: job.status === 'failed' ? ('danger' as const) : job.status === 'passed' ? ('success' as const) : undefined }]
      : running
        ? []
        : [{ label: t('Código de saída'), value: t('desconhecido') }])
  ]
  return (
    <Box padding="sm" gap="md" background="muted" radius="md">
      <KeyValue label={t('Sobre o job')} items={facts} />
      {command ? <CodeView code={command} language="bash" wrap maxHeight="sm" label={t('Comando')} /> : null}
      {job.steps.length > 0 ? <Steps steps={job.steps} now={now} /> : null}
      {output ? <CodeView code={output} wrap maxHeight="md" label={t('Últimas linhas')} /> : null}
      {running ? null : (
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
  if (job.pid === undefined || read(confirming) !== job.path) return null
  return (
    <Row justify="between" gap="sm" wrap>
      <Text size="xs" tone="danger">
        {t('Parar este job e o que ele iniciou?')}
      </Text>
      <Row gap="xs">
        <Button size="xs" variant="ghost" onPress={() => set(confirming, '')}>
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
  const kind = job.session?.agent
  const style = AGENTS[kind ?? 'local']
  const agent = { ...style, name: job.session?.provider ?? (style.name === 'Agente' || style.name === 'Local' ? t(style.name) : style.name) }
  const conversationProject = job.session?.label.split(' · ')[1]
  // A conversation's header already names its agent and project.
  const headed = Boolean(kind)
  const project = headed && job.where === conversationProject ? undefined : job.where ?? (headed ? undefined : conversationProject)
  const work = localizedWork(job)
  const metadata = [
    project,
    work === title(job) || work === t('Comando') ? undefined : work,
    job.helper ? `via ${job.helper}` : undefined
  ].filter(Boolean).join(' · ')
  return { agent, metadata, headed }
}

/** The agent's icon and name, then what is muted beside it. */
function AgentLine({ job, detail }: { job: Job; detail?: string }) {
  const { agent } = jobOrigin(job)
  const icon = job.session?.agent === 'codex' && env.theme.colorScheme === 'light' ? 'assets/codex-light.png' : agent.icon
  return (
    <Row gap="xs">
      <Box direction="row" gap="xs" shrink={false}>
        <Box width={17} height={17} shrink={false}><Image src={icon} alt="" size="full" /></Box>
        <Text size="xs" weight="medium">{agent.name}</Text>
      </Box>
      {detail ? <Text size="xs" muted truncate>· {detail}</Text> : null}
    </Row>
  )
}

function JobIdentity({ job, mark, tone, expanded }: { job: Job; mark: string; tone?: Tone; expanded: boolean }) {
  const { metadata, headed } = jobOrigin(job)
  return (
    <Box grow minWidth={0} gap="none">
      <Row gap="xs">
        <StatusMark mark={mark} tone={tone} />
        <Text size="sm" weight="semibold" truncate={!expanded}>{title(job)}</Text>
      </Row>
      {headed ? (
        metadata ? <Text size="xs" muted truncate>{metadata}</Text> : null
      ) : <AgentLine job={job} detail={metadata} />}
    </Box>
  )
}

function JobFrame({ tone, active, children }: { tone?: Tone; active: boolean; children: OrcaNode }) {
  return (
    <Box direction="row" align="stretch" gap="sm" background={active ? 'card' : undefined} radius="sm">
      <Box width={2} shrink={false} border={tone ?? true} background={tone ?? 'muted'} />
      <Box gap="xs" paddingY="xs" grow minWidth={0}>{children}</Box>
    </Box>
  )
}

/** The one thing worth a warning while a job runs. */
function warning(job: Job, now: number): string {
  const slow = job.steps.find(
    (step) => step.state === 'running' && step.expectedMs && step.expectedMs > 10_000 && step.startedAt && now - step.startedAt > step.expectedMs * SLOW_FACTOR
  )
  if (slow) return t('{step} está {factor}× mais lenta que o normal ({time}).', { step: slow.name, factor: SLOW_FACTOR, time: about(slow.expectedMs ?? 0) })
  // A process has no last write to go quiet.
  if (job.source !== 'process' && now - job.modifiedAt > QUIET_MS) return t('Sem saída há mais de {minutes} min: pode estar travado.', { minutes: QUIET_MS / 60_000 })
  return ''
}

function RunningProgress({ job, now }: { job: Job; now: number }) {
  const { estimate, steps } = job
  const current = steps.find((step) => step.state === 'running')
  const observed = steps.filter((step) => step.state === 'done' || step.state === 'failed')
  // Open-ended logs and process output can reveal new steps later.
  const hasPlan = steps.some((step) => step.state === 'pending')
  const estimated = estimate && !estimate.overdue
    ? Math.min(99, Math.round(estimate.progress * 100))
    : undefined
  const percent = estimated ?? (hasPlan ? Math.round(observed.length / steps.length * 100) : undefined)
  const status = estimated !== undefined
    ? t('≈{percent}% estimado', { percent: estimated })
    : hasPlan ? t('{done}/{total} etapas', { done: observed.length, total: steps.length }) : t('Sem previsão')
  const remaining = estimate ? estimate.overdue ? t('Passou do previsto') : t('Faltam {time}', { time: about(estimate.remainingMs) }) : ''
  const shown = observed.slice(current ? -2 : -3)
  if (current) shown.push(current)

  return (
    <Box background="muted" radius="sm" padding="xs" gap="xs">
      <Row justify="between" gap="xs">
        <Row gap="xs">
          {percent === undefined ? <Spinner label={t('Em andamento, sem previsão')} labelHidden /> : null}
          <Text size="xs" weight="semibold">{status}</Text>
        </Row>
        {remaining ? <Text size="xs" muted={!estimate?.overdue} tone={estimate?.overdue ? 'warning' : undefined}>{remaining}</Text> : null}
      </Row>
      <Box direction="row" align="stretch" height={4} radius="full" background="card">
        {percent !== undefined && percent > 0 ? (
          <Box width={`${percent}%`} background="accent" radius="full" justify="center">
            <Box height={2} border="accent" radius="full" />
          </Box>
        ) : null}
      </Box>
      {shown.map((step) => <StepRow step={step} now={now} />)}
      {job.lastLine && job.lastLine !== current?.name ? <Text size="xs" muted truncate>{job.lastLine}</Text> : null}
    </Box>
  )
}

function RunningCard({ job, now, compact = false }: { job: Job; now: number; compact?: boolean }) {
  const waiting = job.work === 'wait'
  const isOpen = read(open) === job.path
  const alert = warning(job, now)
  const counted = tallyText(job)
  const failing = jobHasFailures(job)
  const tone = failing ? 'danger' : alert || waiting || job.estimate?.overdue ? 'warning' : 'accent'
  const tooltip = [title(job), job.session?.title, job.estimate?.basis, alert || job.lastLine].filter(Boolean).join(' · ')
  return (
    <Box gap="none">
      <Box direction="row" justify="between" align="center" gap="xs" paddingX="sm">
        <Row gap="xs">
          <Text size="xs" tone={tone} weight="medium">{waiting ? t('Em espera') : t('Rodando')}</Text>
          <Text size="xs" muted><RelativeTime at={job.startedAt} format="duration" /></Text>
        </Row>
        <Box direction="row" gap="none" shrink={false}>
          {job.pid !== undefined && (!compact || isOpen) ? (
            <IconButton icon="stop" label={t('Parar')} tooltip={t('Parar')} size="xs" tone="danger" onPress={() => set(confirming, job.path)} />
          ) : null}
          <IconButton icon={isOpen ? 'collapse' : 'expand'} label={t(isOpen ? 'Fechar detalhes de {title}' : 'Ver detalhes de {title}', { title: title(job) })} tooltip={tooltip} size="xs" onPress={() => toggle(job.path, !isOpen)} />
        </Box>
      </Box>
      <JobFrame tone={tone} active>
        <JobIdentity job={job} mark={waiting ? '◷' : '▶'} tone={tone} expanded={isOpen} />
        <RunningProgress job={job} now={now} />
        <JobResult job={job} text={counted} expanded={isOpen} />
        {alert ? <Text size="xs" tone="warning">{alert}</Text> : null}
        <StopControl job={job} />
        {isOpen ? <Details job={job} now={now} /> : null}
      </JobFrame>
    </Box>
  )
}

// The mark and tooltip identify the state without relying on colour.
const STATE: Record<Exclude<JobStatus, 'running'>, { mark: string; tone?: Tone; label: Message }> = {
  passed: { mark: '✓', tone: 'success', label: 'Passou' },
  failed: { mark: '✗', tone: 'danger', label: 'Falhou' },
  cancelled: { mark: '⊘', label: 'Cancelado' },
  idle: { mark: '◷', tone: 'warning', label: 'Parou de emitir saída' },
  ended: { mark: '○', label: 'Encerrado' }
}

function JobRow({ job, now }: { job: Job; now: number }) {
  if (job.status === 'running') return <RunningCard job={job} now={now} compact />

  const isOpen = read(open) === job.path
  const { mark, tone, label } = STATE[job.status]
  const statusLabel = t(label)
  const time = agoLocal(job.modifiedAt, now)
  const elapsed = duration(job.modifiedAt - job.startedAt)
  const failed = job.status === 'failed'
  const reason = failed ? job.reason ?? (job.exitCode === undefined ? '' : `${t('Código de saída')} ${job.exitCode}`) : ''
  const counted = tallyText(job)
  const { agent, metadata } = jobOrigin(job)
  const summary = [
    title(job),
    job.session?.title,
    job.session?.label ?? agent.name,
    job.cwd ?? metadata,
    `${statusLabel} · ${time} · ${t('Duração').toLowerCase()} ${elapsed}`,
    counted,
    reason
  ].filter(Boolean).join(' · ')

  return (
    <JobFrame tone={tone} active={isOpen}>
      <Row gap="xs">
        <JobIdentity job={job} mark={mark} tone={tone} expanded={isOpen} />
        <Box shrink={false} align="end" gap="none">
          <Text size="xs" muted>{time}</Text>
          <Text size="xs" muted>{elapsed}</Text>
        </Box>
        <Box shrink={false}>
          <IconButton icon={isOpen ? 'collapse' : 'expand'} label={t(isOpen ? 'Fechar detalhes de {title}' : 'Ver detalhes de {title}', { title: title(job) })} tooltip={summary} size="xs" onPress={() => toggle(job.path, !isOpen)} />
        </Box>
      </Row>
      <JobResult job={job} text={counted} reason={reason} expanded={isOpen} />
      {isOpen ? <Details job={job} now={now} /> : null}
    </JobFrame>
  )
}

// ── Conversations ──────────────────────────────────────────────────────────────────────────

/** How many run, failed and went well, each in its state's colour; `brief` leaves only the numbers. */
function Counts({ list, brief = false }: { list: Job[]; brief?: boolean }) {
  const of = (status: JobStatus) => list.filter((job) => job.status === status).length
  const [running, failed, passed] = [of('running'), of('failed'), of('passed')]
  const parts: { text: string; tone: 'accent' | 'danger' | 'success' }[] = []
  if (running) parts.push({ text: `● ${running}${brief ? '' : ` ${t('rodando')}`}`, tone: 'accent' })
  if (failed) parts.push({ text: `✗ ${failed}${brief ? '' : ` ${t(failed === 1 ? 'falha' : 'falhas')}`}`, tone: 'danger' })
  if (passed) parts.push({ text: `✓ ${passed}`, tone: 'success' })
  return (
    <Row gap="sm">
      {parts.map(({ text, tone }) => (
        <Text size="xs" weight="medium" tone={tone}>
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
  const active = (group: Group) => Number(group.jobs.some((job) => job.status === 'running'))
  // By start, which never changes: by the last write, running jobs swapped places on every line.
  const newest = (group: Group) => Math.max(...group.jobs.map((job) => job.startedAt))
  return [...groups.values()].sort((a, b) => active(b) - active(a) || newest(b) - newest(a))
}

function Conversation({ group, now, browsingHistory }: { group: Group; now: number; browsingHistory: boolean }) {
  const { jobs: list } = group
  const running: Job[] = []
  const waiting: Job[] = []
  const failed: Job[] = []
  const finished: Job[] = []
  for (const job of list) {
    if (job.status === 'running') (isMinor(job.work) ? waiting : running).push(job)
    else if (job.status === 'failed') failed.push(job)
    else finished.push(job)
  }
  running.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path))
  waiting.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path))
  const additionalCount = failed.length + finished.length
  const isExpanded = read(expanded).includes(group.id)
  const isNamed = read(named).includes(group.id)
  const agentJob = list.find((job) => job.session?.agent)
  const toggleJobs = () => set(expanded, isExpanded ? read(expanded).filter((id) => id !== group.id) : [...read(expanded), group.id])
  return (
    <Box gap="xs">
      <Box gap="none">
        <Box direction="row" justify="between" align="center" gap="xs" paddingX="sm">
          <Counts list={list} brief />
          <Box direction="row" gap="none" shrink={false}>
            {!browsingHistory && (failed.length > 0 || finished.length > 0) ? (
              <IconButton icon="delete" label={t('Limpar {title}', { title: group.title })} tooltip={t('Limpar os terminados desta conversa')} size="xs" onPress={() => void clear(list)} />
            ) : null}
            {additionalCount > 0 ? (
              <IconButton icon={isExpanded ? 'collapse' : 'expand'} label={t(isExpanded ? 'Fechar {title}' : 'Abrir {title}', { title: group.title })} tooltip={t(isExpanded ? 'Fechar' : 'Abrir')} size="xs" onPress={toggleJobs} />
            ) : null}
          </Box>
        </Box>
        <Box gap="none" paddingX="sm" paddingY="xs" radius="sm" background="muted">
          <Text weight="semibold" truncate={!isNamed}>
            {group.title}
          </Text>
          <Box direction="row" align="center" gap="xs" minWidth={0}>
            {agentJob ? (
              <AgentLine job={agentJob} detail={agentJob.session?.label.split(' · ')[1]} />
            ) : group.from ? (
              <Text size="xs" muted truncate>
                {group.from}
              </Text>
            ) : null}
            {group.title.length > NAME_FITS ? (
              <Box shrink={false}>
                <IconButton
                  icon="more"
                  label={t(isNamed ? 'Cortar o nome de {title}' : 'Ver o nome de {title}', { title: group.title })}
                  tooltip={isNamed ? t('Nome em uma linha') : t('Ver nome completo')}
                  size="xs"
                  onPress={() => set(named, isNamed ? read(named).filter((id) => id !== group.id) : [...read(named), group.id])}
                />
              </Box>
            ) : null}
          </Box>
        </Box>
      </Box>
      {running.map((job) => <RunningCard job={job} now={now} />)}
      {waiting.map((job) => <JobRow job={job} now={now} />)}
      {additionalCount > 0 ? (
        <Box direction="row" paddingX="xs">
          <Button size="xs" variant="ghost" onPress={toggleJobs}>
            {isExpanded ? t('Ver menos') : t(additionalCount === 1 ? 'Ver mais 1 job' : 'Ver mais {count} jobs', { count: additionalCount })}
          </Button>
        </Box>
      ) : null}
      {isExpanded && additionalCount > 0 ? (
        <Box paddingY="xs" gap="xs">
          {[...failed, ...finished].map((job, index) => (
            <Stack gap="xs">
              {index > 0 ? <Separator /> : null}
              <JobRow job={job} now={now} />
            </Stack>
          ))}
        </Box>
      ) : null}
    </Box>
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
  const shown = browsingHistory ? list : list.filter((job) => matchesStatus(job, filter))
  if (shown.length === 0) {
    return (
      <EmptyState
        icon={filter === 'failed' ? 'check' : 'activity'}
        title={browsingHistory ? t('Nenhum resultado') : t(NOTHING[filter])}
        description={filter === 'all' && !browsingHistory ? t('Os comandos longos dos agentes aparecem aqui sozinhos. Para acompanhar um seu, rode com `jobrun -- comando`.') : undefined}
      />
    )
  }
  return (
    <Stack gap="sm">
      {conversations(shown).map((group) => (
        <Stack gap="sm">
          <Conversation group={group} now={now} browsingHistory={browsingHistory} />
          <Separator />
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
            {t('Tenta de novo sozinha. O script fica em Settings → Plugins → Jobs.')}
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
  const tabs: [JobFilter, string][] = [
    ['all', t('Todos')],
    ['running', running ? `${t('Rodando')} ${running}` : t('Rodando')],
    ['completed', t('Concluídos')],
    ['failed', failures ? `${t('Falhas')} ${failures}` : t('Falhas')]
  ]
  const setScope = (next: 'all' | 'conversation') => {
    if (next === read(scope)) return
    set(scope, next)
    set(historyPage, 0)
    set(conversationPage, 0)
    void refresh()
  }
  const setStatus = (next: string) => {
    set(tab, next)
    set(historyPage, 0)
    if (historyRequest()) void refresh()
  }
  return (
    <Stack gap="md">
      <Box gap="sm">
        <Row justify="between" gap="sm">
          <Text size="xs" muted weight="semibold">{t('Atividade dos agentes').toLocaleUpperCase(env.locale)}</Text>
          <Row gap="none">
            <IconButton icon="refresh" label={t('Atualizar')} tooltip={at ? t('Atualizar (lido às {time})', { time: clockLocal(at) }) : t('Atualizar')} size="xs" onPress={() => void refresh()} />
            <IconButton icon="delete" label={t('Limpar terminados')} tooltip={t('Limpar todos os terminados')} size="xs" disabled={totalFinished === 0} onPress={() => void clear()} />
          </Row>
        </Row>
        <Grid columns={3} gap="xs">
          <Box background="muted" radius="sm" padding="sm" gap="xs">
            <Text tone="accent" weight="semibold">{running}</Text>
            <Text size="xs" muted>{t('Rodando')}</Text>
          </Box>
          <Box background="muted" radius="sm" padding="sm" gap="xs">
            <Text tone={failures ? 'danger' : undefined} weight="semibold">{failures}</Text>
            <Text size="xs" muted>{t('Falhas')}</Text>
          </Box>
          <Box background="muted" radius="sm" padding="sm" gap="xs">
            <Text tone="success" weight="semibold">{completed}</Text>
            <Text size="xs" muted>{t('Concluídos')}</Text>
          </Box>
        </Grid>
      </Box>
      <Box gap="xs">
        <Row gap="xs" wrap>
          <Button size="xs" variant={scoped ? 'ghost' : 'solid'} onPress={() => setScope('all')}>{t('Todas as conversas')}</Button>
          <Button size="xs" variant={scoped ? 'solid' : 'ghost'} onPress={() => setScope('conversation')}>{t('Esta conversa')}</Button>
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
      <Tabs label={t('Filtro')} value={selected} onChange={setStatus}>
        {tabs.map(([value, label]) => (
          <Tab value={value} label={label}>
            {selected !== value ? null : current === null ? (
              problem ? null : <Skeleton shape="block" label={t('Lendo os jobs')} />
            ) : scoped && !chosen?.selected ? (
              <EmptyState icon="agent" title={t(chosen?.options.length ? 'Escolher conversa' : 'Nenhuma conversa com jobs')}
                description={chosen?.options.length ? t('Escolha uma conversa para ver os jobs.') : undefined} />
            ) : (
              <Stack gap="sm">
                <Body filter={value} list={list} now={now} browsingHistory={Boolean(history)} />
                {history ? <Pagination label="Páginas de jobs" {...history} change={(page) => {
                  set(historyPage, page)
                  void refresh()
                }} /> : null}
              </Stack>
            )}
          </Tab>
        ))}
      </Tabs>
    </Stack>
  )
}
