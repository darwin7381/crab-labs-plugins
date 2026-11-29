// Only retain lifecycle events from the main transcript. A branch point can then restore its parent's
// dispatches without retaining prompts, tool output or copies of the whole pending set for every row.
export type Dispatch = { tool: string; description: string; name: string; id: string | null }
export type AgentMeta = { toolUseId?: string; description?: string }
type Event =
  | { kind: 'launch'; tool: string; description: string; name: string }
  | { kind: 'send'; tool: string; to: string }
  | { kind: 'result'; tool: string; failed: boolean; synchronous: boolean; id: string | null; description: string; sent: boolean }
  | { kind: 'returned'; ids: string[]; tool?: string }
type History = { parent: History | null; events: Event[] }

export const fileId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]+$/.test(id)
export const descriptionOf = (s: unknown): string => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c)
  ? c.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''
const terminal = /^(?:completed|finished|failed|killed|stopped|cancell?ed)$/i

function* notifications(text: string): Generator<Event> {
  // The preamble and wrappers vary by Claude Code version. Only outer envelopes are notifications.
  // A child's result can itself quote a complete notification for a different task.
  let depth = 0, start = 0
  for (const tag of text.matchAll(/<\/?task-notification>/g)) {
    if (tag[0][1] !== '/') {
      if (depth++ === 0) start = tag.index! + tag[0].length
      continue
    }
    if (!depth || --depth) continue
    const body = text.slice(start, tag.index)
    const header = body.split(/<summary>|<result>|<usage>|<task-notification>/, 1)[0]!
    const status = /<status>\s*([^<>]*?)\s*<\/status>/.exec(header)?.[1]
    const summary = /<summary>([^<>]*)<\/summary>/.exec(body)?.[1] ?? ''
    if (status ? !terminal.test(status) : !/\b(?:completed|finished|failed|killed|stopped|cancell?ed)\b/i.test(summary)) continue
    const ids = Array.from(header.matchAll(/<task-id>\s*([\w-]+)\s*<\/task-id>/g), m => m[1]!)
    if (ids.length) yield { kind: 'returned', ids, tool: /<tool-use-id>([^<>]+)<\/tool-use-id>/.exec(header)?.[1] }
  }
}

function* eventsOf(row: any): Generator<Event> {
  const content = row.message?.content
  if (row.type === 'assistant' && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string') continue
      if ((b.name === 'Agent' || b.name === 'Task') && b.input?.run_in_background === true) {
        yield { kind: 'launch', tool: b.id, description: descriptionOf(b.input.description), name: descriptionOf(b.input.name) }
      } else if (b.name === 'SendMessage') {
        yield { kind: 'send', tool: b.id, to: b.input?.to ?? b.input?.recipient }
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
      yield { kind: 'result', tool: b.tool_use_id, id: fileId(id) ? id : null, description: descriptionOf(r?.description),
        failed: !!b.is_error || r?.success === false, synchronous: r?.status === 'completed' && r?.isAsync !== true,
        sent: !r?.inlineHandback && (r?.success === true || !!r?.revivedAgentId || !!r?.resumedAgentId || (!r && !b.is_error)) }
    }
  }
  const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command'
  if (row.type !== 'user' && !queued) return
  const source = queued ? row.attachment : row
  const origin = source.origin?.kind ?? row.origin?.kind
  if (row.turnOrigin === 'human' || row.promptSource === 'typed' || row.promptSource === 'user' || source.isVisibleInTranscriptOnly) return
  if (origin ? origin !== 'task-notification' : !(source.isMeta || row.isMeta || source.joinedNoticeLengths || queued)) return
  yield* notifications(textOf(queued ? source.prompt : content))
}

export class BackgroundAgentHistory {
  readonly pending = new Map<string, Dispatch>()
  private launches = new Map<string, Dispatch>()
  private byId = new Map<string, Dispatch>()
  private unbound = new Set<Dispatch>()
  private unboundReturns = new Set<string>()
  private sends = new Map<string, string>()
  private results = new Set<string>()
  private at = new Map<string, History | null>()
  private tip: History | null = null

