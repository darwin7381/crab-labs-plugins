import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_HISTORY_TOOL, OnsenClient } from './onsen-client.ts'

const fixture = 'mesh_history_fixture_0123456789'
const body = '一行\n' + '全文'.repeat(250)
const document = '# Onsen 對話紀錄\n\n## kot ／ Joey ｜ #31 ｜ 12-14 16:10 台北\n\n> 前一句\n\n' + body + '\n'
const page = { total: 4, size_cut: 2, messages: [
  { id: 32, agent: 'kot', chat: '42', at: '2026-12-14T08:10:00Z', from: 'joey', sender: 'joey', direction: 'in', client_msg_id: '6420', body },
  { id: 31, agent: 'sandwich-duke', chat: '42', at: '2026-12-14T08:09:00Z', from: 'sandwich-duke', sender: 'main', direction: 'out', body: '回答' },
] }

function stub() {
  const seen: URL[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const url = new URL(req.url), p = url.searchParams
    seen.push(url)
    if (req.method !== 'GET' || req.headers.get('authorization') !== 'Bearer ' + fixture) return new Response(null, { status: 401 })
    if (p.get('agent')?.includes('denied')) return Response.json({ detail: 'denied' }, { status: 403 })
    if (p.get('ids') === 'bad') return Response.json({ detail: '訊息編號錯誤' }, { status: 400 })
    if (p.get('q') === 'offline') return new Response(null, { status: 503 })
    if (p.get('export') === 'md') return new Response(document, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
    if (url.pathname === '/api/onsen/messages') return Response.json(page)
    if (['/api/onsen/messages/32', '/api/onsen/messages/tg:6420'].includes(url.pathname)) return Response.json(page.messages[0])
    return new Response(null, { status: 404 })
  } })
  return { seen, base: 'http://127.0.0.1:' + server.port + '/api/onsen', stop: () => server.stop(true) }
}

function connector(base: string) {
  return new OnsenClient({ base, agent: 'nestor', dir: mkdtempSync(join(tmpdir(), 'history-')), record: false,
    credential: () => fixture, joeyChat: () => '42', log: () => {} })
}

test('chat_history sends one combined query, keeps full text, and labels both conversations and size omissions', async () => {
  const s = stub(), c = connector(s.base)
  try {
    const args = { agent: 'kot,sandwich-duke', from: 'joey', direction: 'in', full: true,
      q: '平均價|區間', ids: '6402,tg:6420,#31', before: 333, limit: 4 }
    const answer = await c.callChatHistoryTool(args)
    expect(s.seen).toHaveLength(1)
    expect(Object.fromEntries(s.seen[0]!.searchParams)).toEqual({ ...args, full: 'true', chat: '42', limit: '4', before: '333' })
    expect(answer).toContain(body)
    expect(answer).not.toContain('全文用 id 取')
    expect(answer).toContain('因大小限制省略 2 則')
    expect(answer).toContain('kot / 42｜')
    expect(answer).toContain('sandwich-duke / 42｜')
    expect(answer.indexOf('#31')).toBeLessThan(answer.indexOf('#32'))
    expect(await c.callChatHistoryTool({ scope: 'subordinates', id_range: '#31-#32', export: 'md' })).toBe(document)
    expect(Object.fromEntries(s.seen[1]!.searchParams)).toEqual({ scope: 'subordinates', chat: '42', limit: '200', id_range: '#31-#32', export: 'md' })
    expect(await c.callChatHistoryTool({ agent: 'kot', id: '#32' })).toContain(body)
    expect(s.seen[2]!.pathname + s.seen[2]!.search).toBe('/api/onsen/messages/32?agent=kot')
    await c.callChatHistoryTool({ agent: 'kot,sandwich-duke', id: '6420', direction: 'out' })
    expect(s.seen[3]!.searchParams.get('id')).toBe('6420')
    expect(CHAT_HISTORY_TOOL.description).toContain('Codex 或腳本用 `onsen-history`')
  } finally { s.stop() }
})

test('chat_history rejects conflicting selectors and never substitutes local rows for a refused or unsupported search', async () => {
  const s = stub(), c = connector(s.base)
  try {
    for (const args of [{ id: '1', ids: '1,2' }, { scope: 'subordinates', agent: 'kot' }, { direction: 'up' }, { export: 'pdf' }]) {
      await expect(c.callChatHistoryTool(args)).rejects.toThrow()
    }
    expect(s.seen).toHaveLength(0)
    expect(await c.callChatHistoryTool({ agent: 'kot,denied' })).toContain('沒有權限')
    expect(await c.callChatHistoryTool({ ids: 'bad' })).toContain('訊息編號錯誤')
    for (const args of [{ scope: 'subordinates' }, { from: 'joey' }, { id_range: '1-9' }, { export: 'md' }]) {
      const result = await c.callChatHistoryTool({ ...args, q: 'offline' })
      expect(result).toContain('503')
      expect(result).not.toContain('本機暫存')
    }
  } finally { s.stop() }
})
