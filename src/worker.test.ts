import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { about, duration, when } from './format'
import { markQueued, queueOf } from './queued'
import { countsIn, countTests, estimate, inModelOrder, lastMeaningful, reasonOf, expandDirs, familyOf, ignoreMatcher, listJobs, median, statusOf, stepName, tallyOf } from './jobs'
import { runCleanup } from './cleanup'
import { isWait, mainCommand, workOf } from './command'
import { closePhases, commandOf, findRunning, mergePhases, readProcs, stopTree } from './procs'
import type { Job } from './protocol'
import * as main from './worker'
import { finishedNow, notice, statusBar } from './report'
import { commandWords } from './names'

const MIN = 60_000
const old = Date.now() - 10 * MIN

// No test reads the conversations of whoever runs them.
process.env.HOME = mkdtempSync(join(tmpdir(), 'home-'))
delete process.env.CODEX_HOME

function touch(path: string, at: number): void {
  utimesSync(path, at / 1000, at / 1000)
}

test('reads the status of a log from its end marker and its last write', () => {
  assert.equal(statusOf('ok 1s lint\nbuild=0\n', old, Date.now()), 'passed')
  assert.equal(statusOf('ok 1s lint\nci=1\n', old, Date.now()), 'failed')
  assert.equal(statusOf('FALHOU   442s  bun test\nCI local: 1 comando(s) falharam\n', old, Date.now()), 'failed')
  assert.equal(statusOf('CI local: tudo passou em 839399d09b.\n', old, Date.now()), 'passed')
  assert.equal(statusOf('CI_EXIT=0\n', old, Date.now()), 'passed')
  assert.equal(statusOf('ENSAIO resultado: 0 etapa(s) falharam\n', old, Date.now()), 'passed')
  assert.equal(statusOf('Compiling x\n', Date.now(), Date.now()), 'running')
  assert.equal(statusOf('Compiling x\n', old, Date.now()), 'idle')
})

test('lists the logs of the watched folders, skips ignored names and tails only those', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'))
  writeFileSync(join(dir, 'ci.log'), 'ok        85s  bun run lint\n\x1b[32mFAIL     3s  bun run test\x1b[0m\n')
  touch(join(dir, 'ci.log'), old)
  writeFileSync(join(dir, 'desktop.log'), 'Gtk-WARNING\n')
  writeFileSync(join(dir, 'notes.md'), 'not a log')
  const worker = await mountWorker(main, { host: mockHost({ settings: { dirs: dir, ignore: 'desktop.log', limit: 10, watch: 'no-such-command-xyz', agentSeconds: 0 } }) })

  const { jobs } = await worker.request('jobs.list')
  assert.deepEqual(
    jobs.map((job) => job.name),
    ['ci.log']
  )
  assert.equal(jobs[0]?.status, 'failed')
  assert.deepEqual(
    jobs[0]?.steps.map((step) => [step.name, step.state, step.durationMs]),
    [
      ['bun run lint', 'done', 85_000],
      ['bun run test', 'failed', 3_000]
    ]
  )

  const { text } = await worker.request('jobs.tail', { path: join(dir, 'ci.log'), lines: 1 })
  assert.equal(text.trim(), 'FAIL     3s  bun run test')
  await assert.rejects(worker.request('jobs.tail', { path: '/etc/passwd', lines: 5 }))
  await worker.deactivate()
})

test('clearing the entire history hides jobs beyond the display limit and can be undone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-clear-'))
  for (let index = 0; index < 6; index++) {
    const path = join(dir, `finished-${index}.log`)
    writeFileSync(path, 'CI_EXIT=0\n')
    touch(path, old + index * 1000)
  }
  const running = join(dir, 'running.log')
  writeFileSync(running, 'Compiling\n')
  const host = mockHost({ settings: { dirs: dir, limit: 1, watch: 'no-such-command-xyz', agentSeconds: 0 } })
  const worker = await mountWorker(main, { host })
  try {
    const before = await worker.request('jobs.list')
    assert.deepEqual(before.jobs.map((job) => job.name), ['running.log'])
    assert.equal(before.finishedCount, 6)
    assert.deepEqual(await worker.request('jobs.dismissAll'), { hidden: 6 })
    const after = await worker.request('jobs.list')
    assert.deepEqual(after.jobs.map((job) => job.name), ['running.log'])
    assert.equal(after.finishedCount, 0)
    assert.deepEqual(await worker.request('jobs.dismissAll'), { hidden: 0 })
    assert.deepEqual(await worker.request('jobs.restoreAll'), { restored: true })
    assert.equal((await worker.request('jobs.list')).finishedCount, 6)
  } finally {
    await worker.deactivate()
  }
})

test('history queries span older pages, narrow to a chosen conversation and respect clearing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-history-'))
  const alpha = { id: 'codex:1', agent: 'codex', label: 'Codex · Loja', sessionId: 'alpha', orcaSessionId: 'orca-alpha' }
  const beta = { id: 'claude:2', agent: 'claude', label: 'Claude · Loja', orcaSessionId: 'orca-beta' }
  const logs = [
    { name: 'recent', age: 1, command: 'npm run compile', session: alpha, code: 0 },
    { name: 'other', age: 2, command: 'npm run revisão', session: beta, code: 1 },
    { name: 'older', age: 3, command: 'npm run revisão', session: { ...alpha, orcaSessionId: undefined }, code: 1 },
    { name: 'oldest', age: 4, command: 'npm run revisão', session: alpha, code: 0 }
  ]
  for (const { name, age, command, session, code } of logs) {
    const path = join(dir, `${name}.log`)
    writeFileSync(path, `CI_EXIT=${code}\n`)
    writeFileSync(`${path}.meta.json`, JSON.stringify({ command, session, exitCode: code }))
    touch(path, old - age * MIN)
  }
  const worker = await mountWorker(main, { host: mockHost({ settings: { dirs: dir, limit: 1, watch: 'no-such-command-xyz', agentSeconds: 0 } }) })
  try {
    assert.equal((await worker.request('jobs.list')).jobs[0]?.name, 'recent.log')
    const filter = { text: 'REVISAO', page: 0, status: 'failed' as const }
    const all = await worker.request('jobs.history', filter)
    assert.deepEqual([all.matches, all.pages, all.jobs[0]?.name], [2, 2, 'other.log'])
    const later = await worker.request('jobs.history', { ...filter, page: 1 })
    assert.equal(later.jobs[0]?.name, 'older.log')
    const chooser = await worker.request('jobs.history', { ...filter, conversation: null })
    assert.deepEqual(chooser.conversations?.options.map(({ value }) => value), ['orca-alpha', 'orca-beta'])
    assert.equal(chooser.conversations?.selected, undefined)
    assert.equal(chooser.matches, 0)
    const scoped = await worker.request('jobs.history', { ...filter, conversation: 'orca-alpha' })
    assert.deepEqual([scoped.matches, scoped.jobs[0]?.name, scoped.jobs[0]?.session?.orcaSessionId], [1, 'older.log', 'orca-alpha'])
    assert.equal(scoped.finishedCount, 4)
    assert.match((await worker.request('jobs.tail', { path: scoped.jobs[0]?.path ?? '', lines: 3 })).text, /CI_EXIT=1/)
    await worker.request('jobs.dismissAll')
    assert.equal((await worker.request('jobs.history', filter)).matches, 0)
    await worker.request('jobs.restoreAll')
    assert.equal((await worker.request('jobs.history', filter)).matches, 2)
  } finally {
    await worker.deactivate()
  }
})

