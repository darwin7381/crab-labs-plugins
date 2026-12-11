import { closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs'
import { isGenuineAssistant } from './liveness.ts'
import { callUsage, maxUsage, type CallUsage } from './transcript-usage.ts'

export type ChildTokens = { in: number; out: number }
export const USAGE_BYTES_PER_COMPOSITION = 4_000_000
type Budget = { remaining: number }
type Cursor = {
  ino: number; size: number; mtime: number; offset: number; partial: Buffer[]
  messages: Map<string, CallUsage>; total: ChildTokens
}
type ReadAt = (fd: number, buf: Buffer, offset: number, length: number, position: number) => number

function countLine(cursor: Cursor, bytes: Buffer): void {
  let row
  try { row = JSON.parse(bytes.toString('utf8')) } catch { return }
  const m = row?.message
  if (!isGenuineAssistant(row) || typeof m?.id !== 'string' || !m.id || !m.usage) return
  const snapshot = callUsage(m.usage)
  if (![snapshot.in, snapshot.out].every(n => Number.isSafeInteger(n) && n >= 0)) return
  const previous = cursor.messages.get(m.id)
  const usage = maxUsage(previous, snapshot)
  cursor.total.in += usage.in - (previous?.in ?? 0)
  cursor.total.out += usage.out - (previous?.out ?? 0)
  cursor.messages.set(m.id, usage)
}

// Keep unfinished UTF-8 bytes until the writer terminates the line, including across compositions.
function consume(cursor: Cursor, bytes: Buffer): void {
  let start = 0
  for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, start)) {
    const tail = bytes.subarray(start, nl)
    countLine(cursor, cursor.partial.length ? Buffer.concat([...cursor.partial, tail]) : tail)
    cursor.partial = []
    start = nl + 1
  }
  if (start < bytes.length) cursor.partial.push(Buffer.from(bytes.subarray(start)))
}

export class ChildUsage {
  private cursors = new Map<string, Cursor>()
  constructor(private readonly readAt: ReadAt = readSync) {}

  read(path: string, st: Stats, budget: Budget): ChildTokens | null {
    let c = this.cursors.get(path)
    if (!c || c.ino !== st.ino || st.size < c.size || (st.size === c.size && st.mtimeMs !== c.mtime)) {
      c = { ino: st.ino, size: st.size, mtime: st.mtimeMs, offset: 0, partial: [], messages: new Map(), total: { in: 0, out: 0 } }
      this.cursors.set(path, c)
    }
    c.size = st.size
    c.mtime = st.mtimeMs
    const length = Math.min(budget.remaining, st.size - c.offset)
    if (length > 0) {
      let fd: number | undefined
      try {
        fd = openSync(path, 'r')
        const before = fstatSync(fd)
        if (before.ino !== st.ino || before.size !== st.size || before.mtimeMs !== st.mtimeMs) return null
        const buf = Buffer.allocUnsafe(Math.min(length, 128 * 1024))
        const end = c.offset + length
        while (c.offset < end) {
          const n = this.readAt(fd, buf, 0, Math.min(buf.length, end - c.offset), c.offset)
          if (!n) throw Error('transcript shortened during usage read')
          budget.remaining -= n
          consume(c, buf.subarray(0, n))
          c.offset += n
        }
        const after = fstatSync(fd)
        if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
          if (after.size <= st.size) this.cursors.delete(path)
          return null
        }
      } catch {
        this.cursors.delete(path)
        return null
      } finally { if (fd !== undefined) closeSync(fd) }
    }
    return c.offset === st.size && c.partial.length === 0 ? { ...c.total } : null
  }

  retain(paths: Set<string>): void {
    for (const path of this.cursors.keys()) if (!paths.has(path)) this.cursors.delete(path)
  }
}
