import { ControlWait, WaitButtonUnavailable } from './control-wait.ts'
import { regionParts, screenActivity, screenFacts, menuOptions, type MenuOption } from './screen-status.ts'
import type { StopCommand } from './lanes-main.ts'
import { isClaudeCmd } from './duty-officer.ts'
import { SYNC_INPUT, type ModelMain, type Snap } from './pane-look.ts'
import { MainModelTranscript, controlOutput, lastAnswerModel, matchesModel, modelReceipt, nextMainRequest, requestSince, selection, submittedQueue, validModel, watchModelRefusal, type Selection } from './model-transcript.ts'
import { transcriptMark, type Mark } from './transcript-lines.ts'

// writable: the input box takes a new message without joining a queue of other messages.
// typable: the input box takes keys at all (an empty box, also under queued messages).
type Screen = { kind: 'idle' | 'busy' | 'blocked' | 'limit' | 'confirm' | 'synchronized'; description: string; setting?: 'model' | 'effort'; target?: string; options?: MenuOption[]; choice?: number; writable?: boolean; typable?: boolean; queued?: string; modelToast?: string; effortToast?: string; draft?: string }
type Pane = Screen & { id: string; text: string }
type BoundPane = { main: ModelMain; pane: Pane }
type PaneFailure = { reason: string; state: 'absent' | 'unidentified' | 'changed' }
type QueuedModel = { main: ModelMain; check: ReturnType<typeof submittedQueue>; sentNow: boolean }
// receipted: the request already has its receipt (an earlier attempt sent it), so this attempt sends none.
// typed: this attempt typed the command into an identified pane. waited: it waited for a main that was not there.
// typedMain: the main the command was typed into.
type ModelAttempt = { busyTarget?: ModelMain; immediate?: ModelMain; queue?: QueuedModel; receipted?: boolean; typed?: boolean; typedMain?: ModelMain; waited?: boolean; refused?: ModelMain }
export type ControlResult = string

type Capture = (until: number, followSession: boolean) => Promise<BoundPane | PaneFailure>
const noPane = '找不到唯一的主對話 tmux pane'
// While Claude Code swaps the session (/clear) the registration changes hands: for this long an unidentified
// or absent main says nothing about a command that was just typed.
const REGISTRATION_SETTLE_MS = 5000
const ESC_AGAIN_MS = 1500 // after an Esc, wait this long before deciding something else took the turn
const ESC_AGAIN_MAX = 10

/** The model the main is on, with the newest evidence for it (Joey TG 8800: the picker named the last /model
 *  record while every answer came from another model). reply: its newest answer was made with it. command, launch:
 *  a /model or a start newer than its newest answer, which no answer has shown yet. at orders the evidence (for a
 *  reply: when its request was started); answered is when that reply was written. */
export type ObservedModel = Selection & { at: number; source: 'reply' | 'command' | 'launch'; answered?: number }
/** started: when that main process was started, so a reused pid is not mistaken for it. */
export type SeenModel = { pid: number; started: number | null; model: ObservedModel }

