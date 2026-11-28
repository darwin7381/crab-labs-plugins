// The same command/output pairing is used for the incremental main transcript and a batch of CLI records.
import { labelModel, sameModel, validModel } from './switch-picker.ts'

export type ModelEvidence = { model: string; at: number; pos: number; kind: 'set' | 'run' }
type Command = { value: string; at: number; pos: number; injected: boolean; before?: string; proof: ModelEvidence | null; ran: boolean; output?: string }
export const aliasSelection = /^(default|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?$/i
export function selectionMatches(value: string, model: string): boolean {
  const id = value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
  if (/-\d{8}$/.test(id)) return id === model
  return sameModel(id, model) || (/^(opus|sonnet|fable|haiku)$/.test(id) && model.startsWith('claude-' + id + '-'))
}
function apiId(value: unknown): string | null {
  if (!validModel(value) || aliasSelection.test(value) || /^(synthetic|unknown|none)$/i.test(value)) return null
  return value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
}

export class ModelRecords {
  current: ModelEvidence | null = null
  command: Command | null = null
  localPos = 0
  private awaitingOutput = false
  record(r: any, pos: number, issued?: (value: string, at: number) => boolean): void {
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
          this.command = !value || validModel(value) ? { value, at, pos, before: this.current?.model,
            injected: issued?.(value, at) ?? false, proof: null, ran: false } : null
          this.awaitingOutput = !!this.command
        }
        return
      }
      const cmd = this.command
      if (!cmd || !this.awaitingOutput || at < cmd.at) return
      this.awaitingOutput = false
      if (text.startsWith('<local-command-stderr>')) { this.command = null; return }
      if (!text.startsWith('<local-command-stdout>')) return
      const hit = /^<local-command-stdout>(Set model to (?:`([^`]+)`|([^<]+?)))(?: and saved[^<]*)?<\/local-command-stdout>$/i.exec(text.trim())
      const label = hit && labelModel(hit[2] ?? hit[3])
      const requested = !cmd.value || cmd.value === 'default' || (label && (selectionMatches(cmd.value, label) ||
        (!/-\d{8}$/.test(label) && sameModel(cmd.value, label))))
      if (!label || !apiId(label) || !requested) {
        this.command = null
        return
      }
      // A family display label cannot prove which dated snapshot the CLI used.
      if (/-\d{8}$/.test(cmd.value.replace(/\[\d+[mk]\]$/i, '')) && !selectionMatches(cmd.value, label)) return
      const model = label
      cmd.proof = { model, at, pos, kind: 'set' }
      cmd.output = text.slice('<local-command-stdout>'.length, -'</local-command-stdout>'.length).replaceAll('`', '')
      if (at >= (this.current?.at ?? 0)) this.current = cmd.proof
      return
    }
    const model = apiId(r.type === 'assistant' ? r.message?.model : r.type === 'api-request' || r.subtype === 'api-request' ? r.params?.model : null)
    if (!model || at < (this.current?.at ?? 0)) return
    this.current = { model, at, pos, kind: 'run' }
    const cmd = this.command
    if (cmd && at >= cmd.at) {
      this.awaitingOutput = false
      cmd.ran = true
      if (cmd.proof && !selectionMatches(cmd.proof.model, model)) { this.command = null; return }
      if (!cmd.proof) {
        if (cmd.value && (selectionMatches(cmd.value, model) || cmd.value === 'default')) cmd.proof = this.current
        else this.command = null
      }
    }
  }
}
