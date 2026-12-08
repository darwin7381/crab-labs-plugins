// Model selection evidence from the registered main JSONL.
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { linesBack, transcriptMark, type Mark } from './transcript-lines.ts'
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

export function modelReceipt(text: string): Selection | null {
  const hit = /^Set model to (?:`([^`<>]+)`|([^<>]+?))(?: and saved as your default for new sessions| for this session only)?(?: with `[a-z]+` effort)?$/.exec(text)
  return hit && selection(hit[1] ?? hit[2]!)
}

const modelNotChanged = /^(?:([\s\S]+?)\s*·\s*)?model not changed[.!]?$/i

export function matchesModel(value: string, seen: Selection): boolean {
  const want = value.toLowerCase()
  if (want === seen.id) return true
  const window = want.endsWith('[1m]')
  if (window !== seen.id.endsWith('[1m]')) return false
  const base = want.replace(/\[1m\]$/, '')
  if (base === 'default') return seen.default
  return /^(opus|sonnet|haiku|fable)$/.test(base) && seen.id.startsWith('claude-' + base + '-')
}

export type ModelChange = Selection & { start: number; at: number; requestRef?: string }

/** The model a transcript's newest answer was made with: what is answering, whatever was typed, saved or launched.
 *  main: only the main thread's own answers (no sub-agent rows, no API error rows). Rows over 256 KB are passed over.
 *  at: when the request for that answer was started (its api-request row), so an answer that was already on its
 *  way when the model was switched does not count as newer than the switch; answered: when the answer was written. */
export function lastAnswerModel(path: string, main = true, maxBytes = 64 * 1024 * 1024): { id: string; at: number; answered: number } | null {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const size = fstatSync(fd).size, sid = basename(path, '.jsonl')
    const requests = new Map<string, number>()
    let hit: { id: string; at: number; answered: number; ref?: string; start: number } | null = null
    for (const { start, text } of linesBack(fd, size)) {
      if (size - start > maxBytes) break
      // Claude Code writes the request row next to its answer, before or after it: look a little further for it.
      if (hit && hit.start - start > 1024 * 1024) break
      const request = text.includes('"api-request"'), answer = !hit && text.includes('"assistant"')
      if (!request && !answer) continue
      let r
      try { r = JSON.parse(text) } catch { continue }
      const at = Date.parse(r?.timestamp)
      if (!Number.isFinite(at)) continue
      if (r.type === 'api-request' && typeof r.id === 'string') {
        if (hit?.ref === r.id) { hit.at = Math.min(hit.at, at); break }
        requests.set(r.id, at)
        continue
      }
      if (hit || r.type !== 'assistant' || r.isApiErrorMessage || !validModel(r.message?.model)) continue
      if (main && (r.isSidechain || r.agentId || (r.sessionId && r.sessionId !== sid) || (r.querySource && r.querySource !== 'repl_main_thread'))) continue
      hit = { id: r.message.model, at, answered: at, ref: typeof r.requestRef === 'string' ? r.requestRef : undefined, start }
      const asked = hit.ref ? requests.get(hit.ref) : undefined
      if (asked !== undefined) hit.at = Math.min(hit.at, asked)
      if (!hit.ref || asked !== undefined) break
    }
    return hit && { id: hit.id, at: hit.at, answered: hit.answered }
  } catch { return null } finally { closeSync(fd) }
}

/** Start immediately before send-keys. The chord flushes Claude's queue, so a
 * dequeue, an edit, or another enqueue invalidates this particular button. */
export function submittedQueue(path: string, sid: string, command: string): () => 'pending' | 'ours' | 'changed' {
  const before = transcriptMark(path)
  return () => {
    const end = transcriptMark(path)
    if (before.ino !== null && before.ino !== end.ino || end.size < before.size) return 'changed'
    if (end.ino === null) return 'pending'
    const fd = openSync(path, 'r')
    try {
      if (fstatSync(fd).ino !== end.ino) return 'changed'
      let found = false
      for (const { start, text } of linesBack(fd, end.size)) {
        if (start < before.size) break
        let r
        try { r = JSON.parse(text) } catch { continue }
        if (r?.type !== 'queue-operation' || r.sessionId !== sid || r.isSidechain) continue
        if (found || r.operation !== 'enqueue' || r.content !== command) return 'changed'
        found = true
      }
      return found ? 'ours' : 'pending'
    } finally { closeSync(fd) }
  }
}

/** Did this conversation start another model request after `since` (epoch ms)? After Esc ends a turn, an item
 * queued ahead of a queued command (a background-task notification, Nestor 12-06 07:09) can start a new turn in
 * the same conversation instead of the command. Rows after a /clear land in the new session's file, never here. */
export function requestSince(path: string, sid: string, since: number): boolean {
  let end: Mark
  try { end = transcriptMark(path) } catch { return false }
  if (end.ino === null) return false
  let fd: number
  try { fd = openSync(path, 'r') } catch { return false }
  try {
    for (const { text } of linesBack(fd, end.size)) {
      let r
      try { r = JSON.parse(text) } catch { continue }
      const at = Date.parse(r?.timestamp ?? '')
      if (!Number.isFinite(at)) continue
      if (at < since - 5000) break // rows are written nearly in time order; stop well before the Esc
      if (r.sessionId !== sid || r.isSidechain) continue
      const main = r.type === 'assistant' || r.type === 'api-request' && (!r.querySource || r.querySource === 'repl_main_thread')
      if (main && at > since) return true
    }
    return false
  } finally { closeSync(fd) }
}

/** Observe the first main request after this click. Claude's local api-request.id
 * is the assistant's requestRef (the provider's requestId is a different ID). */
export function nextMainRequest(path: string, sid: string, pressedAt: number) {
  let before: Mark
  try { before = transcriptMark(path) } catch { return () => null }
  let scanned = before.size, inode = before.ino
  let request: { ref: string; model: string; at: number; start: number } | undefined
  const assistants = new Map<string, ModelChange>()
  let reply: ModelChange | null = null
  let invalid = basename(path) !== sid + '.jsonl'
  return (until: number): ModelChange | null => {
    if (invalid) return null
    const end = transcriptMark(path)
    if (inode !== null && inode !== end.ino || end.size < scanned) { invalid = true; return null }
    if (end.size === scanned || end.ino === null) return reply
    inode = end.ino
    const fd = openSync(path, 'r')
    try {
      if (fstatSync(fd).ino !== inode) { invalid = true; return null }
      // Claude can append the assistant before its request metadata. Retain
      // both across polls and join by ID, ordering requests by their start.
      // Read complete appended rows even when a large replay tail or tool
      // argument would exceed the history scanner's row limit.
      for (const { start, next, text } of linesBack(fd, end.size, scanned, Infinity)) {
        scanned = Math.max(scanned, next)
        let r
        try { r = JSON.parse(text) } catch { continue }
        if (!r || r.sessionId !== sid || r.isSidechain || r.agentId || r.isApiErrorMessage) continue
        const at = Date.parse(r.timestamp)
        if (!(at >= pressedAt && at <= until)) continue
        if (r.type === 'api-request' && r.querySource === 'repl_main_thread') {
          if (!request || at < request.at || (at === request.at && start < request.start)) {
            request = { ref: r.id, model: r.params?.model, at, start }
          }
        } else if (r.type === 'assistant' && (!r.querySource || r.querySource === 'repl_main_thread') &&
            typeof r.requestRef === 'string' && r.requestRef && validModel(r.message?.model)) {
          assistants.set(r.requestRef, { id: r.message.model, default: false, at, start, requestRef: r.requestRef })
        }
      }
      const linked = request && assistants.get(request.ref)
      reply = request && request.at > pressedAt && linked && linked.at >= request.at && linked.id === request.model ? linked : null
      return reply
    } finally { closeSync(fd) }
  }
}

/** A native command writes its command-name/args followed by stdout. In 2.1.332
 * /clear writes an empty system/local_command stdout in the *new* session. */
export function controlOutput(path: string, sid: string, command: string, since: number, until: number, before?: Mark): string | null {
  if (basename(path) !== sid + '.jsonl') return null
  const [name, ...args] = command.split(' ')
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const { size, ino } = fstatSync(fd)
    let output: { text: string; local: boolean; parent?: string } | undefined
    let mainRows = 0
    for (const { start, text } of linesBack(fd, size, before?.ino === ino ? before.size : 0)) {
      if (size - start > 1024 * 1024) return null
      let r
      try { r = JSON.parse(text) } catch { output = undefined; continue }
      if (!r || r.isSidechain || r.agentId || r.isApiErrorMessage || r.querySource && r.querySource !== 'repl_main_thread') continue
      // Older /model rows omit sessionId. The named transcript and the fresh command/args pair still bind the output.
      if (r.sessionId !== sid && !(name === '/model' && r.sessionId == null)) continue
      const local = r.type === 'system' && r.subtype === 'local_command' && (name === '/model' || r.level === 'info')
      if (!local && r.type !== 'user' && r.type !== 'assistant') continue
      mainRows++
      const at = Date.parse(r.timestamp)
      if (at < since) return null
      if (!Number.isFinite(at) || at > until) { output = undefined; continue }
      const content = local ? r.content : r.message?.content
      const body = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content
      if (r.type === 'user' && typeof body === 'string' && output && (!output.parent || output.parent === r.uuid)) {
        const cmd = /^<command-name>([^<]+)<\/command-name>\s*<command-message>[^<]*<\/command-message>\s*<command-args>([^<]*)<\/command-args>$/.exec(body)
        if (cmd?.[1] === name && cmd[2] === args.join(' ')) {
          if (name === '/model') return output.text // a refusal can itself begin with "Error"
          if (name === '/clear') return output.local && output.parent && output.parent === r.uuid && output.text === '' ? '' : null
          if (name === '/effort' && (/^Set effort level to `?(\w+)/i.exec(output.text)?.[1]?.toLowerCase() !== args[0]?.toLowerCase()) &&
              !(args[0]?.toLowerCase() === 'auto' && /^Effort level set to auto\b/i.test(output.text))) return null
          return /^(?:error\b|failed\b|cancel(?:ed|led)\b|could not\b|unknown command\b)/i.test(output.text) ? null : output.text
        }
      }
      const m = (local || r.type === 'user') && typeof body === 'string' && /^<local-command-stdout>([^<>]*)<\/local-command-stdout>$/.exec(body)
      output = m ? { text: m[1]!.trim(), local, parent: r.parentUuid } : undefined
    }
    // The only new main row can be the native refusal itself, without a command echo.
    if (name === '/model' && before && (before.ino === null || before.ino === ino) &&
        mainRows === 1 && output && modelNotChanged.test(output.text)) return output.text
  } finally { closeSync(fd) }
  return null
}

