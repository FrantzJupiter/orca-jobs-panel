// How much of each agent's plan is used: what Orca already reads for Claude, Codex and others, and
// Antigravity's own `/usage` where Orca cannot read it. Read only while the panel shows it.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UsageLine, UsageWindow } from './protocol'

const TIMEOUT_MS = 25_000

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const percent = (value: number) => Math.max(0, Math.min(100, Math.round(value)))

const ORCA_NAMES: Record<string, string> = {
  claude: 'Claude', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity', cursor: 'Cursor', copilot: 'Copilot',
  opencodeGo: 'OpenCode', kimi: 'Kimi', minimax: 'MiniMax', grok: 'Grok', zcode: 'ZCode', muse: 'Muse', mistralVibe: 'Mistral'
}
const ORCA_WINDOWS = [['session', '5h'], ['weekly', 'week'], ['monthly', 'month']] as const

/** The providers with a reading, from `orca account list --json`. */
export function orcaUsage(answer: unknown): UsageLine[] {
  const limits = isRecord(answer) && isRecord(answer.result) ? answer.result.rateLimits : undefined
  if (!isRecord(limits)) return []
  return Object.entries(ORCA_NAMES).flatMap(([id, name]) => {
    const provider = limits[id]
    if (!isRecord(provider)) return []
    const windows = ORCA_WINDOWS.flatMap(([key, kind]): UsageWindow[] => {
      const window = provider[key]
      if (!isRecord(window) || typeof window.usedPercent !== 'number') return []
      return [{ kind, used: percent(window.usedPercent), ...(typeof window.resetsAt === 'number' ? { resetsAt: window.resetsAt } : {}) }]
    })
    const readAt = typeof provider.updatedAt === 'number' && provider.updatedAt > 0 ? { readAt: provider.updatedAt } : {}
    return windows.length ? [{ id, name, agent: id === 'claude' || id === 'codex' ? id : 'other', windows, ...readAt }] : []
  })
}

/** Antigravity's model groups, from `agy -p /usage --output-format json`. */
export function antigravityUsage(answer: unknown): UsageLine[] {
  const data = isRecord(answer) && isRecord(answer.command) ? answer.command.data : undefined
  const groups = isRecord(data) && Array.isArray(data.groups) ? data.groups.filter(isRecord) : []
  return groups.flatMap((group, index) => {
    const buckets = Array.isArray(group.buckets) ? group.buckets.filter(isRecord) : []
    const windows = (['5h', 'weekly'] as const).flatMap((key): UsageWindow[] => {
      const bucket = buckets.find((item) => item.window === key)
      if (typeof bucket?.remaining_fraction !== 'number') return []
      const resetsAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
      return [{ kind: key === '5h' ? '5h' : 'week', used: percent((1 - bucket.remaining_fraction) * 100), ...(Number.isNaN(resetsAt) ? {} : { resetsAt }) }]
    })
    // Its other group shares one limit between Claude and GPT, apart from their own plans.
    const name = /^gemini/i.test(String(group.name ?? '')) ? 'Gemini' : 'AGY'
    return windows.length ? [{ id: `antigravity-${index}`, name, agent: 'other' as const, windows }] : []
  })
}

/** Orca's own command. On Linux never plain `orca`, which is the GNOME screen reader. */
export function orcaCommand(platform: string = process.platform, exists: (path: string) => boolean = existsSync): string {
  if (platform === 'linux') {
    const shim = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca', 'linux-orca-cli-shim', 'orca')
    return exists(shim) ? shim : 'orca-ide'
  }
  const installed = platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : ''
  return installed && exists(installed) ? installed : 'orca'
}

export function readUsageJson(command: string, args: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error)
      try {
        resolve(JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1)))
      } catch (cause) {
        reject(cause)
      }
    })
  })
}

/** Every plan that could be read; one that could not is left out. */
export async function readUsage(read: typeof readUsageJson = readUsageJson): Promise<UsageLine[]> {
  const orca = await read(orcaCommand(), ['account', 'list', '--json']).then(orcaUsage, () => [])
  if (orca.some((line) => line.id === 'antigravity')) return orca
  const antigravity = await read('agy', ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']).then(antigravityUsage, () => [])
  const readAt = Date.now()
  return [...orca, ...antigravity.map((line) => ({ ...line, readAt }))]
}