const bare = (v: string) => v.trim().toLowerCase().replace(/\[1m\]$/, '')
const taipei = (ms: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', hourCycle: 'h23', ...o }).format(new Date(ms))
/** HH:MM in Taipei, with the date when it is not today's. */
export function whenTaipei(at: number, now = Date.now()): string {
  const day = (ms: number) => taipei(ms, { year: 'numeric', month: '2-digit', day: '2-digit' })
  const time = taipei(at, { hour: '2-digit', minute: '2-digit' })
  return day(at) === day(now) ? time : day(at).slice(5) + ' ' + time
}

/** What the picker says under its heading: the model the main is on and how that is known, and the manifest when it
 *  says something else. Joey TG 9078 (12-07): /model is the main's alone; a sub-agent's model is the main's choice when it
 *  opens one, so the picker no longer lists sub-agents or asks for them to be restarted. */
export function modelStatusLines(observed: ObservedModel | null, desired: string | null, children: string[], now = Date.now()): string {
  if (!observed) return '目前模型：讀不到（主對話沒有登記，或它還沒有回過話）\n'
  const how = observed.source === 'reply' ? '最近一則回話用的，' + whenTaipei(observed.answered ?? observed.at, now)
    : observed.source === 'command' ? whenTaipei(observed.at, now) + ' 換的，之後還沒有新的回話'
    : whenTaipei(observed.at, now) + ' 啟動時指定的，之後還沒有回話'
  const differs = desired && !matchesModel(bare(desired), { ...observed, id: bare(observed.id) })
  return '目前模型：`' + observed.id + '`（' + how + '）\n' +
    (differs ? '⚠️ 設定檔記的是 `' + desired + '`，跟實際在跑的不一樣；下次重開會用設定檔的。\n' : '')
}
const stopLabel = /^Stop and wait for (?:the )?limit to reset\.?$/i

export function modelScreen(snap: Snap, busy = false): Screen {
  if (snap.synchronized) return { kind: 'synchronized', description: SYNC_INPUT }
  if (snap.inMode || !isClaudeCmd(snap.cmd)) return { kind: 'blocked', description: '主對話沒有停在 Claude Code 輸入畫面' }
  const { st, above, box, below } = regionParts(snap.visible)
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
    const effort = /^Change effort level\?(?: |$)/i.test(question)
    if ((effort || /^Switch model\?(?: |$)/i.test(question) || /^This conversation is cached for the current model\./i.test(question) && cached) && options[0]?.n === 1 && options[1]?.n === 2 &&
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
      return { kind: 'confirm', setting: effort ? 'effort' : 'model', description: (effort ? 'effort 確認框（' : '換模型確認框（') + (target ?? '目標不明') + '）', target, options, choice: 0 }
    }
  }
  if (facts.menu_open) {
    return { kind: 'blocked', description: menuHeading || facts.question.split('\n')[0] || facts.options[0]?.text || '其他選單' }
  }
  // Mid-turn the toast stands alone above the box; on an idle prompt it is the ⎿ output of the command.
  const latest = toastLine(above.at(-1) ?? '')
  const modelToast = latest.startsWith('Set model to ') ? latest : undefined
  // Mid-turn /effort leaves no transcript record (2.1.332, lab 12-01): its toast is the proof.
  const effortToast = latest.startsWith('Set effort level to ') ? latest : undefined
  if (facts.input_typed) return { kind: 'blocked', description: '輸入框已有文字', modelToast, draft: /^\s*❯\s?(.*)$/.exec(box[0] ?? '')?.[1]?.trim() }
  const writable = prompt && facts.input_typed === false
  const editingQueue = [...box, ...below].some(l => /Press up to edit queued messages/i.test(l))
  if (busy || screenActivity(st).busy || editingQueue) {
    // The hint belongs to the live input. Old commands and their Queued labels can
    // remain in scrollback. Never flush a second person's message along with ours.
    const labels = above.flatMap((l, i) => /^\s*⎿\s+Queued\s*·\s*ctrl\+x ctrl\+s to send now\s*$/i.test(l) ? [i] : [])
    const label = labels[0] ?? -1
    const queued = editingQueue && labels.length === 1 && !/^❯(?:\s|$)/.test(above[label - 2] ?? '') ? /^❯\s+(.+)$/.exec(above[label - 1] ?? '')?.[1]?.trim() : undefined
    return { kind: 'busy', modelToast, effortToast, writable: writable && !editingQueue, typable: writable, queued: writable ? queued : undefined,
      description: editingQueue ? (queued ? queued + ' 已排隊' : '輸入佇列有其他訊息') : (modelToast ?? '回合進行中') }
  }
  if (prompt && facts.input_typed === false) return { kind: 'idle', description: '空白輸入框', modelToast, effortToast }
  return { kind: 'blocked', description: '無法辨識的畫面' }
}

function toastLine(row: string): string {
  return row.trim().replace(/^⎿\s+/, '')
}

// An old toast can become the last output again on redraw. Look for an extra
// receipt, or a new command/receipt pair if the old toast scrolled out.
function freshToast(before: string, after: string, toast: string, command: string): boolean {
  function occurrences(text: string) {
    let lines = 0, pairs = 0, previous = ''
    for (const row of text.split('\n')) {
      const line = toastLine(row)
      if (!line) continue
      if (line === toast) {
        lines++
        if (previous === '❯ ' + command) pairs++
      }
      previous = line
    }
    return { lines, pairs }
  }
  const old = occurrences(before), live = occurrences(after)
  return live.lines > old.lines || live.pairs > old.pairs
}

function sameTarget(expected: ModelMain, { main, pane }: BoundPane): boolean {
  return main.pid === expected.pid && main.sessionId === expected.sessionId && main.transcript === expected.transcript &&
    (!expected.paneId || pane.id === expected.paneId)
}

export type ControlNotice = (text: string, wait?: ControlWait) => Promise<void>

// Only an identified registration can receive keys. null means the main is absent.
export type ModelMainLookup = ModelMain | 'unidentified' | null

type IO = {
  main: () => ModelMainLookup
  look: (main: ModelMain) => Promise<Snap | null>
  type: (pane: string, command: string) => Promise<void>
  key: (pane: string, ...keys: string[]) => Promise<void>
  restart: (source?: StopCommand) => Promise<unknown>
  scope?: (value: string) => () => string
  // idleMs bounds one request, including the wait for a main that is restarting.
  idleMs: number; verifyMs: number
  pollMs?: number       // how often a request looks for a main that is not there (default 1 s)
  launched?: (pid: number) => string | null // the --model a main process was started with (ps argv)
  startedAt?: (pid: number) => number | null // when that main process was started (ms)
  children?: (main: ModelMain) => string[]   // the model each sub-agent still open under this main last answered with
  load?: () => SeenModel | null              // what the daemon before this one last saw the main on
  save?: (seen: SeenModel) => void
  tries?: number        // attempts per request before the result is reported as a failure (default 3)
  retryDelayMs?: number // pause between attempts (default 2 s)
}

