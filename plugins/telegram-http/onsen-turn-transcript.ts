// The prompt hook's prompt_id is promptId on Claude's user records (including tool results).
// Assistant blocks and Stop summaries usually have only the session ID and follow their input.
import { closeSync, openSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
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

type Turn = { prompt: string; parents: Set<string>; lastAt: number; end?: number; interrupted: boolean }
const channelSources = new Set(['telegram', 'telegram-http', 'agent-inbox', 'plugin:telegram-http:telegram-http', 'plugin:agent-inbox:agent-inbox'])

/** Only the outer notification identifies a delivery. Its body and task notifications can quote other inputs. */
function receipts(text: string): string[] {
  const opening = /^<channel\s+([^>]+)>[\s\S]*<\/channel>$/.exec(text.trim())
  if (!opening) return []
  const source = /(?:^|\s)source="([^"]+)"/.exec(opening[1]!)?.[1]
  if (!source || !channelSources.has(source)) return []
  return /(?:^|\s)did="([^"]+)"/.exec(opening[1]!)?.[1]?.split(',') ?? []
}

export function transcriptStops(path: string, session: string, prompts: Set<string>, deliveries: ReadonlyMap<string, number>, lane?: { event: string; sentAt: number; hash: string }) {
  const bound = new Map<string, Turn>(), inputs = new Map<string, { turn: Turn; at: number }>()
  const ambiguous = new Set<string>()
  let turn: Turn | undefined
  try {
    for (const line of transcriptLines(path)) {
      let r
      try { r = JSON.parse(line) } catch { if (line.trim() && turn) turn.interrupted = true; continue }
      if (!r || r.isSidechain || (r.sessionId ?? r.session_id) !== session) continue
      const at = Date.parse(r.timestamp)
      if (!Number.isFinite(at) || (lane && at < lane.sentAt)) continue
      const failure = r.type === 'system' && ['stop_failure', 'api_error', 'compact_boundary', 'interrupted'].includes(r.subtype)
      if (failure && turn && !r.parentUuid && !r.promptId) turn.interrupted = true
      const queued = r.type === 'attachment' && r.attachment?.type === 'queued_command'
      const content = queued ? r.attachment.prompt : r.message?.content
      const blocks = Array.isArray(content) ? content : []
      const toolResult = blocks.some(b => b?.type === 'tool_result')
      const user = r.type === 'user' && !toolResult
      const input = typeof content === 'string' ? content : blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
      if (user || (queued && !turn)) {
        const prompt = r.promptId || r.uuid
        turn = prompt ? { prompt, parents: new Set(), lastAt: at, interrupted: false } : undefined
        if (turn && prompts.has(prompt)) {
          if (bound.has(prompt)) ambiguous.add(prompt)
          else bound.set(prompt, turn)
        }
      } else if (turn) {
        // A parent pointing into an earlier turn or sibling branch cannot prove this one stopped.
        const linked = r.parentUuid ? turn.parents.has(r.parentUuid) : r.promptId === turn.prompt
        if (!linked || (r.promptId && r.promptId !== turn.prompt)) {
          // queue-operation has no parent: its remove time precedes insertion of a queued_command.
          if (r.type === 'queue-operation' && r.operation === 'remove') turn.lastAt = Math.max(turn.lastAt, at)
          continue
        }
      }
      if (!turn) continue
      const semantic = user || queued || toolResult || r.type === 'assistant' || r.subtype === 'stop_hook_summary'
      if (semantic) turn.parents.clear()
      if (r.uuid) turn.parents.add(r.uuid)
      const absorbed = queued ? Math.max(at, turn.lastAt) : at
      turn.lastAt = Math.max(turn.lastAt, at)
      if (user || queued) {
        if (r.isCompactSummary || r.isVisibleInTranscriptOnly || /^\s*\[Request interrupted by user\b/i.test(input)) {
          turn.interrupted = true
          continue
        }
        const ids = receipts(input).filter(id => deliveries.has(id) && absorbed >= deliveries.get(id)!)
        if (user && lane && createHash('sha256').update(input).digest('hex') === lane.hash) ids.push(lane.event)
        for (const id of ids) if (!inputs.has(id)) inputs.set(id, { turn, at: absorbed })
      } else if (r.type === 'assistant') {
        const reason = r.message?.stop_reason
        if (!isGenuineAssistant(r) || (reason && !['tool_use', 'end_turn', 'stop_sequence'].includes(reason))) turn.interrupted = true
        if (['end_turn', 'stop_sequence'].includes(reason) && blocks.some(b => b?.type === 'text')) turn.end ??= at
        else if (turn.end !== undefined) turn.interrupted = true
      } else if (r.type === 'system' && r.subtype === 'stop_hook_summary') {
        if (r.hookErrors?.length || r.preventedContinuation || r.stopReason) turn.interrupted = true
        else turn.end ??= at
      } else if ((toolResult && turn.end !== undefined) || failure) turn.interrupted = true
    }
  } catch { inputs.clear(); bound.clear() }
  const received = new Map<string, string>(), stopped = new Map<string, number>(), receivedAt = new Map<string, number>()
  const endedFor = new Map<string, number>()
  const record = (t: Turn) => { if (!ambiguous.has(t.prompt) && !t.interrupted && t.end !== undefined) stopped.set(t.prompt, t.end) }
  for (const t of bound.values()) record(t)
  for (const [id, { turn: t, at }] of inputs) {
    if (bound.has(t.prompt) && bound.get(t.prompt) !== t) continue
    received.set(id, t.prompt); receivedAt.set(id, at)
    if (!t.interrupted && t.end !== undefined && t.end >= at) endedFor.set(id, t.end)
    record(t)
  }
  return { received, receivedAt, stopped, endedFor }
}
