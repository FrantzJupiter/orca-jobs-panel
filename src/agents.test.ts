import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { Agents } from './agents'
import { cleanCommand, skeleton, workOf } from './command'
import { readOutput } from './jobs'
import { commandWords, namesForLocale, parseNames, titleOf } from './names'
import { describeJobs, unsettled } from './origin'
import { commandOf, findRunning, jobOf, windowsArgs, windowsCreationTime, type Proc } from './procs'
import type { Job } from './protocol'
import { statusBar, TOOLTIP_MAX } from './report'

const AT = Date.UTC(2026, 11, 21, 22, 0)
const SESSION = '7208c808-a617-4ddf-ab32-9b3b1057e058'
const at = (seconds: number) => new Date(AT + seconds * 1000).toISOString()
const use = (id: string, seconds: number, command: string, description?: string) => ({ type: 'assistant', timestamp: at(seconds), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, description } }] } })
const result = (id: string, seconds: number, content: string, is_error = false) => ({ type: 'user', timestamp: at(seconds), message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
const text = (...lines: object[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join('')

function home(): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), 'agents-'))
  const folder = join(root, '.claude', 'projects', '-repo')
  mkdirSync(folder, { recursive: true })
  return { root, path: join(folder, `${SESSION}.jsonl`) }
}

const job = (command: string, seconds: number, over: Partial<Job> = {}): Job => ({
  path: `proc:${command}`, kind: 'file', name: command, family: command, dir: '', status: 'ended', startedAt: AT + seconds * 1000, modifiedAt: AT + (seconds + 30) * 1000,
  size: 0, lastLine: '', steps: [], source: 'process', command, title: command, session: { id: 'claude:1', label: 'Claude · repo', agent: 'claude', sessionId: SESSION }, ...over
})

test('a job takes its title, conversation and result from what the agent wrote', () => {
  const { root, path } = home()
  writeFileSync(path, text({ type: 'ai-title', aiTitle: 'Botão primário' }, use('a', 0, 'cd /repo && bun run shoot', 'Capture the screens'), use('b', 60, 'bun run verify', 'Verify the build')))
  const agents = new Agents(root)
  const [shot, verify] = [job('bun run shoot', 1), job('bun run verify', 61)]
  describeJobs([shot, verify], agents, [])
  assert.deepEqual([shot.title, shot.session?.title, shot.status], ['Capture the screens', 'Botão primário', 'ended'])

  // The results arrive later, in what is appended to the same file.
  appendFileSync(path, text(result('a', 30, 'done'), result('b', 90, 'Exit code 2\nerror: missing file src/a.ts', true)))
  describeJobs([shot, verify], agents, [])
  assert.deepEqual([shot.status, shot.exitCode], ['passed', 0])
  assert.deepEqual([verify.status, verify.exitCode], ['failed', 2])
  assert.match(verify.reason ?? '', /missing file/)
  // A code alone is no reason: the panel says it in its own words.
  appendFileSync(path, text(use('c', 120, 'bun run probe', 'Probe'), result('c', 130, 'Exit code 1', true)))
  const probe = job('bun run probe', 121)
  describeJobs([probe], agents, [])
  assert.deepEqual([probe.status, probe.reason], ['failed', undefined])
})

