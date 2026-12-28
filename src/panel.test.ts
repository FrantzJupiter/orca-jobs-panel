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
    assert.equal(ui.find({ text: 'Waiting for server' }), null)
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    await ui.press({ text: 'Show 2 more jobs' })
    assert.ok(ui.find({ text: 'Waiting for server' }))
    assert.ok(ui.find({ text: 'Failed checkout spec' }))
    assert.equal(ui.find({ text: 'Completed registration spec' }), null)
    await ui.press({ label: 'Collapse Carrinho' })
    assert.ok(ui.find({ text: 'Compiling app' }))
    assert.equal(ui.find({ text: 'Waiting for server' }), null)
    assert.equal(ui.find({ text: 'Failed checkout spec' }), null)
    await ui.press({ text: 'Show 1 more job' })
    assert.ok(ui.find({ text: 'Completed registration spec' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})
