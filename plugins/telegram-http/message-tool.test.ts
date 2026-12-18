import { Journal } from './lanes-state.ts'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageTool } from './message-tool.ts'
import { handoffPreview, peerPreview, savedHandoffPreview } from './lanes-digest.ts'
import { laneToolsFor } from './lanes.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startTgDaemon } from './test-fixtures/tg-daemon.ts'

const at = '2026-12-11T15:12:00.000Z'
const body = '第二批對帳完成。\n兩筆差額已附在報表。'
const call = { number: 37042, from: 'kairos', to: 'nestor', line: 'call', at, text: body }
const output = 'kairos → nestor｜call｜' + at + '｜mesh 37042\n' + body
function fixture(req?: (path: string) => Promise<{ status: number; json: any } | null>) {
  const root = mkdtempSync(join(tmpdir(), 'message-'))
  return { root, tool: new MessageTool('nestor', root, root, root, req) }
}

test('WO-227: sender reads the exact item event, scoped by participants and rail, after a restart', async () => {
  const note = '分流：已交主線，併批（對話線已停止）'
  const row = { id: '99', from: 'nestor', member: 'iris', kind: 'call', payload: { msg_id: 42 } }
  const paths: string[] = []
  let ready = false
  const get = async (p: string) => {
    paths.push(p)
    if (p.startsWith('/v1/members/iris/items?')) return { status: 200, json: p.includes('cursor=')
      ? { items: [row] }
      : { items: [{ ...row, id: '91', from: 'other' }, { ...row, id: '92', kind: 'mail' }], next_cursor: 'next' } }
    if (p !== '/v1/items/99') return null
    return { status: 200, json: { data: { ...row, events: [
      { kind: 'reassigned', note: 'private handover' }, { kind: 'claimed', note },
      ...(ready ? [{ kind: 'in_session', note }, { kind: 'completed', note: '分流：已交主線\nother' }] : [])] } } }
  }
  const { tool, root } = fixture(get)
  tool.remember('call', 42, 'nestor', 'iris', body, at)
  const again = new MessageTool('nestor', root, root, root, get)
  expect(await again.call({ id: 42 })).not.toContain(note)
  ready = true
  const text = await again.call({ id: 42 })
  expect(text).toContain(note)
  expect(text).toContain(body)
  expect(text).not.toMatch(/other|private/)
  expect(paths.filter(p => p.startsWith('/v1/items/'))).toEqual(['/v1/items/99', '/v1/items/99'])
  expect(await again.routes?.recent(['iris'])).toEqual(['mesh 42 → iris｜' + note])
  expect(await again.routes?.recent(['atlas'])).toEqual([])
})

test('WO-227: pull routing uses only fixed targets and never exposes a private note', async () => {
  const row = { id: '98', from: 'nestor', member: 'iris', kind: 'call', payload: { msg_id: 42 } }
  let note = 'private note'
  const { tool } = fixture(async p => p.includes('/items?') ? { status: 200, json: { items: [row] } }
    : { status: 200, json: { data: { ...row, events: [{ kind: 'legacy_route', note }] } } })
  tool.remember('call', 42, 'nestor', 'iris', body)
  expect(await tool.routes?.recent()).toEqual([])
  for (const [target, text] of [['main', '已交主線'], ['batch', '已交主線，併批'], ['lane', '已交車道'], ['ledger', '只記帳']]) {
    note = target
    expect(await tool.call({ id: 42 })).toContain('分流：' + text + '（')
  }
})

test('WO-227: a stored pull letter uses its first read receipt, never a checkmark or a different recipient', async () => {
  const row = { id: '11', from: 'nestor', member: 'iris', kind: 'mail', mail_id: '42', state: 'completed', events: [{ kind: 'legacy_done' }] }
  const receipt = { member: 'iris', read_by_session: 'iris.mail.7', read_at: '' }
  const { tool } = fixture(async path => {
    if (path.includes('/items?')) return { status: 200, json: { items: [row] } }
    if (path === '/v1/items/11') return { status: 200, json: { data: row } }
    if (path === '/v1/mail/42') return { status: 200, json: { data: { id: '42', from: 'nestor', recipients: [receipt] } } }
    return null
  })
  const read = () => tool.routes!.lookup({ line: 'mail', number: '42', to: 'iris' })
  expect(await read()).toBeUndefined()
  receipt.read_at = at
  expect(await read()).toBe('分流：已交車道（車道已讀來信）')
  receipt.read_by_session = 'main'
  expect(await read()).toBe('分流：已交主線（主線已讀來信）')
  receipt.member = 'other'
  expect(await read()).toBeUndefined()
})

