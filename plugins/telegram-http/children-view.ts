import { realpathSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { readCodexJobs } from './children-jobs.ts'
import { ChildShells, type ShellOwner } from './children-shells.ts'
import { ChildUsage, USAGE_BYTES_PER_COMPOSITION, type ChildTokens } from './children-usage.ts'
import { ChildTranscripts, clipped, type ChildDoing } from './children-transcript.ts'
import { watchAgentRows, type AgentActivity, type ReportChild, type RowFeatures } from './onsen-agent-rows.ts'
import { redact } from './duty-officer.ts'
import { journalFiles, journalTail } from './journal-files.ts'
import type { MainShellNotice } from './main-shell-notice.ts'

export type { ChildDoing } from './children-transcript.ts'
export type Child = {
  id: string
  kind: 'subagent' | 'lane' | 'job' | 'shell'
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
  ended_by?: 'owner'
  doing: ChildDoing | null
  last_text: string | null
}

export type ChildrenView = { running: number; running_jobs?: number; running_shells?: number; shells_scanning?: boolean; shells_history_limited?: boolean; children: Child[]; truncated: boolean; read_at: string }
export const CHILDREN_RECENT_MS = 30 * 60_000
const LIMIT = 60

export type MainOwner = { pid?: number; processKey?: string; processSince?: number; previous?: {session_id: string; transcript: string}[]; dir: string; session_id: string; alive: boolean; since?: number | null }
type Item = { from?: string; text?: string }
export type ChildLane = {
  id: string; kind: string; session_id: string; transcript: string; title?: string; topic_name?: string
  run: { state: Child['state']; at: string; event?: string; item?: Item }
}
type Sources = { main(): MainOwner | null; lanes(since: number): ChildLane[]; liveLane?(id: string): ChildLane | undefined; routingFile: string; now?: () => number
  jobs?: { stateRoot: string; workspace: string } }
type Title = Pick<Child, 'title' | 'title_source'>
type Identity = Pick<Child, 'id' | 'kind' | 'parent' | 'depth' | 'agent_type' | 'state'> & Title

/** A child with no `finished` mark whose own transcript and every descendant's have been silent this long is not running
 *  (review 12-11: 12 of 186 real children ended without the mark: interrupted or killed; under a main that stays up they
 *  would read `running` for days). Its next write makes it running again. */
export const CHILD_STALE_MS = 60 * 60_000
const ROUTING_BACK_BYTES = 1024 * 1024

function triggerTitle(item?: Item): string | null {
  const from = clipped(item?.from, 40)
  if (!from || typeof item?.text !== 'string') return null
  // The first line of a routed message is message text, not a whitelisted field: what looks like a credential is hidden
  // before the cut, so a token is never shown half.
  const line = clipped(redact(item.text.slice(0, 2000).split(/[\r\n]/, 1)[0]!), 60)
  return line ? from + '：' + line : null
}

class LaneTitles {
  private key = ''
  private routes = new Map<string, string>()

  private fallback(path: string, wanted: Map<string, ChildLane>): Map<string, string> {
    if (!wanted.size) return new Map()
    try {
      const files = journalFiles(path)
      const latest = files.at(-1)
      if (!latest) return new Map()
      const st = statSync(latest)
      const key = JSON.stringify([st.ino, st.size, st.mtimeMs, ...Array.from(wanted.values(), l => [l.id, l.run.event, l.run.at])])
      if (this.key === key) return this.routes
      const routes = new Map<string, string>()

      // Only the newest part of the routing log: a lane shown here ran within the display window, and the file reaches
      // 11 MB on a busy agent (a lane with no matching row made this read all of it at every change).
      for (const { text } of journalTail(files, ROUTING_BACK_BYTES)) {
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
      this.key = key
      this.routes = routes
      return routes
    } catch { return new Map() }
  }

  read(lanes: ChildLane[], path: string): Map<string, Title> {
    const titles = new Map<string, Title>(), wanted = new Map<string, ChildLane>()
    for (const l of lanes) {
      const title = clipped(l.title, 120), topic = clipped(l.topic_name, 120)
      if (title) titles.set(l.id, { title, title_source: 'lane_title' })
      else if (topic) titles.set(l.id, { title: topic, title_source: 'topic' })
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
          title: clipped(v.description, 200) ?? '',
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
  private readonly shells = new ChildShells()
  private reports: ReportChild[] = []
  private composed = -Infinity
  private view: Required<ChildrenView> | null = null
  private composedMain: MainOwner | null = null

  constructor(private readonly sources: Sources, private readonly notice?: MainShellNotice) {}

  clear(pid: number, started: number, from: string, to: string, at: number): void {
    this.notice?.clear(pid + '/' + started, started, from, to, at)
    this.composed = -Infinity
  }

  /** A hook can arrive before the next status tick. Check its registered process and
   * session, and never consume a cached result that was composed for another main. */
  restartNote(pid: number, sid: string): string {
    if (!this.notice || !fileId(sid)) return ''
    const main = this.sources.main(), now = (this.sources.now ?? Date.now)()
    if (!main?.alive || main.pid !== pid || main.session_id !== sid || !main.processKey || main.processSince == null) return ''
    this.notice.observe(main.processKey, main.processSince)
    const clear = this.notice.cleared(main.processKey)
    if (clear && clear.to !== sid) return ''
    if (this.notice.scanSince(main.processKey, now) === undefined) return ''
    if (this.composedMain?.processKey !== main.processKey || this.composedMain.session_id !== sid) this.composed = -Infinity
    const view = this.read()
    if (!view || view.shells_scanning || this.composedMain?.processKey !== main.processKey || this.composedMain.session_id !== sid) return ''
    return this.notice.take(main.processKey, this.shells.restartTitles, now)
  }

  /** Resolve an opaque watch target exclusively against this daemon's registered owners.
   * A symlink inside an owner's project cannot redirect a peek to another transcript. */
  transcriptFor(target: string): string | null {
    if (!/^[\w-][\w.:-]{0,127}$/.test(target)) return null
    const main = this.sources.main()
    if (!main || !fileId(main.session_id)) return null
    const owned = (dir: string, ...parts: string[]): string | null => {
      try {
        const expected = join(realpathSync(dir), ...parts)
        return realpathSync(expected) === expected && statSync(expected).isFile() ? expected : null
      } catch { return null }
    }
    if (target === 'main') return owned(main.dir, main.session_id + '.jsonl')
    // Observation asks once per running lane. Resolve those owners directly,
    // retaining the full search for historical lanes and subagents.
    const live = this.sources.liveLane?.(target)
    if (live && fileId(live.session_id) && isAbsolute(live.transcript) && basename(live.transcript) === live.session_id + '.jsonl')
      return owned(dirname(live.transcript), live.session_id + '.jsonl')
    const lanes = this.sources.lanes(Infinity).filter(l => fileId(l.session_id) && isAbsolute(l.transcript)
      && basename(l.transcript) === l.session_id + '.jsonl')
    const lane = lanes.find(l => l.id === target)
    if (lane) return owned(dirname(lane.transcript), lane.session_id + '.jsonl')
    if (!fileId(target)) return null
    const sub = 'agent-' + target + '.jsonl'
    const owners: [string, string][] = [[main.dir, main.session_id], ...lanes.map((l): [string, string] => [dirname(l.transcript), l.session_id])]
    for (const [dir, sid] of owners) {
      const path = owned(dir, sid, 'subagents', sub)
      if (path) return path
    }
    // 1.59.48 agent_details.id is frequently the dispatch's toolUseId. Resolve that public ID
    // through the owner's sidecar, exactly as agentRows associated it with the transcript.
    for (const [dir, sid] of owners) {
      const metas = this.sidecars.list(join(dir, sid, 'subagents'), new Set())
      for (const [id, meta] of metas) if (meta.toolUseId === target && fileId(id))
        return owned(dir, sid, 'subagents', 'agent-' + id + '.jsonl')
    }
    return null
  }

  read(): Required<ChildrenView> | null {
    const now = (this.sources.now ?? Date.now)()
    if (now >= this.composed && now - this.composed < 2000) return this.view
    this.composed = now
    try { this.view = this.compose(now) } catch { this.view = null }
    return this.view
  }

  agentRows(agents: number | null, pinOrder: readonly string[], pinned: AgentActivity[], features: RowFeatures, warn: (message: string) => void): AgentActivity[] {
    const reports = this.read() ? this.reports : []
    return watchAgentRows(reports, features, agents, pinOrder, pinned, (this.sources.now ?? Date.now)(), warn)
  }

  private compose(now: number): Required<ChildrenView> | null {
    const children: Child[] = [], metas = new Set<string>(), transcripts = new Set<string>()
    this.reports = []
    const usageBudget = { remaining: USAGE_BYTES_PER_COMPOSITION }
    const cutoff = now - CHILDREN_RECENT_MS
    const add = (id: Identity, path: string, st: Stats | null, since?: number | null, ended?: string, toolUseId?: string | null) => {
      const running = id.state === 'running'
      const endedMs = ended ? Date.parse(ended) : NaN
      if (!running && !(st && st.mtimeMs >= cutoff) && !(endedMs >= cutoff)) return
      const last_activity_at = st?.mtime.toISOString() ?? null
      let details
      try { details = st ? this.transcripts.read(path, st) : null } catch { return }
      transcripts.add(path)
      const doing = details?.doing
      const child: Child = { ...id, tokens: st ? this.usage.read(path, st, usageBudget) : null, model: details?.model ?? null, started_at: details?.started_at ?? null,
        last_activity_at, ended_at: running ? null : ended ?? last_activity_at,
        doing: running && doing && (since == null || Date.parse(doing.since) >= since) ? doing : null,
        last_text: running ? null : details?.last_text ?? null }
      children.push(child)
      this.reports.push({ child, id: toolUseId ?? id.id, lastTool: details?.last_tool, walled: running && !!details?.walled })
    }
    const scan = (dir: string, owner: string, alive: boolean, since?: number | null) => {
      const byId = this.sidecars.list(dir, metas)
      const descendants = new Map<string, string[]>()
      const queue: Array<{ id: string; depth: number; ownerAlive: boolean }> = []
      // Resolve the whole tree before applying the display window. Even a very
      // old finished parent still determines the state of its recent children.
      for (const [id, m] of byId) {
        if (!m.parent || !byId.has(m.parent)) {
          // A parent whose meta file is there but unreadable right now (half-written) says nothing about this child: the
          // owner's state decides. A parent with no meta file at all is gone, and so is what it was running.
          const parentThere = !m.parent || (fileId(m.parent) && fileStat(join(dir, 'agent-' + m.parent + '.meta.json')) !== null)
          queue.push({ id, depth: m.parent ? Math.max(2, m.spawnDepth ?? 2) : 1, ownerAlive: parentThere && alive })
        } else {
          const kids = descendants.get(m.parent) ?? []
          kids.push(id)
          descendants.set(m.parent, kids)
        }
      }
      const stats = new Map<string, Stats | null>()
      const statOf = (id: string) => {
        if (!stats.has(id)) stats.set(id, fileStat(join(dir, 'agent-' + id + '.jsonl')))
        return stats.get(id)!
      }
      // The newest write of a child or anything under it (a parent waiting on its own child writes nothing meanwhile).
      const newest = (id: string, seen = new Set<string>()): number => {
        if (seen.has(id)) return 0
        seen.add(id)
        let t = statOf(id)?.mtimeMs ?? 0
        for (const child of descendants.get(id) ?? []) t = Math.max(t, newest(child, seen))
        return t
      }
      const visited = new Set<string>()
      const drain = (from: number) => {
        for (let i = from; i < queue.length; i++) {
          const { id, depth, ownerAlive } = queue[i]!
          if (visited.has(id)) continue
          visited.add(id)
          const m = byId.get(id)!, path = join(dir, 'agent-' + id + '.jsonl'), st = statOf(id)
          const live = ownerAlive && (since == null || !st || st.mtimeMs >= since) && (!st || now - newest(id) <= CHILD_STALE_MS)
          const state = m.finished ? 'finished' : live ? 'running' : 'ended'
          if (st) add({ id, parent: m.parent ?? owner, depth, state, kind: 'subagent', agent_type: m.agentType,
            title: m.title, title_source: m.title ? 'description' : 'none' }, path, st, since, undefined, m.toolUseId)
          for (const child of descendants.get(id) ?? []) queue.push({ id: child, depth: depth + 1, ownerAlive: state === 'running' })
        }
      }
      drain(0)
      // Parents that name each other (a → b → a) have no root: each is listed as the owner's own instead of vanishing.
      for (const [id, m] of byId) {
        if (visited.has(id)) continue
        const at = queue.length
        queue.push({ id, depth: Math.max(2, m.spawnDepth ?? 2), ownerAlive: alive })
        drain(at)
      }
    }

    try {
      const main = this.sources.main(), knownMain = main?.dir && fileId(main.session_id)
      this.composedMain = main
      const owners: ShellOwner[] = []
      if (knownMain) {
        scan(join(main.dir, main.session_id, 'subagents'), 'main', main.alive, main.since)
        let restartSince: number | undefined
        if (this.notice && main.alive && main.processKey && main.processSince != null) {
          this.notice.observe(main.processKey, main.processSince)
          restartSince = this.notice.scanSince(main.processKey, now)
        }
        const clear = main.processKey && this.notice?.cleared(main.processKey)
        const owner = { ...main, since: clear ? clear.at : main.processSince ?? main.since, restartSince: clear ? undefined : restartSince, parent: 'main' }
        for (const old of main.previous ?? []) {
          if (old.session_id !== main.session_id && (!clear || old.session_id !== clear.from) && dirname(old.transcript) === main.dir) owners.push({ ...owner, ...old })
        }
        // The lanes-off daemon has no journal. Rebuild only the registered old
        // session's filename in the same project, including after a cold start.
        if (clear && clear.from !== main.session_id && fileId(clear.from))
          owners.push({ ...owner, session_id: clear.from, transcript: join(main.dir, clear.from + '.jsonl'), restartSince })
        owners.push({ ...owner, transcript: join(main.dir, main.session_id + '.jsonl') })
      }
      // One malformed lane row is left out; it does not empty the view (the main's own sub-agents are above).
      const allLanes = this.sources.lanes(cutoff).filter(l => l && typeof l.id === 'string' && typeof l.transcript === 'string'
        && l.run && typeof l.run === 'object' && fileId(l.session_id) && isAbsolute(l.transcript)
        && l.transcript.endsWith('.jsonl'))
      const lanes = allLanes.filter(l => l.run.state === 'running' || Date.parse(l.run.at) >= cutoff)
      let titles = new Map<string, Title>()
      try { titles = this.titles.read(lanes, this.sources.routingFile) } catch { /* lanes are listed untitled */ }
      for (const l of lanes) {
        try {
          const running = l.run.state === 'running', at = Date.parse(l.run.at)
          // An unreadable run time is "no lower bound", not a bound nothing passes.
          const since = running && Number.isFinite(at) ? at : null
          owners.push({ parent: l.id, session_id: l.session_id, transcript: l.transcript, alive: running, since,
            ended_at: running ? undefined : l.run.at })
          if (!knownMain) continue
          add({ id: l.id, parent: 'main', depth: 1, kind: 'lane', agent_type: clipped(l.kind, 40), state: l.run.state,
            ...(titles.get(l.id) ?? { title: '', title_source: 'none' }) }, l.transcript, fileStat(l.transcript), since,
            Number.isFinite(at) ? l.run.at : undefined)
          scan(join(dirname(l.transcript), l.session_id, 'subagents'), l.id, running, since)
        } catch { /* this lane only */ }
      }
      const jobs = this.sources.jobs
      if (jobs) {
        const laneBySession = new Map(allLanes.map(l => [l.session_id, l.id]))
        if (main) laneBySession.delete(main.session_id)
        children.push(...readCodexJobs(jobs.stateRoot, jobs.workspace, laneBySession, cutoff))
      }
      children.push(...this.shells.read(owners, now, cutoff))
      if (!knownMain && !children.length && !this.shells.scanning && !this.shells.historyLimited) return null
      children.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running')
        || (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.id.localeCompare(b.id))
      for (const child of children) if (child.kind === 'job' || child.kind === 'shell') this.reports.push({ child, id: child.id,
        lastTool: child.doing?.kind === 'tool' ? { name: child.doing.tool, at: child.doing.since } : null })
      const running = children.filter(c => c.state === 'running')
      return { running: running.filter(c => c.kind === 'subagent' || c.kind === 'lane').length,
        running_jobs: running.filter(c => c.kind === 'job').length, running_shells: running.filter(c => c.kind === 'shell').length,
        shells_scanning: this.shells.scanning, shells_history_limited: this.shells.historyLimited, children: children.slice(0, LIMIT),
        truncated: children.length > LIMIT, read_at: new Date(now).toISOString() }
    } finally {
      this.sidecars.retain(metas)
      this.transcripts.retain(transcripts)
      this.usage.retain(transcripts)
    }
  }
}
