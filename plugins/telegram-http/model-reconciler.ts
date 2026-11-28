// The manifest's model is the owner's tier. A temporary override takes precedence at runtime and on restart.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import { regionParts, screenActivity, screenFacts } from './screen-status.ts'
import { labelModel, sameModel, switchPicker, validModel } from './switch-picker.ts'
import { markTranscript, ModelTranscript, type TranscriptMark } from './model-transcript.ts'
import { aliasSelection, selectionMatches, type ModelEvidence } from './model-records.ts'
import { wallKey } from './usage-wall.ts'

export function modelPane(text: string, state?: { idle: boolean; turn?: string; menu?: string }, paneId?: string) {
  const { st, below, box } = regionParts(text)
  const facts = screenFacts(text, null, st)
  // Only a complete quota status line immediately under an actual prompt is a polling hint.
  const prompt = box.some(l => /^\s*❯(?:\s|$)/.test(l))
  const row = /^\s+((?:Fable|Opus|Sonnet|Haiku) \d+(?:\.\d+)+(?: \(1m context\))?|claude-[\w.-]+)(?: · (?:5h|7d) (?:100|[1-9]?\d)%)+$/i
  const tailIsChrome = below.slice(1).every(l => /^\s*(?:[⏵▶]|\? for shortcuts|esc to interrupt)/i.test(l))
  const footer = prompt && !facts.menu_open && !state?.menu && tailIsChrome ? row.exec(below[0] ?? '')?.[1] : null
  const picker = switchPicker(facts.question, facts.options)
  const menu = facts.menu_open ? facts.menu_kind ?? 'other' : state?.menu
  const working = screenActivity(st).busy || below.some(l => l.includes('Press up to edit queued messages'))
  const menuTitle = facts.menu_open ? facts.question.split('\n').at(-1)?.slice(0, 80) || facts.options[0]?.text : menu
  return { text, paneId, model: footer ? labelModel(footer) : null, picker, menu, menuTitle,
    idle: !menu && prompt && !working && (state?.idle ?? true),
    turn: !menu && (working || state?.turn) ? state?.turn || '目前回合' : null }
}

type ModelSettings = { readonly model?: string | null; model_override?: string | null; model_decided_at?: string }
const decisionTime = (m: ModelSettings) => Date.parse(m.model_decided_at ?? '') || 0
const effectiveModel = (m: ModelSettings): string => (m.model_override ?? m.model) || 'default'

function selectionNote(m: ModelSettings): string {
  if (m.model_override != null) {
    const back = m.model ? `要回到 ${m.model}，送 /model ${m.model} 或「回到登記」。` : '要恢復 CLI 預設，送「回到登記」。'
    return `暫時改用 ${m.model_override}，登記還是 ${m.model ?? '未設定'}。重開也照 ${m.model_override}。${back}`
  }
  return m.model ? `已回到登記 ${m.model}，重開也照 ${m.model}。` : '已清除暫時改用，重開也用 CLI 預設。'
}

type Pane = ReturnType<typeof modelPane>
type Notify = (message: string) => Promise<void>
const factSources = { telegram: 'tg-model', tmux: 'tmux-model' } as const
type ModelFact = { model: string; at: string; source: typeof factSources[keyof typeof factSources] }
type LegacyFact = { model: string; at: string; source: 'tmux-statusline'; selection: string }
type Job = {
  id: string; target: string; previous: string | null; source: keyof typeof factSources; since: number
  attempts: number; typed: number; restart: number; warned: boolean; detail?: string
  waitAck?: boolean; confirmedLabel?: string; globalBefore?: string | null; initialModel?: string
  fence?: TranscriptMark; proof?: { path: string; model: string; at: number }
}
type ModelIO = {
  workspace: string; stateDir: string; wallDir: string; tmux: string; agent: string
  pane: () => Promise<Pane | null>; transcript: () => string | null
  // The pane adapter rechecks both the live prompt and this decision after clearing the draft.
  type: (target: string, current: () => boolean, pane: Pane) => Promise<boolean>
  key: (key: 'Escape' | 'Enter', pane: Pane) => Promise<void>; restart: () => Promise<void>
  limit: (pane: string) => Promise<void>; occupied: () => boolean
  notify: (message: string, key: string) => Promise<void>; log: (message: string) => void; now?: () => number
  globalModel?: () => string | null; restoreGlobal?: (before: string | null, selected: string, target: string) => void
}
const VERIFY_MS = 15_000
const REPORT_MS = 60_000