test('the panel language updates built-in job names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-locale-'))
  writeFileSync(join(dir, 'ci-local.log'), 'Compiling\n')
  const worker = await mountWorker(main, { host: mockHost({ settings: { dirs: dir, limit: 10, agentSeconds: 0 } }) })
  try {
    await worker.request('jobs.locale', { locale: 'pt' })
    assert.equal((await worker.request('jobs.list')).jobs.find((job) => job.name === 'ci-local.log')?.title, 'CI local (lint, tipos e testes)')
    await worker.request('jobs.locale', { locale: 'en' })
    assert.equal((await worker.request('jobs.list')).jobs.find((job) => job.name === 'ci-local.log')?.title, 'Local CI (lint, types and tests)')
  } finally {
    await worker.deactivate()
  }
})

/** A ci-local run folder: the plan, a summary of the steps that ended, and one log per step. */
function run(root: string, name: string, at: number, ended: Array<[string, number]>, end?: string): string {
  const dir = join(root, name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'steps.txt'), 'bun run build\nbun run lint\nbun run test -- --parallel\n')
  const summary = ended.map(([step, seconds]) => `ok      ${String(seconds).padStart(4)}s  ${step}`)
  writeFileSync(join(dir, 'summary.log'), [...summary, ...(end ? [end] : [])].join('\n') + '\n')
  writeFileSync(join(dir, 'bun_run_build_.log'), 'built\n')
  for (const file of ['steps.txt', 'summary.log', 'bun_run_build_.log']) touch(join(dir, file), at)
  return dir
}

test('reads a run folder as one job and estimates the time left from earlier runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'runs-'))
  const now = Date.now()
  run(root, 'ci-local-2026-12-07-1000', now - 60 * MIN, [['bun run build', 60], ['bun run lint', 30], ['bun run test -- --parallel', 300]], 'CI local: tudo passou em abc.')
  run(root, 'ci-local-2026-12-08-1000', now - 30 * MIN, [['bun run build', 80], ['bun run lint', 40], ['bun run test -- --parallel', 400]], 'CI local: tudo passou em def.')
  const live = run(root, 'ci-local-2026-12-08-1100', now - MIN, [['bun run build', 70]])

  const jobs = listJobs([root], { limit: 10, now })
  assert.equal(jobs.length, 3)
  const current = jobs.find((job) => job.path === live) as Job
  assert.equal(current.kind, 'run')
  assert.equal(current.family, 'ci-local')
  assert.equal(current.status, 'running')
  assert.deepEqual(
    current.steps.map((step) => [step.name, step.state, step.expectedMs]),
    [
      ['bun run build', 'done', 70_000],
      ['bun run lint', 'running', 35_000],
      ['bun run test', 'pending', 350_000]
    ]
  )
  // The lint step started with the newest step log, a minute ago: it is past its 35 s.
  assert.equal(current.estimate?.remainingMs, 350_000)
  assert.equal(current.estimate?.overdue, false)
  assert.ok((current.estimate?.progress ?? 0) > 0 && (current.estimate?.progress ?? 1) < 1)
  const finished = jobs.filter((job) => job.path !== live)
  assert.deepEqual(
    finished.map((job) => job.status),
    ['passed', 'passed']
  )
})

test('takes a console log that names a run folder as that run, not as another job', () => {
  const root = mkdtempSync(join(tmpdir(), 'console-'))
  const dir = join(root, 'ci-local-2026-12-08-1641')
  mkdirSync(dir)
  writeFileSync(join(dir, 'bun_run_lint_.log'), 'ok\n')
  writeFileSync(join(root, 'ci-local.log'), `Logs: ${dir}\nok   67s  bun run lint\nFALHOU   442s  bun test\nCI local: 1 comando(s) falharam; não faça push.\n`)
  for (const path of [join(dir, 'bun_run_lint_.log'), join(root, 'ci-local.log'), dir]) touch(path, old)

  const jobs = listJobs([root], { limit: 10 })
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.path, dir)
  assert.equal(jobs[0]?.status, 'failed')
  assert.deepEqual(
    jobs[0]?.steps.map((step) => step.state),
    ['done', 'failed']
  )
})

test('estimates a single log from the durations the worker kept', () => {
  const now = Date.now()
  const job: Job = {
    path: '/logs/build-head.log', kind: 'file', name: 'build-head.log', family: 'build-head', dir: '/logs',
    status: 'running', startedAt: now - 3 * MIN, modifiedAt: now, size: 1, lastLine: '', steps: [], expectedMs: 8 * MIN
  }
  const result = estimate(job, now, 3)
  assert.equal(result?.remainingMs, 5 * MIN)
  assert.equal(result?.endsAt, now + 5 * MIN)
  assert.equal(estimate({ ...job, expectedMs: 2 * MIN }, now, 3)?.overdue, true)
  assert.equal(estimate({ ...job, expectedMs: undefined }, now, 0), undefined)
})

test('groups runs of one command into a family', () => {
  assert.equal(familyOf('ci-local.log'), 'ci-local')
  assert.equal(familyOf('ci-local-0712.log'), 'ci-local')
  assert.equal(familyOf('ci-local-2026-12-08-170321'), 'ci-local')
  assert.equal(familyOf('cloud-rehearsal-f651da61aa.log'), 'cloud-rehearsal')
  assert.equal(stepName('bun tools/dev/unit-tests/src/run.ts all -- --parallel --timeout 60000'), 'bun tools/dev/unit-tests/src/run.ts all')
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([1, 2, 3, 4]), 3)
  const ignore = ignoreMatcher('desktop.log\n*.stderr.log\n# comment')
  assert.ok(ignore('desktop.log') && ignore('a.stderr.log') && !ignore('build.log'))
})

test('writes durations the way the panel shows them', () => {
  assert.equal(duration(45_000), '45 s')
  assert.equal(duration(192_000), '3 min 12 s')
  assert.equal(duration(14 * MIN + 20_000), '14 min')
  assert.equal(duration(65 * MIN), '1 h 05 min')
  assert.equal(about(31_000), '~40 s')
  assert.equal(about(130_000), '~2 min 30 s')
  assert.equal(about(7 * MIN + 1), '~8 min')
  const now = new Date(2026, 11, 8, 17, 30).getTime()
  assert.equal(when(new Date(2026, 11, 8, 17, 3).getTime(), now), 'hoje 17:03')
  assert.equal(when(new Date(2026, 11, 7, 9, 5).getTime(), now), 'ontem 09:05')
  assert.equal(when(new Date(2026, 11, 4, 9, 5).getTime(), now), '04/12 09:05')
})

test('a meta.json gives a job its session and its exit code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-meta-'))
  const session = { id: 'claude:1', label: 'Claude · core', agent: 'claude' }
  writeFileSync(join(dir, 'build-2026-12-09-1200.log'), 'Compiling x\n')
  writeFileSync(join(dir, 'build-2026-12-09-1200.log.meta.json'), JSON.stringify({ session, command: 'cargo build', pid: 1, startedAt: Date.now(), exitCode: 2 }))
  const [job] = listJobs([dir], { limit: 5 })
  assert.equal(job?.status, 'failed')
  assert.equal(job?.exitCode, 2)
  assert.equal(job?.session?.label, 'Claude · core')
})

