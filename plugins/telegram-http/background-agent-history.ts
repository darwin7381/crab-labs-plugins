// Only retain lifecycle events from the main transcript. A branch point can then restore its parent's
// dispatches without retaining prompts, tool output or copies of the whole pending set for every row.
export type Dispatch = { tool: string; description: string; name: string; id: string | null }
export type AgentMeta = { toolUseId?: string; description?: string }
type Event =
  | { kind: 'launch'; tool: string; description: string; name: string; background: boolean }
  | { kind: 'send'; tool: string; to: string }
  | { kind: 'result'; tool: string; failed: boolean; asyncLaunch: boolean; synchronous: boolean; id: string | null; description: string; sent: boolean }
  | TaskReturn
export type TaskReturn = { kind: 'returned'; ids: string[]; tool?: string; run?: string; state: 'finished' | 'ended' }
type History<E> = { parent: History<E> | null; events: E[] }

export const fileId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]+$/.test(id)
// A JSC regexp capture can keep its entire input alive for the lifetime of the transcript index.
// Copy only fields kept for replay. UTF-16 preserves lone surrogates in paths and tool IDs.
export function copyCapture(value: string): string {
  const encoding = value.isWellFormed() ? 'utf8' : 'utf16le'
  return Buffer.from(value, encoding).toString(encoding)
}
export const descriptionOf = (s: unknown): string => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
export const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c)
  ? c.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''
const terminal = /^(?:completed|finished|failed|killed|stopped|cancell?ed)$/i

function* notifications(text: string, runs: unknown[], run?: string): Generator<TaskReturn> {
  // Consume whole payload fields. A result can quote other IDs, entire envelopes, or an unmatched XML tag.
  const tags = /<\/?task-notification>|<(task-id|tool-use-id|status|summary|result|usage|output-file)>([\s\S]*?)<\/\1>/g
  let depth = 0, index = 0, ids: string[] = [], tool: string | undefined, status = '', summary = ''
  for (const tag of text.matchAll(tags)) {
    if (tag[0] === '<task-notification>') {
      if (depth++ === 0) { ids = []; tool = undefined; status = ''; summary = '' }
    } else if (tag[0] === '</task-notification>') {
      if (!depth || --depth) continue
      const runId = runs[index++] ?? run
      const outcome = summary.replace(/"[^"]*"/g, '')
      const done = status ? terminal.test(status) : /\b(?:completed|finished|failed|killed|stopped|cancell?ed)\b/i.test(outcome)
      if (done && ids.length) {
        const success = /\b(?:completed|finished)\b/i.test(status || outcome)
          && !/\b(?:exit code|exited with code)\s+(?!0\b)-?\d+/i.test(outcome)
        yield { kind: 'returned', ids, tool, run: typeof runId === 'string' ? runId : undefined, state: success ? 'finished' : 'ended' }
      }
    } else if (depth === 1) {
      const value = tag[2]!.trim()
      if (tag[1] === 'task-id' && fileId(value)) ids.push(copyCapture(value))
      else if (tag[1] === 'tool-use-id') tool = copyCapture(value)
      else if (tag[1] === 'status') status = value
      else if (tag[1] === 'summary') summary = value
    }
  }
}

function* eventsOf(row: any): Generator<Event> {
  const content = row.message?.content
  if (row.type === 'assistant' && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string') continue
      if (b.name === 'Agent' || b.name === 'Task') {
        yield { kind: 'launch', tool: b.id, description: descriptionOf(b.input?.description), name: descriptionOf(b.input?.name),
          background: b.input?.run_in_background === true }
      } else if (b.name === 'SendMessage') {
        const to = b.input?.to ?? b.input?.recipient
        if (typeof to === 'string') yield { kind: 'send', tool: b.id, to }
      }
    }
    return
  }
  if (row.type === 'user' && Array.isArray(content)) {
    const results = content.filter(b => b?.type === 'tool_result' && typeof b.tool_use_id === 'string')
    for (const b of results) {
      const r = b.toolUseResult ?? (results.length === 1 ? row.toolUseResult : null)
      const text = textOf(b.content)
      const id = r?.revivedAgentId ?? r?.resumedAgentId ?? r?.agentId ?? /\bagentId:\s*([\w-]+)/.exec(text)?.[1]
      yield { kind: 'result', tool: b.tool_use_id, id: fileId(id) ? copyCapture(id) : null, description: descriptionOf(r?.description),
        failed: !!b.is_error || r?.success === false, asyncLaunch: r?.status === 'async_launched',
        synchronous: r?.status === 'completed' && r?.isAsync !== true,
        sent: !r?.inlineHandback && (r?.success === true || !!r?.revivedAgentId || !!r?.resumedAgentId || (!r && !b.is_error)) }
    }
  }
  yield* taskReturns(row)
}

