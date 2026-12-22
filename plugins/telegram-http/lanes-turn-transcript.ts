import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { MainEvent } from './lanes-main.ts'
import { linesBack, transcriptMark, type Mark } from './transcript-lines.ts'

export function turnMark(path?: string): Mark | null {
  try { return path ? transcriptMark(path) : null } catch { return null }
}

const TOOL_TAIL_BYTES = 1024 * 1024
type ToolCheck = 'main' | 'missing_id' | 'no_transcript' | 'unreadable' | 'not_found' | 'subagent' | 'ambiguous' | 'missing_result'

function mainMessage(row: any, session: string, prompt: string): boolean {
  return !row.isSidechain && !row.agentId && !row.isApiErrorMessage &&
    (!row.sessionId || row.sessionId === session) && (!row.promptId || row.promptId === prompt) &&
    (!row.querySource || row.querySource === 'repl_main_thread') && (!row.message?.role || row.message.role === row.type)
}

/** With no ID, require a unique call in the latest main assistant message and its subsequent user result.
 * Scan the whole step for duplicates, even if only one of two identical calls has finished. */
function completedTool(fd: number, size: number, from: number, session: string, prompt: string, hook: MainEvent): ToolCheck {
  const results = new Set<string>()
  let candidate: string | undefined
  let sawAssistant = false, end = size
  for (const { text, start, next } of linesBack(fd, size, from)) {
    if (next !== end) return 'not_found' // unfinished tail
    end = start
    let row
    try { row = JSON.parse(text) } catch { return 'not_found' }
    if (row?.type !== 'assistant' && row?.type !== 'user') continue
    if (!mainMessage(row, session, prompt)) {
      if (!sawAssistant) return 'not_found'
      continue
    }
    const blocks = row.message?.content
    if (row.type === 'user') {
      if (sawAssistant) continue
      // Only results seen before reaching the newest assistant while reading backwards can belong to it.
      if (!Array.isArray(blocks) || !blocks.some(b => b?.type === 'tool_result')) return 'not_found'
      for (const b of blocks) if (b?.type === 'tool_result') {
        if (results.has(b.tool_use_id)) return 'ambiguous'
        results.add(b.tool_use_id)
      }
      continue
    }
    if (!Array.isArray(blocks)) return 'not_found'
    for (const b of blocks) {
      if (b?.type !== 'tool_use' || b.name !== hook.tool_name || !isDeepStrictEqual(b.input, hook.tool_input)) continue
      if (candidate) return 'ambiguous'
      if (sawAssistant || typeof b.id !== 'string' || !b.id.trim()) return 'not_found'
      candidate = b.id
    }
    sawAssistant = true
  }
  if (end !== from || !candidate) return 'not_found'
  return results.has(candidate) ? 'main' : 'missing_result'
}

/** A child can share the session and prompt. Never let an unmatched or malformed ID fall back to input matching. */
export function checkMainTool(path: string | undefined, session: string, prompt: string, hook: MainEvent, previous?: Mark | null): ToolCheck {
  const { tool_use_id: id, tool_name: name, tool_input: input } = hook
  if (id == null) {
    if (hook.has_agent_id || hook.has_agent_type) return 'subagent'
    if (typeof name !== 'string' || !name.trim() || name.split('__').at(-1) === 'watch_keep' ||
        !input || typeof input !== 'object' || Array.isArray(input) || hook.tool_input_complete === false) return 'missing_id'
    // A pre-upgrade hook clips each top-level string at 3000 characters without saying so.
    if (!hook.tool_input_complete && Object.values(input).some(v => typeof v === 'string' && v.length >= 3000)) return 'missing_id'
  } else if (typeof id !== 'string' || !id.trim()) return 'missing_id'
  if (!path) return 'no_transcript'
  if (id == null && hook.transcript_path && hook.transcript_path !== path) return 'not_found'
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) return 'unreadable'
      // linesBack reads one byte before 'from' to check for a complete first row.
      const from = stat.size > TOOL_TAIL_BYTES ? stat.size - TOOL_TAIL_BYTES + 1 : 0
      if (id == null) {
        if (!previous || previous.path !== path || previous.ino !== null && previous.ino !== stat.ino ||
            previous.size < from || previous.size >= stat.size) return 'not_found'
        return completedTool(fd, stat.size, previous.size, session, prompt, hook)
      }
      for (const { text } of linesBack(fd, stat.size, from)) {
        if (!text.includes(id)) continue
        let row
        try { row = JSON.parse(text) } catch { continue }
        if (row?.type !== 'assistant' || !mainMessage(row, session, prompt)) continue
        const blocks = row.message?.content
        if (Array.isArray(blocks) && blocks.some(block => block?.type === 'tool_use' && block.id === id)) return 'main'
      }
      return 'not_found'
    } finally { closeSync(fd) }
  } catch { return 'unreadable' }
}

function isInterruption(row: any): boolean {
  const content = row.message?.content
  return row.type === 'user' && row.message?.role === 'user' && (row.rowSource == null || row.rowSource === 'harness')
    && typeof row.interruptedMessageId === 'string' && !!row.interruptedMessageId
    && Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
    && ['[Request interrupted by user]', '[Request interrupted by user for tool use]'].includes(content[0].text)
}

type Append = { mark: Mark | null; signal?: 'interrupted' | 'activity'; uuid?: string }

/** Read only complete rows appended past the hook/poll boundary. Prefer the newest attributable row.
 * Some assistants omit promptId but name the marker as their parent, even within the same append. */
export function turnAppend(mark: Mark | null, path: string, session: string, prompt: string, marker?: string, since?: number): Append {
  const end = turnMark(path)
  if (!end || (end.ino === null && mark?.ino != null)) return { mark }
  if (!mark || mark.path !== path || mark.ino !== null && end.ino !== mark.ino || end.size < mark.size) return { mark: end }
  if (end.size === mark.size) return { mark: end }

  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    if (fstatSync(fd).ino !== end.ino) return { mark }
    const result: Append = { mark }
    const parents = new Set<string>()
    for (const line of linesBack(fd, end.size, mark.size, Infinity)) {
      if (result.mark === mark) result.mark = { ...end, size: line.next }
      let row
      try { row = JSON.parse(line.text) } catch { continue }
      if (!row?.type || row.sessionId !== session || row.isSidechain || row.agentId ||
          row.querySource && row.querySource !== 'repl_main_thread') continue
      if (since && row.timestamp && Date.parse(row.timestamp) < since) continue
      if (row.promptId === prompt) {
        if (isInterruption(row)) {
          if (row.uuid && row.uuid === marker) continue // replay of the marker already consumed
          if (!parents.has(row.uuid)) return { ...result, signal: 'interrupted', uuid: row.uuid }
        }
        return { ...result, signal: 'activity' }
      }
      if (!row.promptId && typeof row.parentUuid === 'string') {
        if (marker && row.parentUuid === marker) return { ...result, signal: 'activity' }
        parents.add(row.parentUuid)
      }
    }
    return result
  } catch { return { mark } } finally { if (fd !== undefined) closeSync(fd) }
}
