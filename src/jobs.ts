// Reading logs into jobs, kept apart from the worker so tests run it on fixtures.
//
// A job is either one log file, or a run folder: a folder in a watched folder that holds one log
// per step, like tools/ci-local.sh writes. A run folder may also hold `steps.txt` (the planned
// steps, one per line, written when the run starts) and `summary.log` (the run's console summary,
// `ok   85s  bun run lint` per finished step and an end line). Without them the steps are read from
// the step logs alone, in the order they were created.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize, parse, sep } from 'node:path'
import { commandWords, titleOf, whatOf, type NameRule } from './names'
import { alive, commandFamily, readProcs, runsUnder, type Proc } from './procs'
import { isMinor, workOf } from './command'
import { translate } from './locale'
import type { Estimate, Job, JobStatus, Session, Step, Tally } from './protocol'

const LOG = /\.(log|output|txt)$/
/** A pattern that matches more folders than this is cut, so one `*` under / cannot stall a read. */
const MAX_GLOB_DIRS = 200
export const PLAN = 'steps.txt'
export const SUMMARY = 'summary.log'
/** How long after its last write a log without an end marker still counts as running. */
export const RUNNING_WINDOW_MS = 90_000
/** How far a run folder's start may differ from the start of the process that wrote it. */
const RUN_START_SLACK_MS = 5_000
// Within the pid check of `alive`/`stopTree`, so the run can carry the process and be stopped.
const RUN_START_WINDOW_MS = 60_000

/** A run folder with a plan and no end line is interrupted once nothing in it was written for this long. */
export const STALLED_MS = 15 * 60_000
/** Earlier runs an estimate takes the median of. */
const HISTORY = 5
/** Fewer earlier runs than this and the estimate is flagged as weak. */
export const WEAK_RUNS = 3
const TAIL_BYTES = 64 * 1024
const STEP_TAIL_BYTES = 8 * 1024

/**
 * The folders a `dirs` setting names. `~/` is the home; a line that is neither absolute nor under
 * the home (`tools/local/logs`) is looked for in each Orca workspace, so every worktree of a repo
 * is watched without listing it. `*` and `?` match within one path segment, so a `*` segment
 * between `~/Repos` and `tools/local/logs` covers every clone. Only folders that exist are returned.
 */
export function expandDirs(setting: string, workspaces: string[] = []): string[] {
  const found = new Set<string>()
  for (const line of lines(setting)) {
    const fromHome = line.startsWith('~/') || (sep === '\\' && line.startsWith('~\\'))
    const bases = fromHome ? [join(homedir(), line.slice(2))] : isAbsolute(line) ? [line] : workspaces.map((root) => join(root, line))
    for (const base of bases) for (const dir of glob(base)) found.add(realOrSelf(dir))
  }
  return [...found]
}

/**
 * The folder's real path: a worktree whose `tools/local` links to the main clone's reaches the same
 * logs, and listed under both paths each run showed twice, once without its agent.
 */
function realOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Expands `*` and `?` segment by segment; a path without them is kept when it is a folder. */
function glob(path: string): string[] {
  const absolute = normalize(path)
  const { root } = parse(absolute)
  let current = [root]
  for (const segment of absolute.slice(root.length).split(sep).filter(Boolean)) {
    if (!/[*?]/.test(segment)) {
      current = current.map((dir) => join(dir, segment))
      continue
    }
    const pattern = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`)
    current = current.flatMap((dir) => {
      try {
        return readdirSync(dir)
          .filter((name) => !name.startsWith('.') && pattern.test(name))
          .map((name) => join(dir, name))
      } catch {
        return []
      }
    })
    if (current.length > MAX_GLOB_DIRS) current = current.slice(0, MAX_GLOB_DIRS)
  }
  return current.filter((dir) => {
    try {
      return statSync(dir).isDirectory()
    } catch {
      return false
    }
  })
}

/** `desktop.log` and `*.stderr.log` style names, one per line; `*` and `?` are the only wildcards. */
export function ignoreMatcher(setting: string): (name: string) => boolean {
  const patterns = lines(setting).map(
    (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
  )
  return (name) => patterns.some((pattern) => pattern.test(name))
}

function lines(setting: string): string[] {
  return setting
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}

export function tailOf(path: string, bytes = TAIL_BYTES): string {
  const size = statSync(path).size
  const length = Math.min(size, bytes)
  const buffer = Buffer.alloc(length)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, buffer, 0, length, size - length)
  } finally {
    closeSync(fd)
  }
  // Drop terminal colours and carriage-return progress so the panel shows plain lines.
  return buffer
    .toString('utf8')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.split('\r').pop() ?? '')
    .join('\n')
}

const FAILED =
  /(?:^|(?<!\b0)\s)(FAIL|FAILED|FALHOU)\s|\b[1-9]\d* \S+ falharam\b|\b[\w-]+=[1-9]\d*\s*$|\bexit(ed)? (with )?(code )?[1-9]|^error(\[|:)|\(fail\)|✗|\bnon-zero (exit )?status\b|^test result: FAILED|\berror TS\d+:|\bFound [1-9]\d* errors?\b|\band [1-9]\d* errors?\b|\bbuild failed\b|\bcould not compile\b|\bELIFECYCLE\b|^error during build|^npm ERR!|\bCommand failed\b/im
/** A job stopped on purpose says so; checked before FAILED, since a script may also count it as a failure. */
const CANCELLED = /\b(cancelad[oa]s?|cancell?ed)\b|\bexit(ed)? (with )?(code )?(1[3-9]\d|2[0-5]\d)\b|^(Terminado|Terminated|Killed|Morto)\b|^\^C/im
const PASSED =
  /^\s*0 fail\s*$|\b[\w-]+=0\s*$|\b0 \S+ falharam\b|\btudo passou\b|\bFinished\b|\bexit(ed)? (with )?(code )?0\b|\ball checks passed\b|^test result: ok\.|\bbuilt in \d|\bDone in \d|\bcompiled successfully\b|\bBuild (complete|succeeded)\b|^\s*Built \S|\bSuccessfully (built|tagged)\b|\b0 errors?\b/im
/** How a step's own log says it failed, read only on its last lines: test output prints `error:`
 *  and `(fail)` lines for cases that are meant to fail, and those must not fail the step. */
const STEP_FAILED = /^(Failed:|FAIL\b|FAILED\b|FALHOU\b|error: script\b)|\bexit(ed)? (with )?(code )?[1-9]|\bnon-zero (exit )?status\b|^test result: FAILED|^\s*[1-9]\d* fail\b/im
const STEP_LINE = /^(ok|FAIL|FAILED|FALHOU)\s+(\d+)s\s+(.+)$/
/** ci-local prints where the run folder is; a log that says so is that run's summary. */
const LOGS_LINE = /^Logs: (.+)$/m

function endOf(text: string): string {
  return text.split('\n').slice(-40).join('\n')
}

export function statusOf(text: string, modifiedAt: number, now: number): JobStatus {
  const end = endOf(text)
  if (CANCELLED.test(end)) return 'cancelled'
  if (FAILED.test(end)) return 'failed'
  if (now - modifiedAt < RUNNING_WINDOW_MS) return 'running'
  return PASSED.test(end) ? 'passed' : 'idle'
}

function stepFailed(path: string): boolean {
  return STEP_FAILED.test(nonEmpty(tailOf(path, STEP_TAIL_BYTES)).slice(-6).join('\n'))
}

/** One step, however it is written: `bun run build:packages` and its log `bun_run_build_packages_`. */
export function stepKey(name: string): string {
  return stepName(name).toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** `bun run test -- --parallel` → `bun run test`: CI's options make every name the same length. */
export function stepName(command: string): string {
  return command.replace(/\s+--\s.*$/, '').trim()
}

function summarySteps(text: string): Step[] {
  return nonEmpty(text).flatMap((line): Step[] => {
    const match = STEP_LINE.exec(line)
    if (!match) return []
    const [, state = '', seconds = '0', command = ''] = match
    return [{ name: stepName(command), state: state === 'ok' ? 'done' : 'failed', durationMs: Number(seconds) * 1000 }]
  })
}

function nonEmpty(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Lines that say nothing about where a job is: a bare link, a rule, a lone bracket. */
const NOISE = /^(see:?\s+)?<?https?:\/\/\S+>?\.?$|^[\s\-=─━_*#~.·|>+]*$|^[\][{}(),;'"`]+$/i

/** The last line worth showing: a build's last line is often a link to docs or a closing bracket. */
export function lastMeaningful(lines: string[]): string {
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 15); index--) {
    const line = lines[index] ?? ''
    if (!NOISE.test(line) && /\p{L}{2}/u.test(line)) return line.slice(0, 300)
  }
  return (lines.at(-1) ?? '').slice(0, 300)
}