test('Codex process jobs settle from the matching rollout result', () => {
  const { root } = home()
  const codexHome = join(root, 'codex-account')
  const folder = join(codexHome, 'sessions', '2026', '12', '21')
  mkdirSync(folder, { recursive: true })
  const rollout = join(folder, `rollout-2026-12-21T22-00-00-${SESSION}.jsonl`)
  const command = 'bun run verify'
  const session = { id: 'codex:1', label: 'Codex · repo', agent: 'codex' as const, sessionId: SESSION }
  const run = (id: string, started: number, exitCode: number, output: string) => ({
    type: 'event_msg', timestamp: at(started + 30),
    payload: { type: 'item_completed', item: {
      type: 'CommandExecution', id, command: ['/bin/bash', '-lc', `cd "/repo with spaces" && ${command}`],
      duration: { secs: 30, nanos: 0 }, status: exitCode === 0 ? 'completed' : 'failed',
      exit_code: exitCode, aggregated_output: output
    } }
  })
  writeFileSync(join(codexHome, 'session_index.jsonl'), text({ id: SESSION, thread_name: 'Verificar build' }))
  writeFileSync(rollout, text(run('previous', 0, 0, 'done')))
  const agents = new Agents(root, codexHome)
  const failed = job(command, 61, { session, shell: { pid: 10, startedAt: AT + 60_000 } })
  const passed = job(command, 0, { session: { ...session } })
  describeJobs([failed, passed], agents, [])
  assert.deepEqual([failed.session?.title, failed.status, passed.status, passed.exitCode], ['Verificar build', 'ended', 'passed', 0])
  assert.equal(unsettled(failed, failed.modifiedAt + 1_000), true)

  appendFileSync(rollout, text(run('current', 60, 2, 'error: missing file src/a.ts')))
  const wrapped = job(command, 61, { session: { ...session }, status: 'passed', exitCode: 0 })
  describeJobs([failed, wrapped], agents, [])
  assert.deepEqual([failed.status, failed.exitCode, wrapped.status, wrapped.exitCode], ['failed', 2, 'passed', 0])
  assert.match(failed.reason ?? '', /missing file/)
})

test('a command sent to the background ends with its notification, not with the first answer', () => {
  const { root, path } = home()
  writeFileSync(path, text(use('a', 0, 'bun run build', 'Build it'), result('a', 1, 'Command running in background with ID: b1. Output is being written to: /tmp/x')))
  const agents = new Agents(root)
  const build = job('bun run build', 0)
  describeJobs([build], agents, [])
  assert.equal(build.status, 'ended')
  appendFileSync(path, text({ type: 'queue-operation', content: '<task-notification>\n<tool-use-id>a</tool-use-id>\n<status>failed</status>\n<summary>Background command "Build it" failed with exit code 3</summary>\n</task-notification>' }))
  describeJobs([build], agents, [])
  assert.deepEqual([build.status, build.exitCode], ['failed', 3])
})

test('of two runs of one command each job takes its own; a naming rule of the user wins over the agent', () => {
  const { root, path } = home()
  writeFileSync(path, text(use('a', 0, 'bun run verify', 'First'), use('b', 100, 'bun run verify', 'Second')))
  const [first, second, named] = [job('bun run verify', 1), job('bun run verify', 101), job('bun run verify', 101)]
  describeJobs([first, second], new Agents(root), [])
  assert.deepEqual([first.title, second.title], ['First', 'Second'])
  named.title = 'Conferência'
  describeJobs([named], new Agents(root), parseNames('run verify = Conferência'))
  assert.equal(named.title, 'Conferência')
})

test('a command a subagent ran says which one', () => {
  const { root, path } = home()
  writeFileSync(path, text({ type: 'ai-title', aiTitle: 'Conversa' }))
  const helpers = join(path.replace('.jsonl', ''), 'subagents')
  mkdirSync(helpers, { recursive: true })
  writeFileSync(join(helpers, 'agent-1.jsonl'), text(use('a', 0, 'bun run audit', 'Audit the masters')))
  writeFileSync(join(helpers, 'agent-1.meta.json'), JSON.stringify({ agentType: 'app-runner' }))
  const audit = job('bun run audit', 1)
  describeJobs([audit], new Agents(root), [])
  assert.deepEqual([audit.title, audit.helper, audit.session?.title], ['Audit the masters', 'app-runner', 'Conversa'])
})

test('without a transcript the job keeps its own name', () => {
  const alone = job('bun run verify', 1)
  describeJobs([alone], new Agents(mkdtempSync(join(tmpdir(), 'none-'))), [])
  assert.deepEqual([alone.title, alone.status], ['bun run verify', 'ended'])
})

test('a lookup that finds nothing is not a failure, and an exit code beats what the output seems to say', () => {
  const dir = mkdtempSync(join(tmpdir(), 'out-'))
  const output = join(dir, 'a.output')
  writeFileSync(output, '✗ tracker 2m23s\nFAILED once, retried\n[exited with code 0]\n')
  assert.equal(readOutput(job('app up', 0, { output })).status, 'passed')
  writeFileSync(output, '\n[exited with code 1]\n')
  assert.equal(readOutput(job('grep -r x src', 0, { output })).status, 'ended')
  assert.equal(readOutput(job('bun run build', 0, { output })).status, 'failed')
})

