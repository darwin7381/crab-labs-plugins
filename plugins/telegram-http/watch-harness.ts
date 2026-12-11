import { appendFileSync, closeSync, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { linesBack } from './transcript-lines.ts'

type Crawl = { agent: string; class: 'session' | 'progress' | 'script'; script?: string }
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

  afterBash(command: unknown): string {
    if (typeof command !== 'string') return ''
    const hits = crawlReads(command, this.self)
    if (!hits.length) return ''
    const now = this.now(), at = new Date(now).toISOString()
    if (!this.loaded) this.restore(now)
    const lines: string[] = []
    for (const hit of hits) {
      try { appendFileSync(this.path, JSON.stringify({ at, ...hit }) + '\n', { mode: 0o600 }) } catch { continue }
      const key = hit.agent + '/' + hit.class
      if (!this.enabled() || now - (this.last.get(key) ?? -Infinity) < cooldown) continue
      this.last.set(key, now)
      const target = JSON.stringify(hit.agent), file = hit.class === 'progress' ? '進度檔' : '紀錄檔'
      lines.push(`你剛才直接讀了 ${hit.agent} 的${file}。這類現況 watch(member=${target}) 或 watch(member=${target}, minutes=3) 拿得到；拿不到的已記在 crawl-log，會拿去補。`)
    }
    return lines.join('\n')
  }
}