/** Bind a refusal to the submitted /model and its fresh stdout, even if a previous press used the same millisecond. */
export function watchModelRefusal(before: Mark, sid: string, command: string, since: number) {
  return (until: number): string | null => {
    const output = controlOutput(before.path, sid, command, since, until, before)
    return output && modelNotChanged.test(output) ? output.replace(/\s*[\r\n]+\s*/g, ' ') : null
  }
}

function newestChange(fd: number, mark: Mark, from: number) {
  const sid = basename(mark.path, '.jsonl')
  let output: ModelChange | null = null, newest: ModelChange | null = null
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
    if (typeof body === 'string' && output && /^<command-name>\/model<\/command-name>(?:\s|<|$)/.test(body)) {
      // Reverse traversal: the first appended success at a given timestamp wins.
      if (!newest || output.at >= newest.at) newest = output
    }
    const stdout = typeof body === 'string' && /^<local-command-stdout>([^<>]+)<\/local-command-stdout>$/.exec(body)
    const model = stdout && modelReceipt(stdout[1]!)
    const at = Date.parse(r.timestamp)
    output = model && Number.isFinite(at) && start >= from ? { ...model, at, start } : null
  }
  return { hit: newest, completeThrough }
}

export class MainModelTranscript {
  private mark?: Mark
  private completeThrough = 0
  private current: ModelChange | null = null
  private pending: ModelChange | null = null
  private requested?: { value: string; acceptReceipts: boolean; launchModel: string | null }
  private acceptedAt: number
  private historyRead = false
  constructor(private manifest: string, private tmux: string, initialPath: string | null,
    private report: (error: unknown) => void, startedAt = Math.floor(performance.timeOrigin)) {
    this.acceptedAt = startedAt
    if (initialPath) try {
      this.mark = transcriptMark(initialPath)
      this.completeThrough = this.mark.size
    } catch (e) { this.report(e) }
  }

