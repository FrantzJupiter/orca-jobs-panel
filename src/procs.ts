// Jobs that write no log are found in the process tree and grouped under their agent ancestor.
// Linux reads /proc; Windows takes a native CIM snapshot. Kept apart from the worker for fixtures.
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, join, win32 } from 'node:path'
import { cleanCommand, isWait } from './command'
import type { Job, Session, Step } from './protocol'

/** Kernel ticks per second; 100 on every Linux the host runs on. */
const CLK_TCK = 100
/** The other agents Orca runs in a terminal, by the program each one is. */
const OTHER_AGENTS: Record<string, string> = {
  gemini: 'Gemini', agy: 'Antigravity', opencode: 'OpenCode', opencode2: 'OpenCode', 'cursor-agent': 'Cursor', copilot: 'Copilot',
  aider: 'Aider', goose: 'Goose', amp: 'Amp', droid: 'Droid', kimi: 'Kimi', qwen: 'Qwen', grok: 'Grok', crush: 'Crush', cline: 'Cline',
  auggie: 'Auggie', kilo: 'Kilo', 'kiro-cli': 'Kiro', codebuff: 'Codebuff', freebuff: 'Freebuff', codebuddy: 'CodeBuddy',
  openclaude: 'OpenClaude', openclaw: 'OpenClaw', 'command-code': 'Command Code', cn: 'Continue', vibe: 'Vibe', hermes: 'Hermes',
  devin: 'Devin', pi: 'Pi', omp: 'OMP', autohand: 'Autohand', ante: 'Ante', traecli: 'Trae', mimo: 'MiMo', 'minimax-code': 'MiniMax',
  'prime-agent': 'Prime', qodercli: 'Qoder', qoderclicn: 'Qoder', muse: 'Muse', dsh: 'DSH', 'zcode-cli': 'ZCode', jcode: 'jcode',
  reasonix: 'Reasonix'
}
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', 'ash', 'powershell', 'pwsh', 'cmd'])
/** What runs an agent written as a script: `node …/gemini`, `python3 …/aider`. */
const INTERPRETER = /^(node|nodejs|bun|deno|python[\d.]*)$/
const processBase = (value: string) => win32.basename(value).replace(/\.exe$/i, '').toLowerCase()
export const NO_SESSION: Session = { id: 'none', label: 'Fora de um agente' }

export interface Proc {
  pid: number
  ppid: number
  startedAt: number
  args: string[]
}

/** A script the job is running right now, e.g. `build · packages/core`: one phase of the job. */
export interface Phase {
  name: string
  startedAt: number
}

export interface Found {
  pid: number
  startedAt: number
  command: string
  /** The whole command the agent asked for, of which `command` may be a part. */
  asked?: string
  /** The shell the agent opened for that command, which goes on after a part of it ends. */
  shell?: { pid: number; startedAt: number }
  /** What the root's newest descendant runs now: `rustc …` under `cargo build`. */
  leaf: string
  /** The innermost scripts running under the root: what the job is doing, phase by phase. */
  phases: Phase[]
  cwd: string
  session: Session
  /** The file its output goes to, when it was redirected to one (`cmd > build.log`). */
  output?: string
}

function bootTime(root: string): number {
  try {
    const line = readFileSync(join(root, 'stat'), 'utf8').split('\n').find((l) => l.startsWith('btime '))
    return Number(line?.split(' ')[1] ?? 0) * 1000
  } catch {
    return 0
  }
}

function procStats(root: string, pid: number, boot: number): Omit<Proc, 'args'> {
  const stat = readFileSync(join(root, String(pid), 'stat'), 'utf8')
  // The process name can contain spaces and parentheses.
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return { pid, ppid: Number(rest[1]), startedAt: boot + (Number(rest[19]) / CLK_TCK) * 1000 }
}

