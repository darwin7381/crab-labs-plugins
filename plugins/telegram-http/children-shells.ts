import { closeSync, constants, fstatSync, openSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { fileId, taskReturns, textOf, TranscriptHistory, type TaskReturn } from './background-agent-history.ts'
import { toolWhat } from './children-transcript.ts'
import type { Child } from './children-view.ts'
import { TRANSCRIPT_TAIL_BYTES } from './liveness.ts'
import { isObservationTime } from './onsen-agent-rows.ts'
import { linesBack } from './transcript-lines.ts'

type Launch = { kind: 'launch'; tool: string; title: string | null; at: string }
type Receipt = { kind: 'receipt'; tool: string; id: string; file: string }
type End = { at: string; state: TaskReturn['state'] }
type ShellEvent = Launch | Receipt | { kind: 'discard'; tool: string } | { kind: 'end'; ids: string[]; end: End }
type Shell = { launch: Launch; file: string; end?: End; ownerEnd?: End }
const receipt = /^Command running in background with ID:\s*([\w-]+)\.\s*Output is being written to:\s*([^\r\n\0]+)/

class ShellHistory extends TranscriptHistory<ShellEvent> {
  readonly shells = new Map<string, Shell>()
  private pending = new Map<string, Launch>()
  private early = new Map<string, End>()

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
        const file = match && match[2]!.trim()
        if (file && isAbsolute(file)) yield { kind: 'receipt', tool: b.tool_use_id, id: match[1]!, file }
        else yield { kind: 'discard', tool: b.tool_use_id }
      }
    }
    if (isObservationTime(at)) {
      for (const n of taskReturns(row)) yield { kind: 'end', ids: n.ids, end: { state: n.state, at } }
    }
  }

  protected apply(e: ShellEvent): boolean {
    if (e.kind === 'launch') this.pending.set(e.tool, e)
    else if (e.kind === 'end') {
      let used = false
      for (const id of e.ids) {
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
        this.early.delete(e.id)
      }
      this.pending.delete(e.tool)
      if (!this.pending.size) this.early.clear()
    }
    return true
  }

  protected reset(): void { this.shells.clear(); this.pending.clear(); this.early.clear() }
}

export type ShellOwner = { parent: string; session_id: string; transcript: string; alive: boolean; since?: number | null; ended_at?: string }
type Cursor = { owner: ShellOwner; history: ShellHistory; ino: number; size: number; mtime: number; next: number; readTo: number; gone: number | null }

function update(owner: ShellOwner, prev?: Cursor): Cursor | undefined {
  let fd: number | undefined
  try {
    fd = openSync(owner.transcript, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return prev
    let c = prev
    if (!c || c.ino !== st.ino || st.size < c.size || (st.size === c.size && st.mtimeMs !== c.mtime)) {
      c = { owner, history: new ShellHistory(true), ino: st.ino, size: -1, mtime: 0,
        next: Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES), readTo: -1, gone: null }
    }
    if (c.readTo === st.size) return c
    // Cold start at the tail; while attached, advance from the last complete line. A burst spanning
    // several windows is drained incrementally so its completion notices cannot fall through a gap.
    const end = Math.min(st.size, c.next + TRANSCRIPT_TAIL_BYTES)
    const rows = Array.from(linesBack(fd, end, c.next))
    for (const row of rows.reverse()) {
      try { c.history.record(JSON.parse(row.text), owner.session_id) } catch { /* one malformed line */ }
      c.next = row.next
    }
    if (!rows.length && end - c.next >= TRANSCRIPT_TAIL_BYTES) c.next = end // oversized line
    c.readTo = end; c.size = st.size; c.mtime = st.mtimeMs
    return c
  } catch { return prev } finally { if (fd !== undefined) closeSync(fd) }
}

function lastOutput(path: string): string | null {
  try { const st = statSync(path); return st.isFile() ? st.mtime.toISOString() : null } catch { return null }
}

export class ChildShells {
  private cursors = new Map<string, Cursor>()

  read(owners: ShellOwner[], now: number, cutoff: number): Child[] {
    const current = new Map(owners.filter(o => fileId(o.session_id) && isAbsolute(o.transcript)
      && basename(o.transcript) === o.session_id + '.jsonl').map(o => [o.transcript, o]))
    const children: Child[] = []
    for (const path of new Set([...current.keys(), ...this.cursors.keys()])) {
      const previous = this.cursors.get(path)
      const owner = current.get(path) ?? { ...previous!.owner, alive: false }
      const c = update(owner, previous)
      if (!c) continue
      c.gone = owner.alive ? null : c.gone ?? (isObservationTime(owner.ended_at) ? Date.parse(owner.ended_at) : previous ? now : c.mtime)
      c.owner = owner
      if (!current.has(path) && c.gone !== null && c.gone < cutoff) { this.cursors.delete(path); continue }
      this.cursors.set(path, c)
      for (const [id, shell] of c.history.shells) {
        const { title, at } = shell.launch
        // A resumed session may have the same file and id but a different owning process.
        const gone = owner.since != null && Date.parse(at) < owner.since ? owner.since : c.gone
        if (!shell.end && !shell.ownerEnd && gone !== null) shell.ownerEnd = { state: 'ended', at: new Date(gone).toISOString() }
        const end = shell.end ?? shell.ownerEnd
        if (end && Date.parse(end.at) < cutoff) { c.history.shells.delete(id); continue }
        children.push({ id, kind: 'shell', parent: owner.parent, depth: 1, title: title ?? '背景指令',
          title_source: title ? 'description' : 'none', agent_type: null, tokens: null, model: null,
          state: end?.state ?? 'running', started_at: at, last_activity_at: lastOutput(shell.file) ?? at,
          ended_at: end?.at ?? null, doing: null, last_text: null })
      }
    }
    return children
  }
}
