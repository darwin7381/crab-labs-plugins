/**
 * watch JSON v1 has six fixed keys. asked_at is the daemon's RFC 3339 clock.
 * members contains the selected member summaries, with rows, queue.items, work,
 * history and steps when requested. mine contains only rows launched by the
 * caller's agent. unknown lists {asked, close} for each unresolved name.
 * left_out counts omitted text lines, including nested rows, in either format.
 * A row handle is local to its member and to this daemon's lifetime.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import type { ChildrenView } from './children-view.ts'
import { quotaTextAllowed } from './fleet-config.ts'
import { isObservationTime, type AgentActivity } from './onsen-agent-rows.ts'
import { MAX_MINUTES, recentSteps, type Step, type Steps } from './watch-steps.ts'
import { clean, compareMembers, idOK, isKeptRow, memberId, memberView, problem, renderWatch, watchRow, type Snapshot, type UnknownName, type WatchMember, type WatchRow } from './watch-view.ts'
import { orgNames } from './watch-names.ts'
// Chiron #208625 (Joey TG chiron:3562): both are deferred tools; a session that does not see them fetches them first
const DEFERRED = '（watch、chat_history 是延遲載入的工具：看不到就先用 ToolSearch 取它的名字。）'
export { stepsText } from './watch-view.ts'

export type WatchRequest = { who?: string | string[]; member?: string; mine?: boolean; detail?: boolean; target?: string; minutes?: number;
  since?: string; only?: 'problems'; changed?: boolean; limit?: number; format?: 'text' | 'json' }
export const WATCH_TOOL = {
  name: 'watch',
  description: '點名一位或多位成員看現況，沒填名字就看自己這一區。mine 看自己交辦的工作。detail 列出分身、佇列和工作，minutes 看指定成員或短代號最近的步驟。指定 who 或 mine 後可用 until 等候，也可在背景跑 `agent-watch wait <名字> --until done,stuck`，完成、卡住或離線時會叫醒你。context[:PCT] 等脈絡用量達門檻（預設 80%），compacted 等下一次壓縮，refused 等模型拒絕回覆。stuck 也包含模型拒絕。只等離線用 offline[:秒]（預設 90 秒沒回報）。shell 指令 agent-watch 用法同這個工具，加 --json 給程式讀。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    who: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }], description: '成員代號、顯示名稱或暱稱，可一次指定多位' },
    member: { type: 'string', description: 'who 的單一名稱別名' }, mine: { type: 'boolean' }, detail: { type: 'boolean' },
    until: { type: 'string', description: '等候條件，可用逗號並列' }, timeout: { type: 'string', description: '等候長度，例如 20m' },
    target: { type: 'string', description: '搭配 minutes，填 main、原始 ID、大師#2 或 #2' }, minutes: { type: 'integer', minimum: 1, maximum: MAX_MINUTES },
    since: { type: 'string', description: '一位成員的狀態變化，填 ISO 時間或 2h' }, only: { enum: ['problems'] },
    changed: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, default: 40 }, format: { enum: ['text','json'] },
  } },
}

type Answer = { status: number; json: any } | null
export type WatchTransport = (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs?: number, cancel?: AbortSignal) => Promise<Answer>
type Deps = { agent: string; request?: WatchTransport; children: () => ChildrenView | null; transcript: (target: string) => string | null;
  sentRoutes?: (names?: string[]) => Promise<string[]>
  kept?: () => AgentActivity[];
  localStatus: () => unknown; registry?: () => Record<string, { reports_to?: string }>; stateDir?: string; now?: () => number }
const payload = (r: Answer) => r?.json?.data ?? r?.json
export class WatchError extends Error { constructor(message: string, readonly status = 400) { super(message) } }
const forbidden = (who: string) => '你沒有權限查看 ' + who + ' 的明細。'
const namesOf = (r: WatchRequest): string[] => r.who === undefined ? r.member ? [r.member] : [] : Array.isArray(r.who) ? r.who : [r.who]
const validName = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 120 && !/[,#\/\\\x00-\x1f\x7f]/.test(v)
const qualified = (target?: string) => target && /^(.*?)#([1-9]\d*)$/u.exec(target)
function sinceTime(s: unknown, now: number): string {
  if (isObservationTime(s)) return s
  const m = typeof s === 'string' && /^(\d+)([smhd])$/.exec(s)
  if (m) {
    const ms = now - Number(m[1]) * ({ s: 1000, m: 60_000, h: 3600_000, d: 86400_000 }[m[2]!] ?? 0)
    if (Number.isFinite(new Date(ms).getTime())) return new Date(ms).toISOString()
  }
  throw new WatchError('since 請填含時區的 ISO 時間或 2h。')
}
export function parseWatch(args: Record<string, unknown>, now: number): WatchRequest {
  if ('until' in args || 'timeout' in args) throw new WatchError('等候條件請用 watch wait。')
  for (const key of Object.keys(args)) if (!Object.hasOwn(WATCH_TOOL.inputSchema.properties,key)) throw new WatchError(JSON.stringify(key) + ' 不是參數。')
  const r = { ...args } as WatchRequest
  if (r.member !== undefined && (!validName(r.member) || r.who !== undefined)) throw new WatchError('member 請填一個名字，與 who 擇一使用。')
  if ((r.who !== undefined && !namesOf(r).length) || !namesOf(r).every(validName)) throw new WatchError('who 請填一個名字或名字陣列。')
  for (const key of ['mine','detail','changed'] as const) if (r[key] !== undefined && typeof r[key] !== 'boolean') throw new WatchError(key + ' 請填布林值。')
  if (r.limit !== undefined && (!Number.isSafeInteger(r.limit) || r.limit < 1)) throw new WatchError('limit 請填正整數。')
  if (r.minutes !== undefined && (!Number.isSafeInteger(r.minutes) || r.minutes < 1)) throw new WatchError('minutes 請填 1 到 30 的整數。')
  if (r.minutes) r.minutes = Math.min(MAX_MINUTES,r.minutes)
  if (r.format !== undefined && !['text','json'].includes(r.format)) throw new WatchError('format 請填 text 或 json。')
  if (r.only !== undefined && r.only !== 'problems') throw new WatchError('only 請填 problems。')
  if (r.who !== undefined || r.member !== undefined) r.who = [...new Set(namesOf(r).map(s => s.trim()))]
  if (r.target !== undefined) {
    const h = typeof r.target === 'string' && qualified(r.target)
    if (!r.minutes || !idOK(r.target) && !(h && (!h[1] || validName(h[1])))) throw new WatchError('target 需搭配 minutes，請填原始 ID 或短代號。')
    if (h && !namesOf(r).length && h[1]) r.who = [h[1]]
    if (h && !h[1] && namesOf(r).length !== 1 && !r.mine) throw new WatchError('# 代號需指定一位成員。')
  }
  if (r.since !== undefined) {
    r.since = sinceTime(r.since,now)
    if (namesOf(r).length > 1) throw new WatchError('since 一次看一位成員。')
  }
  return r
}

type Roster = Map<string,string[]>
function rosterOf(rows: any[], names: any, self: string): Roster {
  const roster: Roster = new Map([[self,[]]])
  for (const row of rows) {
    const id = memberId(row)
    if (idOK(id)) roster.set(id,[row.display_name, ...(Array.isArray(row.nicknames) ? row.nicknames : [])].filter(validName))
  }
  for (const [id,aliases] of Object.entries(names ?? {})) if (idOK(id) && Array.isArray(aliases)) roster.set(id,aliases.filter(validName))
  // the organisation chart's names (三明治大師 → sandwich-master): an id Onsen did not list is still resolved, and asked for by its id
  for (const [id,aliases] of orgNames()) if (idOK(id)) roster.set(id,[...new Set([...(roster.get(id) ?? []), ...aliases.filter(validName)])])
  return roster
}
function resolve(asked: string, roster: Roster): { id?: string; close: string[] } {
  if (roster.has(asked)) return { id: asked, close: [] }
  const lower = asked.toLowerCase(), entries = [...roster]
  const match = (test: (name: string) => boolean) => entries.filter(([id,aliases]) => [id,...aliases].some(test)).map(([id]) => id)
  // exact, then without case, then a prefix, then a part of the name (「大師」): one member → that one; several → they are listed, never guessed
  for (const test of [(n: string) => n === asked, (n: string) => n.toLowerCase() === lower, (n: string) => n.toLowerCase().startsWith(lower),
    (n: string) => n.toLowerCase().includes(lower)]) {
    const ids = match(test)
    if (ids.length) return ids.length === 1 ? { id: ids[0], close: [] } : { close: ids.slice(0,8) }
  }
  // nothing resembles it: say so, instead of listing members that have nothing to do with the name
  return { close: match(n => n[0]?.toLowerCase() === lower[0]).slice(0,5) }
}
/** #1, #2…: a row keeps its code for as long as it is being listed, and an hour after it was last seen. A call that shows only some of a
 *  member's rows (a peer's view, mine, a wait's poll) must not renumber the rest: in the first real run the same two rows went from #2 #3
 *  to #7 #8 between two commands, and `--target '#2'` would have pointed at nothing. A code is never given to another row. */
