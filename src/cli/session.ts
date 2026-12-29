// Which agent asked for the command: the closest one above this process, else the conversation
// Orca names in the environment.
import { basename } from 'node:path'
import { agentOf, isWrapper, readProcs, sessionOf } from '../procs'
import type { Session } from '../protocol'

/** The shell the agent opened for the call this command is part of; none when a person typed it. */
export function currentShell(procs = readProcs(), from = process.ppid): { pid: number; startedAt: number } | undefined {
  for (let shell = procs.get(from); shell; ) {
    const parent = procs.get(shell.ppid)
    if (parent && agentOf(parent)) return isWrapper(shell) ? { pid: shell.pid, startedAt: shell.startedAt } : undefined
    shell = parent
  }
  return undefined
}

export function currentSession(cwd = process.cwd()): Session | undefined {
  const env = process.env
  const orcaSessionId = env.ORCA_AGENT_SESSION_ID || undefined
  const provider = env.ORCA_SHARED_TOOL_PROCESS_PROVIDER || undefined
  const procs = readProcs()
  for (let up = procs.get(process.ppid); up; up = procs.get(up.ppid)) {
    const agent = agentOf(up)
    if (!agent) continue
    const sessionId = (agent === 'codex' ? env.CODEX_THREAD_ID : env.CLAUDE_CODE_SESSION_ID) || undefined
    return { ...sessionOf(up, '/proc'), ...(sessionId ? { sessionId } : {}), ...(orcaSessionId ? { orcaSessionId } : {}) }
  }
  if (!orcaSessionId) return undefined
  return { id: `orca:${orcaSessionId}`, label: provider ? `${provider} · ${basename(cwd)}` : basename(cwd), agent: 'other', orcaSessionId, ...(provider ? { provider } : {}) }
}
