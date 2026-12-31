import { existsSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

export type GpuMode = 'auto' | 'required' | 'cpu'
export interface GpuPlan { mode: GpuMode; vramMb: number }
export function helperPath(): string | undefined {
  if (platform() !== 'win32') return undefined
  const script = join(homedir(), '.claude', 'skills', 'gpu', 'scripts', 'gpu.py')
  const python = join(homedir(), 'gpu-env', 'Scripts', 'python.exe')
  return existsSync(script) && existsSync(python) ? script : undefined
}

export function helperPython(): string | undefined {
  const path = join(homedir(), 'gpu-env', 'Scripts', 'python.exe')
  return existsSync(path) ? path : undefined
}

/** Auto selection requires an actual CUDA allocation and synchronization through the Python stack. */
export function cudaUsable(python: string, prefix: string[] = []): boolean {
  try {
    const result = execFileSync(python, [...prefix, '-c', "import torch; assert torch.cuda.is_available(); x=torch.ones(1,device='cuda'); torch.cuda.synchronize(); print(torch.cuda.get_device_name(0))"], {
      encoding: 'utf8', timeout: 12_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
    return result.length > 0
  } catch { return false }
}

/** Windows exposes process creation time through Get-Process; Linux can derive it from Node's own uptime. */
export function processCreationTime(pid: number): number | undefined {
  if (platform() !== 'win32') return pid === process.pid ? Date.now() - Math.round(process.uptime() * 1000) : undefined
  try {
    const value = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$epoch=[DateTime]::new(1970,1,1,0,0,0,[DateTimeKind]::Utc); ([double](Get-Process -Id ${Math.trunc(pid)}).StartTime.ToUniversalTime().Subtract($epoch).TotalMilliseconds).ToString([cultureinfo]::InvariantCulture)`], { encoding: 'utf8', timeout: 2500 }).trim()
    const at = Number(value)
    return Number.isFinite(at) && at > 0 ? Math.round(at) : undefined
  } catch { return undefined }
}