class Handles {
  private members = new Map<string, { next: number; ids: Map<string,{ n: number; seen: number }> }>()
  assign(member: string, rows: WatchRow[], now = Date.now()) {
    let h = this.members.get(member)
    if (!h) this.members.set(member,h = { next: 1, ids: new Map() })
    for (const row of rows) if (row.id) {
      const known = h.ids.get(row.id) ?? { n: h.next++, seen: now }
      known.seen = now
      h.ids.set(row.id,known)
      row.handle = '#' + known.n
    }
    for (const [id,known] of h.ids) if (now - known.seen > 3600_000) h.ids.delete(id)
    while (h.ids.size > 500) h.ids.delete(h.ids.keys().next().value!)
  }
}
class Cursors {
  private callers = new Map<string,Map<string,string>>()
  private file?: string
  constructor(dir?: string) {
    if (!dir) return
    this.file = join(dir,'watch-cursor.json')
    try {
      const saved = JSON.parse(readFileSync(this.file,'utf8'))
      for (const [caller,rows] of Object.entries(saved)) if (rows && typeof rows === 'object') this.callers.set(caller,new Map(Object.entries(rows)))
    } catch { /* a new reader has no previous look */ }
  }
  compare(caller: string, rows: [string,unknown][]) {
    const previous = this.callers.get(caller), hashes = new Map<string,string>()
    for (const [id,data] of rows) {
      const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex')
      if (hash !== previous?.get(id)) hashes.set(id,hash)
    }
    return {
      changed: new Set(hashes.keys()),
      // A caller who hit --limit has not yet seen the members beyond that page.
      save: (visible: Set<string>) => {
        const updates = [...hashes].filter(([id]) => visible.has(id))
        if (!updates.length) return
        const next = new Map(previous)
        for (const [id,hash] of updates) next.set(id,hash)
        const callers = new Map(this.callers).set(caller,next)
        if (this.file) writeJsonAtomic(this.file,Object.fromEntries([...callers].map(([key,c]) => [key,Object.fromEntries(c)])))
        this.callers = callers
      },
    }
  }
}
const rowStates = (rows: WatchRow[]) => rows.map(r => [r.id,r.state]).sort(([a],[b]) => (a ?? '').localeCompare(b ?? ''))
function maskSteps(s: Steps): Steps {
  const steps: Step[] = []
  for (const r of s.steps.slice(-60)) {
    if (!r || !isObservationTime(r.at)) continue
    if (r.kind === 'tool') steps.push({ at: r.at, kind: r.kind, tool: clean(r.tool,120) ?? '', what: clean(r.what,120),
      ms: typeof r.ms === 'number' && r.ms >= 0 ? r.ms : null, ok: typeof r.ok === 'boolean' ? r.ok : null })
    else if (r.kind === 'thinking') steps.push({ at: r.at, kind: r.kind })
    else if (['text','prompt','error'].includes(r.kind)) steps.push({ at: r.at, kind: r.kind, text: clean(r.text) ?? '' })
  }
  return { target: clean(s.target,128) ?? 'main', from: isObservationTime(s.from) ? s.from : '', to: isObservationTime(s.to) ? s.to : '', steps, truncated: !!s.truncated }
}

