// The panel <-> worker contract: src/panel.tsx and src/worker.ts both read it.
import type { Work } from './command'

declare module 'orca' {
  interface PluginRequests {
    /** Uses the panel's language in worker reports and notifications. */
    'jobs.locale': { input: { locale: 'pt' | 'en' }; output: { ok: true } }
    /** Visible page and the count of completed jobs across the entire history. */
    'jobs.list': { output: JobListing }
    'jobs.refresh': { output: JobListing }
    'jobs.machine': { output: MachineUsage }
    /** Filters the retained history before paging. Null requests the conversation chooser. */
    'jobs.history': { input: HistoryQuery; output: HistoryListing }
    /** The last lines of one job: a log, or the step of a run folder worth reading. */
    'jobs.tail': { input: { path: string; lines: number }; output: { text: string; file: string } }
  }
  interface PluginRequests {
    /** Hides finished jobs from the list (their logs stay on disk); of the running ones, only a command with no
     *  process (read from the agent's transcript) can be hidden. */
    'jobs.dismiss': { input: { keys: string[] }; output: { hidden: number } }
    /** Hides all completed jobs, including those beyond the visible page. */
    'jobs.dismissAll': { output: { hidden: number } }
    'jobs.restoreAll': { output: { restored: boolean } }
    'jobs.restore': { input: { keys: string[] }; output: { hidden: number } }
  }
  interface PluginRequests {
    /** Stops a running job and its process tree. */
    'jobs.stop': { input: { path: string }; output: { stopped: number } }
    'jobs.queue.move': { input: { pid: number; order: number; direction: 'up' | 'down' }; output: { moved: boolean } }
    'jobs.queue.list': { output: Queue }
    'jobs.queue.drop': { input: { pid: number; order: number; targetPid: number; targetOrder: number; side: 'before' | 'after' }; output: { moved: boolean } }
    'jobs.queue.stop': { input: { pid: number; order: number }; output: { stopped: number } }
    'jobs.queue.pause': { input: { paused: boolean }; output: { paused: boolean } }
  }
  interface PluginRequests {
    /** Answers after `ms`: the panel's own timers fire once a second, since its window is hidden. */
    'jobs.pause': { input: { ms: number }; output: { ok: true } }
    /** Posts `jobs.beat` at each of these times, in ms from now, and answers after the last: one request paces a
     *  whole animation, since Orca takes 120 from a panel every 10 s. */
    'jobs.beats': { input: { at: number[] }; output: { ok: true } }
    /** How much of each agent's plan is used, read at most every few minutes. */
    'usage.get': { output: UsageReading }
    /** The same, read now. `failed` when nothing could be read: the lines are then the last ones known. */
    'usage.refresh': { output: UsageReading & { failed: boolean } }
  }
  interface PluginPanelEvents {
    /** Posted after a watched log is written, created or removed, and every few seconds while a job runs. */
    'jobs.changed': { at: number }
    /** The moment `step` of the times asked with `jobs.beats`. */
    'jobs.beat': { step: number }
  }
}

export interface UsageWindow {
  kind: '5h' | 'week' | 'month'
  /** Percent of the limit already used, 0–100. */
  used: number
  resetsAt?: number
}

export interface UsageLine {
  id: string
  name: string
  agent: 'claude' | 'codex' | 'other'
  windows: UsageWindow[]
  /** When its limits were last read: Orca asks each provider at its own pace. */
  readAt?: number
}

export interface UsageReading {
  lines: UsageLine[]
}

export type JobFilter = 'all' | 'running' | 'failed' | 'completed'

export interface JobListing {
  jobs: Job[]
  dirs: string[]
  readAt: number
  finishedCount?: number
  cleanupError?: string
  /** Everything in the queue, also what is no job here (a command run without a log); empty when nothing is. */
  queue?: Queue
  machine?: MachineUsage
}

export interface MachineUsage {
  cpuPercent?: number
  ram: { usedMb: number; totalMb: number }
  gpu?: GpuReading
}

export interface GpuReading {
  name: string
  freeMb: number
  totalMb: number
  utilization?: number
}

export interface QueueEntry {
  pid: number
  title: string
  /** Who asked for it: `Claude · core`. */
  who?: string
  state: 'running' | 'waiting'
  command?: string
  cwd?: string
  /** When it started, or when it arrived while it waits. */
  since: number
  /** Original arrival time, also identifying this instance of the ticket. */
  order?: number
  /** How long it should still take; 0 when it is over its usual time. */
  leftMs?: number
  /** How long it usually takes. */
  expectedMs?: number
  /** What it uses now, and what is set aside for it. */
  usedMb: number
  reservedMb?: number
  /** Why it waits; none when it is about to start. */
  reason?: 'ahead' | 'self-alone' | 'alone' | 'cpu' | 'memory' | 'pressure' | 'gpu-busy' | 'gpu-memory' | 'paused'
  resource?: 'cpu' | 'gpu'
  vramMb?: number
  /** What it must find free. */
  needMb?: number
}

export interface Queue {
  /** What runs, followed by the waiting commands in their current order. */
  entries: QueueEntry[]
  paused?: boolean
  /** Memory a new command may take now; none where it cannot be read. */
  usableMb?: number
  gpu?: GpuReading
}

export interface Page {
  page: number
  pages: number
}

export interface HistoryQuery {
  text: string
  status: JobFilter
  page: number
  conversation?: string | null
  conversationPage?: number
}

export interface Conversations extends Page {
  selected?: string
  options: { value: string; label: string }[]
}

export interface HistoryListing extends JobListing, Page {
  matches: number
  counts: { running: number; failed: number; completed: number }
  conversations?: Conversations
}

