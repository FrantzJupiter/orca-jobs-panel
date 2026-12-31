import { defineCheck } from 'orca/testing'
import type { Job, Queue, UsageLine } from './protocol'

const MIN = 60_000
// Fixed, so the shots of each scenario stay the same.
const NOW = new Date(2026, 11, 8, 17, 10).getTime()

const base = (name: string, over: Partial<Job>): Job => ({
  path: `/logs/${name}`, kind: 'run', name, family: name.replace(/-\d.*$/, ''), dir: '/home/me/shop/logs',
  status: 'passed', startedAt: NOW - 20 * MIN, modifiedAt: NOW - 9 * MIN, size: 10, lastLine: '', steps: [], ...over
})

const running = base('ci-local-2026-12-08-170321', {
  status: 'running',
  startedAt: NOW - 7 * MIN,
  modifiedAt: NOW - 4_000,
  lastLine: '(pass) cart > keeps the total after a reload [5264.29ms]',
  expectedMs: 11 * MIN,
  steps: [
    { name: 'bun run build:packages', state: 'done', durationMs: 75_000, expectedMs: 80_000 },
    { name: 'scripts/check-brand.sh', state: 'done', durationMs: 0, expectedMs: 0 },
    { name: 'bun run lint', state: 'done', durationMs: 62_000, expectedMs: 65_000 },
    { name: 'bun run typecheck', state: 'done', durationMs: 82_000, expectedMs: 78_000 },
    { name: 'bun run check:i18n', state: 'done', durationMs: 1_000, expectedMs: 1_000 },
    { name: 'bun test', state: 'running', startedAt: NOW - 3 * MIN, expectedMs: 450_000 }
  ],
  estimate: { progress: 0.58, remainingMs: 270_000, endsAt: NOW + 270_000, overdue: false, basis: 'etapas medidas em 3 rodadas anteriores', weak: false, lowMs: 200_000, highMs: 380_000 }
})

const build = base('build-head.log', {
  kind: 'file', family: 'build-head', status: 'running', startedAt: NOW - 2 * MIN, modifiedAt: NOW - 3 * MIN + 30_000,
  lastLine: 'Compiling shop-desktop v1.4.0', expectedMs: 7 * MIN,
  estimate: { progress: 0.3, remainingMs: 5 * MIN, endsAt: NOW + 5 * MIN, overdue: false, basis: 'mediana de 2 rodadas anteriores', weak: true, lowMs: 4 * MIN, highMs: 6 * MIN }
})

const claudeCore = { id: 'claude:16653', label: 'Claude · shop', agent: 'claude' as const, sessionId: 's-core', title: 'Botão primário no checkout' }
const codexDesign = { id: 'codex:20111', label: 'Codex · design-system', agent: 'codex' as const, sessionId: 's-design', title: 'Exportar tokens de design' }
running.session = claudeCore

const exe = base('proc', {
  kind: 'file', source: 'process', pid: 22858, path: 'proc:22858@1', name: 'bun run tauri build --no-bundle', family: 'bun run tauri build',
  dir: '/home/me/design-system', status: 'running', startedAt: NOW - 5 * MIN, modifiedAt: NOW, session: codexDesign,
  lastLine: '', expectedMs: 9 * MIN,
  steps: [
    { name: 'generate:icons', state: 'done', durationMs: 4_000, expectedMs: 4_000 },
    { name: 'build:packages', state: 'done', durationMs: 71_000, expectedMs: 68_000 },
    { name: 'vite build', state: 'done', durationMs: 38_000, expectedMs: 40_000 },
    { name: 'cargo build', state: 'running', startedAt: NOW - 90_000, expectedMs: 240_000 },
    { name: 'bundle', state: 'pending', expectedMs: 20_000 }
  ],
  estimate: { progress: 0.36, remainingMs: 4 * MIN, endsAt: NOW + 4 * MIN, overdue: false, basis: 'mediana de 1 rodada anterior', weak: true, lowMs: 3 * MIN, highMs: 6 * MIN }
})

const failed = base('ci-local-2026-12-08-164105', {
  status: 'failed', startedAt: NOW - 29 * MIN, modifiedAt: NOW - 18 * MIN, expectedMs: 11 * MIN,
  lastLine: 'CI local: 1 comando(s) falharam; não faça push.',
  steps: [
    { name: 'bun run build:packages', state: 'done', durationMs: 85_000 },
    { name: 'bun run lint', state: 'done', durationMs: 67_000 },
    { name: 'bun test', state: 'failed', durationMs: 442_000 }
  ]
})

// Stopped on purpose: neutral, the step cut short marked, the rest never ran. Not a failure.
const cancelled = base('ci-local-2026-12-09-152805', {
  status: 'cancelled', startedAt: NOW - 8 * MIN, modifiedAt: NOW - 4 * MIN, expectedMs: 13 * MIN,
  lastLine: 'CI local: cancelado.',
  steps: [
    { name: 'bun run build:packages', state: 'done', durationMs: 88_000 },
    { name: 'scripts/check-brand.sh', state: 'done', durationMs: 0 },
    { name: 'bun run lint', state: 'done', durationMs: 70_000 },
    { name: 'bun run typecheck', state: 'cancelled' },
    { name: 'bun run check:test-types', state: 'skipped' }
  ]
})
cancelled.title = 'CI local (lint, tipos e testes)'

