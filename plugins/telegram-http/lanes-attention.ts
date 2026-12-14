// The journal keeps a separate event, delivery and (in take mode) claim for each source.
// Group only the text the main sees, after verifying which rows it can actually receive.
import { parseMailDeadline } from './mail-deadline.ts'
import { asksForResponse } from './peer-reply.ts'
import type { Row } from './lanes-state.ts'

export type Handoff = {
  urgency: 'now' | 'can_wait'
  at: number
  deadline?: number
  peer: string
  key: string
  source: string
}
export type WakeCounts = { hour: number; last_10m: number }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const MERGE_MS = 5 * MINUTE
// Match the longest idle batch, measured from the original handoff even if
// the take claim is reassigned or the main is restarted.
const BUSY_LIMIT = 15 * MINUTE
export const idleDelay = (w: WakeCounts): number => (w.last_10m >= 3 || w.hour >= 12 ? 15 : 5) * MINUTE
export const wakeLine = (w: WakeCounts): string => `交接喚醒主線 本小時 ${w.hour} 次，近 10 分鐘 ${w.last_10m} 次`

export function wakeCounts(times: number[], now: number): WakeCounts {
  const start = Math.floor(now / HOUR) * HOUR
  let hour = 0, last_10m = 0
  for (const t of times) if (t <= now) {
    if (t >= start) hour++
    if (t > now - 10 * MINUTE) last_10m++
  }
  return { hour, last_10m }
}

const label = (s: unknown) => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : ''
type Origin = { peer: string; source: string; key: string; deadline?: string; kind?: string; failed?: boolean; waiting?: boolean }

// Ignore only a whole zero-count clause. Removing "0 次失敗" from inside
// "重試 10 次失敗" would hide a failure from both paths.
function facts(text: string): string[] {
  const clear = /^(?:(?:沒有|未發生|無|零|0\s*次?)\s*(?:失敗|故障|異常|錯誤)|(?:沒有人|無人|沒人)在等(?:待)?|(?:no|zero|0) (?:failures?|errors?))$/i
  return text.split(/[。；;，,！!\n]|\.(?:\s+|$)/).map(s => s.trim()).filter(s => s && !clear.test(s))
}

// A lane's choice cannot silence a failure, money at risk, or someone
// waiting for action. Check the complete handoff before recognizing routine work.
function urgentSignal(text: string): boolean {
  const incident = /失敗|故障|異常|錯誤|掛了|當機|逾時|超時|中斷|停機|已停|停止|停掉|停用|壞了|打不開|做不了|被擋|外洩|洩漏|洩露|泄露|緊急|立刻|立即|急件|\b(?:fail(?:s|ed|ing|ures?)?|errors?|down|offline|blocked|outage|crash(?:ed)?|stop(?:ped)?|halt(?:ed)?|time(?:d? out|outs?)|leak(?:ed)?|breach|urgent|asap|critical)\b/i
  const money = /真金白銀|動錢|真錢|真單|實盤|實單|下單|停單|停損|虧損|爆倉|保證金|付款|轉[帳賬]|匯款|出金|扣款|錢包|\b(?:money|live (?:order|trade|funds)|transfer|payment|withdrawal|margin|liquidat(?:ed|ion)|loss(?:es)?)\b|(?<![a-z])(?:BTC|ETH|USD[CT]?|TWD)(?![a-z])/i
  const action = /有人等|在等|等你|等主線|等不起|問進度|要排程|決定|決策|拍板|核准|簽核|\b(?:decide|approval|approve|awaiting|waiting(?! for a timer\b)|Joey (?:just )?asked)\b/i
  return incident.test(text) || money.test(text) || action.test(text) || asksForResponse(text)
}

function immediate(origin: Origin, deadline: number, at: number, clauses: string[]): boolean {
  return deadline <= at + HOUR || !!origin.failed || !!origin.waiting ||
    /^(?:joey|joey_tg|joey_form|telegram|peer_call|call|critical|failure|failed|stop|stopped|wd_stall|wd_down|mesh-peer-call|(?:mesh-)?alert(?:-(?:critical|info))?)$/.test(origin.kind ?? '') ||
    clauses.some(urgentSignal)
}

