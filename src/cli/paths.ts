// Where the command line keeps its files. The queue lives in memory-backed storage that a restart
// empties; what earlier runs used survives in the state folder.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

const env = process.env

export function queueDir(): string {
  if (env.LONGRUN_QUEUE_DIR) return env.LONGRUN_QUEUE_DIR
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'longrun') : join(tmpdir(), `longrun-${userInfo().uid}`)
}

export function stateDir(): string {
  return env.LONGRUN_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'longrun')
}

export function jobsDir(): string {
  return env.JOBRUN_DIR || join(homedir(), 'orca', 'jobs')
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

/** Written whole or not at all: another process may be reading it. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(draft, path)
}
