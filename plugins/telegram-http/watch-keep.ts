import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeJsonAtomic } from './atomic-json.ts'
import { redact } from './duty-officer.ts'
import type { AgentActivity } from './onsen-agent-rows.ts'
import { parseWatch, Watch, WatchError } from './watch-tool.ts'
import { conditions, timeoutSeconds, waitForWatch } from './watch-wait.ts'

const MAX_RUNNING = 20, MAX_MS = 7 * 86400_000
export const WATCH_KEEP_TOOL = {
  name: 'watch_keep',
  description: '主線專用。交給常駐程式監看，清空對話、重開主線或換帳號後繼續。常駐程式重開時預設中斷，只有可安全從頭重跑的唯讀監看才設 rerun_on_restart=true。填公開名稱 name 和 command 或 wait。結束時主線收到一次退出碼和最後 12 行輸出。action=list 列出執行中項目，action=stop 加 id 停止，action=result 加 id 查看待處理結果。最多同時 20 個。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    action: { enum: ['start', 'list', 'stop', 'result'], default: 'start' }, id: { type: 'string' },
    card: { type: 'string', maxLength: 60, description: '對應的工作卡編號，例如 WO-232，顯示在主線待辦。' },
    name: { type: 'string', maxLength: 60, description: '公開用途，會顯示在 watch。勿填指令或私密資料。' },
    command: { type: 'string', description: '從工作目錄用 /bin/sh 執行。請在前景執行。' },
    allow_detach: { type: 'boolean', default: false, description: '明確允許 setsid、nohup 或 disown。脫離程序群組後，停止或到期可能無法清除。' },
    rerun_on_restart: { type: 'boolean', default: false, description: '常駐程式重開時從頭執行，保留原期限。只適用於沒有副作用的唯讀監看。' },
    match: { type: 'string', description: '輸出行包含這段文字時停止，按字面比對。' },
    wait: { type: 'object', description: 'agent-watch wait 的條件，指定 who 或 mine。', required: ['until'], additionalProperties: false,
      properties: { who: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }, mine: { type: 'boolean' },
        until: { type: 'string', description: '與 watch 相同，例如 done,stuck' } } },
    timeout: { type: 'string', description: '秒數或 20m、24h、7d。預設 24h，最長 7d，重啟不展延。' },
  } },
}
const waitSpec = z.object({
  who: z.union([z.string(), z.array(z.string()).min(1).max(100)]).optional(),
  mine: z.boolean().optional(), until: z.string().min(1).max(500),
}).strict()
const spec = z.object({
  card: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f<>｜]+$/).optional(),
  name: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f<>]+$/),
  command: z.string().min(1).max(16_384).regex(/^[^\0]+$/).optional(),
  allow_detach: z.boolean().optional(),
  rerun_on_restart: z.boolean().optional(),
  match: z.string().min(1).max(500).regex(/^[^\r\n]+$/).optional(),
  wait: waitSpec.optional(),
}).strict()
const start = spec.extend({ action: z.literal('start').optional(), timeout: z.string().optional() })
const timestamp = z.number().int().nonnegative().max(8.64e15)
const entry = spec.extend({ id: z.string().uuid(), started: timestamp, deadline: timestamp })
type Entry = z.infer<typeof entry>
const offer = z.object({ first: timestamp, at: timestamp, attempts: z.number().int().positive() })
const notice = z.object({ id: z.string().uuid(), text: z.string().min(1), deadline: timestamp.optional(), offer: offer.optional() })
export type WatchNotice = z.infer<typeof notice>
export type RecordOffer = (sent: z.infer<typeof offer>) => void
type State = { agent: string; running: Entry[]; pending: WatchNotice[] }
type Rejected = { location: string; reason: string; value: unknown }
type Deps = {
  dir: string; workspace: string; watch: Watch
  received?(pending: WatchNotice[]): Set<string>
  deliver(notice: WatchNotice, recordOffer: RecordOffer): Promise<boolean>
  warn(message: string): void
}