test('WO-227: mail sent and a call of the same number keep distinct delivery outcomes', async () => {
  const rows = [
    { id: '1', from: 'nestor', member: 'iris', kind: 'mail', mail_id: '42' },
    { id: '2', from: 'nestor', member: 'iris', kind: 'call', payload: { msg_id: 42 } },
  ]
  const { tool } = fixture(async p => {
    if (p.startsWith('/v1/members/iris/items?')) return { status: 200, json: { items: rows } }
    const i = Number(p.split('/').pop()) - 1
    const note = i === 0 ? '分流：已交車道（車道處理來信）' : '分流：只記帳（對話線已停止，不用回覆）'
    return { status: 200, json: { data: { ...rows[i], events: [{ kind: i === 0 ? 'in_session' : 'completed', note }] } } }
  })
  tool.mail('POST','/api/mesh/mail/send',{ to: 'iris', body },{ status: 200, json: { id: 42, stored: true } })
  tool.remember('call', 42, 'nestor', 'iris', body)
  expect(await tool.call({ id: 'mail-42' })).toContain('已交車道')
  expect(await tool.call({ id: 'mesh 42' })).toContain('只記帳')
  expect(await fixture(async p => p.includes('/items?') ? { status: 200, json: { items: [rows[0]] } }
    : { status: 200, json: { data: { ...rows[0], state: 'waiting', events: [] } } }).tool.routes?.recent(undefined, 1, [{ id: 42, to: 'iris' }]))
    .toEqual(['#42 → iris｜等候收件端回報分流'])
})

test('opening a legacy envelope without a timestamp keeps the original relative read time', async () => {
  const { tool } = fixture()
  const body = '請 20 分鐘內回覆'
  tool.item({ id: '1', kind: 'mail', from: 'iris', member: 'nestor', mail_id: '55', created_at: at,
    updated_at: '2026-12-11T15:52:00.000Z', payload: { body } } as any, 'agent')
  expect(await tool.call({ id: 'mail-55' })).toContain('2026-12-11T15:32:00.000Z')
  const json = { id: 55, from: 'iris', to: 'nestor', body }
  const sent = tool.mail('GET', '/api/mesh/mail/55', undefined, { status: 200, json })
  expect(sent).toBe(at)
  expect(await tool.call({ id: 'mail-55' })).toContain('2026-12-11T15:32:00.000Z')
})

test('visible numbers address exactly the stored inbound call or mail, even while the old inbox item is still pending', async () => {
  const paths: string[] = []
  const { root, tool } = fixture(async p => { paths.push(p); return null })
  writeFileSync(join(root, 'onsen-inbox.json'), JSON.stringify({ pending: [
    { seq: 12, kind: 'peer_call', sender: 'kairos', at, refs: { btcc_msg_id: 37042 }, payload: { text: body, reply_to_id: 15 } },
    { seq: 13, kind: 'peer_mail', sender: 'iris', at, payload: { mail_id: '206874', text: '來信全文' } },
    { seq: 15, kind: 'person_message', sender: 'joey', payload: { msg_id: 15, text: '人員對話' } },
  ] }))
  for (const id of [37042, '37042', 'mesh 37042', 'mesh-37042', 'btcc_msg_id:37042']) expect(await tool.call({ id })).toBe(output)
  for (const id of ['#206874', 'mail-206874', 206874]) expect(await tool.call({ id })).toBe(`iris → nestor｜mail｜${at}｜#206874\n來信全文`)
  expect(paths).toEqual([])
  expect(await tool.call({ id: 15 })).not.toContain('人員對話')
  expect(paths).toEqual(['/v1/messages/15/full'])
})

test('mail body deadline is recorded with the full letter and visible after restart without editing the body', async () => {
  const { root, tool } = fixture()
  const body = '> within 1m\n開錄後 15 分鐘交第一版'
  const sent_at = '2026-12-09T11:06:00Z'
  tool.mail('GET', '/api/mesh/mail/206210?by=lane', {}, { status: 200, json: {
    id: 206210, from: 'iris', sent_at, deadline: '2026-12-09T12:30:00Z', body,
  } })
  const expected = { phrase: '15 分鐘', at: '2026-12-09T11:21:00.000Z' }
  expect(JSON.parse(readFileSync(join(root, 'full-messages', 'mail-206210.json'), 'utf8'))).toMatchObject({ body_deadline: expected, text: body })
  tool.received({ line: 'mail', mail_id: '206211', text: '通知', body: 'by 14:30', sent_at, sender_tz: 'Europe/London' }, 'iris', undefined)
  tool.item({ id: 'item-12', number: 17, member: 'nestor', from: 'iris', kind: 'mail', mail_id: '12', session_id: null,
    state: 'waiting', reason: null, version: 1, updated_at: at, refs: [], payload: { body, text: '新信通知', sent_at } }, 'agent')
  tool.remember('call', 13, 'iris', 'nestor', body, sent_at)
  const restarted = new MessageTool('nestor', root, root, root)
  for (const id of ['#206210', '#12']) {
    const result = await restarted.call({ id })
    expect(result.split('\n')[0]).toContain('內文期限「15 分鐘」→ 2026-12-09T11:21:00.000Z')
    expect(result.split('\n').slice(1).join('\n')).toBe(body)
  }
  expect(await restarted.call({ id: '#206211' })).toContain('內文期限「by 14:30」→ 2026-12-09T14:30:00.000Z')
  expect(await restarted.call({ id: 'mesh 13' })).not.toContain('內文期限')
})

