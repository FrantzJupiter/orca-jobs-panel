// Who asked for a job and what for. Claude writes each command it runs to its session's transcript
// (~/.claude/projects/<folder>/<session>.jsonl) with a description, and later its result; the same
// file holds the conversation's title. Codex records command results in rollouts and titles in
// session_index.jsonl.
// Only local files are read, only what was appended since the last read, and only the title, the
// description and the end of each command are kept.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { cleanCommand } from './command'
import { readCodexCommand } from './codex'
import type { Session } from './protocol'

/** The first read of a transcript takes at most its last part: an old command is of no use here. */
const FIRST_READ = 32 * 1024 * 1024
const CHUNK = 1024 * 1024
/** Commands kept per transcript, the newest ones. */
const KEPT = 400
/** Avoid rescanning the session tree every tick when a rollout is missing. */
const CODEX_INDEX_MS = 30_000
/** The clocks of a transcript and of /proc may differ by this much. */
const SLACK_MS = 3_000
/** A command starts this soon after it is asked for, when nobody had to approve it. */
const NEAR_MS = 2_000
/** The folders of transcripts are listed again this often when looking for new conversations. */
const RECENT_INDEX_MS = 30_000
/** The conversations read for what they ran: the newest ones, and no more than this together on the first read. */
const RECENT = { files: 24, bytes: 96 * 1024 * 1024 }
/** A process name shorter than this is found inside too many commands to say which one it is. */
const MIN_CONTAINED = 6

export interface End {
  /** When the agent wrote that it ended. */
  at?: number
  exitCode?: number
  /** A tool can report a failure or cancellation without a process exit code. */
  status?: 'failed' | 'cancelled'
  /** What it printed last, to read the reason of a failure from. */
  text: string
}

export interface Ask {
  id: string
  command: string
  /** What the agent said the command is for. */
  description?: string
  at: number
  /** The folder the conversation was in. */
  cwd?: string
  /** The file a command sent to the background writes to. */
  output?: string
  /** The id of a command sent to the background, which is what stopping it names. */
  task?: string
  end?: End
}

/** A command as its conversation tells it, for a job nothing else saw. */
export interface Recorded {
  agent: 'claude' | 'codex'
  sessionId: string
  helper?: string
  ask: Ask
  /** Whether the process that ran it still holds the conversation, so a command without an end may still run. */
  open: boolean
}

interface Line {
  type?: string
  cwd?: string
  timestamp?: string
  aiTitle?: string
  customTitle?: string
  toolUseId?: string
  name?: string
  input?: { command?: unknown; description?: unknown; task_id?: unknown; shell_id?: unknown }
  message?: { content?: unknown }
}
interface Part {
  type?: string
  id?: string
  name?: string
  input?: Line['input']
  tool_use_id?: string
  is_error?: boolean
  content?: unknown
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

// The tool's own sentence, at the start: a command that only prints these words did not go to the background.
const BACKGROUND = /^Command\b[^\n]{0,120}?(?:running in background with ID|moved to the background|manually backgrounded)/i
const OUTPUT = /written to: ([^\n]+?\.output)\b/
/** The tools Claude runs commands with; PowerShell only on Windows. */
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell'])
const TASK = /\bID: ([\w-]+)/
/** The tools that stop a background command: no notification follows them. */
const STOP_TOOLS = new Set(['TaskStop', 'KillShell'])
const NOTICE = /<tool-use-id>([\w-]+)<\/tool-use-id>[\s\S]*?<status>(\w+)<\/status>(?:[\s\S]*?\(?exit code (\d+)\)?)?/

/** One transcript, read as it grows. */
export class Transcript {
  title: string | undefined
  readonly asks = new Map<string, Ask>()
  private offset = 0
  /** Calls that stop a background command, by their id: the command each one names. */
  private readonly stops = new Map<string, string>()
  private rest = Buffer.alloc(0)
  private clock = 0
  private cwd: string | undefined

  constructor(readonly path: string, private readonly agent: Session['agent']) {}