/** Why a job failed, in priority order: the failing test, a type error, a compiler or runtime
 *  error, a test runner's FAIL, and only then the wrapper line that says a script exited. */
const REASONS: RegExp[] = [
  /^\(fail\) .+/,
  /^\S+:\d+:\d+:? error\b.+/,
  /\berror TS\d+: .+/,
  /^error(\[E\d+\])?: (?!script\b).+/i,
  /^\s*[×✗✘] .+/,
  /\bpanicked at .+/,
  /^\s*(Type|Reference|Syntax|Range)?Error: .+/,
  /^\s*\d+\) \[.+\] › .+/,
  /^(FAIL|FAILED|FALHOU)\b.+/,
  /\bERR!.+|\bELIFECYCLE\b.+|\bcould not compile\b.+|\bbuild failed\b.+/i,
  /^error: script\b.+|\bnon-zero (exit )?status\b.*|\bexit(ed)? (with )?(code )?[1-9].*/i
]

const reasons = new Map<string, string | undefined>()
/** A run folder's reason, read again only when one of its logs changed. */
function cachedReason(key: string, read: () => string | undefined): string | undefined {
  if (!reasons.has(key)) {
    if (reasons.size > 500) reasons.clear()
    reasons.set(key, read())
  }
  return reasons.get(key)
}

/** The line that says why a job failed; the first such line, since the first error is the cause. */
export function reasonOf(text: string): string | undefined {
  const lines = nonEmpty(text).slice(-300)
  for (const pattern of REASONS) {
    const line = lines.find((candidate) => pattern.test(candidate))
    if (line) return line.slice(0, 240)
  }
  return undefined
}

function bornAt(stat: { birthtimeMs: number; mtimeMs: number }): number {
  return stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs
}

export function familyOf(name: string): string {
  // A trailing date, run number or commit hash names one run, not the command.
  return name.replace(/\.[a-z]+$/, '').replace(/([-_.](\d[\w-]*|[0-9a-f]{7,40}))+$/, '')
}

/** What `jobrun` (or any wrapper) records next to a log: who ran it, and how it ended. */
interface Meta {
  session?: Session
  command?: string
  cwd?: string
  pid?: number
  startedAt?: number
  processStartedAt?: number
  exitCode?: number
  endedAt?: number
  /** The memory ceiling that ended it, in MB. */
  ceilingMb?: number
  /** The agent's shell it ran in: the commands of one call share it. */
  shell?: { pid: number; startedAt: number }
  /** What the agent asked that shell to run, of which `command` may be a part. */
  asked?: string
}

export const META = 'meta.json'

function readMeta(path: string): Meta | undefined {
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8')) as Meta
    return meta && typeof meta === 'object' ? meta : undefined
  } catch {
    return undefined
  }
}

