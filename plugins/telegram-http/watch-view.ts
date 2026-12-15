import { clipped } from './children-transcript.ts'
import { redact } from './duty-officer.ts'
import { hhmmTaipei } from './usage-wall.ts'
import { watchSettings, type VerdictKind } from './watch-verdict.ts'
import type { Steps } from './watch-steps.ts'
import { countdownStatus, isCountdownJob } from './lanes-countdown.ts'
import { wakeLine } from './lanes-attention.ts'
import { queueRank } from './onsen-queue.ts'

export const clean = (v: unknown, max = 200) => typeof v === 'string' ? clipped(redact(v), max) : null
export const idOK = (v: unknown): v is string => typeof v === 'string' && /^[\w-][\w.:-]{0,127}$/.test(v)
const stamp = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null
export const age = (v: string | null, now: number) => v === null ? null : Math.max(0, Math.floor((now - Date.parse(v)) / 1000))
const time = (v: string | null) => v ? hhmmTaipei(Date.parse(v)) : '—'
const oldestFirst = (a: string | null, b: string | null) => (a ? Date.parse(a) : Infinity) - (b ? Date.parse(b) : Infinity)
// 3 小時 5 分, 2 天 4 小時: a reader does not divide 1,445 分 in its head
export const duration = (s: number) => s < 60 ? s + ' 秒' : s < 3600 ? Math.floor(s / 60) + ' 分'
  : s < 86400 ? Math.floor(s / 3600) + ' 小時' + (Math.floor(s % 3600 / 60) ? ' ' + Math.floor(s % 3600 / 60) + ' 分' : '')
  : Math.floor(s / 86400) + ' 天' + (Math.floor(s % 86400 / 3600) ? ' ' + Math.floor(s % 86400 / 3600) + ' 小時' : '')
/** a time on another day carries its date (12-10 23:41): a history line or a session start may be days old */
const dayTime = (v: string | null, now: number) => { if (!v) return '—'; const t = Date.parse(v), d = (x: number) => new Date(x + 8 * 3600_000).toISOString().slice(0, 10)
  return (d(t) === d(now) ? '' : d(t).slice(5) + ' ') + hhmmTaipei(t) }
const starts: Record<string, string> = { startup: '新開', resume: '接續', clear: '清空後', compact: '壓縮後' }
const count = (v: unknown): number | null => Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : null
const list = (v: unknown): any[] => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []
const verdicts: Record<VerdictKind, string> = { working: '工作中', idle: '閒置', sleep_wait: '睡眠或反覆輪詢', waiting_on_done: '仍在等已結束的子 agent',
  idle_with_work: '閒置但有待辦', menu_wait: '等待選單', tool_hung: '工具逾時', error_loop: '反覆出錯', children_quiet: '子 agent 全部靜默', walled: '額度受限' }
const states: Record<string, string> = { busy: '工作中', running: '執行中', finished: '已完成', ended: '已結束', stopped: '已停止',
  idle: '閒置', waiting: '等待中', paused: '暫停', stuck: '停滯', walled: '額度受限', offline: '離線', online: '在線', starting: '啟動中', unknown: '狀態未明' }
const label = (s: string) => states[s] ?? clean(s) ?? '狀態未明'

export const isKeptRow = (r: { kind?: string; id?: string | null }) => r.kind === 'shell' && typeof r.id === 'string' && r.id.startsWith('keep-')

