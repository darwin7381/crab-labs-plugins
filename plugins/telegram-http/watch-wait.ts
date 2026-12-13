import { setTimeout as delay } from 'node:timers/promises'
import { hhmmTaipei } from './usage-wall.ts'
import { Watch, WatchError, parseWatch, type WatchRequest } from './watch-tool.ts'
import { activeRefusal, age, clean, compactChange, contextUsage, isKeptRow, memberLine, memberView, watchTime, rowLine, shellCoverage, unknownLine, type WatchMember, type WatchRow } from './watch-view.ts'

const OFFLINE_SECONDS = 90
export type WaitCondition = { kind: 'context'; pct: number; seconds?: never }
  | { kind: 'done' | 'idle' | 'stuck' | 'offline' | 'changed' | 'quiet' | 'refused' | 'compacted'; seconds: number }
const untilHelp = 'until 請填 done、idle[:秒]、stuck[:秒]、offline[:秒]、changed、quiet:秒、context[:PCT]、compacted 或 refused，可以逗號並列。'
export function conditions(value: string | null): WaitCondition[] {
  return (value ?? '').split(',').map((word): WaitCondition => {
    const context = /^context(?::(\d+(?:\.\d+)?))?$/.exec(word.trim())
    if (context) {
      const pct = Number(context[1] ?? 80)
      if (pct > 100) throw new WatchError('context 門檻請填 0 到 100 的百分比。')
      return { kind: 'context', pct }
    }
    const match = /^(done|idle|stuck|offline|changed|quiet|compacted|refused)(?::(\d+))?$/.exec(word.trim())
    if (!match || match[2] && ['done','changed','compacted','refused'].includes(match[1]!) || match[1] === 'quiet' && !match[2]) {
      throw new WatchError(untilHelp)
    }
    const seconds = Number(match[2] ?? (match[1] === 'stuck' ? 120 : match[1] === 'offline' ? OFFLINE_SECONDS : 0))
    if (!Number.isSafeInteger(seconds)) throw new WatchError('等待秒數超出範圍。')
    return { kind: match[1] as Exclude<WaitCondition['kind'], 'context'>, seconds }
  })
}
export function timeoutSeconds(value: string | null) {
  const m = /^(\d+)([smhd]?)$/.exec(value ?? '20m')
  if (!m) throw new WatchError('timeout 請填秒數或 20m 這樣的長度。')
  const seconds = Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2]!] ?? 1)
  if (!Number.isSafeInteger(seconds * 1000)) throw new WatchError('timeout 超出範圍。')
  return seconds
}

type Hit = { member: string; cond: string; row?: string | null; text?: string | null }
const silenceSeconds = (c: WaitCondition) => c.kind === 'offline' ? c.seconds : c.kind === 'stuck' ? Math.max(c.seconds, OFFLINE_SECONDS) : Infinity
function offlineHit(member: string, reported: unknown, now: number): Hit {
  const at = typeof reported === 'string' ? Date.parse(reported) : NaN
  return { member, cond: 'offline', text: Number.isFinite(at)
    ? `最後回報 ${hhmmTaipei(at)}（${Math.max(0, Math.floor((now - at) / 60_000))} 分前）` : '從未回報' }
}
const terminal = (state: string) => ['finished','ended','stopped','done','completed','succeeded','failed','cancelled'].includes(state)
const idle = (m: WatchMember) => !activeRefusal(m) && m.state === 'idle' && !m.running && !m.shells && !m.monitors && !m.tasks && !m.shells_scanning
  // Passive daemon watches cannot keep a member busy, especially one waiting on itself.
  && !m.rows.some(r => !isKeptRow(r) && ['unknown','running','busy','paused','stuck','walled'].includes(r.state))
const liveRows = (m: WatchMember, self: string, mine: boolean) => mine ? m.rows.filter(r => r.for ? r.for === self : m.id === self) : m.rows

function mineLines(m: WatchMember, self: string, now: number): string[] {
  const lines = liveRows(m,self,true).map(row => m.id + '　' + rowLine(row,now))
  const coverage = shellCoverage(m)
  if (coverage) lines.push(m.id + '　' + coverage)
  return lines
}

type Session = WatchMember['sessions'][number]
const contextText = (w: Session['work']) => w.context_pct + '%（' + contextUsage(w) + '，' + watchTime(w.context_at) + '）'
function compactedText(w: Session['work']) {
  const c = w.compactions, change = c && compactChange(c)
  return [c && '第 ' + c.count + ' 次', watchTime(c?.last_at ?? w.session_started_at)].filter(Boolean).join(' ') + (change ? '（' + change + '）' : '')
}
const refusedText = (b: Session['blockers'][number]) => '被模型擋下 ' + b.count + ' 次，最近 ' + watchTime(b.last_at)