test('finds a long command in a fake /proc, under the script and the agent that started it', () => {
  const root = mkdtempSync(join(tmpdir(), 'proc-'))
  const proc = (pid: number, ppid: number, args: string[], cwd: string) => {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (x y) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5000 0`)
    writeFileSync(join(root, String(pid), 'cmdline'), `${args.join('\0')}\0`)
    symlinkSync(cwd, join(root, String(pid), 'cwd'))
  }
  writeFileSync(join(root, 'stat'), 'btime 1000\n')
  proc(10, 1, ['/home/me/.local/bin/claude', '--verbose'], '/work/core')
  proc(11, 10, ['/bin/bash', '-c', 'source snap; bash tools/build-desktop.sh'], '/work/app')
  proc(12, 11, ['bash', 'tools/build-desktop.sh'], '/work/app')
  proc(13, 12, ['bun', 'run', 'tauri', 'build', '--no-bundle'], '/work/app')
  proc(14, 13, ['rustc', '--crate-name', 'x'], '/work/app')
  const found = findRunning(['tauri build', 'build-desktop'], root)
  assert.equal(found.length, 1)
  assert.equal(found[0]?.pid, 12)
  assert.equal(found[0]?.command, 'tools/build-desktop.sh')
  assert.equal(found[0]?.leaf, 'rustc --crate-name x')
  assert.equal(found[0]?.session.label, 'Claude · core')
  assert.equal(found[0]?.startedAt, 1000 * 1000 + 50 * 1000)
})

test('a build that runs scripts inside scripts is one job, its innermost scripts are the phases', () => {
  const root = mkdtempSync(join(tmpdir(), 'proc-'))
  const proc = (pid: number, ppid: number, args: string[], cwd: string) => {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (x y) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5000 0`)
    writeFileSync(join(root, String(pid), 'cmdline'), `${args.join('\0')}\0`)
    symlinkSync(cwd, join(root, String(pid), 'cwd'))
  }
  writeFileSync(join(root, 'stat'), 'btime 1000\n')
  proc(10, 1, ['/home/me/.local/bin/claude'], '/work/core')
  proc(12, 10, ['bash', 'tools/build-desktop.sh'], '/work/app')
  proc(13, 12, ['bun', 'run', 'tauri', 'build'], '/work/app')
  proc(14, 13, ['sh', '-c', 'bun run build'], '/work/app')
  proc(15, 14, ['bun', 'run', 'build'], '/work/app')
  proc(16, 15, ['bun', 'run', 'build:packages'], '/work/app')
  proc(17, 16, ['sh', '-c', 'bun run build'], '/work/packages/core')
  proc(18, 17, ['bun', 'run', 'build'], '/work/packages/core')
  const found = findRunning(['tauri build', 'build-desktop', 'bun run build'], root)
  assert.equal(found.length, 1)
  assert.equal(found[0]?.pid, 12)
  assert.deepEqual(
    found[0]?.phases.map((phase) => phase.name),
    ['build · core']
  )
})

test('phases follow the reads: new ones run, gone ones are done, and the end closes the rest', () => {
  const first = mergePhases(undefined, [{ name: 'lint', startedAt: 1_000 }], 1_000)
  assert.deepEqual(first.map((step) => [step.name, step.state]), [['lint', 'running']])
  const second = mergePhases(first, [{ name: 'build · core', startedAt: 6_000 }], 6_000)
  assert.deepEqual(second.map((step) => [step.name, step.state, step.durationMs]), [['lint', 'done', 5_000], ['build · core', 'running', undefined]])
  const back = mergePhases(second, [{ name: 'lint', startedAt: 9_000 }], 9_000)
  assert.equal(back.find((step) => step.name === 'lint')?.state, 'running')
  const ended = closePhases(second, 11_000)
  assert.deepEqual(ended.map((step) => [step.name, step.state, step.durationMs]), [['lint', 'done', 5_000], ['build · core', 'done', 5_000]])
})

test('the estimate weighs steps by duration and carries a range and its confidence', () => {
  const now = 1_000_000
  const job = {
    startedAt: now - 60_000,
    steps: [
      { name: 'a', state: 'done', durationMs: 60_000 },
      { name: 'b', state: 'pending', expectedMs: 120_000, lowMs: 100_000, highMs: 200_000 }
    ]
  } as unknown as Job
  const result = estimate(job, now, 2)
  assert.equal(result?.remainingMs, 120_000)
  assert.equal(result?.lowMs, 100_000)
  assert.equal(result?.highMs, 200_000)
  assert.equal(result?.weak, true)
})

test('a process started through a wrapper is listed once, by its log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-dup-'))
  writeFileSync(join(dir, 'ci-local-demo-2026-12-09-1300.log'), 'passo 1\n')
  writeFileSync(join(dir, 'ci-local-demo-2026-12-09-1300.log.meta.json'), JSON.stringify({ command: 'x', pid: 4242, startedAt: Date.now() }))
  const proc = { path: 'proc:4242@1', kind: 'file', name: 'jobrun', family: 'jobrun', dir: '/', status: 'running', startedAt: 1, modifiedAt: 1, size: 0, lastLine: '', steps: [], source: 'process', pid: 4242 } as Job
  const jobs = listJobs([dir], { limit: 5, extra: [proc] })
  assert.equal(jobs.length, 1)
})

test('a cleared job leaves the list unless it runs, and keeps counting for the estimate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-clear-'))
  writeFileSync(join(dir, 'a.log'), 'build=0\n')
  touch(join(dir, 'a.log'), old)
  writeFileSync(join(dir, 'b.log'), 'Compiling\n')
  const [first] = listJobs([dir], { limit: 5 }).filter((job) => job.name === 'a.log')
  const hidden = new Set([first?.key ?? '', listJobs([dir], { limit: 5 }).find((job) => job.name === 'b.log')?.key ?? ''])
  const names = listJobs([dir], { limit: 5, hidden }).map((job) => job.name)
  assert.deepEqual(names, ['b.log'])
})

test('stopping signals the children first, and refuses a reused pid or an agent', () => {
  const root = mkdtempSync(join(tmpdir(), 'proc-stop-'))
  const proc = (pid: number, ppid: number, args: string[]) => {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (x) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5000 0`)
    writeFileSync(join(root, String(pid), 'cmdline'), `${args.join('\0')}\0`)
  }
  writeFileSync(join(root, 'stat'), 'btime 1000\n')
  proc(10, 1, ['claude'])
  proc(12, 10, ['bash', 'build.sh'])
  proc(13, 12, ['cargo', 'build'])
  proc(14, 13, ['rustc'])
  const sent: number[] = []
  const kill = (pid: number) => void sent.push(pid)
  const started = 1000 * 1000 + 50 * 1000
  assert.equal(stopTree(12, started, kill, root), 3)
  assert.deepEqual(sent, [14, 13, 12])
  assert.equal(stopTree(12, started + 10 * MIN, kill, root), 0)
  assert.equal(stopTree(10, started, kill, root), 0)
})

test('a run stopped on purpose is cancelled, not failed: the cut step is marked and the rest never ran', () => {
  const root = mkdtempSync(join(tmpdir(), 'runs-'))
  const now = Date.now()
  run(root, 'ci-local-2026-12-09-1528', now - 4 * MIN, [['bun run build', 60]], 'CI local: cancelado.')
  const [job] = listJobs([root], { limit: 5, now })
  assert.equal(job?.status, 'cancelled')
  assert.deepEqual(job?.steps.map((step) => step.state), ['done', 'cancelled', 'skipped'])
  assert.equal(statusOf('building\nexited with code 143\n', now - 5 * MIN, now), 'cancelled')
})

test('the process that writes a run folder is listed once, as the run, which keeps its pid to be stopped', () => {
  const root = mkdtempSync(join(tmpdir(), 'runs-'))
  const now = Date.now()
  run(root, 'ci-local-2026-12-09-1528', now, [['bun run build', 60]])
  const process = {
    path: 'proc:4242@1', kind: 'file' as const, name: 'bash tools/ci-local.sh', family: 'bash tools/ci-local.sh', dir: '/repo',
    status: 'running' as const, startedAt: (listJobs([root], { limit: 5, now })[0]?.startedAt ?? now) - 2_000, modifiedAt: now,
    size: 0, lastLine: '', steps: [], source: 'process' as const, pid: 4242, command: 'bash tools/ci-local.sh'
  }
  const jobs = listJobs([root], { limit: 5, now, extra: [process] })
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.kind, 'run')
  assert.equal(jobs[0]?.pid, 4242)
})

test('a run folder whose meta.json names a process below the one found is that run, whatever its name', () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'proc-'))
  writeFileSync(join(procRoot, 'stat'), 'btime 1000\n')
  for (const [pid, ppid] of [[20, 1], [21, 20]]) {
    mkdirSync(join(procRoot, String(pid)))
    writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (x y) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5000 0`)
    writeFileSync(join(procRoot, String(pid), 'cmdline'), 'bash\0')
  }
  const root = mkdtempSync(join(tmpdir(), 'runs-'))
  const now = Date.now()
  const dir = run(root, 'zz-test-failed', now, [['bun run build', 60]])
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ pid: 21, startedAt: now }))
  const process = {
    path: 'proc:20@1', kind: 'file' as const, name: 'timeout 4 tools/ci-local.sh', family: 'timeout tools/ci-local.sh', dir: '/repo',
    status: 'running' as const, startedAt: now - 60 * MIN, modifiedAt: now,
    size: 0, lastLine: '', steps: [], source: 'process' as const, pid: 20, command: 'timeout 4 tools/ci-local.sh --failed'
  }
  const jobs = listJobs([root], { limit: 5, now, extra: [process], procRoot })
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.kind, 'run')
})

