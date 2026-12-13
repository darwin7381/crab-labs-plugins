// One writer, many readers (including the lane guard in a different process).
// Bound temporary strings to a batch of records, even on the first save of a legacy state.
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'

// Fields shared by the list, topic and recent-child views.
export const laneViewFields = ['id', 'kind', 'n', 'thread', 'status', 'last', 'runs', 'tokens_in', 'topic', 'title',
  'anchor', 'closed_at', 'topic_done', 'topic_close', 'session_id', 'transcript', 'topic_name', 'rotated'] as const

// Recently idle records still belong in state.json. Keep their original JSON
// representation until a caller needs a mutable object. Untouched rows can be
// copied into every subsequent atomic snapshot without another stringify.
type PackedRows = { data: Record<string, object | string>; views?: Record<string, object>; fields?: readonly string[] }
const packed = new WeakMap<object, PackedRows>()

export function packStateRows<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, fields?: readonly K[]): Record<string, T> {
  const ids = Object.keys(rows)
  if (ids.length < 256) return rows
  const data: Record<string, T | string> = Object.create(null)
  const views: Record<string, object> | undefined = fields ? Object.create(null) : undefined
  for (const id of ids) {
    const row = rows[id]!
    data[id] = JSON.stringify(row)
    if (views && fields) {
      const view = {} as Pick<T, K>
      for (const key of fields) if (row[key] !== undefined) view[key] = row[key]
      views[id] = view
    }
  }
  const table = new Proxy(data, {
    get(target, key, receiver) {
      if (typeof key !== 'string' || !Object.hasOwn(target, key)) return Reflect.get(target, key, receiver)
      const item = target[key]
      if (typeof item !== 'string') return item
      if (views) delete views[key]
      return target[key] = JSON.parse(item)
    },
    getOwnPropertyDescriptor(target, key) {
      const d = Reflect.getOwnPropertyDescriptor(target, key)
      if (!d || typeof d.value !== 'string') return d
      return { configurable: true, enumerable: true, get: () => table[key as string],
        set: (value: T) => { table[key as string] = value } }
    },
    set(target, key, value) {
      if (views && typeof key === 'string') delete views[key]
      return Reflect.set(target, key, value)
    },
    defineProperty(target, key, descriptor) {
      if (views && typeof key === 'string') delete views[key]
      return Reflect.defineProperty(target, key, descriptor)
    },
    deleteProperty(target, key) {
      if (views && typeof key === 'string') delete views[key]
      return Reflect.deleteProperty(target, key)
    },
  }) as Record<string, T>
  packed.set(table, { data, views, fields })
  return table
}

export function peekStateRow<T extends object>(rows: Record<string, T>, id: string): T | undefined {
  const data = packed.get(rows)
  if (!data) return rows[id]
  const item = data.data[id]
  return typeof item === 'string' ? JSON.parse(item) : item as T | undefined
}

export function stateView<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, id: string, fields: readonly K[]): Pick<T, K> | undefined {
  const stored = packed.get(rows)
  if (stored?.fields === fields && stored.views?.[id]) return stored.views[id] as Pick<T, K>
  return peekStateRow(rows, id)
}

export function* viewStateRows<T extends object, K extends Extract<keyof T, string>>(rows: Record<string, T>, fields: readonly K[]): Generator<Pick<T, K>> {
  const saved = packed.get(rows)
  for (const id in saved?.data ?? rows) yield stateView(rows, id, fields)!
}

export function writeLaneState(path: string, state: Record<string, unknown>): void {
  const tmp = path + '.' + process.pid + '.tmp'
  const fd = openSync(tmp, 'w', 0o600)
  let batch = '{'
  function add(text: string) {
    batch += text
    if (batch.length >= 32 * 1024) { writeFileSync(fd, batch); batch = '' }
  }
  try {
    try {
      let comma = ''
      for (const [key, value] of Object.entries(state)) {
        if (value === undefined) continue
        add(comma + JSON.stringify(key) + ':')
        comma = ','
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          add(JSON.stringify(value))
          continue
        }
        add('{')
        let sep = ''
        const saved = packed.get(value)?.data
        const entries = saved ?? value as Record<string, unknown>
        for (const id in entries) {
          if (!Object.hasOwn(entries, id)) continue
          const item = entries[id]
          const encoded = saved && typeof item === 'string' ? item : JSON.stringify(item)
          if (encoded === undefined) continue
          add(sep + JSON.stringify(id) + ':' + encoded)
          sep = ','
        }
        add('}')
      }
      writeFileSync(fd, batch + '}\n')
    } finally { closeSync(fd) }
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