/** Split a Windows process command line using CommandLineToArgvW quote/backslash rules. */
export function windowsArgs(commandLine: string): string[] {
  const args: string[] = []
  let i = 0
  while (i < commandLine.length) {
    while (/\s/.test(commandLine[i] ?? '')) i++
    if (i >= commandLine.length) break
    let arg = '', quoted = false
    while (i < commandLine.length && (quoted || !/\s/.test(commandLine[i] ?? ''))) {
      let slashes = 0
      while (commandLine[i] === '\\') { slashes++; i++ }
      if (commandLine[i] === '"') {
        arg += '\\'.repeat(Math.floor(slashes / 2))
        if (slashes % 2) { arg += '"'; i++ }
        else if (quoted && commandLine[i + 1] === '"') { arg += '"'; i += 2 }
        else { quoted = !quoted; i++ }
      } else {
        arg += '\\'.repeat(slashes)
        if (i < commandLine.length && (quoted || !/\s/.test(commandLine[i] ?? ''))) arg += commandLine[i++]
      }
    }
    args.push(arg)
  }
  return args
}

export function windowsCreationTime(value: string): number | undefined {
  const date = /^\/Date\((-?\d+)(?:[+-]\d+)?\)\/$/.exec(value)
  const startedAt = date ? Number(date[1]) : Date.parse(value)
  return Number.isFinite(startedAt) ? startedAt : undefined
}

function readWindowsProcs(): Map<number, Proc> {
  const procs = new Map<number, Proc>()
  const script = '$ErrorActionPreference="Stop"; [Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress'
  try {
    const raw = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 * 1024 }).trim()
    if (!raw) return procs
    const rows = JSON.parse(raw) as Array<{ ProcessId: number; ParentProcessId: number; CreationDate: string; CommandLine?: string | null }> | { ProcessId: number; ParentProcessId: number; CreationDate: string; CommandLine?: string | null }
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (!row.ProcessId || !row.CreationDate || !row.CommandLine) continue
      const startedAt = windowsCreationTime(row.CreationDate)
      if (startedAt === undefined) continue
      const args = windowsArgs(row.CommandLine)
      if (args.length) procs.set(Number(row.ProcessId), { pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), startedAt, args })
    }
  } catch { /* Recorded transcripts remain the fallback if CIM is unavailable. */ }
  // Windows keeps the original parent PID after it exits. A newer process with the same PID is unrelated.
  for (const proc of procs.values()) {
    const parent = procs.get(proc.ppid)
    if (parent && (parent.pid === proc.pid || parent.startedAt > proc.startedAt)) proc.ppid = 0
  }
  return procs
}

let windowsAliveCache: { at: number; procs: Map<number, Proc> } | undefined
function windowsProcsForAlive(): Map<number, Proc> {
  if (!windowsAliveCache || Date.now() - windowsAliveCache.at > 500) readProcs('windows://')
  return windowsAliveCache!.procs
}

export function readProcs(root = process.platform === 'win32' ? 'windows://' : '/proc'): Map<number, Proc> {
  if (root === 'windows://') {
    const procs = readWindowsProcs()
    windowsAliveCache = { at: Date.now(), procs }
    return procs
  }
  const boot = bootTime(root)
  const procs = new Map<number, Proc>()
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return procs
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const pid = Number(name)
      const args = readFileSync(join(root, name, 'cmdline'), 'utf8').split('\0').filter(Boolean)
      if (args.length > 0) procs.set(pid, { ...procStats(root, pid, boot), args })
    } catch {
      // Gone between the listing and the read.
    }
  }
  return procs
}

/** Where a process writes its standard output, when that is a file: a terminal, a pipe or
 *  /dev/null is not a log the panel can read. */
export function outputOf(root: string, pid: number): string | undefined {
  try {
    const target = readlinkSync(join(root, String(pid), 'fd', '1'))
    if (!target.startsWith('/') || target.startsWith('/dev/') || target.startsWith('/proc/') || target.endsWith(' (deleted)')) return undefined
    return statSync(target).isFile() ? target : undefined
  } catch {
    return undefined
  }
}

function cwdOf(root: string, pid: number): string {
  try {
    return readlinkSync(join(root, String(pid), 'cwd'))
  } catch {
    return ''
  }
}

/** The name of the agent a process is, run directly or as a script: `node --flag …/codex`. */
function agentName(proc: Proc): string | undefined {
  const first = processBase(proc.args[0] ?? '')
  if (first === 'claude') return 'Claude'
  if (first === 'codex') return 'Codex'
  // Their names are common words: beside another program (`grep pi`) they are only an argument.
  if (!INTERPRETER.test(first)) return Object.hasOwn(OTHER_AGENTS, first) ? OTHER_AGENTS[first] : undefined
  const script = proc.args.slice(1).find((arg) => !arg.startsWith('-'))
  const name = script && processBase(script).replace(/\.[cm]?js$|\.py$/, '')
  return name === 'claude' ? 'Claude' : name === 'codex' ? 'Codex' : name && Object.hasOwn(OTHER_AGENTS, name) ? OTHER_AGENTS[name] : undefined
}