/** A wrapper knows what a log only guesses: the exit code ends a job, a live pid keeps it running. */
function applyMeta(job: Job, metaPath: string): Job {
  const meta = existsSync(metaPath) ? readMeta(metaPath) : undefined
  if (!meta) return job
  job.session = meta.session
  if (typeof meta.ceilingMb === 'number') job.ceilingMb = meta.ceilingMb
  if (typeof meta.shell?.pid === 'number' && typeof meta.shell.startedAt === 'number') job.shell = meta.shell
  if (typeof meta.asked === 'string') job.asked = meta.asked
  job.command = meta.command
  job.cwd = meta.cwd
  if (meta.command) {
    const family = commandFamily(meta.command)
    if (family && family !== job.family) job.commandFamily = family
  }
  job.pid = meta.pid
  if (typeof meta.processStartedAt === 'number') job.processStartedAt = meta.processStartedAt
  if (typeof meta.exitCode === 'number') {
    job.exitCode = meta.exitCode
    // A command that says nothing last wrote to its log when it began.
    if (typeof meta.endedAt === 'number') job.modifiedAt = Math.max(job.modifiedAt, meta.endedAt)
    // SIGINT and SIGTERM end a shell with 130 and 143: stopped on purpose, not failed.
    job.status = meta.exitCode === 0 ? 'passed' : meta.exitCode === 130 || meta.exitCode === 143 ? 'cancelled' : 'failed'
  } else if (typeof meta.pid === 'number') {
    job.status = alive(meta.pid, job.processStartedAt ?? meta.startedAt ?? job.startedAt) ? 'running' : job.status === 'running' ? 'idle' : job.status
  }
  return job
}

/** How each test runner prints its totals. A run prints one block per batch or per test binary
 *  (the repository's unit-test runner calls `bun test` once per batch, `cargo test` once per
 *  binary), so every block counts, not only the last. */