  read(path: string | null, history = false): ModelChange | null {
    if (!path) return null
    try {
      const hit = this.scan(path, history)
      if (this.pending) {
        const canSave = !this.requested || (this.requested.acceptReceipts && matchesModel(this.requested.value, this.pending))
        if (!canSave || this.apply(this.pending)) this.pending = null
      }
      return hit
    } catch (e) { this.report(e); return this.mark?.path === path ? this.current : null }
  }

  // Called only for the sender's verified direct switch, after reading the
  // bound transcript. Ordinary assistant records never change the override.
  confirmRequest(path: string, hit: ModelChange) {
    if (this.mark?.path !== path || this.current && this.current.at >= hit.at) return
    this.current = hit
    this.acceptedAt = hit.at
    this.pending = hit
    this.read(path)
  }

  private scan(path: string, history: boolean): ModelChange | null {
    const end = transcriptMark(path), prev = this.mark
    const sameFile = prev?.path === path && prev.ino === end.ino && prev.size <= end.size
    const newSession = prev?.path !== path
    if (newSession) { this.current = null; this.pending = null; this.historyRead = false }
    const historyNeeded = history && !this.historyRead && !this.current
    if (sameFile && prev.size === end.size && !historyNeeded) return this.current
    const from = sameFile ? this.completeThrough : 0
    let batch: ReturnType<typeof newestChange> = { hit: null, completeThrough: 0 }
    if (end.ino !== null) {
      const fd = openSync(path, 'r')
      try {
        if (fstatSync(fd).ino !== end.ino) return null
        batch = newestChange(fd, end, historyNeeded ? 0 : from)
      } finally { closeSync(fd) }
    }
    const hit = batch.hit
    // Consecutive requests can receive different stdout rows in the same millisecond.
    // Only the active choice can break a timestamp tie, with a later append in this inode.
    const requestedTie = hit && sameFile && hit.start >= from && this.current?.at === hit.at &&
      hit.start > this.current.start && this.requested?.acceptReceipts && matchesModel(this.requested.value, hit)
    if (hit && (!this.current || hit.at > this.current.at || requestedTie)) {
      this.current = hit
      if (hit.start >= from && (hit.at > this.acceptedAt || requestedTie && hit.at === this.acceptedAt)) {
        this.acceptedAt = hit.at
        this.pending = hit
      }
    }
    this.historyRead ||= historyNeeded || !sameFile
    this.mark = end
    this.completeThrough = Math.max(from, batch.completeThrough)
    return this.current
  }

