#!/usr/bin/env bun
/**
 * fleet-mcp: the fleet's tools for a resident Codex member (12-22, Chiron mesh 57181; Joey TG chiron:3678: a Codex member has what a Claude
 * member has). Started by its app-server (codex-runner's appArgs: [mcp_servers.fleet]), stdio.
 *
 * - answer: the member's answer to one item it was given (its tag #j…): codex-runner sends it where that item came from (the Call's result
 *   and reply, the person's conversation, the mail's reply), the member's own words, never written by the program (Joey TG mnemosyne:302)
 * - open_items: what it was given and has not answered yet
 *
 * env: CODEX_RUNNER_ANSWER_SOCK (the runner's unix socket), FLEET_MCP_AGENT
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const SOCK = process.env.CODEX_RUNNER_ANSWER_SOCK ?? ''
const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

async function runner(path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const r = await fetch(`http://runner${path}`, { ...init, unix: SOCK } as RequestInit & { unix: string })
  let json: any = null
  try { json = await r.json() } catch {}
  return { status: r.status, json }
}

export const ANSWER_TOOL = {
  name: 'answer',
  description: '回你收到的某一件（每一件開頭的〔#j…〕是它的代號）。runner 把這段話送回那一件的來處：呼叫的結果和回覆、對方的對話、信的回信。'
    + '處理完一件就回那一件，不用等這一回合結束；一件只回一次。不用回的信寫「不回信」。叫醒（背景工作結束）不用回。',
  inputSchema: { type: 'object', properties: {
    to: { type: 'string', description: '那一件的代號，例如 #j612' },
    text: { type: 'string', description: '給那一件寄件人看的回覆全文（markdown）' },
  }, required: ['to', 'text'] },
}
export const OPEN_TOOL = {
  name: 'open_items',
  description: '列出你收到、還沒回的件（代號和來處）。',
  inputSchema: { type: 'object', properties: {} },
}

export async function handle(name: string, args: Record<string, unknown>): Promise<ReturnType<typeof text>> {
  if (!SOCK) return text('codex-runner 的回覆通道沒設定（CODEX_RUNNER_ANSWER_SOCK）', true)
  try {
    if (name === 'answer') {
      const r = await runner('/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: args.to, text: args.text }) })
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
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [ANSWER_TOOL, OPEN_TOOL] }))
  server.setRequestHandler(CallToolRequestSchema, async req => handle(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>) as any)
  await server.connect(new StdioServerTransport())
}
