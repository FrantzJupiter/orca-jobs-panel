// A ceiling on the memory of one queued command, kept by the kernel (a systemd scope of the user's own).
// It moves while the command runs, so a command may use what is free, and only one that would take what the
// machine needs is ended, whole. `memory.high` is not used: without room to reclaim it freezes the command.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Memory } from './memory'
import { readJson, stateDir, writeJson } from './paths'

const CGROUPS = '/sys/fs/cgroup'
/** Always left to grow, so a command is not ended by what others take while it stands still. */
const SLACK_MB = 256
/** A little swap slows a command down before it is ended. */
const SWAP_MB = 512
const PROBE_MS = 3_000

const settings = () => join(stateDir(), 'config.json')

export function capAsked(): boolean {
  if (process.env.LONGRUN_CAP) return process.env.LONGRUN_CAP !== '0'
  const config = readJson(settings())
  return typeof config === 'object' && config !== null && 'cap' in config && config.cap === true
}

export function askCap(on: boolean): void {
  const config = readJson(settings())
  writeJson(settings(), { ...(typeof config === 'object' && config !== null ? config : {}), cap: on })
}

const wrap = (maxMb: number, command: string[]) =>
  ['systemd-run', '--user', '--scope', '--quiet', '--collect', '-p', `MemoryMax=${maxMb}M`, '-p', `MemorySwapMax=${SWAP_MB}M`, '--', ...command]

/** Whether this machine can keep a ceiling: Linux with systemd, and a session that may ask for it. */
export function capWorks(): boolean {
  if (process.platform !== 'linux') return false
  const [program = '', ...args] = wrap(64, ['sh', '-c', `test -w ${CGROUPS}$(cut -d: -f3 /proc/self/cgroup)/memory.max`])
  return spawnSync(program, args, { stdio: 'ignore', timeout: PROBE_MS }).status === 0
}

/** What the command may hold: what was set aside for it, or all that is free down to half of what is kept for the desktop. */
export function ceilingMb(heldMb: number, reservedMb: number, memory: Memory): number {
  const most = Number(process.env.LONGRUN_CEILING_MB) || Infinity
  return Math.round(Math.min(most, Math.max(reservedMb, heldMb + Math.max(SLACK_MB, memory.availableMb - memory.floorMb / 2))))
}

const count = (text: string, name: string) => Number(new RegExp(`^${name} (\\d+)`, 'm').exec(text)?.[1] ?? 0)

export class Cap {
  mb: number
  private dir: string | undefined
  private killsBefore = 0

  constructor(mb: number) {
    this.mb = mb
  }

  command(command: string[]): string[] {
    return wrap(this.mb, command)
  }

  /** Moves the ceiling to what the machine can give now. `pid` is the command's. */
  follow(pid: number, reservedMb: number, memory: Memory): void {
    try {
      if (!this.dir) {
        const group = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('::')[1] ?? ''
        // Until systemd moves it, the process is still in the caller's group, which is not ours to limit.
        if (!/\/run-[^/]+\.scope$/.test(group)) return
        this.dir = join(CGROUPS, group)
        this.killsBefore = this.kills()
        // The whole command ends, not one worker its parent would wait for.
        writeFileSync(join(this.dir, 'memory.oom.group'), '1')
      }
      const stat = readFileSync(join(this.dir, 'memory.stat'), 'utf8')
      const cache = count(stat, 'inactive_file') + count(stat, 'active_file')
      const held = (Number(readFileSync(join(this.dir, 'memory.current'), 'utf8')) - cache) / 1024 / 1024
      const mb = ceilingMb(held, reservedMb, memory)
      writeFileSync(join(this.dir, 'memory.max'), String(mb * 1024 * 1024))
      this.mb = mb
    } catch {
      // It just ended, or the ceiling stays where it was.
    }
  }

  /** The scope is gone once its command ends; the group above it adds up what happened below. */
  private kills(): number {
    if (!this.dir) return 0
    try {
      return count(readFileSync(join(dirname(this.dir), 'memory.events'), 'utf8'), 'oom_kill')
    } catch {
      return 0
    }
  }

  /** Whether the ceiling ended it. */
  hit(exitCode: number): boolean {
    return exitCode === 137 && this.dir !== undefined && this.kills() > this.killsBefore
  }
}