export function watchRow(raw: any, member: string, now: number) {
  const kept = isKeptRow(raw)
  const restart = kept && typeof raw.rerun_on_restart === 'boolean' ? raw.rerun_on_restart as boolean : undefined
  if (kept) raw = { kind: 'shell', id: raw.id, description: raw.description, state: raw.state, started_at: raw.started_at, last_activity_at: raw.last_activity_at }
  const step = raw.doing ?? raw.last_tool
  const input = count(raw.tokens?.in), output = count(raw.tokens?.out)
  const last = stamp(raw.last_activity_at ?? step?.since ?? raw.activity_since ?? (kept ? null : raw.started_at))
  return { member, id: clean(raw.id, 128), handle: null as string | null, kind: clean(raw.kind) ?? 'subagent', for: clean(raw.for, 120),
    ...(restart !== undefined && { rerun_on_restart: restart }),
    title: clean(raw.title || raw.description), state: clean(raw.state ?? raw.activity) ?? 'unknown', parent: clean(raw.parent, 128), model: clean(raw.model, 120),
    ...(input !== null && output !== null ? { tokens: { in: input, out: output } } : {}),
    started_at: stamp(raw.started_at ?? raw.turn?.started_at ?? raw.activity_since), last_activity_at: last, ended_at: stamp(raw.ended_at),
    quiet_s: count(raw.quiet_s) ?? age(last, now), doing: clean(step?.tool ?? step?.name ?? (step?.kind === 'thinking' ? '思考中' : step?.kind === 'writing' ? '撰寫中' : null)),
    what: clean(step?.what ?? raw.what, 120), last_text: clean(raw.result ?? raw.last_text, 300), steps: null as Steps | null, note: null as string | null }
}
export type WatchRow = ReturnType<typeof watchRow>
const hasContext = (w: any) => w && ['context_pct', 'context_limit', 'context_at', 'compactions', 'session_start_by'].some(k => Object.hasOwn(w, k))
function sessionWork(w: any, reduced: boolean) {
  const c = w?.compactions
  return { context_tokens: reduced ? null : count(w?.context_tokens), context_limit: count(w?.context_limit),
    context_pct: typeof w?.context_pct === 'number' && Number.isFinite(w.context_pct) ? w.context_pct as number : null,
    context_at: stamp(w?.context_at), compactions: count(c?.count) === null ? null : {
      count: Number(c.count), last_at: stamp(c.last_at), last_trigger: c.last_trigger === 'auto' || c.last_trigger === 'manual' ? c.last_trigger as string : null,
      last_pre_tokens: count(c.last_pre_tokens), last_post_tokens: count(c.last_post_tokens) },
    session_start_by: clean(w?.session_start_by, 120), session_started_at: reduced ? null : stamp(w?.session_started_at),
    session_start: reduced ? null : clean(w?.session_start, 16) }
}
type SessionWorkView = ReturnType<typeof sessionWork>
function workView(w: any, reduced: boolean) {
  if (!w || typeof w !== 'object' || reduced && !hasContext(w)) return null
  return { ...sessionWork(w, reduced), model: reduced ? null : clean(w.model, 120),
    focus: reduced ? null : clean(w.focus, 300), tasks: !reduced && w.tasks ? { open: count(w.tasks.open),
      in_progress: (Array.isArray(w.tasks.in_progress) ? w.tasks.in_progress : []).slice(0,3).map((x: unknown) => clean(x,120)).filter(Boolean) as string[] } : null,
    commitments: (reduced ? [] : list(w.commitments)).slice(0,5).map(c => ({ id: clean(c.id, 120), who: clean(c.who,120), what: clean(c.what,160), due: stamp(c.due) })) }
}

function refusals(raw: unknown) {
  return list(raw).flatMap(b => {
    const n = count(b.count), last_at = stamp(b.last_at)
    if (b.reason !== 'model_refused' || !n || !last_at) return []
    const category = clean(b.category, 120), clock = new Date(last_at).toISOString().slice(11, 16)
    return [{ id: clean(b.id, 160), reason: 'model_refused' as const, count: n, last_at, since: stamp(b.since),
      category, assignee: clean(b.assignee, 120), menu_kind: null, until: null, action_id: null,
      summary: `被模型安全檢查擋下 ${n} 次（最近 ${clock}Z${category ? '，' + category : ''}）` }]
  })
}
type WatchSession = { id: string; kind: 'main' | 'lane'; activity: string | null; work: SessionWorkView; blockers: ReturnType<typeof refusals> }

const backgroundReasons: Record<string, string> = {
  session_unknown: '沒找到主對話的 session', transcript_missing: '沒找到主對話紀錄', transcript_unreadable: '無法讀取主對話紀錄',
  screen_unconfigured: '未設定主對話畫面', screen_disabled: '未啟用畫面讀取', screen_unavailable: '無法讀取主對話畫面',
}
const reasonText = (code: unknown) => typeof code === 'string' && Object.hasOwn(backgroundReasons, code) ? backgroundReasons[code] : undefined
const kindOf = (v: any): VerdictKind | null => typeof v === 'string' && Object.hasOwn(verdicts, v) ? v as VerdictKind : null
export function memberId(row: any): string { return row?.agent ?? row?.id ?? row?.member ?? row?.name ?? '' }

