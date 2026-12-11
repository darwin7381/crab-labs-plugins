import { closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs'
import { isGenuineAssistant, TRANSCRIPT_TAIL_BYTES } from './liveness.ts'

import { redact } from './duty-officer.ts'
import { isWallRecord } from './usage-wall.ts'

export type ChildDoing =
  | { kind: 'tool'; tool: string; what: string | null; since: string }
  | { kind: 'thinking' | 'writing'; since: string }

const WIDE_TAIL = 512 * 1024
const FIRST_LINE = 256 * 1024
const READ_BUDGET = WIDE_TAIL + TRANSCRIPT_TAIL_BYTES
type ReadAt = (fd: number, buf: Buffer, offset: number, length: number, position: number) => number

export function clipped(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null
  const flat = value.replace(/\s+/gu, ' ').trim()
  // Two UTF-16 code units suffice for each Unicode code point.
  return Array.from(flat.slice(0, limit * 2)).slice(0, limit).join('') || null
}

export function toolWhat(tool: string, input: any, mask = false): string | null {
  const show = (v: unknown, limit: number) => clipped(mask ? redact(v) : v, limit)
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': return show(input?.file_path, 120)
    case 'NotebookEdit': return show(input?.notebook_path ?? input?.file_path, 120)   // its path field is notebook_path
    case 'Bash':
      if (mask && typeof input?.command === 'string' && input.command.trim() && input.description?.includes?.(input.command.trim())) return null
      return show(input?.description, 120)
    case 'Agent': case 'Task':
      if (mask && typeof input?.prompt === 'string' && input.prompt.trim() && input.description?.includes?.(input.prompt.trim())) return null
      return show(input?.description, 120)
    case 'Grep': case 'Glob': return show(input?.pattern, 80)
    case 'WebSearch': return show(input?.query, 80)
    case 'Skill': return show(input?.skill, 120)
    case 'WebFetch':
      if (typeof input?.url !== 'string') return null
      try { return show(new URL(input.url).host, 120) } catch { return null }
    default: return null
  }
}

function parse(line: string): any {
  try { return JSON.parse(line) } catch { return null }
}