export class Watch {
  private desk?: { names: string[]; at: number }
  private handles = new Handles()
  private cursors: Cursors
  private peeks = new Map<string, { at: number; opened: Promise<Answer> }>()
  constructor(readonly d: Deps) { this.cursors = new Cursors(d.stateDir) }
  now() { return (this.d.now ?? Date.now)() }
  private get(path: string, signal?: AbortSignal) { return this.d.request?.('GET',path,undefined,5000,signal) ?? Promise.resolve(null) }
  private own(now: number): WatchMember {
    const self = this.d.agent
    const m = memberView({ reported_at: new Date(now).toISOString(), ...this.d.localStatus() as object, agent: self },
      now, quotaTextAllowed(self), false, undefined, this.d.registry?.()?.[self]?.reports_to)
    const children = this.d.children()
    if (children) {
      m.rows = children.children.map(r => watchRow(r,m.id,now))
      m.shells_scanning = !!children.shells_scanning
      m.shells_history_limited = !!children.shells_history_limited
      // The child list can contain only jobs or shells even when the transcript
      // is missing. Keep the screen count (or unknown) in that case.
      if (!m.agents_reason) m.running = children.running
    }
    if (this.d.kept) m.rows = [...m.rows.filter(r => !isKeptRow(r)), ...this.d.kept().map(r => watchRow(r, self, now))]
    return m
  }
  localMember() {
    const m = this.own(this.now())
    this.handles.assign(m.id,m.rows,this.now())
    return m
  }
  async sessionLine(): Promise<string> {
    if (!this.desk || this.now() - this.desk.at >= 60_000) {
      try { await this.snapshot({}) } catch { this.desk = { names: [], at: this.now() } }
    }
    const names = this.desk?.names ?? []
    return names.length ? '你有 ' + names.length + ' 位下屬（' + names.join('、') + '）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)，回看跟 Joey 講過的話用 chat_history。不用翻他們的紀錄檔或進度檔。' + DEFERRED
      : '你派出去的子 agent 和分身在做什麼：watch()；回看跟 Joey 講過的話：chat_history。' + DEFERRED
  }
  ownSteps(target: string, minutes: number): Steps | null {
    if (!idOK(target)) return null
    const path = this.d.transcript(target)
    return path ? recentSteps(path,minutes,this.now(),target) : null
  }