/** Project both the watch envelope and legacy status/observation onto an allowlist before text, JSON or cursor handling. */
export function memberView(raw: any, now: number, quotaText: boolean, reduced = false, jobOwner?: string, supervisor?: string) {
  const id = memberId(raw), status = raw.status ?? raw, detail = status.detail ?? {}
  const obs = raw.observation ?? status.observation ?? status
  reduced ||= raw.reduced === true || [raw.access,raw.scope,raw.visibility,raw.view].some(v => v === 'reduced' || v === 'peer') || raw.full === false
  const sessions = list(obs.sessions ?? raw.sessions), main = sessions.find(s => s.kind === 'main')
  const hour = count(main?.handoff_wakes?.hour), last_10m = count(main?.handoff_wakes?.last_10m)
  const legacyWork = obs.work ?? raw.work
  const flat = hasContext(obs) ? obs : hasContext(raw) ? raw : null
  const mainWork = flat || main?.work ? { ...(flat && sessionWork(flat, reduced)), ...legacyWork, ...main?.work } : legacyWork
  const watchedSessions: WatchSession[] = []
  for (const session of [main ?? { id: 'main', kind: 'main' }, ...sessions.filter(s => s.kind === 'lane')]) {
    if (!idOK(session.id)) continue
    const w = session.kind === 'main' ? mainWork : session.work
    const blockers = refusals(session.blockers ?? (session.kind === 'main' ? obs.blockers ?? raw.blockers : null))
    if (hasContext(w) || !reduced && w?.session_start || blockers.length) watchedSessions.push({ id: session.id, kind: session.kind,
      activity: blockers.length ? 'stuck' : clean(session.activity), work: sessionWork(w, reduced), blockers })
  }
  const mainRefused = watchedSessions.some(s => s.kind === 'main' && s.blockers.length)
  const state = clean(obs.presence === 'offline' ? 'offline' : mainRefused ? 'stuck' : status.state ?? raw.state ?? obs.rollup?.activity ?? main?.activity) ?? 'unknown'
  const v = raw.verdict ?? status.verdict ?? obs.verdict ?? detail.verdict
  const kind = kindOf(v?.kind ?? v), since = stamp(v?.since ?? raw.verdict_since ?? status.since ?? main?.activity_since)
  const verdict = kind ? { kind, since, level: kind === 'walled' ? 1 : ['idle','working'].includes(kind) ? 0 : 2,
    evidence: reduced || kind === 'walled' && !quotaText ? null : clean(v.evidence,160) } : null
  const legacy = state === 'offline' || obs.presence === 'unknown' ? undefined : detail.background ?? raw.background
  const bg = obs.background ?? legacy ?? {}, q = obs.queue ?? detail.queue ?? {}
  // A partial status card can accompany a measured legacy heartbeat. Keep its zero,
  // but never bring back a count after expiry or override an explicit read failure.
  const agents = count(bg.agents) ?? (!bg.agents_reason ? count(legacy?.agents) : null)
  const jobs = list(bg.agent_details ?? raw.rows)
  const countdown = !reduced && countdownStatus(jobs, now)
  const details = jobs.filter(r => !isCountdownJob(r))
  const children = reduced ? details.filter(r => jobOwner && r.for === jobOwner) : details
  const rows = [...children, ...sessions.filter(s => !reduced && s.kind === 'lane' && !children.some(c => c.id === s.id))].map(r => watchRow(reduced ? {
    id: r.id, kind: r.kind, for: r.for, state: r.state, description: r.description, started_at: r.started_at,
    last_activity_at: r.last_activity_at, quiet_s: r.quiet_s, last_tool: r.last_tool, what: r.what, result: r.result, model: r.model,
  } : r,id,now))
  const reportAge = count(raw.reported_s_ago ?? raw.report_age_s ?? raw.age_s)
  const reported = stamp(obs.reported_at ?? raw.reported_at ?? status.at ?? raw.updated_at) ?? (reportAge === null ? null : new Date(now - reportAge * 1000).toISOString())
  const age_s = age(reported,now)
  const items = (reduced ? [] : list(q.items)).map(i => ({ at: stamp(i.at), from: clean(i.from,120), kind: clean(i.kind,32),
    preview: clean(i.preview,80), rank: queueRank(i, supervisor) })).sort((a,b) => a.rank - b.rank || oldestFirst(a.at,b.at)).slice(0,5)
    .map(({ rank, ...item }) => ({ ...item, ...(rank < 2 ? { priority: rank === 0 ? 'owner' : 'supervisor' } : {}) }))
  const owner = count(q.from_owner), boss = count(q.from_supervisor)
  return { id, name: clean(raw.display_name,120) || id, state, state_since: stamp(status.since ?? main?.activity_since ?? since), verdict, since,
    reported_at: reported, age_s, stale: age_s === null || age_s > 60, reduced, rows,
    ...(!reduced && reasonText(bg.agents_reason) && { agents_reason: reasonText(bg.agents_reason) }),
    ...(!reduced && reasonText(bg.screen_reason) && { screen_reason: reasonText(bg.screen_reason) }),
    running: reduced ? null : agents ?? (rows.length && !bg.agents_reason ? rows.filter(r => r.state === 'running' && (r.kind === 'subagent' || r.kind === 'lane')).length : null),
    shells_scanning: !reduced && raw.shells_scanning === true, shells_history_limited: !reduced && raw.shells_history_limited === true,
    shells: reduced ? null : count(bg.shells), monitors: reduced ? null : count(bg.monitors), tasks: reduced ? null : count(bg.tasks),
    queue: { pending: count(q.pending ?? raw.queue_count ?? (typeof q === 'number' ? q : detail.queued_joey)), oldest_at: reduced ? null : stamp(q.oldest_at),
      ...(!reduced && owner !== null && boss !== null ? { from_owner: owner, from_supervisor: boss } : {}), items },
    ...(countdown && { countdown }),
    ...(!reduced && hour != null && last_10m != null && { handoff_wakes: { hour, last_10m } }),
    sessions: watchedSessions, work: workView(mainWork, reduced), history: (reduced ? [] : list(raw.history ?? status.history)).map(h => ({
      at: stamp(h.at ?? h.since), state: clean(h.state), verdict: kindOf(h.verdict?.kind ?? h.detail?.verdict?.kind ?? h.verdict_kind ?? h.verdict) })),
    steps: null as Steps | null, note: null as string | null }
}
export type WatchMember = ReturnType<typeof memberView>
export const activeRefusal = (m: WatchMember) => m.sessions.flatMap(s => s.blockers).sort((a, b) => Date.parse(b.last_at) - Date.parse(a.last_at))[0]
const shortTokens = (n: number | null) => n === null ? '—' : n < 1000 ? String(n) : n < 1_000_000 ? Math.round(n / 1000) + 'k' : Number((n / 1_000_000).toFixed(2)) + 'M'
export const contextUsage = (w: SessionWorkView) => shortTokens(w.context_tokens) + '／' + shortTokens(w.context_limit)
export const compactChange = (c: NonNullable<SessionWorkView['compactions']>) => c.last_pre_tokens === null && c.last_post_tokens === null
  ? '' : shortTokens(c.last_pre_tokens) + '→' + shortTokens(c.last_post_tokens)
