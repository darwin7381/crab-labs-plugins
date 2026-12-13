// One writer, many readers (including the lane guard in a different process).
import { closeSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// Fields shared by the list, topic and recent-child views.
export const laneViewFields = ['id', 'kind', 'n', 'thread', 'status', 'created', 'last', 'runs', 'tokens_in', 'topic', 'title',
  'anchor', 'closed_at', 'topic_done', 'topic_close', 'session_id', 'transcript', 'topic_name', 'rotated'] as const

// Recently idle rows still belong in state.json. Keep their encoded bytes in
// an unlinked file (released by the OS at exit). Unchanged contiguous rows can
// go straight into the next snapshot, including escaped keys and separators.
export class StateRowFile {
  private fd: number
  private end = 0
  private buf = Buffer.allocUnsafe(64 * 1024)

  constructor(dir: string) {
    const path = join(dir, 'state-rows-' + randomUUID())
    this.fd = openSync(path, 'wx+', 0o600)
    try { unlinkSync(path) } catch (e) { closeSync(this.fd); throw e }
  }
  close() { closeSync(this.fd) }

  encode<T extends object>(rows: Record<string, T>, ids: string[]): Float64Array {
    const offsets = new Float64Array(2 * ids.length + 1)
    let batch = ''
    for (const [i, id] of ids.entries()) {
      const field = ',' + JSON.stringify(id) + ':', value = JSON.stringify(rows[id])
      offsets[2 * i] = this.end
      offsets[2 * i + 1] = this.end + Buffer.byteLength(field)
      this.end = offsets[2 * i + 1]! + Buffer.byteLength(value)
      batch += field + value
      if (batch.length >= 32 * 1024) { writeFileSync(this.fd, batch); batch = '' }
    }
    offsets[2 * ids.length] = this.end
    if (batch) writeFileSync(this.fd, batch)
    return offsets
  }

  private read(buf: Buffer, length: number, pos: number): void {
    let got = 0
    while (got < length) {
      const n = readSync(this.fd, buf, got, length - got, pos + got)
      if (!n) throw Error('short lane state cache read')
      got += n
    }
  }
  row(offsets: Float64Array, index: number): object {
    const start = offsets[2 * index + 1]!, length = offsets[2 * index + 2]! - start
    const bytes = length <= this.buf.length ? this.buf : Buffer.allocUnsafe(length)
    this.read(bytes, length, start)
    return JSON.parse(bytes.toString('utf8', 0, length))
  }
  copy(fd: number, start: number, end: number) {
    while (start < end) {
      const n = Math.min(this.buf.length, end - start)
      this.read(this.buf, n, start)
      writeFileSync(fd, this.buf.subarray(0, n))
      start += n
    }
  }
}

type Packed = { data: Record<string, object | number>; file: StateRowFile; offsets: Float64Array;
  views?: Record<string, object>; fields?: readonly string[] }
const packed = new WeakMap<object, Packed>()
export function isPackedRow(table: object, id: string) {
  return typeof packed.get(table)?.data[id] === 'number'
}

function projection<T extends object, K extends keyof T>(row: T, fields: readonly K[]): Pick<T, K> {
  const view = {} as Pick<T, K>
  for (const key of fields) if (row[key] !== undefined) view[key] = row[key]
  return Object.freeze(view)
}

// Ordinary property access materializes a mutable row exactly once. A passive
// list uses its small projection. set/delete invalidate that projection.
export function packStateRows<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, file: StateRowFile, fields?: readonly K[]): Record<string, T> {
  const ids = Object.keys(rows)
  if (ids.length < 256) return rows
  const data: Record<string, T | number> = Object.create(null)
  const views: Record<string, object> | undefined = fields ? Object.create(null) : undefined
  const offsets = file.encode(rows, ids)
  for (const [i, id] of ids.entries()) {
    data[id] = i
    if (views && fields) views[id] = projection(rows[id]!, fields)
  }
  const invalidate = (key: PropertyKey) => { if (views && typeof key === 'string') delete views[key] }
  const table = new Proxy(data, {
    get(target, key, receiver) {
      const item = Reflect.get(target, key, receiver)
      if (typeof item !== 'number') return item
      invalidate(key)
      return target[key as string] = file.row(offsets, item) as T
    },
    getOwnPropertyDescriptor(target, key) {
      const d = Reflect.getOwnPropertyDescriptor(target, key)
      if (!d || typeof d.value !== 'number') return d
      return { configurable: true, enumerable: true, get: () => table[key as string],
        set: (value: T) => { table[key as string] = value } }
    },
    set(target, key, value) { invalidate(key); return Reflect.set(target, key, value) },
    defineProperty(target, key, descriptor) { invalidate(key); return Reflect.defineProperty(target, key, descriptor) },
    deleteProperty(target, key) { invalidate(key); return Reflect.deleteProperty(target, key) },
  }) as Record<string, T>
  packed.set(table, { data, file, offsets, views, fields })
  return table
}

export function peekStateRow<T extends object>(rows: Record<string, T>, id: string): T | undefined {
  const saved = packed.get(rows)
  if (!saved) return rows[id]
  const value = saved.data[id]
  return (typeof value === 'number' ? saved.file.row(saved.offsets, value) : value) as T | undefined
}

export function stateView<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, id: string, fields: readonly K[]): Pick<T, K> | undefined {
  const stored = packed.get(rows)
  if (stored?.fields === fields && stored.views?.[id]) return stored.views[id] as Pick<T, K>
  const row = peekStateRow(rows, id)
  if (row) return projection(row, fields)
}

export function* viewStateRows<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, fields: readonly K[]): Generator<Pick<T, K>> {
  const saved = packed.get(rows)
  for (const id in saved?.data ?? rows) yield stateView(rows, id, fields)!
}

export function writeLaneState(path: string, state: Record<string, unknown>): void {
  const tmp = path + '.' + process.pid + '.tmp'
  const fd = openSync(tmp, 'w', 0o600)
  let batch = ''
  function flush() { if (batch) writeFileSync(fd, batch); batch = '' }
  function add(text: string) { batch += text; if (batch.length >= 32 * 1024) flush() }
  function writeTable(table: Record<string, unknown>) {
    const saved = packed.get(table), data = saved?.data ?? table
    let separator = '', from = -1, to = -1
    function copyRange() {
      if (from < 0) return
      flush()
      saved!.file.copy(fd, from, to)
      from = -1
    }
    add('{')
    for (const id in data) {
      if (!Object.hasOwn(data, id)) continue
      const value = data[id]
      if (saved && typeof value === 'number') {
        const start = saved.offsets[2 * value]! + (separator ? 0 : 1)
        if (start !== to) copyRange()
        if (from < 0) from = start
        to = saved.offsets[2 * value + 2]!
      } else {
        const encoded = JSON.stringify(value)
        if (encoded === undefined) continue
        copyRange()
        add(separator + JSON.stringify(id) + ':' + encoded)
      }
      separator = ','
    }
    copyRange()
    add('}')
  }

  try {
    try {
      add('{')
      let comma = ''
      for (const [key, value] of Object.entries(state)) {
        if (value === undefined) continue
        add(comma + JSON.stringify(key) + ':')
        comma = ','
        if (value && typeof value === 'object' && !Array.isArray(value)) writeTable(value as Record<string, unknown>)
        else add(JSON.stringify(value))
      }
      add('}\n')
      flush()
    } finally { closeSync(fd) }
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