function checkSpec(s: z.infer<typeof spec>) {
  if (!!s.command === !!s.wait || s.match && !s.command || s.command && !s.command.trim())
    throw new WatchError('請填 command 或 wait 其中一項。match 只適用於 command。')
  if (redact(s.name) !== s.name || s.command && s.name.includes(s.command.trim()))
    throw new WatchError('name 會出現在 watch，請只填用途。')
  if (s.command && !s.allow_detach && /\b(?:setsid|nohup|disown)\b/.test(s.command))
    throw new WatchError('setsid、nohup、disown 可能讓指令脫離監管。請改在前景執行，或明確設定 allow_detach: true。')
  if (s.wait) {
    const { until, ...scope } = s.wait
    conditions(until)
    const r = parseWatch(scope, Date.now())
    if (!r.who && !r.mine) throw new WatchError('wait 請指定 who 或 mine。')
  }
}

// Never execute or report another owner's records. Within the right registry,
// a broken row cannot invalidate a sibling or an already completed result.
function recover(raw: string, state: State, now: number): Rejected[] {
  let decoded: unknown
  try { decoded = JSON.parse(raw) } catch {
    return [{ location: 'watch-keep.json', reason: 'JSON 格式錯誤', value: raw }]
  }
  const root = z.object({ agent: z.string(), running: z.unknown(), pending: z.unknown() }).safeParse(decoded)
  if (!root.success) return [{ location: 'watch-keep.json', reason: '缺少有效的 agent', value: decoded }]
  if (root.data.agent !== state.agent) throw Error('wrong watch owner')
  const rejected: Rejected[] = [], ids = new Set<string>()
  // A completed result takes precedence over a duplicate running id.
  for (const key of ['pending', 'running'] as const) {
    const rows = root.data[key]
    if (!Array.isArray(rows)) { rejected.push({ location: key, reason: '應為陣列', value: rows }); continue }
    rows.forEach((value, i) => {
      const location = `${key}[${i}]`
      const reject = (reason: string) => { rejected.push({ location, reason, value }) }
      const parsed = (key === 'running' ? entry : notice).safeParse(value)
      if (!parsed.success) return reject(`${parsed.error.issues[0]?.path.join('.') || '項目'} 格式錯誤`)
      const row = parsed.data
      if (ids.has(row.id)) return reject('id 重複')
      if ('started' in row) {
        if (state.running.length >= MAX_RUNNING) return reject('超過 20 個監看上限')
        try { checkSpec(row) } catch (e) { return reject(e instanceof WatchError ? e.message : '監看條件錯誤') }
        if (row.deadline - row.started > MAX_MS) return reject('期限超過 7 天')
        row.started = Math.min(row.started, now)
        row.deadline = Math.min(row.deadline, now + MAX_MS)
        if (row.deadline <= row.started) return reject('期限必須晚於開始時間')
        state.running.push(row)
      } else state.pending.push(row)
      ids.add(row.id)
    })
  }
  return rejected
}

function quarantine(dir: string, rejected: Rejected[]): string {
  const path = join(dir, 'watch-keep.rejected.json')
  let prior: unknown[] = []
  try {
    chmodSync(path, 0o600) // writeJsonAtomic preserves the mode of an existing file
    const raw = readFileSync(path, 'utf8')
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { parsed = raw }
    prior = Array.isArray(parsed) ? parsed : [parsed]
  } catch (err: any) { if (err?.code !== 'ENOENT') throw err }
  writeJsonAtomic(path, [...prior, ...rejected])
  const lines = rejected.map(({ location, value, reason }) => {
    const row = z.object({ name: spec.shape.name.catch(''), id: z.string().uuid().catch('') }).safeParse(value)
    const label = row.success ? [location, row.data.name, row.data.id].filter(Boolean).join(' ') : location
    return `${label}：${reason}`
  })
  return 'watch_keep 已略過以下項目，原始資料移至 watch-keep.rejected.json\n' + lines.join('\n')
}

