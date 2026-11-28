// The manifest is the supervisor's input. The checkpoint tracks pending work
// and the concrete model last confirmed for a registered CLI alias.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeJsonAtomic } from './atomic-json.ts'
import { regionParts, screenActivity, screenFacts } from './screen-status.ts'
import { labelModel, sameModel, switchPicker, validModel } from './switch-picker.ts'
import { ModelTranscript } from './model-transcript.ts'
import { wallKey } from './usage-wall.ts'

export function modelPane(text: string, state?: { idle: boolean; turn?: string; menu?: string }) {
  const { st, below, box } = regionParts(text)
  const facts = screenFacts(text, null, st)
  // A model mentioned in output, an echo, a draft or the startup banner is never evidence.
  const footer = below.map(s => /^\s*((?:Fable|Opus|Sonnet|Haiku) \d+(?:\.\d+)*(?: \(1m context\))?|claude-[\w.-]+)(?=\s*(?:·|$))/i.exec(s)?.[1]).findLast(Boolean)
  const picker = switchPicker(facts.question, facts.options)
  const menu = facts.menu_open ? facts.menu_kind ?? 'other' : state?.menu
  const working = screenActivity(st).busy || below.some(l => l.includes('Press up to edit queued messages'))
  const prompt = box.some(l => /^\s*❯(?:\s|$)/.test(l))
  const menuTitle = facts.menu_open ? facts.question.split('\n').at(-1)?.slice(0, 80) || facts.options[0]?.text : menu
  return { text, model: footer ? labelModel(footer) : null, picker, menu, menuTitle,
    idle: !menu && prompt && !working && (state?.idle ?? true),
    turn: !menu && (working || state?.turn) ? state?.turn || '目前回合' : null }
}

