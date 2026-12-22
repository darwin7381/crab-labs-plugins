import { expect } from 'bun:test'
import { readdirSync, readlinkSync } from 'node:fs'

// The preload removes the run directory after the last file. A deferred
// sqlite3_close_v2 can otherwise outlive a successful JS close().
export function expectNoLaneFiles(root: string) {
  if (process.platform !== 'linux') return
  const open = readdirSync('/proc/self/fd').filter(n => {
    try { return readlinkSync('/proc/self/fd/' + n).startsWith(root + '/') } catch { return false }
  })
  expect(open).toBeEmpty()
}
