// A terminal status, quota evidence and tool history are three independent
// facts. Parse them identically for live runs, recovery and scratch probes.
import { failureText, usageWall } from './runner-wall.ts'

export function invalidLoginMessage(text: string) {
  return /^(?:ERROR:\s*)?(?:HTTP 401\b|unexpected status 401\b|Your refresh token (?:has expired|could not be refreshed)|Please (?:log|sign) in again|invalid_grant\b|refresh_token_reused\b)/im.test(text)
}

export function turnEvidence(engine: 'codex' | 'agy', text: string) {
  let session: string | null = null, answer = '', error: string | null = null
  let success = false, failed = false, started = false, tool = false, uncertain = false
  let invalid = false, conflicting = false
  let invalidLogin = false, lastTool: string | undefined
  const endedSteps = new Set<number>()
  function observeTool(name: unknown, fallback: string) {
    tool = true
    // Never copy arguments, command lines or tool output into owner messages.
    lastTool = typeof name === 'string' && /^[a-zA-Z0-9_.:/-]{1,96}$/.test(name) ? name : fallback
  }
  function identify(id: unknown) {
    if (id == null) return
    if (typeof id !== 'string' || !id.trim() || (session && session !== id)) conflicting = true
    else session = id
  }
  function refuse(e: any, terminal: boolean) {
    const next = failureText(e)
    invalidLogin ||= [e?.code, e?.status, e?.error?.code, e?.error?.status].some(v =>
      /^(401|invalid_grant|token_expired|refresh_token_reused|invalid_token|unauthorized|authentication_error)$/i.test(String(v)))
      || invalidLoginMessage(next)
    if (!error || !usageWall(error, 0) || (usageWall(next, 0) && /retry in|try again|resets? (at|on|in)/i.test(next)))
      error = next || 'turn failed'
    failed ||= terminal
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let e: any
    try { e = JSON.parse(line) } catch { invalid = true; continue }
    if (success || failed) conflicting = true // exactly one last terminal event
    if (engine === 'codex') {
      identify(e?.thread_id)
      identify(e?.item?.thread_id)
      switch (e?.type) {
        case 'thread.started':
          if (started || !e.thread_id) conflicting = true
          break
        case 'turn.started': conflicting ||= started; started = true; break
        case 'turn.completed': success = true; break
        case 'turn.failed': case 'error': refuse(e, e.type === 'turn.failed'); break
        case 'item.started': case 'item.updated': case 'item.completed':
          if (!['agent_message', 'reasoning', 'todo_list'].includes(e.item?.type)) observeTool(e.item?.tool ?? e.item?.name ?? e.item?.type, 'unknown')
          if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.phase !== 'commentary')
            answer = typeof e.item.text === 'string' ? e.item.text.trim() : ''
          break
        default: uncertain = true
      }
    } else {
      identify(e?.conversation_id)
      identify(e?.init?.conversation_id)
      identify(e?.step_update?.conversation_id)
      identify(e?.result?.conversation_id)
      switch (e?.event) {
        case 'init':
          if (started) conflicting = true
          started = true
          break
        case 'error': refuse(e, false); break
        case 'step_update':
          // An old parser may still return a user-facing answer for these
          // steps. Never count that as proof for quota or rotation.
          if (Number.isInteger(e.step_update?.step_index)) {
            if (endedSteps.has(e.step_update.step_index) && e.step_update.state !== 'DONE') uncertain = true
            if (e.step_update.state === 'DONE') endedSteps.add(e.step_update.step_index)
          }
          if (!['user_input', 'agent_response', 'thinking'].includes(e.step_update?.step_type)) observeTool(e.step_update?.tool_name ?? e.step_update?.step_type, 'unknown')
          break
        case 'result':
          if (e.result?.status === 'SUCCESS') {
            success = true
            if (typeof e.result.response === 'string') answer = e.result.response.trim()
          } else refuse(e.result, true)
          break
        default: uncertain = true
      }
    }
  }
  const ambiguous = conflicting || !!(success && (error || invalid))
  const effects = tool ? 'used' : started && failed && !invalid && !uncertain && !ambiguous ? 'none' : 'unknown'
  return { invalidLogin, lastTool, uncertain: uncertain || invalid, terminal: success || failed, session: conflicting ? null : session, started, completed: success && !ambiguous, failed: failed || ambiguous,
    error: ambiguous ? 'inconsistent turn events' : error, answer, ambiguous, effects } as const
}
