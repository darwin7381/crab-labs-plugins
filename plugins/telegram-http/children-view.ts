import { closeSync, fstatSync, openSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { ChildUsage, USAGE_BYTES_PER_COMPOSITION, type ChildTokens } from './children-usage.ts'
import { ChildTranscripts, clipped, type ChildDoing } from './children-transcript.ts'
import { selectAgentRows, type ChildAgentRow } from './onsen-agent-rows.ts'
import { linesBack } from './transcript-lines.ts'

export type { ChildDoing } from './children-transcript.ts'
export type Child = {
  id: string
  kind: 'subagent' | 'lane'
  parent: string
  depth: number
  title: string
  title_source: 'description' | 'lane_title' | 'topic' | 'trigger' | 'none'
  agent_type: string | null
  model: string | null
  tokens: ChildTokens | null
  state: 'running' | 'finished' | 'ended'
  started_at: string | null
  last_activity_at: string | null
  ended_at: string | null
  doing: ChildDoing | null
  last_text: string | null
}

export type ChildrenView = { running: number; children: Child[]; truncated: boolean; read_at: string }
export const CHILDREN_RECENT_MS = 30 * 60_000
const LIMIT = 60

export type MainOwner = { dir: string; session_id: string; alive: boolean; since?: number | null }
type Item = { from?: string; text?: string }
export type ChildLane = {
  id: string; kind: string; session_id: string; transcript: string; title?: string; topic_name?: string
  run: { state: Child['state']; at: string; event?: string; item?: Item }
}
type Sources = { main(): MainOwner | null; lanes(): ChildLane[]; routingFile: string; now?: () => number }
type Title = Pick<Child, 'title' | 'title_source'>
type Identity = Pick<Child, 'id' | 'kind' | 'parent' | 'depth' | 'agent_type' | 'state'> & Title

function triggerTitle(item?: Item): string | null {
  if (typeof item?.from !== 'string' || !item.from.trim() || typeof item.text !== 'string') return null
  const line = clipped(item.text.split(/[\r\n]/, 1)[0], 60)
  return line ? item.from.trim() + '：' + line : null
}

class LaneTitles {
  private key = ''
  private routes = new Map<string, string>()

  private fallback(path: string, wanted: Map<string, ChildLane>): Map<string, string> {
    if (!wanted.size) return new Map()
    try {
      const st = statSync(path)
      const key = JSON.stringify([st.ino, st.size, st.mtimeMs, ...Array.from(wanted.values(), l => [l.id, l.run.event, l.run.at])])
      if (this.key === key) return this.routes
      const routes = new Map<string, string>()
      const fd = openSync(path, 'r')
      try {
        for (const { text } of linesBack(fd, fstatSync(fd).size)) {
          let row
          try { row = JSON.parse(text) } catch { continue }
          const lane = wanted.get(row?.lane)
          if (!lane || row.target && row.target !== 'lane') continue
          // Match the event that actually started the run. Another item may
          // have been routed to this same lane while it was busy.
          if (lane.run.event ? row.event !== lane.run.event : Date.parse(row.ts) > Date.parse(lane.run.at)) continue
          const title = triggerTitle(row)
          if (title) routes.set(lane.id, title)
          wanted.delete(lane.id)
          if (!wanted.size) break
        }
      } finally { closeSync(fd) }
      this.key = key
      this.routes = routes
      return routes
    } catch { return new Map() }
  }

  read(lanes: ChildLane[], path: string): Map<string, Title> {
    const titles = new Map<string, Title>(), wanted = new Map<string, ChildLane>()
    for (const l of lanes) {
      if (l.title?.trim()) titles.set(l.id, { title: l.title, title_source: 'lane_title' })
      else if (l.topic_name?.trim()) titles.set(l.id, { title: l.topic_name, title_source: 'topic' })
      else {
        const title = triggerTitle(l.run.item)
        if (title) titles.set(l.id, { title, title_source: 'trigger' })
        else wanted.set(l.id, l)
      }
    }
    for (const [id, title] of this.fallback(path, wanted)) titles.set(id, { title, title_source: 'trigger' })
    return titles
  }
}

type Meta = { toolUseId: string | null; parent: string | null; spawnDepth?: number; title: string; agentType: string | null; finished: boolean }
class Sidecars {
  private cache = new Map<string, { version: string; meta: Meta | null }>()

  private read(path: string): Meta | null {
    const cached = this.cache.get(path)
    if (cached?.meta?.finished) return cached.meta
    try {
      const st = statSync(path), version = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':')
      if (version === cached?.version) return cached.meta
      let meta: Meta | null = null
      try {
        const v = JSON.parse(readFileSync(path, 'utf8'))
        if (v && typeof v === 'object' && !Array.isArray(v)) meta = {
          toolUseId: typeof v.toolUseId === 'string' && v.toolUseId ? v.toolUseId : null,
          parent: typeof v.parentAgentId === 'string' && v.parentAgentId ? v.parentAgentId : null,
          spawnDepth: Number.isSafeInteger(v.spawnDepth) ? v.spawnDepth : undefined,
          title: typeof v.description === 'string' ? v.description : '',
          agentType: typeof v.agentType === 'string' ? v.agentType : null, finished: v.finished === true,
        }
      } catch { /* an unfinished write can be retried when its stat changes */ }
      this.cache.set(path, { version, meta })
      return meta
    } catch { return null }
  }

  list(dir: string, seen: Set<string>): Map<string, Meta> {
    const metas = new Map<string, Meta>()
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const id = ent.isFile() && /^agent-(.+)\.meta\.json$/.exec(ent.name)?.[1]
        if (!id) continue
        const path = join(dir, ent.name)
        seen.add(path)
        const meta = this.read(path)
        if (meta) metas.set(id, meta)
      }
    } catch { /* this session may never have launched a sub-agent */ }
    return metas
  }

  retain(seen: Set<string>): void {
    for (const path of this.cache.keys()) if (!seen.has(path)) this.cache.delete(path)
  }
}