  /** A legacy public member card contains more than peers may see under v1.1.
   * Use /status's per-member permission before taking private fields from that card. */
  private async legacy(r: WatchRequest, asked: string[], signal?: AbortSignal) {
    const area = await this.get('/status?agent=*',signal)
    if (area && ![200,403].includes(area.status) && !(r.mine && [400,404].includes(area.status))) throw new WatchError('無法取得區域成員。',503)
    const areaRows: any[] = area?.status === 200 ? payload(area)?.agents ?? [] : []
    // the member list is paged (50 a page): a name on a later page was not found, and its member read as 「狀態未明」
    const publicRows: any[] = []
    if (asked.length || r.mine) for (let cursor = '', pages = 0; pages < 10; pages++) {
      const cards = await this.get('/v1/members?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),signal)
      if (cards?.status !== 200) break
      const page = payload(cards)
      if (Array.isArray(page?.items)) publicRows.push(...page.items)
      if (typeof page?.next_cursor !== 'string' || !page.next_cursor || page.next_cursor === cursor) break
      cursor = page.next_cursor
    }
    const roster = rosterOf([...areaRows,...publicRows],null,this.d.agent)
    const unknown: UnknownName[] = []
    const ids = new Set<string>()
    for (const name of asked) {
      const found = resolve(name,roster)
      if (found.id) ids.add(found.id)
      else unknown.push({ asked: name, close: found.close })
    }
    if (!asked.length && !r.mine) for (const row of areaRows) ids.add(memberId(row))
    if (r.mine) for (const card of [...areaRows, ...publicRows]) {
      if (memberView(card, this.now(), false, true, this.d.agent).rows.length) ids.add(memberId(card))
    }
    if (!ids.size && !asked.length && !r.mine) ids.add(this.d.agent)
    const registry = this.d.registry?.()
    const members = await Promise.all([...ids].filter(idOK).map(async id => {
      let raw = areaRows.find(row => memberId(row) === id)
      const hist = r.since ? '&history=2000&since=' + encodeURIComponent(r.since) : ''
      const status = !raw || hist ? await this.get('/status?agent=' + encodeURIComponent(id) + hist,signal) : null
      raw = payload(status)?.agents?.find((row: any) => memberId(row) === id) ?? raw
      const full = id === this.d.agent || !!raw && status?.status !== 403
      let card = publicRows.find(row => memberId(row) === id)
      const detail = (r.detail || r.mine || r.target || r.changed || !raw) && full ? await this.get('/v1/members/' + encodeURIComponent(id),signal) : null
      // a named member the list did not carry (the organisation chart knew the name): its own card, read as a peer reads it
      if (!card && !raw && !detail) { const one = await this.get('/v1/members/' + encodeURIComponent(id),signal); if (one?.status === 200) card = payload(one) }
      const view = detail?.status === 200 ? payload(detail) : card
      if (!raw && !view && id === this.d.agent) return this.own(this.now())
      const m = memberView({ ...view, ...raw, agent: id, status: { ...raw, ...view?.status }, history: raw?.history },
        this.now(),quotaTextAllowed(this.d.agent),!full || detail?.status === 403,r.mine ? this.d.agent : undefined,registry?.[id]?.reports_to)
      if (r.since && Array.isArray(raw?.history)) {
        m.history.sort((a,b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''))
        m.history = m.history.filter((h,i,rows) => !i || h.state !== rows[i-1]!.state || h.verdict !== rows[i-1]!.verdict)
      }
      if (r.since && !Array.isArray(raw?.history)) m.note = m.reduced ? forbidden(id) : '無法取得狀態歷史。'
      return m
    }))
    return { members, roster, unknown }
  }

  async snapshot(r: WatchRequest, signal?: AbortSignal): Promise<Snapshot & { roster: Roster; upstream: boolean }> {
    const asked = namesOf(r), self = this.d.agent, now = this.now()
    if (!asked.length && !r.mine && (r.minutes || r.since)) asked.push(self)
    const q = new URLSearchParams()
    if (asked.length) q.set('who',asked.join(','))
    if (r.since) q.set('since',r.since)
    if (r.mine) q.set('mine','1')
    let members: WatchMember[] = [], unknown: UnknownName[] = [], roster = rosterOf([],null,self)
    const selfOnly = !r.since && !r.mine && asked.length === 1 && asked[0] === self
    let upstream = false
    if (!selfOnly) {
      let result: Answer
      try { result = await this.get('/v1/watch' + (q.size ? '?' + q : ''),signal) } catch { result = null }
      const legacyWatch = result?.status === 404 || !!r.mine && result?.status === 400
      upstream = result?.status === 200 || legacyWatch
      if (legacyWatch) {
        const legacy = await this.legacy(r,asked,signal)
        members = legacy.members
        unknown = legacy.unknown
        roster = legacy.roster
      } else if (result?.status === 200 && Array.isArray(payload(result)?.members)) {
        const data = payload(result), rows = data.members
        roster = rosterOf(rows,data.names,self)
        unknown = (Array.isArray(data.unknown) ? data.unknown : []).filter((u: any) => validName(u?.asked)).map((u: any) => ({
          asked: u.asked, close: Array.isArray(u.close) ? u.close.filter(validName) : [] }))
        const ids = new Set<string>()
        for (const name of asked) {
          if (unknown.some(u => u.asked === name)) continue
          const found = resolve(name,roster)
          if (found.id) ids.add(found.id)
          else unknown.push({ asked: name, close: found.close })
        }
        const registry = this.d.registry?.()
        members = rows.filter((row: any) => idOK(memberId(row)))
          .map((row: any) => memberView({ ...row, display_name: row.display_name ?? roster.get(memberId(row))?.[0],
            history: row.history ?? (asked.length === 1 ? data.history : undefined) },now,quotaTextAllowed(self),
            // Fleet-core projects peers without an access flag. Full watch cards always carry sessions.
            Object.hasOwn(row,'reported_s_ago') && !Array.isArray(row.sessions) && row.full !== true,r.mine ? self : undefined,registry?.[memberId(row)]?.reports_to))
          .filter((m: WatchMember) => ids.has(m.id) || (!asked.length && !r.mine) || (r.mine && m.rows.some(row => row.for === self)))
        if (ids.has(self) && !members.some(m => m.id === self)) members.push(this.own(now))
      } else if (asked.some(n => n !== self) || result && result.status !== 200) {
        throw new WatchError(result?.status === 403 ? '你沒有權限查看這次的現況。' : '無法向 Onsen 取得現況。',result?.status === 403 ? 403 : 503)
      }
    }
    if (!members.length && !unknown.length && (!asked.length || asked.includes(self))) members.push(this.own(now))
    if (r.since && !upstream) for (const m of members) m.note = '無法取得狀態歷史。'
    if (!asked.length && !r.mine) this.desk = { names: members.map(m => m.id).filter(id => id !== self), at: now }
    for (const m of members) {
      if (m.id === self) {
        const own = this.own(now)
        m.rows = own.rows
        if (own.sessions.length) { m.sessions = own.sessions; m.work = own.work }
        m.shells_scanning = own.shells_scanning; m.shells_history_limited = own.shells_history_limited
        if (own.running !== null || own.agents_reason) m.running = own.running
        m.agents_reason = own.agents_reason
        m.screen_reason = own.screen_reason
      }
      this.handles.assign(m.id,m.rows,this.now())
    }
    const mine: WatchRow[] = []
    let mineCoverage: Snapshot['mineCoverage']
    if (r.mine) {
      const own = members.find(m => m.id === self) ?? this.localMember()
      mineCoverage = { shells_scanning: own.shells_scanning, shells_history_limited: own.shells_history_limited }
      mine.push(...own.rows.filter(row => !row.for || row.for === self))
      for (const m of members) if (m.id !== self) mine.push(...m.rows.filter(row => row.for === self))
    }
    return { members: members.sort(compareMembers), mine, mineCoverage, unknown, roster, upstream }
  }

  async reply(args: Record<string,unknown>, caller = 'cli') {
    const now = this.now(), r = parseWatch(args,now), s = await this.snapshot(r)
    const handle = qualified(r.target)
    const owner = handle && handle[1] ? resolve(handle[1],s.roster).id : undefined
    const readSteps = async (id: string, target: string) => id === this.d.agent
      ? this.ownSteps(target,r.minutes!) ?? '找不到自己的 ' + target + ' 紀錄。' : this.peek(id,target,r.minutes!)
    if (r.mine && r.minutes) {
      const askedOwner = namesOf(r)[0]
      const mineOwner = handle && handle[1] ? owner : askedOwner ? resolve(askedOwner,s.roster).id : this.d.agent
      const rows = s.mine.filter(row => handle ? row.member === mineOwner && row.handle === '#' + handle[2] : row.id === r.target)
      if (rows.length !== 1 || !rows[0]?.id) throw new WatchError('mine 搭配 minutes 請指定一個自己交辦的工作代號。')
      const row = rows[0], result = await readSteps(row.member,row.id!)
      if (typeof result === 'string') row.note = result
      else row.steps = result
      s.mine = [row]
    } else if (r.minutes) {
      if (r.target && !owner && s.members.length > 1) throw new WatchError('target 請指定一位成員或使用「名字#代號」。')
      await Promise.all(s.members.filter(m => !owner || m.id === owner).map(async m => {
        let target = r.target ?? 'main'
        if (m.reduced) { m.note = forbidden(m.id); return }
        if (handle) {
          const row = m.rows.find(row => row.handle === '#' + handle[2])
          if (handle[1] && m.id !== owner || !row?.id) { m.note = '找不到 ' + m.name + ' 的短代號 ' + target + '。'; return }
          target = row.id
        }
        const result = await readSteps(m.id,target)
        if (typeof result === 'string') m.note = result
        else m.steps = result
      }))
    }
    let unchanged: number | null = null
    const owners = [...new Set(s.mine.map(row => row.member))]
    const cursor = this.cursors.compare(caller,r.mine ? owners.map(id => ['mine/' + id,rowStates(s.mine.filter(row => row.member === id))])
      : s.members.map(m => [m.id,[m.verdict?.kind ?? null,m.state,rowStates(m.rows),m.queue.pending]]))
    if (r.mine) {
      if (r.changed) { unchanged = owners.length - cursor.changed.size; s.mine = s.mine.filter(row => cursor.changed.has('mine/' + row.member)) }
      if (r.only) {
        const problemIds = new Set(s.members.filter(problem).map(m => m.id))
        if (!s.members.some(m => m.id === this.d.agent) && problem(this.localMember())) problemIds.add(this.d.agent)
        s.mine = s.mine.filter(row => problemIds.has(row.member))
      }
      s.members = []
    } else {
      if (r.changed) { unchanged = s.members.length - cursor.changed.size; s.members = s.members.filter(m => cursor.changed.has(m.id)) }
      if (r.only) s.members = s.members.filter(problem)
    }
    const out = renderWatch(s,{ now, detail: !!r.detail, mine: !!r.mine, unchanged, since: r.since, limit: r.limit ?? 40 })
    cursor.save(new Set(r.mine ? out.json.mine.map(row => 'mine/' + row.member) : out.json.members.map(m => m.id)))
    if (this.d.sentRoutes && !r.minutes && !r.changed && !r.only && !r.since) {
      const names = namesOf(r).length ? namesOf(r).map(n => resolve(n, s.roster).id ?? n) : undefined
      const deliveries = await this.d.sentRoutes(names)
      if (deliveries.length) return { code: s.unknown.length ? 3 : 0, json: { ...out.json, deliveries },
        text: [out.text, '最近寄出的訊息', ...deliveries].join('\n') }
    }
    return { ...out, code: s.unknown.length ? 3 : 0 }
  }
  async call(args: Record<string,unknown>, caller = 'cli', signal?: AbortSignal): Promise<string> {
    try {
      if ('until' in args || 'timeout' in args) {
        const { until, timeout, ...scope } = args
        if (typeof until !== 'string' || timeout !== undefined && typeof timeout !== 'string') throw new WatchError('等候請填 until 和選用的 timeout。')
        if (Object.keys(scope).some(k => !['who','member','mine'].includes(k))) throw new WatchError('等候請指定成員或 mine。')
        const { waitForWatch, timeoutSeconds } = await import('./watch-wait.ts')
        return (await waitForWatch(this, scope, until, timeoutSeconds(typeof timeout === 'string' ? timeout : null), signal)).text
      }
      const out = await this.reply(args,caller)
      return args.format === 'json' ? JSON.stringify(out.json) : out.text
    }
    catch (err) { return err instanceof WatchError ? err.message : '暫時讀不到這次 watch 的紀錄。' }
  }
  private async peek(who: string, target: string, minutes: number): Promise<Steps | string> {
    const request = this.d.request
    if (!request) return '這個常駐程式沒有接上 Onsen。'
    const now = this.now(), key = JSON.stringify([who,target,minutes])
    for (const [k,entry] of this.peeks) if (now - entry.at > 12 * 60_000) this.peeks.delete(k)
    let entry = this.peeks.get(key)
    if (!entry) {
      entry = { at: now, opened: request('POST','/v1/members/' + encodeURIComponent(who) + '/peek',{ target, minutes },5000) }
      this.peeks.set(key,entry)
    }
    let keep = false
    try {
      const posted = await entry.opened
      if (posted?.status === 403) return forbidden(who)
      const error = posted?.json?.error
      if (posted?.status === 409 && (error?.code ?? error) === 'peek_unavailable') return '對方的常駐程式太舊／不在線，看不了最近幾分鐘'
      const id = payload(posted)?.id
      if (!posted || posted.status < 200 || posted.status >= 300 || !peekId(id)) return '無法向 ' + who + ' 取得步驟。'
      keep = true
      const r = await request('GET','/v1/peek/' + encodeURIComponent(id) + '?wait=25',undefined,26_000), answer = payload(r)
      if (r?.status === 200 && answer?.state === 'pending') return who + ' 的常駐程式仍未回覆，已等待 25 秒。用相同參數可再查看。'
      keep = false
      if (r?.status === 403) return forbidden(who)
      if (r?.status === 410 || answer?.state === 'expired') return who + ' 的常駐程式沒有回應（版本太舊或不在線）。'
      if (r?.status === 200 && answer?.state === 'done' && Array.isArray(answer.steps?.steps)) return maskSteps(answer.steps)
      return '無法取得 ' + who + ' 的步驟。'
    } finally { if (!keep && this.peeks.get(key) === entry) this.peeks.delete(key) }
  }
}
function peekId(id: unknown): id is string | number {
  return typeof id === 'number' ? Number.isSafeInteger(id) && id >= 0 : idOK(id)
}

export class PeekResponder {
  private active = new Set<string>()
  private answered = new Map<string, number>()
  constructor(private own: (target: string, minutes: number) => Steps | null, private put: WatchTransport) {}
  async answer(requests: unknown): Promise<void> {
    if (!Array.isArray(requests)) return
    const now = Date.now()
    for (const [id, until] of this.answered) if (until <= now) this.answered.delete(id)
    for (const r of requests) {
      if (!peekId(r?.id) || !idOK(r.target) || !Number.isFinite(r.minutes) || r.minutes <= 0) continue
      const id = String(r.id)
      if (this.active.has(id) || this.answered.has(id)) continue
      this.active.add(id)
      try {
        const steps = this.own(r.target, Math.min(r.minutes, MAX_MINUTES))
        if (!steps) continue
        const result = await this.put('PUT', '/v1/peek/' + encodeURIComponent(id), { steps }, 5_000)
        if (result && result.status >= 200 && result.status < 300) this.answered.set(id, now + 120_000)
      } catch { /* a request still open on the next observation can be retried */ }
      finally { this.active.delete(id) }
    }
  }
}
