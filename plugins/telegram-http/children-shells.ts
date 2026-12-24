import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { copyCapture, fileId, taskReturns, textOf, TranscriptHistory, type TaskReturn } from './background-agent-history.ts'
import { toolWhat } from './children-transcript.ts'
import type { Child } from './children-view.ts'
import { isObservationTime } from './onsen-agent-rows.ts'

type Launch = { kind: 'launch'; tool: string; title: string | null; at: string }
type Receipt = { kind: 'receipt'; tool: string; id: string; file: string; turnBound: boolean }
type End = { at: string; state: TaskReturn['state'] }
type ShellEvent = Launch | Receipt | { kind: 'turn-end'; at: string } | { kind: 'discard'; tool: string } | { kind: 'end'; ids: string[]; end: End }
type Shell = { launch: Launch; file: string; end?: End; turnEnd?: End; ownerEnd?: End }
const receipt = /^Command running in background with ID:\s*([\w-]+)\.\s*Output is being written to:\s*([^\r\n\0]+)/

// Claude Code 2.1.322 appends delivery instructions to the same line after the output pathname.
const turnBoundNotice = 'If it exits while you are still working you will be notified, but it is terminated when you give your final response'

class ShellHistory extends TranscriptHistory<ShellEvent> {
  readonly returns = new Map<string, End>()
  readonly shells = new Map<string, Shell>()
  private pending = new Map<string, Launch>()
  private early = new Map<string, End>()
  private turnBound = new Set<string>()

  protected tracks(row: any): boolean { return super.tracks(row) || row.type === 'system' && row.subtype === 'turn_duration' }

  recordLine(text: string, sid: string): void {
    const receiptPending = this.pending.size && text.includes('"tool_result"') &&
      [...text.matchAll(/"tool_use_id"\s*:\s*"([\w-]+)"/g)].some(m => this.pending.has(m[1]!))
    if (lifecycle.test(text) || receiptPending || this.turnBound.size && /"end_turn"|"turn_duration"/.test(text)) {
      try { this.record(JSON.parse(text), sid) } catch { /* malformed transcript row */ }
      return
    }
    // A neutral row can be a later fork's parent. Keep its envelope links without
    // decoding its message, command or output. Escaped text cannot supply a key.
    const uuid = /(?<!\\)"uuid"\s*:\s*"([\w-]+)"/.exec(text)?.[1]
    if (!uuid) return
    const parent = /(?<!\\)"parentUuid"\s*:\s*(?:null|"([\w-]+)")/.exec(text)
    // Only uuid becomes a branch key. The other captures are consumed during record().
    this.record({ uuid: copyCapture(uuid), parentUuid: parent ? parent[1] ?? null : undefined,
      sessionId: /(?<!\\)"sessionId"\s*:\s*"([\w-]+)"/.exec(text)?.[1],
      type: /(?<!\\)"type"\s*:\s*"(assistant|user)"/.exec(text)?.[1],
      isCompactSummary: text.includes('"compact_boundary"') || /"isCompactSummary"\s*:\s*true/.test(text),
      isSidechain: /"isSidechain"\s*:\s*true/.test(text), isVisibleInTranscriptOnly: /"isVisibleInTranscriptOnly"\s*:\s*true/.test(text) }, sid)
  }

  protected *eventsOf(row: any): Generator<ShellEvent> {
    const content = row.message?.content, at = row.timestamp
    if (row.type === 'assistant' && Array.isArray(content) && isObservationTime(at)) {
      for (const b of content) {
        if (b?.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string' && b.input?.run_in_background === true) {
          yield { kind: 'launch', tool: b.id, at, title: toolWhat('Bash', b.input, true) }
        }
      }
    }
    if (row.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_result' || !this.pending.has(b.tool_use_id)) continue
        const match = !b.is_error && receipt.exec(textOf(b.content).trimStart())
        const tail = match && match[2]!.trim()
        // Task output paths end in .output. Older receipts can end directly at the path.
        // Other punctuation and spaces inside a path belong to its name.
        const pathEnd = tail && /\.output\.(?=\s|$)/.exec(tail)
        const file = tail && (pathEnd ? tail.slice(0, pathEnd.index + '.output'.length) : tail.replace(/\.(?:$| (?=(?:If |You |To |No |Use ))[\s\S]*$)/, ''))
        if (file && isAbsolute(file)) yield { kind: 'receipt', tool: b.tool_use_id, id: copyCapture(match[1]!), file: copyCapture(file),
          turnBound: tail.slice(file.length).trimStart().startsWith('. ' + turnBoundNotice) }
        else yield { kind: 'discard', tool: b.tool_use_id }
      }
    }
    if (isObservationTime(at)) {
      if ((row.type === 'assistant' && !row.isApiErrorMessage && row.message?.stop_reason === 'end_turn') ||
          (row.type === 'system' && row.subtype === 'turn_duration')) yield { kind: 'turn-end', at }
      for (const n of taskReturns(row)) yield { kind: 'end', ids: n.ids, end: { state: n.state, at } }
    }
  }

  protected apply(e: ShellEvent): boolean {
    if (e.kind === 'launch') this.pending.set(e.tool, e)
    else if (e.kind === 'turn-end') {
      if (!this.turnBound.size) return false
      for (const id of this.turnBound) {
        const shell = this.shells.get(id)
        if (shell && e.at >= shell.launch.at) shell.turnEnd = { state: 'ended', at: e.at }
      }
      this.turnBound.clear()
    } else if (e.kind === 'end') {
      let used = false
      for (const id of e.ids) {
        this.turnBound.delete(id)
        this.returns.set(id, e.end)
        used = true
        const shell = this.shells.get(id)
        if (shell && !shell.end) { shell.end = e.end; used = true }
        else if (!shell && this.pending.size) { this.early.set(id, e.end); used = true }
      }
      return used
    } else {
      const launch = this.pending.get(e.tool)
      if (!launch) return false
      if (e.kind === 'receipt' && !this.shells.has(e.id)) {
        this.shells.set(e.id, { launch, file: e.file, end: this.early.get(e.id) })
        if (e.turnBound && !this.early.has(e.id)) this.turnBound.add(e.id)
        this.early.delete(e.id)
      }
      this.pending.delete(e.tool)
      if (!this.pending.size) this.early.clear()
    }
    return true
  }

  protected reset(): void { this.shells.clear(); this.pending.clear(); this.early.clear(); this.returns.clear(); this.turnBound.clear() }
}