  // Polling continues while the TUI is busy or restarting. A receipt for another
  // model during this command must not replace the choice the supervisor will read.
  async withSelection<T>(value: string, switchMain: (writeError: string | null) => Promise<T>): Promise<T> {
    const writeError = this.remember(value)
    this.requested = { value, acceptReceipts: writeError === null, launchModel: this.desired() }
    try { return await switchMain(writeError) }
    finally {
      this.acceptedAt = Math.max(this.acceptedAt, Date.now())
      this.requested = undefined
    }
  }

  /** What the manifest says the main starts with: model_override, else model (the supervisor's and the wrapper's rule). */
  desired(): string | null {
    try {
      const m = JSON.parse(readFileSync(this.manifest, 'utf8'))
      const value = m?.model_override ?? m?.model
      return validModel(value) ? value : null
    } catch { return null }
  }

  remember(value: string): string | null {
    if (!validModel(value)) return '模型代號無效'
    try {
      if (!this.apply(selection(value)!)) return '主對話的 .cc-agent.json 已變動'
    } catch (e) { return e instanceof Error ? e.message || e.name : String(e) }
    // A late read of the old TUI must not overwrite a newer command.
    this.pending = null
    this.acceptedAt = Math.max(this.acceptedAt, Date.now())
    return null
  }

  // Direct /model receipts may elide an override when the base is a family alias.
  // A refused command needs the exact requested CLI argument, even in that case.
  pinForRestart(value: string): string | null {
    const request = this.requested
    if (!request || request.value !== value) return '換模型的要求已變更'
    request.acceptReceipts = false
    try {
      return this.apply(selection(value)!, request) ? null : '主對話的 .cc-agent.json 已變動'
    } catch (e) { return e instanceof Error ? e.message : String(e) }
  }

  private apply(change: Selection, pin?: { launchModel: string | null }): boolean {
    const previous = readFileSync(this.manifest, 'utf8'), m = JSON.parse(previous)
    if (!m || typeof m !== 'object' || Array.isArray(m) || (this.tmux && m.tmux_session && m.tmux_session !== this.tmux)) throw Error('主對話的 .cc-agent.json 不符')
    if (pin && (m.model_override ?? m.model ?? null) !== pin.launchModel) {
      throw Error('設定檔已改為 ' + (m.model_override ?? m.model ?? '未指定'))
    }
    if (!pin && matchesModel(m.model ?? 'default', change)) {
      if (!Object.hasOwn(m, 'model_override')) return true
      delete m.model_override
    } else {
      if (m.model_override === change.id) return true
      m.model_override = change.id
    }
    return writeJsonAtomic(this.manifest, m, previous)
  }
}
