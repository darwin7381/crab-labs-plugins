import { readSync } from 'node:fs'

type Fields = { [name: string]: true | Fields }
type Input = { length: number; byte(i: number): number | undefined; text(from: number, to: number): string }

/** Project JSON scalars without decoding skipped members (statusline account data, or a large transcript payload). */
function project(input: Input, fields: Fields): Record<string, any> | null {
  let pos = 0
  const peek = () => input.byte(pos)
  const whitespace = () => { while ([9, 10, 13, 32].includes(peek()!)) pos++ }
  const string = () => {
    pos++
    while (pos < input.length) {
      const c = input.byte(pos++)
      if (c === 34) return
      if (c === 92) pos++
    }
    throw Error('incomplete string')
  }
  const scalarEnd = () => {
    if (peek() === 34) { string(); return }
    const start = pos
    while (pos < input.length && ![9, 10, 13, 32, 44, 93, 125].includes(peek()!)) pos++
    if (pos === start) throw Error('missing value')
  }
  const skip = () => {
    if (peek() !== 123 && peek() !== 91) { scalarEnd(); return }
    const ends: number[] = []
    do {
      const c = peek()
      if (c === 34) { string(); continue }
      if (c === 123 || c === 91) ends.push(c === 123 ? 125 : 93)
      else if ((c === 125 || c === 93) && c !== ends.pop()) throw Error('unbalanced JSON')
      if (++pos > input.length) throw Error('incomplete object')
    } while (ends.length)
  }
  function object(wanted: Fields): Record<string, any> {
    if (input.byte(pos++) !== 123) throw Error('expected object')
    const out: Record<string, any> = {}
    whitespace()
    if (peek() !== 125) for (;;) {
      if (peek() !== 34) throw Error('expected key')
      const begin = pos
      string()
      // All selected keys are short ASCII, including their longest Unicode-escaped representation.
      const key = pos - begin <= 256 ? JSON.parse(input.text(begin, pos)) : ''
      whitespace()
      if (input.byte(pos++) !== 58) throw Error('expected colon')
      whitespace()
      const value = Object.hasOwn(wanted, key) ? wanted[key] : undefined
      if (value && value !== true && peek() === 123) out[key] = object(value)
      else if (value === true && peek() !== 123 && peek() !== 91) {
        const start = pos
        scalarEnd()
        out[key] = pos - start <= 64 * 1024 ? JSON.parse(input.text(start, pos)) : null
      } else {
        skip()
        if (value) out[key] = null
      }
      whitespace()
      if (peek() === 125) break
      if (input.byte(pos++) !== 44) throw Error('expected comma')
      whitespace()
    }
    pos++
    return out
  }
  try {
    whitespace()
    const result = object(fields)
    whitespace()
    return pos === input.length ? result : null
  } catch { return null }
}

export function selectBytes(bytes: Buffer, fields: Fields) {
  return project({ length: bytes.length, byte: i => bytes[i], text: (from, to) => bytes.toString('utf8', from, to) }, fields)
}

/** A single JSONL record can itself contain many MB of tool output. Only one chunk plus selected scalar fields live in memory. */
export function selectRecord(fd: number, start: number, length: number, fields: Fields) {
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, length))
  let offset = -1, end = -1
  return project({ length, byte(i) {
    if (i >= length) return undefined
    if (i < offset || i >= end) {
      offset = i
      end = i + readSync(fd, chunk, 0, Math.min(length - i, chunk.length), start + i)
      if (end === i) throw Error('transcript changed')
    }
    return chunk[i - offset]
  }, text(from, to) {
    if (from >= offset && to <= end) return chunk.toString('utf8', from - offset, to - offset)
    const bytes = Buffer.allocUnsafe(to - from)
    if (readSync(fd, bytes, 0, bytes.length, start + from) !== bytes.length) throw Error('transcript changed')
    return bytes.toString()
  } }, fields)
}
