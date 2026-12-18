// The tg daemon is the sole writer. Rotate before an append so a crash leaves
// the old segment intact and a reader can discover it even without a live file.
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, renameSync } from 'node:fs'
import { linesBack } from './transcript-lines.ts'
import { basename, dirname, join } from 'node:path'

export const journalNames = ['lanes', 'ledger', 'routing'] as const
export type JournalName = typeof journalNames[number]

export function journalFiles(path: string): string[] {
  const base = basename(path, '.jsonl'), dir = dirname(path)
  const pattern = /^(lanes|ledger|routing)(?:\.(\d+))?\.(\d{8})\.jsonl$/
  let files: string[]
  try { files = readdirSync(dir) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e }
  const older = files.flatMap(name => {
    const m = pattern.exec(name)
    return m?.[1] === base ? [{ name, day: m[3]!, part: Number(m[2] ?? 0) }] : []
  }).sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part)
  return [...older.map(f => join(dir, f.name)), ...(files.includes(basename(path)) ? [path] : [])]
}

export function journalLimit(): number {
  const value = Number(process.env.LANES_JOURNAL_MAX_BYTES)
  return Number.isSafeInteger(value) && value > 0 ? value : 8 * 1024 * 1024
}

export function rotateJournal(path: string, incoming: number, limit: number, now = new Date()): void {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile()) throw Error('cannot rotate a non-file journal')
  if (!file.size || file.size + incoming <= limit) return
  const base = path.slice(0, -'.jsonl'.length), day = now.toISOString().slice(0, 10).replaceAll('-', '')
  let target = base + '.' + day + '.jsonl', part = 0
  while (existsSync(target)) target = base + '.' + ++part + '.' + day + '.jsonl'
  renameSync(path, target)
  closeSync(openSync(path, 'a', 0o600))
}

// Decode only after finding LF, including when a UTF-8 codepoint spans chunks.
// An append-only reader commits its cursor only through the last complete record.
export function* journalLines(fd: number, from = 0, end = fstatSync(fd).size, includeFinal = false) {
  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end - from))
  let start = from, parts: Buffer[] = []
  for (let pos = from; pos < end;) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos)
    if (!n) throw Error('short read of journal')
    let lo = 0, nl = buf.indexOf(10, lo)
    while (nl >= 0 && nl < n) {
      const tail = buf.subarray(lo, nl)
      const text = parts.length ? Buffer.concat([...parts, tail]).toString() : tail.toString()
      const next = pos + nl + 1
      yield { start, next, text, terminated: true }
      start = next; parts = []; lo = nl + 1
      nl = buf.indexOf(10, lo)
    }
    if (lo < n) parts.push(Buffer.from(buf.subarray(lo, n)))
    pos += n
  }
  if (includeFinal && parts.length) yield { start, next: end, text: Buffer.concat(parts).toString(), terminated: false }
}

export function* fileLines(path: string, includeFinal = false, from = 0) {
  const fd = openSync(path, 'r')
  try { yield* journalLines(fd, from, fstatSync(fd).size, includeFinal) } finally { closeSync(fd) }
}

// One total byte budget across the live file and the latest rolled segments.
export function* journalTail(files: string[], budget: number) {
  for (const path of files.slice().reverse()) {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      yield* linesBack(fd, size, Math.max(0, size - budget + (size > budget ? 1 : 0)))
      budget -= size
      if (budget <= 0) return
    } finally { closeSync(fd) }
  }
}
