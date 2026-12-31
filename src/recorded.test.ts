import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { Agents } from './agents'
import { commandOf, findRunning, type Proc } from './procs'
import { listJobs, runKey } from './jobs'
import type { Job } from './protocol'
import { recordedJobs } from './recorded'
import * as main from './worker'

const now = Date.now()
const SEC = 1_000
const iso = (ago: number) => new Date(now - ago).toISOString()
const said = (id: string, command: string, ago: number, description = '') => JSON.stringify({
  type: 'assistant', timestamp: iso(ago), cwd: '/work/shop', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, description } }] }
})
const result = (id: string, text: string, ago: number, is_error = false) => JSON.stringify({
  type: 'user', timestamp: iso(ago), cwd: '/work/shop', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error }] }
})

/** A home where Claude has one conversation, open or not, and Codex another. */
function home(open: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'new-user-'))
  const project = join(root, '.claude', 'projects', '-work-shop')
  mkdirSync(join(project, 's1', 'subagents'), { recursive: true })
  writeFileSync(join(project, 's1.jsonl'), [
    JSON.stringify({ type: 'ai-title', aiTitle: 'Cart totals' }),
    said('t1', 'npm test', 600 * SEC, 'Run the unit tests'), result('t1', 'Exit code 1\n1 failed', 540 * SEC, true),
    said('t2', 'ls', 500 * SEC), result('t2', 'src', 499 * SEC),
    said('t3', 'npm run build', 300 * SEC, 'Build the shop'),
    result('t3', 'Command running in background with ID: b1. Output is being written to: /tmp/x/tasks/b1.output. You will be told.', 299 * SEC)
  ].join('\n') + '\n')
  writeFileSync(join(project, 's1', 'subagents', 'agent-a.jsonl'), [said('h1', 'npm run lint', 200 * SEC, 'Lint'), result('h1', 'ok', 150 * SEC)].join('\n') + '\n')
  writeFileSync(join(project, 's1', 'subagents', 'agent-a.meta.json'), JSON.stringify({ agentType: 'Explore' }))
  if (open) {
    mkdirSync(join(root, '.claude', 'sessions'))
    writeFileSync(join(root, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's1', startedAt: now - 900 * SEC }))
  }
  const codex = join(root, '.codex', 'sessions', '2026', '12', '29')
  mkdirSync(codex, { recursive: true })
  writeFileSync(join(codex, 'rollout-2026-12-29T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000.jsonl'), JSON.stringify({
    timestamp: iso(60 * SEC), type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: ['/bin/zsh', '-lc', 'pytest -q'], cwd: '/work/api', duration: { secs: 45, nanos: 0 }, exit_code: 0, status: 'completed', aggregated_output: '12 passed' } }
  }) + '\n')
  return root
}

test('without /proc, the commands of Claude and Codex are read from what they wrote', async () => {
  const jobs = await recordedJobs(new Agents(home(true)), { now, minMs: 20 * SEC, running: true })
  assert.deepEqual(jobs.map((job) => [job.command, job.status, job.session?.label, job.helper, job.output]), [
    ['npm run build', 'running', 'Claude · shop', undefined, '/tmp/x/tasks/b1.output'],
    ['pytest -q', 'ended', 'Codex · api', undefined, undefined],
    ['npm run lint', 'ended', 'Claude · shop', 'Explore', undefined],
    ['npm test', 'ended', 'Claude · shop', undefined, undefined]
  ])
  // A conversation that closed leaves commands without an end: they are not running.
  const closed = await recordedJobs(new Agents(home(false)), { now, minMs: 20 * SEC, running: true })
  assert.ok(closed.every((job) => job.status === 'ended'))
})

test('a background command the agent stopped is not running', async () => {
  const root = home(true)
  const transcript = join(root, '.claude', 'projects', '-work-shop', 's1.jsonl')
  const stop = (id: string, task: string, ago: number) => JSON.stringify({
    type: 'assistant', timestamp: iso(ago), message: { content: [{ type: 'tool_use', id, name: 'TaskStop', input: { task_id: task } }] }
  })
  const build = async () => (await recordedJobs(new Agents(root), { now, minMs: 20 * SEC, running: true })).find((job) => job.command === 'npm run build')
  appendFileSync(transcript, [stop('k0', 'b1', 100 * SEC), result('k0', 'No permission', 99 * SEC, true)].join('\n') + '\n')
  assert.equal((await build())?.status, 'running')
  appendFileSync(transcript, [stop('k1', 'b1', 60 * SEC), result('k1', '{"message":"Successfully stopped task: b1"}', 59 * SEC)].join('\n') + '\n')
  const stopped = await build()
  assert.deepEqual([stopped?.status, stopped?.modifiedAt], ['ended', now - 59 * SEC])
})

