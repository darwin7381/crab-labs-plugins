// Only Claude Code's successful /model output in the registered main JSONL changes the override.
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'

export const validModel = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9._:-]*(?:\[1m\])?$/i.test(v)
export type Selection = { id: string; default: boolean }

export function selection(label: string): Selection | null {
  const isDefault = /\s+\(default\)$/i.test(label)
  let name = label.trim().toLowerCase().replace(/\s+\(default\)$/, '')
  const window = /\s*\(1m context(?: window)?\)$|\[1m\]$/.exec(name)
  if (window) name = name.slice(0, window.index)
  const display = /^(?:claude )?(opus|sonnet|haiku|fable) (\d+(?:\.\d+)*)$/.exec(name)
  if (display) name = 'claude-' + display[1] + '-' + display[2]!.replaceAll('.', '-')
  if (name === 'opus in plan mode, else sonnet') name = 'opusplan'
  return validModel(name) ? { id: name + (window ? '[1m]' : ''), default: isDefault || name === 'default' } : null
}

export function matchesModel(value: string, seen: Selection): boolean {
  const want = value.toLowerCase()
  if (want === seen.id) return true
  const window = want.endsWith('[1m]')
  if (window !== seen.id.endsWith('[1m]')) return false
  const base = want.replace(/\[1m\]$/, '')
  if (base === 'default') return seen.default
  return /^(opus|sonnet|haiku|fable)$/.test(base) && seen.id.startsWith('claude-' + base + '-')
}

type Mark = { path: string; ino: number | null; size: number }
export type ModelChange = Selection & { path: string; ino: number; start: number; at: number }

export function transcriptMark(path: string): Mark {
  try { const s = statSync(path); return { path, ino: s.ino, size: s.size } }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return { path, ino: null, size: 0 } }
}
export function afterMark(change: ModelChange, mark: Mark): boolean {
  return change.path === mark.path && (mark.ino === null || change.ino === mark.ino) && change.start >= mark.size
}

// Scan backwards to the last /model + stdout pair. Skip oversized tool results and an
// unterminated last row. Offsets are bytes, including when a UTF-8 character spans reads.
function* linesBack(fd: number, size: number) {
  let end = size, pos = size, rest = Buffer.alloc(0), complete = false
  while (pos > 0) {
    const length = Math.min(pos, 64 * 1024)
    pos -= length
    const buf = Buffer.allocUnsafe(length)
    if (readSync(fd, buf, 0, length, pos) !== length) throw Error('transcript changed during read')
    let hi = length
    while (hi > 0) {
      const nl = buf.lastIndexOf(10, hi - 1), start = pos + nl + 1
      if (end - start < 256 * 1024) rest = Buffer.concat([buf.subarray(nl + 1, hi), rest])
      if (nl < 0 && pos > 0) break
      if (complete) yield { start, next: end + 1, text: end - start < 256 * 1024 ? rest.toString() : '' }
      end = start - 1; hi = nl; complete = true; rest = Buffer.alloc(0)
    }
  }
}

function lastChange(fd: number, mark: Mark, from: number, replayed: (start: number, at: number) => boolean) {
  const sid = basename(mark.path, '.jsonl')
  let output: ModelChange | null = null
  let completeThrough = 0
  for (const { start, next, text } of linesBack(fd, mark.size)) {
    if (!completeThrough) completeThrough = next
    if (start < from && !output) break
    let r
    try { r = JSON.parse(text) } catch { output = null; continue }
    if (!r || r.isSidechain || r.isApiErrorMessage || (r.sessionId && r.sessionId !== sid) ||
        (r.querySource && r.querySource !== 'repl_main_thread')) continue
    if (r.type === 'assistant') output = null
    if (r.type !== 'user') continue
    const c = r.message?.content
    const body = Array.isArray(c) && c.length === 1 && c[0]?.type === 'text' ? c[0].text : c
    if (typeof body === 'string' && output && /^<command-name>\/model<\/command-name>(?:\s|<|$)/.test(body)) return { hit: output, completeThrough }
    const hit = typeof body === 'string' && /^<local-command-stdout>Set model to (?:`([^`<>]+)`|([^<>]+?))(?: and saved as your default for new sessions| for this session only)?(?: with `[a-z]+` effort)?<\/local-command-stdout>$/.exec(body)
    const model = hit && selection(hit[1] ?? hit[2]!)
    const at = Date.parse(r.timestamp)
    output = model && Number.isFinite(at) && start >= from && !replayed(start, at) ? { ...model, at, path: mark.path, ino: mark.ino!, start } : null
  }
  return { hit: null, completeThrough }
}

export class MainModelTranscript {
  private mark?: Mark
  private completeThrough = 0
  private current: ModelChange | null = null
  private pending: ModelChange | null = null
  private readonly started = Date.now()
  private observedAt = this.started
  private historyRead = false
  constructor(private manifest: string, private tmux: string, initialPath: string | null,
    private report: (error: unknown) => void) {
    if (initialPath) try {
      this.mark = transcriptMark(initialPath)
      this.completeThrough = this.mark.size
    } catch (e) { this.report(e) }
  }

  read(path: string | null, history = false): ModelChange | null {
    if (!path) return null
    try {
      const hit = this.scan(path, history)
      if (this.pending && this.apply(this.pending)) this.pending = null
      return hit
    } catch (e) { this.report(e); return this.mark?.path === path ? this.current : null }
  }

  private scan(path: string, history: boolean): ModelChange | null {
    const now = Date.now(), end = transcriptMark(path), prev = this.mark
    const same = prev?.path === path && prev.ino === end.ino && prev.size <= end.size
    // Rollout starts at EOF. Only an explicit request to display the current model
    // needs to search pre-start history, even in a multi-gigabyte main transcript.
    const historical = history && (!same || !this.historyRead && !this.current)
    if (historical || !same || end.size !== prev!.size) {
      const from = same ? this.completeThrough : 0
      let batch: ReturnType<typeof lastChange> = { hit: null, completeThrough: 0 }
      if (end.ino !== null) {
        const fd = openSync(path, 'r')
        try {
          if (fstatSync(fd).ino !== end.ino) return null
          // A resume can append copies of pre-rollout events past an existing
          // cursor. Ignore those copies while still displaying the original history.
          batch = lastChange(fd, end, historical ? 0 : from, (start, at) => same && start >= from && at < this.started)
        } finally { closeSync(fd) }
      }
      if (!same) { this.current = null; this.pending = null; this.historyRead = false }
      if (batch.hit) {
        this.current = batch.hit
        // An existing session can register late or be resumed. Its old success
        // may be displayed, but only a new success may change the manifest.
        const newFile = prev?.path === path && prev.ino === null
        if (same ? batch.hit.start >= from : newFile ? batch.hit.at >= this.started : batch.hit.at > this.observedAt) this.pending = batch.hit
      }
      this.historyRead ||= historical || !same
      this.mark = end
      this.completeThrough = Math.max(from, batch.completeThrough)
    }
    this.observedAt = now
    return this.current
  }

  private apply(change: ModelChange): boolean {
    const previous = readFileSync(this.manifest, 'utf8'), m = JSON.parse(previous)
    if (!m || typeof m !== 'object' || Array.isArray(m) || (this.tmux && m.tmux_session && m.tmux_session !== this.tmux)) throw Error('主對話的 .cc-agent.json 不符')
    if (matchesModel(m.model ?? 'default', change)) {
      if (!Object.hasOwn(m, 'model_override')) return true
      delete m.model_override
    } else {
      if (m.model_override === change.id) return true
      m.model_override = change.id
    }
    return writeJsonAtomic(this.manifest, m, previous)
  }
}
