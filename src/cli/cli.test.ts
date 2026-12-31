import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { answer } from './hook'
import { lineFor, withHook } from './install'
import { parseRun } from './main'
import { birthOf, readMemory, treeMb, type Memory } from './memory'
import { bare, cleanCommand, mayBeHeavy, workOf } from '../command'
import { keyOf, knownOf, repositoryOf, withRun } from './peaks'
import { ceilingMb } from './cap'
import { reportText } from './journal'
import { decide, dropWaitingTicket, growthMb, movedWaitingOrder, orderedTickets, Place, moveWaitingTicket, readQueuePaused, reservationMb, setQueuePaused, type Ticket } from './queue'
import { wrapHeavy } from './rewrite'
import { commandsIn } from '../shell'
import { adviceFor } from './status'

const memory = (over: Partial<Memory> = {}): Memory =>
  ({ totalMb: 22_000, availableMb: 13_000, swapTotalMb: 8_000, swapFreeMb: 8_000, floorMb: 3_000, pressure: 0, ...over })
const ticket = (over: Partial<Ticket>): Ticket =>
  ({ pid: 1, order: 1, command: 'bun run build', cwd: '/repo', needMb: 4_000, alone: false, state: 'running', currentMb: 4_000, ...over })
const own = { order: 10, needMb: 3_000, alone: false }
const unmeasured = { order: 10, needMb: null, alone: true }
const reason = (...args: Parameters<typeof decide>) => {
  const decision = decide(...args)
  return decision.go ? 'go' : decision.reason
}

test('commands run together while their expected peaks fit', () => {
  assert.equal(reason(own, [], memory(), 12), 'go')
  assert.equal(reason(own, [ticket({})], memory(), 12), 'go')
  // The same 13 GB free, but the running build has yet to take 8 of them.
  const early = ticket({ needMb: 8_500, currentMb: 500 })
  assert.equal(growthMb([early]), 8_000)
  assert.equal(reason(own, [early], memory(), 12), 'memory')
  assert.equal(reason(own, [ticket({}), ticket({ pid: 2 }), ticket({ pid: 3 })], memory(), 12), 'cpu')
  assert.equal(reason(own, [ticket({})], memory({ pressure: 25 }), 12), 'pressure')
  assert.equal(reason(own, [], memory(), 12, undefined, 90), 'cpu')
  assert.equal(reason(own, [], memory(), 12, undefined, 89), 'go')
  assert.equal(reason(own, [], memory(), 12, undefined, undefined, true), 'paused')
})

test('a command nobody measured runs alone, and so does everything without a memory reading', () => {
  assert.equal(reason(unmeasured, [], memory(), 12), 'go')
  assert.equal(reason(unmeasured, [ticket({})], memory(), 12), 'alone')
  assert.equal(reason(own, [ticket({ alone: true })], memory(), 12), 'alone')
  assert.equal(reason(own, [], undefined, 8), 'go')
  assert.equal(reason(own, [ticket({})], undefined, 8), 'alone')
})

test('the queue keeps its order, except behind one that waits for memory no queued command holds', () => {
  const first = ticket({ state: 'waiting', order: 5, needMb: 12_000, currentMb: 0 })
  assert.equal(reason(own, [first], memory(), 12), 'ahead')
  assert.equal(reason(own, [{ ...first, stuck: true }], memory(), 12), 'go')
  assert.equal(reason(own, [{ ...first, order: 20 }], memory(), 12), 'go')
})

test('reordering waiting tickets preserves their arrival identity and timestamps', () => {
  const tickets = [ticket({ pid: 1, order: 10, state: 'waiting' }), ticket({ pid: 2, order: 20, state: 'waiting' }), ticket({ pid: 3, order: 30, state: 'waiting' })]
  const moved = movedWaitingOrder(tickets, 3, 30, 'up')!
  assert.deepEqual(orderedTickets(moved).map(({ pid }) => pid), [1, 3, 2])
  assert.deepEqual(moved.map(({ pid, order }) => [pid, order]), [[1, 10], [3, 30], [2, 20]])
  assert.equal(movedWaitingOrder(tickets, 1, 10, 'up'), undefined)
  assert.equal(movedWaitingOrder(tickets, 3, 29, 'up'), undefined)
})

