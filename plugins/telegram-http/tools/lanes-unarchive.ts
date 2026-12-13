// Offline rollback to a reader that only knows state.json and the live journals.
// bun --no-env-file tools/lanes-unarchive.ts <lanes-dir> [path-to-bot.pid]
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileLines, journalFiles, journalNames } from '../journal-files.ts'
import { journalIndexName } from '../lanes-index.ts'
import type { SavedThread } from '../lanes-archive.ts'
import type { Lane } from '../lanes.ts'

function requireStopped(path: string) {
  let text: string
  try { text = readFileSync(path, 'utf8').trim() }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
  // The exclusive server lock is acquired before the best-effort PID write.
  // Older locks contain a bare PID.
  if (text.startsWith('{')) text = String(JSON.parse(text).pid)
  const pid = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(pid) || pid < 1) throw Error('Invalid PID in ' + path)
  try { process.kill(pid, 0) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return; throw e }
  throw Error('Daemon PID ' + pid + ' is alive. Stop it before unarchiving.')
}

function mergeState(path: string, archive: string) {
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const lanes = new Map<string, Lane>(), threads = new Map<string, SavedThread>()
  // A revived lane can be archived again without its thread. The two newest
  // records are independent, just like the two tables in the archive index.
  for (const { text, start } of fileLines(archive, true)) {
    if (!text.trim()) continue
    let record: Lane & { archived_thread?: SavedThread }
    try { record = JSON.parse(text) }
    catch { throw Error('Malformed archive JSON at byte ' + start) }
    const { archived_thread: saved, ...lane } = record
    if (!lane.id || typeof lane.id !== 'string' || (saved && typeof saved.value?.id !== 'string'))
      throw Error('Invalid archive record at byte ' + start)
    lanes.set(lane.id, lane)
    if (saved) {
      threads.delete(saved.value.id)
      threads.set(saved.value.id, saved)
    }
  }
  state.lanes ??= {}
  state.threads ??= {}
  for (const [id, lane] of lanes) if (!Object.hasOwn(state.lanes, id)) state.lanes[id] = lane
  // Live state may have advanced since archival, including a key reassignment.
  for (const [id, saved] of [...threads].reverse()) {
    if (Object.hasOwn(state.threads, id)) continue
    state.threads[id] = saved.value
    if (saved.sent) (state.thread_sent ??= {})[id] ??= saved.sent
    if (saved.indexedKey) (state.thread_keys ??= {})[saved.indexedKey] ??= id
  }
  return JSON.stringify(state) + '\n'
}

function stage(path: string, write: (fd: number) => void) {
  const fd = openSync(path, 'wx', 0o600)
  try { write(fd); fsyncSync(fd) } finally { closeSync(fd) }
}

function concatenate(fd: number, files: string[]) {
  const buf = Buffer.allocUnsafe(128 * 1024)
  let separate = false
  for (const path of files) {
    const input = openSync(path, 'r')
    try {
      let first = true
      for (let n; (n = readSync(input, buf, 0, buf.length, null)) > 0;) {
        if (first && separate) writeFileSync(fd, '\n')
        first = false
        writeFileSync(fd, buf.subarray(0, n))
        separate = buf[n - 1] !== 10
      }
    } finally { closeSync(input) }
  }
}

export function unarchive(dir: string, pidFile = join(process.env.TELEGRAM_STATE_DIR ?? join(dirname(dir), '.telegram-state'), 'bot.pid')) {
  const check = () => {
    requireStopped(pidFile)
    requireStopped(join(dirname(pidFile), 'bot.lock'))
    requireStopped(join(dir, 'bot.pid'))
  }
  check()
  const pending = join(dir, '.lanes-unarchive.pending')
  const archive = join(dir, 'lanes-archive.jsonl')
  const rolls = journalNames.map(name => {
    const live = join(dir, name + '.jsonl')
    const files = journalFiles(live)
    return { live, files, older: files.filter(f => f !== live) }
  }).filter(r => r.older.length)
  if (!existsSync(pending)) {
    if (!existsSync(archive) && !rolls.length) return
    const tmp = mkdtempSync(join(dir, '.lanes-unarchive-'))
    try {
      const state = join(dir, 'state.json')
      if (existsSync(archive)) {
        const merged = mergeState(state, archive)
        copyFileSync(state, join(tmp, 'state.json'))
        stage(join(tmp, 'state.json.new'), fd => writeFileSync(fd, merged))
      }
      for (const { live, files } of rolls) {
        if (existsSync(live)) copyFileSync(live, join(tmp, basename(live)))
        stage(join(tmp, basename(live) + '.new'), fd => concatenate(fd, files))
      }
      check()
      renameSync(tmp, pending)
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      throw error
    }
  }
  // Only a fully staged operation is visible here. On retry finish the moves
  // before considering a new merge, so no segment can be concatenated twice.
  const retire = (path: string) => { if (existsSync(path)) renameSync(path, join(pending, basename(path))) }
  for (const stem of ['lanes-archive-index.sqlite', 'journal-index.sqlite', journalIndexName])
    for (const suffix of ['', '-wal', '-shm', '-journal']) retire(join(dir, stem + suffix))
  retire(archive)
  for (const { older } of rolls) for (const path of older) retire(path)
  for (const name of ['state.json', ...journalNames.map(n => n + '.jsonl')]) {
    const output = join(pending, name + '.new')
    if (existsSync(output)) renameSync(output, join(dir, name))
  }
  const backup = join(dir, 'lanes-unarchive-backup-' + Date.now())
  renameSync(pending, backup)
  return backup
}

if (import.meta.main) {
  const [dir, pid, extra] = process.argv.slice(2)
  if (!dir || extra) throw Error('usage: lanes-unarchive.ts <lanes-dir> [path-to-bot.pid]')
  const backup = unarchive(resolve(dir), pid)
  console.log(backup ? 'Restored unsegmented history. Backup in ' + backup : 'Already unarchived.')
}