test('a process whose output went to a file is read from it, and ends with what the file says', () => {
  const root = mkdtempSync(join(tmpdir(), 'out-'))
  const output = join(root, 'build-head.out')
  writeFileSync(output, 'Compiling\n    Finished `release` profile\nbuild exit 0\n')
  const now = Date.now()
  const ended = {
    path: 'proc:4243@1', kind: 'file' as const, name: 'tools/build-desktop.sh', family: 'tools/build-desktop.sh', dir: '/repo',
    status: 'ended' as const, startedAt: now - 8 * MIN, modifiedAt: now, size: 0, lastLine: '', steps: [], source: 'process' as const, pid: 4243, output
  }
  const [job] = listJobs([join(root, 'none')], { limit: 5, now, extra: [ended] })
  assert.equal(job?.status, 'passed')
  assert.equal(job?.lastLine, 'build exit 0')
})

test('dirs: relative lines are looked for in each workspace, and * matches one path segment', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs-'))
  for (const repo of ['app', 'app-wt', 'other']) mkdirSync(join(root, repo, 'tools', 'local', 'logs'), { recursive: true })
  assert.deepEqual(expandDirs('tools/local/logs', [join(root, 'app'), join(root, 'gone')]), [join(root, 'app', 'tools', 'local', 'logs')])
  assert.deepEqual(expandDirs(`${root}/app*/tools/local/logs`).sort(), [join(root, 'app', 'tools', 'local', 'logs'), join(root, 'app-wt', 'tools', 'local', 'logs')].sort())
  assert.deepEqual(expandDirs(`${root}/missing`), [])
})

test('dirs: a folder two workspaces reach, one through a symlink, is watched once', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirs-'))
  mkdirSync(join(root, 'app', 'tools', 'local', 'logs'), { recursive: true })
  mkdirSync(join(root, 'app-wt', 'tools'), { recursive: true })
  symlinkSync(join(root, 'app', 'tools', 'local'), join(root, 'app-wt', 'tools', 'local'))
  assert.deepEqual(expandDirs('tools/local/logs', [join(root, 'app-wt'), join(root, 'app')]), [join(root, 'app', 'tools', 'local', 'logs')])
})