const COUNTERS: { re: RegExp; passed?: number; failed?: number }[] = [
  // bun and Playwright: ` 667 pass`, `12 passed (30s)`.
  { re: /^\s*(\d+) pass(?:ed)?\b/gm, passed: 1 },
  { re: /^\s*(\d+) fail(?:ed)?\b/gm, failed: 1 },
  // TAP and node:test: `# pass 12`.
  { re: /^# pass (\d+)$/gm, passed: 1 },
  { re: /^# fail (\d+)$/gm, failed: 1 },
  // Vitest: `Tests  1 failed | 12 passed (13)`.
  { re: /\bTests\s+(?:\d+ failed \| )?(\d+) passed\b/gm, passed: 1 },
  { re: /\bTests\s+(\d+) failed\b/gm, failed: 1 },
  // cargo test: `test result: ok. 12 passed; 0 failed; 1 ignored; …`.
  { re: /^test result: \w+\. (\d+) passed; (\d+) failed/gm, passed: 1, failed: 2 }
]

export interface TestCounts {
  passed: number
  failed: number
  /** Whether any runner's totals were seen at all. */
  found: boolean
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g

/** Every test total in the text, summed. */
export function countsIn(text: string): TestCounts {
  const counts: TestCounts = { passed: 0, failed: 0, found: false }
  const clean = text.replace(ANSI, '')
  for (const { re, passed, failed } of COUNTERS) {
    for (const match of clean.matchAll(re)) {
      counts.found = true
      if (passed) counts.passed += Number(match[passed])
      if (failed) counts.failed += Number(match[failed])
    }
  }
  return counts
}

/** Most a single read takes from a log not read before; the rest of a huge log is skipped. */
const COUNT_MAX_BYTES = 16 * 1024 * 1024
const COUNT_CHUNK_BYTES = 1024 * 1024
interface Counted extends TestCounts {
  offset: number
  /** The size and last write when it was counted: a log that has not changed is not opened again. */
  size: number
  mtimeMs: number
  /** The first bytes of the log as counted: another start means it was written anew. */
  head: string
}
const HEAD_BYTES = 64
const counted = new Map<string, Counted>()

/**
 * The test totals of a whole log, not only its tail: a run of many batches prints a total per
 * batch, and the tail holds the last few. Each read takes only what was written since the last
 * one, so following a growing log stays cheap; a log that shrank was written anew and starts over.
 * `found: false` says the whole log was read and holds no totals; undefined, that it could not be read.
 */
export function countTests(path: string): TestCounts | undefined {
  let size: number
  let mtimeMs: number
  try {
    ;({ size, mtimeMs } = statSync(path))
  } catch {
    return undefined
  }
  const fresh = (): Counted => ({ passed: 0, failed: 0, found: false, offset: 0, head: '', size: 0, mtimeMs: 0 })
  const known = counted.get(path)
  if (known && known.size === size && known.mtimeMs === mtimeMs) return { passed: known.passed, failed: known.failed, found: known.found }
  let entry = known ?? fresh()
  if (size < entry.offset) entry = fresh()
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(Math.min(HEAD_BYTES, size))
    readSync(fd, head, 0, head.length, 0)
    const start = head.toString('latin1')
    // Written anew with at least as much as before: what was counted belongs to the old one.
    if (entry.offset > 0 && !start.startsWith(entry.head)) entry = fresh()
    if (entry.offset === 0) entry.head = start
    // In chunks, whole lines only: a total cut in half is read with the next chunk, and a run
    // never holds more than one chunk of a large log in memory.
    const buffer = Buffer.alloc(Math.min(COUNT_CHUNK_BYTES, Math.max(size - entry.offset, 1)))
    let budget = COUNT_MAX_BYTES
    while (entry.offset < size && budget > 0) {
      const read = readSync(fd, buffer, 0, Math.min(buffer.length, size - entry.offset), entry.offset)
      if (read <= 0) break
      const chunk = buffer.subarray(0, read)
      const cut = chunk.lastIndexOf(0x0a) + 1
      if (cut === 0) {
        // A line longer than a chunk holds no total: skip it. A short one is still being written.
        if (read < COUNT_CHUNK_BYTES) break
        entry = { ...entry, offset: entry.offset + read }
        budget -= read
        continue
      }
      const found = countsIn(chunk.subarray(0, cut).toString('utf8'))
      entry = { ...entry, passed: entry.passed + found.passed, failed: entry.failed + found.failed, found: entry.found || found.found, offset: entry.offset + cut }
      budget -= cut
    }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  counted.set(path, { ...entry, size, mtimeMs })
  return { passed: entry.passed, failed: entry.failed, found: entry.found }
}

/** The totals a job shows as `N testes`, when its own tally counts steps: the sum over its logs. */
function testsOf(paths: string[]): Tally | undefined {
  let passed = 0
  let failed = 0
  let found = false
  for (const path of paths) {
    const counts = countTests(path)
    if (!counts?.found) continue
    found = true
    passed += counts.passed
    failed += counts.failed
  }
  return found && passed + failed > 0 ? { passed, failed, total: passed + failed, unit: 'tests' } : undefined
}

/** Passed of the total, from the steps when their results are known, else from a test runner's
 *  counts. A process's phases are only seen to end, not to pass, so they count nothing here. */
export function tallyOf(job: Pick<Job, 'steps' | 'source'>, text = '', counts: TestCounts = countsIn(text)): Tally | undefined {
  if (job.source !== 'process' && job.steps.some((step) => step.state === 'done' || step.state === 'failed')) {
    const passed = job.steps.filter((step) => step.state === 'done').length
    const failed = job.steps.filter((step) => step.state === 'failed').length
    return { passed, failed, total: job.steps.length, unit: 'steps' }
  }
  if (!counts.found) return undefined
  return { passed: counts.passed, failed: counts.failed, total: counts.passed + counts.failed, unit: 'tests' }
}

/** A job with the exit code it ended with. A wait or a lookup that finds nothing exits 1: no failure. */
export function ended(job: Job, code: number, text: string): Job {
  const status: JobStatus = code === 0 ? 'passed' : code === 130 || code === 137 || code === 143 ? 'cancelled' : isMinor(workOf(job.command ?? '')) ? 'ended' : 'failed'
  return { ...job, exitCode: code, status, reason: status === 'failed' ? (reasonOf(text) ?? (lastMeaningful(nonEmpty(text)) || undefined)) : undefined }
}

/**
 * A process whose output went to a file is read from it: its last line while it runs, and once it
 * ended, how it ended (`exit 0`, `Finished`, `FALHOU`, `cancelado`) instead of "unknown".
 */
export function readOutput(job: Job): Job {
  if (job.source !== 'process' || !job.output) return job
  let text: string
  try {
    text = tailOf(job.output)
  } catch {
    return job
  }
  const lastLine = lastMeaningful(nonEmpty(text))
  const tally = tallyOf(job, text, countTests(job.output) ?? countsIn(text))
  if (job.status !== 'ended') return { ...job, lastLine, tally }
  // The agent writes the exit code after what the command printed: it settles what the text only hints.
  const code = /^\[exited with code (\d+)\]$/.exec(nonEmpty(text).at(-1)?.trim() ?? '')?.[1]
  if (code !== undefined) return ended({ ...job, lastLine: lastMeaningful(nonEmpty(text).slice(0, -1)), tally }, Number(code), text)
  const end = endOf(text)
  const status: JobStatus = CANCELLED.test(end) ? 'cancelled' : FAILED.test(end) ? 'failed' : PASSED.test(end) ? 'passed' : 'ended'
  return { ...job, lastLine, status, tally, reason: status === 'failed' ? reasonOf(text) : undefined }
}

export function readJob(path: string, now = Date.now()): Job {
  const stat = statSync(path)
  const text = tailOf(path)
  const all = nonEmpty(text)
  const job = applyMeta(readFileJob(path, stat, text, all, now), `${path}.${META}`)
  job.tally = tallyOf(job, text, countTests(path) ?? countsIn(text))
  if (job.tally?.unit === 'steps') job.tests = testsOf([path])
  if (job.status === 'failed') job.reason = reasonOf(text)
  return job
}

interface ReadLog {
  job: Job
  /** The run folder it names (`Logs: …/ci-local-…`), when it is that run's console. */
  folder?: string
}
/** The logs of commands that ended, as read, with the state of the files they were read from. */
const settled = new Map<string, ReadLog & { state: string }>()

/** A log for the list. Hundreds of them ended long ago: one is read again only if it or its record changed. */
function readLog(path: string, stat: { mtimeMs: number; size: number }, now: number): ReadLog {
  const meta = statSync(`${path}.${META}`, { throwIfNoEntry: false })
  const state = `${stat.mtimeMs} ${stat.size} ${meta?.mtimeMs}`
  const known = settled.get(path)
  // A copy, since the list names, joins and groups the jobs it is given.
  if (known?.state === state) return { job: structuredClone(known.job), folder: known.folder }
  const job = readJob(path, now)
  const folder = LOGS_LINE.exec(tailOf(path))?.[1]?.trim()
  if (job.exitCode !== undefined) settled.set(path, { job: structuredClone(job), folder, state })
  return { job, folder }
}

function readFileJob(path: string, stat: { birthtimeMs: number; mtimeMs: number; size: number }, text: string, all: string[], now: number): Job {
  return {
    path,
    kind: 'file',
    name: basename(path),
    family: familyOf(basename(path)),
    dir: path.slice(0, -basename(path).length - 1),
    status: statusOf(text, stat.mtimeMs, now),
    startedAt: bornAt(stat),
    modifiedAt: stat.mtimeMs,
    size: stat.size,
    lastLine: lastMeaningful(all),
    steps: summarySteps(text).slice(-30)
  }
}

interface StepFile {
  name: string
  path: string
  startedAt: number
  modifiedAt: number
  size: number
}

function stepFiles(dir: string): StepFile[] {
  const files: StepFile[] = []
  for (const name of readdirSync(dir)) {
    if (!LOG.test(name) || name === PLAN || name === SUMMARY) continue
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isFile()) files.push({ name, path, startedAt: bornAt(stat), modifiedAt: stat.mtimeMs, size: stat.size })
  }
  return files.sort((a, b) => a.startedAt - b.startedAt || a.modifiedAt - b.modifiedAt)
}

/** `bun_run_build_packages_.log` → `bun run build packages`, when no plan names the step. */
function stepFromFile(name: string): string {
  return name.replace(LOG, '').replace(/_+/g, ' ').trim()
}

/** The log of a run folder worth reading: the step that failed, else the newest. */
export function runTailFile(dir: string): string | undefined {
  const files = stepFiles(dir)
  const failed = files.filter((file) => stepFailed(file.path))
  const pick = failed.at(-1) ?? [...files].sort((a, b) => a.modifiedAt - b.modifiedAt).at(-1)
  return pick?.path ?? (existsSync(join(dir, SUMMARY)) ? join(dir, SUMMARY) : undefined)
}

export function readRun(
  path: string,
  now = Date.now(),
  outside?: { text: string; modifiedAt: number }
): Job | undefined {
  const files = stepFiles(path)
  const planPath = join(path, PLAN)
  const plan = existsSync(planPath) ? nonEmpty(readFileSync(planPath, 'utf8')).map(stepName) : []
  const summaryPath = join(path, SUMMARY)
  // Loose logs in a folder are a run only when something says so: a plan, a summary, a meta.json, or a
  // name of one run (`nightly-2026-12-04`). A scratch folder kept for notes and logs is not.
  const declared = plan.length > 0 || outside !== undefined || existsSync(summaryPath) || existsSync(join(path, META))
  if (!declared && familyOf(basename(path)) === basename(path)) return undefined
  if (files.length === 0 && plan.length === 0) return undefined
  const summary = existsSync(summaryPath)
    ? { text: tailOf(summaryPath), modifiedAt: statSync(summaryPath).mtimeMs }
    : outside
  const stat = statSync(path)
  const startedAt = Math.min(bornAt(stat), ...files.map((file) => file.startedAt))
  const modifiedAt = Math.max(summary?.modifiedAt ?? 0, ...files.map((file) => file.modifiedAt), startedAt)
  const newest = [...files].sort((a, b) => a.modifiedAt - b.modifiedAt).at(-1)

  let steps: Step[]
  let status: JobStatus
  if (summary) {
    steps = summarySteps(summary.text)
    for (const name of plan) if (!steps.some((step) => stepKey(step.name) === stepKey(name))) steps.push({ name, state: 'pending' })
    const end = endOf(summary.text)
    const ended = /^CI local:|\b(falharam|passou|passed|failed)\b/im.test(end) || CANCELLED.test(end)
    if (ended) status = CANCELLED.test(end) ? 'cancelled' : FAILED.test(end) ? 'failed' : 'passed'
    else status = now - modifiedAt < STALLED_MS ? 'running' : 'idle'
    if (status === 'running') {
      const current = steps.find((step) => step.state === 'pending')
      const latest = [...files].sort((a, b) => a.startedAt - b.startedAt).at(-1)
      if (current) Object.assign(current, { state: 'running', startedAt: latest?.startedAt ?? summary.modifiedAt })
    }
  } else {
    // Steps run one after another, so a step ends when the next one's log is created; its own
    // last write is no end, since many tools print their command first and nothing after.
    steps = files.map((file, index) => {
      const next = files[index + 1]
      return {
        name: plan[index] ?? stepName(stepFromFile(file.name)),
        state: stepFailed(file.path) ? 'failed' : 'done',
        startedAt: file.startedAt,
        durationMs: (next ? next.startedAt : file.modifiedAt) - file.startedAt
      }
    })
    for (const name of plan.slice(files.length)) steps.push({ name, state: 'pending' })
    const recent = now - modifiedAt < (plan.length > files.length ? STALLED_MS : RUNNING_WINDOW_MS)
    status = steps.some((step) => step.state === 'failed') ? 'failed' : recent ? 'running' : 'idle'
    const last = steps[files.length - 1]
    if (status === 'running' && last && last.state === 'done') {
      last.state = 'running'
      last.durationMs = undefined
    }
  }

  if (status === 'cancelled') {
    const cut = steps.find((step) => step.state === 'pending')
    if (cut) cut.state = 'cancelled'
  }
  if (status !== 'running') for (const step of steps) if (step.state === 'pending') step.state = 'skipped'

  const lastLine =
    status === 'running' && newest
      ? lastMeaningful(nonEmpty(tailOf(newest.path, STEP_TAIL_BYTES)))
      : lastMeaningful(nonEmpty(summary?.text ?? ''))
  const run = applyMeta({
    path,
    kind: 'run',
    name: basename(path),
    family: familyOf(basename(path)),
    dir: path.slice(0, -basename(path).length - 1),
    status,
    startedAt,
    modifiedAt,
    size: files.reduce((sum, file) => sum + file.size, 0),
    lastLine: (lastLine ?? '').slice(0, 300),
    steps
  }, join(path, META))
  // The steps say how many commands passed; the step logs say how many tests did.
  run.tests = testsOf([...files.map((file) => file.path), ...(existsSync(summaryPath) ? [summaryPath] : [])])
  if (run.status === 'failed') {
    run.reason = cachedReason(`${path}@${modifiedAt}`, () => {
      const failedLog = runTailFile(path)
      return failedLog ? reasonOf(tailOf(failedLog)) : undefined
    })
  }
  return run
}

/** A finished run the worker remembered, for logs that each run overwrites. */
export interface PastRun {
  run: string
  ms: number
}

/** Names one run of a log: the same file is a new run each time it is created again. */
export function runKey(job: Pick<Job, 'path' | 'startedAt'>): string {
  return `${job.path}@${Math.round(job.startedAt)}`
}

export interface ListOptions {
  limit: number
  ignore?: (name: string) => boolean
  /** Durations of earlier finished runs per family, kept by the worker for logs that are overwritten. */
  history?: Record<string, PastRun[]>
  now?: number
  locale?: string
  /** Jobs that are not logs (processes found in /proc), estimated and ranked with the rest. */
  extra?: Job[]
  /** Rules naming a job by what it does; see names.ts. */
  names?: NameRule[]
  /** `runKey`s the user cleared: left out of the list, but still the history estimates are made from. */
  hidden?: ReadonlySet<string>
  /** Clear all finished runs up to this read, keeping the ones that were still active. */
  cleared?: { through: number; keep: ReadonlySet<string> }
  onVisible?: (jobs: Job[]) => void
  /** Shares the current process snapshot when discovery already read it. */
  procs?: Map<number, Proc>
  /** Where processes are read, `/proc` but in tests. */
  procRoot?: string
}

/**
 * A log merged with the process that writes it shows the process's phases while it has no steps
 * of its own: a wrapped build otherwise listed none, though the same build unwrapped did.
 */
function adoptPhases(log: Job, process: Job): void {
  if (process.status !== 'running' || process.steps.length === 0 || log.kind !== 'file') return
  if (log.steps.length > 0 && !log.phasesFrom) return
  log.steps = process.steps.map((step) => ({ ...step }))
  log.phasesFrom = process.pid
}

const STEP_STATE: Record<JobStatus, Step['state']> = { running: 'running', passed: 'done', failed: 'failed', cancelled: 'cancelled', idle: 'cancelled', ended: 'done' }

const shellKey = (job: Job) => (job.shell ? `${job.shell.pid}@${Math.round(job.shell.startedAt / 1000)}` : undefined)

/**
 * The queue's hook gives each heavy command of a line its own log, but the agent made one call: its
 * logs are one job, with a step for each. It runs for as long as the call's shell does, so it does
 * not end and start again between two commands.
 */
function joinCalls(jobs: Job[], now: number): Job[] {
  const calls = new Map<string, Job[]>()
  for (const job of jobs) {
    const key = job.source !== 'process' && job.kind === 'file' ? shellKey(job) : undefined
    if (key) calls.set(key, [...(calls.get(key) ?? []), job])
  }
  const joined = new Map<Job, Job>()
  const dropped = new Set<Job>()
  for (const job of jobs) {
    // The call's own process, seen before its first log or between two of them.
    if (job.source === 'process' && calls.has(shellKey(job) ?? '')) {
      job.merged = true
      dropped.add(job)
    }
  }
  for (const parts of calls.values()) {
    parts.sort((a, b) => a.startedAt - b.startedAt || a.path.localeCompare(b.path))
    const [first] = parts
    const last = parts.reduce((latest, job) => (job.modifiedAt > latest.modifiedAt ? job : latest))
    if (!first?.shell) continue
    const goesOn = alive(first.shell.pid, first.shell.startedAt)
    const running = parts.find((job) => job.status === 'running')
    if (parts.length === 1 && (running || !goesOn)) continue
    const failed = parts.find((job) => job.status === 'failed')
    const decides = running ?? failed ?? parts.find((job) => job.status === 'cancelled') ?? last
    const isRunning = Boolean(running) || goesOn
    const steps: Step[] = parts.length === 1 ? first.steps : parts.map((job) => ({
      name: commandWords(job.command ?? job.name),
      state: STEP_STATE[job.status],
      startedAt: job.startedAt,
      ...(job.status === 'running' ? {} : { durationMs: job.modifiedAt - job.startedAt }),
      expectedMs: job.expectedMs, lowMs: job.lowMs, highMs: job.highMs
    }))
    const call: Job = {
      ...first,
      steps,
      status: isRunning ? 'running' : decides.status,
      // Stopping it stops the call, not only the command it is at.
      pid: isRunning && goesOn ? first.shell.pid : running?.pid ?? first.pid,
      modifiedAt: isRunning && !running ? now : last.modifiedAt,
      lastLine: (running ?? last).lastLine,
      exitCode: isRunning ? undefined : decides.exitCode,
      reason: isRunning ? undefined : decides.reason,
      ceilingMb: isRunning ? undefined : decides.ceilingMb,
      size: parts.reduce((sum, job) => sum + job.size, 0)
    }
    if (parts.length > 1) {
      const logs = parts.map((job) => job.path)
      Object.assign(call, {
        logs,
        title: [...new Set(parts.map((job) => job.title))].join(' + '),
        // What one command usually takes says nothing of the whole call.
        family: `call ${parts.map((job) => job.family).join(' + ')}`,
        commandFamily: undefined, phasesFrom: undefined, estimate: undefined, expectedMs: undefined, lowMs: undefined, highMs: undefined,
        tests: testsOf(logs)
      })
      call.tally = tallyOf(call)
    }
    joined.set(first, call)
    for (const job of parts.slice(1)) dropped.add(job)
  }
  return jobs.filter((job) => !dropped.has(job)).map((job) => joined.get(job) ?? job)
}

export function listJobs(dirs: string[], options: ListOptions): Job[] {
  const now = options.now ?? Date.now()
  const ignore = options.ignore ?? (() => false)
  const logs: ReadLog[] = []
  const runDirs: string[] = []
  for (const dir of dirs) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (ignore(name)) continue
      try {
        const path = join(dir, name)
        const stat = lstatSync(path)
        if (stat.isFile() && LOG.test(name)) logs.push(readLog(path, stat, now))
        else if (stat.isDirectory()) runDirs.push(path)
      } catch {
        // Removed between the listing and the read.
      }
    }
  }

  // A log that names a run folder (`Logs: …/ci-local-…`) is that run's console: it becomes the
  // run's summary and is not listed twice.
  const files = logs.map(({ job }) => job)
  const consoles = new Map<string, Job>()
  for (const { job, folder } of logs) {
    const target = folder && realOrSelf(folder)
    if (target && runDirs.includes(target)) consoles.set(target, job)
  }
  const runs: Job[] = []
  for (const path of runDirs) {
    try {
      const log = consoles.get(path)
      const run = readRun(path, now, log ? { text: tailOf(log.path), modifiedAt: log.modifiedAt } : undefined)
      if (run) runs.push(run)
    } catch {
      // A folder removed or unreadable midway.
    }
  }
  const merged = new Set([...consoles.values()].map((job) => job.path))
  const logged = [...files.filter((job) => !merged.has(job.path)), ...runs]
  // A process a wrapper (`jobrun`) started is already listed through its log: not twice.
  const wrapped = new Set(logged.flatMap((job) => (job.pid === undefined ? [] : [job.pid])))
  // A script that writes a run folder (tools/ci-local.sh) is also a process found in /proc: the run
  // folder lists it, with its steps, so the process is not listed a second time. It is the same
  // run when the command names the run's family and the folder was made right after it started.
  // The run takes the process's pid and session, so its card can still be stopped and grouped.
  // A run folder whose meta.json names the process, or a process below it, is that process's run
  // whatever the folder is called: a CI_LOG_DIR of another name listed it twice otherwise.
  let procs = options.procs
  const namesProcess = (run: Job, job: Job) =>
    run.pid !== undefined && job.pid !== undefined && (run.pid === job.pid || runsUnder(run.pid, job.pid, (procs ??= readProcs(options.procRoot))))
  const writesRun = (job: Job) => {
    if (job.source !== 'process') return false
    const run =
      runs.find((run) => namesProcess(run, job)) ??
      runs.find((run) => (job.command ?? job.name).includes(run.family) && run.startedAt >= job.startedAt - RUN_START_SLACK_MS && run.startedAt <= job.startedAt + RUN_START_WINDOW_MS)
    if (!run) return false
    if (job.status === 'running') Object.assign(run, { pid: run.pid ?? job.pid, command: run.command ?? job.command, session: run.session ?? job.session })
    return true
  }
  // A process whose output is a log already listed is that log's job: the log takes its pid.
  const writesLog = (job: Job) => {
    const log = job.source === 'process' && job.output ? files.find((file) => file.path === job.output) : undefined
    if (!log) return false
    if (job.status === 'running') Object.assign(log, { pid: log.pid ?? job.pid, command: log.command ?? job.command, session: log.session ?? job.session })
    adoptPhases(log, job)
    return true
  }
  // An agent's shell running `jobrun` (or any wrapper with a meta.json) below it is that log's job.
  const holdsLog = (job: Job) => {
    if (job.source !== 'process' || job.status !== 'running' || job.pid === undefined) return false
    const pid = job.pid
    // Either way round: the agent's shell above `jobrun`, or the script `jobrun` runs below it.
    const below = (a: number, b: number) => runsUnder(a, b, (procs ??= readProcs(options.procRoot)))
    const log = logged.find((other) => other.pid !== undefined && other.pid !== pid && (below(other.pid, pid) || below(pid, other.pid)))
    if (!log) return false
    log.session ??= job.session
    adoptPhases(log, job)
    return true
  }
  // A process `jobrun` started, found by its own pid: its log takes its phases.
  const isWrapped = (job: Job) => {
    if (job.source !== 'process' || job.status !== 'running' || !wrapped.has(job.pid ?? -1)) return false
    const log = logged.find((other) => other.pid === job.pid)
    if (log) adoptPhases(log, job)
    return true
  }
  // A process listed through another job is marked, so the worker does not keep it as ended later.
  const processes = (options.extra ?? []).filter((job) => {
    const merged = writesRun(job) || writesLog(job) || holdsLog(job) || isWrapped(job)
    if (merged) job.merged = true
    return !merged
  })
  const all = [...logged, ...processes.map(readOutput)]
  for (const job of all) job.tally ??= tallyOf(job)
  estimateAll(all, options.history ?? {}, now, options.locale)
  for (const job of all) job.title = titleOf(job, options.names ?? [])
  const jobs = joinCalls(all, now)
  for (const job of jobs) {
    Object.assign(job, whatOf(job, options.names ?? []))
    job.key = runKey(job)
  }
  const hidden = options.hidden ?? new Set<string>()
  // Cleared after estimating: a cleared run still counts towards the next run's time.
  const visible = jobs.filter((job) => {
    // A command known only from what its agent wrote has no process to stop, and may be a leftover: the user
    // can take it off the list.
    const orphanable = job.source === 'process' && job.pid === undefined
    if (job.status === 'running' && !orphanable) return true
    const key = runKey(job)
    if (hidden.has(key)) return false
    if (job.status === 'running') return true
    const cleared = options.cleared
    return !cleared || Math.floor(job.modifiedAt) > cleared.through || cleared.keep.has(key)
  })
  visible.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
  options.onVisible?.(visible)
  return visible.slice(0, options.limit)
}

