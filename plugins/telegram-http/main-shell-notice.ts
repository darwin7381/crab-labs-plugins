import { readFileSync } from 'node:fs'
import { writeJsonAtomic } from './atomic-json.ts'
import { fileId } from './background-agent-history.ts'
import { hhmmTaipei } from './usage-wall.ts'

const WINDOW = 15 * 60_000
type ProcessState = { processKey: string; since: number; previousSince: number; announced?: string; clear?: { from: string; to: string } }

// A continued transcript links launches across processes. Within a process only
// a registered /clear moves the boundary, never a compact or resume.
export class MainShellNotice {
  private state?: ProcessState

  constructor(private readonly path: string) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof s.processKey === 'string' && Number.isFinite(s.since) && Number.isFinite(s.previousSince)) this.state = s
    } catch { /* first registration */ }
  }

  /** Keep the previous process boundary even across a cold daemon start. An older
   * launch already lost two restarts ago must not be attributed to this restart. */
  observe(processKey: string, since: number): void {
    if (this.state?.processKey === processKey || this.state && this.state.since > since) return
    this.save({ processKey, since, previousSince: this.state?.since ?? 0 })
  }

  clear(processKey: string, started: number, from: string, to: string, at: number): void {
    if (!fileId(from) || !fileId(to) || from === to || !(at >= started)) return
    this.observe(processKey, started)
    const prev = this.state
    if (!prev || prev.processKey !== processKey || prev.since > at || prev.clear?.to === to) return
    this.save({ processKey, since: at, previousSince: prev.since, clear: { from, to } })
  }

  cleared(processKey: string) {
    const s = this.state
    return s?.processKey === processKey && s.clear ? { ...s.clear, at: s.since } : null
  }

  private save(next: ProcessState) {
    // A read-only state directory must not take the children view down. Delivery
    // itself still requires the durable write in take().
    try { writeJsonAtomic(this.path, next) } catch { /* retain the boundary in memory */ }
    this.state = next
  }

  scanSince(processKey: string, now: number): number | undefined {
    const s = this.state
    if (s?.processKey === processKey && s.announced !== processKey && now >= s.since && now - s.since < WINDOW) return s.previousSince
  }

  take(processKey: string, titles: readonly string[], now: number): string {
    if (!titles.length || this.scanSince(processKey, now) === undefined) return ''
    const s = { ...this.state!, announced: processKey }
    // The hook response leaves only after the marker is durable. Simultaneous hooks
    // in this daemon cannot both take it. A failed write can retry on the next hook.
    writeJsonAtomic(this.path, s)
    this.state = s
    const names = titles.slice(0, 8).map(title => '「' + title + '」').join('')
    const more = titles.length > 8 ? '（另有 ' + (titles.length - 8) + ' 個）' : ''
    const start = s.clear ? `你在 ${hhmmTaipei(s.since)} 清空了對話（/clear）。上一個對話` : `你這個行程是 ${hhmmTaipei(s.since)} 啟動的。上一個行程`
    return `${start}開的背景指令有 ${titles.length} 個跟著結束了：${names}${more}。還要用的請重新開。現在還在跑的：agent-watch --mine。`
  }
}