test('output that only quotes the background notice does not leave a command running', async () => {
  const root = home(true)
  appendFileSync(join(root, '.claude', 'projects', '-work-shop', 's1.jsonl'),
    [said('q1', 'cat agents.ts', 90 * SEC), result('q1', 'const BACKGROUND = /running in background with ID/', 30 * SEC)].join('\n') + '\n')
  const jobs = await recordedJobs(new Agents(root), { now, minMs: 20 * SEC, running: true })
  assert.equal(jobs.find((job) => job.command === 'cat agents.ts')?.status, 'ended')
})

test('a command from before the conversation was resumed is not running', async () => {
  const root = home(true)
  writeFileSync(join(root, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's1', startedAt: now - 100 * SEC }))
  const jobs = await recordedJobs(new Agents(root), { now, minMs: 20 * SEC, running: true })
  assert.deepEqual(jobs.filter((job) => job.status === 'running'), [])
})

test('the first time the panel opens it already shows what the agents ran today', async () => {
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const before = process.env[key]
  process.env[key] = home(false)
  const settings = { watch: 'no-such-command-xyz' }
  try {
    const worker = await mountWorker(main, { host: mockHost({ settings }) })
    try {
      const { jobs } = await worker.request('jobs.list')
      const own = jobs.filter((job) => job.path.startsWith('proc:c'))
      assert.deepEqual(own.map((job) => [job.title, job.status, job.session?.title]), [
        ['Pytest -q', 'passed', undefined], ['Lint', 'passed', 'Cart totals'], ['Run the unit tests', 'failed', 'Cart totals']
      ])
      assert.match((await worker.request('jobs.tail', { path: own[2]?.path ?? '', lines: 5 })).text, /1 failed/)
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (before === undefined) delete process.env[key]
    else process.env[key] = before
  }
})

test('commands of any agent Orca runs are found, however it calls its shell', () => {
  const proc = (pid: number, ppid: number, args: string[]): [number, Proc] => [pid, { pid, ppid, args, startedAt: now - 60 * SEC }]
  const procs = new Map([
    proc(1, 0, ['init']),
    proc(10, 1, ['/usr/bin/node', '--max-old-space-size=8192', '/usr/local/bin/gemini']), proc(11, 10, ['bash', '-c', 'make all']),
    proc(20, 1, ['/opt/bin/opencode']), proc(21, 20, ['/usr/bin/fish', '-l', '-c', 'mix test']),
    proc(30, 1, ['/usr/bin/python3', '/home/me/.local/bin/aider']), proc(31, 30, ['/bin/sh', '-o', 'pipefail', '-c', 'rake spec']),
    proc(40, 1, ['grep', 'pi']), proc(41, 40, ['bash', '-c', 'rake other'])
  ])
  const found = findRunning([], '/no-proc', procs, { now }).map((job) => [job.command, job.session.agent, job.session.provider])
  assert.deepEqual(found, [['make all', 'other', 'Gemini'], ['mix test', 'other', 'OpenCode'], ['rake spec', 'other', 'Aider']])
  assert.equal(commandOf({ pid: 1, ppid: 0, startedAt: 0, args: ['zsh', '-i', '-l', '-c', 'npm test'] }), 'npm test')
})

test('the list hides a running job only when there is no process to stop', () => {
  const running = (path: string, pid?: number): Job => ({
    kind: 'file', source: 'process', path, pid, name: path, family: path, dir: '', status: 'running',
    startedAt: now - 60 * SEC, modifiedAt: now, size: 0, lastLine: '', steps: []
  })
  const extra = [running('proc:orphan'), running('proc:alive', 42)]
  const hidden = new Set(extra.map((job) => runKey(job)))
  assert.deepEqual(listJobs([], { limit: 10, now, extra, hidden }).map((job) => job.path), ['proc:alive'])
})
