import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { laneViewFields, stateView, viewStateRows } from './lanes-state-file.ts'
import { optionalReaderStatePath } from './lanes-store.ts'
import { recentArchivedLanes } from './lanes-archive.ts'
import { CHILDREN_RECENT_MS, ChildrenReader, type ChildLane } from './children-view.ts'
import type { MainShellNotice } from './main-shell-notice.ts'
import type * as Lanes from './lanes.ts'
import { osProcStart, pickMain, pidAlive, sameStart, type RegEntry, type Registry } from './onsen-status.ts'

type LaneInfo = Omit<ChildLane, 'run'> & { runs: number; last: string; status: string }
type LiveRun = { id: string; run?: string; since: string }
type Run = { lane?: string; run?: string; state: string; ts: string; reason?: string; pid?: number; event?: string; ev?: { from?: string; text?: string } }

/** Join a lane to the item its process took. A queued or coalesced item may
 * already be newer than that process in both the journal and the routing log. */
export function childLaneOwners(lanes: Iterable<LaneInfo>, live: LiveRun[], runs: Iterable<Run>, sessions: RegEntry[]): ChildLane[] {
  const active = new Map(live.map(r => [r.id, r]))
  const last = new Map<string, Run>()
  for (const r of runs) {
    if (!r.lane || !r.run) continue // exited queue records can describe items that never ran
    const a = active.get(r.lane)
    if (a ? r.state !== 'running' || a.run !== r.run : r.state !== 'exited') continue
    const earlier = last.get(r.lane)
    if (!earlier || earlier.ts <= r.ts) last.set(r.lane, r)
  }
  const owners: ChildLane[] = []
  for (const l of lanes) {
    const a = active.get(l.id), record = last.get(l.id)
    // last is initialized at lane creation and is also set on spawn. Only
    // use it as a legacy exit time when a run actually ended.
    if (!a && !record && !(l.runs > 0 && (l.status === 'idle' || l.status === 'closed'))) continue
    let { session_id, transcript } = l
    if (a && l.kind === 'fork' && l.runs === 0) {
      // --fork-session chooses its own id. lanes.ts saves that id on exit,
      // but the live Claude registry already knows the spawned process.
      const fork = sessions.find(s => s.pid === record?.pid)
      if (fileId(fork?.sessionId)) {
        session_id = fork.sessionId
        transcript = join(dirname(transcript), session_id + '.jsonl')
      }
    }
    owners.push({ id: l.id, kind: l.kind, title: l.title, topic_name: l.topic_name, session_id, transcript,
      run: { state: a ? 'running' : record?.reason === 'normal' ? 'finished' : 'ended',
        at: a?.since ?? record?.ts ?? l.last, event: record?.event, item: record?.ev } })
  }
  return owners
}

// The inbox daemon does not own the in-memory lane tables. The same
// state file also outlives a switch that disables new lanes.
class StoredLanes {
  private version = ''
  private lanes: LaneInfo[] = []

  read(path: string): LaneInfo[] {
    try {
      const st = statSync(path), version = [st.ino, st.mtimeMs, st.size].join(':')
      if (version !== this.version) {
        const state = JSON.parse(readFileSync(path, 'utf8'))
        this.lanes = Object.values<LaneInfo>(state?.lanes ?? {}).filter(l => l && typeof l.id === 'string'
          && typeof l.kind === 'string' && fileId(l.session_id) && typeof l.transcript === 'string')
        this.version = version
      }
      return this.lanes
    } catch { return [] }
  }
}

type LaneSource = Pick<typeof Lanes, 'LANES_ON' | 'mainGenRow' | 'mainSessionId' | 'runningLanes' | '__journal' | '__lanesState'>

export function daemonChildren(dir: string, registry: Registry, lanes: LaneSource, launchedAt: (pid: number) => number | null, notice?: MainShellNotice): ChildrenReader {
  const lanesDir = process.env.LANES_DIR ?? join(registry.o.workspace, '.lanes')
  const stored = new StoredLanes()
  let sessions: RegEntry[] = []
  let launch: { pid: number; sid: string; procStart?: string; at: number | null } | undefined
  const isAlive = registry.o.alive ?? pidAlive
  return new ChildrenReader({
    jobs: { workspace: registry.o.workspace,
      stateRoot: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins', 'data', 'codex-openai-codex', 'state') },
    main: () => {
      sessions = registry.entries()
      const gen = lanes.LANES_ON ? lanes.mainGenRow() : null
      const expected = lanes.LANES_ON ? lanes.mainSessionId() : null
      const entry = pickMain(sessions, { workspace: registry.o.workspace, tmux: registry.o.tmux, sessionId: expected, alive: isAlive })
      const sid = expected ?? entry?.sessionId
      if (!fileId(sid)) return null
      const hook = gen?.session_id === sid ? gen : null
      const match = entry?.sessionId === sid && (!hook || hook.pid === entry.pid) ? entry : null
      const pid = match?.pid ?? Number(hook?.pid)
      let alive = Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)
      if (alive && match?.procStart) {
        const os = (registry.o.procStart ?? osProcStart)(pid)
        if (os && !sameStart(os, match.procStart)) alive = false
      }
      let since = match?.startedAt
      if (alive) {
        if (launch?.pid !== pid || launch.sid !== sid || launch.procStart !== match?.procStart)
          launch = { pid, sid, procStart: match?.procStart, at: launchedAt(pid) }
        since ??= launch.at ?? undefined
      }
      const path = hook?.transcript_path
      const processSince = alive ? launch?.at ?? since : undefined
      const sameProcess = processSince == null ? undefined : pid + '/' + processSince
      const previous = processSince == null ? undefined : lanes.__journal()?.mainTranscripts(pid, processSince)
      return { pid, processKey: sameProcess, processSince, previous, dir: typeof path === 'string' && isAbsolute(path) && path.endsWith('.jsonl') ? dirname(path) : dir, session_id: sid, alive, since }
    },
    liveLane: id => {
      const table = lanes.LANES_ON && lanes.__lanesState()?.lanes
      if (!table || !Object.hasOwn(table, id)) return
      const live = lanes.runningLanes().find(r => r.id === id)
      if (!live) return
      const lane = stateView(table, id, laneViewFields)!
      const runs = lanes.__journal()?.pending('run', r => r.state === 'running' && r.lane === id)
      return childLaneOwners([lane], [live], runs ?? [], sessions)[0]
    },
    lanes: since => {
      const table = lanes.LANES_ON && lanes.__lanesState()?.lanes
      const index = lanes.__journal()?.path ?? optionalReaderStatePath(undefined,registry.o.workspace)
      const cold = index ? recentArchivedLanes(lanesDir, new Date(Date.now() - CHILDREN_RECENT_MS).toISOString(),index) : []
      if (!table) {
        const state = stored.read(join(lanesDir, 'state.json'))
        const live = state.filter(l => l.status === 'running' && sessions.some(s => s.sessionId === l.session_id && isAlive(s.pid)))
        const ids = new Set(state.map(l => l.id))
        return childLaneOwners([...state, ...Array.from(cold).filter(l => !ids.has(l.id))], live.map(l => ({ id: l.id, since: l.last })), [], sessions)
      }
      const visible = [...viewStateRows(table, laneViewFields), ...Array.from(cold).filter(l => !Object.hasOwn(table, l.id))]
      return childLaneOwners(visible, lanes.runningLanes(), lanes.__journal()?.childRuns(visible, since) ?? [], sessions)
    },
    routingFile: join(lanesDir, 'routing.jsonl'),
  }, notice)
}
