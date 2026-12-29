// `longrun hooks install|uninstall|status`: adds the queue to Claude Code and Codex, beside the
// hooks already there. The line added never changes between versions (it calls a link), because Codex
// skips a hook whose text changed until the person trusts it again.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

export const AGENTS = ['claude', 'codex'] as const
export type Agent = (typeof AGENTS)[number]

const MARK = 'longrun-hook'
/** Its own guard: with the plugin removed the line does nothing. */
export const lineFor = (agent: Agent) => `: ${MARK}; L="$HOME/.local/bin/longrun"; [ ! -x "$L" ] || "$L" hook ${agent}`

export function configOf(agent: Agent): string {
  return agent === 'claude'
    ? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
    : join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json')
}

const isOurs = (hook: unknown) => isRecord(hook) && typeof hook.command === 'string' && hook.command.includes(MARK)

/** The configuration without our hook, and with it again when `agent` is given. Everything else stays. */
export function withHook(config: Json, agent?: Agent): Json {
  const hooks = isRecord(config.hooks) ? config.hooks : {}
  const groups = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  const others = groups.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return [group]
    const left = group.hooks.filter((hook) => !isOurs(hook))
    return left.length ? [{ ...group, hooks: left }] : []
  })
  const own = agent ? [{ matcher: '^Bash$', hooks: [{ type: 'command', command: lineFor(agent), timeout: 5 }] }] : []
  const next = [...others, ...own]
  const { PreToolUse: _, ...rest } = hooks
  const all = next.length ? { ...hooks, PreToolUse: next } : rest
  const { hooks: __, ...plain } = config
  return Object.keys(all).length || isRecord(config.hooks) ? { ...config, hooks: all } : plain
}

function load(path: string): Json {
  if (!existsSync(path)) return {}
  const config = JSON.parse(readFileSync(path, 'utf8')) as unknown
  if (!isRecord(config)) throw new Error(`${path} is not a JSON object`)
  return config
}

function change(agent: Agent, add: boolean): string {
  const link = configOf(agent)
  if (!existsSync(dirname(link))) return `${agent}: not installed here`
  const path = existsSync(link) ? realpathSync(link) : link
  const config = load(path)
  const next = withHook(config, add ? agent : undefined)
  if (JSON.stringify(next) === JSON.stringify(config)) return `${agent}: nothing to change`
  if (existsSync(path)) copyFileSync(path, `${path}.before-longrun`)
  writeFileSync(`${path}.longrun.tmp`, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(`${path}.longrun.tmp`, path)
  return `${agent}: ${add ? 'added to' : 'removed from'} ${path}`
}

/** Puts the commands in ~/.local/bin; a file of someone else's is left alone. */
function link(name: string, target: string): string {
  const path = join(homedir(), '.local', 'bin', name)
  let there: ReturnType<typeof lstatSync> | undefined
  try {
    there = lstatSync(path)
  } catch {
    // Nothing there.
  }
  if (there && !there.isSymbolicLink()) throw new Error(`${path} is not a link; move it first`)
  if (there && readlinkSync(path) === target) return `${path}: already linked`
  mkdirSync(dirname(path), { recursive: true })
  if (there) unlinkSync(path)
  symlinkSync(target, path)
  return `${path} -> ${target}`
}

export function hooks(action: string | undefined, only: string | undefined, bin: string): number {
  const agents = AGENTS.filter((agent) => only === undefined || agent === only)
  if (agents.length === 0) {
    console.error(`longrun: unknown agent ${only}`)
    return 2
  }
  if (action === 'install') {
    for (const name of ['longrun', 'jobrun']) console.log(link(name, join(bin, name)))
    for (const agent of agents) console.log(change(agent, true))
    if (!(process.env.PATH ?? '').split(delimiter).includes(join(homedir(), '.local', 'bin'))) console.log('Add ~/.local/bin to PATH: the hook calls `jobrun`.')
    if (agents.includes('codex')) console.log('Codex: open /hooks once and trust the new hook; it is skipped until then.')
    return 0
  }
  if (action === 'uninstall') {
    for (const agent of agents) console.log(change(agent, false))
    return 0
  }
  if (action === 'status') {
    for (const agent of agents) {
      const config = load(configOf(agent))
      const groups = isRecord(config.hooks) && Array.isArray(config.hooks.PreToolUse) ? (config.hooks.PreToolUse as unknown[]) : []
      console.log(`${agent}: ${groups.some((group) => isRecord(group) && Array.isArray(group.hooks) && group.hooks.some(isOurs)) ? 'on' : 'off'}`)
    }
    return 0
  }
  console.error('usage: longrun hooks install|uninstall|status [claude|codex]')
  return 2
}
