import { clipped } from './children-transcript.ts'
import type { ChildrenView } from './children-view.ts'
import { redact } from './duty-officer.ts'
import { quotaTextAllowed } from './fleet-config.ts'
import { hhmmTaipei } from './usage-wall.ts'
import { MAX_MINUTES, recentSteps, type Steps } from './watch-steps.ts'
import { watchSettings, type VerdictKind } from './watch-verdict.ts'

export const WATCH_TOOL = {
  name: 'watch',
  description: '看現況。不帶參數看你這一區每位成員一行，要先看的排最前，也列出你自己的子 agent 和分身。member 看那位成員的子 agent 和佇列。加 minutes 看最近幾分鐘的步驟，被看的那一隻不花回合。想知道別隻在做什麼、卡在哪裡，用這個就能看。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    member: { type: 'string', description: '成員名稱' },
    target: { type: 'string', description: '搭配 minutes，填 main、車道 ID 或子 agent ID' },
    minutes: { type: 'number', exclusiveMinimum: 0, description: '最近幾分鐘，最多 30 分鐘' },
  } },
}

type Answer = { status: number; json: any } | null
type Request = (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs?: number) => Promise<Answer>
type Deps = { agent: string; request?: Request; children: () => ChildrenView | null; transcript: (target: string) => string | null;
  localStatus: () => unknown; now?: () => number }
const verdictNames: Record<VerdictKind, string> = { working: '工作中', idle: '閒置', sleep_wait: '睡眠或反覆輪詢', waiting_on_done: '仍在等已結束的子 agent',
  idle_with_work: '閒置但有待辦', menu_wait: '等待選單', tool_hung: '工具逾時', error_loop: '反覆出錯', children_quiet: '子 agent 全部靜默', walled: '額度受限' }
const stateNames: Record<string, string> = { busy: '工作中', running: '執行中', finished: '已完成', ended: '已結束', stopped: '已停止',
  idle: '閒置', waiting: '等待中', paused: '暫停', stuck: '停滯', walled: '額度受限', offline: '離線', online: '在線', starting: '啟動中', unknown: '狀態未明' }