  refresh(): void {
    let size: number
    try {
      size = statSync(this.path).size
    } catch {
      return
    }
    if (size < this.offset) {
      this.offset = 0
      this.rest = Buffer.alloc(0)
      this.asks.clear()
      this.stops.clear()
      this.clock = 0
      this.title = undefined
    }
    if (size === this.offset) return
    let skipFirst = false
    if (this.offset === 0 && size > FIRST_READ) {
      this.offset = size - FIRST_READ
      skipFirst = true
    }
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return
    }
    try {
      while (this.offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK, size - this.offset))
        const got = readSync(fd, buffer, 0, buffer.length, this.offset)
        if (got === 0) break
        this.offset += got
        // Cut at line ends as bytes: a character split between two chunks stays whole.
        const data = Buffer.concat([this.rest, buffer.subarray(0, got)])
        const cut = data.lastIndexOf(10)
        this.rest = data.subarray(cut + 1)
        if (cut < 0) continue
        for (const line of data.subarray(0, cut).toString('utf8').split('\n')) {
          if (skipFirst) skipFirst = false
          else this.take(line)
        }
      }
    } finally {
      closeSync(fd)
    }
    for (const id of [...this.asks.keys()].slice(0, -KEPT)) this.asks.delete(id)
  }

  private take(raw: string): void {
    if (this.agent === 'codex') {
      const ask = readCodexCommand(raw)
      if (ask) this.asks.set(ask.id, ask)
      return
    }
    // The bulk of a transcript is requests and attachments: most lines are dropped unparsed.
    if (raw.startsWith('{"type":"api-request')) return
    if (!/"name":"(?:Bash|PowerShell|TaskStop|KillShell)"|"tool_result"|"ai-title"|"custom-title"|<task-notification>/.test(raw)) return
    let line: Line
    try {
      line = JSON.parse(raw) as Line
    } catch {
      return
    }
    // Some lines carry no time: they were written right after the one before.
    const at = line.timestamp ? Date.parse(line.timestamp) : Number.NaN
    if (Number.isFinite(at)) this.clock = at
    if (line.cwd) this.cwd = line.cwd
    if (line.type === 'ai-title' && line.aiTitle) this.title = line.aiTitle
    else if (line.type === 'custom-title' && line.customTitle) this.title = line.customTitle
    else if (line.type === 'call-started' && line.toolUseId && COMMAND_TOOLS.has(line.name ?? '')) this.ask(line.toolUseId, line.input)
    if (raw.includes('<task-notification>') && line.type !== 'assistant') this.notice(raw)
    if (!Array.isArray(line.message?.content)) return
    for (const part of line.message.content as Part[]) {
      if (part?.type === 'tool_use' && COMMAND_TOOLS.has(part.name ?? '') && part.id) this.ask(part.id, part.input)
      else if (part?.type === 'tool_use' && STOP_TOOLS.has(part.name ?? '') && part.id) this.stop(part.id, part.input)
      else if (part?.type === 'tool_result' && part.tool_use_id) this.result(part)
    }
  }

  private ask(id: string, input: Line['input']): void {
    if (this.asks.has(id) || typeof input?.command !== 'string') return
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    this.asks.set(id, { id, command: cleanCommand(input.command), description: description || undefined, at: this.clock, cwd: this.cwd })
  }

  private stop(id: string, input: Line['input']): void {
    const task = input?.task_id ?? input?.shell_id
    if (typeof task === 'string') this.stops.set(id, task)
  }

  private result(part: Part): void {
    const stopped = this.stops.get(part.tool_use_id ?? '')
    if (stopped !== undefined) {
      // A refused stop leaves the command running.
      if (part.is_error) return
      for (const ask of this.asks.values()) if (ask.task === stopped && !ask.end) ask.end = { at: this.clock, status: 'cancelled', text: '' }
      return
    }
    const ask = this.asks.get(part.tool_use_id ?? '')
    if (!ask) return
    const text = textOf(part.content)
    // Sent to the background: it goes on, and a notification will say how it ended.
    if (!part.is_error && BACKGROUND.test(text.slice(0, 300))) {
      ask.output = OUTPUT.exec(text)?.[1]
      ask.task = TASK.exec(text.slice(0, 300))?.[1]
      return
    }
    const code = /^\s*(?:Error: )?Exit code (\d+)/.exec(text)?.[1]
    ask.end = {
      at: this.clock,
      exitCode: part.is_error ? (code === undefined ? undefined : Number(code)) : 0,
      status: part.is_error ? 'failed' : undefined,
      text: text.replace(/^\s*(?:Error: )?Exit code \d+\s*/, '').slice(-4_000)
    }
  }

  private notice(raw: string): void {
    const [, id = '', status = '', code] = NOTICE.exec(raw) ?? []
    const ask = this.asks.get(id)
    if (!ask || status === 'running') return
    ask.end = {
      at: this.clock,
      exitCode: code !== undefined ? Number(code) : status === 'completed' ? 0 : undefined,
      status: status === 'failed' ? 'failed' : ['stopped', 'cancelled', 'killed'].includes(status) ? 'cancelled' : undefined,
      text: ''
    }
  }

  /**
   * The command that started a process: the latest one asked before it started with the same text,
   * else the latest that holds it (`bun run build` inside `cd x && bun run build | tail`).
   */
  find(command: string, startedAt: number): Ask | undefined {
    if (this.agent === 'codex') {
      // Codex records start time via duration on completion. Use the closest start so a later
      // reread cannot give one run the result of another run of the same command.
      let match: Ask | undefined
      let distance = SLACK_MS + 1
      for (const ask of this.asks.values()) {
        const difference = Math.abs(ask.at - startedAt)
        if (ask.command !== command || difference > SLACK_MS || difference >= distance) continue
        match = ask
        distance = difference
      }
      return match
    }
    const before = [...this.asks.values()].filter((ask) => ask.at <= startedAt + SLACK_MS).reverse()
    const said = before.find((ask) => ask.command === command) ?? (command.length >= MIN_CONTAINED ? before.find((ask) => ask.command.includes(command)) : undefined)
    if (said) return said
    // Its text was read another way (an older version of the plugin): the only one asked right before.
    const near = before.filter((ask) => startedAt - ask.at < NEAR_MS)
    return near.length === 1 ? near[0] : undefined
  }
}

