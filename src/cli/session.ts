// Which agent asked for the command: the closest one above this process, else the conversation
// Orca names in the environment.
import { basename } from 'node:path'
import { agentOf, readProcs, sessionOf } from '../procs'
import type { Session } from '../protocol'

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