export function agentOf(proc: Proc): Session['agent'] | undefined {
  const name = agentName(proc)
  return name === 'Claude' ? 'claude' : name === 'Codex' ? 'codex' : name ? 'other' : undefined
}

/** `bash script.sh` is a script; `bash -c '…'` is the wrapper an agent runs each command in. */
function scriptOf(proc: Proc): string | undefined {
  const [shell = '', first = ''] = proc.args
  return SHELLS.has(processBase(shell)) && first && !first.startsWith('-') ? first : undefined
}

/** The command given to a shell: after `-c`, `-lc`, or `-c` behind other options (`-l -c`). */
function bodyOf(proc: Proc): string | undefined {
  const shell = processBase(proc.args[0] ?? '')
  if (!SHELLS.has(shell)) return undefined
  if (shell === 'cmd' || shell === 'powershell' || shell === 'pwsh') {
    const pattern = shell === 'cmd' ? /^\/[ck]$/i : /^-(?:c|command|commandwithargs|e|ec|enc|encodedcommand)$/i
    const index = proc.args.findIndex((arg, at) => at > 0 && pattern.test(arg))
    if (index < 0) return undefined
    const value = proc.args.slice(index + 1).join(' ')
    return /^-(?:e|ec|enc|encodedcommand)$/i.test(proc.args[index]!) ? Buffer.from(value, 'base64').toString('utf16le') || undefined : value || undefined
  }
  for (const [index, flag] of proc.args.entries()) {
    // The name after `-o` is its value (`bash -o pipefail -c …`).
    if (index === 0 || proc.args[index - 1] === '-o') continue
    if (!flag.startsWith('-')) return undefined
    if (flag === '--command' || /^-[a-z]*c[a-z]*$/i.test(flag)) return proc.args[index + 1] || undefined
  }
  return undefined
}

export function isWrapper(proc: Proc): boolean {
  return bodyOf(proc) !== undefined
}

export function describe(proc: Proc): string {
  const [first = '', ...rest] = proc.args
  const args = SHELLS.has(processBase(first)) && rest.length ? rest : [processBase(first), ...rest]
  return args.join(' ').slice(0, 160)
}

/** Claude runs each command as `bash -c '… eval '<command>' < /dev/null && pwd -P >| …'` (with no
 *  quotes around a single plain word, and no `< /dev/null` when the command reads a heredoc); earlier `eval`s in that line set the shell up,
 *  so the command is the one followed by `pwd -P`. */