const clean = (value: unknown, limit = 200) => typeof value === 'string' ? clipped(redact(value), limit) ?? '' : ''
const time = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? hhmmTaipei(Date.parse(v)) : '—'
const age = (v: unknown, now: number) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Math.max(0, Math.floor((now - Date.parse(v)) / 1000)) : null
const duration = (sec: number) => sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分`
const count = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 ? String(value) : '—'
const idOK = (v: unknown): v is string => typeof v === 'string' && /^[\w-][\w.:-]{0,127}$/.test(v)
const payload = (r: Answer) => r?.json?.data ?? r?.json
const forbidden = (member: string) => `你沒有權限查看 ${member} 的現況。`
const expired = (member: string) => `${member} 的常駐程式沒有回應（版本太舊或不在線）。`

// Legacy /status rows use state/detail. The v1 member envelope has data.status and observation fields.
function memberView(row: any) {
  const status = row?.status && typeof row.status === 'object' ? row.status : row ?? {}
  const detail = status.detail ?? {}, observation = status.observation ?? status
  const state = status.state ?? (observation.presence === 'offline' ? 'offline' : observation.rollup?.activity ?? observation.sessions?.find((s: any) => s?.kind === 'main')?.activity) ?? 'unknown'
  const verdict = row?.verdict ?? status.verdict ?? observation.verdict ?? detail.verdict
  return { name: clean(row?.agent ?? row?.name, 120), state, verdict, since: verdict?.since ?? status.since ?? observation.sessions?.find((s: any) => s?.kind === 'main')?.activity_since,
    bg: observation.background ?? detail.background ?? {}, queue: observation.queue ?? detail.queue ?? { pending: detail.queued_joey },
    sessions: Array.isArray(observation.sessions) ? observation.sessions : [] }
}
type Member = ReturnType<typeof memberView>
const label = (s: string) => stateNames[s] ?? (clean(s) || '狀態未明')
const verdictLabel = (m: Member) => m.verdict ? verdictNames[m.verdict.kind as VerdictKind] ?? label(m.state) : label(m.state) + '（沒有判定）'
function priority(m: Member): number {
  return m.verdict?.kind === 'walled' || m.state === 'walled' && !m.verdict ? 2 : m.verdict?.level === 2 ? 0 : 1
}
function childQuiet(row: any, now: number) {
  return typeof row.quiet_s === 'number' && Number.isFinite(row.quiet_s) ? Math.max(0, Math.floor(row.quiet_s)) : age(row.last_activity_at ?? row.started_at, now)
}
function quietMark(row: any, now: number) {
  const s = childQuiet(row, now), limits = watchSettings()
  return row.state !== 'running' || s === null ? '' : s > limits.quietRed ? '🔴' : s > limits.quietWarn ? '🟡' : ''
}
/** A limit's reason and end time are Joey's to hand out (QUOTA_TEXT_AGENTS): any other reader sees only that the member is limited. */
function areaLine(m: Member, now: number, withState = false, quotaText = false) {
  const elapsed = age(m.since, now), oldest = age(m.queue.oldest_at, now)
  const rows = Array.isArray(m.bg.agent_details) ? m.bg.agent_details : []
  const problems = rows.filter((r: any) => r && (quietMark(r, now) === '🔴' || r.state === 'stuck' || r.state === 'stopped')).length
  const running = m.bg.agents ?? (rows.length ? rows.filter((r: any) => r?.state === 'running').length : null)
  return [`${['🔴','·','ℹ'][priority(m)]} ${m.name}　${withState && m.verdict ? label(m.state) + '／' : ''}${verdictLabel(m)}`, elapsed === null ? '' : `${time(m.since)} 起（${duration(elapsed)}）`,
    m.verdict?.kind === 'walled' && !quotaText ? '' : clean(m.verdict?.evidence, 160), `子 agent ${count(running)} 執行／${running == null && !rows.length ? '—' : problems} 異常`,
    `佇列 ${count(m.queue.pending)}${oldest !== null ? `（最早 ${duration(oldest)}前）` : ''}`].filter(Boolean).join('　')
}
function childLine(c: any, now: number) {
  const step = c.doing ?? c.last_tool, s = childQuiet(c, now)
  const doing = step?.tool ?? step?.name ?? (step?.kind === 'thinking' ? '思考中' : step?.kind === 'writing' ? '撰寫中' : '')
  const result = typeof c.result === 'string' ? c.result : c.last_text
  return [clean(c.title ?? c.description, 200) || clean(c.id) || '子 agent',
    c.id && (c.title || c.description) ? `[${clean(c.id, 128)}]` : '', label(c.state ?? 'unknown'), clean(c.kind), c.parent ? `上層 ${clean(c.parent)}` : '',
    clean(c.model), `${time(c.started_at)} 開始`, [clean(doing), clean(step?.what ?? c.what, 120)].filter(Boolean).join(' '),
    s === null ? '' : `${quietMark(c, now)}靜默 ${s} 秒`, result ? `結果 ${clean(result)}` : ''].filter(Boolean).join('　')
}
function detail(m: Member, now: number, quotaText = false): string {
  const lines = [areaLine(m, now, true, quotaText)]
  const rows = Array.isArray(m.bg.agent_details) ? m.bg.agent_details.filter(Boolean) : []
  for (const row of rows) lines.push(childLine(row, now))
  for (const lane of m.sessions) if (lane?.kind === 'lane' && !rows.some((r: any) => r.id === lane.id))
    lines.push(childLine({ ...lane, state: lane.activity, started_at: lane.turn?.started_at ?? lane.activity_since }, now))
  for (const item of (Array.isArray(m.queue.items) ? [...m.queue.items] : []).sort((a,b) => Date.parse(a.at) - Date.parse(b.at)).slice(0,5)) {
    lines.push([`排隊 ${time(item.at)}`, clean(item.from), clean(item.kind), clean(item.preview, 80)].filter(Boolean).join('　'))
  }
  return lines.join('\n')
}
export function stepsText(member: string, value: Steps): string {
  const lines = [`${member}／${clean(value.target, 128)}　${time(value.from)}–${time(value.to)}（UTC+8）`]
  for (const s of value.steps.slice(-60)) {
    let line: string
    switch (s.kind) {
      case 'tool':
        line = [clean(s.tool, 120), clean(s.what, 120), s.ms === null ? '執行中' : `${s.ok ? '成功' : '失敗'} ${Math.max(0, s.ms) / 1000} 秒`].filter(Boolean).join('　'); break
      case 'prompt': line = `開始回合　${clean(s.text, 64)}`; break
      case 'thinking': line = '思考中'; break
      case 'error': line = `API 錯誤　${clean(s.text)}`; break
      case 'text': line = clean(s.text); break
      default: continue
    }
    lines.push(`${time(s.at)}　${line}`)
  }
  if (!value.steps.length) lines.push('這段時間沒有步驟。')
  if (value.truncated) lines.push('已達讀取上限，只列最近可見的步驟。')
  return lines.join('\n')
}

export class Watch {
  private desk: { names: string[]; at: number } | null = null
  private loading?: Promise<any[]>
  private peeks = new Map<string, { at: number; opened: Promise<Answer> }>()
  constructor(readonly d: Deps) {}
  private now() { return (this.d.now ?? Date.now)() }

  private async fetchMembers(): Promise<any[]> {
    const get = (who: string) => this.d.request?.('GET', '/status?agent=' + encodeURIComponent(who), undefined, 3_000)
    const r = await get('*')
    const list = r?.status === 200 && payload(r)?.agents
    if (Array.isArray(list) && list.length) return list
    // Ordinary members can be forbidden the wildcard while retaining their own status.
    if (r?.status === 403 || Array.isArray(list)) {
      const own = await get(this.d.agent)
      if (own?.status === 200 && Array.isArray(payload(own)?.agents)) return payload(own).agents.filter((a: any) => a?.agent === this.d.agent)
    }
    throw Error('無法取得成員清單')
  }

  private members(): Promise<any[]> {
    if (!this.loading) this.loading = this.fetchMembers().then(rows => {
      this.desk = { names: [...new Set(rows.map(r => r?.agent ?? r?.name).filter((n): n is string => idOK(n) && n !== this.d.agent))], at: this.now() }
      return rows
    }).catch(err => { this.desk = { names: [], at: this.now() }; throw err }).finally(() => { this.loading = undefined })
    return this.loading
  }

  async sessionLine(): Promise<string> {
    if (!this.desk || this.now() - this.desk.at >= 60_000) {
      try { await this.members() } catch {}
    }
    const names = this.desk?.names ?? []
    return names.length ? `你有 ${names.length} 位下屬（${names.join('、')}）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)。不用翻他們的紀錄檔或進度檔。`
      : '你派出去的子 agent 和分身在做什麼：watch()。'
  }

  ownSteps(target: string, minutes: number): Steps | null {
    if (!idOK(target)) return null
    const path = this.d.transcript(target)
    return path ? recentSteps(path, minutes, this.now(), target) : null
  }
  private async area(): Promise<string> {
    const now = this.now(), lines: string[] = []
    let rows: any[] = []
    try { rows = await this.members() } catch { lines.push('區域清單暫時無法取得。') }
    if (!rows.length) rows = [{ agent: this.d.agent, ...this.d.localStatus() as object }]
    const members = rows.map(memberView).filter(m => m.name).sort((a, b) => priority(a) - priority(b)
      || (age(b.since, now) ?? -1) - (age(a.since, now) ?? -1) || a.name.localeCompare(b.name))
    lines.push(...members.map(m => areaLine(m, now, false, quotaTextAllowed(this.d.agent))))
    const own = this.d.children()
    lines.push(own?.children.length ? '自己的子 agent 和分身' : own ? '自己的子 agent 和分身：無' : '自己的子 agent 和分身：暫無資料')
    for (const c of own?.children ?? []) lines.push(childLine(c, now))
    if (own?.truncated) lines.push('只列最近 60 筆。')
    const who = JSON.stringify(members[0]?.name ?? this.d.agent)
    lines.push(`看明細 watch(member=${who})，看步驟 watch(member=${who}, minutes=3)。`)
    return lines.join('\n')
  }
  async call(args: Record<string, unknown>): Promise<string> {
    const unknown = Object.keys(args).filter(k => !Object.hasOwn(WATCH_TOOL.inputSchema.properties, k))
    if (unknown.length) return `${unknown.map(k => JSON.stringify(k)).join('、')} 不是參數，watch 可用參數為 member、target、minutes。`
    const { member, target = 'main', minutes } = args
    if (member !== undefined && !idOK(member)) return 'member 必須是有效的成員名稱。'
    if (!idOK(target) || args.target !== undefined && minutes === undefined) return 'target 需搭配 minutes，請填 main、車道 ID 或子 agent ID。'
    if (minutes !== undefined && (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0)) return 'minutes 必須是正數。'
    try {
      if (member === undefined) {
        if (minutes === undefined) return await this.area()
        const steps = this.ownSteps(target, minutes as number)
        return steps ? stepsText(this.d.agent, steps) : `找不到自己的 ${target} 紀錄。`
      }
      const who = member as string, path = '/v1/members/' + encodeURIComponent(who)
      const request = this.d.request
      if (!request) return '這個常駐程式沒有接上 Onsen。'
      if (minutes === undefined) {
        const r = await request('GET', path, undefined, 5_000)
        if (r?.status === 403) return forbidden(who)
        if (r?.status !== 200 || !payload(r)) return `無法取得 ${who} 的現況。`
        return detail(memberView({ ...payload(r), name: who }), this.now(), quotaTextAllowed(this.d.agent))
      }
      return await this.peek(who, target, Math.min(minutes as number, MAX_MINUTES), request)
    } catch { return '暫時讀不到這次 watch 的紀錄。' }
  }
  private async peek(who: string, target: string, minutes: number, request: Request): Promise<string> {
    // A long poll is shorter than the request lifetime. Rechecking the same session must
    // collect its original result or expiry, even when two callers start together.
    const now = this.now(), key = JSON.stringify([who, target, minutes])
    for (const [k, entry] of this.peeks) if (now - entry.at > 12 * 60_000) this.peeks.delete(k)
    let entry = this.peeks.get(key)
    if (!entry) {
      entry = { at: now, opened: request('POST', '/v1/members/' + encodeURIComponent(who) + '/peek', { target, minutes }, 5_000) }
      this.peeks.set(key, entry)
    }
    let keep = false
    try {
      const posted = await entry.opened
      if (posted?.status === 403) return forbidden(who)
      const id = payload(posted)?.id
      if (!posted || posted.status < 200 || posted.status >= 300 || !peekId(id)) return `無法向 ${who} 取得步驟。`
      keep = true // a transport timeout can be retried with this same id
      const r = await request('GET', '/v1/peek/' + encodeURIComponent(id) + '?wait=25', undefined, 26_000)
      const answer = payload(r)
      if (r?.status === 200 && answer?.state === 'pending') return `${who} 的常駐程式仍未回覆，已等待 25 秒。用相同參數可再查看。`
      keep = false
      if (r?.status === 403) return forbidden(who)
      if (r?.status === 410 || answer?.state === 'expired') return expired(who)
      if (r?.status === 200 && answer?.state === 'done' && Array.isArray(answer.steps?.steps)) return stepsText(who, answer.steps)
      return `無法取得 ${who} 的步驟。`
    } finally {
      if (!keep && this.peeks.get(key) === entry) this.peeks.delete(key)
    }
  }

}
function peekId(id: unknown): id is string | number {
  return typeof id === 'number' ? Number.isSafeInteger(id) && id >= 0 : idOK(id)
}

export class PeekResponder {
  private active = new Set<string>()
  private answered = new Map<string, number>()
  constructor(private own: (target: string, minutes: number) => Steps | null, private put: Request) {}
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