// A failure another attempt cannot change: a person is typing in the pane or the request itself is wrong.
function retryable(result: string): boolean {
  return result !== SYNC_INPUT && !result.includes('輸入框已有文字') && !result.includes('模型代號無效')
}
const waited = (ms: number) => ms >= 60_000 ? Math.round(ms / 60_000) + ' 分鐘' : Math.max(1, Math.round(ms / 1000)) + ' 秒'
const failureReason = (result: string) => result.replace(/^(?:沒送：(?:畫面上是)?|沒換成(?:：|，畫面上是)|沒清掉(?:：|，畫面上是)|\S+ 沒執行(?:：|，畫面上是))/, '')

export class MainModelControl {
  private closing?: { pane: string; work: Promise<'ok' | 'stuck' | 'synchronized'> }
  private stoppedPane?: string
  private submitted?: string
  private switched?: { pid: number; model: ObservedModel } // this control's own confirmed switch
  // What this TUI was last seen on. It outlives the conversation (/clear leaves a transcript with no answer in it)
  // and, saved, this daemon (a release restarts the daemon, not the TUI).
  private last?: SeenModel
  private loaded = false
  private answer?: { mark: Mark; scanned: number; model: ObservedModel | null }
  private processes = new Map<number, { model: string | null; at: number | null }>()
  constructor(private io: IO, private transcript: MainModelTranscript) {}

  // A process's arguments and start time do not change: ps is asked once per main.
  private process(pid: number): { model: string | null; at: number | null } {
    const known = this.processes.get(pid)
    if (known) return known
    const read = { model: this.io.launched?.(pid) ?? null, at: this.io.startedAt?.(pid) ?? null }
    if (read.at !== null) {
      this.processes.clear()
      this.processes.set(pid, read)
    }
    return read
  }

  // The newest answer in the registered transcript, read again only when the file changed (or a wider look is asked).
  private newestAnswer(main: ModelMain, maxBytes: number): ObservedModel | null {
    let mark: Mark
    try { mark = transcriptMark(main.transcript) } catch { return null }
    const a = this.answer
    if (a && a.mark.path === mark.path && a.mark.ino === mark.ino && a.mark.size === mark.size && (a.model || a.scanned >= maxBytes)) return a.model
    const hit = lastAnswerModel(main.transcript, true, maxBytes)
    const model = hit && { id: hit.id, default: false, at: hit.at, answered: hit.answered, source: 'reply' as const }
    this.answer = { mark, scanned: maxBytes, model }
    return model
  }

  /** What the main is on: the newest of its last answer, the last /model receipt, this control's own confirmed
   *  switch, the --model it was started with, and what this same TUI was last seen on. The one source for the picker
   *  and for anything that names the model. history: also read /model receipts from before this daemon started. */
  observed(history = true, maxBytes = 64 * 1024 * 1024): ObservedModel | null {
    const main = this.io.main()
    if (!main || main === 'unidentified') return null
    const proc = this.process(main.pid)
    if (!this.loaded) {
      this.loaded = true
      try {
        const saved = this.io.load?.()
        if (saved && saved.pid === main.pid && saved.started !== null && saved.started === proc.at) this.last = saved
      } catch { /* an unreadable file is no evidence */ }
    }
    const candidates: ObservedModel[] = []
    const answer = this.newestAnswer(main, maxBytes)
    if (answer) candidates.push(answer)
    const command = this.transcript.read(main.transcript, history)
    if (command) candidates.push({ id: command.id, default: command.default, at: command.at, source: 'command' })
    if (this.switched?.pid === main.pid) candidates.push(this.switched.model)
    const named = proc.model ? selection(proc.model) : null
    if (named && proc.at !== null) candidates.push({ ...named, at: proc.at, source: 'launch' })
    if (this.last?.pid === main.pid && this.last.started === proc.at) candidates.push(this.last.model)
    let newest: ObservedModel | null = null
    for (const c of candidates) if (!newest || c.at > newest.at) newest = c
    if (newest && newest !== this.last?.model) {
      const changed = this.last?.pid !== main.pid || this.last.started !== proc.at || this.last.model.id !== newest.id
      this.last = { pid: main.pid, started: proc.at, model: newest }
      if (changed && proc.at !== null) try { this.io.save?.(this.last) } catch { /* the next change saves again */ }
    }
    return newest
  }

  private openChildren(main: ModelMain): string[] {
    try { return this.io.children?.(main) ?? [] } catch { return [] }
  }

  /** What the picker shows about the main: the model it is on, the manifest's, its open sub-agents'. */
  status(): { observed: ObservedModel | null; desired: string | null; children: string[] } {
    const main = this.io.main()
    return { observed: this.observed(), desired: this.transcript.desired(), children: main && main !== 'unidentified' ? this.openChildren(main) : [] }
  }

  async current(history = true) {
    const main = this.io.main()
    return main && main !== 'unidentified' && await this.pane(main) ? this.transcript.read(main.transcript, history) : null
  }

  private async pane(main: ModelMain): Promise<Pane | null> {
    const snap = await this.io.look(main)
    const now = this.io.main()
    if (!now || now === 'unidentified' || now.pid !== main.pid || now.sessionId !== main.sessionId || now.transcript !== main.transcript) return null
    return this.screen(snap, now)
  }