const CLAUDE_EVAL = /\beval ('(?:[^']|'"'"')*'|[^\s'"]+)(?=\s*(?:<\s*\/dev\/null\s*)?&&\s*pwd -P)/g
const ANY_EVAL = /(?<![\w'])eval ('(?:[^']|'"'"')*'|[^\s'"]+)/g
/** Newer versions hand that line over in a variable, and the shell only evaluates it. */
const CLAUDE_COMMAND_ENV = '__CLAUDE_CC_COMMAND_TEXT'
/** The agent's conversation, as it tells the commands it runs. */
const SESSION_ENV = { claude: 'CLAUDE_CODE_SESSION_ID', codex: 'CODEX_THREAD_ID' }
const ORCA_SESSION = 'ORCA_AGENT_SESSION_ID'
const ORCA_PROVIDER = 'ORCA_SHARED_TOOL_PROCESS_PROVIDER'
const SESSION_KEYS = [ORCA_SESSION, ORCA_PROVIDER, SESSION_ENV.claude, SESSION_ENV.codex]
function providerLabel(provider: string | undefined): string | undefined {
  if (provider && /^[a-z][a-z0-9-]{0,39}$/i.test(provider)) return provider.charAt(0).toUpperCase() + provider.slice(1)
}

/** The variables named, from a process's environment; nothing else of it is kept. */
function envOf(root: string, pid: number, names: string[]): Record<string, string> {
  const found: Record<string, string> = {}
  try {
    for (const entry of readFileSync(join(root, String(pid), 'environ'), 'utf8').split('\0')) {
      const at = entry.indexOf('=')
      if (names.includes(entry.slice(0, at))) found[entry.slice(0, at)] = entry.slice(at + 1)
    }
  } catch {
    // Gone, or another user's.
  }
  return found
}

/** The command inside the line Claude gives its shell; any other line is the command. */
function evaluated(line: string): string {
  let evals = [...line.matchAll(CLAUDE_EVAL)]
  // A line that ends another way (a command that leaves something in the background).
  if (evals.length === 0 && line.includes('/shell-snapshots/')) evals = [...line.matchAll(ANY_EVAL)]
  const word = evals.at(-1)?.[1]
  if (!word) return line
  return word.startsWith("'") ? word.slice(1, -1).replaceAll(`'"'"'`, "'") : word.replace(/\\(.)/g, '$1')
}

/** What an agent asked its shell to run, without the wrapper around it or the setup in front. */
export function commandOf(proc: Proc, root = '/proc'): string {
  const body = bodyOf(proc)
  if (!body) return cleanCommand([basename(proc.args[0] ?? ''), ...proc.args.slice(1)].join(' '))
  // The variable may hold the command alone, or the whole line around it.
  const handed = body.includes(CLAUDE_COMMAND_ENV) ? envOf(root, proc.pid, [CLAUDE_COMMAND_ENV])[CLAUDE_COMMAND_ENV] : undefined
  return cleanCommand(evaluated(handed ?? body))
}

const RUNNERS = new Set(['bun', 'npm', 'pnpm', 'yarn'])

/** `bun run build:packages` → `build:packages`; `cargo build` → `cargo build`; anything else is no phase. */
function phaseOf(proc: Proc): string | undefined {
  const [first = '', second, third] = proc.args
  const bin = processBase(first)
  if (RUNNERS.has(bin) && second === 'run' && third) return third
  if (bin === 'bun' && second === 'test') return `bun test${third ? ` ${basename(third)}` : ''}`
  if (bin === 'cargo' && second && !second.startsWith('-')) return `cargo ${second}`
  return undefined
}

/**
 * The scripts running under `top` that run no other script: a script that waits on a nested one
 * is that one's context, not a phase of its own. The folder is named when it is not the job's.
 */
function phasesOf(top: Proc, children: Map<number, Proc[]>, root: string, cwd: string): Phase[] {
  const out: Phase[] = []
  const visit = (proc: Proc): boolean => {
    let inner = false
    for (const child of children.get(proc.pid) ?? []) inner = visit(child) || inner
    const name = phaseOf(proc)
    if (name && !inner) {
      const where = cwdOf(root, proc.pid)
      out.push({ name: where && where !== cwd ? `${name} · ${basename(where)}` : name, startedAt: proc.startedAt })
    }
    return inner || name !== undefined
  }
  for (const child of children.get(top.pid) ?? []) visit(child)
  return out
}

/**
 * The phases of a job after one more read: those still running stay, those gone are done (they
 * lasted until the previous read, the last time they were seen), new ones start. A phase that
 * comes back is the same phase, running again.
 */
export function mergePhases(previous: Step[] | undefined, phases: Phase[], lastSeen: number): Step[] {
  const steps = (previous ?? []).map((step) => ({ ...step }))
  const active = new Set(phases.map((phase) => phase.name))
  for (const step of steps) {
    if (step.state === 'running' && !active.has(step.name)) Object.assign(step, { state: 'done', durationMs: Math.max(lastSeen - (step.startedAt ?? lastSeen), 0) })
  }
  for (const phase of phases) {
    const own = steps.find((step) => step.name === phase.name)
    if (!own) steps.push({ name: phase.name, state: 'running', startedAt: phase.startedAt })
    else if (own.state !== 'running') Object.assign(own, { state: 'running', startedAt: phase.startedAt, durationMs: undefined })
  }
  return steps
}

/** The steps of a job that ended: what still ran when it was last seen ran until then. */
export function closePhases(steps: Step[], endedAt: number): Step[] {
  return mergePhases(steps, [], endedAt)
}

/**
 * The long commands running now. `patterns` are substrings of a command line; of a script and the
 * commands it starts, only the script (the top one below the agent) is reported.
 */
export interface FindOptions {
  /** A command an agent runs becomes a job once it has run this long; quick ones never show. */
  agentMinMs?: number
  now?: number
}

export function findRunning(patterns: string[], root = '/proc', procs = readProcs(root), options: FindOptions = {}): Found[] {
  const environments = new Map<number, Record<string, string>>()
  function identityOf(proc: Proc) {
    const known = environments.get(proc.pid)
    if (known) return known
    const env = envOf(root, proc.pid, SESSION_KEYS)
    environments.set(proc.pid, env)
    return env
  }
  const wanted = (proc: Proc) => {
    if (agentOf(proc) || isWrapper(proc)) return false
    const [program = '', ...args] = proc.args
    const full = proc.args.join(' ')
    const short = [processBase(program), ...args].join(' ')
    return patterns.some((pattern) => full.includes(pattern) || short.includes(pattern))
  }
  const children = new Map<number, Proc[]>()
  for (const proc of procs.values()) children.set(proc.ppid, [...(children.get(proc.ppid) ?? []), proc])

  const roots = new Map<number, Proc>()
  for (const proc of procs.values()) {
    if (!wanted(proc)) continue
    let top = proc
    for (let parent = procs.get(top.ppid); parent && !agentOf(parent) && !isWrapper(parent); parent = procs.get(top.ppid)) {
      if (!scriptOf(parent) && !wanted(parent)) break
      top = parent
    }
    roots.set(top.pid, top)
  }

  // A command run by another one found above it (a nested `bun run build`) is a phase of it, not a job.
  const nested = (top: Proc) => {
    for (let up = procs.get(top.ppid); up && !agentOf(up); up = procs.get(up.ppid)) if (roots.has(up.pid)) return true
    return false
  }
  const tops = [...roots.values()].filter((top) => !nested(top))
  // Any other command an agent runs for long is a job too: the shell it opened for the command is
  // the job, named by what it was asked to run, unless a known command inside it is already one.
  const now = options.now ?? Date.now()
  const minMs = options.agentMinMs ?? 20_000
  for (const proc of procs.values()) {
    const parent = procs.get(proc.ppid)
    if (!parent || now - proc.startedAt < minMs || !isWrapper(proc)) continue
    if (!agentOf(parent)) {
      // Structured Orca chats expose a session independent of the provider. Ignore nested
      // wrappers carrying it so a command and its shell children become one job.
      const id = identityOf(proc)[ORCA_SESSION]
      if (!id || isWrapper(parent)) continue
      let nestedShell = false
      for (let up = procs.get(parent.ppid); up; up = procs.get(up.ppid)) {
        if (isWrapper(up) && identityOf(up)[ORCA_SESSION] === id) {
          nestedShell = true
          break
        }
      }
      if (nestedShell) continue
    }
    if (isWait(commandOf(proc, root)) || tops.some((top) => runsUnder(top.pid, proc.pid, procs))) continue
    tops.push(proc)
  }
  return tops.map((top) => {
    let agent: Proc | undefined
    for (let up = procs.get(top.ppid); up && !agent; up = procs.get(up.ppid)) if (agentOf(up)) agent = up
    let leaf = top
    for (let next = newest(children.get(leaf.pid)); next; next = newest(children.get(leaf.pid))) leaf = next
    const cwd = cwdOf(root, top.pid)
    // The shell the agent opened for the command: the job itself, or the one it runs below.
    let shell: Proc | undefined = top
    if (agent) {
      while (shell && !(isWrapper(shell) && procs.get(shell.ppid) === agent)) shell = procs.get(shell.ppid)
    } else {
      const id = identityOf(top)[ORCA_SESSION]
      if (!id) shell = undefined
      else {
        for (let up = top; up && identityOf(up)[ORCA_SESSION] === id; ) {
          if (isWrapper(up)) shell = up
          const parent = procs.get(up.ppid)
          if (!parent) break
          up = parent
        }
        if (shell && !isWrapper(shell)) shell = undefined
      }
    }
    const asked = shell ? commandOf(shell, root) : undefined
    const childIdentity = identityOf(top)
    const shellIdentity = shell ? identityOf(shell) : undefined
    const orcaSessionId = childIdentity[ORCA_SESSION] || shellIdentity?.[ORCA_SESSION]
    const provider = providerLabel(childIdentity[ORCA_PROVIDER] || shellIdentity?.[ORCA_PROVIDER])
    const session: Session = agent ? sessionOf(agent, root) : orcaSessionId
      ? { id: `orca:${orcaSessionId}`, agent: 'other', label: provider ? `${provider} · ${basename(cwd)}` : basename(cwd), provider }
      : NO_SESSION
    const sessionVar = session.agent === 'claude' || session.agent === 'codex' ? SESSION_ENV[session.agent] : undefined
    const sessionId = sessionVar
      ? childIdentity[sessionVar] || shellIdentity?.[sessionVar]
      : undefined
    return {
      pid: top.pid,
      startedAt: top.startedAt,
      command: isWrapper(top) ? commandOf(top, root) : describe(top),
      asked,
      shell: shell ? { pid: shell.pid, startedAt: shell.startedAt } : undefined,
      leaf: leaf === top ? '' : describe(leaf),
      phases: phasesOf(top, children, root, cwd),
      cwd,
      session: { ...session, sessionId, orcaSessionId },
      output: outputOf(root, top.pid)
    }
  })
}

function newest(list: Proc[] | undefined): Proc | undefined {
  return list?.reduce<Proc | undefined>((best, proc) => (!best || proc.startedAt > best.startedAt ? proc : best), undefined)
}

export function sessionOf(agent: Proc, root: string): Session {
  const kind = agentOf(agent) ?? 'other'
  const name = agentName(agent) ?? 'Agente'
  const where = basename(cwdOf(root, agent.pid))
  return { id: `${kind}:${agent.pid}`, label: where ? `${name} · ${where}` : name, agent: kind, ...(kind === 'other' ? { provider: name } : {}) }
}

/** Whether `pid` is `ancestor` or runs below it, as a script's own pid runs below `timeout` or `nice`. */
export function runsUnder(pid: number, ancestor: number, procs: Map<number, Proc>): boolean {
  for (let proc = procs.get(pid), hops = 0; proc && hops < 64; proc = procs.get(proc.ppid), hops++) {
    if (proc.pid === ancestor) return true
  }
  return false
}

/** Whether the process a `meta.json` names still runs (and is not a reused pid). */
export function alive(pid: number, startedAt: number, root = '/proc'): boolean {
  if (root === 'windows://' || (root === '/proc' && process.platform === 'win32')) {
    const proc = windowsProcsForAlive().get(pid)
    return Boolean(proc && Math.abs(proc.startedAt - startedAt) < 60_000)
  }
  try {
    return Math.abs(procStats(root, pid, bootTime(root)).startedAt - startedAt) < 60_000
  } catch {
    return false
  }
}

/** The family a command's runs share: flags and numbers name one run, not the command. */
export function commandFamily(command: string): string {
  return command.replace(/\s+--?\S+/g, '').replace(/\d+/g, '').trim()
}

/** A process job as the panel lists it: no log, so no last write and no tail. */
export function jobOf(found: Found, now: number, steps: Step[] = []): Job {
  return {
    path: `proc:${found.pid}@${Math.round(found.startedAt)}`,
    kind: 'file',
    name: found.command,
    family: commandFamily(found.command),
    dir: found.cwd,
    status: 'running',
    startedAt: found.startedAt,
    modifiedAt: now,
    size: 0,
    lastLine: '',
    steps,
    session: found.session,
    source: 'process',
    pid: found.pid,
    command: found.command,
    asked: found.asked,
    shell: found.shell,
    output: found.output
  }
}

/**
 * Stops a job: SIGTERM to everything it started, deepest first, then to the job itself. Refuses a
 * pid that is gone, was reused by another process, or is an agent: the panel only ever stops what
 * it lists. Returns how many processes were signalled.
 */
export function stopTree(pid: number, startedAt: number, kill: (pid: number, signal: NodeJS.Signals) => unknown = process.kill, root = '/proc'): number {
  const procs = readProcs(root)
  const target = procs.get(pid)
  if (!target || pid <= 1 || agentOf(target) || Math.abs(target.startedAt - startedAt) > 60_000) return 0
  const order: Proc[] = []
  const visit = (proc: Proc) => {
    for (const child of procs.values()) if (child.ppid === proc.pid && !agentOf(child)) visit(child)
    order.push(proc)
  }
  visit(target)
  let signalled = 0
  for (const proc of order) {
    try {
      kill(proc.pid, 'SIGTERM')
      signalled++
    } catch {
      // Already gone.
    }
  }
  return signalled
}
