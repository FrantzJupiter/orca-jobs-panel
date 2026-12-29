import type { Ask } from './agents'
import { cleanCommand } from './command'
import { commandOf } from './procs'

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function parse(raw: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(raw))
  } catch {
    return undefined
  }
}

/** A Codex rollout records the command, duration and exit code together when it ends. */
export function readCodexCommand(raw: string): Ask | undefined {
  if (!raw.includes('"CommandExecution"') && !raw.includes('"commandExecution"')) return
  const line = parse(raw)
  const payload = record(line?.payload)
  const item = record(payload?.item)
  if (line?.type !== 'event_msg' || payload?.type !== 'item_completed' ||
    (item?.type !== 'CommandExecution' && item?.type !== 'commandExecution') || typeof item.id !== 'string') return
  const finishedAt = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
  const duration = record(item.duration)
  const elapsed = typeof duration?.secs === 'number' && typeof duration.nanos === 'number'
    ? duration.secs * 1000 + duration.nanos / 1_000_000
    : item.durationMs
  if (!Number.isFinite(finishedAt) || typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) return
  const at = finishedAt - elapsed
  const args: unknown = item.command
  const command = shellCommand(args, at)
  if (!command) return
  const exitCode = item.exit_code ?? item.exitCode
  const status = item.status === 'declined' || item.status === 'cancelled' ? 'cancelled' :
    item.status === 'failed' ? 'failed' : undefined
  if (typeof exitCode !== 'number' && !status) return
  const output = item.aggregated_output ?? item.aggregatedOutput
  return {
    id: item.id,
    command,
    at,
    cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
    end: {
      at: finishedAt,
      exitCode: typeof exitCode === 'number' ? exitCode : undefined,
      status,
      text: typeof output === 'string' ? output.slice(-4_000) : ''
    }
  }
}

function shellCommand(value: unknown, startedAt: number): string {
  if (typeof value === 'string') return cleanCommand(value)
  if (!Array.isArray(value) || !value.every((part): part is string => typeof part === 'string')) return ''
  return commandOf({ pid: 0, ppid: 0, startedAt, args: value })
}