export type ShellOwner = { parent: string; session_id: string; transcript: string; alive: boolean; since?: number | null; ended_at?: string; processKey?: string; restartSince?: number }
const BLOCK = 32 * 1024, MAX_LINE = 256 * 1024
export const SHELL_READ_BYTES = 2 * 1024 * 1024, SHELL_UNKNOWN_BYTES = 64 * 1024 * 1024
type ReadAt = (fd: number, buf: Buffer, offset: number, length: number, position: number) => number
type Budget = { bytes: number; until: number; readAt: ReadAt; clock: () => number }
type Cursor = { owner: ShellOwner; history: ShellHistory; ino: number; size: number; mtime: number; next: number;
  seek?: { low: number; high: number; since: number }; partial: Buffer; discard: boolean; limited: boolean; gone: number | null }
const empty = Buffer.alloc(0)

function block(fd: number, pos: number, size: number, budget: Budget): Buffer {
  const length = Math.min(BLOCK, size - pos, budget.bytes)
  const buf = Buffer.allocUnsafe(length)
  const n = budget.readAt(fd, buf, 0, length, pos)
  budget.bytes -= length
  return buf.subarray(0, n)
}

// Probe complete rows in timestamp order. The low bound is always a known line start.
// An undated probe moves the upper bound left; only a verified older timestamp advances the start.
function seekStart(fd: number, c: Cursor, budget: Budget): void {
  const seek = c.seek!
  if (seek.high - seek.low > 2 * BLOCK) {
    const mid = Math.floor((seek.low + seek.high) / 2)
    const buf = block(fd, mid, seek.high, budget)
    let begin = buf.indexOf(10) + 1
    while (begin > 0) {
      const end = buf.indexOf(10, begin)
      if (end < 0) break
      const line = buf.toString('utf8', begin, end)
      if (line.includes('"timestamp"')) {
        try {
          const t = Date.parse(JSON.parse(line).timestamp)
          if (Number.isFinite(t)) {
            if (t < seek.since) seek.low = mid + begin
            else seek.high = mid
            return
          }
        } catch { /* malformed probe row */ }
      }
      begin = end + 1
    }
    seek.high = mid
    return
  }
  c.next = seek.low
  delete c.seek
}

const lifecycle = /run_in_background|Command running in background|<task-notification>/
function consume(c: Cursor, bytes: Buffer): void {
  let start = 0
  while (start < bytes.length) {
    const nl = bytes.indexOf(10, start), part = bytes.subarray(start, nl < 0 ? bytes.length : nl)
    if (c.partial.length + part.length > MAX_LINE) { c.discard = true; c.partial = empty }
    if (!c.discard) {
      const line = c.partial.length ? Buffer.concat([c.partial, part]) : part
      if (nl < 0) c.partial = line
      else {
        c.history.recordLine(line.toString('utf8'), c.owner.session_id)
      }
    }
    if (nl < 0) break
    c.partial = empty; c.discard = false; start = nl + 1
  }
}

