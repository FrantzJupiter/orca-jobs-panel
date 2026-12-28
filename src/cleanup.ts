// Runs the repository's log-cleanup script for the workspaces Orca has open.
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const CLEANUP_TIMEOUT_MS = 2 * 60_000

export interface CleanupResult {
  /** The last line each successful script printed. */
  done: string[]
  /** `script: reason` for each that failed. */
  errors: string[]
}

/**
 * Runs `script` (relative to each root) with --apply. Worktrees often link the `local` folder beside
 * the script to the main clone's, so it runs once per real folder, or once per real script when
 * there is none. A root without the script is skipped; that is not an error.
 */
export async function runCleanup(roots: string[], script: string): Promise<CleanupResult> {
  const result: CleanupResult = { done: [], errors: [] }
  if (!script || script.includes('..')) return result
  const scripts = new Map<string, string>()
  for (const root of roots) {
    const path = join(root, script)
    if (!existsSync(path)) continue
    const local = join(dirname(path), 'local')
    scripts.set(realpathSync(existsSync(local) ? local : path), path)
  }
  for (const path of scripts.values()) {
    const out = await new Promise<{ ok: boolean; text: string }>((resolve) =>
      execFile('bash', [path, '--apply'], { timeout: CLEANUP_TIMEOUT_MS }, (error, stdout, stderr) =>
        resolve(error ? { ok: false, text: (stderr || error.message).trim().split('\n').at(-1) ?? '' } : { ok: true, text: stdout })
      )
    )
    if (out.ok) result.done.push(out.text.trim().split('\n').at(-1) ?? '')
    else result.errors.push(`${path}: ${out.text}`)
  }
  return result
}
