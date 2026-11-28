// The prompt hook's prompt_id is promptId on Claude's user records (including tool results).
// Assistant blocks and Stop summaries usually have only the session ID and follow their input.
import { closeSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { isGenuineAssistant } from './liveness.ts'

/** Read an active transcript a line at a time without retaining unrelated turns. */
function* transcriptLines(path: string) {
  const fd = openSync(path, 'r'), buffer = Buffer.alloc(64 * 1024), decoder = new StringDecoder('utf8')
  let partial = ''
  try {
    let length: number
    while ((length = readSync(fd, buffer)) > 0) {
      const lines = (partial + decoder.write(buffer.subarray(0, length))).split('\n')
      partial = lines.pop()!
      yield* lines
    }
    if (partial) yield partial + decoder.end()
  } finally { closeSync(fd) }
}

export function transcriptStops(path: string, session: string, prompts: Set<string>, deliveries: Set<string>, laneEvent?: string, since = 0) {
  const received = new Map<string, string>(), stopped = new Map<string, number>()
  let prompt = ''
  try {
    for (const line of transcriptLines(path)) {
      let r
      try { r = JSON.parse(line) } catch { continue }
      if (!r || r.isSidechain || (r.sessionId ?? r.session_id ?? session) !== session) continue
      const at = Date.parse(r.timestamp)
      if (at < since) continue
      if (r.type === 'user') {
        const content = r.message?.content
        const blocks = Array.isArray(content) ? content : []
        const toolResult = blocks.some(b => b.type === 'tool_result')
        if (!toolResult || !prompt) prompt = r.promptId ?? r.uuid ?? ''
        else if (r.promptId && !laneEvent) prompt = r.promptId
        if (!prompt) continue
        // A claim may already be on the stream when the daemon misses UserPromptSubmit.
        // Only the channel envelope carries the delivery receipt. Tool output can quote it.
        const text = typeof content === 'string' ? content : blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
        if (laneEvent && !toolResult && text.split('\n').some(line => line.startsWith('[車道事件 ' + laneEvent + '｜'))) {
          received.set(laneEvent, prompt)
          prompts.add(prompt)
        }
        if (!toolResult && deliveries.size) for (const match of text.matchAll(/<channel\b[^>]*?\bdid="([^"]+)"[^>]*>/g)) {
          for (const id of match[1]!.split(',')) if (deliveries.has(id)) {
            received.set(id, prompt)
            prompts.add(prompt)
          }
        }
        stopped.delete(prompt)
        continue
      }
      if (!prompt || !prompts.has(prompt)) continue
      if (r.type === 'assistant') {
        stopped.delete(prompt)
        if (Number.isFinite(at) && isGenuineAssistant(r) && ['end_turn', 'stop_sequence'].includes(r.message?.stop_reason)
          && r.message?.content?.some?.((b: { type: string }) => b.type === 'text')) stopped.set(prompt, at)
      } else if (r.type === 'system' && r.subtype === 'stop_hook_summary') {
        if (r.hookErrors?.length || r.preventedContinuation || r.stopReason) stopped.delete(prompt)
        else if (Number.isFinite(at)) stopped.set(prompt, at)
      }
    }
  } catch { received.clear(); stopped.clear() }
  return { received, stopped }
}
