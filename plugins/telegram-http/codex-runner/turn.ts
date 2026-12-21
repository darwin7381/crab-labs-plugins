// A terminal status, quota evidence and tool history are three independent
// facts. Parse them identically for live runs, recovery and scratch probes.
import { failureText, usageWall } from './runner-wall.ts'

export function turnEvidence(engine: 'codex' | 'agy', text: string) {
  let session: string | null = null, answer = '', error: string | null = null
  let success = false, failed = false, started = false, tool = false, uncertain = false
  let invalid = false, conflicting = false
  function refuse(e: any, terminal: boolean) {
    const next = failureText(e)
    if (!error || !usageWall(error, 0) || (usageWall(next, 0) && /retry in|try again|resets? (at|on|in)/i.test(next)))
      error = next || 'turn failed'
    failed ||= terminal
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let e: any
    try { e = JSON.parse(line) } catch { invalid = true; continue }
    if (engine === 'codex') {
      switch (e?.type) {
        case 'thread.started':
          if (session && session !== e.thread_id) conflicting = true
          if (typeof e.thread_id === 'string') session = e.thread_id
          break
        case 'turn.started': started = true; break
        case 'turn.completed': success = true; break
        case 'turn.failed': case 'error': refuse(e, e.type === 'turn.failed'); break
        case 'item.started': case 'item.updated': case 'item.completed':
          if (!['agent_message', 'reasoning', 'todo_list'].includes(e.item?.type)) tool = true
          if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.phase !== 'commentary')
            answer = typeof e.item.text === 'string' ? e.item.text.trim() : ''
          break
        default: uncertain = true
      }
    } else {
      switch (e?.event) {
        case 'init':
          if (session && session !== e.conversation_id) conflicting = true
          if (typeof e.conversation_id === 'string') session = e.conversation_id
          started = true
          break
        case 'error': refuse(e, false); break
        case 'step_update':
          if (!['user_input', 'agent_response', 'thinking'].includes(e.step_update?.step_type)) tool = true
          break
        case 'result':
          if (e.result?.status === 'SUCCESS') {
            success = true
            if (typeof e.result.response === 'string') answer = e.result.response.trim()
          } else refuse(e.result, true)
          if (typeof e.result?.conversation_id === 'string') {
            if (session && session !== e.result.conversation_id) conflicting = true
            session ??= e.result.conversation_id
          }
          break
        default: uncertain = true
      }
    }
  }
  const ambiguous = conflicting || !!(success && (error || invalid))
  const effects = tool ? 'used' : started && failed && !invalid && !uncertain && !ambiguous ? 'none' : 'unknown'
  return { session: conflicting ? null : session, started, completed: success && !ambiguous, failed: failed || ambiguous,
    error: ambiguous ? 'inconsistent turn events' : error, answer, ambiguous, effects } as const
}
