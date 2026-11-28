// The manifest's model is the owner's tier. A temporary override takes precedence at runtime and on restart.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import { regionParts, screenActivity, screenFacts } from './screen-status.ts'
import { labelModel, pickerNamesModel, sameModel, switchPicker, validModel } from './switch-picker.ts'
import { markTranscript, ModelTranscript, type TranscriptMark } from './model-transcript.ts'
import { aliasSelection, selectionMatches, type ModelEvidence } from './model-records.ts'
import { wallKey } from './usage-wall.ts'

export function modelPane(text: string, state?: { idle: boolean; turn?: string; menu?: string; typed?: boolean; attended?: boolean; activityAt?: number; humanAt?: number; binding?: string; modelPress?: string }, paneId?: string, ansi = text) {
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
  return { text, paneId, binding: state?.binding, modelPress: state?.modelPress, activityAt: state?.activityAt, humanAt: state?.humanAt, typing, model: footer ? labelModel(footer) : null, picker, menu, menuTitle,
    idle: !menu && prompt && !working && !state?.turn && !typing && facts.input_typed === false && (state?.idle ?? true),
    turn: state?.turn || (!menu && working ? '目前回合' : null) }
}

type ModelSettings = { readonly model?: string | null; model_override?: string | null; model_decided_at?: string; model_decision_id?: string }
const restartModel = (s: string) => s.replace(/\[1m\]$/i, '')
const decisionTime = (m: ModelSettings) => Date.parse(m.model_decided_at ?? '') || 0
const effectiveModel = (m: ModelSettings): string => (m.model_override ?? m.model) || 'default'
function newerDecision(m: ModelSettings, at: number, id?: string): boolean {
  const last = decisionTime(m)
  if (!Number.isFinite(at) || (id && id === m.model_decision_id)) return false
  if (id && m.model_decision_id && /^\d+$/.test(m.model_decision_id) && Math.floor(at / 1000) === Math.floor(last / 1000)) {
    return BigInt(id) > BigInt(m.model_decision_id)
  }
  return at > last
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
  id: string; decisionId?: string; target: string; previous: string | null; source: keyof typeof factSources; since: number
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
  // Confirmation authority exists only for a successful send in this process.
  private confirmation?: { job: Job; paneId: string; binding?: string; press?: string }
  private active = false
  private lastIdle = false
  private lastError = ''
  private hintFor = ''
  private readonly started: number
  private readonly startupMark?: TranscriptMark
  private manualWait?: { path: string; at: number; pos: number }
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
        this.manualWait = state.manualWait
        if (Array.isArray(state.notices)) this.notices = state.notices
        const j = state.job ?? state  // earlier checkpoints stored the pending job at the top level
        if (validModel(j.target) && Number.isFinite(j.since) && Object.hasOwn(factSources, j.source)) this.job = { ...j, target: restartModel(j.target), waitAck: j.waitAck || j.warned }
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
  private effective(): string { return effectiveModel(this.registration()) }

  /** The override and its decision time (including a clear) are one manifest write. */
  private select(value: string | null, commandAt: number, resolved?: string, id?: string) {
    if (value) value = restartModel(value)
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), settings = this.registration(text)
      if (!newerDecision(settings, commandAt, id)) return null
      const previous = effectiveModel(settings)
      if (value === null || value === settings.model || (resolved && settings.model && selectionMatches(settings.model, resolved))) {
        if (!validModel(settings.model || 'default')) throw new Error('.cc-agent.json 的登記 model 不是有效模型代號')
        delete settings.model_override
      } else {
        settings.model_override = value
      }
      settings.model_decided_at = new Date(commandAt).toISOString()
      if (id) settings.model_decision_id = id
      else delete settings.model_decision_id
      if (writeJsonAtomic(this.manifest, settings, text)) return { settings, previous }
    }
    throw new Error('.cc-agent.json 正在變更，請再送一次 /model')
  }
  /** The requested alias is resolved by this command's main transcript. A newer choice owns the manifest. */
  private finishSelection(j: Job, model: string): ModelSettings {
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), m = this.registration(text)
      if (decisionTime(m) !== j.since || m.model_decision_id !== j.decisionId || m.model_override !== restartModel(j.target) || !aliasSelection.test(restartModel(j.target)) ||
          !m.model || !selectionMatches(m.model, model)) return m
      delete m.model_override
      if (writeJsonAtomic(this.manifest, m, text)) return m
    }
    throw new Error('.cc-agent.json 正在變更')
  }
  get pending(): string | null { return this.job?.halted ? null : this.job?.target ?? null }
  ownsPicker(paneId?: string): boolean {
    const c = this.confirmation
    return !!c && c.job === this.job && !c.job.halted && c.paneId === paneId &&
      c.job.submittedPath === this.d.transcript()
  }
  private canConfirm(p: Pane | null | undefined, path: string | null): boolean {
    const c = this.confirmation
    if (!c || !p || !this.ownsPicker(p.paneId) || p.binding !== c.binding || p.modelPress !== c.press ||
        p.typing || p.turn || p.picker?.command !== '/model' || (p.activityAt ?? 0) >= Math.floor(c.job.typed / 1000) * 1000) return false
    const records = this.transcript.read(path)
    return !!records && !(records.localPos && this.transcript.after(c.job.fence, records.localPos))
  }
  private save(): void {
    const submissions = this.transcript.submissions
    if (this.job || this.alias || this.discrepancy || this.manualWait || submissions.length || this.notices.length) writeJsonAtomic(this.checkpoint, { tmux: this.d.tmux, job: this.job, alias: this.alias, discrepancy: this.discrepancy, manualWait: this.manualWait, notices: this.notices, submissions })
    else rmSync(this.checkpoint, { force: true })
  }
  private begin(target: string, previous: string | null, source: Job['source'], since: number): Job {
    this.confirmation = undefined
    this.transcript.supersede()
    this.job = { id: randomUUID(), target, previous, source, since, attempts: 0, typed: 0 }
    if (source === 'tmux' && this.alias?.selection === previous) this.job.initialModel = this.alias.model
    this.lastIdle = false
    this.save()
    return this.job
  }
  /** A null selection returns to the tier the owner has set at the time of the request. */
  async request(value: string | null, at = this.now(), messageId?: string): Promise<boolean> {
    if (value !== null && !validModel(value)) throw new Error('請給一個模型代號')
    const choice = this.select(value, at, undefined, messageId && /^\d+$/.test(messageId) ? messageId : undefined)
    if (!choice) return false
    const { settings, previous } = choice
    const target = value ?? effectiveModel(settings)
    const j = this.begin(target, previous, 'telegram', at)
    const path = this.d.transcript()
    j.decisionId = settings.model_decision_id
    j.fence = markTranscript(path)
    j.initialModel = this.transcript.read(path)?.current?.model
    this.save()
    await this.tick()
    return true
  }
  private enqueue(text: string, key: string): void {
    this.notices.push({ text, key })
    this.save()
  }
  private wait(j: Job, reason: string): void {
    if (j.waitAck || j.halted) return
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
      if (this.job && this.job.attempts >= 2 && this.now() - this.job.typed >= VERIFY_MS) {
        this.stop(this.job, '兩次送出後仍缺少主對話證據，已停止送鍵。需要重開時請送 /restart。')
      }
      await this.deliver()
    } finally { this.active = false }
  }
  private async step(): Promise<void> {
    const p = await this.d.pane()
    const stable = !!p?.idle && this.lastIdle
    this.lastIdle = !!p?.idle
    if (p?.menu === 'usage_limit_options') {
      if (this.job) this.wait(this.job, '上限選單收起')
      await this.d.limit(p.text)
    }
    let settings = this.pollingSettings(), target = effectiveModel(settings)
    if (this.job && (restartModel(this.job.target) !== restartModel(target) || decisionTime(settings) > this.job.since || (decisionTime(settings) === this.job.since && settings.model_decision_id !== this.job.decisionId))) {
      this.job = null; this.save()
    }
    const path = this.d.transcript()
    if (path && p?.humanAt && this.transcript.humanInput(path, p.humanAt)) this.save()
    const records = this.transcript.read(path)
    if (this.confirmation && !this.canConfirm(p, path)) this.confirmation = undefined
    const current = records?.current, cmd = records?.command
    if (records && this.lastFact && (!current || !validModel(this.lastFact.model) ||
        !selectionMatches(this.lastFact.model, current.model) || current.at < Date.parse(this.lastFact.at))) {
      // Older daemons could date a fact from a footer after a wall. The main transcript must support both the model and its confirmation time.
      rmSync(this.factPath, { force: true }); this.lastFact = null
    }
    if (this.job?.proof && current && !selectionMatches(this.job.proof.model, current.model)) { delete this.job.proof; this.save() }
    const waitingManual = !!cmd && this.manualWait?.path === path && this.manualWait?.pos === cmd.pos && this.manualWait.at === cmd.at
    const startedHere = cmd && (cmd.at > this.started || (cmd.at === this.started && !!this.startupMark)) && this.transcript.after(this.startupMark, cmd.pos)
    if (path && cmd && !cmd.injected && (startedHere || waitingManual) && cmd.at > Math.max(decisionTime(settings), this.job?.since ?? 0)) {
      if (!cmd.proof && !cmd.ran) {
        if (this.job) this.wait(this.job, '終端機 /model 的結果')
        else if (!waitingManual) {
          this.manualWait = { path, at: cmd.at, pos: cmd.pos }
          this.enqueue(`🕐 ${this.d.agent} 正在等終端機 /model 的結果，確認後會回報。`, `manual:${path}:${cmd.pos}:${cmd.at}`)
        }
        return
      }
      if (cmd.proof && current && selectionMatches(cmd.proof.model, current.model)) {
        const change = this.select(cmd.value || cmd.proof.model, cmd.at, cmd.proof.model)
        if (change) {
          settings = change.settings
          target = effectiveModel(settings)
          const manual = this.begin(target, change.previous, 'tmux', cmd.at)
          manual.initialModel = cmd.before ?? manual.initialModel
        }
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
    const submittedPath = j?.submittedPath ?? j?.fence?.path
    const sameSession = !submittedPath || submittedPath === path || !!j?.restart
    const sameSelection = !!cmd && restartModel(cmd.value) === restartModel(target)
    const learned = sameSelection ? cmd.proof?.model : null
    const expected = isAlias ? learned ?? j?.confirmedLabel ?? (this.alias?.selection === target ? this.alias.model : target) : target
    const matches = current && selectionMatches(expected, current.model)
    if (matches && path) {
      if (this.discrepancy) { this.discrepancy = null; this.save() }
      const since = j?.restart || j?.typed || j?.since || 0
      const applied = cmd?.proof && (sameSelection || j?.source === 'tmux') &&
        selectionMatches(cmd.proof.model, current.model) ? cmd.proof : null
      const manual = j?.source === 'tmux'
      const freshCommand = applied && sameSession && (manual || (cmd!.at >= since && this.transcript.after(j?.fence, cmd!.pos)))
      const freshRun = sameSession && current.kind === 'run' && current.at >= since && this.transcript.after(j?.fence, current.pos)
      const noChange = j && sameSession && !j.attempts && j.previous === target && j.initialModel && selectionMatches(j.initialModel, current.model)
      if (!j || freshCommand || freshRun || noChange) {
        const alias = isAlias ? { selection: target, model: current.model } : null
        if (alias?.selection !== this.alias?.selection || alias?.model !== this.alias?.model) { this.alias = alias; this.save() }
        if (j) {
          if (!noChange) this.publishFact(j, freshCommand ? { ...applied!, model: current.model } : current, path)
          settings = this.finishSelection(j, current.model)
          if (j.globalBefore !== undefined) this.d.restoreGlobal?.(j.globalBefore, current.model, target)
          const from = manual ? 'tmux 手動切換。' : ''
          this.job = null
          this.enqueue(`✅ ${this.d.agent} 現在是 ${current.model}。\n${from}${selectionNote(settings)}`, `${j.id}:result`)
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
    if (j.halted) return
    if (j.restart || j.source === 'tmux') { this.wait(j, '主對話紀錄確認'); return }
    if (!p || !path) { this.wait(j, !p ? '主對話 pane 上線（找不到主對話那一格）' : '主對話 transcript 上線'); return }
    if (j.typed && (!sameSession || (j.submittedPane && j.submittedPane !== p.paneId) || (j.submittedBinding && j.submittedBinding !== p.binding))) {
      this.stop(j, '主對話已改綁，原來的確認框交給人處理。請核對後重新指定。')
      return
    }
    if (this.d.occupied()) { this.wait(j, '其他 TUI 指令完成'); return }
    if (p.typing || p.turn) { this.wait(j, p.typing || `回合 ${p.turn} 結束`); return }
    if (p.picker?.command === '/model' && j.answer?.typed === j.typed) {
      if (this.now() - j.answer.at >= VERIFY_MS) this.stop(j, '確認選單仍在畫面上，已停止送鍵。')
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
      if (this.job !== j || restartModel(this.effective()) !== restartModel(target) || this.d.transcript() !== path) return false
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
    if (!this.canConfirm(pane, path)) { this.confirmation = undefined; return }
    if (!pane || !fresh || fresh.command !== '/model' || fresh.target !== label ||
        fresh.yesSelected !== picker.yesSelected || pane.paneId !== previous.paneId ||
        this.d.transcript() !== path || this.job !== j || restartModel(this.effective()) !== restartModel(j.target)) {
      this.confirmation = undefined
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
