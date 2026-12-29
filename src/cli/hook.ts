// `longrun hook claude|codex`: the agents' own PreToolUse hook. It reads the call from standard
// input and answers with the command sent through the queue, or with nothing. Whatever goes wrong,
// it answers nothing and the command runs as asked.
import { cpus } from 'node:os'
import { readMemory } from './memory'
import { planFor } from './peaks'
import { decide, readTickets } from './queue'
import { wrapHeavy } from './rewrite'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
/** Added to a foreground call's own limit when it will have to wait, so the wait does not eat the run. */
const WAIT_MS = 240_000
const MIN_WAIT_MS = 60_000

const limit = (name: string, fallback: number) => Number(process.env[name]) || fallback

/** Whether a command that starts now would have to wait. */
function busy(needs: (number | null)[]): boolean {
  const tickets = readTickets()
  return needs.some((needMb) => !decide({ order: Date.now(), needMb, alone: needMb === null }, tickets, readMemory(), cpus().length).go)
}

export function answer(agent: 'claude' | 'codex', event: unknown, isBusy = busy): Json | null {
  if (!isRecord(event) || event.tool_name !== 'Bash' || !isRecord(event.tool_input)) return null
  const input = event.tool_input
  if (typeof input.command !== 'string' || process.env.LONGRUN_QUEUE === '0') return null
  const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd()
  const needs: (number | null)[] = []
  const heavy = (command: string) => {
    const plan = planFor(command, cwd)
    if (plan.queue) needs.push(plan.needMb)
    return plan.queue
  }
  if (wrapHeavy(input.command, '', heavy) === null || needs.length === 0) return null

  // Claude ends a foreground call at its time limit, waiting included.
  const foreground = agent === 'claude' && input.run_in_background !== true
  const waits = foreground && isBusy(needs)
  const asked = typeof input.timeout === 'number' ? input.timeout : limit('BASH_DEFAULT_TIMEOUT_MS', DEFAULT_TIMEOUT_MS)
  const timeout = waits ? Math.max(asked, Math.min(limit('BASH_MAX_TIMEOUT_MS', MAX_TIMEOUT_MS), asked + WAIT_MS)) : asked
  const wait = foreground ? `--wait ${Math.round(Math.max(MIN_WAIT_MS, timeout - asked) / 1000)} ` : ''
  const command = wrapHeavy(input.command, `jobrun ${wait}-- `, heavy)
  if (command === null) return null
  const hookSpecificOutput = agent === 'claude'
    // No decision: the person's own permission rules still judge the command.
    ? { hookEventName: 'PreToolUse', updatedInput: { ...input, command, ...(waits ? { timeout } : {}) } }
    // Codex takes a changed command only with `allow`.
    : { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command } }
  return { hookSpecificOutput }
}

export async function hook(agent: string | undefined): Promise<void> {
  try {
    let text = ''
    for await (const chunk of process.stdin) text += String(chunk)
    const out = agent === 'claude' || agent === 'codex' ? answer(agent, JSON.parse(text)) : null
    if (out) process.stdout.write(JSON.stringify(out))
  } catch {
    // The command runs as asked.
  }
}