function update(owner: ShellOwner, budget: Budget, prev?: Cursor): Cursor | undefined {
  let fd: number | undefined
  try {
    fd = openSync(owner.transcript, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return prev
    let c = prev
    if (!c || c.ino !== st.ino || st.size < c.size || (st.size === c.size && st.mtimeMs !== c.mtime)
        || (c.limited && owner.since != null && c.owner.since == null)) {
      const next = owner.since == null ? Math.max(0, st.size - SHELL_UNKNOWN_BYTES) : 0
      c = { owner, history: new ShellHistory(true), ino: st.ino, size: st.size, mtime: st.mtimeMs,
        next: Math.max(0, next - 1), limited: next > 0, discard: next > 0, partial: empty, gone: null,
        seek: owner.since == null ? undefined : { low: 0, high: st.size, since: owner.restartSince ?? owner.since } }
    }
    c.owner = owner; c.size = st.size; c.mtime = st.mtimeMs
    while ((c.seek || c.next < st.size) && budget.bytes >= BLOCK && budget.clock() < budget.until) {
      if (c.seek) { seekStart(fd, c, budget); continue }
      const bytes = block(fd, c.next, st.size, budget)
      if (!bytes.length) break
      consume(c, bytes)
      c.next += bytes.length
    }
    return c
  } catch { return prev } finally { if (fd !== undefined) closeSync(fd) }
}

function lastOutput(path: string): string | null {
  try { const st = statSync(path); return st.isFile() ? st.mtime.toISOString() : null } catch { return null }
}

export class ChildShells {
  constructor(private readonly readAt: ReadAt = readSync, private readonly clock = () => performance.now()) {}
  scanning = false
  historyLimited = false
  restartTitles: string[] = []
  private turn = 0
  private cursors = new Map<string, Cursor>()

  read(owners: ShellOwner[], now: number, cutoff: number): Child[] {
    const current = new Map(owners.filter(o => fileId(o.session_id) && isAbsolute(o.transcript)
      && basename(o.transcript) === o.session_id + '.jsonl').map(o => [o.transcript, o]))
    const processes = new Set(owners.filter(o => o.alive && o.processKey).map(o => o.processKey))
    const children: Child[] = []
    this.scanning = false; this.historyLimited = false
    this.restartTitles = []
    const budget = { bytes: SHELL_READ_BYTES, until: this.clock() + 12, readAt: this.readAt, clock: this.clock }
    const returns = new Map<string, Map<string, End>>()
    const paths = [...new Set([...current.keys(), ...this.cursors.keys()])]
    const first = this.turn++ % (paths.length || 1)
    for (const path of [...paths.slice(first), ...paths.slice(0, first)]) {
      const previous = this.cursors.get(path)
      const owner = current.get(path) ?? { ...previous!.owner, alive: !!previous!.owner.processKey && processes.has(previous!.owner.processKey) }
      const c = update(owner, budget, previous)
      if (!c) continue
      c.gone = owner.alive ? null : c.gone ?? (isObservationTime(owner.ended_at) ? Date.parse(owner.ended_at) : previous ? now : c.mtime)
      c.owner = owner
      if (!current.has(path) && c.gone !== null && c.gone < cutoff) { this.cursors.delete(path); continue }
      this.cursors.set(path, c)
      this.scanning ||= !!c.seek || c.next < c.size
      this.historyLimited ||= c.limited
      if (owner.processKey) {
        const byId = returns.get(owner.processKey) ?? new Map<string, End>()
        for (const [id, end] of c.history.returns) if (!byId.has(id) || end.at > byId.get(id)!.at) byId.set(id, end)
        returns.set(owner.processKey, byId)
      }
    }
    for (const c of this.cursors.values()) {
      const owner = c.owner
      for (const [id, shell] of c.history.shells) {
        const { title, at } = shell.launch
        // A resumed session may have the same file and id but a different owning process.
        const gone = owner.since != null && Date.parse(at) < owner.since ? owner.since : c.gone
        if (!shell.end && !shell.ownerEnd && gone !== null) shell.ownerEnd = { state: 'ended', at: new Date(gone).toISOString() }
        const delivered = owner.processKey ? returns.get(owner.processKey)?.get(id) : undefined
        // A resumed process's final response cannot end the old process's turn-bound shell.
        const turnEnd = shell.turnEnd && (!shell.ownerEnd || Date.parse(shell.turnEnd.at) <= Date.parse(shell.ownerEnd.at)) ? shell.turnEnd : undefined
        const end = shell.end ?? (delivered && delivered.at >= at ? delivered : undefined) ?? turnEnd ?? shell.ownerEnd
        if (end && Date.parse(end.at) < cutoff) { c.history.shells.delete(id); continue }
        const ownerEnded = !!end && end === shell.ownerEnd
        if (ownerEnded && current.has(owner.transcript) && owner.alive && owner.restartSince != null &&
            Date.parse(at) >= owner.restartSince && Date.parse(at) < owner.since!) this.restartTitles.push(title ?? '背景指令')
        children.push({ id, kind: 'shell', parent: owner.parent, depth: 1, title: title ?? '背景指令',
          title_source: title ? 'description' : 'none', agent_type: null, tokens: null, model: null,
          state: end?.state ?? 'running', started_at: at, last_activity_at: lastOutput(shell.file) ?? at,
          ended_at: end?.at ?? null, ...(ownerEnded ? { ended_by: 'owner' as const } : {}), doing: null, last_text: null })
      }
    }
    return children
  }
}