function fileStat(path: string): Stats | null {
  try { const st = statSync(path); return st.isFile() ? st : null } catch { return null }
}

export class ChildrenReader {
  private readonly sidecars = new Sidecars()
  private readonly titles = new LaneTitles()
  private readonly transcripts = new ChildTranscripts()
  private readonly usage = new ChildUsage()
  private rows: ChildAgentRow[] = []
  private composed = -Infinity
  private view: ChildrenView | null = null

  constructor(private readonly sources: Sources) {}

  read(): ChildrenView | null {
    const now = (this.sources.now ?? Date.now)()
    if (now >= this.composed && now - this.composed < 2000) return this.view
    this.composed = now
    try { this.view = this.compose(now) } catch { this.view = null }
    return this.view
  }

  agentRows(agents: number | null, pinOrder: readonly string[], warn: (message: string) => void): ChildAgentRow[] {
    if (!this.read()) return []
    return selectAgentRows(this.rows, agents, pinOrder, (this.sources.now ?? Date.now)(), warn)
  }

  private compose(now: number): ChildrenView | null {
    const children: Child[] = [], metas = new Set<string>(), transcripts = new Set<string>()
    this.rows = []
    const usageBudget = { remaining: USAGE_BYTES_PER_COMPOSITION }
    const cutoff = now - CHILDREN_RECENT_MS
    const add = (id: Identity, path: string, st: Stats | null, since?: number | null, ended?: string, toolUseId?: string | null) => {
      const running = id.state === 'running'
      if (!running && (!st || st.mtimeMs < cutoff)) return
      const last_activity_at = st?.mtime.toISOString() ?? null
      let details
      try { details = st ? this.transcripts.read(path, st) : null } catch { return }
      transcripts.add(path)
      if (id.kind === 'subagent' && id.state !== 'finished') {
        this.rows.push({ id: toolUseId ?? id.id, description: id.title, started_at: details?.started_at ?? null,
          last_activity_at, last_tool: details?.last_tool ?? null, model: details?.model ?? null,
          state: !running ? 'stopped' : details?.walled ? 'walled' : 'running' })
      }
      const doing = details?.doing
      children.push({ ...id, tokens: st ? this.usage.read(path, st, usageBudget) : null, model: details?.model ?? null, started_at: details?.started_at ?? null,
        last_activity_at, ended_at: running ? null : ended ?? last_activity_at,
        doing: running && doing && (since == null || Date.parse(doing.since) >= since) ? doing : null,
        last_text: running ? null : details?.last_text ?? null })
    }
    const scan = (dir: string, owner: string, alive: boolean, since?: number | null) => {
      const byId = this.sidecars.list(dir, metas)
      const descendants = new Map<string, string[]>()
      const queue: Array<{ id: string; depth: number; ownerAlive: boolean }> = []
      // Resolve the whole tree before applying the display window. Even a very
      // old finished parent still determines the state of its recent children.
      for (const [id, m] of byId) {
        if (!m.parent || !byId.has(m.parent)) {
          queue.push({ id, depth: m.parent ? Math.max(2, m.spawnDepth ?? 2) : 1, ownerAlive: !m.parent && alive })
        } else {
          const kids = descendants.get(m.parent) ?? []
          kids.push(id)
          descendants.set(m.parent, kids)
        }
      }
      for (const { id, depth, ownerAlive } of queue) {
        const m = byId.get(id)!, path = join(dir, 'agent-' + id + '.jsonl'), st = fileStat(path)
        const live = ownerAlive && (since == null || !st || st.mtimeMs >= since)
        const state = m.finished ? 'finished' : live ? 'running' : 'ended'
        if (st) add({ id, parent: m.parent ?? owner, depth, state, kind: 'subagent', agent_type: m.agentType,
          title: m.title, title_source: m.title ? 'description' : 'none' }, path, st, since, undefined, m.toolUseId)
        for (const child of descendants.get(id) ?? []) queue.push({ id: child, depth: depth + 1, ownerAlive: state === 'running' })
      }
    }

    try {
      const main = this.sources.main()
      if (!main?.dir || !fileId(main.session_id)) return null
      scan(join(main.dir, main.session_id, 'subagents'), 'main', main.alive, main.since)
      const lanes = this.sources.lanes().filter(l => fileId(l.session_id) && isAbsolute(l.transcript)
        && basename(l.transcript) === l.session_id + '.jsonl' && (l.run.state === 'running' || Date.parse(l.run.at) >= cutoff))
      const titles = this.titles.read(lanes, this.sources.routingFile)
      for (const l of lanes) {
        const running = l.run.state === 'running', since = running ? Date.parse(l.run.at) : null
        add({ id: l.id, parent: 'main', depth: 1, kind: 'lane', agent_type: l.kind, state: l.run.state,
          ...(titles.get(l.id) ?? { title: '', title_source: 'none' }) }, l.transcript, fileStat(l.transcript), since, l.run.at)
        scan(join(dirname(l.transcript), l.session_id, 'subagents'), l.id, running, since)
      }
      children.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running')
        || (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.id.localeCompare(b.id))
      return { running: children.filter(c => c.state === 'running').length, children: children.slice(0, LIMIT),
        truncated: children.length > LIMIT, read_at: new Date(now).toISOString() }
    } finally {
      this.sidecars.retain(metas)
      this.transcripts.retain(transcripts)
      this.usage.retain(transcripts)
    }
  }
}