export interface Origin {
  /** The conversation's title. */
  title?: string
  ask?: Ask
  /** The subagent that ran it, as it was described when it was started. */
  helper?: string
}

/** Finds a session's transcript and what it says of a job. Kept between reads. */
export class Agents {
  private readonly transcripts = new Map<string, Transcript>()
  private readonly paths = new Map<string, string>()
  private codex: { stamp: number; titles: Map<string, string> } = { stamp: 0, titles: new Map() }

  constructor(
    private readonly home = homedir(),
    private readonly codexHome = join(home, '.codex')
  ) {}

  /** Each transcript is read again at most once per listing. */
  private fresh = new Set<string>()
  private codexPaths: string[] = []
  private codexScannedAt = 0
  begin(): void {
    this.fresh.clear()
  }

  private open(path: string, agent: Session['agent'] = 'claude'): Transcript {
    const transcript = this.transcripts.get(path) ?? new Transcript(path, agent)
    this.transcripts.set(path, transcript)
    if (!this.fresh.has(path)) {
      this.fresh.add(path)
      transcript.refresh()
    }
    return transcript
  }

  private pathOf(sessionId: string): string | undefined {
    if (!/^[\w.-]+$/.test(sessionId)) return undefined
    const known = this.paths.get(sessionId)
    if (known) return known
    const root = join(this.home, '.claude', 'projects')
    try {
      for (const folder of readdirSync(root)) {
        const path = join(root, folder, `${sessionId}.jsonl`)
        if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue
        this.paths.set(sessionId, path)
        return path
      }
    } catch {
      // No Claude on this machine.
    }
    return undefined
  }

  /** The session a Claude process holds, for a job that names only the process. */
  sessionOfPid(pid: number, startedAt: number): string | undefined {
    try {
      const entry = JSON.parse(readFileSync(join(this.home, '.claude', 'sessions', `${pid}.json`), 'utf8')) as { sessionId?: string; startedAt?: number }
      // A pid is reused: a session opened after the job did not start it.
      return entry.startedAt !== undefined && entry.startedAt <= startedAt ? entry.sessionId : undefined
    } catch {
      return undefined
    }
  }

