import { closeSync, fstatSync, openSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { clipped, toolWhat } from './children-transcript.ts'
import { redact } from './duty-officer.ts'
import { isGenuineAssistant } from './liveness.ts'
import { channelTags } from './onsen-status.ts'
import { linesBack } from './transcript-lines.ts'
import { apiErrorKind } from './watch-verdict.ts'

export type Step =
  | { at: string; kind: 'tool'; tool: string; what: string | null; ms: number | null; ok: boolean | null }
  | { at: string; kind: 'text' | 'error' | 'prompt'; text: string }
  | { at: string; kind: 'thinking' }
export type Steps = { target: string; from: string; to: string; steps: Step[]; truncated: boolean }
const READ_LIMIT = 2 * 1024 * 1024
const STEP_LIMIT = 60
export const MAX_MINUTES = 30

function starter(text: string, meta: boolean, target: string): string {
  const tag = channelTags(text)[0]
  if (tag) {
    if (/agent-inbox/.test(tag.source ?? '')) {
      const peer = tag.from ?? tag.user
      return typeof peer === 'string' && /^[a-z0-9][\w-]{0,63}$/i.test(peer) ? peer : 'system'
    }
    if (/telegram/.test(tag.source ?? '') && !tag.kind && (tag.message_id || tag.user === 'joey')) return 'joey'
    return 'system'
  }
  return meta || target !== 'main' || /^\s*<(?:system-reminder|task-notification|local-command|command-name)\b/.test(text) ? 'system' : 'joey'
}

export function recentSteps(transcriptPath: string, minutes: number, nowMs = Date.now(), target?: string): Steps {
  if (!Number.isFinite(minutes) || minutes <= 0) throw Error('minutes 必須是正數')
  target ??= basename(dirname(transcriptPath)) === 'subagents' ? basename(transcriptPath, '.jsonl').replace(/^agent-/, '') : 'main'
  const start = nowMs - Math.min(MAX_MINUTES, minutes) * 60_000
  const output: Steps = { target, from: new Date(start).toISOString(), to: new Date(nowMs).toISOString(), steps: [], truncated: minutes > MAX_MINUTES }
  const fd = openSync(transcriptPath, 'r')
  try {
    const size = fstatSync(fd).size
    // linesBack includes one delimiting byte before its offset.
    const floor = size > READ_LIMIT ? size - READ_LIMIT + 1 : 0
    const rows: any[] = []
    let earliest = Infinity
    for (const { text } of linesBack(fd, size, floor, READ_LIMIT)) {
      try {
        const row = JSON.parse(text), ms = Date.parse(row?.timestamp)
        if (!Number.isFinite(ms) || ms > nowMs) continue
        earliest = Math.min(earliest, ms)
        if (['user', 'assistant', 'system'].includes(row.type)) rows.push(row)
      } catch { /* a partial or malformed row has no steps */ }
    }
    if (floor && earliest > start) output.truncated = true
    const open = new Map<string, Extract<Step, { kind: 'tool' }>>()
    let inTurn = false, prompt: string | undefined
    for (const row of rows.reverse()) {
      const ms = Date.parse(row.timestamp), at = new Date(ms).toISOString(), content = row.message?.content
      const blocks = Array.isArray(content) ? content : []
      const add = (step: Step) => { if (ms >= start) output.steps.push(step) }
      if (row.type === 'system') {
        if (row.subtype === 'turn_duration') { inTurn = false; prompt = undefined }
      } else if (row.type === 'user') {
        if (row.isCompactSummary || row.isVisibleInTranscriptOnly || row.interruptedMessageId) continue
        const results = blocks.filter(b => b?.type === 'tool_result')
        if (results.length) {
          for (const b of results) {
            const tool = open.get(b.tool_use_id)
            if (tool) { tool.ms = Math.max(0, ms - Date.parse(tool.at)); tool.ok = b.is_error !== true; open.delete(b.tool_use_id) }
          }
          continue
        }
        const text = typeof content === 'string' ? content : blocks.find(b => b?.type === 'text')?.text
        if (typeof text !== 'string' || !text.trim()) continue
        if (!inTurn || row.promptId && row.promptId !== prompt) add({ at, kind: 'prompt', text: starter(text, !!row.isMeta, target) })
        inTurn = true; prompt = row.promptId ?? prompt
      } else {
        inTurn = true
        if (row.isApiErrorMessage) { add({ at, kind: 'error', text: apiErrorKind(row) }); continue }
        if (!isGenuineAssistant(row)) continue
        for (const b of blocks) {
          if (b?.type === 'tool_use' && typeof b.name === 'string') {
            const tool: Extract<Step, { kind: 'tool' }> = { at, kind: 'tool', tool: clipped(b.name, 120) ?? 'tool',
              what: toolWhat(b.name, b.input, true), ms: null, ok: null }
            if (typeof b.id === 'string') open.set(b.id, tool)
            add(tool)
          } else if (b?.type === 'text' && typeof b.text === 'string') {
            const text = clipped(redact(b.text), 200)
            if (text) add({ at, kind: 'text', text })
          } else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') add({ at, kind: 'thinking' })
        }
        if (row.message?.stop_reason === 'end_turn') { inTurn = false; prompt = undefined }
      }
    }
    output.steps.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    if (output.steps.length > STEP_LIMIT) { output.steps = output.steps.slice(-STEP_LIMIT); output.truncated = true }
    return output
  } finally { closeSync(fd) }
}