  private screen(snap: Snap | null, main: ModelMain): Pane | null {
    if (!snap?.paneId || !isClaudeCmd(snap.cmd)) return null
    const screen = modelScreen(snap, main.busy)
    if (screen.kind !== 'limit' && this.stoppedPane === snap.paneId) this.stoppedPane = undefined
    return { ...screen, id: snap.paneId, text: snap.text }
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
    if (!main || main === 'unidentified') return 'unbound'
    const p = await this.pane(main)
    if (!p) return 'unbound'
    if (p.kind === 'synchronized') return 'synchronized'
    if (p.kind === 'limit') {
      try { return await this.stopLimit(main, p) }
      catch (e) { if (e instanceof Error && e.message === SYNC_INPUT) return 'synchronized'; throw e }
    }
    return p.kind === 'idle' || p.kind === 'busy' ? 'gone' : 'stuck'
  }
  async poll() {
    await this.current(false)
    this.observed(false, 4 * 1024 * 1024) // keeps what the main was last seen on, for the conversation after a /clear
  }

  // After a failed /clear: the registered main is the same TUI on another session, so the clear did happen.
  private async clearedSince(typed: ModelMain): Promise<boolean> {
    const until = Date.now() + Math.min(REGISTRATION_SETTLE_MS, this.io.verifyMs)
    for (;;) {
      const now = this.io.main()
      if (now && now !== 'unidentified') return now.pid === typed.pid && now.sessionId !== typed.sessionId
      if (Date.now() >= until) return false
      await Bun.sleep(Math.min(100, Math.max(1, until - Date.now())))
    }
  }

  private requestPane(main: ModelMain): Capture {
    let bound = false
    let current: ModelMain = main
    let paneId = main.paneId
    // A request follows the registered session within its original TUI. If the
    // registration changes during a capture, read the new screen before acting.
    return async (until, followSession) => {
      for (;;) {
        const snap = await this.io.look(current)
        const now = this.io.main()
        if (now === 'unidentified') return { reason: '主對話已離線', state: 'unidentified' }
        if (!now) return { reason: '主對話已離線', state: 'absent' }
        paneId ??= snap?.paneId
        if (now.pid !== current.pid) {
          const moved = now.paneId && paneId && now.paneId !== paneId
          return { reason: '主對話已重開', state: !bound && current === main && !moved ? 'absent' : 'changed' }
        }
        if ((now.paneId && paneId && now.paneId !== paneId) || (snap?.paneId && snap.paneId !== paneId)) {
          return { reason: '主對話換成另一個 tmux pane', state: 'changed' }
        }
        if (now.sessionId === current.sessionId && now.transcript === current.transcript) {
          const pane = this.screen(snap, now)
          // An unreadable or unbound pane cannot establish absence. A captured shell can.
          if (pane) { bound = true; return { main: now, pane } }
          if (current !== main) return { reason: noPane, state: 'changed' }
          return { reason: noPane, state: snap?.paneId && !isClaudeCmd(snap.cmd) ? 'absent' : 'unidentified' }
        }
        if (!followSession || !paneId || Date.now() >= until) return { reason: '無法確認主對話換過 session 後的畫面', state: 'changed' }
        current = now
      }
    }
  }

  private async firstPane(until: number, followSession: boolean, attempt?: ModelAttempt): Promise<(BoundPane & { capture: Capture }) | PaneFailure> {
    const main = this.io.main()
    if (!main || main === 'unidentified') return { reason: noPane, state: main === null ? 'absent' : 'unidentified' }
    if (main.busy && attempt) attempt.busyTarget = main
    const capture = this.requestPane(main)
    const first = await capture(until, followSession)
    return 'reason' in first ? first : { ...first, capture }
  }

