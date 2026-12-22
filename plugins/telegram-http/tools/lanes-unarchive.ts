// Offline rollback to a reader that only knows state.json and the live journals.
// bun --no-env-file tools/lanes-unarchive.ts <lanes-dir> <state-dir> [--no-daemon-check]
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { acquireBotGuard } from '../bot-lock.ts'
import { fileLines, journalFiles, journalNames } from '../journal-files.ts'

import type { SavedThread } from '../lanes-archive.ts'
import type { Lane } from '../lanes.ts'

function optionalText(path: string) {
  try { return readFileSync(path, 'utf8').trim() }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
}

function checkPid(path: string): boolean {
  let text = optionalText(path)
  if (text === undefined) return false
  // The exclusive server lock is acquired before the best-effort PID write.
  // Older locks contain a bare PID.
  if (text.startsWith('{')) text = String(JSON.parse(text).pid)
  const pid = Number(text)
  if (!/^\d+$/.test(text) || pid < 1 || pid > 2147483647) throw Error('Invalid PID in ' + path)
  try { process.kill(pid, 0) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true; throw e }
  throw Error('Daemon PID ' + pid + ' is alive. Stop it before unarchiving.')
}

// Connect to loopback only. Any listener is enough to make an offline merge unsafe.
function checkPort(path: string, text: string) {
  const port = Number(text)
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) throw Error('Invalid port in ' + path)
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(1500, () => socket.destroy(Error('Timed out checking ' + path)))
    socket.once('connect', () => {
      socket.destroy()
      reject(Error('A process is listening on port ' + port + '. Stop it before unarchiving.'))
    })
    socket.once('error', (e: NodeJS.ErrnoException) => e.code === 'ECONNREFUSED' ? resolve() : reject(e))
  })
}

function mergeState(path: string, archive: string) {
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const lanes = new Map<string, Lane>(), threads = new Map<string, SavedThread>()
  // A revived lane can be archived again without its thread. The two newest
  // records are independent, just like the two tables in the archive index.
  for (const { text, start, terminated } of fileLines(archive, true)) {
    if (!text.trim()) continue
    let record: Lane & { archived_thread?: SavedThread }
    try { record = JSON.parse(text) }
    catch {
      if (terminated) throw Error('Malformed archive JSON at byte ' + start)
      console.warn('lanes-unarchive: skipping torn archive tail at byte ' + start)
      continue
    }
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

export async function unarchive(dir: string, stateDir: string, allowMissingPid = false) {
  const release = allowMissingPid ? undefined : acquireBotGuard(stateDir)
  try { return await restore(dir, stateDir, allowMissingPid) }
  finally { release?.() }
}

async function restore(dir: string, stateDir: string, allowMissingPid: boolean) {
  const check = async () => {
    if (!statSync(stateDir).isDirectory()) throw Error('Expected a state directory: ' + stateDir)
    for (const name of ['port', 'bot.port', 'http.port', 'http-port']) {
      const path = join(stateDir, name), text = optionalText(path)
      if (text !== undefined) await checkPort(path, text)
    }
    const found = checkPid(join(stateDir, 'bot.pid'))
    checkPid(join(stateDir, 'bot.lock'))
    if (dir !== stateDir) checkPid(join(dir, 'bot.pid'))
    if (!found && !allowMissingPid)
      throw Error('No bot.pid in ' + stateDir + '. Verify the daemons are stopped before using --no-daemon-check.')
  }
  await check()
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
      await check()
      renameSync(tmp, pending)
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      throw error
    }
  }
  // Only a fully staged operation is visible here. On retry finish the moves
  // before considering a new merge, so no segment can be concatenated twice.
  // This directory may have survived an interrupted downgrade. It can
  // contain only legacy files. Never rename a directory holding live SQLite
  // handles, even with --no-daemon-check or a misplaced state directory.
  if (!lstatSync(pending).isDirectory()) throw Error('invalid unarchive directory')
  for (const name of readdirSync(pending)) {
    if (/^state\.db(?:$|[-.])/i.test(name) || !lstatSync(join(pending, name)).isFile())
      throw Error('unexpected file in unarchive directory')
  }
  const retire = (path: string) => {
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st) return
    if (!st.isFile()) throw Error('cannot retire a non-file legacy index or segment')
    renameSync(path, join(pending, basename(path)))
  }
  for (const stem of ['lanes-archive-index.sqlite', 'journal-index.sqlite', 'journal-index.v2.sqlite'])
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
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { 'no-daemon-check': { type: 'boolean' } } })
  const [dir, stateDir] = positionals
  if (!dir || !stateDir || positionals.length !== 2)
    throw Error('usage: lanes-unarchive.ts <lanes-dir> <state-dir> [--no-daemon-check]')
  const backup = await unarchive(resolve(dir), resolve(stateDir), values['no-daemon-check'])
  console.log(backup ? 'Restored unsegmented history. Backup in ' + backup : 'Already unarchived.')
}