test('persisted reordering changes Place admission without changing ticket identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'longrun-reorder-'))
  const otherPid = process.ppid
  const earlier = Date.now() - 1000
  const other: Ticket = { pid: otherPid, birth: birthOf(otherPid), order: earlier, command: 'other', cwd: '/repo', needMb: 1, alone: false, state: 'waiting', currentMb: 0 }
  writeFileSync(join(dir, `${otherPid}.json`), JSON.stringify(other))
  const place = new Place({ command: 'own', cwd: '/repo', needMb: 1, alone: false }, dir)
  try {
    assert.equal((await place.tryStart()).decision.go, false)
    assert.equal(await dropWaitingTicket(place.ticket.pid, place.ticket.order, otherPid, earlier - 1, 'before', dir), false)
    assert.equal(await moveWaitingTicket(place.ticket.pid, place.ticket.order, 'up', dir), true)
    assert.equal(await dropWaitingTicket(place.ticket.pid, place.ticket.order, otherPid, earlier, 'after', dir), true)
    assert.equal((await place.tryStart()).decision.go, false)
    assert.equal(await dropWaitingTicket(place.ticket.pid, place.ticket.order, otherPid, earlier, 'before', dir), true)
    const result = await place.tryStart()
    assert.notEqual(result.decision.go ? 'go' : result.decision.reason, 'ahead')
    assert.equal(place.ticket.order > earlier, true)
  } finally {
    place.leave()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pause persists and blocks Place admission until resumed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'longrun-paused-'))
  const place = new Place({ command: 'own', cwd: '/repo', needMb: 1, alone: false }, dir)
  try {
    assert.equal(await setQueuePaused(true, dir), true)
    assert.equal(readQueuePaused(dir), true)
    const paused = await place.tryStart()
    assert.equal(paused.decision.go ? 'go' : paused.decision.reason, 'paused')
    assert.equal(await setQueuePaused(false, dir), false)
    assert.equal(readQueuePaused(dir), false)
    const resumed = await place.tryStart()
    assert.notEqual(resumed.decision.go ? 'go' : resumed.decision.reason, 'paused')
  } finally { place.leave(); rmSync(dir, { recursive: true, force: true }) }
})