/** A fake /proc: each process with its parent, command line and folder. */
function fakeProc() {
  const root = mkdtempSync(join(tmpdir(), 'proc-'))
  writeFileSync(join(root, 'stat'), 'btime 1000\n')
  const proc = (pid: number, ppid: number, args: string[], cwd = '/work/core', startTicks = 5000) => {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (x y) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${startTicks} 0`)
    writeFileSync(join(root, String(pid), 'cmdline'), `${args.join('\0')}\0`)
    symlinkSync(cwd, join(root, String(pid), 'cwd'))
  }
  return { root, proc }
}

/** Claude's shell line for a command: setup evals, then the command fed /dev/null, quoted unless it is one plain word. */
function claudeShell(command: string): string[] {
  const word = /^[\w./-]+$/.test(command) ? command : `'${command.replaceAll("'", `'"'"'`)}'`
  return ['/bin/bash', '-c', `source /home/me/.claude/shell-snapshots/s.sh 2>/dev/null || true && { 'eval' 'case x in *) ;; esac' 2>/dev/null || :; } && eval ${word} < /dev/null && pwd -P >| /tmp/claude-ab-cwd`]
}

test('the command an agent ran is read from its shell line, without the setup in front', () => {
  const proc = (args: string[]) => ({ pid: 1, ppid: 0, startedAt: 0, args })
  assert.equal(commandOf(proc(claudeShell(`cd "/repo x" && source tools/env.sh && CARGO_BUILD_JOBS=3 jobrun -n b -- echo 'hi'`))), "jobrun -n b -- echo 'hi'")
  assert.equal(commandOf(proc(claudeShell('tools/suite.sh'))), 'tools/suite.sh')
  assert.equal(commandOf(proc(['bash', '-lc', 'cd /repo && bun test ./a.test.ts'])), 'bun test ./a.test.ts')
  assert.equal(commandOf(proc(['bash', '-lc', 'cd /repo; timeout 240 nice -n 19 bun test'])), 'bun test')
  assert.equal(commandOf(proc(['bash', '-lc', 'cd "/repo x" || exit 1; source env.sh >/dev/null 2>&1; bun test'])), 'bun test')
  const heredoc = claudeShell("cd /repo; python3 - <<'EOF'\nprint(1)\nEOF").map((arg) => arg.replace(' < /dev/null', ''))
  assert.equal(commandOf(proc(heredoc)), 'python3 - <<EOF')
  assert.equal(isWait('for i in $(seq 1 50); do pgrep -f x >/dev/null || break; sleep 10; done; cat f'), true)
  assert.equal(isWait('bun test ./a.test.ts'), false)
})

test('two commands Claude hands over in a variable, whole shell line and all, keep their own names', () => {
  const { root, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  const handed = (pid: number, command: string) => {
    proc(pid, 10, ['/bin/bash', '-c', '\\eval "\\builtin unset -v __CLAUDE_CC_COMMAND_TEXT; ${__CLAUDE_CC_COMMAND_TEXT?}"'])
    writeFileSync(join(root, String(pid), 'environ'), `HOME=/home/me\0__CLAUDE_CC_COMMAND_TEXT=${claudeShell(command)[2]}\0`)
  }
  handed(11, 'cd /repo && jobrun --wait 240 -- bunx tsc --noEmit')
  handed(12, "cd /repo && jobrun -- bunx biome check 'src/a.ts'")
  const found = findRunning(['no-such-command'], root, undefined, { now: 1000 * 1000 + 60 * MIN, agentMinMs: 20_000 })
  assert.deepEqual(found.map((job) => [job.command, commandWords(job.command)]), [
    ['bunx tsc --noEmit', 'bunx tsc --noEmit'],
    ["bunx biome check 'src/a.ts'", 'bunx biome check src/a.ts']
  ])
})

test('a line that waits and then works is the work; one that only waits is not a job', () => {
  const loop = "for i in $(seq 200); do ls dist >/dev/null 2>&1 && ! pgrep -f 'turbo run build' >/dev/null && break; sleep 1; done"
  const line = `${loop}; jobrun -n types -- bunx tsc --noEmit -p . 2>&1 | tail -20; echo "exit=$?"`
  assert.equal(mainCommand(line), 'jobrun -n types -- bunx tsc --noEmit -p . 2>&1')
  assert.deepEqual([isWait(line), workOf(line), commandWords(line)], [false, 'check', 'bunx tsc --noEmit -p'])
  assert.equal(isWait('until curl -s localhost:3000; do sleep 2; done; bun run test:e2e'), false)
  // What only looks at, or tells, how the wait went is part of it.
  for (const rest of ['', '; tail -5 build.log | cut -c1-200', '; echo ready; free -m', "; sed -n 1,9p a.test.ts"]) assert.equal(isWait(loop + rest), true, rest)
  // A line without a wait is named and read as before.
  assert.equal(mainCommand('git add . && bun test'), 'git add . && bun test')
})

test('any long command an agent runs is a job, named by the command; quick ones and waits are not', () => {
  const { root, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  proc(11, 10, claudeShell('cd /repo && bash ab.sh delete.test.ts out.log'))
  proc(12, 11, ['bash', 'ab.sh', 'delete.test.ts', 'out.log'])
  proc(13, 12, ['bun', 'test', './.perf/delete.test.ts'])
  proc(20, 10, claudeShell('for i in $(seq 1 30); do pgrep -f ab.sh >/dev/null || break; sleep 10; done'))
  proc(21, 20, ['sleep', '10'])
  // Started a moment ago: a quick command, not a job yet.
  proc(30, 10, claudeShell('git status'), '/work/core', 1_000_000)
  const now = 1000 * 1000 + 60 * MIN
  const found = findRunning(['no-such-command'], root, undefined, { now, agentMinMs: 20_000 })
  const young = 1000 * 1000 + 10_000 * 10
  assert.ok(now - young > 20_000)
  assert.deepEqual(found.map((job) => [job.pid, job.command]).filter(([pid]) => pid !== 30), [[11, 'bash ab.sh delete.test.ts out.log']])
  assert.equal(found.find((job) => job.pid === 11)?.session.label, 'Claude · core')
  assert.deepEqual(found.find((job) => job.pid === 11)?.phases.map((phase) => phase.name), ['bun test delete.test.ts'])
})

test('a quick command an agent runs is not a job', () => {
  const { root, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  proc(11, 10, claudeShell('git status'), '/work/core', 9_000)
  const found = findRunning(['no-such-command'], root, undefined, { now: 1000 * 1000 + 95_000, agentMinMs: 20_000 })
  assert.equal(found.length, 0)
})

test('an agent shell that runs jobrun is listed once, by the log, which takes its session', () => {
  const { root: procRoot, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  proc(11, 10, claudeShell('jobrun -n app-build-head -- tools/build-desktop.sh --head'))
  proc(12, 11, ['bash', '/home/me/.local/bin/jobrun', '-n', 'app-build-head', '--', 'tools/build-desktop.sh'])
  const dir = mkdtempSync(join(tmpdir(), 'jobs-shell-'))
  writeFileSync(join(dir, 'app-build-head-2026-12-15-1800.log'), 'Compiling x\n')
  writeFileSync(join(dir, 'app-build-head-2026-12-15-1800.log.meta.json'), JSON.stringify({ command: 'tools/build-desktop.sh', pid: 12, startedAt: 1000 * 1000 + 50 * 1000 }))
  const session = { id: 'claude:10', label: 'Claude · core', agent: 'claude' as const }
  const shell = {
    path: 'proc:11@1', kind: 'file' as const, name: 'jobrun', family: 'jobrun', dir: '/repo', status: 'running' as const,
    startedAt: 1, modifiedAt: 1, size: 0, lastLine: '', steps: [], source: 'process' as const, pid: 11, session
  }
  const jobs = listJobs([dir], { limit: 5, extra: [shell], procRoot })
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.name, 'app-build-head-2026-12-15-1800.log')
  assert.equal(jobs[0]?.session?.label, 'Claude · core')
})

test('counts what passed: the steps with a result, else the tests a runner counted', () => {
  const steps = [
    { name: 'lint', state: 'done' as const },
    { name: 'test', state: 'failed' as const },
    { name: 'build', state: 'pending' as const }
  ]
  assert.deepEqual(tallyOf({ steps }), { passed: 1, failed: 1, total: 3, unit: 'steps' })
  assert.deepEqual(tallyOf({ steps: [] }, '(fail) a > b\n\n 9256 pass\n 5 fail\nRan 9261 tests across 1 file.\n'), { passed: 9256, failed: 5, total: 9261, unit: 'tests' })
  assert.deepEqual(tallyOf({ steps: [] }, '  12 passed (30.1s)\n'), { passed: 12, failed: 0, total: 12, unit: 'tests' })
  assert.deepEqual(tallyOf({ steps: [] }, '# tests 26\n# pass 26\n# fail 0\n'), { passed: 26, failed: 0, total: 26, unit: 'tests' })
  assert.deepEqual(tallyOf({ steps: [] }, '      Tests  1 failed | 7 passed (8)\n'), { passed: 7, failed: 1, total: 8, unit: 'tests' })
  assert.equal(tallyOf({ steps: [{ name: 'build · core', state: 'done' }], source: 'process' }), undefined)
  assert.equal(tallyOf({ steps: [] }, 'Compiling x\n'), undefined)
  assert.equal(statusOf(' 1 pass\n 0 fail\nRan 1 test across 1 file.\n', old, Date.now()), 'passed')
})

test('the script jobrun runs below it is listed once, by the log, and is not kept as ended', () => {
  const { root: procRoot, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  proc(12, 10, ['bash', '/home/me/.local/bin/jobrun', '-n', 'app-build-head', '--', 'tools/build-desktop.sh'])
  proc(13, 12, ['bash', 'tools/build-desktop.sh', '--head'])
  const dir = mkdtempSync(join(tmpdir(), 'jobs-below-'))
  writeFileSync(join(dir, 'app-build-head-2026-12-15-1800.log'), 'Compiling x\n')
  writeFileSync(join(dir, 'app-build-head-2026-12-15-1800.log.meta.json'), JSON.stringify({ command: 'tools/build-desktop.sh', pid: 12, startedAt: 1000 * 1000 + 50 * 1000 }))
  const script = {
    path: 'proc:13@1', kind: 'file' as const, name: 'tools/build-desktop.sh --head', family: 'tools/build-desktop.sh', dir: '/repo', status: 'running' as const,
    startedAt: 1, modifiedAt: 1, size: 0, lastLine: '', steps: [], source: 'process' as const, pid: 13
  } as Job
  const jobs = listJobs([dir], { limit: 5, extra: [script], procRoot })
  assert.equal(jobs.length, 1)
  assert.equal(script.merged, true)
})

test('a jobrun log takes the phases of the process it merges, when it has no steps of its own', () => {
  const { root: procRoot, proc } = fakeProc()
  proc(10, 1, ['/home/me/.local/bin/claude'])
  proc(11, 10, claudeShell('jobrun -n app-rebuild -- tools/heavy.sh tools/build-desktop.sh --head'))
  proc(12, 11, ['bash', '/home/me/.local/bin/jobrun', '-n', 'app-rebuild', '--', 'tools/heavy.sh', 'tools/build-desktop.sh'])
  const dir = mkdtempSync(join(tmpdir(), 'jobs-phases-'))
  writeFileSync(join(dir, 'app-rebuild-2026-12-15-1800.log'), 'Compiling x\n')
  writeFileSync(join(dir, 'app-rebuild-2026-12-15-1800.log.meta.json'), JSON.stringify({ command: 'tools/heavy.sh tools/build-desktop.sh --head', pid: 12, startedAt: 1000 * 1000 + 50 * 1000 }))
  const steps = [
    { name: 'bun install', state: 'done' as const, durationMs: 20_000 },
    { name: 'cargo build', state: 'running' as const, startedAt: 1 }
  ]
  const shell = {
    path: 'proc:11@1', kind: 'file' as const, name: 'jobrun', family: 'jobrun', dir: '/repo', status: 'running' as const,
    startedAt: 1, modifiedAt: 1, size: 0, lastLine: '', steps, source: 'process' as const, pid: 11
  }
  const [job] = listJobs([dir], { limit: 5, extra: [shell], procRoot })
  assert.deepEqual(job?.steps.map((step) => [step.name, step.state]), [['bun install', 'done'], ['cargo build', 'running']])
})

test('a jobrun log with a new name estimates from the runs of its command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-command-family-'))
  const now = Date.now()
  const log = join(dir, 'app-rebuild-23-open-2026-12-15-181224.log')
  writeFileSync(log, 'Compiling x\n')
  writeFileSync(`${log}.meta.json`, JSON.stringify({ command: 'tools/heavy.sh tools/build-desktop.sh --head' }))
  touch(log, now)
  const history = { 'tools/heavy.sh tools/build-desktop.sh': [{ run: 'a', ms: 6 * MIN }, { run: 'b', ms: 8 * MIN }, { run: 'c', ms: 7 * MIN }] }
  const [job] = listJobs([dir], { limit: 5, now, history })
  assert.equal(job?.status, 'running')
  assert.equal(job?.expectedMs, 7 * MIN)
  assert.ok(job?.estimate)
})

test('test totals are summed over every batch and binary, not only the last block', () => {
  const batches = ' 300 pass\n 0 fail\nRan 300 tests across 40 files.\n\n 367 pass\n 2 fail\nRan 369 tests across 68 files.\n'
  assert.deepEqual(tallyOf({ steps: [] }, batches), { passed: 667, failed: 2, total: 669, unit: 'tests' })
  const cargo = 'test result: ok. 12 passed; 0 failed; 1 ignored\ntest result: FAILED. 3 passed; 1 failed; 0 ignored\n'
  assert.deepEqual(tallyOf({ steps: [] }, cargo), { passed: 15, failed: 1, total: 16, unit: 'tests' })
  assert.equal(countsIn('Compiling x\n').found, false)
})

test('a growing log is counted from where the last read stopped, and starts over when rewritten', () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-count-'))
  const log = join(root, 'unit.log')
  writeFileSync(log, ' 10 pass\n 0 fail\n 5 pa')
  assert.deepEqual(countTests(log), { passed: 10, failed: 0, found: true })
  appendFileSync(log, 'ss\n 1 fail\n')
  assert.deepEqual(countTests(log), { passed: 15, failed: 1, found: true })
  writeFileSync(log, ' 3 pass\n')
  assert.equal(countTests(log)?.passed, 3)
  writeFileSync(log, 'nothing counted\n')
  assert.deepEqual(countTests(log), { passed: 0, failed: 0, found: false })
  assert.equal(countTests(join(root, 'missing.log')), undefined)
})

test('builds and test runs say how they ended in the words their tools use', () => {
  const now = Date.now()
  const old = now - 10 * MIN
  assert.equal(statusOf('vite v7 building\n✓ 1200 modules transformed.\n✓ built in 8.2s\n', old, now), 'passed')
  assert.equal(statusOf('Compiling x\n    Built application at: /x/y\n', old, now), 'passed')
  assert.equal(statusOf('running 3 tests\ntest result: ok. 3 passed; 0 failed\n', old, now), 'passed')
  assert.equal(statusOf('running 3 tests\ntest result: FAILED. 2 passed; 1 failed\n', old, now), 'failed')
  assert.equal(statusOf('src/a.ts(3,1): error TS2322: Type x\n', old, now), 'failed')
  assert.equal(statusOf('Found 3 errors in 2 files.\n', old, now), 'failed')
  assert.equal(statusOf('Found 0 errors.\n', old, now), 'passed')
  assert.equal(statusOf('Command exited with non-zero status 1\n', old, now), 'failed')
  assert.equal(statusOf('Terminado   bun run build\n', old, now), 'cancelled')
})

test('the last line shown skips links, rules and brackets, and the reason is the first real error', () => {
  assert.equal(lastMeaningful(['✓ built in 8.2s', 'See https://rolldown.rs/reference/InputOptions.checks', '']), '✓ built in 8.2s')
  assert.equal(lastMeaningful(['Compiling x', '────────', '}']), 'Compiling x')
  const bun = '(pass) a > b\n(fail) execute > keeps the undo step [3ms]\n error: expect(received).toBe(expected)\n\n 1 fail\nerror: script "test" exited with code 1\n'
  assert.equal(reasonOf(bun), '(fail) execute > keeps the undo step [3ms]')
  assert.equal(reasonOf('src/a.ts(3,1): error TS2322: Type string\nerror: script "typecheck" exited with code 2\n'), 'src/a.ts(3,1): error TS2322: Type string')
  assert.equal(reasonOf('  × eslint(no-unused-vars): x is never used\nFound 0 warnings and 1 error.\n'), '× eslint(no-unused-vars): x is never used')
  assert.equal(reasonOf('Bun v1.4.4\nCommand exited with non-zero status 1\n'), 'Command exited with non-zero status 1')
  assert.equal(reasonOf('all good\n'), undefined)
})

test('a build seen late lists the phases it already passed as done, in the order runs have them', () => {
  const model = ['build · core', 'build · cloud', 'lint:structure', 'cargo build · desktop'].map((name) => ({ name, state: 'done' as const, durationMs: 1000 }))
  const steps = inModelOrder([{ name: 'cargo build · desktop', state: 'running', startedAt: 1 }], model)
  assert.deepEqual(steps.map((step) => [step.name, step.state, step.unseen ?? false]), [
    ['build · core', 'done', true],
    ['build · cloud', 'done', true],
    ['lint:structure', 'done', true],
    ['cargo build · desktop', 'running', false]
  ])
  const early = inModelOrder([{ name: 'build · core', state: 'running', startedAt: 1 }], model)
  assert.deepEqual(early.map((step) => step.state), ['running', 'pending', 'pending', 'pending'])
})

test('the status bar shows what runs, else a recent failure, else nothing; a long job that ends is notified once', () => {
  const now = Date.now()
  const job = (over: Partial<Job>): Job => ({ path: '/l/x.log', key: 'x', kind: 'file', name: 'x.log', family: 'x', dir: '/l', status: 'running', startedAt: now - 5 * MIN, modifiedAt: now, size: 1, lastLine: '', steps: [], ...over })
  const ci = job({ title: 'CI local', estimate: { progress: 0.58, remainingMs: 4 * MIN, endsAt: now + 4 * MIN, overdue: false, basis: '', weak: false, lowMs: 0, highMs: 0 } })
  const bar = statusBar([ci], now)
  assert.equal(bar.text, 'CI local 58%')
  assert.equal(bar.tone, 'accent')
  assert.match(bar.tooltip ?? '', /restam ~4 min/)
  const broke = job({ title: 'Build', status: 'failed', reason: 'error TS2322: x', modifiedAt: now - MIN })
  assert.equal(statusBar([broke], now).text, '✗ Build falhou')
  assert.equal(statusBar([broke], now, 'fr-FR').text, '✗ Build failed')
  assert.equal(statusBar([job({ status: 'failed', modifiedAt: now - 3 * 60 * MIN })], now).visible, false)
  assert.equal(statusBar([], now).visible, false)

  const before = new Map([['x', 'running' as const]])
  assert.deepEqual(finishedNow(before, [broke], MIN).map((one) => one.key), ['x'])
  assert.deepEqual(finishedNow(before, [job({ status: 'idle' })], MIN), [], 'a quiet log is not over')
  assert.deepEqual(finishedNow(new Map(), [broke], MIN), [], 'nothing on the first read')
  assert.deepEqual(finishedNow(before, [job({ status: 'passed', startedAt: now - 10_000 })], MIN), [], 'too short to notify')
  assert.deepEqual(notice({ ...broke, tests: { passed: 9, failed: 1, total: 10, unit: 'tests' } }), { title: '✗ Build falhou', body: 'em 4 min 00 s · 1 de 10 testes falharam · error TS2322: x' })
})

test('a lint failure is told by its first diagnostic, not by the script that exited', () => {
  const lint = '$ oxlint .\npackages/a/src/b.ts:6:46: error typescript(TS2307): Cannot find module\nerror: script "lint" exited with code 1\n'
  assert.equal(reasonOf(lint), 'packages/a/src/b.ts:6:46: error typescript(TS2307): Cannot find module')
})

test('a command is named by what runs, and the status bar cuts a long name', () => {
  assert.equal(commandWords(`tools/fig.sh find '1544085878:27868' 2>&1 | head -5`), 'tools/fig.sh find 1544085878:27868')
  assert.equal(commandWords('bun run build > build.log'), 'bun run build')
  assert.equal(commandWords('cargo test -p updater && echo done'), 'cargo test -p updater')
  const now = Date.now()
  const long: Job = { path: 'p', key: 'k', kind: 'file', name: 'n', family: 'n', dir: '/', status: 'running', startedAt: now - MIN, modifiedAt: now, size: 0, lastLine: '', steps: [], title: 'Bunx vite build outDir dist local perf run' }
  assert.equal(statusBar([long], now).text, 'Bunx vite build outDir dist…')
  assert.match(statusBar([long], now).tooltip ?? '', /perf run/)
})

test('a total split across reads is counted once whole, however small the rest of the log', () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-split-'))
  const log = join(root, 'split.log')
  writeFileSync(log, ' 10 pass\n')
  assert.deepEqual(countTests(log), { passed: 10, failed: 0, found: true })
  appendFileSync(log, ' 5 pa')
  assert.deepEqual(countTests(log), { passed: 10, failed: 0, found: true })
  appendFileSync(log, 'ss\n')
  assert.deepEqual(countTests(log), { passed: 15, failed: 0, found: true })
})

