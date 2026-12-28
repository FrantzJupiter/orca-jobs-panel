// Readable titles for jobs: a log called `unit-parallel2-2026-12-09.log` or a process called
// `bun run tauri build --no-bundle` is shown as what it does. The rules are the `names` setting.
import { cleanCommand, skeleton, WORK_LABEL, workOf, type Work } from './command'
import { language } from './locale'
import type { Job } from './protocol'

/** `trecho = Título`, one per line; the first rule whose trecho is the longest match wins. */
const BUILT_IN_NAMES = [
  ['ci-local', 'CI local (lint, tipos e testes)', 'Local CI (lint, types and tests)'],
  ['tauri build', 'Build do app desktop', 'Desktop app build'],
  ['build-desktop-mcp', 'Build do app desktop + MCP', 'Desktop app + MCP build'],
  ['build-desktop', 'Build do app desktop', 'Desktop app build'],
  ['build-head', 'Build do app (HEAD)', 'App build (HEAD)'],
  ['rebuild', 'Rebuild do app', 'App rebuild'],
  ['unit-parallel', 'Testes unitários (paralelo)', 'Unit tests (parallel)'],
  ['unit', 'Testes unitários', 'Unit tests'],
  ['cloud-build', 'Build da nuvem', 'Cloud build'],
  ['cloud-rehearsal', 'Ensaio da nuvem', 'Cloud rehearsal'],
  ['integration', 'Integração', 'Integration'],
  ['cargo build', 'Compilação Rust', 'Rust build'],
  ['cargo test', 'Testes Rust', 'Rust tests'],
  ['playwright', 'Testes e2e (Playwright)', 'E2E tests (Playwright)'],
  ['vitest', 'Testes (Vitest)', 'Tests (Vitest)'],
  ['bun test', 'Testes (bun)', 'Tests (bun)'],
  ['bun run build', 'Build (bun)', 'Build (bun)'],
  ['docker build', 'Build de imagem Docker', 'Docker image build'],
  ['nightly', 'Rotina noturna', 'Nightly job'],
  ['twp-pull', 'Pull do TWP', 'TWP pull'],
  ['twp/pull', 'Pull do TWP', 'TWP pull']
] as const

export function namesForLocale(setting: string, locale: string): NameRule[] {
  const english = language(locale) === 'en'
  const defaults = BUILT_IN_NAMES.map(([match, pt, en]) => `${match} = ${english ? en : pt}`)
  return parseNames([setting, ...defaults].join('\n'))
}

export type NameRule = [match: string, title: string]

export function parseNames(setting: string): NameRule[] {
  return setting
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line): NameRule => {
      const at = line.indexOf('=')
      return [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]
    })
    .filter(([match, title]) => match && title)
    .sort((a, b) => b[0].length - a[0].length)
}

/** `unit-parallel2` → `Unit parallel2`, for what no rule names. */
function humanize(text: string): string {
  const words = text.replace(/\.[a-z]+$/, '').replace(/[-_]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : text
}

type Named = Pick<Job, 'name' | 'family' | 'command' | 'source'> & { dir?: string }

/** The rule that names a job, by the words that run: a path inside quoted code names nothing. */
export function ruleOf(job: Named, rules: NameRule[]): string | undefined {
  const words = skeleton(job.command ?? '')
  const haystack = (job.source === 'process' ? words || job.name : `${job.family} ${words} ${job.name}`).toLowerCase()
  return rules.find(([match]) => haystack.includes(match))?.[1]
}

/** The kind of work of a job, and how to say it: the rule's name when one matches. */
export function whatOf(job: Named, rules: NameRule[]): { work: Work; what: string } {
  const work = workOf(cleanCommand(job.command ?? job.name))
  return { work, what: ruleOf(job, rules) ?? WORK_LABEL[work] }
}

export function titleOf(job: Named, rules: NameRule[]): string {
  const rule = ruleOf(job, rules)
  if (rule) return rule
  // A process has only its command line; a log, or a wrapper's job, has the name it was given.
  return humanize(job.source === 'process' && job.command ? commandWords(job.command, job.dir) : job.family)
}

/** `twp/fig.sh find '1544:27868' 2>&1 | head` → `twp/fig.sh find 1544:27868`: what runs, without
 *  where its output goes, the commands it pipes into, or the shell's quotes. */
export function commandWords(command: string, dir?: string): string {
  const relative = dir && command.startsWith(`${dir}/`) ? command.slice(dir.length + 1) : command
  const named = relative.replace(/^("[^"]+"|'[^']+'|[^\s]+)(?=\s|$)/, (program) => {
    const path = program.replace(/^["']|["']$/g, '')
    return path.startsWith('/') ? path.slice(path.lastIndexOf('/') + 1) : program
  })
  const head = named.split(/\s*(?:\||;|&&|\|\||\d?>>?|<)\s*/)[0] ?? command
  return head.replace(/['"]/g, '').split(/\s+/).filter(Boolean).slice(0, 4).join(' ')
}