const passed = base('build-desktop.log', { kind: 'file', family: 'build-desktop', startedAt: NOW - 3 * 24 * 60 * MIN, modifiedAt: NOW - 3 * 24 * 60 * MIN + 6 * MIN })

failed.session = claudeCore
running.title = 'CI local (lint, tipos e testes)'
build.title = 'Build do app (HEAD)'
failed.title = 'CI local (lint, tipos e testes)'
passed.title = 'Build do app desktop'
passed.tally = { passed: 3, failed: 0, total: 3, unit: 'steps' }

exe.title = 'Build do app desktop'
failed.tally = { passed: 2, failed: 1, total: 3, unit: 'steps' }
failed.tests = { passed: 16170, failed: 3, total: 16173, unit: 'tests' }
failed.reason = '(fail) checkout > keeps the coupon when payment fails [12.31ms]'
running.tally = { passed: 5, failed: 0, total: 6, unit: 'steps' }

// A process that writes no log: it ended, and nothing says how.
const pulled = base('proc', {
  kind: 'file', source: 'process', pid: 23001, path: 'proc:23001@1', name: 'scripts/sync.sh', family: 'scripts/sync.sh',
  dir: '/home/me/design-system', status: 'ended', startedAt: NOW - 14 * MIN, modifiedAt: NOW - 13 * MIN, lastLine: '', steps: []
})
pulled.title = 'Sincronizar dependências'

// A first run: nothing to compare with, so no bar value and no total.
const first = base('proc', {
  kind: 'file', source: 'process', pid: 22900, path: 'proc:22900@1', name: 'bun run tauri build', family: 'bun run tauri build first',
  dir: '/home/me/design-system', status: 'running', startedAt: NOW - 3 * MIN, modifiedAt: NOW, session: codexDesign, lastLine: '',
  steps: [
    { name: 'generate:icons', state: 'done', durationMs: 4_000 },
    { name: 'build:packages', state: 'done', durationMs: 71_000 },
    { name: 'build · core', state: 'running', startedAt: NOW - 20_000 }
  ]
})
first.title = 'Build do app desktop'

// Commands an agent described: what they are for is the title, the kind of work goes under it.
const asked = (title: string, minutesAgo: number, over: Partial<Job>): Job =>
  base(title, {
    kind: 'file', source: 'process', path: `proc:${title}`, output: '/tmp/x.output', dir: '/home/me/shop', where: 'shop', title, what: 'Comando', work: 'command',
    startedAt: NOW - (minutesAgo + 1) * MIN, modifiedAt: NOW - minutesAgo * MIN, session: claudeCore, ...(over.status === 'running' ? {} : { exitCode: 0 }), ...over
  })
const conversation = [
  asked('Start the front and probe the login page', 0, { status: 'running', what: 'Servidor', work: 'server', pid: 4100, asked: 'bunx vite --port 5183 --strictPort', lastLine: 'Local: http://localhost:5183/' }),
  asked('Wait for the API to answer', 0, { status: 'running', what: 'Espera', work: 'wait', pid: 4101 }),
  asked('Run the login and checkout specs', 3, {
    status: 'failed', exitCode: 1, what: 'Testes e2e (Playwright)', work: 'test', asked: 'bun run test tests/e2e/login.spec.ts tests/e2e/checkout.spec.ts', expectedMs: 50_000,
    tally: { passed: 11, failed: 1, total: 12, unit: 'tests' }, reason: "Error: expect(locator).toBeVisible() failed: getByRole('button', { name: 'Entrar' })"
  }),
  asked('Capture before and after screens', 8, { what: 'Navegador', work: 'browser', where: 'tmp/shots' }),
  asked('Inventory the primary buttons', 12, { helper: 'Explore' }),
  asked('List local branches ahead of main', 14, { status: 'ended', exitCode: 1, what: 'Consulta', work: 'lookup' })
]

const HOUR = 60 * MIN
const usage: { lines: UsageLine[] } = { lines: [
  { id: 'claude', name: 'Claude', agent: 'claude', windows: [{ kind: '5h', used: 4, resetsAt: Date.now() + 4 * HOUR }, { kind: 'week', used: 19, resetsAt: Date.now() + 100 * HOUR }] },
  { id: 'codex', name: 'Codex', agent: 'codex', windows: [{ kind: '5h', used: 84, resetsAt: Date.now() + 2 * HOUR }, { kind: 'week', used: 97, resetsAt: Date.now() + 50 * HOUR }] },
  { id: 'gemini', name: 'Gemini', agent: 'other', windows: [{ kind: '5h', used: 0 }, { kind: 'week', used: 25, resetsAt: Date.now() + 60 * HOUR }] }
] }