  constructor(private readonly meta: (id: string) => AgentMeta | null) {}

  bind(task: Dispatch, id: string): void {
    if (task.id !== null || this.byId.has(id)) return
    this.unbound.delete(task)
    task.id = id
    this.byId.set(id, task)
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
    if (!fileId(id)) return undefined
    const tool = this.meta(id)?.toolUseId
    const task = tool && this.launches.get(tool)
    if (!task || (task.id && task.id !== id)) return undefined
    this.bind(task, id)
    return task
  }

  private apply(e: Event): boolean {
    if (e.kind === 'launch') {
      if (this.launches.has(e.tool) || this.results.has(e.tool)) return false
      const task = { tool: e.tool, description: e.description, name: e.name, id: null }
      this.unbound.add(task)
      this.launches.set(e.tool, task)
      this.pending.set(e.tool, task)
    } else if (e.kind === 'send') {
      if (this.sends.has(e.tool) || this.results.has(e.tool)) return false
      this.sends.set(e.tool, e.to)
    } else if (e.kind === 'result') {
      if (this.results.has(e.tool)) return false
      const launch = this.launches.get(e.tool)
      if (launch) {
        if (e.id) this.bind(launch, e.id)
        if (!launch.description) launch.description = e.description
        if (e.failed || e.synchronous) {
          this.pending.delete(e.tool)
          this.launches.delete(e.tool)
          this.unbound.delete(launch)
          if (launch.id) this.byId.delete(launch.id)
        }
      } else if (this.sends.has(e.tool)) {
        const to = this.sends.get(e.tool)
        this.sends.delete(e.tool)
        if (e.sent && !e.failed) {
          const target = e.id ? this.task(e.id) : to && (this.task(to) || [...this.launches.values()].find(t => t.name === to))
          if (target) this.pending.set(target.tool, target)
        }
      } else return false
      this.results.add(e.tool)
    } else {
      if (!this.pending.size) return false
      for (const id of e.ids) {
        let task = this.task(id)
        // Before a launch result / sidecar has bound the ID, a single-ID notification can supply that binding.
        if (!task && e.ids.length === 1 && e.tool) {
          const launch = this.launches.get(e.tool)
          if (launch && !launch.id) { this.bind(launch, id); task = launch }
        }
        if (task) this.pending.delete(task.tool)
        else if (this.unbound.size) this.unboundReturns.add(id)
      }
    }
    return true
  }

  private restore(parent: History | null): void {
    if (parent === this.tip) return
    this.pending.clear()
    this.launches.clear()
    this.byId.clear()
    this.unbound.clear()
    this.unboundReturns.clear()
    this.sends.clear()
    this.results.clear()
    const path: History[] = []
    for (let p = parent; p; p = p.parent) path.push(p)
    for (let i = path.length - 1; i >= 0; i--) for (const event of path[i]!.events) this.apply(event)
    this.tip = parent
  }

  record(row: any, sid: string): void {
    if (!row || row.isSidechain || (row.sessionId ?? row.session_id ?? sid) !== sid) return
    const linked = typeof row.uuid === 'string'
    if (linked && this.at.has(row.uuid)) return
    const compact = row.isCompactSummary || row.subtype === 'compact_boundary'
    const parentId = compact ? row.logicalParentUuid ?? row.parentUuid : row.parentUuid
    // A compaction starts a new message tree in the same session. Its summary does not retract open work.
    const parent = !linked || parentId === undefined ? this.tip : this.at.has(parentId) ? this.at.get(parentId)! : compact ? this.tip : null
    const message = row.type === 'assistant' || row.type === 'user' || (row.type === 'attachment' && row.attachment?.type === 'queued_command')
    if (!message || row.isVisibleInTranscriptOnly || compact) {
      if (linked) this.at.set(row.uuid, parent)
      return
    }
    this.restore(parent)
    const events = Array.from(eventsOf(row)).filter(e => this.apply(e))
    if (events.length) this.tip = { parent, events }
    if (linked) this.at.set(row.uuid, this.tip)
  }
}
