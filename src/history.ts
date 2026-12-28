import type { HistoryListing, HistoryQuery, Job, JobFilter, Page, Session } from './protocol'

const HISTORY_PAGE_SIZE = 24
const CONVERSATION_PAGE_SIZE = 48

/** Uses Orca's session id when available and keeps existing provider-only history reachable. */
export function conversationId(session: Session | undefined): string | undefined {
  return session?.agent ? session.orcaSessionId ?? session.sessionId ?? session.id : undefined
}

function transcriptKey(session: Session | undefined): string | undefined {
  return session?.agent && session.sessionId ? `${session.agent}:${session.sessionId}` : undefined
}

/** Joins older records to Orca ids only when retained metadata proves the link. */
function joinSessions(jobs: Job[]): void {
  const links = new Map<string, string | null>()
  for (const { session } of jobs) {
    const key = transcriptKey(session)
    const id = session?.orcaSessionId
    if (!key || !id) continue
    const known = links.get(key)
    links.set(key, known === undefined || known === id ? id : null)
  }
  if (!links.size) return
  for (const job of jobs) {
    const { session } = job
    if (!session || session.orcaSessionId) continue
    const key = transcriptKey(session)
    const id = key && links.get(key)
    if (id) job.session = { ...session, orcaSessionId: id }
  }
}

function searchable(text: string, locale: string): string {
  return text.toLocaleLowerCase(locale).normalize('NFD').replace(/\p{M}/gu, '')
}

function pageOf(total: number, size: number, requested = 0): Page {
  const pages = Math.max(1, Math.ceil(total / size))
  const requestedPage = Number.isSafeInteger(requested) ? requested : 0
  return { page: Math.max(0, Math.min(requestedPage, pages - 1)), pages }
}

export function matchesStatus(job: Job, filter: JobFilter): boolean {
  if (filter === 'all') return true
  return filter === 'completed' ? job.status !== 'running' : job.status === filter
}

/** Metadata for one worker snapshot. Raw output is read only when a job is opened. */
export class JobHistory {
  private readonly conversations = new Map<string, string>()
  private readonly entries: { job: Job; conversation?: string; text?: string }[]
  private readonly size: number

  constructor(jobs: Job[], limit: number, private readonly locale: string) {
    this.size = Math.max(1, Math.min(limit, HISTORY_PAGE_SIZE))
    joinSessions(jobs)
    this.entries = jobs.map((job) => {
      const session = job.session
      const conversation = conversationId(session)
      if (conversation && session) {
        const label = this.conversations.get(conversation)
        if (!label || session.title && label === session.label) {
          this.conversations.set(conversation, session.title ? `${session.title} · ${session.label}` : session.label)
        }
      }
      return { job, conversation }
    })
  }

  find(query: HistoryQuery): Pick<HistoryListing, 'jobs' | 'counts' | 'matches' | 'page' | 'pages' | 'conversations'> {
    const scoped = query.conversation !== undefined
    const chosen = query.conversation ?? (this.conversations.size === 1 ? this.conversations.keys().next().value : undefined)
    const selected = chosen && this.conversations.has(chosen) ? chosen : undefined
    const text = query.text.trim()
    const words = text ? searchable(text, this.locale).split(/\s+/) : []
    const counts = { running: 0, failed: 0, completed: 0 }
    const matching: Job[] = []
    for (const entry of this.entries) {
      if (scoped && (!selected || entry.conversation !== selected)) continue
      const { job } = entry
      if (words.length) {
        const metadata = entry.text ??= searchable([job.title, job.name, job.path, job.command, job.asked, job.where, job.cwd, job.dir,
          job.session?.label, job.session?.title, job.session?.provider, job.what, job.reason, job.lastLine]
          .filter(Boolean).join(' '), this.locale)
        if (!words.every((word) => metadata.includes(word))) continue
      }
      if (job.status === 'running') counts.running++
      else counts.completed++
      if (job.status === 'failed') counts.failed++
      if (matchesStatus(job, query.status)) matching.push(job)
    }
    const paging = pageOf(matching.length, this.size, query.page)
    const start = paging.page * this.size
    return {
      ...paging,
      jobs: matching.slice(start, start + this.size),
      counts,
      matches: matching.length,
      conversations: scoped ? this.choices(selected, query.conversationPage) : undefined
    }
  }

  private choices(selected: string | undefined, requestedPage: number | undefined): NonNullable<HistoryListing['conversations']> {
    const paging = pageOf(this.conversations.size, CONVERSATION_PAGE_SIZE, requestedPage)
    const ids = [...this.conversations.keys()]
    const start = paging.page * CONVERSATION_PAGE_SIZE
    const visible = ids.slice(start, start + CONVERSATION_PAGE_SIZE)
    if (selected && !visible.includes(selected)) visible.unshift(selected)
    return {
      ...paging,
      selected,
      options: visible.map((value) => ({ value, label: (this.conversations.get(value) ?? value).slice(0, 320) }))
    }
  }
}