export function* taskReturns(row: any): Generator<TaskReturn> {
  const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command'
  if (row.type !== 'user' && !queued) return
  const source = queued ? row.attachment : row
  const origin = source.origin?.kind ?? row.origin?.kind
  if (row.turnOrigin === 'human' || row.promptSource === 'typed' || row.promptSource === 'user' || source.isVisibleInTranscriptOnly) return
  if (queued && source.commandMode && source.commandMode !== 'task-notification') return
  const system = queued || row.turnOrigin === 'task_notification' || row.promptSource === 'system' || row.isMeta || Array.isArray(row.joinedNoticeLengths)
  if (origin ? origin !== 'task-notification' : !system) return
  yield* notifications(textOf(queued ? source.prompt : row.message?.content), row.joinedNoticeRunIds ?? [], source.origin?.runId ?? source.runId)
}

// Both readers follow the selected transcript branch and retain only lifecycle events on it.
export abstract class TranscriptHistory<E> {
  private at = new Map<string, History<E> | null>()
  private tip: History<E> | null = null
  protected abstract eventsOf(row: any): Iterable<E>
  protected abstract apply(event: E): boolean
  protected abstract reset(): void
  constructor(private readonly partial = false) {}

  private restore(parent: History<E> | null): void {
    if (parent === this.tip) return
    this.reset()
    const path: History<E>[] = []
    for (let p = parent; p; p = p.parent) path.push(p)
    for (let i = path.length - 1; i >= 0; i--) for (const event of path[i]!.events) this.apply(event)
    this.tip = parent
  }

  protected tracks(row: any): boolean {
    return row.type === 'assistant' || row.type === 'user' || (row.type === 'attachment' && row.attachment?.type === 'queued_command')
  }

  record(row: any, sid: string): void {
    if (!row || row.isSidechain || (row.sessionId ?? row.session_id ?? sid) !== sid) return
    const linked = typeof row.uuid === 'string'
    if (linked && this.at.has(row.uuid)) return
    const compact = row.isCompactSummary || row.subtype === 'compact_boundary'
    const parentId = compact ? row.logicalParentUuid ?? row.parentUuid : row.parentUuid
    // A compaction starts a new message tree in the same session. Its summary does not retract open work.
    let parent = this.tip
    if (linked && parentId !== undefined) {
      if (this.at.has(parentId)) parent = this.at.get(parentId)!
      // A bounded reader can skip an oversized linking row. Only a known branch point or an
      // explicit root retracts its observed launches; an unknown predecessor cannot do so.
      else if (!compact && (!this.partial || parentId == null)) parent = null
    }
    if (!this.tracks(row) || row.isVisibleInTranscriptOnly || compact) {
      if (linked) this.at.set(row.uuid, parent)
      return
    }
    this.restore(parent)
    const events = Array.from(this.eventsOf(row)).filter(e => this.apply(e))
    if (events.length) this.tip = { parent, events }
    if (linked) this.at.set(row.uuid, this.tip)
  }
}

export class BackgroundAgentHistory extends TranscriptHistory<Event> {
  readonly pending = new Map<string, Dispatch>()
  // Claude Code can launch in the background without an input flag. Wait for that call's own receipt.
  private awaitingReceipt = new Map<string, Dispatch>()
  private launches = new Map<string, Dispatch>()
  private byId = new Map<string, Dispatch>()
  private unbound = new Set<Dispatch>()
  private unboundReturns = new Set<string>()
  private sends = new Map<string, string>()
  private results = new Set<string>()
  private returnedRuns = new Set<string>()

  constructor(private readonly meta: (id: string) => AgentMeta | null) { super() }

  protected eventsOf = eventsOf