/** The value a fraction `q` of the way through the sorted list (0.25 → the quicker quarter mark). */
export function quantile(values: number[], q: number): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(Math.floor(q * sorted.length), sorted.length - 1)]
}

export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2)
}

/** Fills each job's expected durations from the finished runs of its family, newest first. */
export function estimateAll(jobs: Job[], history: Record<string, PastRun[]>, now: number, locale = 'pt-BR'): void {
  const byFamily = new Map<string, Job[]>()
  for (const job of jobs) byFamily.set(job.family, [...(byFamily.get(job.family) ?? []), job])
  for (const family of byFamily.values()) {
    family.sort((a, b) => b.startedAt - a.startedAt)
    // A run folder with no summary that reached every step its family ever had, none failing,
    // passed: its console went elsewhere, but the steps say so.
    const most = Math.max(...family.map((job) => job.steps.length))
    for (const job of family) {
      const complete = job.steps.length === most && job.steps.every((step) => step.state === 'done')
      if (job.kind === 'run' && job.status === 'idle' && most > 1 && complete) job.status = 'passed'
    }
  }

  const pastOf = (job: Job, family: string) => {
    const earlier = (byFamily.get(family) ?? []).filter((other) => other !== job && other.startedAt < job.startedAt)
    const passed = earlier.filter((other) => other.status === 'passed')
    const remembered = (history[family] ?? []).filter((past) => past.run !== runKey(job))
    const totals = [
      ...passed.map((other) => other.modifiedAt - other.startedAt),
      // Never the job itself: a finished log is remembered, and must not set its own norm.
      ...remembered.map((past) => past.ms)
    ].filter((ms) => ms > 0)
    return { earlier, passed, remembered, totals }
  }
  for (const job of jobs) {
    let past = pastOf(job, job.family)
    // A log named anew for this run has no runs of its own name: those of its command count.
    if (past.totals.length === 0 && job.commandFamily) {
      const byCommand = pastOf(job, job.commandFamily)
      if (byCommand.totals.length > 0 || byCommand.earlier.length > 0) past = byCommand
    }
    const { earlier, passed, totals } = past
    job.expectedMs = median(totals.slice(0, HISTORY))
    job.lowMs = quantile(totals.slice(0, HISTORY), 0.25)
    job.highMs = quantile(totals.slice(0, HISTORY), 0.75)

    // A job that has no plan borrows the steps of the latest finished run that had the most.
    // A process that ended is read as finished too: it writes no result, but its phases are the plan.
    const finished = [...passed, ...earlier.filter((other) => other.source === 'process' && other.status === 'ended')]
    const model = finished.reduce<Job | undefined>((best, other) => (!best || other.steps.length > best.steps.length ? other : best), undefined)
    if (job.status === 'running' && model) {
      if (job.source === 'process') job.steps = inModelOrder(job.steps, model.steps)
      else {
        for (const step of model.steps) {
          if (!job.steps.some((own) => stepKey(own.name) === stepKey(step.name))) job.steps.push({ name: step.name, state: 'pending' })
        }
      }
      if (!job.steps.some((step) => step.state === 'running')) {
        const next = job.steps.find((step) => step.state === 'pending')
        // A console log is written as each step ends: the next one started at its last write.
        const ended = job.steps.some((step) => step.durationMs !== undefined)
        if (next) Object.assign(next, { state: 'running', startedAt: ended ? job.modifiedAt : job.startedAt })
      }
    }
    for (const step of job.steps) {
      const durations = earlier.flatMap((other) =>
        other.steps.filter((own) => stepKey(own.name) === stepKey(step.name) && own.state === 'done' && own.durationMs !== undefined).map((own) => own.durationMs as number)
      )
      step.expectedMs = median(durations.slice(0, HISTORY))
      step.lowMs = quantile(durations.slice(0, HISTORY), 0.25)
      step.highMs = quantile(durations.slice(0, HISTORY), 0.75)
    }
    if (job.status === 'running') job.estimate = estimate(job, now, passed.length + past.remembered.length, locale)
  }
}