test('a fresh install leaves workspace cleanup scripts untouched', async () => {
  const manifest = JSON.parse(readFileSync('orca-plugin.json', 'utf8')) as {
    contributes: { settings: Array<{ key: string; default?: string }> }
  }
  const cleanup = manifest.contributes.settings.find(({ key }) => key === 'cleanup')?.default
  assert.equal(cleanup, '')

  const root = mkdtempSync(join(tmpdir(), 'jobs-clean-default-'))
  mkdirSync(join(root, 'tools'))
  const marker = join(root, 'cleanup-ran')
  writeFileSync(join(root, 'tools', 'logs-clean.sh'), 'touch "$(dirname "$0")/../cleanup-ran"\n')
  const worker = await mountWorker(main, { host: mockHost({
    settings: { cleanup: cleanup ?? '', dirs: root, agentSeconds: 0 },
    results: { 'workspace.list': { workspaces: [{ hostId: 'local', path: root }] } },
    storage: { 'cleanup-v1': { error: 'previous failure' } }
  }) })
  try {
    assert.equal((await worker.request('jobs.list')).cleanupError, undefined)
    assert.equal(existsSync(marker), false)
  } finally {
    await worker.deactivate()
  }
})

test('a cleanup script that fails is reported with its reason; one that works is summarised; a missing one is skipped', async () => {
  const repo = (body: string | null) => {
    const root = mkdtempSync(join(tmpdir(), 'jobs-clean-'))
    mkdirSync(join(root, 'tools/local'), { recursive: true })
    if (body !== null) writeFileSync(join(root, 'tools/logs-clean.sh'), `#!/usr/bin/env bash\n${body}\n`)
    return root
  }
  const bad = await runCleanup([repo('echo "disk on fire" >&2; exit 1')], 'tools/logs-clean.sh')
  assert.equal(bad.done.length, 0)
  assert.match(bad.errors[0] ?? '', /logs-clean\.sh: disk on fire/)
  const good = await runCleanup([repo('echo "Deleted 2 of 9 items"')], 'tools/logs-clean.sh')
  assert.deepEqual(good, { done: ['Deleted 2 of 9 items'], errors: [] })
  assert.deepEqual(await runCleanup([repo(null)], 'tools/logs-clean.sh'), { done: [], errors: [] })
  assert.deepEqual(await runCleanup([repo('exit 1')], '../escape.sh'), { done: [], errors: [] })
  // Two worktrees of one clone share tools/local: one run.
  const main = repo('echo once')
  const tree = mkdtempSync(join(tmpdir(), 'jobs-tree-'))
  symlinkSync(join(main, 'tools/local'), join(tree, 'local'))
  mkdirSync(join(tree, 'tools'), { recursive: true })
  symlinkSync(join(main, 'tools/local'), join(tree, 'tools/local'))
  symlinkSync(join(main, 'tools/logs-clean.sh'), join(tree, 'tools/logs-clean.sh'))
  assert.equal((await runCleanup([main, tree], 'tools/logs-clean.sh')).done.length, 1)
})

