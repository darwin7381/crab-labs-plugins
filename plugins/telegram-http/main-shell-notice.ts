import { readFileSync } from 'node:fs'
import { writeJsonAtomic } from './atomic-json.ts'
import { hhmmTaipei } from './usage-wall.ts'

const WINDOW = 15 * 60_000
type ProcessState = { processKey: string; since: number; previousSince: number; announced?: string }

// Only a continued transcript links the old launches to the new process. A restart without
// --continue (different session file and pid) is outside this notice. Nothing is relaunched.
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
    const next = { processKey, since, previousSince: this.state?.since ?? 0 }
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
    return `你這個行程是 ${hhmmTaipei(s.since)} 啟動的。上一個行程開的背景指令有 ${titles.length} 個跟著結束了：${names}${more}。還要用的請重新開。現在還在跑的：agent-watch --mine。`
  }
}
