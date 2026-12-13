import { readSync, statSync } from 'node:fs'

export type Mark = { path: string; ino: number | null; size: number }

export function transcriptMark(path: string): Mark {
  try { const s = statSync(path); return { path, ino: s.ino, size: s.size } }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return { path, ino: null, size: 0 } }
}
// Read complete JSONL records backwards. Skip oversized rows and an
// unterminated last row. Offsets are bytes, including when a UTF-8 character spans reads.
export function* linesBack(fd: number, size: number, from = 0, maxBytes = 256 * 1024) {
  // Include the preceding newline so a row already in progress at 'from' is excluded.
  const floor = Math.max(0, from - 1)
  let end = size, pos = size, complete = false
  let parts: Buffer[] = []
  while (pos > floor) {
    const length = Math.min(pos - floor, 64 * 1024)
    pos -= length
    const buf = Buffer.allocUnsafe(length)
    if (readSync(fd, buf, 0, length, pos) !== length) throw Error('transcript changed during read')
    let hi = length
    while (hi > 0) {
      const nl = buf.lastIndexOf(10, hi - 1), start = pos + nl + 1
      if (complete && end - start < maxBytes) parts.push(buf.subarray(nl + 1, hi))
      if (nl < 0 && pos > floor) break
      if (start < from) return
      if (complete) yield { start, next: end + 1, text: end - start < maxBytes ? Buffer.concat(parts.reverse()).toString() : '' }
      end = start - 1; hi = nl; complete = true; parts = []
    }
  }
}

// Keep the seek position separately from the beginning of an unfinished row.
// A growing multi-MiB tool payload is scanned for its newline only once.
export type ForwardCursor = { scanned: number; start: number }
export function* appendedLines(fd: number, size: number, cursor: ForwardCursor, budget = 16 * 1024 * 1024) {
  const end = Math.min(size, cursor.scanned + budget)
  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end - cursor.scanned))
  while (cursor.scanned < end) {
    const pos = cursor.scanned
    const n = readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos)
    if (!n) throw Error('transcript changed during read')
    for (let i = buf.indexOf(10); i >= 0 && i < n; i = buf.indexOf(10, i + 1)) {
      const start = cursor.start, length = pos + i - start
      let text = ''
      if (start >= pos) text = buf.toString('utf8', start - pos, i)
      else if (length <= 256 * 1024) {
        const row = Buffer.allocUnsafe(length)
        if (readSync(fd, row, 0, length, start) !== length) throw Error('transcript changed during read')
        text = row.toString()
      }
      cursor.start = pos + i + 1
      yield { start, next: cursor.start, text }
    }
    cursor.scanned += n
  }
}
