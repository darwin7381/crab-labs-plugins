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