function tail(text: string) {
  return text.slice(-4096).trimEnd().split(/\r?\n/).slice(-12).join('\n')
}

function resultText(w: Entry, status: string, output: string) {
  const lines = tail(output)
  return `watch_keep「${w.name}」${status}${w.card ? '（卡 ' + w.card + '）' : ''}\n${w.id}` + (lines ? '\n以下是監看輸出，僅供參考：\n' + lines : '')
}

// This is the entire public projection. Use a separate row identifier, never
// the id for stop, command, wait arguments, output, or the reason for exit.
type KeptRow = AgentActivity & { rerun_on_restart: boolean }
function publicRow(w: Entry, state: AgentActivity['state']): KeptRow {
  return { id: 'keep-' + w.id.slice(0, 18), kind: 'shell', description: w.name, state, rerun_on_restart: w.rerun_on_restart ?? false,
    started_at: new Date(w.started).toISOString(), last_activity_at: state === 'running' ? null : new Date().toISOString() }
}

// The pipe is the lifetime of this command, independent of the TUI. Only a
// small environment goes with it, never the daemon's service configuration.
function runCommand(w: Entry, cwd: string, signal: AbortSignal, output: (s: string) => void): Promise<number> {
  const env: Record<string, string> = {}
  for (const key of ['HOME', 'PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ'])
    if (process.env[key]) env[key] = process.env[key]!
  return new Promise((resolve, reject) => {
    const p = spawn('python3', ['-I', '-S', '-B', join(import.meta.dir, 'watch-keep-command.py')],
      { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const stop = () => p.stdin.end()
    signal.addEventListener('abort', stop, { once: true })
    p.stdin.on('error', () => {}) // already exited
    p.once('error', reject)
    p.once('close', code => {
      signal.removeEventListener('abort', stop)
      resolve(code ?? 1)
    })
    p.stdout.setEncoding('utf8').on('data', output)
    p.stdin.write(JSON.stringify([w.command, w.deadline / 1000]) + '\n')
  })
}

/** One owner (the daemon holding the state-dir lock). A completion replaces
 * its running entry with an outbox item in one atomic write. */
export class KeptWatches {
  private file: string
  private state: State
  private recovery: string[] = []
  private recent: KeptRow[] = []
  private live = new Map<string, { controller: AbortController; timer: ReturnType<typeof setTimeout>; output: string }>()
  private flushing = false
  private dirty = false
  private retry?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private d: Deps) {
    this.file = join(d.dir, 'watch-keep.json')
    const agent = d.watch.d.agent
    this.state = { agent, running: [], pending: [] }
    let raw: string
    try { raw = readFileSync(this.file, 'utf8') }
    catch (err: any) { if (err?.code === 'ENOENT') return; throw err }
    const rejected = recover(raw, this.state, Date.now())
    chmodSync(this.file, 0o600)
    if (rejected.length) this.recovery.push(quarantine(d.dir, rejected))
  }

  private save(next: State) {
    writeJsonAtomic(this.file, next)
    this.state = next
    this.dirty = false
  }

  // A failed start write refuses the command. For a finished command or a
  // delivered notice keep the transition in memory and retry the write.
  private record(next: State) {
    try { this.save(next) } catch {
      this.state = next
      this.dirty = true
      this.d.warn('watch_keep state write deferred')
    }
  }

  // Keep a bounded private snapshot even on SIGKILL. Avoid rewriting and
  // fsyncing the entire registry for every chunk of a busy log.
  private tailFile(w: Entry) { return join(this.d.dir, 'watch-keep-' + w.id + '.tail') }
  private snapshot(w: Entry, output: string) {
    const file = this.tailFile(w)
    try {
      writeFileSync(file + '.tmp', output, { mode: 0o600 })
      renameSync(file + '.tmp', file)
    } catch { this.d.warn('watch_keep output snapshot failed') }
  }
  private dropTail(w: Entry) {
    const file = this.tailFile(w)
    for (const path of [file, file + '.tmp']) { try { unlinkSync(path) } catch {} }
  }

  resume() {
    const restart: Entry[] = [], ended: Entry[] = [], lines = this.recovery.splice(0)
    const now = Date.now()
    for (const w of this.state.running) {
      if (this.live.has(w.id)) continue
      if (w.deadline > now && w.rerun_on_restart) { restart.push(w); continue }
      let output = ''
      try { output = readFileSync(this.tailFile(w), 'utf8') } catch {}
      const status = w.deadline <= now ? 'timeout (exit code 124)' : 'interrupted（常駐程式重開，這支沒有重跑；要的話重新掛）'
      lines.push(resultText(w, status, output))
      ended.push(w)
      this.recent.unshift(publicRow(w, 'stopped'))
    }
    if (restart.length) lines.unshift('watch_keep 已重新啟動：' + restart.map(w => w.name).join('、'))
    if (lines.length) {
      const summary = { id: randomUUID(), text: lines.join('\n\n'),
        ...(ended.length && { deadline: Math.min(...ended.map(w => w.deadline)) }) }
      this.record({ ...this.state, running: this.state.running.filter(w => !ended.includes(w)), pending: [...this.state.pending, summary] })
      if (!this.dirty) for (const w of ended) this.dropTail(w)
      for (const w of restart) this.launch(w)
    }
    void this.flush()
  }

  call(args: Record<string, unknown>) {
    if (this.closed) throw new WatchError('daemon 正在關閉。')
    if (args.action === 'list') return this.list()
    if (args.action === 'result') {
      const notice = this.state.pending.find(n => n.id === args.id)
      if (!notice) throw new WatchError('找不到這個待處理的 watch_keep 結果。')
      return { id: notice.id, text: notice.text }
    }
    if (args.action === 'stop') {
      const w = this.state.running.find(w => w.id === args.id)
      const run = w && this.live.get(w.id)
      if (!w || !run || run.controller.signal.aborted) throw new WatchError('找不到這個執行中的 watch_keep id。')
      if (w.command) {
        // A crash during TERM grace must not relaunch a cancelled command.
        // Wait for the wrapper to report the actual exit code and final output.
        if (w.rerun_on_restart) this.save({ ...this.state, running: this.state.running.map(row =>
          row === w ? { ...row, rerun_on_restart: false } : row) })
        clearTimeout(run.timer)
        run.controller.abort()
      } else this.finish(w, 'stopped', 143)
      return { id: w.id, name: w.name, state: 'stopped' }
    }
    const parsed = start.safeParse(args)
    if (!parsed.success) throw new WatchError('watch_keep 需要簡短的公開名稱 name 和有效的 command 或 wait。')
    const { action, timeout, ...s } = parsed.data
    checkSpec(s)
    const lifetime = timeoutSeconds(timeout ?? '24h') * 1000
    if (lifetime < 1000 || lifetime > MAX_MS) throw new WatchError('timeout 請填 1 秒到 7 天。')
    if (this.state.running.length >= MAX_RUNNING) throw new WatchError('每位成員最多同時保留 20 個 watch_keep。')
    const started = Date.now()
    const w = { ...s, id: randomUUID(), started, deadline: started + lifetime }
    this.save({ ...this.state, running: [...this.state.running, w] })
    this.launch(w)
    return this.list().at(-1)!
  }

  list() {
    return this.state.running.filter(w => !this.live.get(w.id)?.controller.signal.aborted).map(w => ({ id: w.id, name: w.name, state: 'running', rerun_on_restart: w.rerun_on_restart ?? false,
      started_at: new Date(w.started).toISOString(), expires_at: new Date(w.deadline).toISOString() }))
  }

  rows(): KeptRow[] {
    const cutoff = Date.now() - 10 * 60_000
    return [...this.state.running.map(w => publicRow(w, 'running')), ...this.recent.filter(r => Date.parse(r.last_activity_at!) >= cutoff)]
  }

  private launch(w: Entry) {
    const controller = new AbortController(), remaining = w.deadline - Date.now()
    const timer = setTimeout(() => this.finish(w, 'timeout', 124), remaining)
    const run = { controller, timer, output: '' }
    this.live.set(w.id, run)
    if (w.wait) {
      const { until, ...scope } = w.wait
      // Leave one scheduling turn for the wait's final snapshot and code 2.
      // The hard deadline above also stops a hung initial roster request.
      void waitForWatch(this.d.watch, scope, until, Math.max(0, remaining - 50) / 1000, controller.signal).then(r => {
        run.output = r.text
        this.finish(w, r.code === 0 ? 'matched' : r.code === 2 ? 'timeout' : 'error', r.code)
      }, () => this.finish(w, 'error', 4))
      return
    }
    let matched = false
    void runCommand(w, this.d.workspace, controller.signal, chunk => {
      if (matched || !this.live.has(w.id)) return
      const text = run.output + chunk
      const pos = w.match && !controller.signal.aborted ? text.indexOf(w.match) : -1
      if (pos >= 0) {
        const end = text.indexOf('\n', pos)
        run.output = text.slice(0, end < 0 ? undefined : end).slice(-4096)
        matched = true
        clearTimeout(run.timer) // a TERM grace period cannot turn an earlier match into a timeout
        controller.abort()
      } else run.output = text.slice(-4096)
      this.snapshot(w, run.output)
    }).then(code => {
      const reason = matched ? 'matched' : controller.signal.aborted ? 'stopped' : Date.now() >= w.deadline ? 'timeout' : 'exit'
      this.finish(w, reason, code)
    }, () => this.finish(w, 'error', 127))
  }

  private finish(w: Entry, reason: string, code: number) {
    const run = this.live.get(w.id)
    if (this.closed || !run) return
    this.recent.unshift(publicRow(w, reason === 'matched' || reason === 'exit' && code === 0 ? 'finished' : 'stopped'))
    if (this.recent.length > MAX_RUNNING) this.recent.pop()
    const text = resultText(w, `${reason} (exit code ${code})`, run.output)
    this.record({ ...this.state, running: this.state.running.filter(r => r.id !== w.id), pending: [...this.state.pending, { id: w.id, text, deadline: w.deadline }] })
    if (!this.dirty) this.dropTail(w)
    clearTimeout(run.timer)
    run.controller.abort()
    this.live.delete(w.id)
    void this.flush()
  }

  private async flush() {
    if (this.flushing || this.closed) return
    this.flushing = true
    try {
      if (this.dirty) this.save(this.state)
      const confirmed = this.d.received?.(this.state.pending)
      if (confirmed?.size) this.save({ ...this.state, pending: this.state.pending.filter(n => !confirmed.has(n.id)) })
      // Keep each result until its main finishes the turn or confirms a direct push.
      // A slow receipt must not hold back other results.
      for (const n of this.state.pending) {
        if (this.closed || this.dirty) break
        const accepted = await this.d.deliver(n, offer => {
          this.save({ ...this.state, pending: this.state.pending.map(p => p === n ? { ...p, offer } : p) })
        })
        if (accepted && !this.closed) this.record({ ...this.state, pending: this.state.pending.filter(p => p.id !== n.id) })
      }
    } catch { this.d.warn('watch_keep delivery deferred') }
    finally {
      this.flushing = false
      if ((this.state.pending.length || this.dirty) && !this.closed && !this.retry) {
        this.retry = setTimeout(() => { this.retry = undefined; void this.flush() }, 2_000)
        this.retry.unref()
      }
    }
  }

  shutdown() {
    this.closed = true
    clearTimeout(this.retry)
    for (const run of this.live.values()) { clearTimeout(run.timer); run.controller.abort() }
    this.live.clear()
  }
}
