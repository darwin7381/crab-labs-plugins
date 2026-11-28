// The same command/output pairing is used for the incremental main transcript and a batch of CLI records.
import { labelModel, modelWindow, sameModel, validModel } from './switch-picker.ts'

export type ModelEvidence = { model: string; at: number; pos: number; start: number; kind: 'set' | 'run'; window?: string }
type Command = { value: string; at: number; pos: number; start: number; injected: boolean; before?: string; proof: ModelEvidence | null; output?: string }
export const aliasSelection = /^(default|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?$/i
export function selectionMatches(value: string, model: string): boolean {
  const id = value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
  model = model.toLowerCase().replace(/\[\d+[mk]\]$/, '')
  if (/-\d{8}$/.test(id)) return id === model
  return sameModel(id, model) || (/^(opus|sonnet|fable|haiku)$/.test(id) && model.startsWith('claude-' + id + '-'))
}
/** A runtime selection includes its context window. Restart settings and wall facts use the API model alone. */
export function provenSelection(value: string, proof: ModelEvidence): boolean {
  if (modelWindow(value) !== proof.window) return false
  const base = value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
  return base === 'default' || (aliasSelection.test(base) ? selectionMatches(base, proof.model) : base === proof.model)
}
function apiId(value: unknown): string | null {
  if (!validModel(value) || aliasSelection.test(value) || /^(synthetic|unknown|none)$/i.test(value)) return null
  return value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
}

export class ModelRecords {
  current: ModelEvidence | null = null
  command: Command | null = null
  failure: { pos: number; command: Command } | null = null
  localPos = 0
  private awaitingOutput = false
  record(r: any, pos: number, issued?: (value: string, at: number) => boolean, start = pos - 1): void {
    if (!r || r.isSidechain || r.isApiErrorMessage || (r.querySource && r.querySource !== 'repl_main_thread')) return
    const at = Date.parse(r.timestamp)
    if (!Number.isFinite(at)) return
    const content = r.message?.content
    const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content
    if (r.type === 'user' && typeof text === 'string') {
      if (/^<(?:command-name|local-command-std(?:out|err))>/.test(text)) this.localPos = pos
      if (text.startsWith('<command-name>')) {
        this.awaitingOutput = false
        if (this.command && !this.command.proof && !text.startsWith('<command-name>/model</command-name>')) this.command = null
        if (text.startsWith('<command-name>/model</command-name>') && at >= (this.command?.at ?? 0)) {
          const value = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim() ?? ''
          this.command = !value || validModel(value) ? { value, at, pos, start, before: this.current?.model,
            injected: issued?.(value, at) ?? false, proof: null } : null
          this.awaitingOutput = !!this.command
        }
        return
      }
      const cmd = this.command
      if (!cmd || !this.awaitingOutput || at < cmd.at) return
      this.awaitingOutput = false
      if (text.startsWith('<local-command-stderr>')) { this.failure = { pos, command: cmd }; this.command = null; return }
      if (!text.startsWith('<local-command-stdout>')) return
      const hit = /^<local-command-stdout>(Set model to (?:`([^`]+)`|([^<]+?)))(?: and saved[^<]*)?<\/local-command-stdout>$/i.exec(text.trim())
      const raw = hit && (hit[2] ?? hit[3]), label = raw && labelModel(raw)
      const cliAlias = /^(default|opusplan)(?:\[1m\])?$/i.test(cmd.value)
      const requested = !cmd.value || cliAlias || (label && (selectionMatches(cmd.value, label) ||
        (!/-\d{8}$/.test(label) && sameModel(cmd.value, label))))
      if (!label || !apiId(label) || !requested) {
        this.command = null
        return
      }
      // A family display label cannot prove which dated snapshot the CLI used.
      if (/-\d{8}$/.test(cmd.value.replace(/\[\d+[mk]\]$/i, '')) && !selectionMatches(cmd.value, label)) return
      const model = apiId(label)!, window = modelWindow(raw!)
      const result: ModelEvidence = { model, at, pos, start, kind: 'set', ...(window ? {window} : {}) }
      if (cmd.value && !(cliAlias ? modelWindow(cmd.value) === window : provenSelection(cmd.value, result))) return
      cmd.proof = result
      cmd.output = text.slice('<local-command-stdout>'.length, -'</local-command-stdout>'.length).replaceAll('`', '')
      if (at >= (this.current?.at ?? 0)) this.current = cmd.proof
      return
    }
    const raw = r.type === 'assistant' ? r.message?.model : r.type === 'api-request' || r.subtype === 'api-request' ? r.params?.model : null
    const model = apiId(raw)
    if (!model || at < (this.current?.at ?? 0)) return
    const window = modelWindow(raw)
    this.current = { model, at, pos, start, kind: 'run', ...(window ? {window} : {}) }
    const cmd = this.command
    if (cmd && at >= cmd.at) {
      this.awaitingOutput = false
      if (cmd.proof && (!selectionMatches(cmd.proof.model, model) || (window && cmd.proof.window !== window))) { this.command = null; return }
      if (!cmd.proof) {
        if (cmd.value && provenSelection(cmd.value, this.current)) cmd.proof = this.current
        else if (!cmd.value || !selectionMatches(cmd.value, model)) this.command = null
      }
    }
  }
}
