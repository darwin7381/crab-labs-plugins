const USAGE_NOTICE = /Usage limit reached|Continuing automatically at|\/usage-credits|^\s*to continue now\s*$/
export function withoutUsageNotice(lines: string[]): string[] { return lines.filter(l => !USAGE_NOTICE.test(l)) }
export function hasUsageNotice(lines: string[]): boolean { return lines.some(l => USAGE_NOTICE.test(l)) }

// ---------------------------------------------------------------- redaction (port of collect.py)
const EMAIL = /\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
const PATTERNS: Array<[RegExp, boolean]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, false],
  [/\bapikey_[A-Za-z0-9_-]{6,}/g, false],
  [/\bsk-[A-Za-z0-9_-]{10,}/g, false],
  [/\b(?:ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|AKIA)[A-Za-z0-9_-]{10,}/g, false],
  [/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, false], // Telegram bot token
  [/\b(token|secret|password|passwd|api[_-]?key)(\s*[=:]\s*)['"]?[^\s'"]{8,}/gi, true],
]
const RUN = /[A-Za-z0-9_\-+/=]{32,}/g
function entropy(s: string): number {
  const c = new Map<string, number>()
  for (const ch of s) c.set(ch, (c.get(ch) ?? 0) + 1)
  let e = 0
  for (const v of c.values()) e -= (v / s.length) * Math.log2(v / s.length)
  return e
}
function tokenish(run: string): boolean {
  const inner = run.replace(/^\/+|\/+$/g, '')
  if (inner.includes('/') && (run.match(/\//g) ?? []).length >= 2) return false // path
  if ((run.match(/-/g) ?? []).length >= 4 && entropy(run) < 4.3) return false // slug / UUID / project dir
  if (/^[0-9a-f]{40,}$/.test(run)) return true
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter(p => p.test(run)).length
  return classes >= 2 && entropy(run) >= 4.3
}
export function redact(s: string): string
export function redact(s: unknown): unknown
export function redact(s: unknown): unknown {
  if (typeof s !== 'string') return s
  let out = s
  for (const [p, grouped] of PATTERNS) out = out.replace(p, grouped ? '$1$2(hidden)' : '(hidden)')
  out = out.replace(RUN, m => tokenish(m) ? '(hidden)' : m)
  return out.replace(EMAIL, (_m, user: string, dom: string) => `${user.slice(0, 2)}***@${dom}`)
}
