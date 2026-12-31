import { assert, mockHost, mount, test } from 'orca/testing'
import { JobHistory } from './history'
import * as panel from './panel'
import type { HistoryListing, Job, Queue, Session, UsageLine } from './protocol'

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

/** Presses the block a list names: each list of the panel holds one, and the whole of it answers. */
async function pressBlock(ui: Awaited<ReturnType<typeof mount>>, label: string): Promise<void> {
  const index = ui.findAll({ type: 'List' }).findIndex((list) => list.props.label === label)
  const block = ui.findAll({ type: 'ListItem' })[index]
  assert.ok(block, `no block "${label}"`)
  await ui.press(block)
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
    await pressBlock(ui, 'Abrir Cadastro')
    assert.ok(ui.find({ text: 'Falha cadastro' }))
    await ui.press({ text: 'Esta conversa' })
    assert.ok(ui.find({ label: 'Escolher conversa' }))
    assert.equal(ui.find({ text: 'Falha cadastro' }), null)
    await ui.select({ label: 'Escolher conversa' }, alpha.id)
    assert.equal(ui.find({ text: 'Falha carrinho recente' }), null)
    await pressBlock(ui, 'Abrir Carrinho')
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
    await pressBlock(ui, 'Expand Carrinho')
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.ok(ui.find({ text: 'Failed checkout spec' }))
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    await pressBlock(ui, 'Collapse Carrinho')
    assert.ok(ui.find({ text: 'Compiling app' }))
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    await pressBlock(ui, 'Expand Cadastro')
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
    await pressBlock(ui, 'Abrir Cadastro')
    assert.ok(ui.find({ text: 'Completed registration spec' }))
    await pressBlock(ui, 'Filtro: Falhas')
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
      'jobs.list': () => ({ jobs, dirs: ['/logs'], readAt: now, finishedCount: 0 }),
      'jobs.refresh': () => ({ jobs, dirs: ['/logs'], readAt: now, finishedCount: 0 })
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
    assert.ok(!ui.find({ text: 'Falhou' }))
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

test('side bars show each step of a job, and the name of its conversation has none', async () => {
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
    await pressBlock(ui, 'Abrir Carrinho')
    assert.deepEqual(sideBars(ui.tree()), [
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

/** The stretches of each thin bar, left to right: each one's width, then `on` for the white fill or `grey`. */
function stretches(node: unknown): string[] {
  if (typeof node !== 'object' || node === null) return []
  const { props, children = [] } = node as Drawn
  const parts = children as Drawn[]
  if (props?.direction === 'row' && props.paddingY === 'xs' && parts.length === 3 && parts[2]?.props?.grow) {
    return parts.slice(0, 2).map((part) => {
      const fill = part.children?.[0] as Drawn | undefined
      const kind = fill?.props?.direction === 'row' ? ' grey' : (fill?.children?.[0] as Drawn | undefined)?.props?.border === 'accent' ? ' on' : ''
      return `${String(part.props?.width).replace('%', '')}${kind}`
    })
  }
  return parts.flatMap(stretches)
}

test('the bar of a job without an estimate fills and then empties from the left, and only then', async () => {
  const open = async (job: Partial<Job>, animations = true) => {
    let laps = 0
    const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ settings: { animations }, requests: {
      'jobs.locale': { ok: true },
      'jobs.pause': async ({ ms }: { ms: number }) => {
        await new Promise((resolve) => setTimeout(resolve, ms))
        return { ok: true as const }
      },
      // Answered at once, so the loop stops there and the test gives the beats.
      'jobs.beats': () => {
        laps++
        return { ok: true as const }
      },
      'jobs.list': { jobs: [{ ...finished('Compiling app', alpha), status: 'running', modifiedAt: now, ...job }], dirs: ['/logs'], readAt: now, finishedCount: 0 }
    } }) })
    // The loop leaves room for the first renders.
    await new Promise((resolve) => setTimeout(resolve, 60))
    await ui.settled()
    return {
      ui,
      laps: () => laps,
      bars: () => stretches(ui.tree()),
      spins: () => ui.find({ type: 'Spinner' }) !== null
    }
  }
  const endless = await open({})
  try {
    assert.ok(endless.laps() > 0)
    const bars = []
    for (const step of [0, 4, 9, 10, 14, 19]) {
      // Beats closer together than a frame are left out.
      await new Promise((resolve) => setTimeout(resolve, 40))
      await endless.ui.post('jobs.beat', { step })
      bars.push(endless.bars())
    }
    // It fills from the left, then what is gone comes first and what is left of the full bar after.
    assert.deepEqual(bars, [['0', '10 grey'], ['0', '50 grey'], ['0', '100 grey'], ['10', '90 grey'], ['50', '50 grey'], ['100', '0 grey']])
    assert.deepEqual(endless.ui.errors, [])
    assert.deepEqual(endless.ui.warnings, [])
  } finally {
    await endless.ui.unmount()
  }
  for (const { job, animations, bars, spins } of [
    { job: {}, animations: false, bars: ['0', '0 grey'], spins: true },
    { job: { steps: [{ name: 'lint', state: 'done' }, { name: 'e2e', state: 'pending' }] }, animations: true, bars: ['0', '50 on'], spins: false },
    { job: { work: 'server' }, animations: true, bars: ['0', '0 grey'], spins: false },
    { job: { status: 'passed' }, animations: true, bars: [], spins: false }
  ] satisfies { job: Partial<Job>; animations: boolean; bars: string[]; spins: boolean }[]) {
    const still = await open(job, animations)
    try {
      assert.deepEqual({ bars: still.bars(), spins: still.spins(), laps: still.laps() }, { bars, spins, laps: 0 })
    } finally {
      await still.ui.unmount()
    }
  }
})

test('a refresh button turns while it reads and then says how it went', async () => {
  let fails = false
  let usageFails = false
  let slow = 0
  const later = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
  const line: UsageLine = { id: 'claude', name: 'Claude', agent: 'claude', windows: [{ kind: '5h', used: 30 }], readAt: now }
  const ui = await mount(panel, { locale: 'en-US', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': () => fails ? Promise.reject(new Error('worker gone')) : later({ jobs: [], dirs: ['/logs'], readAt: now, finishedCount: 0 }, slow),
    'jobs.refresh': () => fails ? Promise.reject(new Error('worker gone')) : later({ jobs: [], dirs: ['/logs'], readAt: now, finishedCount: 0 }, slow),
    'jobs.pause': ({ ms }) => later({ ok: true } as const, ms),
    'usage.get': { lines: [line] },
    'usage.refresh': () => ({ lines: [line], failed: usageFails })
  } }) })
  const icons = () => ui.findAll({ type: 'IconButton' }).map(({ props }) => props.icon)
  /** What the button goes through, from the press until it is back to its icon. */
  const press = async (label: string) => {
    const seen: string[] = []
    let over = false
    const pressed = ui.press({ label }).then(() => ui.settled())
    const watching = (async () => {
      const until = Date.now() + 8_000
      while (!over && Date.now() < until) {
        const shown = ui.findAll({ type: 'Spinner' }).length ? 'spinner' : icons().find((icon) => icon === 'check' || icon === 'warning') ?? 'idle'
        if (seen.at(-1) !== shown) seen.push(String(shown))
        over = shown === 'idle' && seen.some((state) => state !== 'idle')
        await later(null, 15)
      }
    })()
    await Promise.all([pressed, watching])
    return seen.filter((state) => state !== 'idle')
  }
  try {
    slow = 100
    assert.deepEqual(await press('Refresh'), ['spinner', 'check'])
    assert.deepEqual(await press('Refresh limits'), ['spinner', 'check'])
    usageFails = true
    assert.deepEqual(await press('Refresh limits'), ['spinner', 'warning'])
    assert.ok(ui.find({ text: 'Claude' }))
    // It asks three times, 1.5 s apart, before it complains. By then the press has settled, and the test
    // panel draws again only when asked. Drawing waits for the pause that keeps the warning: look before it ends.
    fails = true
    await ui.press({ label: 'Refresh' })
    await later(null, 3_200)
    const drawn = ui.rerender()
    await later(null, 100)
    assert.ok(icons().includes('warning'))
    assert.ok(ui.find({ type: 'Callout' }))
    await drawn
    await later(null, 1_000)
    await ui.rerender()
    assert.ok(!icons().includes('warning'))
    assert.ok(ui.find({ type: 'Callout' }))
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('a task is one card under its state, and the queue opens with a press', async () => {
  const running: Job = { ...finished('Building', alpha), status: 'running', modifiedAt: now }
  const entry = { pid: 1, title: 'Building', state: 'running', command: 'bun run build --all', since: now, usedMb: 900 } as const
  const waits = { pid: 2, title: 'Checking types', who: 'Codex · Loja', state: 'waiting', since: now, usedMb: 0, reason: 'memory', needMb: 6144 } as const
  let queue: Queue = { usableMb: 3072, entries: [entry] }
  const moves: unknown[] = []
  const stops: unknown[] = []
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ settings: { animations: false }, requests: {
    'jobs.locale': { ok: true },
    'jobs.list': () => ({ jobs: [running, finished('Specs', beta)], dirs: ['/logs'], readAt: now, finishedCount: 1, queue }),
    'jobs.refresh': () => ({ jobs: [running, finished('Specs', beta)], dirs: ['/logs'], readAt: now, finishedCount: 1, queue }),
    'jobs.queue.move': (request) => { moves.push(request); return { moved: true } },
    'jobs.queue.stop': (request) => { stops.push(request); return { stopped: 1 } },
    'jobs.queue.pause': ({ paused }) => { queue = { ...queue, paused }; return { paused } }
  } }) })
  try {
    assert.ok(ui.find({ text: 'Em andamento' }))
    assert.ok(ui.find({ text: 'Histórico' }))
    // Closed while nothing waits, and there all the same.
    assert.ok(ui.find({ text: '1 rodando' }))
    assert.equal(ui.find({ label: 'Fechar a fila' }), null)
    await ui.press({ text: 'Pausar fila' })
    assert.ok(ui.find({ text: 'Fila pausada' }))
    await ui.press({ text: 'Retomar fila' })
    queue = { usableMb: 3072, entries: [entry, { ...waits, pid: 3, title: 'Bundling assets' }, waits] }
    await ui.press({ label: 'Atualizar' })
    await ui.press({ label: 'Mover Checking types para cima' })
    assert.deepEqual(moves, [{ pid: 2, order: now, direction: 'up' }])
    await ui.press({ label: 'Cancelar Checking types' })
    assert.deepEqual(stops, [{ pid: 2, order: now }])
    assert.ok(ui.find({ text: 'Precisa de 6,0 GB, há 3,0 GB' }))
    await pressBlock(ui, 'Ver detalhes de Checking types')
    assert.ok(ui.find({ text: 'Memória necessária' }))
    await pressBlock(ui, 'Fechar a fila')
    assert.equal(ui.find({ text: 'Precisa de 6,0 GB, há 3,0 GB' }), null)
    queue = { usableMb: 3072, entries: [] }
    await ui.press({ label: 'Atualizar' })
    assert.ok(ui.find({ text: 'Vazia' }))
    // One block holds the whole job, progress included, and its controls stay outside of it.
    assert.equal(ui.find({ text: 'Comando' }), null)
    await pressBlock(ui, 'Ver detalhes de Building')
    assert.ok(ui.find({ text: 'Comando' }))
    for (const block of ui.findAll({ type: 'ListItem' })) {
      assert.ok(!/"type":"(Icon)?Button"/.test(JSON.stringify(block)))
    }
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('a running job with no process to stop can be taken off the list', async () => {
  const job = { ...finished('Orphan tour', alpha), source: 'process', status: 'running' } satisfies Job
  let jobs: Job[] = [job]
  let asked: string[] = []
  const ui = await mount(panel, { locale: 'pt-BR', host: mockHost({ requests: {
    'jobs.locale': { ok: true },
    'jobs.list': () => ({ jobs, dirs: ['/logs'], readAt: now, finishedCount: 0 }),
    'jobs.tail': { text: '', file: 'process' },
    'jobs.dismiss': ({ keys }) => {
      asked = keys
      jobs = []
      return { hidden: keys.length }
    }
  } }) })
  try {
    await pressBlock(ui, 'Ver detalhes de Orphan tour')
    assert.equal(ui.find({ text: 'Parar' }), null)
    await ui.press({ text: 'Tirar da lista' })
    assert.deepEqual(asked, [job.key])
    assert.equal(ui.find({ text: 'Orphan tour' }), null)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})
