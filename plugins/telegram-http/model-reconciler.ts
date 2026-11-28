// The manifest's model is the owner's tier. A temporary override takes precedence at runtime and on restart.
import { version as jobWriterVersion } from './package.json'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import { regionParts, screenActivity, screenFacts } from './screen-status.ts'
import { labelModel, modelWindow, pickerNamesModel, sameModel, switchPicker, validModel } from './switch-picker.ts'
import { markTranscript, ModelTranscript, type TranscriptMark } from './model-transcript.ts'
import { aliasSelection, provenSelection, selectionMatches, type ModelEvidence } from './model-records.ts'
import { wallKey } from './usage-wall.ts'

export function modelPane(text: string, state?: { idle: boolean; turn?: string; menu?: string; typed?: boolean; attended?: boolean; activityUnknown?: boolean; activityAt?: number; binding?: string; modelPress?: string }, paneId?: string, ansi = text) {
  const { st, below, box } = regionParts(text)
  const facts = screenFacts(text, ansi, st)
  // Only a complete quota status line immediately under an actual prompt is a polling hint.
  const prompt = box.some(l => /^\s*❯(?:\s|$)/.test(l))
  const row = /^\s+((?:Fable|Opus|Sonnet|Haiku) \d+(?:\.\d+)+(?: \(1m context\))?|claude-[\w.-]+)(?: · (?:5h|7d) (?:100|[1-9]?\d)%)+$/i
  const tailIsChrome = below.slice(1).every(l => /^\s*(?:[⏵▶]|\? for shortcuts|esc to interrupt)/i.test(l))
  const footer = prompt && !facts.menu_open && !state?.menu && tailIsChrome ? row.exec(below[0] ?? '')?.[1] : null
  const picker = switchPicker(facts.question, facts.options)
  const menu = facts.menu_open ? facts.menu_kind ?? 'other' : state?.menu
  const working = screenActivity(st).busy || below.some(l => l.includes('Press up to edit queued messages'))
  const menuTitle = facts.menu_open ? facts.question.split('\n').at(-1)?.slice(0, 80) || facts.options[0]?.text : menu
  const typing = state?.attended ? '終端機最近一次按鍵滿兩分鐘' : (facts.input_typed || state?.typed) ? '輸入框的草稿清空' : null
  return { text, paneId, binding: state?.binding, modelPress: state?.modelPress, activityAt: state?.activityAt,
    observedInput: !!state?.attended && !state.activityUnknown, visibleMenu: facts.menu_open, typing, model: footer ? labelModel(footer) : null, picker, menu, menuTitle,
    idle: !menu && prompt && !working && !state?.turn && !typing && facts.input_typed === false && (state?.idle ?? true),
    turn: state?.turn || (!menu && working ? '目前回合' : null) }
}

type ModelSettings = { readonly model?: string | null; model_override?: string | null; model_decided_at?: string; model_decision_id?: string }
const restartModel = (s: string) => s.replace(/\[1m\]$/i, '')
const decisionTime = (m: ModelSettings) => Date.parse(m.model_decided_at ?? '') || 0
const effectiveModel = (m: ModelSettings): string => (m.model_override ?? m.model) || 'default'
function decisionOrder(m: ModelSettings, at: number, id?: string): 'newer' | 'older' | 'same' | 'unknown' {
  const last = decisionTime(m), prior = m.model_decision_id
  if (!Number.isFinite(at)) return 'unknown'
  if (id && id === prior) return 'same'
  if (last && Math.floor(at / 1000) === Math.floor(last / 1000)) {
    if (id && prior && /^\d+$/.test(id) && /^\d+$/.test(prior)) return BigInt(id) > BigInt(prior) ? 'newer' : 'older'
    if (id || prior || at === last) return 'unknown'
  }
  return at > last ? 'newer' : 'older'
}

function selectionNote(m: ModelSettings): string {
  if (m.model_override != null) {
    const back = m.model ? `要回到 ${m.model}，送 /model ${m.model} 或「回到登記」。` : '要恢復 CLI 預設，送「回到登記」。'
    return `暫時改用 ${m.model_override}，登記還是 ${m.model ?? '未設定'}。${back}`
  }
  return m.model ? `已回到登記 ${m.model}。` : '已清除暫時改用，登記為 CLI 預設。'
}

