import { cpus } from 'node:os'

let previous: { total: number; idle: number; at: number } | undefined
let utilization: number | undefined

/** System-wide CPU use between samples. Node exposes these counters on Linux, Windows and macOS. */
export function sampleCpu(): number | undefined {
  const at = Date.now()
  if (previous && at - previous.at < 250) return utilization
  let total = 0
  let idle = 0
  for (const { times } of cpus()) {
    total += times.user + times.nice + times.sys + times.idle + times.irq
    idle += times.idle
  }
  if (previous) {
    const elapsed = total - previous.total
    utilization = elapsed > 0 ? Math.max(0, Math.min(100, 100 * (1 - (idle - previous.idle) / elapsed))) : undefined
  }
  previous = { total, idle, at }
  return utilization
}