/** `cancelled`: stopped on purpose (the panel's stop, Ctrl-C, SIGTERM), not a failure of the job. */
export type JobStatus = 'running' | 'passed' | 'failed' | 'cancelled' | 'idle' | 'ended'

/** Who started a job: the agent session it ran under, so the panel groups by it. */
export interface Session {
  /** Stable key: `claude:<pid>`, a `meta.json` session name, or `none`. */
  id: string
  /** The agent and the folder it works in: `Claude · core`. */
  label: string
  agent?: 'claude' | 'codex' | 'other'
  /** Provider name reported by Orca for an agent outside the built-in transcript readers. */
  provider?: string
  /** Orca's structured session ID. This is separate from the provider's transcript ID. */
  orcaSessionId?: string
  /** The agent's own id for the conversation, which outlives its process. */
  sessionId?: string
  /** The conversation's title, as the agent's app shows it. */
  title?: string
}
/** `cancelled`: the step that ran when the job was cancelled. `skipped`: never ran, the job ended first. */
export type StepState = 'done' | 'failed' | 'running' | 'pending' | 'cancelled' | 'skipped'

export interface Step {
  /** The command, without the options CI adds after `--`. */
  name: string
  state: StepState
  /** When it started; known for steps that wrote their own log. */
  startedAt?: number
  /** How long it took, for a finished step. */
  durationMs?: number
  /** The median of the same step in earlier runs of the family. */
  expectedMs?: number
  /** The quicker and slower quarter marks of those runs (p25, p75). */
  lowMs?: number
  highMs?: number
  /** Done before the panel first looked: an earlier run had it before a phase this run reached. */
  unseen?: boolean
}

/** How many of a job's steps or tests passed, as the panel says it: `7/8 passaram`. */
export interface Tally {
  passed: number
  failed: number
  /** Everything counted, pending steps included. */
  total: number
  /** What was counted: the job's steps, or the tests a runner printed. */
  unit?: 'steps' | 'tests'
}

export interface Estimate {
  /** Fraction done, 0–1. */
  progress: number
  remainingMs: number
  /** When the job should end. */
  endsAt: number
  /** The run took longer than every estimate: remainingMs is 0 and progress stays below 1. */
  overdue: boolean
  /** What the estimate comes from, for the panel to say. */
  basis: string
  /** The earlier runs disagree or are few: the time left is a guess the panel says so. */
  weak: boolean
  /** The optimistic and pessimistic time left (p25 and p75 of the earlier runs). */
  lowMs: number
  highMs: number
}

export interface Job {
  /** The log file, or the run folder. */
  path: string
  /** Names this run of it (`path@start`), for what the panel hides. */
  key?: string
  /** `file`: one log. `run`: a folder with one log per step, like ci-local's. */
  kind: 'file' | 'run'
  name: string
  /** What the job does: what the agent said the command is for, else a name for the command. */
  title?: string
  /** The kind of work, in words, under the title: `Testes unitários`, `Build`, `Consulta`. */
  what?: string
  work?: Work
  /** The command as the agent asked for it, when the job is only part of it (`cd x && bun run build`). */
  asked?: string
  /** The agent's shell the command runs in: the commands of one shell are one job in the history. */
  shell?: { pid: number; startedAt: number }
  /** The logs of a job made of several, one for each command of the call, in the order they started. */
  logs?: string[]
  /** The memory ceiling that ended it, in MB. */
  ceilingMb?: number
  /** It waits for its turn: since when, behind which command, and how long that one should still take. */
  queued?: { since: number; behind?: string; leftMs?: number; reason?: QueueEntry['reason'] }
  /** The subagent that ran it, when it was not the conversation itself. */
  helper?: string
  /** Where a `jobrun` command ran; `dir` is the folder of its log. */
  cwd?: string
  /** The repository it ran in, or the last two parts of the folder. */
  where?: string
  /** Runs of one command share a family: ci-local.log, ci-local-0712.log, ci-local-2026-12-08-1703/. */
  family: string
  /**
   * The family of the command a wrapper ran (`jobrun` names it in meta.json), as a process of it
   * found in /proc is filed: a log named anew for each run still finds the earlier runs there.
   */
  commandFamily?: string
  /** The pid of the process whose phases a log shows as its steps, while it has none of its own. */
  phasesFrom?: number
  dir: string
  status: JobStatus
  startedAt: number
  /** The last write to the log, or to any log of the run. */
  modifiedAt: number
  size: number
  /** The last non-empty line, trimmed. */
  lastLine: string
  steps: Step[]
  /** The agent session behind the job, when known. */
  session?: Session
  /** Where it was read from: a log, or a process found in /proc that writes no log. */
  source?: 'log' | 'process'
  pid?: number
  /** OS process creation time, when recorded separately from the start of the run. */
  processStartedAt?: number
  /** The command line, for a process or a `jobrun` job. */
  command?: string
  /** A process's output file, when it was redirected to one: its tail and end line are read from it. */
  output?: string
  /** A process listed through another job (the log of the `jobrun` above or below it): not its own job. */
  merged?: boolean
  /** The exit code, when a `meta.json` or a wrapper recorded it. */
  exitCode?: number
  /** The median duration of earlier finished runs of the family. */
  expectedMs?: number
  lowMs?: number
  highMs?: number
  /** Passed of the total: the steps with a known result, or the tests a test runner counted. */
  tally?: Tally
  /** The tests the job's logs counted, when `tally` counts its steps (a CI run: 8 steps, 667 tests). */
  tests?: Tally
  /** For a failed job, the line that says why: the failing test, the first error. */
  reason?: string
  /** Only while running and when earlier runs say how long it takes. */
  estimate?: Estimate
}