/**
 * A process's phases in the order an earlier run had them. Phases run one after another, so one
 * the earlier run had before a phase this run already reached ran before the panel first looked
 * (a worker restart, a panel opened late): it is done, not still to come.
 */
export function inModelOrder(own: Step[], model: Step[]): Step[] {
  const ordered: Step[] = model.map((step) => own.find((mine) => stepKey(mine.name) === stepKey(step.name)) ?? { name: step.name, state: 'pending' })
  for (const mine of own) if (!ordered.includes(mine)) ordered.push(mine)
  let reached = -1
  ordered.forEach((step, index) => {
    if (own.includes(step) && step.state !== 'pending') reached = index
  })
  return ordered.map((step, index) => (index < reached && step.state === 'pending' ? { name: step.name, state: 'done', unseen: true } : step))
}

export function estimate(job: Job, now: number, runs: number, locale = 'pt-BR'): Estimate | undefined {
  const elapsed = Math.max(now - job.startedAt, 0)
  const open = job.steps.filter((step) => step.state === 'running' || step.state === 'pending')
  const bySteps = open.length > 0 && open.every((step) => step.expectedMs !== undefined)
  let remaining: number
  let low: number
  let high: number
  let basis: string
  if (bySteps) {
    // The time left weighs each step by how long it takes, not by how many steps are left: the
    // running one counts only what it has not yet spent.
    const left = (step: Step, expected: number) =>
      step.state === 'running' ? Math.max(expected - (now - (step.startedAt ?? now)), 0) : expected
    remaining = open.reduce((sum, step) => sum + left(step, step.expectedMs ?? 0), 0)
    low = open.reduce((sum, step) => sum + left(step, step.lowMs ?? step.expectedMs ?? 0), 0)
    high = open.reduce((sum, step) => sum + left(step, step.highMs ?? step.expectedMs ?? 0), 0)
    const count = Math.min(runs, HISTORY) || 1
    basis = translate(locale, count === 1 ? 'etapas medidas em 1 rodada anterior' : 'etapas medidas em {count} rodadas anteriores', { count })
  } else if (job.expectedMs !== undefined) {
    remaining = Math.max(job.expectedMs - elapsed, 0)
    low = Math.max((job.lowMs ?? job.expectedMs) - elapsed, 0)
    high = Math.max((job.highMs ?? job.expectedMs) - elapsed, 0)
    const count = Math.min(runs, HISTORY)
    basis = translate(locale, count === 1 ? 'mediana de 1 rodada anterior' : 'mediana de {count} rodadas anteriores', { count })
  } else {
    return undefined
  }
  const overdue = remaining === 0
  // The bar is the share of the whole expected time already spent, weighted by duration.
  const progress = overdue ? 0.99 : Math.min(elapsed / (elapsed + remaining), 0.99)
  return { progress, remainingMs: remaining, endsAt: now + remaining, overdue, basis, weak: runs < WEAK_RUNS, lowMs: low, highMs: Math.max(high, remaining) }
}

export function readTail(path: string, lines: number): { text: string; file: string } {
  const file = statSync(path).isDirectory() ? runTailFile(path) : path
  if (!file) return { text: '', file: path }
  return { text: tailOf(file).trimEnd().split('\n').slice(-lines).join('\n'), file: basename(file) }
}