  private async execute(command: string, notice: ControlNotice, beforeType: () => void, attempt: ModelAttempt): Promise<string | null> {
    const model = command.startsWith('/model ') ? command.slice(7) : null
    const timeout = Date.now() + this.io.idleMs
    const immediate = attempt?.immediate
    const press: { main?: ModelMain; read?: ReturnType<typeof nextMainRequest> } = {}
    const recordPress = (main: ModelMain) => {
      press.main = main
      press.read = nextMainRequest(main.transcript, main.sessionId, Date.now())
    }
    if (immediate) recordPress(immediate)
    const failed = model !== null ? '沒換成' : command === '/clear' ? '沒清掉' : command + ' 沒執行'
    let first = await this.firstPane(timeout, model !== null && !immediate, attempt)
    // A main that is restarting comes back by itself (supervisor, wrapper; a fleet restart can hold
    // it in the boot queue for minutes): wait for it and say so once, instead of handing the command
    // back to the person. A main that just registered and whose pane cannot be tied to it yet is still
    // booting: wait for that too (12-01 21:25, 三明治: giving up there restarted a booting TUI twice).
    const started = Date.now()
    let away = false
    while (!immediate && 'reason' in first && Date.now() < timeout) {
      if (!away) {
        away = true
        await notice('主對話現在不在（正在重開），起來後自動' + (model !== null ? '換成 ' + model : '執行 ' + command) + '，做完回報')
      }
      await Bun.sleep(Math.max(1, Math.min(this.io.pollMs ?? 1000, timeout - Date.now())))
      first = await this.firstPane(timeout, model !== null, attempt)
    }
    if (away && attempt) attempt.waited = true
    // The proper path for a main that was away: the selection is saved before anything else, and the
    // supervisor starts the main with it (--model from model_override). A main that came back on the
    // requested model needs no keys; the launch argument is the proof.
    if (away && model !== null && 'main' in first) {
      const at = this.io.launched?.(first.main.pid)
      const named = at ? selection(at) : null
      if (named && matchesModel(model, named)) return '✅ 主對話已用 ' + named.id + ' 開起來'
    }
    if (immediate && ('reason' in first || !sameTarget(immediate, first))) return '沒換成：無法確認原本的主對話'
    if ('reason' in first) {
      if (model !== null && first.state === 'absent') return null
      return failed + '：主對話等了 ' + waited(Date.now() - started) + '都沒起來（' + first.reason + '）'
    }
    const observe = (bound: BoundPane) => {
      if (attempt && (bound.main.busy || bound.pane.kind === 'busy')) attempt.busyTarget = { ...bound.main, paneId: bound.pane.id }
    }
    observe(first)
    const initial = first.pane
    if (initial.kind === 'synchronized') return SYNC_INPUT
    const main = first.main
    const wait = new ControlWait(() => {
      if (!model || immediate) return
      const current = this.io.main()
      if (current && current !== 'unidentified' && current.pid === main?.pid) recordPress(current)
    })
    if (immediate) wait.press()
    const effort = command.startsWith('/effort ')
    // Joey TG 8725–8744: /clear, /model and /effort run when they arrive. Claude Code 2.1.332 applies
    // /model and /effort mid-turn (confirm dialog, then the toast); it queues /clear, and Esc runs the
    // queued /clear at once, also during compaction. ctrl+x ctrl+s does not release it.
    const runNow = model !== null || effort || command === '/clear'
    const deferred = command.startsWith('/codex:setup ')
    const starting = model !== null ? '正在換成 ' + model : '正在執行 ' + command
    let offered = !!immediate, ownsInput = false, typed = false, description = noPane
    const offer = async (text: string) => {
      if (offered) return
      offered = true
      try { await notice(text, wait) }
      catch (e) {
        if (!(e instanceof WaitButtonUnavailable) || !typed) throw e
        await notice(e.message + '。Claude Code 處理後會回報結果。')
      }
    }
    try {
      // Acknowledgement must arrive before the first key. Capture the main before
      // offering the button so a later reconnect cannot redirect the command.
      // The receipt goes out before the first key: if Onsen refuses it, nothing was done and the
      // command can be redelivered. /model and /effort always get one; /clear's result is its receipt.
      if (!immediate && deferred) {
        if (initial.kind === 'busy') await offer(starting + '，正在等這個回合結束')
        else await notice(starting)
      } else if (!immediate && (model !== null || effort) && !away && !attempt?.receipted) {
        await notice(starting)
      }
      const { capture, pane: target } = first
      let bound: BoundPane = first
      let stopped = false
      let queued: QueuedModel | undefined
      for (;;) {
        const next = await capture(timeout, model !== null && !immediate)
        if ('reason' in next) return failed + '：' + next.reason
        observe(next)
        bound = next
        const p = bound.pane
        description = p.description
        if (p.kind === 'synchronized') return SYNC_INPUT
        const previous = immediate && attempt?.queue
        if (previous && p.queued === command && sameTarget(previous.main, bound) &&
            !previous.sentNow && previous.check() === 'ours') {
          queued = previous
          break
        }
        // The same command already waits in Claude Code's queue (an earlier request typed it):
        // release that one instead of typing a second copy behind it.
        if (runNow && p.kind === 'busy' && p.queued === command) {
          queued = { main: { ...bound.main, paneId: p.id }, check: submittedQueue(bound.main.transcript, bound.main.sessionId, command), sentNow: false }
          break
        }
        if (p.kind === 'idle' || p.kind === 'busy' && (deferred ? p.writable && wait.requested : runNow ? p.typable : p.writable)) break
        if (model !== null && p.kind === 'limit' && !stopped) {
          if (await this.stopLimit(bound.main, p) === 'synchronized') return SYNC_INPUT
          stopped = true
          continue
        }
        // A main that just came back shows startup screens for a while: wait them out, never fail on them.
        if (away && p.kind === 'blocked' && Date.now() < timeout) {
          await Bun.sleep(Math.max(1, Math.min(this.io.pollMs ?? 1000, timeout - Date.now())))
          continue
        }
        if (p.kind !== 'busy' || Date.now() >= timeout || wait.requested || !deferred) {
          return (wait.requested ? failed + '，畫面上是' : '沒送：畫面上是') + description
        }
        await offer(starting + '，正在等這個回合結束')
        await Bun.sleep(200)
      }
      if (this.submitted) return '沒送：主對話正在處理 ' + this.submitted
      this.submitted = command
      ownsInput = true
      beforeType()
      const submittedMain = bound.main
      const direct = bound.pane.kind === 'busy' && press.main?.sessionId === submittedMain.sessionId &&
        press.main.transcript === submittedMain.transcript && (!press.main.paneId || press.main.paneId === bound.pane.id)
        ? press.read : undefined
      const ownQueue = queued?.check ?? submittedQueue(submittedMain.transcript, submittedMain.sessionId, command)
      if (attempt) attempt.queue = { main: { ...bound.main, paneId: bound.pane.id }, check: ownQueue, sentNow: false }
      const sentAt = Date.now()
      const before = model !== null ? transcriptMark(submittedMain.transcript) : undefined
      const refusal = before && watchModelRefusal(before, submittedMain.sessionId, command, sentAt)
      if (!queued) await this.io.type(target.id, command)
      typed = true
      if (attempt) { attempt.typed = true; attempt.typedMain = submittedMain }
      let deadline = sentAt + this.io.verifyMs, answered = false, sentNow = false, resubmitted = false, unsettledUntil = 0, escAt = 0, escapes = 0
      for (;;) {
        const next = await capture(deadline, model !== null || command === '/clear')
        if ('reason' in next) {
          // 12-01 23:10: a /clear that had worked was reported as failed and typed a second time, because the
          // registration was between the two sessions when this looked. Wait that moment out before judging.
          if (next.state !== 'changed') {
            unsettledUntil ||= Math.min(deadline, Date.now() + REGISTRATION_SETTLE_MS)
            if (Date.now() < unsettledUntil) {
              await Bun.sleep(Math.min(100, Math.max(1, unsettledUntil - Date.now())))
              continue
            }
          }
          return failed + '：' + next.reason
        }
        unsettledUntil = 0
        observe(next)
        const { main: now, pane: live } = next
        const same = now.sessionId === submittedMain.sessionId && now.transcript === submittedMain.transcript
        const followingClear = command === '/clear' && now.sessionId !== submittedMain.sessionId
        description = live.description
        if (model !== null) {
          const refused = same && refusal?.(deadline)
          if (refused) { attempt.refused = { ...now, paneId: live.id }; return refused }
          if (same && live.modelToast && freshToast(bound.pane.text, live.text, live.modelToast, command)) {
            const named = modelReceipt(live.modelToast)
            if (named && matchesModel(model, named)) return '✅ 主對話已切換為 ' + named.id
          }
          const seen = this.transcript.read(now.transcript)
          if (seen && !seen.requestRef && seen.at >= sentAt && seen.at <= deadline && matchesModel(model, seen)) {
            const appended = same && before && seen.start >= before.size &&
              (before.ino === null || transcriptMark(now.transcript).ino === before.ino)
            if (seen.at > sentAt || appended) return '✅ 主對話已切換為 ' + seen.id
          }
          const reply = same && !sentNow && direct?.(deadline)
          if (reply && (!seen || seen.at <= sentAt)) {
            if (matchesModel(model, reply)) {
              this.transcript.confirmRequest(now.transcript, reply)
              return '✅ 主對話已切換為 ' + reply.id
            }
          }
        } else if (effort && same && live.effortToast && live.effortToast.toLowerCase().startsWith('set effort level to ' + command.slice(8).toLowerCase()) &&
            freshToast(bound.pane.text, live.text, live.effortToast, command)) {
          return '✅ 已執行 ' + command + '：' + live.effortToast
        } else if (command !== '/clear' || followingClear) {
          const output = controlOutput(now.transcript, now.sessionId, command, sentAt, deadline)
          if (output !== null) return command === '/clear' ? '✅ 主對話已清除' : '✅ 已執行 ' + command + (output ? '：' + output : '')
        }
        if (live.kind === 'synchronized') return SYNC_INPUT
        // If Esc put our queued command back into the input box instead of running it, submit it.
        if (sentNow && !resubmitted && same && live.kind === 'blocked' && live.draft === command) {
          resubmitted = true
          await this.io.key(target.id, 'Enter')
          deadline = Date.now() + this.io.verifyMs
        }
        // A /clear typed into a running turn is queued; when the label is not readable (other
        // messages queued with it), a /clear still busy after 1.5 s is in that queue too.
        const ownQueued = ownsInput && same && !sentNow && (live.queued === command ||
          command === '/clear' && live.kind === 'busy' && Date.now() - sentAt >= Math.min(1500, this.io.verifyMs / 3))
        if (ownQueued && Date.now() < timeout) {
          if (runNow) {
            // Esc ends the turn, or the compaction, and Claude Code runs the queued command at once.
            sentNow = true
            if (attempt?.queue) attempt.queue.sentNow = true
            await this.io.key(target.id, 'Escape')
            escAt = Date.now()
            deadline = Date.now() + this.io.verifyMs
          } else {
            if (!wait.requested) deadline = Math.max(deadline, Math.min(timeout, Date.now() + this.io.verifyMs))
            if (!offered) {
              await offer(command + ' 已排隊，正在等這個回合結束')
              continue // the pane can change while the waiting message is delivered
            }
            const queue = wait.requested ? ownQueue() : 'pending'
            if (queue === 'changed') { description = '輸入佇列已變動'; break }
            if (queue === 'ours') {
              sentNow = true
              if (attempt?.queue) attempt.queue.sentNow = true
              await this.io.key(target.id, 'Escape') // ctrl+x ctrl+s does not release a queued command (2.1.332)
              escAt = Date.now()
              deadline = Date.now() + this.io.verifyMs
            }
          }
        } else if (ownsInput && sentNow && escAt && same && live.kind === 'busy' && escapes < ESC_AGAIN_MAX && Date.now() < timeout &&
            Date.now() - escAt >= Math.min(ESC_AGAIN_MS, this.io.verifyMs / 3) && requestSince(now.transcript, now.sessionId, escAt)) {
          // Joey TG 9023 (Nestor 12-06 07:09): Esc ended the turn, but a background-task notification queued ahead
          // of our /clear started a new turn and the /clear waited 48 s behind it. The old conversation taking
          // another request means ours has not run: Esc again until it does.
          escapes++
          await this.io.key(target.id, 'Escape')
          escAt = Date.now()
          deadline = Date.now() + this.io.verifyMs
        } else if (ownsInput && (same || model !== null) && live.kind === 'confirm') {
          const correct = (s: Pane) => {
            if (s.kind !== 'confirm') return false
            if (s.setting === 'effort') return effort && s.target?.toLowerCase() === command.slice(8).toLowerCase()
            const named = s.target && selection(s.target)
            return model !== null && !!named && matchesModel(model, named)
          }
          if (!correct(live)) break
          if (!answered && Date.now() < deadline) {
            answered = true
            await this.choose(now, live, s => Date.now() < deadline && correct(s))
          }
        } else if (wait.requested && !direct && (live.kind === 'blocked' || live.kind === 'busy' && !live.writable)) break
        if (Date.now() >= deadline) break
        await Bun.sleep(Math.min(200, deadline - Date.now()))
      }
      return failed + '，畫面上是' + description
    } catch (e) {
      if (!typed && e instanceof WaitButtonUnavailable) return '沒送：' + e.message
      if (!ownsInput && !typed) throw e // ordinary reply retry/redelivery handles a refused initial notice
      const reason = e instanceof Error ? e.message : String(e)
      return reason === SYNC_INPUT ? reason : (typed ? failed + '，畫面上是' + description + '。' : '沒送：') + reason
    } finally {
      wait.finished.abort()
      if (ownsInput) this.submitted = undefined
    }
  }

