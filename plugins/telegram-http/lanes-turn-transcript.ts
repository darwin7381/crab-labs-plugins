import { closeSync, fstatSync, openSync } from 'node:fs'
import { linesBack, transcriptMark, type Mark } from './transcript-lines.ts'

export function turnMark(path?: string): Mark | null {
  try { return path ? transcriptMark(path) : null } catch { return null }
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