type Pane = ReturnType<typeof modelPane>
type Receipt = { onsenId: string; conversationId: string; held: boolean; why?: string }
type Notice = { text: string; key: string; receipt?: Receipt; retryAt?: number; issue?: string }
const factSources = { telegram: 'tg-model', tmux: 'tmux-model' } as const
type ModelFact = { model: string; at: string; source: typeof factSources[keyof typeof factSources] }
type LegacyFact = { model: string; at: string; source: 'tmux-statusline'; selection: string }
type Job = {
  id: string; writerVersion: string; decisionId?: string; claimed?: boolean; returnToTier?: boolean; target: string; previous: string | null; source: keyof typeof factSources; since: number
  attempts: number; typed: number; restart?: number; halted?: boolean; submittedPane?: string; submittedPath?: string; submittedBinding?: string
  answer?: { typed: number; at: number }; waitAck?: boolean; confirmedLabel?: string; globalBefore?: string | null; initialModel?: string
  fence?: TranscriptMark; proof?: { path: string; model: string; at: number }
}
type ModelIO = {
  workspace: string; stateDir: string; wallDir: string; tmux: string; agent: string
  pane: () => Promise<Pane | null>; transcript: () => string | null; startupTranscript?: () => string | null
  // Recheck the same empty prompt and decision immediately before sending the command.
  type: (target: string, submit: () => boolean, pane: Pane) => Promise<boolean | string | { press: string }>
  key: (key: 'Escape' | 'Enter', pane: Pane, press: string | undefined, sentAt: number) => Promise<void>
  limit: (pane: string) => Promise<void>; occupied: () => boolean
  notify: (message: string, key: string, receipt?: Receipt) => Promise<void | Receipt>; log: (message: string) => void; now?: () => number
  globalModel?: () => string | null; restoreGlobal?: (before: string | null, selected: string, target: string) => void
}
const VERIFY_MS = 15_000
const DELIVERY_RETRY_MS = 15_000