test('a command that just ended waits for its result before it is told', () => {
  const now = AT + 60_000
  assert.equal(unsettled(job('x', 0, { modifiedAt: now - 1_000 }), now), true)
  assert.equal(unsettled(job('x', 0, { modifiedAt: now - 60_000 }), now), false)
  assert.equal(unsettled(job('x', 0, { modifiedAt: now, exitCode: 0 }), now), false)
})

test('a script that only imports Playwright is not a test run, and the kind is read from what runs', () => {
  const script = `cat > a.mjs <<'EOF'\nimport { chromium } from "/x/node_modules/playwright/index.mjs"\nEOF\nnode a.mjs`
  const command = cleanCommand(script)
  assert.equal(command, 'cat > a.mjs <<EOF; node a.mjs')
  const executable = '"/repo with spaces/bin/verify" --quick'
  assert.equal(commandWords(executable), 'verify --quick')
  assert.equal(commandWords('/repo with spaces/tools/verify.sh --quick', '/repo with spaces'), 'tools/verify.sh --quick')
  assert.notEqual(titleOf({ name: command, family: command, command, source: 'process' }, namesForLocale('', 'pt-BR')), 'Testes e2e (Playwright)')
  assert.equal(skeleton(`node -e "import playwright" 'lint'`), 'node -e  lint')
  assert.deepEqual(
    ['bunx playwright test a.spec.ts', 'cargo build --release', 'bun run lint', 'bun install', 'bunx vite --port 5183', 'sleep 45; curl x', 'grep -r a src', 'git fetch', 'node a.mjs'].map(workOf),
    ['test', 'build', 'check', 'install', 'server', 'wait', 'lookup', 'git', 'command']
  )
})

test('the session and the command come from the environment of the shell, when the line only evaluates it', () => {
  const root = mkdtempSync(join(tmpdir(), 'proc-'))
  writeFileSync(join(root, 'stat'), 'btime 1000\n')
  const proc = (pid: number, ppid: number, args: string[], env: string[] = []) => {
    const dir = join(root, String(pid))
    mkdirSync(dir)
    writeFileSync(join(dir, 'stat'), `${pid} (x) S ${ppid} ${'0 '.repeat(17)}100 0`)
    writeFileSync(join(dir, 'cmdline'), args.join('\0'))
    writeFileSync(join(dir, 'environ'), env.join('\0'))
    symlinkSync(tmpdir(), join(dir, 'cwd'))
  }
  proc(10, 1, ['claude'])
  proc(11, 10, ['/bin/bash', '-c', 'eval "${__CLAUDE_CC_COMMAND_TEXT?}"'], ['SECRET=x', `CLAUDE_CODE_SESSION_ID=${SESSION}`, '__CLAUDE_CC_COMMAND_TEXT=cd /repo && bun run verify'])
  const [found] = findRunning(['no-such'], root, undefined, { agentMinMs: 0, now: 2_000_000 })
  assert.deepEqual([found?.command, found?.asked, found?.session.sessionId], ['bun run verify', 'bun run verify', SESSION])
  assert.ok(found && !JSON.stringify(jobOf(found, 0)).includes('SECRET'))
  proc(20, 1, ['codex'])
  proc(21, 20, ['/bin/bash', '-lc', 'cd /repo && bun run build'], ['CLAUDE_CODE_SESSION_ID=parent-claude', `CODEX_THREAD_ID=${SESSION}`])
  proc(22, 21, ['bun', 'run', 'build'])
  const codex = findRunning(['bun run build'], root, undefined, { now: 2_000_000 }).find((found) => found.pid === 22)
  assert.deepEqual([codex?.command, codex?.session.agent, codex?.session.sessionId], ['bun run build', 'codex', SESSION])
})