export const watchTime = time
function contextDetail(w: SessionWorkView) {
  const parts: string[] = []
  const sample = [w.context_pct === null ? null : w.context_pct + '%', w.context_at ? time(w.context_at) : null].filter(Boolean).join('，')
  if (sample || w.context_limit !== null || w.context_tokens !== null) {
    parts.push('context ' + contextUsage(w) + (sample ? '（' + sample + '）' : ''))
  }
  const c = w.compactions
  if (c) {
    const at = c.last_at ? new Date(Date.parse(c.last_at) + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ') : null
    const meta = [c.last_trigger, compactChange(c)].filter(Boolean).join(' ')
    const last = [at && '最近 ' + at, meta].filter(Boolean).join('，')
    parts.push('壓縮 ' + c.count + ' 次' + (last ? '（' + last + '）' : ''))
  }
  if (w.session_start || w.session_start_by) {
    const by = [w.session_start_by, w.session_started_at && time(w.session_started_at)].filter(Boolean).join(' ')
    parts.push('開始：' + (w.session_start ?? 'clear') + (by ? '（' + by + '）' : ''))
  }
  return parts.join('　')
}
export type UnknownName = { asked: string; close: string[] }
type ShellCoverage = Pick<WatchMember, 'shells_scanning' | 'shells_history_limited'>
export function shellCoverage(m?: ShellCoverage): string {
  return [m?.shells_scanning && '背景指令讀取中', m?.shells_history_limited && '背景指令只涵蓋最近 64 MB 的紀錄'].filter(Boolean).join('　')
}
export type Snapshot = { mineCoverage?: ShellCoverage; members: WatchMember[]; mine: WatchRow[]; unknown: UnknownName[] }
export const walled = (m: WatchMember) => m.verdict?.kind === 'walled' || !m.verdict && m.state === 'walled'
export const problem = (m: WatchMember) => !!activeRefusal(m) || m.verdict?.level === 2 || m.stale
const priority = (m: WatchMember) => walled(m) ? 2 : problem(m) ? 0 : 1
export const compareMembers = (a: WatchMember, b: WatchMember) => priority(a) - priority(b) || oldestFirst(a.since,b.since) || a.id.localeCompare(b.id)
const quietMark = (r: WatchRow) => r.state !== 'running' || r.quiet_s === null ? '' : r.quiet_s > watchSettings().quietRed ? '🔴' : r.quiet_s > watchSettings().quietWarn ? '🟡' : ''
export function memberLine(m: WatchMember, now: number, detail = false) {
  const mainRefusal = m.sessions.find(s => s.kind === 'main')?.blockers[0]
  const since = mainRefusal?.since ?? m.since, elapsed = age(since,now), oldest = age(m.queue.oldest_at,now)
  const owner = m.queue.from_owner ?? m.queue.items.filter(i => i.priority === 'owner').length
  const supervisor = m.queue.from_supervisor ?? m.queue.items.filter(i => i.priority === 'supervisor').length
  const from = owner || supervisor ? '　其中 Joey ' + owner + '／主管 ' + supervisor
    + (m.queue.from_owner === undefined ? '（列出的 ' + m.queue.items.length + ' 筆）' : '') : ''
  const shellDetails = m.rows.filter(r => r.kind === 'shell' && r.state === 'running').length
  const name = m.name === m.id ? m.id : m.name + '（' + m.id + '）'
  const verdict = mainRefusal ? '停滯' : m.verdict ? verdicts[m.verdict.kind] : label(m.state) + '（沒有判定）'
  const issues = m.rows.filter(r => quietMark(r) === '🔴' || r.state === 'stuck' || r.state === 'stopped').length
  const refused = activeRefusal(m)
  return [refused ? `⛔ 被模型擋下 ${refused.count} 次 ${time(refused.last_at)}` : null, [walled(m) ? '' : problem(m) ? '🔴 ' : '· ', name].join('') + '　' + (detail && m.verdict && !walled(m) && label(m.state) !== verdict ? label(m.state) + '／' : '') + verdict,
    m.countdown,
    m.handoff_wakes ? wakeLine(m.handoff_wakes) : null,
    m.work?.context_pct != null ? 'ctx ' + m.work.context_pct + '%' : null,
    elapsed === null ? null : time(since) + ' 起（' + duration(elapsed) + '）', mainRefusal ? null : m.verdict?.evidence,
    m.reduced ? null : m.running === null ? '子 agent：' + (m.agents_reason ?? (m.state === 'offline' ? '主線離線' : '尚未回報數量'))
      : `子 agent ${m.running} 執行／${issues} 異常` + (m.agents_reason ? `（${m.agents_reason}，依畫面計數）` : ''),
    m.screen_reason ? '背景指令、監看與任務：' + m.screen_reason : null,
    m.shells ? '背景指令 ' + m.shells + (shellDetails < m.shells ? '（' + shellDetails + ' 個有明細）' : '') : null,
    m.monitors ? '監看 ' + m.monitors : null, shellCoverage(m),
    '佇列 ' + (m.queue.pending ?? '—') + from + (oldest === null ? '' : '（最早 ' + duration(oldest) + '前）'),
    m.age_s === null ? '（沒有回報時間）' : m.stale ? '（' + Math.floor(m.age_s / 60) + ' 分鐘沒回報）' : duration(m.age_s) + '前回報'].filter(Boolean).join('　')
}
export function rowLine(r: WatchRow, now = Date.now()) {
  if (isKeptRow(r)) {
    const elapsed = age(r.started_at, now)
    return [r.title, label(r.state), elapsed === null ? null : duration(elapsed) + '前開始',
      r.rerun_on_restart === undefined ? null : 'rerun_on_restart=' + r.rerun_on_restart].filter(Boolean).join('　')
  }
  return [r.handle, r.title || r.id || '子 agent', r.title && r.id ? '[' + r.id + ']' : null, label(r.state), r.kind,
    r.parent ? '上層 ' + r.parent : null, r.model, r.started_at ? dayTime(r.started_at, now) + ' 開始' : null,
    // a running row: how long it has been silent; one that is over: how long ago it stopped moving (「靜默 1,781 秒」 on a finished job read as a stall)
    [r.doing,r.what].filter(Boolean).join(' '), r.quiet_s === null ? null : r.state === 'running' ? quietMark(r) + '靜默 ' + duration(r.quiet_s) : duration(r.quiet_s) + '前停',
    r.tokens ? '用量 入 ' + r.tokens.in.toLocaleString('en-US') + '／出 ' + r.tokens.out.toLocaleString('en-US') : null,
    r.last_text ? '結果 ' + r.last_text : null].filter(Boolean).join('　')
}
export function stepsText(member: string, value: Steps): string {
  const lines = [member + '／' + clean(value.target,128) + '　' + time(value.from) + '–' + time(value.to) + '（UTC+8）']
  for (const s of value.steps.slice(-60)) {
    const what = s.kind === 'tool' ? [clean(s.tool,120), clean(s.what,120), s.ms === null ? '執行中' : (s.ok ? '成功 ' : '失敗 ') + Math.max(0,s.ms) / 1000 + ' 秒'].filter(Boolean).join('　')
      : s.kind === 'thinking' ? '思考中' : (s.kind === 'prompt' ? '開始回合　' : s.kind === 'error' ? 'API 錯誤　' : '') + (clean(s.text) ?? '')
    lines.push(time(s.at) + '　' + what)
  }
  if (!value.steps.length) lines.push('這段時間沒有步驟。')
  if (value.truncated) lines.push('已達讀取上限，只列最近可見的步驟。')
  return lines.join('\n')
}
export const unknownLine = (u: UnknownName) => '找不到或無法唯一辨認「' + u.asked + '」' + (u.close.length ? '，接近的有 ' + u.close.join('、') : '') + '。'

/** Each rendered line adds exactly its data to the JSON page. This keeps nested rows, steps and work inside the same line budget. */
export function renderWatch(s: Snapshot, opts: { now: number; detail: boolean; mine: boolean; unchanged: number | null; limit: number; since?: string }) {
  const json = { v: 1, asked_at: new Date(opts.now).toISOString(), members: [] as WatchMember[], mine: [] as WatchRow[], unknown: s.unknown, left_out: 0 }
  const lines: { text: string; show?: () => void }[] = []
  const add = (text: string, show?: () => void) => lines.push({ text, show })
  const total = s.members.length, walls = s.members.filter(walled).length, bad = s.members.filter(m => !walled(m) && problem(m)).length
  const ages = s.members.flatMap(m => m.age_s === null ? [] : [m.age_s])
  const oldest = ages.length ? '資料最舊 ' + duration(Math.max(...ages)) + '前' : '資料時間未明'
  add(opts.mine ? ['自己交辦 ' + s.mine.length + ' 件', shellCoverage(s.mineCoverage)].filter(Boolean).join('　') : total + ' 位：' + bad + ' 位要看、' + walls + ' 位額度受限、' + (total - walls - bad) + ' 位正常' + (total ? '；' + oldest : ''))
  for (const u of s.unknown) add(unknownLine(u))
  for (const m of s.members) {
    const visibleRefusal = activeRefusal(m)
    const sessions = m.sessions.filter(s => s.id === 'main' || visibleRefusal && s.blockers.includes(visibleRefusal))
    const out: WatchMember = { ...m, sessions, rows: [], queue: { ...m.queue, items: [] }, history: [], steps: null, work: null, note: null }
    add(memberLine(m,opts.now,opts.detail), () => json.members.push(out))
    if (opts.detail) {
      for (const r of m.rows) add('  ' + rowLine(r,opts.now), () => out.rows.push(r))
      for (const q of m.queue.items) {
        const waited = age(q.at, opts.now)
        const label = q.priority ? '🔴 排隊 ' + (waited === null ? '時間未明' : duration(waited)) : '  排隊 ' + time(q.at)
        add([label, q.from, q.kind, q.preview].filter(Boolean).join('　'), () => out.queue.items.push(q))
      }
      const w = m.work
      if (w) {
        // every part says what it is; a work block with nothing in it prints no line (the JSON keeps the object)
        const extended = w.context_limit !== null || w.context_pct !== null || w.context_at !== null || w.compactions !== null || w.session_start_by !== null
        const parts = [w.model, extended ? contextDetail(w) : w.context_tokens === null ? null : '脈絡 ' + w.context_tokens.toLocaleString('en-US') + ' tokens',
          !extended && w.session_started_at ? '這一段 ' + dayTime(w.session_started_at,opts.now) + ' 起' + (w.session_start ? '（' + (starts[w.session_start] ?? w.session_start) + '）' : '') : null,
          w.focus ? '焦點：' + w.focus : null,
          w.tasks ? '待辦 ' + (w.tasks.open ?? '—') + ' 件' + (w.tasks.in_progress.length ? '，進行中：' + w.tasks.in_progress.join('、') : '') : null].filter(Boolean)
        if (parts.length) add('  工作　' + parts.join('　'), () => { out.work = { ...w, commitments: [] } })
        else out.work = { ...w, commitments: [] }
        for (const c of w.commitments) {
          const late = c.due ? opts.now - Date.parse(c.due) : 0
          add('  承諾　' + [c.id,'對 ' + (c.who ?? '—'),c.what,c.due ? '期限 ' + dayTime(c.due,opts.now) : null,
            late > 0 ? '逾時 ' + Math.floor(late / 60_000) + ' 分' : null].filter(Boolean).join('　'), () => out.work?.commitments.push(c))
        }
      }
      for (const session of m.sessions) if (session.id !== 'main') {
        const details = [contextDetail(session.work), session.blockers[0]?.summary].filter(Boolean).join('　')
        if (details) add('  ' + session.id + '　' + details, () => { if (!out.sessions.includes(session)) out.sessions.push(session) })
      }
    }
    if (opts.since) {
      for (const h of m.history) {
        const state = h.state ? label(h.state) : null, verdict = h.verdict ? verdicts[h.verdict] : null
        add('  ' + [dayTime(h.at,opts.now), state, verdict !== state ? verdict : null].filter(Boolean).join('　'), () => out.history.push(h))
      }
      if (!m.history.length && !m.note) add('  這段時間沒有狀態變化。')
    }
    if (m.steps) addSteps(m.name,m.steps,out)
    if (m.note) add(m.note, () => { out.note = m.note })
  }
  function addSteps(name: string, steps: Steps, out: { steps: Steps | null }) {
    const parts = stepsText(name,steps).split('\n')
    add(parts[0]!, () => { out.steps = { ...steps, steps: [] } })
    for (const [i,line] of parts.slice(1).entries()) {
      add('  ' + line, () => { if (steps.steps[i]) out.steps?.steps.push(steps.steps[i]!) })
    }
  }
  for (const row of s.mine) {
    const out = { ...row, steps: null as Steps | null, note: null as string | null }
    add(row.member + '　' + rowLine(row,opts.now), () => json.mine.push(out))
    if (row.steps) addSteps(row.member,row.steps,out)
    if (row.note) add(row.note, () => { out.note = row.note })
  }
  if (opts.unchanged !== null) add('其餘 ' + opts.unchanged + ' 位沒有變化')
  if (lines.length > opts.limit) {
    json.left_out = lines.length - opts.limit + 1
    lines.length = opts.limit - 1
    add('省略 ' + json.left_out + ' 行，可用 only=problems 或指定名字縮小範圍。')
  }
  for (const line of lines) line.show?.()
  return { json, text: lines.map(l => l.text).join('\n') }
}