function grewSince(w: Session['work'], old: Session['work'] | undefined, recent: Session['work'] | undefined, started: number) {
  // The id "main" follows the registration. A resumed transcript can have any historical count.
  const counts = [old, recent].flatMap(prior => prior?.compactions && prior.session_started_at === w.session_started_at
    ? [prior.compactions.count] : [])
  const c = w.compactions
  if (c && (counts.length ? c.count > Math.min(...counts) : c.count > 0 && c.last_at && Date.parse(c.last_at) > started)) return true
  return w.session_start === 'compact' && (old?.session_start !== 'compact' || old.session_started_at !== w.session_started_at)
    && (w.session_started_at ? Date.parse(w.session_started_at) > started : !!old)
}

// A native hit may carry the contract's already-rendered detail. Accept only these formats.
const hitFormat = {
  context: /^\d+(?:\.\d+)?%（(?:\d+(?:\.\d+)?[kM]?|—)／(?:\d+(?:\.\d+)?[kM]?|—)，(?:\d\d:\d\d|—)）$/,
  compacted: /^(?:第 \d+ 次 )?(?:\d\d:\d\d|—)(?:（(?:\d+(?:\.\d+)?[kM]?|—)→(?:\d+(?:\.\d+)?[kM]?|—)）)?$/,
  refused: /^被模型擋下 \d+ 次，最近 \d\d:\d\d$/,
}
/** done and changed need an edge since this wait began. A previously finished row cannot wake a new wait. */
export function evaluateWait(m: WatchMember, previous: WatchMember | undefined, conds: WaitCondition[], now: number, self: string, mine: boolean,
  baseline = previous, started = -Infinity): Hit | null {
  const rows = liveRows(m,self,mine)
  const watchingMember = !mine || rows.length > 0
  const sessions = mine ? m.sessions.filter(s => s.kind === 'main' || rows.some(r => r.id === s.id)) : m.sessions
  const reportAge = age(m.reported_at, now)
  for (const condition of conds) {
    const { kind, seconds } = condition
    if (watchingMember && (kind === 'offline' || kind === 'stuck') &&
        (m.state === 'offline' || reportAge === null || reportAge >= silenceSeconds(condition))) return offlineHit(m.id, m.reported_at, now)
    if (m.id !== self && (reportAge === null || reportAge > 60)) continue
    const hit = (row?: WatchRow): Hit => ({ member: m.id, cond: kind, row: row?.id, text: kind === 'done' ? row?.last_text : null })
    if (watchingMember && (kind === 'refused' || kind === 'stuck')) {
      const b = activeRefusal({ ...m, sessions })
      if (b) return { member: m.id, cond: 'refused', text: refusedText(b) }
    }
    switch (kind) {
      case 'context': {
        const session = watchingMember && sessions.find(s => s.work.context_pct !== null && s.work.context_pct >= condition.pct)
        if (session) return { member: m.id, cond: kind, text: contextText(session.work) }
        break
      }
      case 'compacted': {
        if (!watchingMember || !baseline) break
        for (const session of sessions) {
          const w = session.work, old = baseline.sessions.find(s => s.id === session.id)?.work
          const recent = previous?.sessions.find(s => s.id === session.id)?.work
          if (grewSince(w, old, recent, started)) return { member: m.id, cond: kind, text: compactedText(w) }
        }
        break
      }
      case 'done': {
        if (!previous) break
        const row = rows.find(r => r.id && terminal(r.state) && !previous.rows.some(p => p.id === r.id && terminal(p.state)))
        if (row) return hit(row)
        if (!mine && idle(m) && !idle(previous)) return hit()
        break
      }
      case 'changed':
        if (watchingMember && previous && m.verdict?.kind !== previous.verdict?.kind) return hit()
        break
      case 'idle':
        if (watchingMember && idle(m) &&
            (age(m.state_since,now) ?? (seconds ? -1 : 0)) >= seconds) return hit()
        break
      case 'stuck':
        if (watchingMember && m.verdict?.level === 2 && (age(m.verdict.since,now) ?? -1) >= seconds) return hit()
        break
      case 'quiet': {
        const row = rows.find(r => r.state === 'running' && (r.quiet_s ?? age(r.last_activity_at,now) ?? -1) >= seconds)
        if (row) return hit(row)
        break
      }
    }
  }
  return null
}
const hitLine = (hit: Hit) => [hit.cond,hit.member + (hit.row ? '／' + hit.row : ''), hit.text].filter(Boolean).join('　')
type Pause = (ms: number, signal: AbortSignal) => Promise<void>
const pause: Pause = (ms,signal) => delay(ms,undefined,{signal})
type Poll = { type: 'poll'; hit?: Hit; fallback?: 'extensions' | 'offline' | 'all' } | { type: 'snapshot' | 'final'; members: WatchMember[] }

