import type { Journal, Row } from './lanes-state.ts'
import { hhmmTaipei } from './usage-wall.ts'

type Reason = 'absent' | 'working' | 'lane-retry' | 'lane-running' | 'handed' | 'handed-closed' | 'closed' | 'batch' | 'target' | 'queued'
export type UndeliveredItem = { id: string; since: number; reason: Reason; probeAt?: number; delivered?: boolean }

export function laneRetryText(n: number, probeAt: number | undefined, now: number): string {
  return `分身撞上限，${n} 則已排回分身佇列。` + (probeAt != null && Number.isFinite(probeAt) && probeAt > now
    ? `路由器預定在 ${hhmmTaipei(probeAt)}（台北）從佇列挑一件重試。`
    : '路由器保留這些訊息，等分身重試。')
}

/** Only runs containing a waiting event can explain its delay. A later exit supersedes the previous exit, including after journal replay. */
function rateLimitedRuns(journal: Journal, items: Row[]) {
  const wanted = new Set(items.map(item => item.event).filter(Boolean))
  const limited = new Map<string, Row>()
  for (const run of journal.t.run.values()) {
    // A coalesced event's own queue row was retired before the run carrying it reached the model.
    if (run.state === 'exited' && run.reason === 'merged') continue
    const ids = [run.event, ...(run.extra ?? []).map((e: { id: string }) => e.id), ...(run.steered ?? []).map((e: { id: string }) => e.id)]
    for (const id of ids) {
      if (!wanted.has(id)) continue
      const previous = limited.get(id)
      const hitLimit = run.state === 'exited' && run.reason === 'wall:rate_limit'
      const retry = run.state !== 'exited' && previous && previous.lane === run.lane
      if (hitLimit || retry) limited.set(id, run)
      else limited.delete(id)
    }
  }
  return limited
}

export function undeliveredItems(journal: Journal, items: Row[], main: Row | null, member: string | null,
  streamOpen: (pid: number) => boolean, nextLaneProbe?: () => number | undefined): UndeliveredItem[] {
  const common = !main ? 'absent' : member === 'busy' || member === 'stuck' ? 'working' : undefined
  const limited = common ? undefined : rateLimitedRuns(journal, items)
  const closed = main && !common && items.some(it => it.via === 'tg') && streamOpen(Number(main.pid)) === false
  const probeAt = limited?.size ? nextLaneProbe?.() : undefined
  return items.map(it => {
    const run = limited?.get(it.event)
    const channelClosed = closed && it.via === 'tg'
    let reason: Reason
    if (common) reason = common
    else if (it.target && it.target !== main?.session_id) reason = 'target'
    else if (run && (run.state === 'exited' || it.handoff || it.kind === 'handoff')) reason = channelClosed ? 'handed-closed' : 'handed'
    else if (run?.state === 'queued') reason = 'lane-retry'
    else if (run?.state === 'leased' || run?.state === 'running') reason = 'lane-running'
    else if (channelClosed) reason = 'closed'
    else if (it.reason === 'batched') reason = 'batch'
    else reason = 'queued'
    return { id: it.id, since: Date.parse(it.ts), reason, ...(reason === 'lane-retry' ? { probeAt } : {}) }
  })
}

export function undeliveredText(items: UndeliveredItem[], now: number, stuckMs: number): string {
  const groups = new Map<Reason, UndeliveredItem[]>()
  for (const item of items) {
    const group = groups.get(item.reason)
    if (group) group.push(item)
    else groups.set(item.reason, [item])
  }
  const lines: string[] = []
  if (groups.size > 1) lines.push(`共有 ${items.length} 則訊息等候投遞。`)
  for (const [reason, group] of groups) {
    const n = group.length
    const mins = Math.max(1, Math.round((now - Math.min(...group.map(it => it.since))) / 60_000))
    switch (reason) {
      case 'absent': lines.push(`主線不在：現在沒有登記中的主線，${n} 則訊息等它（最久的等了 ${mins} 分鐘）。警報和同事的事由車道照常處理；主線一登記我就交給它並告訴你。`); break
      case 'working': lines.push(`主線的畫面顯示在處理中，但 ${Math.max(1, Math.round(stuckMs / 60_000))} 分鐘沒有任何回合事件；有 ${n} 件排著還沒交進去。`); break
      case 'closed': lines.push(`主線收不到訊息：${n} 則訊息送不進主線（它的訊息通道沒有開，最久的等了 ${mins} 分鐘；行程還活著）。警報和同事的事由車道照常處理；一送進去我會告訴你。`); break
      case 'lane-retry': lines.push(laneRetryText(n, group.at(-1)?.probeAt, now)); break
      case 'lane-running': lines.push(`分身撞上限後已開始重試，這 ${n} 則還沒交進主線。`); break
      case 'handed': lines.push(`分身撞上限，${n} 則已交由主線接手，目前仍在主線的投遞佇列。`); break
      case 'handed-closed': lines.push(`分身撞上限，${n} 則已交由主線接手，但主線的訊息通道沒有開，最久的等了 ${mins} 分鐘。`); break
      case 'batch': lines.push(`有 ${n} 則排著還沒交進主線。路由器先留著等其他訊息一起送，現在併批已等到期限，這批可以單獨送出。`); break
      case 'target': lines.push(`有 ${n} 則排著還沒交進主線。路由器保留給指定的主線工作階段，等它登記後再投遞。`); break
      case 'queued': lines.push(`有 ${n} 則排著還沒交進主線。路由器已保留訊息，下次檢查佇列時會再確認能否投遞。`); break
    }
  }
  return lines.join('\n')
}