  protected reset(): void {
    this.pending.clear()
    this.awaitingReceipt.clear()
    this.launches.clear()
    this.byId.clear()
    this.unbound.clear()
    this.unboundReturns.clear()
    this.sends.clear()
    this.results.clear()
    this.returnedRuns.clear()
  }

  bind(task: Dispatch, id: string): void {
    if (task.id !== null) return
    this.unbound.delete(task)
    task.id = id
    const known = this.byId.get(id)
    if (known) {
      // Two dispatch results may identify the same child. Keep one entry for that task ID.
      this.launches.set(task.tool, known)
      if (this.pending.delete(task.tool)) this.pending.set(known.tool, known)
      task = known
    } else this.byId.set(id, task)
    if (this.unboundReturns.delete(id)) this.pending.delete(task.tool)
  }

  reconcileReturns(refresh: () => void, idOf: (tool: string) => string | undefined): void {
    if (!this.unboundReturns.size || !this.unbound.size) return
    refresh()
    for (const task of this.unbound) {
      const id = idOf(task.tool)
      if (id) this.bind(task, id)
    }
  }

  private task(id: string): Dispatch | undefined {
    const known = this.byId.get(id)
    if (known) return known
    if (!this.unbound.size || !fileId(id)) return undefined
    const tool = this.meta(id)?.toolUseId
    const task = tool && this.launches.get(tool)
    if (!task || (task.id && task.id !== id)) return undefined
    this.bind(task, id)
    return task
  }

  private recipient(to: string): Dispatch | undefined {
    const id = this.task(to)
    if (id) return id
    let found: Dispatch | undefined
    for (const task of this.launches.values()) {
      if (task.name !== to) continue
      if (found && found !== task) return undefined
      found = task
    }
    return found
  }

  private start(task: Dispatch): void {
    this.unbound.add(task)
    this.launches.set(task.tool, task)
    this.pending.set(task.tool, task)
  }

  protected apply(e: Event): boolean {
    if (e.kind === 'launch') {
      if (this.launches.has(e.tool) || this.awaitingReceipt.has(e.tool) || this.results.has(e.tool)) return false
      const task = { tool: e.tool, description: e.description, name: e.name, id: null }
      if (e.background) this.start(task)
      else this.awaitingReceipt.set(e.tool, task)
    } else if (e.kind === 'send') {
      if (this.sends.has(e.tool) || this.results.has(e.tool)) return false
      this.sends.set(e.tool, e.to)
    } else if (e.kind === 'result') {
      if (this.results.has(e.tool)) return false
      const awaiting = this.awaitingReceipt.get(e.tool)
      if (awaiting) {
        this.awaitingReceipt.delete(e.tool)
        if (e.asyncLaunch && !e.failed) this.start(awaiting)
      }
      const launch = this.launches.get(e.tool)
      if (launch) {
        if (e.failed || e.synchronous) {
          this.pending.delete(e.tool)
          this.launches.delete(e.tool)
          this.unbound.delete(launch)
          if (launch.id) this.byId.delete(launch.id)
        } else {
          if (e.id) this.bind(launch, e.id)
          if (!launch.description) launch.description = e.description
        }
      } else if (this.sends.has(e.tool)) {
        const to = this.sends.get(e.tool)
        this.sends.delete(e.tool)
        if (e.sent && !e.failed) {
          const target = e.id ? this.task(e.id) : to && this.recipient(to)
          if (target) this.pending.set(target.tool, target)
        }
      } else if (!awaiting) return false
      this.results.add(e.tool)
    } else {
      if (!this.pending.size && !this.awaitingReceipt.size) return false
      for (const id of e.ids) {
        if (e.run) {
          const key = JSON.stringify([id, e.run])
          if (this.returnedRuns.has(key)) continue
          this.returnedRuns.add(key)
        }
        let task = this.task(id)
        // Before a launch result / sidecar has bound the ID, a single-ID notification can supply that binding.
        if (!task && e.ids.length === 1 && e.tool) {
          const launch = this.launches.get(e.tool)
          if (launch && !launch.id) { this.bind(launch, id); task = launch }
        }
        if (task) this.pending.delete(task.tool)
        else if (this.unbound.size || this.awaitingReceipt.size) this.unboundReturns.add(id)
      }
    }
    return true
  }

}