test('a successful send and an opened letter retain their bodies for later reads, and colliding numbers require a line', async () => {
  const { root, tool } = fixture()
  tool.remember('call', 8, 'nestor', 'iris', 'a'.repeat(3500), at)
  tool.mail('GET', '/api/mesh/mail/8?by=lane', {}, { status: 200, json: { id: 8, from: 'iris', to: 'nestor', created_at: at, body: '信件全文' } })
  tool.mail('POST', '/api/mesh/mail/8/reply', { body: '回覆全文' }, { status: 200, json: { id: 9, stored: true } })
  const restarted = new MessageTool('nestor', root, root, root)
  expect(await restarted.call({ id: 8 })).toContain('請指定 mesh 8 或 mail-8')
  expect(await restarted.call({ id: 'mesh 8' })).toContain('a'.repeat(3500))
  expect(await restarted.call({ id: '#8' })).toContain('信件全文')
  expect(await restarted.call({ id: '#9' })).toMatch(/nestor → iris.*\n回覆全文$/)
  tool.item({ id: 'item-10', number: 15, member: 'nestor', from: 'iris', kind: 'mail', mail_id: '10', session_id: null,
    state: 'waiting', reason: null, version: 1, updated_at: at, refs: [], payload: { body, text: '新信通知', sent_at: at } }, 'agent')
  tool.received({ text: '新信通知', item_kind: 'peer_mail' }, 'iris', undefined, '10')
  expect(await restarted.call({ id: '#10' })).toBe('iris → nestor｜mail｜' + at + '｜#10\n' + body)
  tool.remember('call', 22, 'other', 'stranger', 'foreign')
  expect(await restarted.call({ id: 22 })).not.toContain('foreign')
})

test('legacy run envelope and short outgoing ledger hit, a capped ledger preview and reply_to do not claim another message', async () => {
  const { root, tool } = fixture()
  mkdirSync(join(root, 'lanes'))
  writeFileSync(join(root, 'lanes', 'state.jsonl'), JSON.stringify({ ts: at, rec: 'run', id:'r', state:'running', ev: { id: 'mesh-37042', btcc_msg_id: 37042, source: 'mesh', from: 'kairos', line: 'call', text: body } }) + '\n')
  const journal = new Journal(join(root,'lanes/state.db'))
  journal.load()
  journal.close()
  const sent = (id: number, text: string) => ({ ts: at, kind: 'action', lane: 'main', text: 'send_to_agent(call) → iris：' + text, refs: { line: 'call', btcc_msg_id: id, reply_to: 333 } })
  writeFileSync(join(root, 'ledger.jsonl'), [sent(37043, '已收'), sent(37044, 'A'.repeat(300))].map(r => JSON.stringify(r)).join('\n') + '\n')
  expect(await tool.call({ id: 37042 })).toBe(output)
  expect(await tool.call({ id: 37043 })).toEndWith('\n已收')
  expect(await tool.call({ id: 37044 })).not.toContain('AAAA')
  expect(await tool.call({ id: 333 })).not.toContain('已收')
})

test('remote full text checks the number and line, with distinct denied, unknown and old-server replies', async () => {
  let answer: { status: number; json: any } = { status: 200, json: { data: call } }
  const paths: string[] = [], { tool } = fixture(async p => { paths.push(p); return answer })
  expect(await tool.call({ id: 'mesh 37042' })).toBe(output)
  expect(paths).toEqual(['/v1/messages/37042/full'])
  expect(await tool.call({ id: '#37042' })).toContain('查無訊息')
  expect(await tool.call({ id: 42 })).not.toContain(body)
  answer = { status: 403, json: {} }
  expect(await tool.call({ id: 99 })).toBe('你不是這一則的寄件人、收件人或他們的主管，讀不到全文。')
  for (const json of [{ detail: 'Not Found' }, { error: { code: 'not_found', message: 'v1 沒有這個端點：/messages/99/full' } }]) {
    answer = { status: 404, json }
    expect(await tool.call({ id: 99 })).toContain('這個版本的 Onsen 還不能提供訊息全文')
  }
  answer = { status: 404, json: { error: { code: 'not_found', message: '查無此訊息' } } }
  expect(await tool.call({ id: 99 })).toBe('查無訊息 99。')
  const n = paths.length
  for (const id of [0, '../42', '1e2', 'mesh 42A', Number.MAX_SAFE_INTEGER + 1]) expect(await tool.call({ id })).toContain('完整的訊息編號')
  expect(paths).toHaveLength(n)
})