export class ModelReconciler {
  private readonly manifest: string
  private readonly checkpoint: string
  private readonly factPath: string
  private readonly transcript = new ModelTranscript()
  private job: Job | null = null
  private lastFact: ModelFact | LegacyFact | null = null
  private alias: { selection: string; model: string } | null = null
  private discrepancy: string | null = null
  private active = false
  private lastIdle = false
  private answered: { typed: number; label: string | null; key: 'Enter' | 'Escape'; at: number } | null = null
  private lastError = ''
  private hintFor = ''
  constructor(private d: ModelIO) {
    this.manifest = join(d.workspace, '.cc-agent.json')
    this.checkpoint = join(d.stateDir, 'model-reconcile.json')
    this.factPath = join(d.wallDir, wallKey(d.tmux) + '.model.json')
    try {
      const state = JSON.parse(readFileSync(this.checkpoint, 'utf8'))
      if (state.tmux === d.tmux) {
        this.transcript.restoreSubmissions(state.submissions)
        this.discrepancy = state.discrepancy ?? null
        const j = state.job ?? state  // earlier checkpoints stored the pending job at the top level
        if (validModel(j.target) && Number.isFinite(j.since) && Object.hasOwn(factSources, j.source)) this.job = j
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
  async observed(): Promise<string | null> { return this.transcript.read(this.d.transcript())?.current?.model ?? null }
  settings(): Readonly<ModelSettings> {
    const { model, model_override } = this.registration()
    return { model, model_override }
  }
  private effective(): string { return effectiveModel(this.registration()) }

  /** Update only model_override. Read the tier again if the owner edits the manifest during the atomic write. */
  private select(value: string | null, commandAt: number, resolved?: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), settings = this.registration(text)
      if (!Number.isFinite(commandAt) || commandAt <= decisionTime(settings)) return null
      const previous = effectiveModel(settings)
      if (value === null || value === settings.model || (resolved && settings.model && selectionMatches(settings.model, resolved))) {
        if (!validModel(settings.model || 'default')) throw new Error('.cc-agent.json 的登記 model 不是有效模型代號')
        delete settings.model_override
      } else {
        settings.model_override = value
      }
      settings.model_decided_at = new Date(commandAt).toISOString()
      if (writeJsonAtomic(this.manifest, settings, text)) return { settings, previous }
    }
    throw new Error('.cc-agent.json 正在變更，請再送一次 /model')
  }
  /** The requested alias is resolved by this command's main transcript. A newer choice owns the manifest. */
  private finishSelection(j: Job, model: string): ModelSettings {
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = readFileSync(this.manifest, 'utf8'), m = this.registration(text)
      if (decisionTime(m) !== j.since || m.model_override !== j.target || !aliasSelection.test(j.target) ||
          !m.model || !selectionMatches(m.model, model)) return m
      delete m.model_override
      if (writeJsonAtomic(this.manifest, m, text)) return m
    }
    throw new Error('.cc-agent.json 正在變更')
  }
  get pending(): string | null { return this.job?.target ?? null }
  private save(): void {
    const submissions = this.transcript.submissions
    if (this.job || this.alias || this.discrepancy || submissions.length) writeJsonAtomic(this.checkpoint, { tmux: this.d.tmux, job: this.job, alias: this.alias, discrepancy: this.discrepancy, submissions })
    else rmSync(this.checkpoint, { force: true })
  }
  private begin(target: string, previous: string | null, source: Job['source'], since: number): Job {
    this.job = { id: randomUUID(), target, previous, source, since, attempts: 0, typed: 0, restart: 0, warned: false }
    if (source === 'tmux' && this.alias?.selection === previous) this.job.initialModel = this.alias.model
    this.lastIdle = false; this.answered = null
    this.save()
    return this.job
  }
  /** A null selection returns to the tier the owner has set at the time of the request. */
  async request(value: string | null, notify: Notify, at = this.now()): Promise<void> {
    if (value !== null && !validModel(value)) throw new Error('請給一個模型代號')
    const choice = this.select(value, at)
    if (!choice) return
    const { settings, previous } = choice
    const target = effectiveModel(settings)
    if (this.job?.target === target && previous === target && !(this.job.restart && this.job.warned)) {
      await notify(`⏳ 目標是 ${target}，登記為 ${settings.model ?? '未設定'}，正在等主對話 transcript 確認。`)
      return
    }
    const j = this.begin(target, previous, 'telegram', at)
    const path = this.d.transcript()
    j.fence = markTranscript(path)
    j.initialModel = this.transcript.read(path)?.current?.model
    this.save()
    const p = await this.d.pane()
    if (this.job !== j) return
    const pendingSelection = settings.model_override != null ? `已設定暫時改用 ${target}，登記還是 ${settings.model ?? '未設定'}` :
      `已選擇回到登記 ${settings.model ?? '（CLI 預設）'}`
    if (p?.turn) {
      j.waitAck = true; this.save()
      await notify(`🕐 ${pendingSelection}。這個回合結束就換（${p.turn}）。`)
    } else if (!p) {
      await notify(`🕐 ${pendingSelection}，正在等主對話 pane 上線。`)
    }
    await this.tick()
  }
  private async report(j: Job, reason: string): Promise<void> {
    if (j.warned || this.now() - (j.restart || j.since) < REPORT_MS) return
    await this.d.notify(`⏳ ${this.d.agent} 換模目標是 ${j.target}，${reason}（已送 /model ${j.attempts} 次，${j.restart ? '已請監控重開' : '尚未重開'}）。`, `${j.id}:waiting-${j.restart ? 'restart' : 'pane'}`)
    if (this.job === j) { j.warned = true; this.save() }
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
    try { await this.step(); this.lastError = '' } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      if (reason !== this.lastError) { this.d.log(reason); this.lastError = reason }
      if (this.job) await this.report(this.job, reason).catch(err => this.d.log(String(err)))
    } finally { this.active = false }
  }
  private async step(): Promise<void> {
    const p = await this.d.pane()
    const stable = !!p?.idle && this.lastIdle
    this.lastIdle = !!p?.idle
    if (p?.menu === 'usage_limit_options') {
      await this.d.limit(p.text)
    }
    let settings = this.registration(), target = effectiveModel(settings)
    if (this.job && this.job.target !== target) {
      this.job = null; this.save()
    }
    const path = this.d.transcript(), records = this.transcript.read(path)
    const current = records?.current, cmd = records?.command
    if (records && this.lastFact && (!current || !validModel(this.lastFact.model) ||
        !selectionMatches(this.lastFact.model, current.model) || current.at < Date.parse(this.lastFact.at))) {
      // Older daemons could date a fact from a footer after a wall. The main transcript must support both the model and its confirmation time.
      rmSync(this.factPath, { force: true }); this.lastFact = null
    }
    if (this.job?.proof && current && !selectionMatches(this.job.proof.model, current.model)) { delete this.job.proof; this.save() }
    if (cmd && !cmd.injected && cmd.at > Math.max(decisionTime(settings), this.job?.since ?? 0)) {
      if (!cmd.proof && !cmd.ran) {
        if (this.job) await this.report(this.job, '正在等終端機 /model 的結果')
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
    if (!target || !validModel(target) || this.transcript.catchingUp) return
    const j = this.job, isAlias = aliasSelection.test(target)
    const sameSession = !j?.fence || j.fence.path === path || !!j.restart
    const learned = cmd?.value === target ? cmd.proof?.model : null
    const expected = isAlias ? learned ?? j?.confirmedLabel ?? (this.alias?.selection === target ? this.alias.model : target) : target
    const matches = current && selectionMatches(expected, current.model)
    if (matches && path) {
      if (this.discrepancy) { this.discrepancy = null; this.save() }
      const since = j?.restart || j?.typed || j?.since || 0
      const applied = cmd?.proof && (cmd.value === target || j?.source === 'tmux') &&
        selectionMatches(cmd.proof.model, current.model) ? cmd.proof : null
      const manual = j?.source === 'tmux'
      const freshCommand = applied && sameSession && (manual || (cmd!.at >= since && this.transcript.after(j?.fence, cmd!.pos)))
      const freshRun = sameSession && current.kind === 'run' && current.at >= since && this.transcript.after(j?.fence, current.pos)
      const noChange = j && !j.attempts && j.previous === target && j.initialModel && selectionMatches(j.initialModel, current.model)
      if (!j || freshCommand || freshRun || noChange) {
        const alias = isAlias ? { selection: target, model: current.model } : null
        if (alias?.selection !== this.alias?.selection || alias?.model !== this.alias?.model) { this.alias = alias; this.save() }
        if (j) {
          if (!noChange) this.publishFact(j, freshCommand ? { ...applied!, model: current.model } : current, path)
          settings = this.finishSelection(j, current.model)
          if (j.globalBefore !== undefined) this.d.restoreGlobal?.(j.globalBefore, current.model, target)
          const from = manual ? 'tmux 手動切換。' : ''
          await this.d.notify(`✅ ${this.d.agent} 現在是 ${current.model}。\n${from}${selectionNote(settings)}${j.restart ? '監控已重開，主對話紀錄已確認。' : ''}`, `${j.id}:result`)
          if (this.job === j) { this.job = null; this.save() }
        }
        return
      }
    }
    if (!j) {
      if ((settings.model_override || settings.model) && current && !matches) {
        const signature = JSON.stringify([current.model, settings.model ?? null, settings.model_override ?? null])
        if (this.discrepancy !== signature) {
          await this.d.notify(`⚠️ ${this.d.agent} 主對話目前是 ${current.model}，登記 ${settings.model ?? '未設定'}，暫時改用 ${settings.model_override ?? '未設定'}。已保留現場。`, `difference:${current.at}:${signature}`)
          this.discrepancy = signature; this.save()
        }
      }
      return
    }
    if (!p || p.menu === 'usage_limit_options') {
      await this.report(j, !p ? '等候主對話 pane 或 transcript 證據' : '正在等上限選單收起')
      return
    }
    if (j.typed && p.model && sameModel(expected, p.model) && this.hintFor !== j.id + j.typed) {
      this.hintFor = j.id + j.typed
      setTimeout(() => { void this.tick() }, 150).unref()
    }
    if (this.d.occupied()) { await this.report(j, '等待其他 TUI 指令完成'); return }
    if (j.restart) { await this.report(j, j.detail || `等候重開後的主對話 transcript（目前 ${current?.model ?? '尚無證據'}）`); return }
    if (p.picker?.command === '/model') {
      await this.confirm(j, p, expected, path)
      return
    }
    this.answered = null
    if (!p.idle) {
      if (!p.turn || !j.waitAck) await this.report(j, p.turn ? `正在等 ${p.turn} 結束` : `等待輸入框（${p.menuTitle || p.menu || '尚未就緒'}）`)
      return
    }
    if (!stable || (j.attempts && this.now() - j.typed < VERIFY_MS)) return
    if (j.attempts >= 2) {
      const fresh = await this.d.pane()
      if (!fresh?.idle || fresh.paneId !== p.paneId || this.job !== j || this.effective() !== target || this.d.transcript() !== path) return
      if (this.transcript.read(path)?.current !== current || this.transcript.catchingUp) return
      j.fence = markTranscript(path); j.restart = this.now(); j.warned = false
      this.save()  // the daemon may itself be restarted before restart() returns
      try { await this.d.restart() } catch (e) { j.detail = `重開時監控回報：${e}`; if (this.job === j) this.save() }
      return
    }
    if (!j.attempts && this.d.globalModel) j.globalBefore = this.d.globalModel()
    const fence = markTranscript(path), sentAt = this.now()
    if (await this.d.type(target, () => this.job === j && this.effective() === target && this.d.transcript() === path, p)) {
      this.transcript.sent(path, target, sentAt, fence)
      if (this.job === j) {
        j.attempts++; j.typed = sentAt; j.fence = fence; this.lastIdle = false
      }
      this.save()
    }
  }
  private async confirm(j: Job, previous: Pane, expected: string, path: string | null): Promise<void> {
    const picker = previous.picker!
    if (!j.typed && j.source !== 'telegram') return
    const label = picker.target
    const matches = !label || sameModel(expected, label) || aliasMatches(j.target, label)
    let key: 'Enter' | 'Escape' = j.typed && picker.yesSelected && matches ? 'Enter' : 'Escape'
    const last = this.answered
    if (last && last.typed === j.typed && last.label === label) {
      if (last.key === 'Escape' || (key === 'Enter' && this.now() - last.at < VERIFY_MS)) {
        await this.report(j, `等待確認選單收起（${label ?? 'Switch model?'}，已按 ${last.key}）`)
        return
      }
      key = 'Escape'  // a confirmed dialog that stayed on screen; return to the prompt before retrying
    }
    const pane = await this.d.pane(), fresh = pane?.picker
    if (!fresh || fresh.command !== '/model' || fresh.target !== label || fresh.yesSelected !== picker.yesSelected ||
        pane.paneId !== previous.paneId || this.d.transcript() !== path || this.job !== j || this.effective() !== j.target) return
    if (key === 'Enter') {
      if (label && aliasMatches(j.target, label)) j.confirmedLabel = labelModel(label) ?? undefined
      this.save()
    }
    await this.d.key(key, pane!)
    this.answered = { typed: j.typed, label, key, at: this.now() }
  }

}

function aliasMatches(value: string, label: string): boolean {
  if (value === 'default') return /\s\(default\)$/i.test(label) && !!labelModel(label)
  const family = /^(opus|fable|haiku|sonnet)(?:\[1m\])?$/i.exec(value)?.[1]
  return !!family && labelModel(label)?.startsWith(`claude-${family.toLowerCase()}-`) === true
}
