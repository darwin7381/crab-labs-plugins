import { regionParts, screenActivity, screenFacts, menuOptions, type MenuOption } from './screen-status.ts'
import { isClaudeCmd } from './duty-officer.ts'
import { SYNC_INPUT, type ModelMain, type Snap } from './pane-look.ts'
import { MainModelTranscript, matchesModel, selection, validModel, type ModelChange } from './model-transcript.ts'

type Screen = { kind: 'idle' | 'busy' | 'blocked' | 'limit' | 'confirm' | 'synchronized'; description: string; target?: string; options?: MenuOption[]; choice?: number }
type Pane = Screen & { id: string }
const noPane = '找不到唯一的主對話 tmux pane'
const stopLabel = /^Stop and wait for (?:the )?limit to reset\.?$/i

export function withModelRetry(message: string, value: string): string {
  const argument = validModel(value) ? value : '<value>'
  const command = value ? '/model ' + argument : '/model'
  return message + '\n請再送一次 `' + command + '`'
}

export function modelScreen(snap: Snap, busy = false): Screen {
  if (snap.synchronized) return { kind: 'synchronized', description: SYNC_INPUT }
  if (snap.inMode || !isClaudeCmd(snap.cmd)) return { kind: 'blocked', description: '主對話沒有停在 Claude Code 輸入畫面' }
  const { st, box, below } = regionParts(snap.visible)
  const prompt = /^\s*❯(?:\s|$)/.test(box[0] ?? '') && !below.some(l => /^\s*▔{8,}/.test(l))
  const facts = screenFacts(snap.visible, snap.visibleAnsi, { has_input_box: prompt }, true)
  let menuHeading: string | undefined
  // Older confirmations have no footer. Read only the
  // visible dialog below its border, so an earlier question cannot name its target.
  if (!prompt) {
    const lines = snap.visible.trimEnd().split('\n')
    const border = lines.findLastIndex(l => /^\s*[─━▔]{8,}/.test(l))
    const dialog = lines.slice(border + 1).filter(l => l.trim())
    if (border >= 0) menuHeading = dialog[0]?.trim()
    const optionRow = /^\s*(?:[❯›▶>]\s*)?\d+\.\s+\S.*$/
    const optionLines = dialog.slice(1, -1)
    if (border >= 0 && /^What do you want to do\?$/i.test(dialog[0]?.trim() ?? '') &&
        /^Enter to confirm\s*·\s*Esc to cancel$/i.test(dialog.at(-1)?.trim() ?? '') && optionLines.length >= 2 &&
        optionLines.every((line, i) => optionRow.test(line) && Number(line.match(/(\d+)\./)![1]) === i + 1)) {
      const { options } = menuOptions(optionLines)
      const choice = options.findIndex(o => stopLabel.test(o.text))
      if (choice >= 0 && options.length === optionLines.length && options.filter(o => o.cursor).length === 1) {
        return { kind: 'limit', description: '用量上限選單', choice, options }
      }
    }
    const { options, first } = menuOptions(dialog)
    const question = dialog.slice(0, first).join(' ').replace(/\s+/g, ' ').trim()
    const cached = /This conversation is cached for the current model\. Switching to (.+?) means the full history gets re-read/i.exec(question)
    if ((/^Switch model\?(?: |$)/i.test(question) || /^This conversation is cached for the current model\./i.test(question) && cached) && options[0]?.n === 1 && options[1]?.n === 2 &&
        options.length === 2 && /^No,\s*go back$/i.test(options[1].text)) {
      const yes = /^Yes, switch to (.+)$/i.exec(options[0].text)?.[1]
      const label = yes ?? (/^Yes$/i.test(options[0].text) ? cached?.[1] : undefined)
      const rawQuestion = dialog.slice(0, first).join('\n')
      const rawTarget = /Switching to\s+([\s\S]+?)\s+means the full history gets re-read/i.exec(rawQuestion)?.[1]
      const footer = /^Enter to confirm\s*·\s*Esc to cancel$/i.test(dialog.at(-1)?.trim() ?? '')
      const choices = dialog.slice(first, footer ? -1 : undefined)
      const complete = choices.length === 2 && choices.every(l => optionRow.test(l)) &&
        !rawTarget?.includes('\n') && !!label && !/…|\.{2,}/.test(label) &&
        (!snap.width || Bun.stringWidth(dialog[first]!.trimEnd()) < snap.width)
      const target = complete && (!cached || !yes || selection(cached[1]!)?.id === selection(yes)?.id) ? label : undefined
      return { kind: 'confirm', description: '換模型確認框（' + (target ?? '目標不明') + '）', target, options, choice: 0 }
    }
  }
  if (facts.menu_open) {
    return { kind: 'blocked', description: menuHeading || facts.question.split('\n')[0] || facts.options[0]?.text || '其他選單' }
  }
  if (facts.input_typed) return { kind: 'blocked', description: '輸入框已有文字' }
  if (busy || screenActivity(st).busy || below.some(l => l.includes('Press up to edit queued messages'))) {
    return { kind: 'busy', description: '回合進行中' }
  }
  if (prompt && facts.input_typed === false) return { kind: 'idle', description: '空白輸入框' }
  return { kind: 'blocked', description: '無法辨識的畫面' }
}