test('a scratch folder of loose logs is not a run; a folder named after one run is', () => {
  const root = mkdtempSync(join(tmpdir(), 'scratch-'))
  for (const name of ['audit', 'nightly-2026-12-04-1608']) {
    mkdirSync(join(root, name))
    for (const log of ['build.log', 'lint.log']) writeFileSync(join(root, name, log), 'built\n')
  }
  assert.deepEqual(listJobs([root], { limit: 10 }).map((job) => job.name), ['nightly-2026-12-04-1608'])
})

test('one request paces a whole animation, and a panel that asks midway joins it', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { dirs: mkdtempSync(join(tmpdir(), 'jobs-')), watch: 'no-such-command-xyz', agentSeconds: 0 } }) })
  try {
    const startedAt = Date.now()
    await Promise.all([worker.request('jobs.beats', { at: [0, 20, 40, 60] }), worker.request('jobs.beats', { at: [0, 20] })])
    assert.ok(Date.now() - startedAt >= 55)
    const steps = worker.posts.flatMap(({ event, payload }) => event === 'jobs.beat' ? [payload] : [])
    assert.deepEqual(steps, [{ step: 0 }, { step: 1 }, { step: 2 }])
  } finally {
    await worker.deactivate()
  }
})

test('the commands of one agent call are one job, with a step for each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-call-'))
  const at = Date.now() - 60_000
  const session = { id: 'claude:1', label: 'Claude · core', agent: 'claude' }
  const write = (name: string, command: string, startedAt: number, exitCode: number | undefined, shell: { pid: number; startedAt: number }) => {
    writeFileSync(join(dir, `${name}.log`), `${command} said this\n`)
    writeFileSync(join(dir, `${name}.log.meta.json`), JSON.stringify({ session, shell, asked: 'tools/suite.sh', command, cwd: dir, pid: 999_999_999, startedAt, exitCode }))
  }
  const over = { pid: 999_999_998, startedAt: at }
  write('one', 'bun test a', at, 0, over)
  write('two', 'bun run lint', at + 1000, 1, over)
  write('one-2', 'bun test c', at + 2000, 0, over)
  // The same pid at another time is another call.
  write('other', 'bun test b', at, 0, { pid: 999_999_998, startedAt: at - 3_600_000 })
  const jobs = listJobs([dir], { limit: 9 })
  assert.equal(jobs.length, 2)
  const call = jobs.find((job) => job.logs)
  assert.deepEqual(call?.steps.map((step) => step.state).sort(), ['done', 'done', 'failed'])
  // Its agent is asked about the whole line; without a description, each name is said once.
  assert.deepEqual([call?.asked, call?.title], ['tools/suite.sh', 'One + Two'])
  assert.equal(call?.status, 'failed')
  assert.equal(call?.exitCode, 1)

  // One that printed nothing took until it ended, not until its log was made.
  const silent = mkdtempSync(join(tmpdir(), 'jobs-call-'))
  writeFileSync(join(silent, 'one.log'), '')
  const [quiet] = listJobs([silent], { limit: 9 })
  writeFileSync(join(silent, 'one.log.meta.json'), JSON.stringify({ command: 'tools/suite.sh', pid: 999_999_999, exitCode: 0, endedAt: (quiet?.startedAt ?? 0) + 5 * MIN }))
  const [took] = listJobs([silent], { limit: 9 })
  assert.equal(Math.round(((took?.modifiedAt ?? 0) - (took?.startedAt ?? 0)) / MIN), 5)

  // Between two commands the shell still runs, and so does the job.
  const alone = mkdtempSync(join(tmpdir(), 'jobs-call-'))
  const own = readProcs().get(process.pid)
  if (!own) return
  writeFileSync(join(alone, 'one.log'), 'x\n')
  writeFileSync(join(alone, 'one.log.meta.json'), JSON.stringify({ session, shell: { pid: own.pid, startedAt: own.startedAt }, command: 'bun test a', pid: 999_999_999, startedAt: at, exitCode: 0 }))
  const [going] = listJobs([alone], { limit: 9 })
  assert.equal(going?.status, 'running')
  assert.equal(going?.pid, own.pid)
  assert.equal(going?.exitCode, undefined)
})

