export const SEND_NOW = 'control-now'
export const SEND_NOW_LABEL = '⚡ 立即執行'

export class WaitButtonUnavailable extends Error {
  constructor() { super('無法送出「' + SEND_NOW_LABEL + '」按鈕') }
}

export class ControlWait {
  readonly finished = new AbortController()
  requested = false
  press(): boolean {
    if (this.finished.signal.aborted || this.requested) return false
    this.requested = true
    return true
  }
}