export class ModelReconciler {
  private readonly manifest: string
  private readonly checkpoint: string
  private readonly factPath: string
  private readonly transcript = new ModelTranscript()
  private job: Job | null = null
  private lastFact: ModelFact | LegacyFact | null = null
  private alias: { selection: string; model: string } | null = null
  private notices: Notice[] = []
  private discrepancy: string | null = null
  private settledId?: string
  private legacyJob?: Pick<Job, 'target' | 'decisionId'>
  private handledOrders: string[] = []
  // Confirmation authority exists only for a successful send in this process.
  private confirmation?: { job: Job; paneId: string; binding?: string; press?: string; sawPicker?: boolean }
  private screen = '主對話那一格讀不到'
  private active = false
  private lastIdle = false
  private lastError = ''
  private hintFor = ''
  private readonly started: number
  private readonly startupMark?: TranscriptMark
  private manualWait?: { path: string; ino: number; at: number; pos: number }
  constructor(private d: ModelIO) {
    this.started = this.now()
    this.startupMark = markTranscript(d.startupTranscript?.() ?? d.transcript())
    this.manifest = join(d.workspace, '.cc-agent.json')
    this.checkpoint = join(d.stateDir, 'model-reconcile.json')
    this.factPath = join(d.wallDir, wallKey(d.tmux) + '.model.json')
    try {
      const state = JSON.parse(readFileSync(this.checkpoint, 'utf8'))
      if (state.tmux === d.tmux) {
        this.transcript.restoreSubmissions(state.submissions)
        this.discrepancy = state.discrepancy ?? null
        if (state.writerVersion === jobWriterVersion) this.manualWait = state.manualWait
        this.settledId = state.settledId
        this.legacyJob = state.legacyJob
        if (Array.isArray(state.handledOrders)) this.handledOrders = state.handledOrders
        if (Array.isArray(state.notices)) this.notices = state.notices.filter((n: Notice) => typeof n?.key === 'string' && typeof n.text === 'string' && !n.key.endsWith(':manual-waiting') && !n.text.includes('tmux 手動切換。'))
        const j = state.job ?? state  // earlier checkpoints stored the pending job at the top level
        if (validModel(j.target) && Number.isFinite(j.since) && Object.hasOwn(factSources, j.source)) {
          if (j.writerVersion === jobWriterVersion) this.job = j
          else if (j.source === 'telegram' && !j.halted) {
            this.legacyJob = { target: j.target, decisionId: j.decisionId }
            this.notices = this.notices.filter(n => n.key !== j.id + ':waiting')
          } else if (j.halted && j.decisionId) this.settledId = j.decisionId
        }
        if (validModel(state.alias?.model) && aliasSelection.test(state.alias.selection)) this.alias = state.alias
      }
    } catch {}
    try {
      const fact = JSON.parse(readFileSync(this.factPath, 'utf8'))
      this.lastFact = fact
      // Older facts carried the CLI selection. Keep that resolution private across the upgrade.
      if (!this.alias && validModel(fact.model) && aliasSelection.test(fact.selection)) {
        this.alias = { selection: fact.selection, model: fact.model }
      }
    } catch {}
  }
  private now(): number { return this.d.now?.() ?? Date.now() }
  private registration(text = readFileSync(this.manifest, 'utf8')): ModelSettings {
    const obj = JSON.parse(text)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || (obj.tmux_session && obj.tmux_session !== this.d.tmux)) {
      throw new Error('.cc-agent.json 與這個 tmux 不符')
    }
    return obj
  }
  private pollingSettings(): ModelSettings {
    const text = readFileSync(this.manifest, 'utf8'), m = this.registration(text)
    if (m.model_override && restartModel(m.model_override) !== m.model_override) {
      m.model_override = restartModel(m.model_override)
      if (m.model_override === m.model) delete m.model_override
      if (!writeJsonAtomic(this.manifest, m, text)) throw Error('.cc-agent.json 正在變更')
    }
    return m
  }
  async observed(): Promise<string | null> { return this.transcript.read(this.d.transcript())?.current?.model ?? null }
  settings(): Readonly<ModelSettings> {
    const { model, model_override } = this.registration()
    return { model, model_override }
  }
  private ownsDecision(j: Job, m: ModelSettings): boolean {
    return decisionTime(m) === j.since && m.model_decision_id === j.decisionId
  }
  // The complete job is durable before this stamp. The confirmed override is left in place.
  private claim(j: Job): boolean {
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), m = this.registration(text)
      if (this.ownsDecision(j, m)) {
        if (!j.claimed) { j.claimed = true; this.save() }
        return true
      }
      if (j.claimed || decisionOrder(m, j.since, j.decisionId) !== 'newer') return false
      m.model_decided_at = new Date(j.since).toISOString()
      if (j.decisionId) m.model_decision_id = j.decisionId
      else delete m.model_decision_id
      if (writeJsonAtomic(this.manifest, m, text)) { j.claimed = true; this.save(); return true }
    }
    throw Error('.cc-agent.json 正在變更')
  }
  private finishSelection(j: Job, model: string): ModelSettings | null {
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), m = this.registration(text)
      if (!this.ownsDecision(j, m)) return null
      const value = restartModel(j.target)
      if (j.returnToTier || value === m.model || (m.model && selectionMatches(m.model, model))) delete m.model_override
      else m.model_override = value
      if (writeJsonAtomic(this.manifest, m, text)) return m
    }
    throw Error('.cc-agent.json 正在變更')
  }
  private recoveryScreen(m: ModelSettings): string {
    const current = this.transcript.read(this.d.transcript())?.current
    if (!current) return ''
    this.discrepancy = JSON.stringify([current.model, m.model ?? null, m.model_override ?? null])
    return `主對話目前是 ${current.model}，登記 ${m.model ?? '未設定'}，暫時改用 ${m.model_override ?? '未設定'}。`
  }
  private recover(m: ModelSettings): void {
    const id = m.model_decision_id
    if (this.legacyJob) {
      const old = this.legacyJob
      this.legacyJob = undefined
      this.settledId = id
      const ids = [...new Set([old.decisionId, id].filter(Boolean))].join('、')
      this.enqueue(`⚠️ ${this.d.agent} 這幾條在換版前沒做成：/model ${old.target}${ids ? '（訊息 '+ids+'）' : ''}。${this.recoveryScreen(m)}要的話再送一次。`, 'upgrade:'+(ids || old.target))
    } else if (id && id !== this.settledId && id !== this.job?.decisionId) {
      this.settledId = id
      if (this.job && !this.job.decisionId && this.job.since === decisionTime(m)) { this.job = null; this.confirmation = undefined }
      this.enqueue(`⚠️ ${this.d.agent} 訊息 ${id} 的換模待辦不完整，無法確認做成。${this.recoveryScreen(m)}請重新送一次 /model。`, 'incomplete:'+id)
    }
  }
  get pending(): string | null { return this.job?.halted ? null : this.job?.target ?? null }
  ownsPicker(paneId?: string): boolean {
    const c = this.confirmation
    return !!c && c.job === this.job && !c.job.halted && !(c.job.attempts >= 2 && this.now() - c.job.typed >= VERIFY_MS) && c.paneId === paneId &&
      c.job.submittedPath === this.d.transcript()
  }
  // No picker on a frame can simply mean that Claude has not drawn it yet.
  // Keep the capability through that gap. A key still requires a fresh, owned, visible question.
  private observeConfirmation(p: Pane | null, path: string | null): void {
    const c = this.confirmation
    if (!c) return
    const records = this.transcript.read(path)
    const local = records?.localPos
    const ours = records?.command?.pos === local && records?.command?.injected &&
      path && this.transcript.ownsCommand(path, local!, c.job.typed)
    if (this.job !== c.job || (path && c.job.submittedPath !== path) ||
        (local && this.transcript.after(c.job.fence, local) && !ours) ||
        (p && (p.paneId !== c.paneId || p.binding !== c.binding || p.modelPress !== c.press ||
          p.observedInput || p.turn || (p.activityAt ?? 0) >= Math.floor(c.job.typed / 1000) * 1000 ||
          (p.visibleMenu && p.picker?.command !== '/model') ||
          (p.idle && c.sawPicker)))) {
      this.confirmation = undefined
    } else if (p?.picker?.command === '/model') c.sawPicker = true
  }
  private save(): void {
    const submissions = this.transcript.submissions
    if (this.job || this.alias || this.discrepancy || this.manualWait || this.legacyJob || this.settledId ||
        this.handledOrders.length || submissions.length || this.notices.length) {
      writeJsonAtomic(this.checkpoint, {
        tmux: this.d.tmux, writerVersion: jobWriterVersion, settledId: this.settledId, legacyJob: this.legacyJob,
        handledOrders: this.handledOrders, job: this.job, alias: this.alias, discrepancy: this.discrepancy,
        manualWait: this.manualWait, notices: this.notices, submissions,
      })
    } else rmSync(this.checkpoint, { force: true })
  }
  private begin(target: string, previous: string, source: Job['source'], since: number, init: Partial<Job>): Job {
    if (this.job?.decisionId) this.settledId = this.job.decisionId
    if (this.job?.source === 'telegram' && !this.job.halted) {
      this.notices.push({ key: this.job.id + ':failure', text: `⚠️ ${this.d.agent} 原先換到 ${this.job.target} 未確認，已由較新的選擇取代。` })
    }
    this.confirmation = undefined
    this.transcript.supersede()
    this.job = { id: randomUUID(), writerVersion: jobWriterVersion, target, previous, source, since, attempts: 0, typed: 0, ...init }
    this.lastIdle = false
    this.save()
    return this.job
  }
  async request(value: string | null, at = this.now(), id?: string): Promise<boolean> {
    if (value !== null && !validModel(value)) throw Error('請給一個模型代號')
    let m = this.registration()
    this.recover(m)
    if (this.job && !this.job.claimed && this.claim(this.job)) m = this.registration()
    const target = value ?? (m.model || 'default')
    if (!validModel(target)) throw Error('.cc-agent.json 的登記 model 不是有效模型代號')
    if (id && this.handledOrders.includes('order:'+id)) return false
    const order = decisionOrder(m, at, id)
    if (order !== 'newer') {
      if (order === 'same') return false
      const key = 'order:' + (id ?? at + ':' + target)
      if (!this.handledOrders.includes(key)) {
        this.handledOrders = [...this.handledOrders.slice(-63), key]
        const prior = order === 'unknown' ? this.job : null
        if (prior) {
          this.settledId = prior.decisionId
          this.job = null
          this.confirmation = undefined
          this.transcript.supersede()
        }
        this.enqueue(`⚠️ ${this.d.agent} 無法確認 /model ${target} 比${prior ? '原先的 /model '+prior.target : '目前決定'}更新，${prior ? '兩條均未確認。' : ''}已保留現場。請重新選擇模型。`, key)
      }
      await this.tick()
      return false
    }
    if (id) this.handledOrders = [...this.handledOrders.slice(-63), 'order:'+id]
    const path = this.d.transcript()
    const j = this.begin(target, effectiveModel(m), 'telegram', at, { decisionId: id, returnToTier: value === null,
      fence: markTranscript(path), initialModel: this.transcript.read(path)?.current?.model })
    if (!this.claim(j)) { this.stop(j, '已有別的決定，請重新選擇。'); return false }
    await this.tick()
    return true
  }
  private enqueue(text: string, key: string): void {
    this.notices.push({ text, key })
    this.save()
  }
  private wait(j: Job, reason: string): void {
    if (j.source !== 'telegram' || j.waitAck || j.halted) return
    j.waitAck = true
    this.enqueue(`🕐 ${this.d.agent} 正在等${reason}，等完就換 ${j.target}。`, `${j.id}:waiting`)
  }
  private stop(j: Job, reason: string): void {
    if (j.halted) return
    j.halted = true
    this.enqueue(`⚠️ ${this.d.agent} 換到 ${j.target} 未確認。${reason}`, `${j.id}:failure`)
  }
  private async deliver(): Promise<void> {
    for (const n of [...this.notices]) {
      if ((n.retryAt ?? 0) > this.now()) continue
      try {
        const receipt = await this.d.notify(n.text, n.key, n.receipt)
        if (receipt && receipt.held) {
          n.receipt = receipt
          throw new Error(`Onsen ${receipt.onsenId} 等待投遞（${receipt.why ?? 'pending'}）`)
        }
        this.notices.splice(this.notices.indexOf(n), 1)
      } catch (e) {
        const issue = e instanceof Error ? e.message : String(e)
        n.retryAt = this.now() + DELIVERY_RETRY_MS
        if (issue !== n.issue) { n.issue = issue; this.d.log(issue) }
      }
      this.save()
    }
  }
  private publishFact(j: Job, proof: ModelEvidence, path: string): void {
    const model = proof.model
    const before = j.initialModel ?? (j.source === 'telegram' ? null : j.previous)
    if (before && selectionMatches(before, model)) return
    if (!before && j.previous === j.target && !j.attempts) return
    // Use the timestamp in the transcript. Catch-up after a wall or a failed notification must not refresh it.
    if (j.proof?.model !== model || j.proof.path !== path) j.proof = { path, model, at: proof.at }
    const fact: ModelFact = { model, at: new Date(j.proof.at).toISOString(), source: factSources[j.source] }
    const last = this.lastFact
    if (last?.at === fact.at && last.model === model && last.source === fact.source) return
    this.save()
    mkdirSync(dirname(this.factPath), { recursive: true })
    writeJsonAtomic(this.factPath, fact)
    this.lastFact = fact
  }
  async tick(): Promise<void> {
    if (this.active) return
    this.active = true
    try {
      try { await this.step(); this.lastError = '' } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        if (reason !== this.lastError) { this.d.log(reason); this.lastError = reason }
        if (this.job) this.wait(this.job, reason)
      }
      if (this.job?.typed && this.now() - this.job.typed >= VERIFY_MS) {
        const twice = this.job.attempts >= 2
        const answer = this.job.answer
        const verifyingAnswer = answer?.typed === this.job.typed && this.now() - answer.at < VERIFY_MS
        if (twice || (!this.confirmation && !this.lastIdle && !verifyingAnswer)) this.stop(this.job, `${twice ? '兩次送出後' : '送出後'}仍缺少主對話證據，需要你處理。目前畫面：${this.screen}。請核對後重選，需要重開時請送 /restart。`)
      }
      await this.deliver()
    } finally { this.active = false }
  }
  private async step(): Promise<void> {
    const wasIdle = this.lastIdle
    this.lastIdle = false
    this.screen = '主對話那一格讀不到'
    const p = await this.d.pane()
    if (p) this.screen = (p.picker ? `${p.picker.command} 確認框（${p.picker.target || '目標不明'}）` : p.menuTitle) || p.typing || p.turn || (p.idle ? '主對話輸入框' : '尚未辨明')
    const stable = !!p?.idle && wasIdle
    this.lastIdle = !!p?.idle
    if (p?.menu === 'usage_limit_options') {
      if (this.job) this.wait(this.job, '上限選單收起')
      await this.d.limit(p.text)
    }
    let settings = this.pollingSettings(), target = effectiveModel(settings)
    this.recover(settings)
    if (this.job && (!this.job.claimed || !this.ownsDecision(this.job, settings))) {
      if (this.claim(this.job)) settings = this.registration()
      else {
        if (this.job.source === 'telegram') this.stop(this.job, '登記已有別的決定，請重新選擇。')
        this.job = null; this.confirmation = undefined; this.save()
      }
    }
    if (this.job?.returnToTier && (settings.model || 'default') !== this.job.target) {
      this.stop(this.job, '等候期間登記模型已變更，請重新選擇。')
      this.settledId = this.job.decisionId
      this.job = null; this.confirmation = undefined; this.save()
    }
    const path = this.d.transcript()
    const records = this.transcript.read(path)
    this.observeConfirmation(p, path)
    const current = records?.current, cmd = records?.command
    if (records && this.lastFact && (!current || !validModel(this.lastFact.model) ||
        !selectionMatches(this.lastFact.model, current.model) || current.at < Date.parse(this.lastFact.at))) {
      // Older daemons could date a fact from a footer after a wall. The main transcript must support both the model and its confirmation time.
      rmSync(this.factPath, { force: true }); this.lastFact = null
    }
    if (this.job?.proof && current && !selectionMatches(this.job.proof.model, current.model)) { delete this.job.proof; this.save() }
    const waitingManual = !!cmd && this.manualWait?.path === path && this.manualWait.pos === cmd.pos &&
      this.manualWait.at === cmd.at && this.manualWait.ino === markTranscript(path)?.ino
    const startedHere = cmd && (cmd.at > this.started || (cmd.at === this.started && !!this.startupMark)) && this.transcript.after(this.startupMark, cmd.start + 1)
    if (path && cmd && !cmd.injected && (startedHere || waitingManual) && cmd.at > Math.max(decisionTime(settings), this.job?.since ?? 0)) {
      if (!cmd.proof) {
        const mark = markTranscript(path)
        if (!waitingManual && mark) {
          this.manualWait = { path, ino: mark.ino, at: cmd.at, pos: cmd.pos }
          this.save()
        }
        if (this.job) this.wait(this.job, '終端機 /model 的結果')
        return
      }
      if (cmd.proof && current && selectionMatches(cmd.proof.model, current.model) && decisionOrder(settings, cmd.at) === 'newer') {
        const chosen = cmd.value || cmd.proof.model
        const j = this.begin(chosen, effectiveModel(settings), 'tmux', cmd.at, {initialModel: cmd.before, submittedPath: path})
        if (!this.claim(j)) { this.job = null; this.save(); return }
        settings = this.registration()
      }
    }
    if (this.manualWait && records && (!waitingManual || cmd?.proof)) { this.manualWait = undefined; this.save() }
    if (this.job) target = this.job.target
    if (!validModel(target)) return
    if (this.transcript.catchingUp) {
      if (this.job) this.wait(this.job, '主對話紀錄讀完')
      return
    }
    const j = this.job, isAlias = aliasSelection.test(target)
    if (path && records?.failure && j?.typed && this.transcript.ownsCommand(path, records.failure.command.pos, j.typed)) {
      this.stop(j, '這次 /model 的主紀錄回報錯誤，需要你處理。請核對後重新指定。')
      return
    }
    const submittedPath = j?.submittedPath ?? j?.fence?.path
    const sameSession = !submittedPath || submittedPath === path
    const sameSelection = !!cmd && cmd.value.toLowerCase() === target.toLowerCase()
    const learned = sameSelection ? cmd.proof?.model : null
    const expected = isAlias ? learned ?? j?.confirmedLabel ?? (this.alias?.selection === target ? this.alias.model : target) : target
    const matches = current && selectionMatches(expected, current.model)
    if (matches && path) {
      if (this.discrepancy) { this.discrepancy = null; this.save() }
      const manual = j?.source === 'tmux'
      const applied = cmd?.proof && (sameSelection || manual) && selectionMatches(cmd.proof.model, current.model) ? cmd.proof : null
      const freshCommand = j && applied && sameSession && (manual || (j.typed && cmd!.injected &&
        this.transcript.ownsCommand(path, cmd!.pos, j.typed) && this.transcript.after(j.fence, cmd!.pos)))
      const interveningLocal = j && records?.localPos && this.transcript.after(j.fence, records.localPos) &&
        !(cmd?.injected && this.transcript.ownsCommand(path, cmd.pos, j.typed))
      const freshRun = j?.typed && !interveningLocal && sameSession && current.kind === 'run' && current.at >= j.typed &&
        this.transcript.sinceSubmission(j.fence, current.start) && (!cmd?.injected || !this.transcript.ambiguous(path, cmd.pos, j.since))
      const proof = freshCommand ? applied : freshRun ? current : null
      const verified = proof && (aliasSelection.test(target) && (freshCommand || j?.confirmedLabel)
        ? modelWindow(target) === proof.window : provenSelection(target, proof))
      if (!j || verified) {
        const alias = isAlias ? { selection: target, model: current.model } : null
        if (alias?.selection !== this.alias?.selection || alias?.model !== this.alias?.model) { this.alias = alias; this.save() }
        if (j && proof) {
          const confirmed = this.finishSelection(j, current.model)
          if (!confirmed) return
          this.publishFact(j, proof, path)
          if (j.globalBefore !== undefined) this.d.restoreGlobal?.(j.globalBefore, current.model, target)
          this.job = null
          this.confirmation = undefined
          this.settledId = j.decisionId
          if (!manual && !j.halted) {
            const shown = current.model + (proof.window ? '[' + proof.window + ']' : '')
            this.enqueue(`✅ ${this.d.agent} 現在是 ${shown}。\n${selectionNote(confirmed)}`, `${j.id}:result`)
          } else this.save()
        }
        return
      }
    }
    if (!j) {
      const knownTarget = !/^(default|opusplan)(?:\[1m\])?$/i.test(expected)
      if ((settings.model_override || settings.model) && knownTarget && current && !matches) {
        const conflict = cmd?.injected && path && cmd.at > decisionTime(settings) && this.transcript.ambiguous(path, cmd.pos, decisionTime(settings))
          ? '這筆 /model 可能是延遲的舊送鍵或後來的手動選擇。請重新指定要用的模型。' : ''
        const fields: Array<string | number | null> = [current.model, settings.model ?? null, settings.model_override ?? null]
        if (conflict) fields.push(cmd!.pos)
        const signature = JSON.stringify(fields)
        if (this.discrepancy !== signature) {
          this.discrepancy = signature
          this.enqueue(`⚠️ ${this.d.agent} 主對話目前是 ${current.model}，登記 ${settings.model ?? '未設定'}，暫時改用 ${settings.model_override ?? '未設定'}。已保留現場。${conflict}`, `difference:${randomUUID()}`)
        }
      }
      return
    }
    if (j.halted || (j.attempts >= 2 && this.now() - j.typed >= VERIFY_MS)) return
    if (j.restart || j.source === 'tmux') { this.wait(j, '主對話紀錄確認'); return }
    if (!p || !path) { this.wait(j, !p ? '主對話 pane 上線（找不到主對話那一格）' : '主對話 transcript 上線'); return }
    if (j.typed && (!sameSession || (j.submittedPane && j.submittedPane !== p.paneId) || (j.submittedBinding && j.submittedBinding !== p.binding))) {
      this.stop(j, '主對話已改綁，原來的確認框交給人處理。請核對後重新指定。')
      return
    }
    if (this.d.occupied()) { this.wait(j, '其他 TUI 指令完成'); return }
    if (p.typing || p.turn) { this.wait(j, p.typing || `回合 ${p.turn} 結束`); return }
    if (p.picker?.command === '/model' && j.answer?.typed === j.typed) {
      if (this.now() - j.answer.at >= VERIFY_MS) this.stop(j, '需要你處理。目前畫面：'+this.screen+'。請核對後重新指定。')
      return
    }
    if (p.picker?.command === '/model' && this.ownsPicker(p.paneId)) {
      await this.confirm(j, p, path)
      return
    }
    if (!p.idle) { this.wait(j, p.menuTitle ? `選單「${p.menuTitle}」收起` : '主對話輸入框就緒'); return }
    if (j.typed && p.model && sameModel(expected, p.model) && this.hintFor !== j.id + j.typed) {
      this.hintFor = j.id + j.typed
      setTimeout(() => { void this.tick() }, 150).unref()
    }
    if (!stable || (j.attempts && this.now() - j.typed < VERIFY_MS)) return
    if (j.attempts >= 2) return
    if (!j.attempts && this.d.globalModel) j.globalBefore = this.d.globalModel()
    const attemptsBefore = j.attempts
    const submit = () => {
      if (this.job !== j || !this.ownsDecision(j, this.registration()) || this.d.transcript() !== path) return false
      const latest = this.transcript.read(path)?.command
      if (this.transcript.catchingUp || (latest && !latest.injected && latest.at > j.since && latest.pos !== cmd?.pos)) return false
      j.typed = this.now()
      j.fence = markTranscript(path)
      j.submittedPath = path
      j.submittedPane = p.paneId
      j.submittedBinding = p.binding
      j.attempts++
      this.lastIdle = false
      // Persist provenance before tmux can execute the command or a newer decision can supersede it.
      this.transcript.sent(path, target, j.typed, j.fence)
      this.save()
      return true
    }
    try {
      const sent = await this.d.type(target, submit, p)
      if (this.job !== j) return
      if (j.typed && p.paneId && (sent === true || typeof sent === 'object')) {
        this.confirmation = { job: j, paneId: p.paneId, binding: p.binding, press: typeof sent === 'object' ? sent.press : undefined }
      } else if (sent === false && j.attempts !== attemptsBefore) {
        this.stop(j, '指令送鍵未確認。請在終端機核對。')
      } else if (typeof sent === 'string') {
        this.lastIdle = false
        this.wait(j, sent)
      }
    } catch (e) {
      this.confirmation = undefined
      if (this.job === j) this.stop(j, `指令送鍵未確認（${e}）。請在終端機核對。`)
    }
  }
  private async confirm(j: Job, previous: Pane, path: string): Promise<void> {
    const picker = previous.picker!, label = picker.target
    const pane = await this.d.pane(), fresh = pane?.picker
    this.observeConfirmation(pane, path)
    if (!this.ownsPicker(pane?.paneId) || !this.transcript.read(path)) return
    if (!pane || pane.typing || pane.turn || !fresh || fresh.command !== '/model' || fresh.target !== label ||
        fresh.yesSelected !== picker.yesSelected || pane.paneId !== previous.paneId ||
        this.d.transcript() !== path || this.job !== j || !this.ownsDecision(j, this.registration())) {
      return
    }
    const key = fresh.yesSelected && pickerNamesModel(j.target, label) ? 'Enter' : 'Escape'
    j.answer = { typed: j.typed, at: this.now() }
    this.save()
    const press = this.confirmation?.press
    this.confirmation = undefined
    try { await this.d.key(key, pane, press, j.typed) } catch (e) {
      if (this.job === j) this.stop(j, `確認選單送鍵未確認（${e}）。`)
      return
    }
    if (this.job !== j) return
    if (key === 'Escape') this.stop(j, `確認選單${label ? '顯示 ' + label : '缺少目標模型'}，已按 Esc。`)
    else if (aliasSelection.test(j.target)) { j.confirmedLabel = labelModel(label!) ?? undefined; this.save() }
  }
}
