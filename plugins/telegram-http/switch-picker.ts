// The question and the selected row come from the same visible menu.
type Option = { n: number | null; text: string; cursor: boolean }
export type SwitchPicker = { command: '/model' | '/effort'; target: string | null; yesSelected: boolean }
export const validModel = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]*(?:\[\d+[mk]\])?$/i.test(id)

export function modelWindow(value: string): string | undefined {
  value = value.trim().replace(/\s+\(default\)$/i, '')
  const suffix = /\[(\d+[mk])\]$/i.exec(value.trim()) ?? /\((\d+[mk]) context(?: window)?\)$/i.exec(value.trim())
  return suffix?.[1]?.toLowerCase()
}

export function labelModel(label: string): string | null {
  const s = label.trim().replace(/\s+\(default\)$/i, '').replace(/^Claude\s+/i, '').replace(/\s+\(1m (?:context|context window)\)$/i, '')
  const m = /^(Opus|Fable|Sonnet|Haiku) (\d+(?:\.\d+)*)$/i.exec(s)
  return m ? `claude-${m[1].toLowerCase()}-${m[2].replaceAll('.', '-')}` : validModel(s) ? s.toLowerCase() : null
}

/** The status line omits snapshot dates and the context-window suffix. */
export function sameModel(id: string, observed: string): boolean {
  const norm = (s: string) => (labelModel(s) ?? '').replace(/\[\d+[mk]\]$/, '').replace(/-\d{8}$/, '')
  return !!norm(id) && norm(id) === norm(observed)
}

/** A dated selection needs that exact date on the dialog. Family aliases may use the CLI's versioned display name. */
export function pickerNamesModel(value: string, label: string | null): boolean {
  if (!label) return false
  const id = labelModel(label)?.replace(/\[\d+[mk]\]$/i, ''), requested = value.toLowerCase().replace(/\[\d+[mk]\]$/, '')
  if (!id || (modelWindow(value) && modelWindow(value) !== modelWindow(label))) return false
  if (requested === 'default') return /\s\(default\)$/i.test(label)
  if (/^(opus|fable|sonnet|haiku)$/.test(requested)) return id === requested || id.startsWith(`claude-${requested}-`)
  return /-\d{8}$/.test(requested) || /-\d{8}$/.test(id) ? requested === id : sameModel(requested, id)
}

export function switchPicker(question: string, options: Option[]): SwitchPicker | null {
  const [yes, no] = options
  if (options.length !== 2 || yes.n !== 1 || no.n !== 2 || !/^Yes\b/i.test(yes.text) || !/^No,\s*go back\s*$/i.test(no.text)) return null
  if (/^\s*Change effort level\?\s*$/im.test(question)) return { command: '/effort', target: null, yesSelected: yes.cursor }
  const body = question.trim().replace(/\s+/g, ' ')
  const cached = /(?:^| )This conversation is cached for the current model\. Switching to ([^?]+?) means the full history gets re-read(?: on your next message)?\.?$/i.exec(body)
  if (!cached && !/(?:^| )Switch model\?(?: Your next response will be slower and use more tokens\.?)?$/i.test(body)) return null
  const row = /^Yes,\s*switch to\s+(.+)$/i.exec(yes.text)?.[1] ?? null
  const described = cached?.[1]?.replace(/\s+/g, ' ').trim()
  const target = row && (!described || labelModel(row) === labelModel(described)) ? row : null
  return { command: '/model', target, yesSelected: yes.cursor }
}

export const limitOptions = (options: string[]): boolean => options.some(o =>
  /^(?:Stop and wait for (?:the )?limit to reset|Wait here, then continue automatically\b|Switch to (?:usage credits|extra usage)\b|Upgrade your plan\b)/i.test(o))

/** Only this choice leaves the main stopped without scheduling another turn. */
export function pickContinueOption(options: string[]): number | null {
  const i = options.findIndex(o => /^Stop and wait for (?:the )?limit to reset\.?$/i.test(o.trim()))
  return i < 0 ? null : i
}
