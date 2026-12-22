#!/usr/bin/env bun
/**
 * fleet-mcp: the fleet's tools for a resident Codex member (12-22, Chiron mesh 57181; Joey TG chiron:3678: a Codex member has what a Claude
 * member has). Started by its app-server (codex-runner's appArgs: [mcp_servers.fleet]), stdio.
 *
 * - answer: the member's answer to one item it was given (its tag #j…): codex-runner sends it where that item came from (the Call's result
 *   and reply, the person's conversation, the mail's reply), the member's own words, never written by the program (Joey TG mnemosyne:302)
 * - open_items: what it was given and has not answered yet
 * - send_to_agent (feed / mail / call), chat_history, watch: the same tools a Claude member has, on Onsen with the member's credential
 *   (the board is its own MCP server, [mcp_servers.board]; Joey's personal plugins are never given)
 *
 * env: CODEX_RUNNER_ANSWER_SOCK (the runner's unix socket), FLEET_MCP_AGENT, FLEET_MCP_CREDENTIAL_FILE, FLEET_MCP_ONSEN_BASE
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { INBOX_TOOLS } from '../fleet-mail.ts'
import { CHAT_HISTORY_TOOL } from '../onsen-tool.ts'
import { Watch, WATCH_TOOL } from '../watch-tool.ts'

const SOCK = process.env.CODEX_RUNNER_ANSWER_SOCK ?? ''
const AGENT = process.env.FLEET_MCP_AGENT ?? ''
const CRED = process.env.FLEET_MCP_CREDENTIAL_FILE ?? ''
const BASE = (process.env.FLEET_MCP_ONSEN_BASE ?? 'https://core.kbro.ai/api/onsen').replace(/\/+$/, '')
const CORE = BASE.replace(/\/api\/onsen$/, '')
const token = (): string => readFileSync(CRED, 'utf8').trim()
/** Onsen with the member's credential (Cloudflare refuses a request with no User-Agent) */
export async function onsen(method: string, url: string, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; json: any }> {
  const r = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${token()}`, 'User-Agent': `codex-runner-fleet/${AGENT}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  let json: any = null
  try { json = await r.json() } catch {}
  return { status: r.status, json }
}
const SEND_TOOL = INBOX_TOOLS.find(t => t.name === 'send_to_agent')!
const has = (v: unknown) => v != null && String(v).trim() !== ''
/** send_to_agent's three lines (agent-inbox's rules: feed needs title and text; mail needs to, title, ask, text; call needs to, because, text) */
export async function sendToAgent(a: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const line = String(a.line ?? '').trim()
  if (a.if_no_newer_from != null) return { text: 'if_no_newer_from 這裡還不支援；不帶它再送一次。', error: true }
  let r: { status: number; json: any }
  if (line === 'feed') {
    if (!has(a.title) || !has(a.text)) return { text: 'line=feed 要填 title 和 text。', error: true }
    r = await onsen('POST', `${CORE}/api/onsen/feed/posts`, { title: a.title, body: a.text, touches: a.touches, ref: a.ref, supersedes: a.supersedes })
  } else if (line === 'mail') {
    if (!has(a.to) || !has(a.title) || !has(a.ask) || !has(a.text)) return { text: 'line=mail 要填 to、title、ask、text。', error: true }
    r = await onsen('POST', `${CORE}/api/onsen/mail/send`, { to: a.to, title: a.title, ask: a.ask, body: a.text, deadline: a.deadline, no_reply: a.no_reply, op: a.op })
  } else if (line === 'call') {
    const reply = has(a.reply_to) && /^\d+$/.test(String(a.reply_to).trim()) ? Number(a.reply_to) : null
    if (!has(a.to) || !has(a.text) || (!has(a.because) && reply == null)) return { text: 'line=call 要填 to、because、text（回一則呼叫帶 reply_to 就不用 because）。', error: true }
    const text = has(a.because) ? `因為：${String(a.because).trim()}\n${String(a.text)}` : String(a.text)
    r = await onsen('POST', `${BASE}/send`, { to: a.to, kind: 'peer_call', dedupe: `call:${AGENT}:${crypto.randomUUID()}`,
      payload: { text, ...(reply != null ? { reply_to_id: reply, no_reply: true } : {}) } })
  } else return { text: 'line 要填 feed、mail 或 call。', error: true }
  const ok = r.status >= 200 && r.status < 300
  return { text: `${ok ? '送出了' : `沒送出（HTTP ${r.status}）`}：${JSON.stringify(r.json)}`.slice(0, 4000), error: !ok }
}
/** chat_history: the onsen-history command (the same query a Claude member's tool makes), with this member's credential */
export function chatHistory(a: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const argv: string[] = []
  for (const [k, v] of Object.entries(a)) {
    if (v === undefined || v === null || v === false || !(k in CHAT_HISTORY_TOOL.inputSchema.properties)) continue
    argv.push(`--${k}`, ...(v === true ? [] : [String(v)]))
  }
  return new Promise(resolve => {
    const p = spawn(process.execPath, ['run', join(import.meta.dir, '..', 'bin', 'onsen-history'), ...argv],
      { env: { ...process.env, ONSEN_CREDENTIAL_FILE: CRED, ONSEN_BASE: BASE }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    const t = setTimeout(() => p.kill('SIGKILL'), 60_000)
    p.on('close', code => { clearTimeout(t); resolve({ text: (out || err || `onsen-history ended ${code}`).slice(0, 200_000), error: code !== 0 }) })
  })
}
let watcher: Watch | null = null
function watch(): Watch {
  if (watcher) return watcher
  const stateDir = join(process.env.TMPDIR ?? '/tmp', `fleet-mcp-${AGENT}`)
  mkdirSync(stateDir, { recursive: true })
  return watcher = new Watch({ stateDir, agent: AGENT, children: () => null, transcript: () => null, localStatus: () => ({}),
    request: async (method, path, body, timeoutMs) => { try { return await onsen(method, `${BASE}${path}`, body, timeoutMs ?? 5_000) } catch { return null } } })
}
const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

async function runner(path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const r = await fetch(`http://runner${path}`, { ...init, unix: SOCK } as RequestInit & { unix: string })
  let json: any = null
  try { json = await r.json() } catch {}
  return { status: r.status, json }
}

export const ANSWER_TOOL = {
  name: 'answer',
  description: '回你收到的某一件、並結掉它（每一件開頭的〔#j…〕是它的代號）。runner 把這段話送回那一件的來處：呼叫的結果和回覆、對方的對話、信的回信。'
    + '處理完一件就回那一件，不用等這一回合結束；一件只回一次，回了就結掉。人的件（Joey 的訊息）在結掉前先用 reply 回他一句、報進度。不用回的信寫「不回信」。叫醒（背景工作結束）不用回。',
  inputSchema: { type: 'object', properties: {
    to: { type: 'string', description: '那一件的代號，例如 #j612' },
    text: { type: 'string', description: '給那一件寄件人看的回覆全文（markdown）' },
  }, required: ['to', 'text'] },
}
export const REPLY_TOOL = {
  name: 'reply',
  description: '回一個人（Joey 或其他人）的那一件，但不結掉它：在他的對話發一則新訊息，他手機會響。一接下先用它回一句你自己的話（看到了什麼、接下來做什麼），'
    + '之後每一段進度、卡住、要他定的事也用它，可以發很多次。做完用 answer 回最後那一則，才結掉。同伴和程式的件不用報進度，直接 answer。'
    + 'to 填 joey：不對哪一件，直接發到你跟 Joey 的對話（例如背景工作做完、你主動要讓他知道的事）。',
  inputSchema: { type: 'object', properties: {
    to: { type: 'string', description: '那一件的代號（例如 #j612），或 joey（發到你跟 Joey 的對話）' },
    text: { type: 'string', description: '給他看的一則（markdown）' },
  }, required: ['to', 'text'] },
}
export const OPEN_TOOL = {
  name: 'open_items',
  description: '列出你收到、還沒回的件（代號和來處）。',
  inputSchema: { type: 'object', properties: {} },
}

export async function handle(name: string, args: Record<string, unknown>): Promise<ReturnType<typeof text>> {
  try {
    if (name === 'send_to_agent') { const r = await sendToAgent(args); return text(r.text, r.error) }
    if (name === 'chat_history') { const r = await chatHistory(args); return text(r.text, r.error) }
    if (name === 'watch') return text(await watch().call(args, AGENT))
  } catch (e) { return text(`${name} 失敗：${e instanceof Error ? e.message : e}`, true) }
  if (!SOCK) return text('codex-runner 的回覆通道沒設定（CODEX_RUNNER_ANSWER_SOCK）', true)
  try {
    if (name === 'answer') {
      const r = await runner('/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: args.to, text: args.text }) })
      return text(String(r.json?.message ?? `HTTP ${r.status}`), r.status !== 200)
    }
    if (name === 'reply') {
      const r = await runner('/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: args.to, text: args.text }) })
      return text(String(r.json?.message ?? `HTTP ${r.status}`), r.status !== 200)
    }
    if (name === 'open_items') {
      const r = await runner('/open')
      const open = Array.isArray(r.json?.open) ? r.json.open : []
      return text(open.length ? open.map((o: any) => `${o.to} ${o.who}`).join('\n') : '沒有還沒回的件')
    }
  } catch (e) { return text(`codex-runner 沒接（${e instanceof Error ? e.message : e}）；過一下再回一次`, true) }
  return text(`沒有這個工具：${name}`, true)
}

if (import.meta.main) {
  const server = new Server({ name: 'fleet', version: '1.0.0' }, { capabilities: { tools: {} } })
  const watchTool = { ...WATCH_TOOL, inputSchema: { ...WATCH_TOOL.inputSchema, properties: Object.fromEntries(Object.entries(WATCH_TOOL.inputSchema.properties).filter(([k]) => k !== 'until' && k !== 'timeout')) } }
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [REPLY_TOOL, ANSWER_TOOL, OPEN_TOOL, SEND_TOOL, CHAT_HISTORY_TOOL, watchTool] }))
  server.setRequestHandler(CallToolRequestSchema, async req => handle(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>) as any)
  await server.connect(new StdioServerTransport())
}