test('the log of a command that ended is read once, until it or its record changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-settled-'))
  const path = join(dir, 'one.log')
  const at = new Date(old)
  const write = (text: string, exitCode: number, when = at) => {
    writeFileSync(path, text)
    writeFileSync(`${path}.meta.json`, JSON.stringify({ command: 'bun test', pid: 999_999_999, exitCode }))
    utimesSync(path, when, when)
    utimesSync(`${path}.meta.json`, when, when)
  }
  const read = () => listJobs([dir], { limit: 1 })[0]
  write('first\n', 0)
  const first = read()
  assert.deepEqual([first?.lastLine, first?.status], ['first', 'passed'])
  if (first) first.status = 'idle'
  // Same size and times, so not opened again; and what the list did to its copy stays there.
  write('other\n', 0)
  assert.deepEqual([read()?.lastLine, read()?.status], ['first', 'passed'])
  write('other\n', 1, new Date(old + 1000))
  assert.deepEqual([read()?.lastLine, read()?.status], ['other', 'failed'])
})

test('a job with a waiting place in the queue says what it waits for', () => {
  const job = { path: 'a', status: 'running', pid: 10 } as Job
  const ticket = (pid: number, state: 'running' | 'waiting', command: string) => ({ pid, state, command, order: 5, cwd: '/', needMb: 1, alone: false, currentMb: 0, expectedMs: 60_000, runningSince: 1000 })
  const procs = new Map([[11, { pid: 11, ppid: 10, startedAt: 0, args: [] }], [10, { pid: 10, ppid: 1, startedAt: 0, args: [] }]])
  markQueued([job], [ticket(20, 'running', 'bun run build'), ticket(11, 'waiting', 'bun test')], procs, 31_000)
  assert.deepEqual(job.queued, { since: 5, behind: 'bun run build', leftMs: 30_000 })
  const ahead = { path: 'b', status: 'running', pid: 20, title: 'Build the shop' } as Job
  markQueued([job, ahead], [ticket(20, 'running', 'bun run build'), ticket(11, 'waiting', 'bun test')], procs, 31_000)
  assert.equal(job.queued?.behind, 'Build the shop')
  assert.equal(ahead.queued, undefined)
})

test('the queue lists what runs, then what waits and why, also without a job of its own', () => {
  const ticket = (pid: number, state: 'running' | 'waiting', order: number, needMb: number, alone = false) => ({ pid, state, order, needMb, alone, command: 'bun run check --all', cwd: '/', currentMb: state === 'running' ? 500 : 0, expectedMs: 60_000, ...(state === 'running' ? { runningSince: 1000 } : {}) })
  const memory = { totalMb: 16_000, availableMb: 7_000, floorMb: 3_000, swapTotalMb: 0, swapFreeMb: 0, pressure: 0 }
  const job = { path: 'a', status: 'running', pid: 20, title: 'Check the shop' } as Job
  const { entries, usableMb } = queueOf([ticket(10, 'waiting', 1, 9_000), ticket(20, 'running', 2, 1_500), ticket(30, 'waiting', 3, 100)], [job], new Map(), memory, 12, 31_000)
  assert.equal(usableMb, 3_000)
  assert.deepEqual(entries.map(({ pid, title, reason, leftMs }) => [pid, title, reason, leftMs]), [
    [20, 'Check the shop', undefined, 30_000],
    [10, 'bun run check --all', 'memory', undefined],
    [30, 'bun run check --all', 'ahead', undefined]
  ])
  const alone = queueOf([ticket(20, 'running', 1, 100), ticket(30, 'waiting', 2, 100, true)], [], new Map(), memory, 12, 100_000)
  assert.deepEqual(alone.entries.map(({ reason, leftMs }) => [reason, leftMs]), [[undefined, 0], ['self-alone', undefined]])
})

test('durations of commands nobody runs any more are forgotten, sooner when they ran only once', () => {
  const day = 24 * 60 * MIN
  const now = 100 * day
  const ran = (...ago: number[]) => ago.map((days) => ({ run: `proc:1@2@${now - days * day}`, ms: 1 }))
  const kept = main.withoutStale({ 'bun test': ran(20, 40), 'node once.mjs': ran(3), 'node old.mjs': ran(8), 'bun run gone': ran(31, 32) }, now)
  assert.deepEqual(Object.keys(kept), ['bun test', 'node once.mjs'])
})

test('durations stay under what Orca stores: commands that ran once go first, then the oldest', () => {
  const now = 100 * 24 * 60 * MIN
  const ran = (...ago: number[]) => ago.map((minutes) => ({ run: `proc:1@2@${now - minutes * MIN}`, ms: 1 }))
  const history = { 'once é': ran(1), 'bun test': ran(50, 60), lint: ran(20, 30) }
  const size = (keys: string[]) => Buffer.byteLength(JSON.stringify(Object.fromEntries(Object.entries(history).filter(([key]) => keys.includes(key))))) + 1
  assert.deepEqual(Object.keys(main.withoutStale(history, now, size(['once é', 'bun test', 'lint']))), ['once é', 'bun test', 'lint'])
  assert.deepEqual(Object.keys(main.withoutStale(history, now, size(['bun test', 'lint']))), ['bun test', 'lint'])
  assert.deepEqual(Object.keys(main.withoutStale(history, now, size(['lint']))), ['lint'])
  const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`node script-${i}.mjs ${'x'.repeat(100)}`, ran(i)]))
  assert.ok(Buffer.byteLength(JSON.stringify(main.withoutStale(many, now))) <= 200 * 1024)
})

test('the list is answered when Orca refuses to store the durations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'))
  writeFileSync(join(dir, 'build.log'), 'ok 1s lint\nbuild=0\n')
  touch(join(dir, 'build.log'), old)
  const host = mockHost({ settings: { dirs: dir, limit: 10, watch: 'no-such-command-xyz', agentSeconds: 0 } })
  const worker = await mountWorker({
    ...main,
    default: (orca: Parameters<typeof main.default>[0]) => main.default({
      ...orca,
      storage: { ...orca.storage, get: (key: string) => orca.storage.get(key), set: () => Promise.reject(new Error('value exceeds 262144 bytes')) }
    } as typeof orca)
  }, { host })
  try {
    const { jobs } = await worker.request('jobs.list')
    assert.deepEqual(jobs.map((job) => job.name), ['build.log'])
  } finally {
    await worker.deactivate()
  }
})