test('reads free memory and the memory of a process tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'longrun-proc-'))
  const proc = (pid: number, ppid: number, anon: number) => {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (a (b) c) S ${ppid} 0`)
    writeFileSync(join(root, String(pid), 'status'), `Name:\tx\nRssAnon:\t${anon * 1024} kB\nRssFile:\t999999 kB\nVmSwap:\t1024 kB\n`)
  }
  proc(10, 1, 100)
  proc(11, 10, 200)
  proc(12, 11, 300)
  proc(20, 1, 5_000)
  assert.equal(treeMb(10, root), 603)
  assert.equal(readMemory(root), undefined)
  const info = (swapFree: number) => writeFileSync(join(root, 'meminfo'), `MemTotal: ${22_000 * 1024} kB\nMemAvailable: ${9_000 * 1024} kB\nSwapTotal: ${8_000 * 1024} kB\nSwapFree: ${swapFree * 1024} kB\n`)
  info(8_000)
  assert.equal(readMemory(root)?.floorMb, 3_072)
  info(100)
  assert.equal(readMemory(root)?.floorMb, 5_120)
})

test('a command is known by its repository and what it runs, not by how it was written', () => {
  const root = mkdtempSync(join(tmpdir(), 'longrun-repo-'))
  mkdirSync(join(root, 'main', '.git'), { recursive: true })
  mkdirSync(join(root, 'main', 'packages'))
  mkdirSync(join(root, 'tree'))
  writeFileSync(join(root, 'tree', '.git'), `gitdir: ${root}/main/.git/worktrees/tree\n`)
  assert.equal(repositoryOf(join(root, 'main', 'packages')), join(root, 'main'))
  assert.equal(repositoryOf(join(root, 'tree')), join(root, 'main'))
  assert.equal(bare('cd /repo && CI=1 timeout 300 nice -n 19 tools/heavy.sh bun run check 2>&1'), 'bun run check')
  assert.equal(keyOf('bun run check > /tmp/a.log 2>&1', root), keyOf('bun run check', root))
  assert.notEqual(keyOf('bun run check', join(root, 'main')), keyOf('bun run check', root))
})

test('earlier runs say what to set aside; a run cut short never makes a command look light', () => {
  const now = Date.now()
  assert.deepEqual(knownOf([{ mb: 1_000, ms: 10, at: now }, { mb: 2_000, ms: 30, at: now }], now), { needMb: 2_200, ms: 30 })
  assert.equal(knownOf([{ mb: 1_000, ms: 10, at: 0 }], now), undefined)
  assert.equal(withRun(undefined, { mb: 50, ms: 1, at: now }, false), undefined)
  const before = [{ mb: 900, ms: 1, at: now }]
  assert.equal(withRun(before, { mb: 50, ms: 1, at: now }, false), before)
  assert.equal(withRun(before, { mb: 4_000, ms: 1, at: now }, false)?.length, 2)
})

test('only a test, build or check started by its runner may be heavy', () => {
  for (const command of ['bun run check', 'npm run -s check', 'bun --bun run --silent build', 'npx playwright test', 'cargo build --release', 'tools/ci-local.sh', 'bash tools/build-desktop.sh --head', 'timeout 60 bunx vue-tsc --noEmit', 'python3 -m pytest -q'])
    assert.equal(mayBeHeavy(command), true, command)
  for (const command of ['cat a.test.ts', 'git add x.spec.ts', 'grep -rn "bun run build" .', 'bun run dev', 'vitest --watch', 'cargo build --help', 'ls', 'bun install', 'sed -i s/a/b/ x.test.ts', 'echo "bun run test"'])
    assert.equal(mayBeHeavy(command), false, command)
})

test('a linter given test files is a check, and one known to be light never waits to be measured', () => {
  assert.deepEqual(['bunx biome check a.test.tsx', 'jobrun -- npx eslint a.spec.ts', 'bun test a.test.ts'].map(workOf), ['check', 'check', 'test'])
  assert.deepEqual(['bunx biome check a.test.tsx', 'node_modules/.bin/biome ci .', 'npx eslint a.spec.ts'].map(mayBeHeavy), [false, false, true])
})

const wrap = (text: string) => wrapHeavy(text, 'jobrun -- ', mayBeHeavy)

test('only the heavy commands of a line go through the queue', () => {
  assert.equal(wrap('bun run check'), 'jobrun -- bun run check')
  assert.equal(wrap('cd "/a b" && bun run check 2>&1 | tail -40'), 'cd "/a b" && jobrun -- bun run check 2>&1 | tail -40')
  assert.equal(wrap('CI=1 NAME="a $(date) b" bun run test; echo "exit $?"'), 'CI=1 NAME="a $(date) b" jobrun -- bun run test; echo "exit $?"')
  assert.equal(wrap('bun run lint &&\n  bun run build'), 'jobrun -- bun run lint &&\n  jobrun -- bun run build')
  assert.equal(wrap('(cd x && timeout 300 cargo test) &'), '(cd x && jobrun -- timeout 300 cargo test) &')
  assert.equal(wrap('for s in a b; do bun run test $s; done'), 'for s in a b; do jobrun -- bun run test $s; done')
  assert.equal(wrap('if ! bun run test; then echo no; fi'), 'if ! jobrun -- bun run test; then echo no; fi')
  assert.equal(wrap('nohup bun run build &> out.log &'), 'nohup jobrun -- bun run build &> out.log &')
  assert.equal(wrap('# bun run test\nbun run build'), '# bun run test\njobrun -- bun run build')
})

test('a line that is not heavy, already queued or not understood stays as it is', () => {
  for (const line of ['git status', 'echo "bun run check && bun run test"', "grep 'x; bun run test' a", 'jobrun -- bun run check', 'cd x && tools/heavy.sh bun run check', '~/bin/jobrun -n a -- cargo build',
    "cat > a.sh <<'EOF'\nbun run test\nEOF", 'case $x in a) bun run test;; esac', 'f() { bun run test; }', 'bun run test "open', 'echo $(bun run test', 'x=$(bun run test)'])
    assert.equal(wrap(line), null, line)
  assert.deepEqual(commandsIn('a "$(b ")")" 2>&1 | c'), [{ start: 0, end: 18 }, { start: 19, end: 21 }])
})

test('Claude keeps its own permission rules and gets time to wait; Codex needs an allow', () => {
  const event = { tool_name: 'Bash', cwd: '/nowhere', tool_input: { command: 'bun run check', description: 'Check' } }
  const idle = () => false
  assert.deepEqual(answer('claude', event, idle), { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'jobrun --wait 60 -- bun run check', description: 'Check' } } })
  assert.deepEqual(answer('claude', event, () => true), { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'jobrun --wait 240 -- bun run check', description: 'Check', timeout: 360_000 } } })
  const background = { ...event, tool_input: { command: 'bun run check', run_in_background: true } }
  assert.deepEqual(answer('claude', background, () => true), { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'jobrun -- bun run check', run_in_background: true } } })
  assert.deepEqual(answer('codex', event, () => true), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: 'jobrun -- bun run check' } } })
  for (const other of [null, {}, { tool_name: 'Read', tool_input: {} }, { ...event, tool_input: { command: 'ls' } }]) assert.equal(answer('claude', other, idle), null)
})

test('installing keeps the hooks already there, once, and uninstalling gives them back', () => {
  const before = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }], PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'b' }] }] } }
  const after = withHook(before, 'claude')
  assert.equal(JSON.stringify(after).split(JSON.stringify(lineFor('claude'))).length, 2)
  assert.deepEqual(withHook(after, 'claude'), after)
  assert.deepEqual(withHook(after), before)
  assert.deepEqual(withHook(withHook({ model: 'x' }, 'codex')), { model: 'x', hooks: {} })
})

test('advice comes from the limits and the memory left', () => {
  const status = { memory: { ...memory(), usableMb: 9_000 }, cpu: { cores: 12, load: 1 }, queue: { running: [], waiting: [] }, limits: [] }
  assert.deepEqual(adviceFor(status), [])
  const limits = [{ id: 'claude', name: 'Claude', agent: 'claude' as const, windows: [{ kind: '5h' as const, used: 84 }, { kind: 'week' as const, used: 97 }] }]
  const advice = adviceFor({ ...status, limits, memory: { ...memory(), usableMb: 500 } })
  assert.equal(advice.length, 3)
  assert.match(advice[0] ?? '', /no subagents/)
  assert.match(advice[1] ?? '', /almost spent/)
})

test('reads the options of run up to the command', () => {
  assert.deepEqual(parseRun(['-n', 'x', '--wait', '5', '--', 'bun', '-n']), { command: ['bun', '-n'], name: 'x', waitMs: 5_000, log: true })
  assert.deepEqual(parseRun(['bun', 'test', '--wait'])?.command, ['bun', 'test', '--wait'])
  for (const args of [[], ['--'], ['--what', '--', 'x'], ['--wait']]) assert.equal(parseRun(args), null)
  const gpuOptions = parseRun(['--gpu', 'auto', '--vram', '4096', '--', 'python', 'train.py'])
  assert.deepEqual([gpuOptions?.gpu, gpuOptions?.vramMb, gpuOptions?.command], ['auto', 4096, ['python', 'train.py']])
})

test('what is set aside follows a command that outgrows it', () => {
  assert.equal(reservationMb(null, 0), 2_048)
  assert.equal(reservationMb(null, 4_000), 6_000)
  assert.equal(reservationMb(3_000, 2_900), 3_000)
  assert.equal(reservationMb(3_000, 4_000), 5_000)
  // Under a ceiling, an unmeasured command runs beside others, and keeps what it may still take.
  assert.equal(reason({ order: 10, needMb: null, alone: false }, [ticket({})], memory(), 12), 'go')
  const growing = ticket({ needMb: null, currentMb: 6_000, reservedMb: 9_000 })
  assert.equal(growthMb([growing]), 3_000)
  assert.equal(reason({ order: 11, needMb: 8_000, alone: false }, [growing], memory(), 12), 'memory')
})

test('the ceiling gives what is free, and never less than was set aside', () => {
  assert.equal(ceilingMb(1_000, 2_048, memory({ availableMb: 9_500 })), 9_000)
  assert.equal(ceilingMb(1_000, 6_000, memory({ availableMb: 2_000 })), 6_000)
  assert.equal(ceilingMb(5_000, 4_000, memory({ availableMb: 1_000 })), 5_256)
})

test('the report counts waits, short estimates and commands the ceiling ended', () => {
  const entry = { at: 1, command: 'bun run build', waitedMs: 0, needMb: 1_000, reservedMb: 1_000, peakMb: 900, ms: 5, code: 0 }
  const text = reportText([entry, { ...entry, waitedMs: 60_000, needMb: null }, { ...entry, peakMb: 3_000, ceilingMb: 3_072, code: 137, hit: true }])
  assert.match(text, /3 queued runs, 1 never/)
  assert.match(text, /Waited: 1 runs/)
  assert.match(text, /set aside: 1/)
  assert.match(text, /ceiling: 1\n.*3\.0 GB {2}bun run build/)
})

test('a line the hook changed is still read as the one the agent wrote down', () => {
  const loop = `until ls ${'dist/'.repeat(38)}; do sleep 1; done`
  for (const command of ['cd app && bun run build 2>&1 | tail -5', `${loop}; bun run check; bun run build`])
    for (const run_in_background of [true, false]) {
      const changed = answer('claude', { tool_name: 'Bash', cwd: '/repo', tool_input: { command, run_in_background } }, () => true)
      const { updatedInput } = changed?.hookSpecificOutput as { updatedInput: { command: string } }
      assert.match(updatedInput.command, /jobrun/)
      assert.equal(cleanCommand(updatedInput.command), cleanCommand(command))
    }
})
