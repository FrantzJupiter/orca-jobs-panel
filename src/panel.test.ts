import { assert, mockHost, mount, test } from 'orca/testing'
import { JobHistory } from './history'
import * as panel from './panel'
import type { HistoryListing, Job, Session } from './protocol'

const now = Date.now()
const alpha = { id: 'a', label: 'Claude · Loja', title: 'Carrinho', agent: 'claude' } satisfies Session
const beta = { id: 'b', label: 'Codex · Loja', title: 'Cadastro', agent: 'codex' } satisfies Session

function finished(name: string, session: Session): Job {
  return {
    kind: 'file', name, title: name, family: name, command: 'revisão', session,
    dir: '/logs', path: `/logs/${name}.log`, key: name, startedAt: now - 120_000, modifiedAt: now - 20_000,
    steps: [], size: 10, lastLine: '', status: 'failed'
  }
}

test('chooses a conversation and searches its paged history before switching back to all', async () => {
  const jobs = [finished('Falha cadastro', beta), finished('Falha carrinho recente', alpha), finished('Falha carrinho antiga', alpha)]
  const base = { jobs: jobs.slice(0, 1), dirs: ['/logs'], readAt: now, finishedCount: 3 }
  const history = new JobHistory(jobs, 1, 'pt')
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': base,
    'jobs.history': (request) => JSON.parse(JSON.stringify({ ...base, ...history.find(request) })) as HistoryListing
  } }) })
  try {
    assert.equal(ui.find({ text: 'Falha cadastro' }), null)
    await ui.press({ label: 'Abrir Cadastro' })
    assert.ok(ui.find({ text: 'Falha cadastro' }))
    await ui.press({ text: 'Esta conversa' })
    assert.ok(ui.find({ label: 'Escolher conversa' }))
    assert.equal(ui.find({ text: 'Falha cadastro' }), null)
    await ui.select({ label: 'Escolher conversa' }, alpha.id)
    assert.equal(ui.find({ text: 'Falha carrinho recente' }), null)
    await ui.press({ text: 'Ver mais 1 job' })
    assert.ok(ui.find({ text: 'Falha carrinho recente' }))
    await ui.type({ label: 'Buscar no histórico' }, 'REVISAO', { submit: true })
    await ui.press({ text: 'Próxima' })
    assert.ok(ui.find({ text: 'Falha carrinho antiga' }))
    await ui.press({ text: 'Todas as conversas' })
    assert.ok(ui.find({ text: 'Falha cadastro' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('keeps the active job visible while other jobs start collapsed in each conversation', async () => {
  const jobs: Job[] = [
    { ...finished('Compiling app', alpha), status: 'running' },
    { ...finished('Waiting for server', alpha), status: 'running', work: 'wait' },
    finished('Failed checkout spec', alpha),
    { ...finished('Completed registration spec', beta), status: 'passed' }
  ]
  const ui = await mount(panel, { locale: 'en-US', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': { jobs, dirs: ['/logs'], readAt: now, finishedCount: 2 }
  } }) })
  try {
    assert.ok(ui.find({ text: 'Compiling app' }))
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    await ui.press({ text: 'Show 1 more job' })
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.ok(ui.find({ text: 'Failed checkout spec' }))
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    await ui.press({ label: 'Collapse Carrinho' })
    assert.ok(ui.find({ text: 'Compiling app' }))
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    await ui.press({ label: 'Expand Cadastro' })
    assert.ok(ui.find({ text: 'Completed registration spec' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('pressing a conversation opens it, and the totals filter the list', async () => {
  // Left out rather than undefined: the host accepts only JSON.
  const { session: _, ...outside } = finished('Backup noturno', alpha)
  const jobs: Job[] = [
    outside,
    { ...finished('Completed registration spec', beta), status: 'passed' }
  ]
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': { jobs, dirs: ['/logs'], readAt: now, finishedCount: 2 }
  } }) })
  try {
    assert.ok(ui.find({ text: 'Terminal, rotina ou aplicativo' }))
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    // The four totals come first, then the conversations, newest start first.
    const item = (index: number) => {
      const found = ui.findAll({ type: 'ListItem' })[index]
      assert.ok(found)
      return found
    }
    const headers = ui.findAll({ type: 'List' }).map((list) => list.props.label)
    await ui.press(item(headers.indexOf('Cadastro')))
    assert.ok(ui.find({ text: 'Completed registration spec' }))
    await ui.press(item(headers.indexOf('Filtro: Falhas')))
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    assert.ok(ui.find({ text: 'Fora de um agente' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('a job that ends stays in sight before it folds', async () => {
  const done = { ...finished('Compiling app', alpha), status: 'passed' } satisfies Job
  let jobs: Job[] = [{ ...done, status: 'running' }, finished('Failed checkout spec', alpha)]
  const ui = await mount(panel, { locale: 'en-US', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': () => ({ jobs, dirs: ['/logs'], readAt: now, finishedCount: 1 })
  } }) })
  try {
    jobs = [done, finished('Failed checkout spec', alpha)]
    await ui.press({ label: 'Refresh' })
    assert.ok(ui.find({ text: 'Compiling app' }))
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('a job that starts grows in, unless animations are off', async () => {
  for (const animations of [true, false]) {
    const first = { ...finished('Compiling app', alpha), status: 'running' } satisfies Job
    let jobs: Job[] = [first]
    const ui = await mount(panel, { locale: 'en-US', host: mockHost({ settings: { animations }, requests: {
      'jobs.locale': { ok: true },
      'jobs.list': () => ({ jobs, dirs: ['/logs'], readAt: now, finishedCount: 0 })
    } }) })
    try {
      jobs = [{ ...finished('Running checks', beta), status: 'running' }, first]
      await ui.press({ label: 'Refresh' })
      assert.ok(ui.find({ text: 'Compiling app' }))
      if (!animations) assert.ok(ui.find({ text: 'Running checks' }))
      await new Promise((resolve) => setTimeout(resolve, 400))
      await ui.settled()
      assert.ok(ui.find({ text: 'Running checks' }))
      assert.deepEqual(ui.errors, [])
      assert.deepEqual(ui.warnings, [])
    } finally {
      await ui.unmount()
    }
  }
})

test('a job that goes on after a step failed is not drawn as an ended failure', async () => {
  const job: Job = {
    ...finished('Checks', alpha), status: 'running', modifiedAt: now,
    steps: [{ name: 'lint', state: 'done', durationMs: 1_000 }, { name: 'e2e', state: 'failed', durationMs: 2_000 }],
    tally: { passed: 1, failed: 1, total: 2, unit: 'steps' }
  }
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': { jobs: [job], dirs: ['/logs'], readAt: now, finishedCount: 0 }
  } }) })
  try {
    assert.ok(ui.find({ text: 'Já teve falha, mas continua rodando' }))
    assert.equal(ui.find({ text: '▶' })?.props.tone, 'warning')
  } finally {
    await ui.unmount()
  }
})

interface Drawn { type: string; props?: Record<string, unknown>; children?: (Drawn | string)[] }

/** The colours of each side bar, top to bottom, with '-' for the space between two of them. */
function sideBars(node: unknown): unknown[][] {
  if (typeof node !== 'object' || node === null) return []
  const { props, children = [] } = node as Drawn
  if (props?.width === 4) {
    return [(children as Drawn[]).map((slice) => slice.props?.height === 1 ? '-' : (slice.children?.[0] as Drawn).props?.border)]
  }
  return children.flatMap(sideBars)
}

test('side bars show each step of a running job and each job of a conversation', async () => {
  const running: Job = {
    ...finished('Checks', alpha), status: 'running', startedAt: now - 10_000, modifiedAt: now,
    steps: [{ name: 'lint', state: 'done' }, { name: 'types', state: 'running' }, { name: 'e2e', state: 'pending' }]
  }
  const partly: Job = { ...finished('Specs', alpha), startedAt: now - 60_000, status: 'passed', tally: { passed: 7, failed: 1, total: 8, unit: 'steps' } }
  const failedStep: Job = {
    ...finished('Nightly', alpha), startedAt: now - 90_000, status: 'passed',
    steps: [{ name: 'lint', state: 'done' }, { name: 'e2e', state: 'failed' }, { name: 'upload', state: 'skipped' }]
  }
  const passed: Job = { ...finished('Build', alpha), status: 'passed' }
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ settings: { animations: false }, requests: {
    'jobs.locale': { ok: true },
    'jobs.list': { jobs: [passed, partly, running, failedStep], dirs: ['/logs'], readAt: now, finishedCount: 3 }
  } }) })
  try {
    await ui.press({ label: 'Abrir Carrinho' })
    assert.deepEqual(sideBars(ui.tree()), [
      ['accent', '-', 'danger', 'danger', '-', 'success'],
      ['success', '-', 'accent', '-', true],
      ['success'],
      ['danger'],
      ['success', '-', 'danger', '-', true]
    ])
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('a long side bar keeps the share of each colour and never drops one', () => {
  const many = panel.slicesOf([...Array<'success'>(59).fill('success'), 'danger'])
  assert.equal(many.filter((tone) => tone === 'danger').length, 1)
  assert.ok(many.length <= 14)
  assert.deepEqual(panel.slicesOf(['danger', undefined]), ['danger', undefined])
})

test('the bar of a job without an estimate fills and empties from the left in a loop, and only then', async () => {
  /** What the bar shows once the loop was given `passes` pauses: Orca's tests need a panel at rest to read it. */
  const barAfter = async (passes: number, job: Partial<Job>, animations = true) => {
    let pauses = 0
    const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ settings: { animations }, requests: {
      'jobs.locale': { ok: true },
      'jobs.pause': async ({ ms }: { ms: number }) => {
        // Only the loop's own moments count, not the frames it waits for other renders.
        if (ms < 40 || ++pauses < passes) await new Promise((resolve) => setTimeout(resolve, ms))
        return { ok: true as const }
      },
      'jobs.list': { jobs: [{ ...finished('Compiling app', alpha), status: 'running', modifiedAt: now, ...job }], dirs: ['/logs'], readAt: now, finishedCount: 0 }
    } }) })
    try {
      for (let turn = 0; turn < 60 && pauses < passes; turn++) await new Promise((resolve) => setTimeout(resolve, 10))
      // A render asked for less than 16 ms after the last one waits on a timer.
      await new Promise((resolve) => setTimeout(resolve, 40))
      await ui.settled()
      assert.deepEqual(ui.errors, [])
      assert.deepEqual(ui.warnings, [])
      return { bars: ui.findAll({ type: 'Progress' }).map((bar) => bar.props.value), pauses, spins: ui.find({ type: 'Spinner' }) !== null }
    } finally {
      await ui.unmount()
    }
  }
  const bars = []
  for (const passes of [1, 2, 3, 4, 5]) bars.push((await barAfter(passes, {})).bars)
  // The last one is emptying: an empty stretch, then what is left of the full bar.
  assert.deepEqual(bars, [[0], [40], [75], [100], [0, 100]])
  assert.deepEqual(await barAfter(0, {}, false), { bars: [0], pauses: 0, spins: true })
  assert.deepEqual(await barAfter(0, { steps: [{ name: 'lint', state: 'done' }, { name: 'e2e', state: 'pending' }] }), { bars: [50], pauses: 0, spins: false })
  assert.equal((await barAfter(0, { status: 'passed' })).pauses, 0)
})