  origin(agent: Session['agent'], sessionId: string, command: string, startedAt: number): Origin {
    if (agent === 'codex') {
      const path = this.codexPathOf(sessionId)
      return { title: this.codexTitle(sessionId), ask: path ? this.open(path, agent).find(command, startedAt) : undefined }
    }
    if (agent !== 'claude') return {}
    const path = this.pathOf(sessionId)
    if (!path) return {}
    const main = this.open(path)
    const ask = main.find(command, startedAt)
    // Same text in the conversation itself: no need to look at its subagents.
    if (ask?.command === command) return { title: main.title, ask }
    const helpers = join(path.replace(/\.jsonl$/, ''), 'subagents')
    let names: string[] = []
    try {
      names = readdirSync(helpers).filter((name) => name.endsWith('.jsonl'))
    } catch {
      // It started none.
    }
    for (const name of names) {
      const file = join(helpers, name)
      if ((statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < startedAt - SLACK_MS) continue
      const own = this.open(file).find(command, startedAt)
      if (own?.command === command) return { title: main.title, ask: own, helper: helperName(join(helpers, `${basename(name, '.jsonl')}.meta.json`)) }
    }
    return { title: main.title, ask }
  }

  private recent: { at: number; files: { path: string; agent: 'claude' | 'codex'; sessionId: string; helper?: string; mtime: number; size: number }[] } = { at: 0, files: [] }

  /** The conversations written since then, newest first. */
  private recentFiles(since: number) {
    if (Date.now() - this.recent.at < RECENT_INDEX_MS) return this.recent.files
    const files: typeof this.recent.files = []
    const add = (path: string, agent: 'claude' | 'codex', sessionId: string) => {
      const stat = statSync(path, { throwIfNoEntry: false })
      if (stat && stat.mtimeMs >= since) files.push({ path, agent, sessionId, mtime: stat.mtimeMs, size: Math.min(stat.size, FIRST_READ) })
    }
    const root = join(this.home, '.claude', 'projects')
    for (const folder of namesIn(root)) {
      for (const name of namesIn(join(root, folder))) if (name.endsWith('.jsonl')) add(join(root, folder, name), 'claude', basename(name, '.jsonl'))
    }
    // What a subagent runs is in a file of its own beside the conversation's.
    for (const { path, sessionId } of [...files]) {
      const helpers = join(path.replace(/\.jsonl$/, ''), 'subagents')
      for (const name of namesIn(helpers)) if (name.endsWith('.jsonl')) add(join(helpers, name), 'claude', sessionId)
    }
    for (const path of this.codexFiles()) {
      const id = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(path)?.[1]
      if (id) add(path, 'codex', id)
    }
    files.sort((a, b) => b.mtime - a.mtime)
    let bytes = 0
    this.recent = { at: Date.now(), files: files.slice(0, RECENT.files).filter(({ size }) => (bytes += size) <= RECENT.bytes) }
    return this.recent.files
  }

  /** The Claude conversations some process has open, on any system, and since when that process holds each. */
  private openSessions(): Map<string, number> {
    const open = new Map<string, number>()
    const root = join(this.home, '.claude', 'sessions')
    for (const name of namesIn(root)) {
      const pid = Number(basename(name, '.json'))
      if (!name.endsWith('.json') || !pid) continue
      try {
        process.kill(pid, 0)
        const { sessionId, startedAt = 0 } = JSON.parse(readFileSync(join(root, name), 'utf8')) as { sessionId?: string; startedAt?: number }
        if (sessionId) open.set(sessionId, Math.min(startedAt, open.get(sessionId) ?? startedAt))
      } catch {
        // Closed without removing its file.
      }
    }
    return open
  }

  /** What the conversations of this machine ran lately. Between files it lets go: the first read can be long. */
  async recorded(since: number): Promise<Recorded[]> {
    const found: Recorded[] = []
    const open = this.openSessions()
    for (const { path, agent, sessionId } of this.recentFiles(since)) {
      const { asks } = this.open(path, agent)
      const inside = basename(dirname(path)) === 'subagents'
      const helper = inside ? helperName(path.replace(/\.jsonl$/, '.meta.json')) : undefined
      const since = open.get(sessionId)
      // What was asked before this process started died with the one before it (a resumed conversation).
      for (const ask of asks.values()) found.push({ agent, sessionId, helper, ask, open: since !== undefined && ask.at >= since })
      await new Promise((resolve) => setImmediate(resolve))
    }
    return found
  }

  /** Every Codex rollout on this machine, listed again at most every `CODEX_INDEX_MS` unless `now`. */
  private codexFiles(now = false): string[] {
    if (!now && Date.now() - this.codexScannedAt < CODEX_INDEX_MS) return this.codexPaths
    this.codexScannedAt = Date.now()
    this.codexPaths = []
    for (const folder of ['sessions', 'archived_sessions']) {
      try {
        for (const file of readdirSync(join(this.codexHome, folder), { recursive: true, withFileTypes: true })) {
          if (file.isFile() && file.name.startsWith('rollout-') && file.name.endsWith('.jsonl')) this.codexPaths.push(join(file.parentPath, file.name))
        }
      } catch {
        // The sessions folder may not exist yet.
      }
    }
    return this.codexPaths
  }

  private codexPathOf(id: string): string | undefined {
    const key = `codex:${id}`
    const known = this.paths.get(key)
    if (known && statSync(known, { throwIfNoEntry: false })) return known
    if (known) this.paths.delete(key)
    const path = this.codexFiles(Boolean(known)).find((file) => file.endsWith(`-${id}.jsonl`))
    if (path) this.paths.set(key, path)
    return path
  }

  private codexTitle(id: string): string | undefined {
    const path = join(this.codexHome, 'session_index.jsonl')
    const stamp = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0
    if (stamp !== this.codex.stamp) {
      const titles = new Map<string, string>()
      try {
        for (const line of readFileSync(path, 'utf8').split('\n')) {
          if (!line) continue
          const entry = JSON.parse(line) as { id?: string; thread_name?: string }
          if (entry.id && entry.thread_name) titles.set(entry.id, entry.thread_name)
        }
      } catch {
        // Cut mid-write or gone: what was read stays.
      }
      this.codex = { stamp, titles }
    }
    return this.codex.titles.get(id)
  }
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

function helperName(path: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8')) as { agentType?: string; description?: string }
    return meta.agentType ?? meta.description
  } catch {
    return undefined
  }
}
