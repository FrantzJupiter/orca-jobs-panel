import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { hook } from './hook'
import { hooks } from './install'
import { run, type RunOptions } from './run'
import { readStatus, statusText } from './status'

const USAGE = `usage:
  longrun run [-n name] [-d dir] [--queue | --alone | --no-queue] [--wait seconds] [--no-log] -- command...
      runs a command once there is room for it; exits 75, without running it, when there is none;
      --alone keeps everything else in the queue out while it runs
  longrun status [--json]
      free memory, the queue, and how much of each agent's plan is left
  longrun hooks install|uninstall|status [claude|codex]
      sends the agents' heavy commands through the queue on their own`

const DEFAULT_WAIT_S = 30 * 60

export function parseRun(args: string[]): RunOptions | null {
  const options: RunOptions = { command: [], waitMs: Number(process.env.LONGRUN_WAIT || DEFAULT_WAIT_S) * 1000, log: true }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '--') {
      options.command = args.slice(i + 1)
      break
    }
    if (arg === '--queue') options.queue = true
    else if (arg === '--alone') options.alone = true
    else if (arg === '--no-queue') options.queue = false
    else if (arg === '--no-log') options.log = false
    else if (arg === '-n' || arg === '-d' || arg === '--wait') {
      const value = args[++i]
      if (value === undefined) return null
      if (arg === '-n') options.name = value
      else if (arg === '-d') options.dir = value
      else options.waitMs = Number(value) * 1000
    } else if (arg.startsWith('-')) return null
    else {
      options.command = args.slice(i)
      break
    }
  }
  return options.command.length && Number.isFinite(options.waitMs) ? options : null
}

export async function main([name, ...args]: string[]): Promise<void> {
  if (name === 'run') {
    const options = parseRun(args)
    if (options) process.exitCode = await run(options)
    else {
      console.error(USAGE)
      process.exitCode = 2
    }
  } else if (name === 'status') {
    const status = await readStatus()
    console.log(args.includes('--json') ? JSON.stringify(status, null, 2) : statusText(status))
  } else if (name === 'hook') await hook(args[0])
  else if (name === 'hooks') process.exitCode = hooks(args[0], args[1], dirname(realpathSync(process.argv[1] ?? '')))
  else {
    console.log(USAGE)
    process.exitCode = name === undefined || name === 'help' || name === '--help' ? 0 : 2
  }
}