// With no explicit choice, require positive evidence in every part of the
// handoff. A successful delivery followed by an unfamiliar request is urgent.
function routineHandoff(clauses: string[], kind?: string): boolean {
  const scheduled = /^(?:schedule|scheduled|mesh-scheduled)$/.test(kind ?? '')
  let routine = false
  for (const clause of clauses) {
    const delivery = /^(?:【交件】|(?:例行|你要的|你請我做的)?(?:報表|報告|週報|結果|清單|附件|檔案|資料|工作)?(?:已經?|完成)?(?:交件|交付|提交|上傳|附上|送達)|(?:the )?(?:requested )?(?:report|delivery|work) (?:attached|submitted|(?:is )?completed?|delivered))$/i
    const confirmation = /^(?:時間確認|時段確認|已確認|confirmed|time confirmed)$|^(?:(?:時間|時段)?已?確認|預計|ETA|time confirmed|confirmed)\s*[:：]?\s*[0-2]?\d:[0-5]\dZ?\s*(?:交件|完成)?$|^[0-2]?\d:[0-5]\dZ?\s*(?:確認|可以|沒問題|confirmed)$/i
    const progress = /^(?:已?收到|收訖|好的?|了解|進行中|處理中|(?:進度(?:更新)?[：:]?\s*(?:已?完成)?|已?完成)\s*\d{1,3}%|ack(?:nowledged)?|got it|ok(?:ay)?|in progress|progress(?: update)?[：:]?\s*\d{1,3}%)$/i
    const result = /^(?:例行結果|routine result|(?:例行|排程)(?:任務|作業|檢查)?已?(?:成功|完成|正常)|scheduled (?:job|run) (?:completed|succeeded))$/i
    if (!(delivery.test(clause) || confirmation.test(clause) || progress.test(clause) || result.test(clause) ||
      scheduled && /^(?:正常|成功|已完成|(?:the )?job is waiting for a timer|completed|success)$/i.test(clause))) return false
    routine = true
  }
  return routine
}

export function handoffPlan(args: Record<string, unknown>, origin: Origin, at = Date.now()): Handoff {
  if (args.urgency != null && args.urgency !== 'now' && args.urgency !== 'can_wait')
    throw new Error('handoff_main: urgency must be now or can_wait')
  const due = Date.parse(label(args.deadline))
  if (args.deadline != null && !Number.isFinite(due)) throw new Error('handoff_main: deadline must be a timestamp')
  const text = typeof args.text === 'string' ? args.text.trim() : ''
  const by = parseMailDeadline(text, at)?.at
  const deadline = Math.min(...[due, Date.parse(origin.deadline ?? ''), Date.parse(by ?? '')].filter(Number.isFinite))
  const clauses = facts(text)
  const urgency = immediate(origin, deadline, at, clauses) || args.urgency === 'now' ? 'now'
    : args.urgency === 'can_wait' || routineHandoff(clauses, origin.kind) ? 'can_wait' : 'now'
  return { at, urgency,
    ...(Number.isFinite(deadline) ? { deadline } : {}),
    peer: (label(args.peer) || origin.peer).toLowerCase(), key: label(args.key) || origin.key,
    source: label(args.source) || origin.source }
}

export function canWait(h?: Handoff, now = Date.now()): boolean {
  return h?.urgency === 'can_wait' && (h.deadline == null || h.deadline - now > HOUR)
}

// Keep the busy limit independent of idle eligibility so an expired idle
// batch can still deliver all its younger routine riders together.
export function waitForStop(h?: Handoff, now = Date.now()): boolean {
  return !!h && canWait(h, now) && now - h.at < BUSY_LIMIT
}

export function sameMatter(a?: Handoff, b?: Handoff): boolean {
  return !!a?.key && !!a.peer && a.peer === b?.peer && a.key === b.key && a.urgency === b.urgency &&
    canWait(a) === canWait(b) && Math.abs(a.at - b.at) <= MERGE_MS
}

/** Only the first source opens a channel item. Keep each source's content, including its ledger link and Joey's original words. */
export function renderGroups(rows: Row[], render: (row: Row, body?: string) => string, body: (row: Row) => string): string[] {
  const groups: Row[][] = []
  const latest = new Map<string, Row[]>()
  for (const r of rows) {
    const h: Handoff | undefined = r.attention
    const key = h && JSON.stringify([h.peer, h.key, h.urgency, canWait(h)])
    const group = key && latest.get(key)
    if (group && sameMatter(group[0]!.attention, h)) group.push(r)
    else {
      const next = [r]
      groups.push(next)
      if (key) latest.set(key, next)
    }
  }
  return groups.map(group => {
    const first = group[0]!
    if (group.length === 1) return render(first)
    const sources = group.map(r => r.attention.source).join('、')
    return render(first, [`〔同一件事，合併處理並回報一次｜來源：${sources}〕`,
      ...group.map(r => `〔${r.attention.source}｜${r.id}〕${body(r)}`)].join('\n'))
  })
}
