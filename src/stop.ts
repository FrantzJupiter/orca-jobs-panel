import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { agentOf, readProcs, runsUnder, stopTree } from './procs'

const exec = promisify(execFile)

/**
 * Stop the process tree from a job the worker listed. Older log wrappers only record
 * when they start writing, rather than the OS creation time.
 */
export async function stopJob(pid: number, startedAt: number, exact = false): Promise<number> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !Number.isFinite(startedAt) || startedAt <= 0) return 0
  if (process.platform !== 'win32') return stopTree(pid, startedAt)

  const procs = readProcs()
  const proc = procs.get(pid)
  const tolerance = exact ? 1_000 : 15_000
  if (!proc || agentOf(proc) || Math.abs(proc.startedAt - startedAt) > tolerance) return 0
  // A job must never stop Orca's worker or an agent it happened to launch.
  if (runsUnder(process.pid, pid, procs) || [...procs.values()].some((other) => agentOf(other) && runsUnder(other.pid, pid, procs))) return 0

  const windows = process.env.SystemRoot || 'C:\\Windows'
  const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const born = Math.round(proc.startedAt)
  if (!Number.isSafeInteger(born)) return 0
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$target = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    'if (-not $target) { exit 2 }',
    'try {',
    '  $null = $target.Handle',
    '  $started = ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds()',
    `  if ([math]::Abs($started - ${born}) -gt 100 -or $target.HasExited) { exit 2 }`,
    `  & (Join-Path $env:SystemRoot "System32/taskkill.exe") /PID ${pid} /T /F | Out-Null`,
    '  if ($LASTEXITCODE -ne 0 -or -not $target.WaitForExit(3000)) { exit 3 }',
    '} finally { $target.Dispose() }'
  ].join('\n')
  try {
    await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      timeout: 12_000,
      windowsHide: true
    })
    return 1
  } catch (error) {
    if ((error as { code?: string | number }).code === 2) return 0
    throw Object.assign(new Error('Windows could not stop the job tree'), { code: 'stop_failed' })
  }
}