// The key is left out: a request's answer is JSON, which has no `undefined`.
const { estimate: _, ...plain } = exe
const withoutEstimate = { ...plain, title: 'Desktop app build' }

const queue: Queue = { usableMb: 3380, gpu: { name: 'RTX 4090', freeMb: 8192, totalMb: 24576 }, entries: [
  { pid: 1, title: 'CI local (lint, tipos e testes)', who: 'Claude · shop', state: 'running', since: NOW - 7 * MIN, leftMs: 270_000, usedMb: 4200, reservedMb: 5200, expectedMs: 11 * MIN, command: 'scripts/ci-local.sh --all', cwd: '/home/me/shop' },
  { pid: 2, title: 'Build do app desktop', who: 'Codex · design-system', state: 'waiting', since: Date.now() - 3 * MIN, order: Date.now() - 3 * MIN, usedMb: 0, reason: 'gpu-memory', needMb: 6350, resource: 'gpu', vramMb: 12 * 1024 },
  { pid: 3, title: 'eval-fig.sh find Button', state: 'waiting', since: Date.now() - MIN, usedMb: 0, reason: 'ahead', needMb: 4300 }
] }

export default defineCheck({
  queue: {
    locale: 'pt-BR', theme: 'dark', requests: {
      'jobs.locale': { ok: true }, 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.list': { jobs: [running], dirs: ['/logs'], readAt: NOW, queue, machine: {
        cpuPercent: 28, ram: { usedMb: 11_366, totalMb: 24_576 },
        gpu: { name: 'NVIDIA GeForce RTX', utilization: 63, freeMb: 4_096, totalMb: 6_144 }
      } }
    }
  },
  queueEnglish: {
    locale: 'en-US', theme: 'light', requests: {
      'jobs.locale': { ok: true }, 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.list': { jobs: [], dirs: ['/logs'], readAt: NOW, queue: { ...queue, gpu: undefined }, machine: {
        cpuPercent: 15, ram: { usedMb: 7_424, totalMb: 16_384 }
      } }
    }
  },
  usage: { locale: 'pt-BR', theme: 'dark', requests: { 'jobs.locale': { ok: true }, 'jobs.list': { jobs: [], dirs: ['/logs'], readAt: NOW }, 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true } } },
  usageEnglish: { locale: 'en-US', theme: 'light', requests: { 'jobs.locale': { ok: true }, 'jobs.list': { jobs: [], dirs: ['/logs'], readAt: NOW }, 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true } } },
  lightEnglish: {
    locale: 'en-US',
    theme: 'light',
    requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.locale': { ok: true },
      'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [
        withoutEstimate,
        ...conversation
      ], finishedCount: 18 },
      'jobs.tail': { text: '1 failed\n11 passed (48.2s)', file: 'x.output' }
    }
  },
  selectedConversation: {
    locale: 'pt-BR',
    theme: 'dark',
    persisted: { plugin: { scope: 'conversation', conversation: claudeCore.sessionId } },
    requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.locale': { ok: true },
      'jobs.history': {
        dirs: ['/logs'], readAt: NOW, jobs: conversation.slice(0, 3), page: 0, pages: 2, matches: 6,
        finishedCount: 16, counts: { running: 2, failed: 1, completed: 4 },
        conversations: { page: 0, pages: 1, selected: claudeCore.sessionId, options: [
          { value: claudeCore.sessionId, label: claudeCore.title },
          { value: codexDesign.sessionId, label: codexDesign.title }
        ] }
      }
    }
  },
  darkPortuguese: {
    locale: 'pt-BR',
    theme: 'dark',
    requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.locale': { ok: true },
      'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [running], finishedCount: 5 }
    }
  },
  cleanupFailed: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { jobs: [passed], dirs: ['/logs'], readAt: NOW, cleanupError: '/repo/scripts/logs-clean.sh: Permission denied' } } },
  empty: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { jobs: [], dirs: ['/logs'], readAt: NOW } } },
  jobs: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs', '/jobs'], readAt: NOW, jobs: [exe, running, build, failed, passed] } } },
  conversation: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: conversation }, 'jobs.tail': { text: '1 failed\n11 passed (48.2s)', file: 'x.output' } } },
  onlyLookups: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: conversation.slice(-1) } } },
  cancelled: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [cancelled, failed, passed, pulled] } } },
  completed: {
    persisted: { plugin: { tab: 'completed' } },
    requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [running, failed, cancelled, passed, pulled] } }
  },
  emptyOutput: {
    persisted: { plugin: { open: passed.path, tab: 'completed' } },
    requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true },
      'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [passed] },
      'jobs.tail': { text: '', file: passed.name }
    }
  },
  firstRun: { requests: { 'usage.get': usage, 'jobs.pause': { ok: true }, 'jobs.beats': { ok: true }, 'jobs.list': { dirs: ['/logs'], readAt: NOW, jobs: [first] } } }
})