type Pane = ReturnType<typeof modelPane>
type Notify = (message: string) => Promise<void>
const factSources = { telegram: 'tg-model', tmux: 'tmux-model', drift: 'revert-to-registration' } as const
const aliasSelection = /^(default|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?$/i
type ModelFact = { model: string; at: string; source: typeof factSources[keyof typeof factSources] }
type LegacyFact = { model: string; at: string; source: 'tmux-statusline'; selection: string }
type Job = {
  id: string; target: string; previous: string | null; source: keyof typeof factSources; since: number
  attempts: number; typed: number; restart: number; warned: boolean; detail?: string
  waitAck?: boolean; confirmedLabel?: string; globalBefore?: string | null; confirmedAt?: string; initialModel?: string
}
type ModelIO = {
  workspace: string; stateDir: string; wallDir: string; tmux: string; agent: string
  pane: () => Promise<Pane | null>; transcript: () => string | null
  // The pane adapter rechecks both the live prompt and this decision after clearing the draft.
  type: (target: string, current: () => boolean) => Promise<boolean>
  key: (key: 'Escape' | 'Enter') => Promise<void>; restart: () => Promise<void>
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
  private active = false
  private lastIdle = false
  private answered: { typed: number; label: string | null; key: 'Enter' | 'Escape'; at: number } | null = null
  private lastError = ''
  constructor(private d: ModelIO) {
    this.manifest = join(d.workspace, '.cc-agent.json')
    this.checkpoint = join(d.stateDir, 'model-reconcile.json')
    this.factPath = join(d.wallDir, wallKey(d.tmux) + '.model.json')
    try {
      const state = JSON.parse(readFileSync(this.checkpoint, 'utf8'))
      if (state.tmux === d.tmux) {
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
  private registration() {
    const obj = JSON.parse(readFileSync(this.manifest, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || (obj.tmux_session && obj.tmux_session !== this.d.tmux)) {
      throw new Error('.cc-agent.json 與這個 tmux 不符')
    }
    return obj
  }
  async observed(): Promise<string | null> { return (await this.d.pane())?.model ?? null }
  pin(): string | null { return this.registration().model || null }
  get pending(): string | null { return this.job?.target ?? null }
  private save(): void {
    if (this.job || this.alias) writeJsonAtomic(this.checkpoint, { tmux: this.d.tmux, job: this.job, alias: this.alias })
    else rmSync(this.checkpoint, { force: true })
  }
  private begin(target: string, previous: string | null, source: Job['source']): Job {
    this.job = { id: randomUUID(), target, previous, source, since: this.now(), attempts: 0, typed: 0, restart: 0, warned: false }
    if (source === 'tmux' && this.alias?.selection === previous) this.job.initialModel = this.alias.model
    this.lastIdle = false; this.answered = null
    this.save()
    return this.job
  }
  /** Register synchronously, before the first look at a busy or unavailable pane. */
  async request(target: string, notify: Notify): Promise<void> {
    if (!validModel(target)) throw new Error('請給一個模型代號')
    const obj = this.registration(), previous = obj.model ?? null
    if (previous !== target) writeJsonAtomic(this.manifest, { ...obj, model: target })
    if (this.job?.target === target && previous === target && !(this.job.restart && this.job.warned)) {
      await notify(`⏳ 已登記 ${target}，正在等主對話狀態列確認。`)
      return
    }
    const j = this.begin(target, previous, 'telegram')
    const p = await this.d.pane()
    if (this.job !== j) return
    if (p?.turn) {
      j.waitAck = true; this.save()
      await notify(`🕐 登記從 ${previous ?? '未設定'} 改成 ${target}；這個回合結束就換（${p.turn}）。`)
    } else if (!p) {
      await notify(`🕐 登記從 ${previous ?? '未設定'} 改成 ${target}，正在等主對話 pane 上線。`)
    }
    await this.tick()
  }
  private async report(j: Job, reason: string): Promise<void> {
    if (j.warned || this.now() - (j.restart || j.since) < REPORT_MS) return
    await this.d.notify(`⏳ ${this.d.agent} 已登記 ${j.target}，${reason}（已送 /model ${j.attempts} 次，${j.restart ? '已請監控重開' : '尚未重開'}）。`, `${j.id}:waiting-${j.restart ? 'restart' : 'pane'}`)
    if (this.job === j) { j.warned = true; this.save() }
  }
  private publishFact(j: Job, observed: string): void {
    const model = /^claude-/i.test(j.target) && sameModel(j.target, observed)
      ? j.target.toLowerCase().replace(/\[\d+[mk]\]$/, '') : observed
    const before = j.initialModel ?? (j.source === 'telegram' ? null : j.previous)
    if (before && sameModel(before, model)) return
    if (!before && j.previous === j.target && !j.attempts) return
    // A retry, including a daemon restart after the rename, must keep the original confirmation time.
    const last = this.lastFact
    const legacyConfirmation = last?.source === 'tmux-statusline' && last.selection === j.target &&
      last.model === model && Date.parse(last.at) >= j.since
    j.confirmedAt ??= legacyConfirmation ? last.at : new Date(this.now()).toISOString()
    const fact: ModelFact = { model, at: j.confirmedAt, source: factSources[j.source] }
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
      if (this.job) await this.report(this.job, '正在等上限選單收起')
      return
    }
    if (!p) {
      if (this.job) await this.report(this.job, this.job.detail || '等候主對話 pane 上線')
      return
    }
    const obj = this.registration()
    let target = obj.model as string | undefined
    if (this.job && this.job.target !== target) { this.job = null; this.save() }
    const path = this.d.transcript()
    const cmd = this.transcript.read(path)
    // Only a command newer than the registration can supersede it. Until the
    // first real turn corroborates a manual change, do not type over the user.
    if (cmd && !cmd.injected && cmd.at > Math.max(statSync(this.manifest).mtimeMs, this.job?.source === 'telegram' ? this.job.since : 0)) {
      const value = cmd.value || cmd.selected
      const selected = cmd.selected || (cmd.ran && value && aliasMatches(value, cmd.ran) ? cmd.ran : value)
      if (value && selected && p.model && (sameModel(selected, p.model) || (!cmd.selected && aliasMatches(value, p.model))) && value !== target &&
          (sameModel(value, selected) || aliasMatches(value, selected) || value === 'default')) {
        if (!cmd.ran) return
        if (sameModel(cmd.ran, p.model)) {
          writeJsonAtomic(this.manifest, { ...obj, model: value })
          this.begin(value, target ?? null, 'tmux')
          target = value
        }
      }
    }
    if (!target || !validModel(target)) return
    const learned = cmd?.value === target ? cmd.selected : null
    const resolved = sameModel(target, p.model ?? '') ? target : this.job?.confirmedLabel ?? learned ??
      (this.alias?.selection === target ? this.alias.model : target)
    // A concrete id always takes precedence over stdout or an earlier fact.
    const isAlias = aliasSelection.test(target)
    const expected = isAlias ? resolved : target
    const j = this.job
    // Different CLI spellings can select the same API model. Capture the footer
    // before the first submission so such a request cannot postdate a new wall.
    if (j?.source === 'telegram' && !j.initialModel && !j.attempts && !j.restart && !j.confirmedAt && p.model && !p.menu) {
      j.initialModel = p.model
      this.save()
    }
    if (!p.menu && p.model && sameModel(expected, p.model)) {
      const alias = isAlias ? { selection: target, model: p.model } : null
      if (alias?.selection !== this.alias?.selection || alias?.model !== this.alias?.model) {
        this.alias = alias
        this.save()
      }
      if (j) {
        this.publishFact(j, p.model)
        if (j.globalBefore !== undefined) this.d.restoreGlobal?.(j.globalBefore, p.model, target)
        const from = j.source === 'drift' ? `偵測到狀態列偏離登記，已從 ${j.previous} 換回。` :
          `${j.source === 'tmux' ? 'tmux 手動切換，' : ''}登記從 ${j.previous ?? '未設定'} 改成 ${target}。`
        await this.d.notify(`✅ ${this.d.agent} 現在是 ${p.model}，登記也是，重開也是。\n${from}${j.restart ? '監控已重開，狀態列已確認。' : ''}`, `${j.id}:result`)
        if (this.job === j) { this.job = null; this.save() }
      }
      return
    }
    if (!j) {
      if (!p.model || p.menu) return
      this.begin(target, p.model, 'drift')
      return
    }
    if (this.d.occupied()) { await this.report(j, '等待其他 TUI 指令完成'); return }
    if (j.restart) { await this.report(j, j.detail || `等候重開後的狀態列（目前 ${p.model ?? p.menu ?? '尚未顯示'}）`); return }
    if (p.picker?.command === '/model') {
      await this.confirm(j, p.picker, expected)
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
      if (!fresh?.idle || this.job !== j || this.pin() !== target || (fresh.model && sameModel(expected, fresh.model))) return
      j.restart = this.now(); j.warned = false
      this.save()  // the daemon may itself be restarted before restart() returns
      try { await this.d.restart() } catch (e) { j.detail = `重開時監控回報：${e}`; if (this.job === j) this.save() }
      return
    }
    if (!j.attempts && this.d.globalModel) j.globalBefore = this.d.globalModel()
    const sentAt = this.now()
    if (await this.d.type(target, () => this.job === j && this.pin() === target)) {
      this.transcript.sent(path, target, sentAt)
      if (this.job === j) {
        j.attempts++; j.typed = sentAt; this.lastIdle = false; this.save()
      }
    }
  }
  private async confirm(j: Job, picker: NonNullable<Pane['picker']>, expected: string): Promise<void> {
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
    const fresh = (await this.d.pane())?.picker
    if (!fresh || fresh.command !== '/model' || fresh.target !== label || fresh.yesSelected !== picker.yesSelected ||
        this.job !== j || this.pin() !== j.target) return
    if (key === 'Enter' && label && aliasMatches(j.target, label)) {
      j.confirmedLabel = labelModel(label) ?? undefined
      this.save()
    }
    await this.d.key(key)
    this.answered = { typed: j.typed, label, key, at: this.now() }
  }

}

function aliasMatches(value: string, label: string): boolean {
  if (value === 'default') return /\s\(default\)$/i.test(label) && !!labelModel(label)
  const family = /^(opus|fable|haiku|sonnet)(?:\[1m\])?$/i.exec(value)?.[1]
  return !!family && labelModel(label)?.startsWith(`claude-${family.toLowerCase()}-`) === true
}
