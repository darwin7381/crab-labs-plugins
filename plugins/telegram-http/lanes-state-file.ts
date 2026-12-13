// One writer, many readers (including the lane guard in a different process).
// Bound temporary strings to a batch of records, even on the first save of a legacy state.
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'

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
        for (const id in value) {
          if (!Object.hasOwn(value, id)) continue
          const encoded = JSON.stringify((value as Record<string, unknown>)[id])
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
