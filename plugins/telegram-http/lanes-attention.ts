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
  const clear = /^(?:(?:沒有|未發生|無|零|0\s*[次筆]?)\s*(?:失敗|故障|異常|錯誤)|(?:沒有人|無人|沒人)在等(?:待)?|(?:no|zero|0) (?:failures?|errors?))$/i
  return text.split(/[。；;，,！!\n]|\.(?:\s+|$)/).map(s => s.trim()).filter(s => s && !clear.test(s))
}

const heading = /^(?:【交件】|(?:本輪|例行)?交件\s*[:：])\s*/
// Check the complete clauses before stripping any links or IDs. These
// signals always win, including when a lane explicitly asks to wait.
const incident = /失敗|故障|異常|錯誤|掛了|當機|逾時|超時|中斷|停機|已停|停止|停掉|停用|壞了|打不開|做不了|被擋|無法|不能登入|外洩|洩漏|洩露|泄露|外流|被盜|風險/
const outage = /\b(?:fail(?:s|ed|ing|ures?)?|errors?|down|offline|unreachable|unavailable|blocked|outage|crash(?:ed)?|stop(?:ped)?|halt(?:ed)?|time(?:d? out|outs?)|leak(?:ed)?|breach|compromised)\b/i
const timePressure = /緊急|立刻|立即|急件|倒數|\b(?:urgent|asap|critical|emergency|p[01]|sev[01]|time[- ]sensitive|(?:minutes?|mins?) (?:left|remaining))\b/i
const funds = /真金白銀|動錢|真錢|真單|實盤|實單|下單|停單|停損|虧損|爆倉|保證金|付款|轉[帳賬]|匯款|出金|扣款|錢包|\b(?:money|live (?:order|trade|funds)|transfer|payment|withdrawal|margin|liquidat(?:ed|ion)|loss(?:es)?)\b|(?<![a-z])(?:BTC|ETH|USD[CT]?|TWD)(?![a-z])/i
const action = /有人等|在等|等你|等主線|等不起|問進度|要排程|決定|決策|拍板|核准|簽核|\b(?:decide|approval|approve|await(?:s|ing)?|waiting(?! for a timer\b)|Joey (?:just )?asked)\b/i

function urgentSignal(text: string): boolean {
  if (incident.test(text) || outage.test(text) || timePressure.test(text) || funds.test(text) || action.test(text)) return true
  // 「你要的報表」 identifies a delivery. 「你要」 by itself can introduce a request.
  return asksForResponse(text.replace(heading, '').replace(/^你要的/, ''))
}

function immediate(origin: Origin, deadline: number, at: number, clauses: string[]): boolean {
  return deadline <= at + HOUR || !!origin.failed || !!origin.waiting ||
    /^(?:joey|joey_tg|joey_form|telegram|peer_call|call|critical|failure|failed|stop|stopped|wd_stall|wd_down|mesh-peer-call|(?:mesh-)?alert(?:-(?:critical|info))?)$/.test(origin.kind ?? '') ||
    clauses.some(urgentSignal)
}

