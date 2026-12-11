import { appendFileSync, closeSync, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { linesBack } from './transcript-lines.ts'

type Crawl = { agent: string; class: 'session' | 'progress' | 'script' | 'wait_loop'; script?: string }
const member = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const cooldown = 10 * 60_000
const scripts = new Set(['peer_sent.py', 'joey_comms.py'])
const readers = /^(?:cat|less|more|tail|head|rg|grep|ag|awk|sed|jq|wc|cut|find|ls|sort|zcat|bat|python(?:3(?:\.\d+)?)?|node|bun|ruby|perl)$/

/** Return only peer identities and the class of each read. Never pass shell text to the log or the hint. */
export function crawlReads(command: string, self: string): Crawl[] {
  const hits = new Map<string, Crawl>()
  const add = (hit: Crawl) => {
    if (!member.test(hit.agent) || hit.agent.toLowerCase() === self.toLowerCase()) return
    hits.set([hit.agent, hit.class, hit.script ?? ''].join('/'), hit)
  }
  for (const part of command.split(/&&|\|\||[;|]/)) {
    const words = part.trim().match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g)?.map(s => s.replace(/^(['"])(.*)\1$/, '$2')) ?? []
    let i = 0
    while (words[i] === 'env' || /^\w+=/.test(words[i] ?? '')) i++
    const program = words[i]?.split('/').at(-1) ?? ''
    if (/^(?:.*\/)?python(?:3(?:\.\d+)?)?$/.test(words[i] ?? '')) { i++; while (/^-/.test(words[i] ?? '')) i++ }
    const script = words[i]?.split('/').at(-1)
    if (script && scripts.has(script)) {
      const args = words.slice(i + 1), named = args.findIndex(a => /^(?:--agent|--member|--peer|--from|--to)(?:=|$)/.test(a))
      const who = named < 0 ? args[0] : args[named]!.split('=')[1] ?? args[named + 1]
      if (who && !/^\d+$/.test(who)) add({ agent: who, class: 'script', script })
    }
    if (!readers.test(program) && !/\$\(\s*(?:cat|tail|head|rg|grep)\s/.test(part)) continue
    // Skip output paths and the project memory directory. A .jsonl basename,
    // subagents directory or a listing of the transcript root describes a session read.
    const inputs = part.replace(/\d*>>?\s*(?:"[^"]*"|'[^']*'|[^\s;|]+)/g, '')
    for (const m of inputs.matchAll(/\.claude\/projects\/-[^\s/"']*-claude-([\w-]+)(?=\/|[\s'"]|$)\/?([^\s"'<>|`();]*)/g)) {
      const sub = m[2]!
      if (/(?:^|\/)memory(?:\/|$)/i.test(sub)) continue
      if (!sub || /(?:\.jsonl\b|(?:^|\/)subagents(?:\/|$)|[*?])/.test(sub)) add({ agent: m[1]!, class: 'session' })
    }
    for (const m of inputs.matchAll(/cc-workspaces\/claude-([\w-]+)\/([^\s"'<>|`();]+)/g)) {
      if (/progress/i.test(m[2]!) && !/(?:^|\/)memory(?:\/|$)/i.test(m[2]!)) add({ agent: m[1]!, class: 'progress' })
    }
  }
  return [...hits.values()]
}


const waitScripts = new Set(['desk_status.py','time_guard.py'])
const basename = (s: string) => s.split('/').at(-1) ?? ''
// Keep quotes together so examples printed with echo and comments are not executable loops.
function shellCommands(command: string): string[][] {
  const words = command.match(/#[^\n]*|(?:[^\s;&|()'"\\]+|\\[^\n]|'[^']*'|"(?:[^"\\]|\\.)*")+|[;&|()\n]/g) ?? []
  const parts: string[][] = []
  let part: string[] = []
  for (const word of words) {
    if (word.startsWith('#')) continue
    if (/^[;&|()\n]$/.test(word)) {
      if (part.length) parts.push(part)
      part = []
    } else part.push(word.replace(/^(['"])(.*)\1$/s,'$2'))
  }
  if (part.length) parts.push(part)
  return parts
}

function targetOf(parts: string[][], self: string, roster: () => string[], script = false): string | null {
  const peer = (s: string | undefined) => s && member.test(s) && s.toLowerCase() !== self.toLowerCase() ? s : null
  const args = parts.flatMap(words => ['echo','printf'].includes(words[0]!) ? [] : words)
  for (const word of args) {
    const path = /(?:cc-workspaces\/claude-|\.claude\/projects\/-[^/\s]*-claude-)([\w-]+)(?:\/|$)/.exec(word)
    const who = peer(path?.[1])
    if (who) return who
  }
  const known = roster()
  const names = new Map(known.filter(n => peer(n)).map(n => [n.toLowerCase(),n]))
  for (const word of args) {
    const name = word.split('=').at(-1)!.toLowerCase()
    if (names.has(name)) return names.get(name)!
  }
  // A codex/ branch usually names the assignment. Its runner is the watchable member.
  if (args.some(w => /(?:^|\/)onsen-codex(?:[-/]|$)/.test(w)) ||
      parts.some(words => basename(words[0] ?? '') === 'git' && words.includes('ls-remote') && words.some(w => /(?:^|\/)codex\/[^\s]+/.test(w)))) return peer('onsen-codex')
  if (known.length) return null
  const named = args.findIndex(w => /^--(?:agent|member|peer|who)(?:=|$)/.test(w))
  if (named >= 0) return peer(args[named]!.split('=')[1] ?? args[named+1])
  if (script) return peer(args[args.indexOf('wait') + 1])
  return null
}

/** Return a single peer identity per wait command. Neither the command nor its branch or path leaves this function. */
export function waitLoop(command: string, self: string, roster: () => string[] = () => []): Crawl | null {
  if (!/\bsleep\b|(?:desk_status|time_guard)\.py/.test(command)) return null
  let depth = 0, sleeps = false, loop: string[][] = []
  for (const words of shellCommands(command)) {
    let i = 0
    while (['do','then','else','!','env','command'].includes(words[i] ?? '') || /^\w+=/.test(words[i] ?? '')) i++
    if (['while','until','for'].includes(words[i] ?? '')) {
      if (!depth++) { loop = []; sleeps = false }
      i++
    }
    if (words[i] === 'done' && depth) {
      if (!--depth && sleeps) {
        const agent = targetOf(loop,self,roster)
        if (agent) return { agent, class: 'wait_loop' }
      }
      continue
    }
    const args = words.slice(i)
    if (['bash','sh'].includes(basename(args[0] ?? '')) && /^-[a-z]*c$/.test(args[1] ?? '') && args[2]) {
      const nested = waitLoop(args[2],self,roster)
      if (nested) return nested
    }
    if (depth) { loop.push(args); sleeps ||= basename(args[0] ?? '') === 'sleep' }
    let program = 0
    if (/^python(?:3(?:\.\d+)?)?$/.test(basename(args[0] ?? ''))) {
      program++
      while (/^-/.test(args[program] ?? '')) program++
    }
    if (waitScripts.has(basename(args[program] ?? '')) && args.slice(program+1).includes('wait')) {
      const agent = targetOf([args.slice(program+1)],self,roster,true)
      if (agent) return { agent, class: 'wait_loop' }
    }
  }
  return null
}

export class CrawlHints {
  private last = new Map<string, number>()
  private loaded = false
  private path: string
  constructor(dir: string, private self: string, private enabled = () => !/^(?:0|off|false|no)$/i.test(process.env.WATCH_CRAWL_HINT ?? ''),
    private now = Date.now) { this.path = join(dir, 'crawl-log.jsonl') }

  private restore(now: number): void {
    this.loaded = true
    let fd
    try {
      fd = openSync(this.path, 'r')
      for (const { text } of linesBack(fd, fstatSync(fd).size)) {
        let row
        try { row = JSON.parse(text) } catch { continue }
        const at = Date.parse(row.at)
        if (at < now - cooldown) break
        const key = row.agent + '/' + row.class
        if (Number.isFinite(at) && !this.last.has(key)) this.last.set(key, at)
      }
    } catch { /* first run */ } finally { if (fd !== undefined) closeSync(fd) }
  }

  afterBash(command: unknown, roster?: () => string[]): string {
    if (typeof command !== 'string') return ''
    const wait = waitLoop(command,this.self,roster)
    const hits = wait ? [wait] : crawlReads(command, this.self)
    if (!hits.length) return ''
    const now = this.now(), at = new Date(now).toISOString()
    if (!this.loaded) this.restore(now)
    const lines: string[] = []
    for (const hit of hits) {
      try { appendFileSync(this.path, JSON.stringify({ at, ...hit }) + '\n', { mode: 0o600 }) } catch { continue }
      const key = hit.agent + '/' + hit.class
      if (!this.enabled() || now - (this.last.get(key) ?? -Infinity) < cooldown) continue
      this.last.set(key, now)
      if (hit.class === 'wait_loop') {
        lines.push(`你在用 sleep 迴圈等 ${hit.agent}。這種等法 \`agent-watch wait ${hit.agent} --until done,stuck\` 會在條件成立時叫醒你，等的時候不花額度。`)
        continue
      }
      const target = JSON.stringify(hit.agent), file = hit.class === 'progress' ? '進度檔' : '紀錄檔'
      lines.push(`你剛才直接讀了 ${hit.agent} 的${file}。這類現況 watch(member=${target}) 或 watch(member=${target}, minutes=3) 拿得到；拿不到的已記在 crawl-log，會拿去補。`)
    }
    return lines.join('\n')
  }
}
