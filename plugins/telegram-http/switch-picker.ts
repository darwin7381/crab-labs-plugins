// The question and the selected row come from the same visible menu.
type Option = { n: number | null; text: string; cursor: boolean }
export type SwitchPicker = { command: '/model' | '/effort'; target: string | null; yesSelected: boolean }
export const validModel = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]*(?:\[\d+[mk]\])?$/i.test(id)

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

export function switchPicker(question: string, options: Option[]): SwitchPicker | null {
  const [yes, no] = options
  if (options.length !== 2 || yes.n !== 1 || no.n !== 2 || !/^Yes\b/i.test(yes.text) || !/^No,\s*go back\s*$/i.test(no.text)) return null
  if (/^\s*Change effort level\?/im.test(question) || /\beffort\b/i.test(yes.text)) return { command: '/effort', target: null, yesSelected: yes.cursor }
  const target = /^Yes,\s*switch to\s+(.+)$/i.exec(yes.text)?.[1]
  if (!target && !/^\s*Switch model\?/im.test(question)) return null
  const legacyTarget = /Switching to\s+(.+?)(?=\s+means|\n|$)/i.exec(question)?.[1]
  return { command: '/model', target: target ?? legacyTarget ?? null, yesSelected: yes.cursor }
}

export const limitOptions = (options: string[]): boolean => options.some(o =>
  /^(?:Stop and wait for (?:the )?limit to reset|Wait here, then continue automatically\b|Switch to (?:usage credits|extra usage)\b|Upgrade your plan\b)/i.test(o))

/** Only this choice leaves the main stopped without scheduling another turn. */
export function pickContinueOption(options: string[]): number | null {
  const i = options.findIndex(o => /^Stop and wait for (?:the )?limit to reset\.?$/i.test(o.trim()))
  return i < 0 ? null : i
}