type IO = {
  main: () => ModelMain | null
  look: (main: ModelMain) => Promise<Snap | null>
  type: (pane: string, command: string) => Promise<void>
  key: (pane: string, key: string) => Promise<void>
  scope?: (value: string) => () => string
  idleMs: number; verifyMs: number
}

export class MainModelControl {
  private closing?: { pane: string; work: Promise<'ok' | 'stuck' | 'synchronized'> }
  private stoppedPane?: string
  constructor(private io: IO, private transcript: MainModelTranscript) {}

  async current(history = true) {
    const main = this.io.main()
    return main && await this.pane(main) ? this.transcript.read(main.transcript, history) : null
  }

  private async pane(main: ModelMain): Promise<Pane | null> {
    const snap = await this.io.look(main)
    const now = this.io.main()
    if (!now || now.pid !== main.pid || now.sessionId !== main.sessionId || now.transcript !== main.transcript) return null
    return this.screen(snap, now)
  }

  private screen(snap: Snap | null, main: ModelMain): Pane | null {
    if (!snap?.paneId || !isClaudeCmd(snap.cmd)) return null
    const screen = modelScreen(snap, main.busy)
    if (screen.kind !== 'limit' && this.stoppedPane === snap.paneId) this.stoppedPane = undefined
    return { ...screen, id: snap.paneId }
  }

  // Both the watch and a /model at a limit use this one press. Re-read the
  // selected label after moving the cursor, before sending Enter.
  private async choose(main: ModelMain, p: Pane, allowed: (p: Pane) => boolean): Promise<boolean> {
    const step = async (): Promise<Pane | null> => {
      const live = await this.pane(main)
      return live?.id === p.id && allowed(live) ? live : null
    }
    let live = await step()
    if (!live) return false
    const opts = live.options!, cursor = opts.findIndex(o => o.cursor), distance = live.choice! - cursor
    if (cursor < 0) return false
    for (let n = 0; n < Math.abs(distance); n++) {
      await this.io.key(p.id, distance < 0 ? 'Up' : 'Down')
      await Bun.sleep(100)
      live = await step()
      if (!live || live.options?.findIndex(o => o.cursor) !== cursor + (n + 1) * Math.sign(distance)) return false
    }
    if (!live.options?.[live.choice!]?.cursor) return false
    await this.io.key(p.id, 'Enter')
    return true
  }
  private stopLimit(main: ModelMain, p: Pane): Promise<'ok' | 'stuck' | 'synchronized'> {
    if (this.closing?.pane === p.id) return this.closing.work
    if (this.stoppedPane === p.id) return Promise.resolve('stuck')
    const close = async (): Promise<'ok' | 'stuck' | 'synchronized'> => {
      if (await this.choose(main, p, s => s.kind === 'limit')) this.stoppedPane = p.id
      for (let n = 0; n < 6; n++) {
        await Bun.sleep(400)
        const live = await this.pane(main)
        if (live?.kind === 'synchronized') return 'synchronized'
        if (live && live.kind !== 'limit') return 'ok'
      }
      return 'stuck'
    }
    const work = close().finally(() => { if (this.closing?.pane === p.id) this.closing = undefined })
    this.closing = { pane: p.id, work }
    return work
  }
  async dismissLimit(): Promise<'ok' | 'gone' | 'stuck' | 'unbound' | 'synchronized'> {
    const main = this.io.main()
    const p = main && await this.pane(main)
    if (!main || !p) return 'unbound'
    if (p.kind === 'synchronized') return 'synchronized'
    if (p.kind === 'limit') {
      try { return await this.stopLimit(main, p) }
      catch (e) { if (e instanceof Error && e.message === SYNC_INPUT) return 'synchronized'; throw e }
    }
    return p.kind === 'idle' || p.kind === 'busy' ? 'gone' : 'stuck'
  }
  async poll() {
    await this.current(false)
  }

