// What the machine has left and what a command uses, from /proc. Elsewhere there is no reading, and
// the queue falls back to one heavy command at a time.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { freemem, platform, totalmem } from 'node:os'
import { join } from 'node:path'

export interface Memory {
  totalMb: number
  availableMb: number
  swapTotalMb: number
  swapFreeMb: number
  /** Kept free for the desktop and what the queue does not run. */
  floorMb: number
  /** Share of the last 10 s in which something waited for memory, in percent. */
  pressure: number
}

const FLOOR_MB = 3072
const FLOOR_SHARE = 0.15
const MIN_FLOOR_MB = 1024
/** Kept free besides once swap is nearly full: there is nowhere left to go when an estimate is wrong. */
const LOW_SWAP_EXTRA_MB = 2048

function read(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const kb = (text: string, name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN)
const mb = (value: number) => Math.round((Number.isFinite(value) ? value : 0) / 1024)

export function readMemory(root = '/proc'): Memory | undefined {
  const info = read(join(root, 'meminfo'))
  const available = kb(info, 'MemAvailable')
  if (!Number.isFinite(available)) {
    if (root !== '/proc') return undefined
    // Windows and macOS have no /proc/meminfo. Keep RAM admission dynamic using the OS counters.
    const totalMb = Math.round(totalmem() / 1024 / 1024)
    const availableMb = Math.round(freemem() / 1024 / 1024)
    if (!totalMb || !availableMb) return undefined
    const asked = Number(process.env.LONGRUN_FLOOR_MB || NaN)
    const floorMb = Number.isFinite(asked) ? asked : Math.min(FLOOR_MB, Math.max(MIN_FLOOR_MB, Math.round(totalMb * FLOOR_SHARE)))
    return { totalMb, availableMb, swapTotalMb: 0, swapFreeMb: 0, floorMb, pressure: 0 }
  }
  const totalMb = mb(kb(info, 'MemTotal'))
  const swapTotalMb = mb(kb(info, 'SwapTotal'))
  const swapFreeMb = mb(kb(info, 'SwapFree'))
  const asked = Number(process.env.LONGRUN_FLOOR_MB || NaN)
  const base = Number.isFinite(asked) ? asked : Math.min(FLOOR_MB, Math.max(MIN_FLOOR_MB, Math.round(totalMb * FLOOR_SHARE)))
  const lowSwap = swapTotalMb > 0 && swapFreeMb * 4 < swapTotalMb
  return {
    totalMb, availableMb: mb(available), swapTotalMb, swapFreeMb,
    floorMb: base + (lowSwap ? LOW_SWAP_EXTRA_MB : 0),
    pressure: Number(/^some avg10=([\d.]+)/m.exec(read(join(root, 'pressure', 'memory')))?.[1] ?? 0)
  }
}

/** When a process started, in kernel ticks since boot: with its pid it names one process, not a reused pid. */
export function birthOf(pid: number, root = '/proc'): string | undefined {
  const stat = read(join(root, String(pid), 'stat'))
  return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] : undefined
}

/** The memory only this process and what it started hold (not shared libraries or file cache), swap included. */
export function treeMb(pid: number, root = '/proc'): number {
  if (platform() === 'win32' && root === '/proc') {
    try {
      const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$p=Get-CimInstance Win32_Process; $m=Get-Process; $r=@(foreach($x in $p){$g=$m|Where-Object Id -eq $x.ProcessId; if($g){[pscustomobject]@{pid=$x.ProcessId;ppid=$x.ParentProcessId;mb=[math]::Round($g.WorkingSet64/1MB)}}}); $r|ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 3000 })) as { pid: number; ppid: number; mb: number }[] | { pid: number; ppid: number; mb: number }
      const list = Array.isArray(rows) ? rows : [rows]
      const children = new Map<number, number[]>()
      for (const row of list) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid])
      const pending = [pid]; let total = 0
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        total += list.find((row) => row.pid === next)?.mb ?? 0
        pending.push(...(children.get(next) ?? []))
      }
      return total
    } catch { return 0 }
  }
  const children = new Map<number, number[]>()
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const stat = read(join(root, name, 'stat'))
    if (!stat) continue
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    children.set(parent, [...(children.get(parent) ?? []), Number(name)])
  }
  let total = 0
  const pending = [pid]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const status = read(join(root, String(next), 'status'))
    for (const field of ['RssAnon', 'VmSwap']) total += kb(status, field) || 0
    pending.push(...(children.get(next) ?? []))
  }
  return mb(total)
}