test('60,000 Unicode characters per part with exact remainder, and markers for new and persisted previews', async () => {
  const { tool } = fixture()
  const first = '字'.repeat(59_999) + '🙂', second = '🙂'.repeat(60_000)
  tool.received({ msg_id: 37042, text: first + second + '尾' }, 'kairos', 37042)
  expect(await tool.call({ id: 37042 })).toEndWith('\n' + first + '\n…（還有 60001 字，續讀：message(37042, part=2)）')
  expect(await tool.call({ id: 37042, part: 2 })).toEndWith('\n' + second + '\n…（還有 1 字，續讀：message(37042, part=3)）')
  expect(await tool.call({ id: 37042, part: 3 })).toEndWith('\n尾')
  expect(await tool.call({ id: 37042, part: 4 })).toContain('共 3 部分')
  for (const part of [-1, 0, 1.5, '2']) expect(await tool.call({ id: 37042, part })).toContain('整數')
  expect(peerPreview('a'.repeat(301), 'main', 37042, 'call')).toBe('a'.repeat(300)+'…（全文：message(37042)）')
  expect(peerPreview('a'.repeat(201), 'lane', 'mail-8', 'mail')).toBe('a'.repeat(200)+'…（全文：message("mail-8")）')
  const old = '12345〔後面還有 4 字，全文見 ledger_query(handoff="ho-abcd")〕'
  expect(savedHandoffPreview(old, 3, 'ho-abcd')).toBe(handoffPreview('123456789', 3, 'ho-abcd'))
  // a cut ends on a sentence when one ends in the last fifth of the budget, and the count of what is left starts there
  const delivery = '第一筆差額 1,204.55 USDT 已對上。' + '第二筆差額 88.10 USDT 還在查，原因是費率表版本。' + '後面是明細'.repeat(20)
  const cut = handoffPreview(delivery, 60, 'ho-abcd')            // 24 + 30 characters of sentences, then the cut would fall inside 「後面是明細」
  expect(cut.startsWith('第一筆差額 1,204.55 USDT 已對上。第二筆差額 88.10 USDT 還在查，原因是費率表版本。〔後面還有 ')).toBe(true)
  expect(cut).toContain('〔後面還有 ' + ('後面是明細'.repeat(20)).length + ' 字〕')
  expect(savedHandoffPreview(cut, 60, 'ho-abcd')).toBe(cut)                       // clipping a saved one again changes nothing
  expect(handoffPreview('1,204.55 USDT' + 'x'.repeat(100), 10, 'ho-abcd')).toStartWith('1,204.55 〔')
  for (const kind of ['worker', 'fork', 'reflex', 'curator', 'synthesis', 'mail'] as const) expect(laneToolsFor(kind).some(t => t.name === 'message')).toBe(true)
})

test('long handoff lines end at a word or CJK boundary without splitting a number', () => {
  const prefix = '表'.repeat(2800) + '。' + '均價'.repeat(496)
  for (const token of ['1,204.55', '-0.3804', '３９００.０２', '1.1e-09', 'wave_max_on']) {
    for (let i = 1; i < token.length; i++) {
      expect(handoffPreview(prefix + token + ' 元', prefix.length + i, 'ho-test')).toStartWith(`${prefix}〔後面還有 ${token.length + 2} 字〕`)
    }
  }
  expect(handoffPreview('明'.repeat(3799) + '🟢尾', 3800, 'ho-test')).toStartWith('明'.repeat(3799) + '〔後面還有 2 字〕')
  expect(handoffPreview('1'.repeat(4000), 3800, 'ho-test')).toStartWith('〔後面還有 4000 字〕')
})

test('the main MCP tool reads a local inbox original with Onsen recording off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'message-main-')), api = startBotApiMock()
  let daemon
  try {
    daemon = await startTgDaemon(api, root, 111, { LANES_AGENT: 'nestor', AGENT_INBOX_SELF: 'nestor', GENESIS_LANES: '0', ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1' })
    const inbox = join(daemon.ws, '.agent-inbox-state')
    const writer = new MessageTool('nestor', join(daemon.ws, '.lanes'), inbox, daemon.stateDir)
    writer.remember('call', 37042, 'kairos', 'nestor', body, at)
    expect((await (await daemon.client()).listTools()).tools.some(t => t.name === 'message')).toBe(true)
    expect((await daemon.call('message', { id: 37042 })).text).toBe(output)
  } finally { await daemon?.stop(); api.stop() }
}, 20_000)