  async announcement(value: string): Promise<{ text: string; proceed: boolean; bound: boolean }> {
    const main = this.io.main()
    const pane = main && await this.pane(main)
    if (pane?.kind === 'synchronized') return { text: withModelRetry(SYNC_INPUT, value), proceed: false, bound: true }
    return { text: '正在換成 ' + value + (pane?.kind === 'busy' ? '，正在等這個回合結束' : ''), proceed: true, bound: !!pane }
  }

  async request(value: string): Promise<{ text: string; applied: boolean }> {
    let restore: (() => string) | undefined
    const result = await this.run(value, () => { restore = this.io.scope?.(value) })
    const note = restore?.() ?? ''
    const text = typeof result === 'string' ? withModelRetry(result + note, value) : '✅ 主對話已切換為 ' + result.id + note
    return { text, applied: typeof result !== 'string' }
  }

  private async run(value: string, beforeType: () => void): Promise<ModelChange | string> {
    if (!validModel(value)) return '沒送：模型代號無效'
    const main = this.io.main()
    if (!main) return '沒送：' + noPane
    let current: ModelMain = main
    let paneId = main.paneId
    // A request follows the registered session within its original TUI. If the
    // registration changes during a capture, read the new screen before acting.
    const requestPane = async (until: number): Promise<{ main: ModelMain; pane: Pane } | string> => {
      for (;;) {
        const snap = await this.io.look(current)
        const now = this.io.main()
        if (!now) return '主對話已離線'
        if (now.pid !== current.pid) return '主對話已重開'
        paneId ??= snap?.paneId
        if ((now.paneId && paneId && now.paneId !== paneId) || (snap?.paneId && snap.paneId !== paneId)) {
          return '主對話換成另一個 tmux pane'
        }
        if (now.sessionId === current.sessionId && now.transcript === current.transcript) {
          const pane = this.screen(snap, now)
          return pane ? { main: now, pane } : noPane
        }
        if (!paneId || Date.now() >= until) return '無法確認主對話換過 session 後的畫面'
        current = now
      }
    }
    const timeout = Date.now() + this.io.idleMs
    let stopped = false, submitted = false, description = noPane
    try {
      let p: Pane
      for (;;) {
        const bound = await requestPane(timeout)
        if (typeof bound === 'string') return '沒換成：' + bound
        p = bound.pane
        if (p.kind === 'synchronized') return SYNC_INPUT
        if (p.kind === 'idle') break
        if (p.kind === 'limit' && !stopped) {
          if (await this.stopLimit(bound.main, p) === 'synchronized') return SYNC_INPUT
          stopped = true
          continue
        }
        if (p.kind !== 'busy' || Date.now() >= timeout) return '沒送：畫面上是' + p.description
        await Bun.sleep(400)
      }
      // Timestamp immediately before the same send-keys + Enter used for /clear.
      // A fast local command can append its proof before tmux returns.
      beforeType()
      const sentAt = Date.now()
      await this.io.type(p.id, '/model ' + value)
      submitted = true
      const deadline = Date.now() + this.io.verifyMs
      let answered = false
      const correct = (s: Pane) => {
        const named = s.target && selection(s.target)
        return s.kind === 'confirm' && !!named && matchesModel(value, named)
      }
      for (;;) {
        const bound = await requestPane(deadline)
        if (typeof bound === 'string') return '沒換成：' + bound
        const live = bound.pane, seen = this.transcript.read(bound.main.transcript)
        const hit = seen && seen.at > sentAt && seen.at <= deadline ? seen : null
        if (hit && matchesModel(value, hit)) return hit
        if (live.kind === 'synchronized') return SYNC_INPUT
        description = live.description
        if (Date.now() >= deadline || (live.kind === 'confirm' && !correct(live))) {
          return '沒換成，畫面上是' + description + (hit ? `。主對話紀錄是 ${hit.id}，要求的是 ${value}。` : '')
        }
        if (live.kind === 'confirm' && !answered) {
          answered = true
          await this.choose(bound.main, live, s => Date.now() < deadline && correct(s))
        }
        await Bun.sleep(Math.min(300, Math.max(0, deadline - Date.now())))
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      return reason === SYNC_INPUT ? reason : (submitted ? '沒換成，畫面上是' + description + '。' : '沒送：') + reason
    }
  }
}