function timestamp(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

type Summary = { model: string | null; doing: ChildDoing | null; last_text: string | null; last_tool: { name: string; at: string | null } | null; walled: boolean | null }
function summarize(bytes: Buffer, offset: number): Summary & { relevant: boolean } {
  const result: Summary & { relevant: boolean } = { model: null, doing: null, last_text: null, last_tool: null, walled: null, relevant: false }
  // At a nonzero offset the first bytes may be inside a JSON value. Neither
  // that fragment nor the unterminated line at EOF is a transcript record.
  const lines = bytes.toString('utf8').split('\n')
  let pending: string | null = null
  for (let i = offset ? 1 : 0; i < lines.length - 1; i++) {
    const row = parse(lines[i]!)
    const blocks = row?.message?.content
    const since = timestamp(row?.timestamp)
    if (row?.type === 'assistant') {
      result.relevant = true
      result.walled = isWallRecord(row)
      if (isGenuineAssistant(row)) {
        const tool = Array.isArray(blocks) && blocks.findLast(b => b?.type === 'tool_use' && typeof b.name === 'string')
        if (tool) result.last_tool = { name: tool.name, at: since }
        result.model = typeof row.message?.model === 'string' ? row.message.model : null
        const last = Array.isArray(blocks) && blocks.findLast(b => b?.type === 'text')
        result.last_text = clipped(redact(last?.text), 300)
      }
      pending = null
      const end = Array.isArray(blocks) && blocks.at(-1)
      result.doing = null
      if (!since) continue
      if (end?.type === 'tool_use' && typeof end.id === 'string' && typeof end.name === 'string') {
        pending = end.id
        result.doing = { kind: 'tool', tool: clipped(end.name, 120) ?? 'tool', what: toolWhat(end.name, end.input, true), since }
      } else if (end?.type === 'thinking' || end?.type === 'text') {
        result.doing = { kind: end.type === 'thinking' ? 'thinking' : 'writing', since }
      }
    } else if (row?.type === 'user' && since && Array.isArray(blocks)) {
      const results = blocks.filter(b => b?.type === 'tool_result' && typeof b.tool_use_id === 'string')
      if (!results.length) continue
      result.relevant = true
      if (pending !== null && !results.some(b => b.tool_use_id === pending)) continue
      pending = null
      result.doing = { kind: 'thinking', since }
    }
  }
  return result
}

type Details = Summary & { started_at: string | null }
type Entry = { ino: number; size: number; mtimeMs: number; details: Details }

export class ChildTranscripts {
  private cache = new Map<string, Entry>()
  constructor(private readonly readAt: ReadAt = readSync) {}

  private range(fd: number, start: number, length: number): Buffer {
    const buf = Buffer.allocUnsafe(length)
    if (length && this.readAt(fd, buf, 0, length, start) !== length) throw Error('short transcript read')
    return buf
  }

  private firstTimestamp(fd: number, st: Stats, tail: Buffer, start: number): { at: string | null; bytesRead: number } {
    const limit = Math.min(st.size, FIRST_LINE + 1)
    const chunks: Buffer[] = []
    let bytesRead = 0
    // On a small file the tail already contains the first line. On a large
    // one stop at its first newline, usually in the first 4 KiB.
    for (let pos = 0; pos < limit;) {
      const chunk = pos >= start ? tail.subarray(pos - start, limit - start)
        : this.range(fd, pos, Math.min(4096, limit - pos, start - pos))
      if (pos < start) bytesRead += chunk.length
      const nl = chunk.indexOf(10)
      if (nl >= 0) {
        chunks.push(chunk.subarray(0, nl))
        return { at: timestamp(parse(Buffer.concat(chunks).toString('utf8'))?.timestamp), bytesRead }
      }
      chunks.push(chunk)
      pos += chunk.length
    }
    return { at: st.size > FIRST_LINE && st.birthtimeMs > 0 ? st.birthtime.toISOString() : null, bytesRead }
  }

  read(path: string, st: Stats): Details {
    const cached = this.cache.get(path)
    if (cached?.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.details
    const fd = openSync(path, 'r')
    try {
      const actual = fstatSync(fd)
      if (actual.ino !== st.ino || actual.size !== st.size || actual.mtimeMs !== st.mtimeMs) throw Error('transcript replaced')
      // Include the delimiter before the window so a row starting exactly at its boundary counts.
      let start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES - 1)
      let bytes = this.range(fd, start, st.size - start)
      const first = cached?.ino === st.ino && cached.size < st.size && cached.details.started_at
        ? { at: cached.details.started_at, bytesRead: 0 } : this.firstTimestamp(fd, st, bytes, start)
      let summary = summarize(bytes, start)
      if (start && !summary.relevant) {
        // A long first row and a long tail can both need widening on a cold
        // read. Share the total budget and never reread the initial tail.
        const window = Math.min(WIDE_TAIL + 1, READ_BUDGET - first.bytesRead)
        const wider = Math.max(0, st.size - window)
        bytes = Buffer.concat([this.range(fd, wider, start - wider), bytes])
        start = wider
        summary = summarize(bytes, start)
      }
      const previous = start && cached?.ino === st.ino && cached.size < st.size ? cached.details : null
      const details = { started_at: first.at, last_tool: summary.last_tool ?? previous?.last_tool ?? null,
        walled: summary.walled ?? previous?.walled ?? false, model: summary.model, last_text: summary.last_text, doing: summary.doing }
      this.cache.set(path, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, details })
      return details
    } finally { closeSync(fd) }
  }

  retain(paths: Set<string>): void {
    for (const path of this.cache.keys()) if (!paths.has(path)) this.cache.delete(path)
  }
}
