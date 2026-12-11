import { setTimeout as delay } from 'node:timers/promises'
import { Watch, WatchError, parseWatch, type WatchRequest } from './watch-tool.ts'
import { age, clean, memberLine, rowLine, shellCoverage, unknownLine, type WatchMember, type WatchRow } from './watch-view.ts'

export type WaitCondition = { kind: 'done' | 'idle' | 'stuck' | 'changed' | 'quiet'; seconds: number }
export function conditions(value: string | null): WaitCondition[] {
  return (value ?? '').split(',').map(word => {
    const match = /^(done|idle|stuck|changed|quiet)(?::(\d+))?$/.exec(word.trim())
    if (!match || match[2] && ['done','changed'].includes(match[1]!) || match[1] === 'quiet' && !match[2]) {
      throw new WatchError('until 請填 done、idle[:秒]、stuck[:秒]、changed 或 quiet:秒，可以逗號並列。')
    }
    const seconds = Number(match[2] ?? (match[1] === 'stuck' ? 120 : 0))
    if (!Number.isSafeInteger(seconds)) throw new WatchError('等待秒數超出範圍。')
    return { kind: match[1] as WaitCondition['kind'], seconds }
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
const terminal = (state: string) => ['finished','ended','stopped','done','completed','succeeded','failed','cancelled'].includes(state)
const idle = (m: WatchMember) => m.state === 'idle' && !m.running && !m.shells && !m.monitors && !m.tasks && !m.shells_scanning
  && !m.rows.some(r => ['unknown','running','busy','paused','stuck','walled'].includes(r.state))
const liveRows = (m: WatchMember, self: string, mine: boolean) => mine ? m.rows.filter(r => r.for ? r.for === self : m.id === self) : m.rows

function mineLines(m: WatchMember, self: string, now: number): string[] {
  const lines = liveRows(m,self,true).map(row => m.id + '　' + rowLine(row,now))
  const coverage = shellCoverage(m)
  if (coverage) lines.push(m.id + '　' + coverage)
  return lines
}

/** done and changed need an edge since this wait began. A previously finished row cannot wake a new wait. */
export function evaluateWait(m: WatchMember, previous: WatchMember | undefined, conds: WaitCondition[], now: number, self: string, mine: boolean): Hit | null {
  if (m.stale && m.id !== self) return null
  const rows = liveRows(m,self,mine)
  const watchingMember = !mine || rows.length > 0
  for (const { kind,seconds } of conds) {
    const hit = (row?: WatchRow): Hit => ({ member: m.id, cond: kind, row: row?.id, text: kind === 'done' ? row?.last_text : null })
    switch (kind) {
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
type Poll = { type: 'poll'; hit?: Hit; fallback?: boolean } | { type: 'snapshot' | 'final'; members: WatchMember[] }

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
    const latest = new Map<string,WatchMember>()
    const check = (m: WatchMember) => {
      const found = evaluateWait(m,latest.get(m.id),conds,watch.now(),self,mine)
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
    for (const m of first.members) if (m.id !== self) latest.set(m.id,m)
    let nextLocal = local ? watch.now() + 2000 : Infinity
    const upstream = first.upstream && (remote.length > 0 || mine)
    let nextRemote = upstream ? watch.now() : Infinity
    let fallback = false, pending: Promise<Poll> | undefined, lastPollEnd = 0
    // Start the last status read before the deadline. An unresponsive server cannot extend a wait.
    const finalAt = upstream ? Math.max(started,end - 1000) : Infinity
    let finalStarted = false, finalRead: Promise<Poll> | undefined
    const refresh = async (type: 'snapshot' | 'final' = 'snapshot'): Promise<Extract<Poll,{ members: WatchMember[] }>> => {
      const s = await watch.snapshot({ ...query, who: mine ? r.who : remote },controller.signal)
      return { type, members: s.members.filter(m => m.id !== self) }
    }
    const longPoll = async (seconds: number): Promise<Poll> => {
      const q = new URLSearchParams({ until: until!, timeout: String(seconds) })
      if (mine && r.who) q.set('who', Array.isArray(r.who) ? r.who.join(',') : r.who)
      if (!mine && remote.length) q.set('who',remote.join(','))
      if (mine) q.set('mine','1')
      const response = await watch.d.request!('GET','/v1/watch/wait?' + q,undefined,(seconds+1)*1000,controller.signal)
      if (response?.status === 404 || mine && response?.status === 400) return { type: 'poll', fallback: true }
      if (response?.status !== 200) throw new WatchError('無法向 Onsen 等候成員回報。',503)
      const data = response.json?.data ?? response.json, h = data?.hit
      if (!h) return { type: 'poll' }
      const member = clean(h.member,120), cond = clean(h.cond,60), row = clean(typeof h.row === 'string' ? h.row : h.row?.id,128)
      if (!member || !cond || !conds.some(c => c.kind === cond.split(':')[0]) || (!mine && !remote.includes(member))) return { type: 'poll' }
      const watched = latest.get(member)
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
        pending = fallback ? refresh() : longPoll(seconds)
      }
      if (!finalStarted && now >= finalAt) {
        finalStarted = true
        finalRead = refresh('final').catch(() => ({ type: 'final', members: [] }))
      }
      const wake = Math.min(end,nextLocal,pending ? Infinity : nextRemote,finalStarted ? Infinity : finalAt)
      const timer = new AbortController(), tickSignal = AbortSignal.any([controller.signal,timer.signal])
      let event: Poll | undefined
      try {
        const tick = sleep(Math.max(0,wake-watch.now()),tickSignal).then(() => undefined)
        event = await Promise.race([tick,...(pending ? [pending] : []),...(finalRead ? [finalRead] : [])])
      } finally { timer.abort() }
      if (!event) continue
      if (event.type === 'final') {
        finalRead = undefined
        for (const m of event.members) {
          if (fallback) { const hit = check(m); if (hit) return hit }
          else latest.set(m.id,m)
        }
        continue
      }
      pending = undefined
      if (event.type === 'snapshot') {
        for (const m of event.members) { const hit = check(m); if (hit) return hit }
        nextRemote = watch.now() + 10_000
      } else if (event.type === 'poll') {
        if (event.hit) return { code: 0, text: hitLine(event.hit) }
        if (event.fallback) {
          fallback = true
          for (const m of latest.values()) if (m.id !== self) { const hit = check(m); if (hit) return hit }
          nextRemote = Math.min(end,watch.now() + 10_000)
        } else nextRemote = Math.max(lastPollEnd,watch.now())
      }
    }
    // Read at the deadline as well: a completion between polls wins over timeout.
    if (local) { const hit = check(watch.localMember()); if (hit) return hit }
    const lines = [...latest.values()].flatMap(m => {
      m.age_s = age(m.reported_at,watch.now())
      m.stale = m.age_s === null || m.age_s > 60
      return mine ? mineLines(m,self,watch.now()) : [memberLine(m,watch.now())]
    })
    return { code: 2, text: lines.join('\n') || '自己交辦的工作：無。' }
  } finally { controller.abort(); signal.removeEventListener('abort',stop) }
}
