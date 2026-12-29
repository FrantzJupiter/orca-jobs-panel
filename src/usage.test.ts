import { assert, test } from 'orca/testing'
import { resetTime } from './format'
import { ringOf } from './panel'
import { antigravityUsage, orcaCommand, orcaUsage, readUsage } from './usage'

const orca = { ok: true, result: { rateLimits: {
  claude: { status: 'ok', session: { usedPercent: 12.6, resetsAt: 1_800_000_000_000 }, weekly: { usedPercent: 17 }, monthly: null },
  codex: { status: 'ok', session: { usedPercent: 100 }, weekly: null },
  grok: { status: 'unavailable', session: null, weekly: null, error: 'Not signed in' },
  claudeTarget: { runtime: 'host' }
} } }
const antigravity = { command: { data: { groups: [
  { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.75 }, { window: '5h', remaining_fraction: 1, reset_time: '2026-12-29T02:00:00Z' }] },
  { name: 'Claude and GPT models', buckets: [{ window: '5h', remaining_fraction: 0.4 }] },
  { name: 'Empty', buckets: [] }
] } } }

test('reads the plans Orca knows and leaves out the ones without a reading', () => {
  assert.deepEqual(orcaUsage(orca), [
    { id: 'claude', name: 'Claude', agent: 'claude', windows: [{ kind: '5h', used: 13, resetsAt: 1_800_000_000_000 }, { kind: 'week', used: 17 }] },
    { id: 'codex', name: 'Codex', agent: 'codex', windows: [{ kind: '5h', used: 100 }] }
  ])
  for (const broken of [null, {}, { result: { rateLimits: [] } }]) assert.deepEqual(orcaUsage(broken), [])
})

test('reads Antigravity by model group, as used rather than remaining', () => {
  assert.deepEqual(antigravityUsage(antigravity).map(({ name, windows }) => [name, windows.map(({ kind, used }) => `${kind} ${used}`)]), [
    ['Gemini', ['5h 0', 'week 25']],
    ['AGY', ['5h 60']]
  ])
})

test('one source that fails does not hide the other', async () => {
  const lines = await readUsage((command) => command === 'agy' ? Promise.resolve(antigravity) : Promise.reject(new Error('no orca')))
  assert.deepEqual(lines.map(({ name }) => name), ['Gemini', 'AGY'])
})

test('never runs plain `orca` on Linux, where it is the screen reader', () => {
  assert.ok(orcaCommand('linux', () => true).endsWith('linux-orca-cli-shim/orca'))
  assert.equal(orcaCommand('linux', () => false), 'orca-ide')
})

test('a ring shows what is left: never empty while something remains, and coloured as its text', () => {
  assert.deepEqual([0, 1, 5, 6, 19, 20, 21, 99, 100].map((left) => ringOf(left).slice(-7, -4)), ['000', '002', '004', '006', '020', '020', '022', '098', '100'])
})

test('a reset is a time today, a weekday this week and a date after that', () => {
  const now = new Date(2026, 11, 29, 12, 0).getTime()
  const at = (...args: [number, number, number, number]) => new Date(2026, ...args).getTime()
  assert.equal(resetTime(at(11, 29, 16, 50), now), '16:50')
  assert.equal(resetTime(at(12, 3, 3, 0), now), 'dom 03:00')
  assert.equal(resetTime(at(12, 3, 3, 0), now, 'en'), 'Sun 3 AM')
  assert.equal(resetTime(at(12, 12, 3, 0), now), '12/01')
  assert.equal(resetTime(now, now), '')
})