/** Keep the upstream long poll alive across local ticks. Bound the final state read by the same deadline. */
export async function waitForWatch(watch: Watch, args: Record<string,unknown>, until: string | null, timeout: number,
  signal = new AbortController().signal, sleep: Pause = pause): Promise<{ code: number; text: string }> {
  const started = watch.now(), end = started + timeout * 1000, conds = conditions(until)
  const r = parseWatch(args,started)
  if (!r.who && !r.mine) throw new WatchError('wait 請指定成員或 --mine。')
  const self = watch.d.agent, mine = !!r.mine
  const query: WatchRequest = { ...r, detail: true }
  const controller = new AbortController(), stop = () => controller.abort()
  signal.throwIfAborted()
  signal.addEventListener('abort',stop,{ once: true })
  try {
    const latest = new Map<string,WatchMember>(), baseline = new Map<string,WatchMember>()
    const check = (m: WatchMember, rules = conds) => {
      const found = evaluateWait(m,latest.get(m.id),rules,watch.now(),self,mine,baseline.get(m.id),started)
      if (!baseline.has(m.id)) baseline.set(m.id, m)
      latest.set(m.id,m)
      return found && { code: 0, text: hitLine(found) }
    }
    const lookup = watch.snapshot(query,controller.signal)
    let first: Awaited<typeof lookup> | undefined
    // A quick child can finish while the roster request is in flight. Start its
    // baseline and its two-second clock immediately, even if Onsen is offline.
    if (mine && !r.who) {
      const initial = check(watch.localMember())
      if (initial) { void lookup.catch(() => {}); return initial }
      while (!first && watch.now() < end) {
        const timer = new AbortController()
        try {
          first = await Promise.race([lookup,sleep(Math.min(2000,end-watch.now()),AbortSignal.any([controller.signal,timer.signal])).then(() => undefined)])
        } finally { timer.abort() }
        if (!first) {
          const hit = check(watch.localMember())
          if (hit) return hit
          if (watch.now() >= end) {
            const lines = mineLines(latest.get(self)!,self,watch.now())
            return { code: 2, text: lines.join('\n') || '自己交辦的工作：無。' }
          }
        }
      }
    }
    first ??= await lookup
    if (first.unknown.length) return { code: 3, text: first.unknown.map(unknownLine).join('\n') }
    const remote = first.members.map(m => m.id).filter(id => id !== self)
    const local = mine || first.members.some(m => m.id === self)
    if (local) { const hit = check(watch.localMember()); if (hit) return hit }
    // Only the upstream wait may decide a remote hit until it reports the endpoint is unavailable.
    for (const m of first.members) if (m.id !== self) { latest.set(m.id,m); baseline.set(m.id,m) }
    let nextLocal = local ? watch.now() + 2000 : Infinity
    const upstream = first.upstream && (remote.length > 0 || mine)
    let nextRemote = upstream ? watch.now() : Infinity
    const silence = Math.min(...conds.map(silenceSeconds))
    const offline: WaitCondition[] = Number.isFinite(silence) ? [{ kind: 'offline', seconds: silence }] : []
    // Spell out stuck's silence threshold so a server with the old meaning of stuck
    // either handles offline or explicitly declines it, even for existing callers.
    let wireUntil = until!
    if (offline.length && !conds.some(c => c.kind === 'offline' && c.seconds <= silence)) wireUntil += ',offline:' + silence
    let localRules: WaitCondition[] = [], nextSnapshot = Infinity
    let pending: Promise<Poll> | undefined, snapshot: Promise<Poll> | undefined, lastPollEnd = 0
    const nextSnapshotAt = () => {
      const now = watch.now()
      let at = now + 10_000
      for (const m of latest.values()) {
        const due = m.reported_at ? Date.parse(m.reported_at) + silence * 1000 : Infinity
        if (m.id !== self && due > now) at = Math.min(at, due)
      }
      return at
    }
    // Start the last status read before the deadline. An unresponsive server cannot extend a wait.
    const finalAt = upstream ? Math.max(started,end - 1000) : Infinity
    let finalStarted = false, finalRead: Promise<Poll> | undefined
    const refresh = async (type: 'snapshot' | 'final' = 'snapshot'): Promise<Extract<Poll,{ members: WatchMember[] }>> => {
      const s = await watch.snapshot({ ...query, who: mine ? r.who : remote },controller.signal)
      return { type, members: s.members.filter(m => m.id !== self) }
    }
    const longPoll = async (seconds: number): Promise<Poll> => {
      const q = new URLSearchParams({ until: wireUntil, timeout: String(seconds) })
      if (mine && r.who) q.set('who', Array.isArray(r.who) ? r.who.join(',') : r.who)
      if (!mine && remote.length) q.set('who',remote.join(','))
      if (mine) q.set('mine','1')
      const response = await watch.d.request!('GET','/v1/watch/wait?' + q,undefined,(seconds+1)*1000,controller.signal)
      if (response?.status === 404) return { type: 'poll', fallback: 'all' }
      if (response?.status === 400) {
        const extensions = wireUntil.split(',').some(word => ['context','compacted','refused'].includes(word.trim().split(':')[0]!))
        return { type: 'poll', fallback: extensions ? 'extensions' : wireUntil.includes('offline') ? 'offline' : 'all' }
      }
      if (response?.status !== 200) throw new WatchError('無法向 Onsen 等候成員回報。',503)
      const data = response.json?.data ?? response.json, h = data?.hit
      if (!h) return { type: 'poll' }
      const member = clean(h.member,120), cond = clean(h.cond,60), row = clean(typeof h.row === 'string' ? h.row : h.row?.id,128)
      if (!member || !cond || (!mine && !remote.includes(member))) return { type: 'poll' }
      const watched = latest.get(member)
      // the server labels a hit with the condition as asked (offline:20, stuck:30) and says why: reason offline = the member went silent.
      // Read on a real server (0.44.6): `offline:20` and a silent `stuck:20` printed only the label, with no last report time.
      const kind = cond.split(':')[0]
      if ((kind === 'offline' || h.reason === 'offline') && offline.length) {
        const when = typeof h.at === 'string' ? Date.parse(h.at) : NaN
        const silent = offlineHit(member, h.last_reported_at === undefined ? watched?.reported_at ?? null : h.last_reported_at,
          Number.isFinite(when) ? when : watch.now())
        return { type: 'poll', hit: kind === 'stuck' ? { ...silent, cond: 'stuck', text: '不再回報，' + silent.text } : silent }
      }
      const refused = kind === 'refused' || kind === 'stuck' && ['refused', 'model_refused'].includes(h.reason)
      if (refused || kind === 'context' || kind === 'compacted') {
        const word = refused ? 'refused' : kind!
        if (!conds.some(c => c.kind === word || refused && c.kind === 'stuck')) return { type: 'poll' }
        // An upstream edge can happen entirely between reads. Prefer the safe fields on the hit itself.
        const blockers = h.blockers ?? [h.blocker ?? { ...h, reason: 'model_refused' }]
        const hitView = memberView({ id: member, sessions: [{ id: row ?? 'main', kind: row && row !== 'main' ? 'lane' : 'main',
          work: h.work ?? h, blockers }] }, watch.now(), false, !!watched?.reduced)
        const threshold = Math.min(...conds.flatMap(c => c.kind === 'context' ? [c.pct] : []))
        const details = (m?: WatchMember, native = false) => {
          for (const s of m?.sessions ?? []) {
            if (row && s.id !== row) continue
            if (word === 'refused' && s.blockers.length) return refusedText(s.blockers[0]!)
            if (word === 'context' && s.work.context_pct !== null && s.work.context_pct >= threshold) return contextText(s.work)
            const old = baseline.get(member)?.sessions.find(b => b.id === s.id)?.work
            if (word === 'compacted' && (native ? s.work.compactions || s.work.session_start === 'compact' : grewSince(s.work, old, undefined, started))) return compactedText(s.work)
          }
          return null
        }
        let text = details(hitView, true)
        if (!text && typeof h.text === 'string' && hitFormat[word].test(h.text)) text = h.text
        if (!text) {
          const current = await watch.snapshot({ ...query, who: member }, controller.signal).catch(() => null)
          text = details(current?.members.find(m => m.id === member)) ?? details(watched)
        }
        return { type: 'poll', hit: { member, cond: word, text } }
      }
      if (!conds.some(c => c.kind === cond.split(':')[0])) return { type: 'poll' }
      // The server scopes mine to the caller, including a job that began and ended
      // entirely between snapshots. A fresh member listing cannot validate that edge.
      if (mine && !row && ['done','quiet'].includes(cond.split(':')[0]!)) return { type: 'poll' }
      const showRow = mine || !watched?.reduced
      return { type: 'poll', hit: { member, cond, row: showRow ? row : null, text: cond === 'done' && showRow ? clean(h.text,300) : null } }

    }
    while (watch.now() < end) {
      controller.signal.throwIfAborted()
      const now = watch.now()
      if (now >= nextLocal) { const hit = check(watch.localMember()); if (hit) return hit; nextLocal = now + 2000 }
      if (!pending && now >= nextRemote) {
        const seconds = Math.min(25,Math.ceil((end-now)/1000))
        lastPollEnd = now + seconds * 1000
        pending = longPoll(seconds)
      }
      if (!snapshot && now >= nextSnapshot && now < finalAt) snapshot = refresh()
      if (!finalStarted && now >= finalAt) {
        finalStarted = true
        finalRead = refresh('final').catch(() => ({ type: 'final', members: [] }))
      }
      const wake = Math.min(end,nextLocal,pending ? Infinity : nextRemote,snapshot || finalStarted ? Infinity : nextSnapshot,finalStarted ? Infinity : finalAt)
      const timer = new AbortController(), tickSignal = AbortSignal.any([controller.signal,timer.signal])
      let event: Poll | undefined
      try {
        const tick = sleep(Math.max(0,wake-watch.now()),tickSignal).then(() => undefined)
        event = await Promise.race([tick,...(pending ? [pending] : []),...(snapshot ? [snapshot] : []),...(finalRead ? [finalRead] : [])])
      } finally { timer.abort() }
      if (!event) continue
      if (event.type !== 'poll') {
        if (event.type === 'final') finalRead = undefined
        else snapshot = undefined
        for (const m of event.members) {
          const hit = check(m, localRules)
          if (hit) return hit
        }
        // Older rosters may omit a silent member. Its last known report still
        // dates the silence. A disappearing --mine job alone cannot speak for its host.
        if (localRules.some(c => Number.isFinite(silenceSeconds(c))) && offline.length && !mine) {
          const present = new Set(event.members.map(m => m.id))
          for (const m of latest.values()) if (m.id !== self && !present.has(m.id)) {
            const hit = check(m, offline); if (hit) return hit
          }
        }
        if (localRules.length) nextSnapshot = nextSnapshotAt()
        continue
      }
      pending = undefined
      if (event.hit) return { code: 0, text: hitLine(event.hit) }
      if (event.fallback) {
        if (event.fallback === 'all') { localRules = conds; wireUntil = '' }
        else {
          const declined = event.fallback === 'extensions' ? ['context', 'compacted', 'refused'] : ['offline']
          localRules.push(...(event.fallback === 'offline' ? offline : conds.filter(c => declined.includes(c.kind))))
          if (conds.some(c => c.kind === 'stuck') && !localRules.some(c => c.kind === 'refused')) localRules.push({ kind: 'refused', seconds: 0 })
          wireUntil = wireUntil.split(',').filter(word => !declined.includes(word.trim().split(':')[0]!)).join(',')
        }
        nextRemote = wireUntil ? watch.now() : Infinity
        for (const m of latest.values()) if (m.id !== self) { const hit = check(m, localRules); if (hit) return hit }
        nextSnapshot = nextSnapshotAt()
      } else nextRemote = Math.max(lastPollEnd,watch.now())
    }
    // Read at the deadline as well: a completion between polls wins over timeout.
    if (local) { const hit = check(watch.localMember()); if (hit) return hit }
    if (localRules.some(c => Number.isFinite(silenceSeconds(c))) && offline.length) for (const m of latest.values()) if (m.id !== self) {
      const hit = check(m, offline); if (hit) return hit
    }
    const lines = [...latest.values()].flatMap(m => {
      m.age_s = age(m.reported_at,watch.now())
      m.stale = m.age_s === null || m.age_s > 60
      return mine ? mineLines(m,self,watch.now()) : [memberLine(m,watch.now())]
    })
    return { code: 2, text: lines.join('\n') || '自己交辦的工作：無。' }
  } finally { controller.abort(); signal.removeEventListener('abort',stop) }
}