// Recognize references as supporting detail only. Bound paths and links to
// their tokens so an unfamiliar suffix still needs to be classified.
const artifact = /https?:\/\/[a-z0-9_./?=+&#%~:@-]+|(?:^|(?<=[\s:：在見至到(（]))(?:[.~]?\/|\.\.\/|[\w.-]+\/)[\w./~@%+-]+…?/gi
const workId = /(?:#|\b(?:WO|ticket|issue|item|mail|id)[-:# ]+)\d+\b|\bcommit[:：\s]+[a-f0-9]{6,40}\b/gi
const runNumber = /^(排程(?:任務|作業)?|scheduled (?:job|run))\s+\d+\b/i
const clock = /(?:今天|明天|今日|明日|週[一二三四五六日]|tomorrow|today)?\s*(?:上午|下午|早上|晚上)?\s*(?:[01]?\d|2[0-3])[:：][0-5]\d(?!\d)(?:\s*[（(]?(?:[台臺]北(?:時間)?|(?:UTC|GMT)(?:[+-]\d{1,2})?|Z|am|pm)[)）]?)?/i
function confirmation(s: string): boolean {
  if (/^(?:(?:時間|時段)已?確認|已確認|confirmed|time confirmed|照原定時間|沒問題)$/i.test(s)) return true
  const time = clock.exec(s)
  if (!time) return false
  const before = s.slice(0, time.index).trim()
  const after = s.slice(time.index + time[0].length).trim()
  const cue = /^(?:(?:時間|時段)?已?確認|確認(?:時間|時段)|預計|照你(?:定|說|排)的|ETA(?: confirmed)?|(?:time )?confirmed(?: for)?)\s*[:：]?$/i
  if (cue.test(before)) return /^(?:交付|交件|完成|可以|沒問題)?$/.test(after)
  return !before && /^(?:確認|可以|沒問題|前我交給你|confirmed|works for me)$/i.test(after)
}

const delivery = /^(?:例行|你要的|你請我做的|本輪)?(?:對帳表|測試報告|報表|報告|週報|日報|結果|摘要|清單|附件|檔案|資料|工作|工單|PR)?(?:已經?|完成)?(?:交件|交付|提交|上傳|附上|送達|合併|送出|放在)(?:至|到)?$|^PR已(?:開立?|建立)$|^附上(?:報表|報告|清單|附件)$|^結果在附件$/i
const progress = /^(?:已?收到|收訖|好的?|了解|進行中|處理中|(?:進度(?:更新)?[：:]?(?:工單)?(?:已?完成)?|已?完成)\d{1,3}%)$/
const result = /^(?:例行結果|(?:例行|排程)(?:任務|作業|檢查|結果)?[：:]?已?(?:成功|完成|正常|正常完成)|(?:本輪)?(?:工單|淨額核對|核對|檢查|測試|報表|報告)已?完成|(?:檢查|測試)通過)$/
const englishDelivery = /^(?:the )?(?:(?:requested|weekly|daily) )?(?:report|delivery|work|PR) (?:attached|submitted|(?:is )?completed?|delivered|merged|ready)$/i
const englishUpdate = /^(?:ack(?:nowledged)?|got it|ok(?:ay)?|in progress|progress(?: update)?[：:]?\s*\d{1,3}%|routine result|scheduled (?:job|run) (?:completed|succeeded)|tests passed)$/i
const detail = /^(?:(?:連結|檔案|路徑|結果|附件|報表|報告)(?:見|在|放在)?|(?:詳情?)?見|PR|file|link|see)?$/i

// Every substantive clause needs positive evidence. A path, an ID, or a
// zero-count clause can accompany the delivery but cannot establish it.
function routineHandoff(clauses: string[], kind?: string): boolean {
  const scheduled = /^(?:schedule|scheduled|mesh-scheduled)$/.test(kind ?? '')
  let routine = false
  for (const clause of clauses) {
    const words = clause.replace(artifact, '').replace(workId, '').replace(runNumber, '$1')
    const headed = heading.exec(words)
    if (headed) routine = true
    const body = words.slice(headed?.[0].length ?? 0).replace(/[（(]\s*[）)]/g, '')
      .trim().replace(/[:：]$/, '').trim().replace(/\s+/g, ' ')
    if (headed && !body) continue
    if (body === '請查收' || (words !== clause && detail.test(body))) continue
    const compact = body.replace(/ /g, '')
    if (!(delivery.test(compact) || progress.test(compact) || result.test(compact) ||
      englishDelivery.test(body) || englishUpdate.test(body) || confirmation(body) ||
      scheduled && /^(?:正常|成功|已完成|(?:the )?job is waiting for a timer|completed|success)$/i.test(body))) return false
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
export function busyLimitReached(h: Handoff | undefined, now: number): boolean {
  return h?.urgency === 'can_wait' && now - h.at >= BUSY_LIMIT
}

export function waitForStop(h?: Handoff, now = Date.now()): boolean {
  return canWait(h, now) && !busyLimitReached(h, now)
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