  async request(value: string): Promise<string> {
    const result = await this.command('/model ' + value, async () => {})
    return typeof result === 'string' ? result : result.text
  }

  async command(command: string, notice: ControlNotice, beforeType?: () => void, source?: StopCommand): Promise<ControlResult> {
    if (!command.startsWith('/model ')) {
      // Joey TG 8725: a failed attempt is reported and tried again here, never handed back to him.
      const tries = Math.max(1, this.io.tries ?? 3)
      for (let n = 1; ; n++) {
        let result: string | null
        const current: ModelAttempt = { receipted: n > 1 }
        try { result = await this.execute(command, notice, () => beforeType?.(), current) }
        catch (e) {
          if (n === 1) throw e // a refused first notice is redelivered with the whole command
          result = command + ' 沒執行：' + (e instanceof Error ? e.message : String(e))
        }
        // Never type a second /clear into a conversation the first one already replaced.
        if (command === '/clear' && result !== null && !result.startsWith('✅') && current.typedMain && await this.clearedSince(current.typedMain)) return '✅ 主對話已清除'
        if (result === null || result.startsWith('✅') || n >= tries || !this.retry(result)) return result ?? command + ' 沒執行'
        await this.again(n, result, notice)
      }
    }
    const model = command.slice(7)
    if (!validModel(model)) return '沒送：模型代號無效（' + model + '）'
    return this.switchModel(model, notice, beforeType, source)
  }

