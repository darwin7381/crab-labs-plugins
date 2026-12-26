import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { appendedLines, linesBack, transcriptMark, type Mark } from './transcript-lines.ts'

export function turnMark(path?: string): Mark | null {
  try { return path ? transcriptMark(path) : null } catch { return null }
}

// A Stop hook summary can precede a veto. Only turn_duration ends a prompt.
// It may omit promptId, so never borrow an ending across another prompt.
export function endedDuringRestart(mark: Mark | null, path: string, session: string, prompt: string): boolean {
  if (!mark || mark.path !== path || mark.ino == null) return false
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.ino !== mark.ino || stat.size <= mark.size) return false
    const cursor = { scanned: mark.size, start: mark.size }
    let ended = false, held = false
    for (const { text } of appendedLines(fd, stat.size, cursor, Infinity)) {
      if (!text) { ended = false; continue }
      const row = JSON.parse(text)
      if (row.isSidechain || row.agentId || row.querySource && row.querySource !== 'repl_main_thread') continue
      if (row.sessionId && row.sessionId !== session || row.promptId && row.promptId !== prompt) return false
      if (row.type === 'system' && row.subtype === 'stop_hook_summary') held = !!row.hookErrors?.length
      if (row.type === 'system' && row.subtype === 'turn_duration') ended = true
      else if (['user', 'assistant', 'api-request'].includes(row.type)) ended = false
    }
    const end = turnMark(path)
    return ended && !held && cursor.start === stat.size && end?.ino === stat.ino && end.size === stat.size
  } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
}

const PROMPT_METADATA = new Set(['attachment', 'file-history-snapshot', 'queue-operation', 'last-prompt', 'mode', 'permission-mode', 'atis-latch'])
const PROMPT_TAIL_BYTES = 1024 * 1024

// UserPromptSubmit can arrive on either side of the user row. Only known setup
// records may follow it. Even api-request-route is too late to recover.
export function onlyPrompt(mark: Mark | null, path: string, session: string, prompt: string): boolean {
  if (!mark || mark.path !== path) return false
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || mark.ino != null && stat.ino !== mark.ino || stat.size < mark.size) return false
    const from = stat.size > PROMPT_TAIL_BYTES ? stat.size - PROMPT_TAIL_BYTES + 1 : 0
    let next = stat.size
    for (const line of linesBack(fd, stat.size, from, PROMPT_TAIL_BYTES)) {
      if (line.next !== next) return false // linesBack skips a partial final line
      next = line.start
      const row = JSON.parse(line.text), content = row.message?.content
      if (row.isSidechain || row.agentId || row.querySource && row.querySource !== 'repl_main_thread' ||
          row.sessionId != null && row.sessionId !== session || row.promptId != null && row.promptId !== prompt ||
          row.interruptedMessageId != null || row.toolUseResult != null ||
          Array.isArray(content) && content.some(b => b.type === 'tool_result')) return false
      if (PROMPT_METADATA.has(row.type)) continue
      if (row.type !== 'user' || row.sessionId !== session || row.promptId !== prompt) return false
      const end = turnMark(path)
      return end?.ino === stat.ino && end.size === stat.size
    }
    return false
  } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
}

const TOOL_TAIL_BYTES = 1024 * 1024
type ToolCheck = 'main' | 'missing_id' | 'no_transcript' | 'unreadable' | 'not_found'

/** A child can share the session and prompt. Only a main assistant's own tool_use proves this boundary. */
export function checkMainTool(path: string | undefined, session: string, prompt: string, id?: string): ToolCheck {
  if (typeof id !== 'string' || !id.trim()) return 'missing_id'
  if (!path) return 'no_transcript'
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) return 'unreadable'
      // linesBack reads one byte before 'from' to check for a complete first row.
      const from = stat.size > TOOL_TAIL_BYTES ? stat.size - TOOL_TAIL_BYTES + 1 : 0
      for (const { text } of linesBack(fd, stat.size, from)) {
        if (!text.includes(id)) continue
        let row
        try { row = JSON.parse(text) } catch { continue }
        if (row?.type !== 'assistant' || row.isSidechain || row.agentId || row.isApiErrorMessage ||
            row.sessionId && row.sessionId !== session || row.promptId && row.promptId !== prompt ||
            row.querySource && row.querySource !== 'repl_main_thread' || row.message?.role && row.message.role !== 'assistant') continue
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
