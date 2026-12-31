// What the worker says outside the panel: the status bar item, and a notification when a long job
// ends. Pure functions of the jobs, so tests check them without a host.
import { about, clock, duration } from './format'
import { translate, type Message } from './locale'
import type { Job, JobStatus, Queue, Tally } from './protocol'

export const STATUS_ITEM = 'jobs'
/** A failure stays on the status bar this long after it ended, then the item goes quiet. */
export const FAILURE_SHOWN_MS = 30 * 60_000

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export interface StatusBarUpdate {
  id: string
  text?: string
  icon?: 'activity' | 'error'
  tone?: Tone
  tooltip?: string
  visible?: boolean
}

function title(job: Job): string {
  return job.title ?? job.family
}

/** The status bar has room for a few words: a longer title is cut, the tooltip keeps it whole. */
export const BAR_TITLE_MAX = 28
function short(text: string): string {
  return text.length > BAR_TITLE_MAX ? `${text.slice(0, BAR_TITLE_MAX - 1).trimEnd()}…` : text
}

/** Orca refuses the whole update when the tooltip is longer than this. */
export const TOOLTIP_MAX = 256
function hint(text: string, locale: string): string {
  const press = `\n\n${translate(locale, 'Clique para abrir a barra lateral.')}`
  const room = TOOLTIP_MAX - press.length
  return `${text.length > room ? `${text.slice(0, room - 1).trimEnd()}…` : text}${press}`
}

function count(tally: Tally | undefined, locale: string): string {
  if (!tally || tally.total === 0) return ''
  const { failed, passed, total } = tally
  if (failed) return translate(locale, tally.unit === 'tests' ? '{failed} de {total} testes falharam' : '{failed} de {total} etapas falharam', { failed, total })
  return translate(locale, tally.unit === 'tests' ? '{passed}/{total} testes passaram' : '{passed}/{total} etapas passaram', { passed, total })
}

/** One line per running job: its duration or estimate. */
function runningLine(job: Job, now: number, locale: string): string {
  const estimate = job.estimate
  const values = { title: title(job), time: duration(now - job.startedAt) }
  if (!estimate) return translate(locale, '{title} — há {time}', values)
  if (estimate.overdue) return translate(locale, '{title} — há {time}, passou do previsto', values)
  return translate(locale, '{title} — {percent}%, restam {left} (até {clock})', {
    ...values, percent: Math.round(estimate.progress * 100), left: about(estimate.remainingMs), clock: clock(estimate.endsAt, locale)
  })
}

/**
 * The status bar item: what runs, with its progress, else a recent failure, else hidden. Pressing
 * it opens the right sidebar, where the panel is.
 */
export function statusBar(jobs: Job[], now: number, locale = 'pt-BR', queue?: Queue): StatusBarUpdate {
  const running = jobs.filter((job) => job.status === 'running' && !job.queued)
  const waiting = queue?.entries.filter((entry) => entry.state === 'waiting') ?? []
  const queued = waiting.length ? translate(locale, '{count} na fila', { count: waiting.length }) : ''
  const failed = jobs.filter((job) => job.status === 'failed' && now - job.modifiedAt < FAILURE_SHOWN_MS)
  const id = STATUS_ITEM
  const failures = failed.length ? `\n\n${translate(locale, 'Falhou há pouco:')}\n${failed.map((job) => `✗ ${title(job)}${job.reason ? ` — ${job.reason}` : ''}`).join('\n')}` : ''
  if (running.length > 0 || waiting.length > 0) {
    const only = running.length === 1 ? running[0] : undefined
    const progress = only?.estimate && !only.estimate.overdue ? ` ${Math.round(only.estimate.progress * 100)}%` : ''
    const active = only ? `${short(title(only))}${progress}` : running.length ? translate(locale, '{count} jobs rodando', { count: running.length }) : ''
    const text = [active, queued, failed.length ? `✗ ${failed.length}` : ''].filter(Boolean).join(' · ')
    const lines = [...running.map((job) => runningLine(job, now, locale)), ...waiting.map((entry) => `◷ ${entry.title}`)]
    return {
      id,
      text,
      icon: 'activity',
      tone: failed.length ? 'danger' : running.length ? 'accent' : 'warning',
      tooltip: hint(`${lines.join('\n')}${failures}`, locale),
      visible: true
    }
  }
  if (failed.length > 0) {
    return {
      id,
      text: failed.length === 1 ? `✗ ${translate(locale, '{title} falhou', { title: short(title(failed[0] as Job)) })}` : `✗ ${translate(locale, '{count} jobs falharam', { count: failed.length })}`,
      icon: 'error',
      tone: 'danger',
      tooltip: hint(failures.trim(), locale),
      visible: true
    }
  }
  return { id, visible: false }
}

/** Not `idle`: a log quiet for a while (a long link step) is not over, and would cry wolf. */
const ENDINGS: JobStatus[] = ['passed', 'failed', 'cancelled', 'ended']

/** The jobs that were running on the last read and have ended since, after running at least `minMs`. */
export function finishedNow(before: Map<string, JobStatus>, jobs: Job[], minMs: number): Job[] {
  return jobs.filter((job) => job.key !== undefined && before.get(job.key) === 'running' && ENDINGS.includes(job.status) && job.modifiedAt - job.startedAt >= minMs)
}

const VERB: Record<JobStatus, Message> = {
  running: '{title} rodando',
  passed: '{title} passou',
  failed: '{title} falhou',
  cancelled: '{title} foi cancelado',
  ended: '{title} terminou',
  idle: '{title} parou de escrever'
}
const MARK: Record<JobStatus, string> = { running: '●', passed: '✓', failed: '✗', cancelled: '⊘', ended: '○', idle: '◌' }

/** `✗ CI local falhou` / `em 9 min · 1 de 8 etapas falharam · (fail) a > b`. */
export function notice(job: Job, locale = 'pt-BR'): { title: string; body: string } {
  const failedStep = job.steps.find((step) => step.state === 'failed')
  const time = duration(job.modifiedAt - job.startedAt)
  const elapsed = translate(locale, job.status === 'idle' ? 'há {time}' : 'em {time}', { time })
  const step = failedStep ? translate(locale, ', em {step}', { step: failedStep.name }) : ''
  const parts = [
    elapsed + step,
    count(job.tests ?? job.tally, locale),
    job.status === 'failed' ? job.reason : job.status === 'ended' ? translate(locale, 'sem código de saída') : undefined
  ]
  return { title: `${MARK[job.status]} ${translate(locale, VERB[job.status], { title: title(job) })}`, body: parts.filter(Boolean).join(' · ') }
}