  private retry(result: string): boolean {
    return retryable(result) && !result.includes('都沒起來')
  }

  private async again(n: number, result: string, notice: ControlNotice): Promise<void> {
    try { await notice('第 ' + n + ' 次沒成功（' + failureReason(result) + '），自己再試一次') }
    catch { /* the next attempt runs whether or not this line was delivered */ }
    await Bun.sleep(this.io.retryDelayMs ?? 2000)
  }

  private async restartAfterRefusal(model: string, original: ModelMain, source?: StopCommand): Promise<string> {
    const capture = this.requestPane(original)
    const pollMs = this.io.pollMs ?? 1000
    for (;;) {
      let live: Awaited<ReturnType<Capture>>
      try { live = await capture(Date.now(), false) }
      catch (e) { return '未重開：' + (e instanceof Error ? e.message : String(e)) }
      if ('reason' in live) return '未重開：' + live.reason
      const desired = this.transcript.desired()
      if (!desired) return '未重開：讀不到設定檔的模型。'
      if (desired.toLowerCase() !== model.toLowerCase()) return '設定檔已改為 ' + desired + '，未重開。'
      // A quota/fallback menu can cover the prompt. Restarting needs no input into it.
      if (!live.main.busy && live.pane.kind !== 'busy') break
      await Bun.sleep(pollMs)
    }

    const requestedAt = Date.now()
    try { await this.io.restart(source) }
    catch (e) { return '強制重開失敗：' + (e instanceof Error ? e.message : String(e)) }

    let deadline = Date.now() + this.io.idleMs
    let replacement: number | undefined
    let launchModel: string | null = null
    for (;;) {
      const main = this.io.main()
      if (main && main !== 'unidentified' && main.pid !== original.pid) {
        if (replacement === undefined) {
          replacement = main.pid
          deadline = Date.now() + this.io.verifyMs
          launchModel = this.process(main.pid).model
        }
        if (main.pid !== replacement) return '重開後主對話再次更換，無法確認實際模型。'
        // A supervised restart can resume the old transcript. A saved selection, a matching
        // --model, or an answer to a pre-restart request cannot confirm the replacement's model.
        const reply = this.newestAnswer(main, 4 * 1024 * 1024)
        if (reply && reply.at > requestedAt && reply.at >= (this.process(main.pid).at ?? 0)) {
          return matchesModel(model, reply) ? '已用重開換成 ' + model + '。'
            : '已重開，但主對話實際使用 ' + reply.id + '，與選的 ' + model + ' 不符。'
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        if (replacement === undefined) return '已要求重開，等候逾時仍未看到新的主對話。'
        if (!main || main === 'unidentified' || main.pid !== replacement) return '重開後主對話已離線，無法確認實際模型。'
        const named = launchModel && selection(launchModel)
        if (named && !matchesModel(model, named)) return '已重開，但啟動參數是 ' + named.id + '，尚無新回話可確認實際模型。'
        return '已重開，尚無新回話可確認是否使用 ' + model + '。'
      }
      await Bun.sleep(Math.min(pollMs, remaining))
    }
  }

  private async switchModel(model: string, notice: ControlNotice, beforeType?: () => void, source?: StopCommand,
    attempt: ModelAttempt = {}): Promise<ControlResult> {
    return this.transcript.withSelection(model, async writeError => {
      const tries = attempt.immediate ? 1 : Math.max(1, this.io.tries ?? 3)
      let result: string | null = null, note = '', busy = false, made = 0, typedAny = false
      for (let n = 1; ; n++) {
        made = n
        let restore: (() => string) | undefined
        let deliveryError: unknown
        const current: ModelAttempt = n === 1 ? attempt : { receipted: true }
        try {
          result = await this.execute('/model ' + model, async (text, wait) => {
            try { await notice(text, wait) }
            catch (e) { deliveryError = e; throw e }
          }, () => {
            beforeType?.()
            restore = this.io.scope?.(model)
          }, current)
        } catch (e) {
          if (e === deliveryError && n === 1) throw e // allow redelivery of a refused initial notice
          result = '沒送：' + (e instanceof Error ? e.message : String(e))
        }
        note = restore?.() ?? note
        if (current.refused && result !== null) {
          const why = /\b(?:429|rate limit|quota)\b/i.test(result) ? 'Claude Code 因額度拒絕 /model' : 'Claude Code 拒絕 /model'
          const saveError = writeError ?? this.transcript.pinForRestart(model)
          const outcome = saveError === null ? await this.restartAfterRefusal(model, current.refused, source)
            : saveError + '，未重開。'
          return why + '（' + result + '），' + outcome + note
        }
        busy = !!current.busyTarget
        typedAny ||= !!current.typed
        if (result === null || result.startsWith('✅') || n >= tries || !this.retry(result)) break
        await this.again(n, result, notice)
      }
      if (result?.startsWith('✅')) {
        const main = this.io.main(), done = /^✅ 主對話已切換為 (\S+)$/.exec(result)?.[1]
        if (done && main && main !== 'unidentified') {
          this.switched = { pid: main.pid, model: { ...(selection(done) ?? { id: done, default: false }), at: Date.now(), source: 'command' } }
        }
        return result + note + (writeError === null ? '' : '（設定檔沒寫進去：' + writeError + '，重開後會回到原本的模型）')
      }
      const reason = result === null ? '主對話等了 ' + waited(this.io.idleMs) + '都沒起來' : failureReason(result)
      if (writeError !== null) return '沒換成：設定檔寫不進去（' + writeError + '），也沒辦法直接換：' + reason + note
      if (result === null) return reason + '，已記下：開起來就用 ' + model + note
      if (attempt.immediate) return result + '。已記下：' + model + '，沒替它重開。' + note
      const tried = made > 1 ? '直接換 ' + made + ' 次都沒成功' : '直接換沒成功'
      // A running turn is never cut by a restart (nestor/三明治 real-money turns, Chiron 17388).
      if (busy) return '已記下：' + model + '（之後重開也會用）。' + tried + '（' + reason + '）；它還在跑這個回合，沒替它重開' + (note || '。')
      // A restart only helps a main that was up, took the command and did not switch. A main that was
      // away, booting or never took keys is the supervisor's to start, and it starts with the saved model.
      if (!typedAny) return '已記下：' + model + '（開起來就用）。' + tried + '（' + reason + '），沒替它重開' + (note || '。')
      try { await this.io.restart(source) }
      catch (e) { return '已記下 ' + model + '，' + tried + '（' + reason + '），強制重開失敗：' + (e instanceof Error ? e.message : String(e)) + note }
      return tried + '（' + reason + '），已強制重開：開起來就用 ' + model + note
    })
  }
}