test('structured Orca sessions pick up jobs from an unknown provider without duplicates', () => {
  const root = mkdtempSync(join(tmpdir(), 'proc-orca-'))
  const input = new Map([
    [10, { pid: 10, ppid: 1, startedAt: 0, args: ['fictional-agent'] }],
    [11, { pid: 11, ppid: 10, startedAt: 0, args: ['bash', '-lc', 'make verify'] }],
    [12, { pid: 12, ppid: 11, startedAt: 0, args: ['bash', '-lc', 'compile'] }],
    [20, { pid: 20, ppid: 1, startedAt: 0, args: ['bash', '-lc', 'git status'] }]
  ])
  const identity = ['ORCA_AGENT_SESSION_ID=structured-1', 'ORCA_SHARED_TOOL_PROCESS_PROVIDER=fictional']
  for (const pid of [10, 11, 12, 20]) {
    const dir = join(root, String(pid))
    mkdirSync(dir)
    writeFileSync(join(dir, 'environ'), pid === 20 ? '' : identity.join('\0'))
    symlinkSync('/work/repo', join(dir, 'cwd'))
  }
  const jobs = findRunning([], root, input, { agentMinMs: 20_000, now: 30_000 })
  assert.deepEqual(jobs.map(({ session, command }) => [session.orcaSessionId, session.provider, command]), [
    ['structured-1', 'Fictional', 'make verify']
  ])
})

test('the status bar tooltip never passes what Orca accepts', () => {
  const many = Array.from({ length: 12 }, (_, i) => job(`command number ${i} with a long name`, 0, { status: 'running' }))
  assert.ok((statusBar(many, AT + 60_000).tooltip?.length ?? 0) <= TOOLTIP_MAX)
})

test('a shell line that ends another way still tells its command', () => {
  const line = `source /h/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval 'bun run verify & sleep 1' && echo done`
  assert.equal(commandOf({ pid: 1, ppid: 0, startedAt: 0, args: ['/bin/bash', '-c', line] }), 'bun run verify & sleep 1')
})

test('Windows command lines preserve quotes and attribute PowerShell children to an agent', () => {
  const time = Date.now()
  assert.equal(windowsCreationTime('/Date(1798693489962)/'), 1798693489962)
  assert.equal(windowsCreationTime('not a date'), undefined)
  assert.deepEqual(windowsArgs('"C:\\Program Files\\PowerShell\\pwsh.exe" -NoProfile -Command "bun run build --cwd \\\"C:\\work tree\\\""'), [
    'C:\\Program Files\\PowerShell\\pwsh.exe', '-NoProfile', '-Command', 'bun run build --cwd "C:\\work tree"'
  ])
  const procs = new Map<number, Proc>([
    [10, { pid: 10, ppid: 1, startedAt: time - 60_000, args: ['C:\\Program Files\\nodejs\\node.exe', 'C:\\tools\\claude.exe'] }],
    [11, { pid: 11, ppid: 10, startedAt: time - 50_000, args: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'bun run build --cwd "C:\\work tree"'] }],
    [12, { pid: 12, ppid: 11, startedAt: time - 45_000, args: ['C:\\Program Files\\nodejs\\bun.exe', 'run', 'build'] }]
  ])
  const found = findRunning(['bun run build'], '/missing', procs, { now: time, agentMinMs: 0 })
  assert.deepEqual(found.map(({ command, asked, session }) => [command, asked, session.agent]), [['bun run build', 'bun run build --cwd "C:\\work tree"', 'claude']])
})

test('a known command inside an agent command carries the shell, so the two end as one job', () => {
  const procs = new Map([
    [10, { pid: 10, ppid: 1, startedAt: 0, args: ['claude'] }],
    [11, { pid: 11, ppid: 10, startedAt: 1_000, args: ['bash', '-c', 'cd /repo && cargo build; echo ok'] }],
    [12, { pid: 12, ppid: 11, startedAt: 2_000, args: ['cargo', 'build'] }]
  ])
  const found = findRunning(['cargo build'], '/nowhere', procs, { agentMinMs: 0, now: 100_000 })
  assert.deepEqual(found.map((one) => [one.pid, one.command, one.asked, one.shell?.pid]), [[12, 'cargo build', 'cargo build; echo ok', 11]])
})
