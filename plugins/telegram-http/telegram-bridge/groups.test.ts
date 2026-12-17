import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from './agent.ts'
import { OLD_MS } from './outbound.ts'
import { FakeOnsen, FakeTelegram, until } from './fakes.ts'
import { Bridge, configFromEnv } from './telegram-bridge.ts'
import { messageKey, telegramMentions } from './groups.ts'

const a = '101:lab-a', b = '102:lab-b'
const supergroup = { id: -100212, type: 'supergroup' }, group = { id: -23, type: 'group' }
const from = { id: 42, first_name: 'Guest' }, date = 1_700_000_000
let bridge: Bridge, tg: FakeTelegram, onsen: FakeOnsen, dir: string, logs: string[]

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wo217-bridge-'))
  tg = new FakeTelegram()
  onsen = new FakeOnsen()
  logs = []
  const log = (level: string, message: string) => logs.push(level + ' ' + message)
  const cfg = configFromEnv({ HOME: dir, TELEGRAM_BRIDGE_MACHINE: 'lab', TELEGRAM_BRIDGE_STATE_DIR: dir,
    TELEGRAM_API_ROOT: tg.root, ONSEN_BASE: onsen.base, TELEGRAM_BRIDGE_POLL_TIMEOUT_S: '1', TELEGRAM_BRIDGE_SORRY_S: '0.1' })
  bridge = new Bridge(cfg, { log })
  bridge.onsen.token = () => 'test'
  onsen.creds.set('test', cfg.name)
  for (const [member, token, username] of [['lab-a', a, 'lab_a_bot'], ['lab-b', b, 'lab_b_bot']] as const) {
    const sd = join(dir, member)
    mkdirSync(sd)
    writeFileSync(join(sd, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['42'],
      groups: { [group.id]: { allowFrom: ['42'] }, [supergroup.id]: { requireMention: true, allowFrom: [] } },
      mentionPatterns: member === 'lab-b' ? ['[', '小乙'] : [] }))
    tg.addBot(token, username)
    const agent = new Agent(member, sd, 'test', { token, mtime: 0 }, { bridgeDir: dir, tgOptions: cfg.tg, log })
    agent.username = username
    bridge.agents.set(member, agent)
  }
  await bridge.register()
  await bridge.syncEndpoints()
  await until(() => onsen.chatWrites.length === 4 && [a, b].every(bot => tg.callsOf(bot, 'getUpdates').length > 0), 2000, 'startup membership reports complete')
  onsen.chatWrites.length = 0
})
afterEach(async () => {
  await bridge.stop()
  tg.stop()
  onsen.stop()
  rmSync(dir, { recursive: true, force: true })
})

const confirmed = () => until(() => tg.unconfirmed(a) + tg.unconfirmed(b) === 0, 5000, 'both pollers confirmed')
function memberUpdate(oldStatus: string, newStatus: string, user = 101) {
  return { my_chat_member: { chat: group, date, old_chat_member: { status: oldStatus, user: { id: user } },
    new_chat_member: { status: newStatus, user: { id: user } } } }
}

test('both bots confirm a supergroup line without reacting to the write response', async () => {
  const requests = spyOn(bridge.onsen, 'req')
  const message = { message_id: 5, from, chat: supergroup, date, text: '你好' }
  tg.push(a, { message })
  await confirmed()
  tg.push(b, { message })
  await confirmed()
  expect(onsen.messages).toHaveLength(1)
  expect(onsen.messages[0]).toMatchObject({ member: 'lab-a', chat: '-100212', mentions: [], idem_key: 'tg:-100212:5',
    aliases: [{ member: 'lab-a', chat: '-100212', client_msg_id: '5' }, { member: 'lab-b', chat: '-100212', client_msg_id: '5' }] })
  const posts = requests.mock.calls.map((call, i) => ({ call, i })).filter(({ call }) => call[1] === '/bridge/messages')
  expect(posts.map(({ call }) => [(call[2] as any).member, call[3]?.idem])).toEqual([['lab-a', 'tg:-100212:5'], ['lab-b', 'tg:-100212:5']])
  const result = await requests.mock.results[posts[1]!.i]!.value
  expect(result.json.data).toMatchObject({ duplicate: true, message_id: onsen.messages[0].id })
  expect(bridge.agents.get('lab-b')!.stats.duplicates).toBe(1)
  expect(logs.filter(l => /^(warn|error)/.test(l))).toEqual([])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([])
  expect(onsen.bad).toEqual([])
})

test('basic-group writes and replays without data.to never acknowledge locally', async () => {
  const message = { chat: group, from, date, text: '你好' }
  tg.push(b, { message: { ...message, message_id: 81 } })
  await confirmed()
  tg.push(a, { message: { ...message, message_id: 7 } })
  tg.push(b, { message: { ...message, message_id: 81 } })
  await confirmed()
  expect(onsen.messages).toHaveLength(1)
  expect(bridge.agents.get('lab-a')!.stats.duplicates).toBe(1)
  expect(bridge.agents.get('lab-b')!.stats.duplicates).toBe(1)
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
})

test('a group conflict and the following fresh write both finish without an intake reaction', async () => {
  onsen.answers.push({ path: /POST .*\/bridge\/messages$/, status: 409, json: { error: { code: 'version_conflict' } } })
  for (const id of [1, 2]) tg.push(a, { message: { chat: supergroup, from, date, text: 'line', message_id: id } })
  await confirmed()
  expect(onsen.messages.map(m => m.client_msg_id)).toEqual(['2'])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
})

test('basic group dedupes different bot-local ids by person, second and raw caption; the gate still checks the sender', async () => {
  const m = { from, date, chat: group, caption: '附件' }
  tg.push(a, { message: { ...m, message_id: 7 } })
  tg.push(b, { message: { ...m, message_id: 81 } })
  tg.push(b, { message: { ...m, message_id: 82, date: date + 1 } })
  tg.push(b, { message: { ...m, message_id: 83, caption: '不同' } })
  tg.push(b, { message: { ...m, message_id: 84, from: { id: 99 } } })
  await confirmed()
  expect(onsen.messages.map(m => m.idem_key).sort()).toEqual([
    'tg:-23:42:1700000000:c7225dbf105eeed5', 'tg:-23:42:1700000001:c7225dbf105eeed5',
    'tg:-23:42:1700000000:f2632a784b0d7c93',
  ].sort())
})

test('identical basic-group posts from one sender in one second share a key when only their bot-local numbers differ', async () => {
  for (const id of [7, 8]) tg.push(a, { message: { chat: group, from, date, text: '收到', message_id: id } })
  await confirmed()
  expect(onsen.messages).toHaveLength(1)
  expect(onsen.messages[0].aliases).toEqual([
    { member: 'lab-a', chat: '-23', client_msg_id: '7' }, { member: 'lab-a', chat: '-23', client_msg_id: '8' },
  ])
})

test('three basic-group album photos get three keys across both bots, including two without captions', async () => {
  for (const [token, offset] of [[a, 10], [b, 80]] as const) {
    for (let i = 0; i < 3; i++) {
      const file = offset + '-photo-' + i
      tg.files.set('f/' + file, new Uint8Array([i]))
      tg.push(token, { message: { chat: group, from, date, message_id: offset + i, media_group_id: 'album',
        ...(i === 0 ? { caption: '三張' } : {}), photo: [{ file_id: file, file_unique_id: 'photo-' + i, file_size: 1 }] } })
    }
  }
  await confirmed()
  expect(onsen.messages).toHaveLength(3)
  expect(new Set(onsen.messages.map(m => m.idem_key)).size).toBe(3)
  expect(onsen.files.size).toBe(3)
  expect([...bridge.agents.values()].reduce((n, bot) => n + bot.stats.duplicates, 0)).toBe(3)
})

test('basic-group keys include stable album, file and forward identities', () => {
  const key = (extra: Record<string, unknown>) => messageKey('lab-a', { chat: group, from, date, ...extra })
  for (const kind of ['photo', 'video', 'video_note', 'voice', 'sticker', 'animation', 'audio', 'document']) {
    const media = (id: string, unique: string) => kind === 'photo' ? [{ file_id: id, file_unique_id: unique }] : { file_id: id, file_unique_id: unique }
    expect(key({ [kind]: media('bot A', 'one') })).toBe(key({ [kind]: media('bot B', 'one') }))
    expect(key({ [kind]: media('bot A', 'one') })).not.toBe(key({ [kind]: media('bot A', 'two') }))
    expect(key({ [kind]: media('id', 'one'), media_group_id: 'first' })).not.toBe(key({ [kind]: media('id', 'one'), media_group_id: 'next' }))
  }
  const origin = { type: 'channel', chat: { id: -10048 }, date, message_id: 11 }
  expect(key({ forward_origin: origin })).not.toBe(key({ forward_origin: { ...origin, message_id: 12 } }))
  const link = (url: string) => ({ text: '圖', entities: [{ type: 'text_link', offset: 0, length: 1, url }] })
  expect(key(link('tg://user?id=1'))).not.toBe(key(link('tg://user?id=2')))
  const rich = (file_id: string, text: string) => ({ rich_message: { blocks: [
    { type: 'paragraph', text }, { type: 'photo', photo: [{ file_id, file_unique_id: 'pic' }] },
  ] } })
  expect(key(rich('bot-a-pic', '甲'))).toBe(key(rich('bot-b-pic', '甲')))
  expect(key(rich('bot-a-pic', '甲'))).not.toBe(key(rich('bot-a-pic', '乙')))
})

test('each writer forwards all Telegram account mentions, including new ones on a duplicate', async () => {
  const req = spyOn(bridge.onsen, 'req')
  const msg = { from, chat: group, date }
  const caption = '👋 @LAB_B_BOT @unknown A B'
  const entities = [{ type: 'mention', offset: 3, length: 10 }, { type: 'mention', offset: 14, length: 8 },
    { type: 'text_mention', offset: 23, length: 1, user: { id: 303, username: 'other_bot' } },
    { type: 'text_mention', offset: 25, length: 1, user: { id: 404 } }]
  tg.push(a, { message: { ...msg, message_id: 1, caption, caption_entities: entities.slice(0, 2) } })
  await confirmed()
  tg.push(b, { message: { ...msg, message_id: 81, caption, caption_entities: entities } })
  await confirmed()
  const posts = req.mock.calls.filter(c => c[1] === '/bridge/messages').map(c => c[2] as any)
  const key = 'tg:' + messageKey('lab-a', { ...msg, caption })
  expect(posts.map(p => [p.member, p.idem_key, p.mentions])).toEqual([
    ['lab-a', key, ['@LAB_B_BOT', '@unknown']],
    ['lab-b', key, ['@LAB_B_BOT', '@unknown', '@other_bot', '404']],
  ])
  expect(onsen.messages).toHaveLength(1)
  expect(bridge.agents.get('lab-b')!.stats.duplicates).toBe(1)
  tg.push(a, { message: { ...msg, message_id: 2, text: '/help@remote_bot @remote_bot', entities: [
    { type: 'bot_command', offset: 0, length: 16 }, { type: 'mention', offset: 17, length: 11 },
  ] } })
  tg.push(a, { message: { ...msg, message_id: 3, text: '小乙' } })
  tg.push(a, { message: { ...msg, message_id: 4, text: 'reply', reply_to_message: { message_id: 2, from: { username: 'lab_b_bot' } } } })
  await confirmed()
  expect(onsen.messages.slice(1).map(m => m.mentions)).toEqual([['@remote_bot', '@remote_bot'], ['@lab_b_bot'], []])
})

test('a configured name in a caption names the carried bot on each write and preserves every Telegram mention', async () => {
  const calls = spyOn(bridge.onsen, 'req')
  const caption = '@far_bot 小乙 @far_bot'
  const message = { chat: group, from, date, caption, caption_entities: [
    { type: 'mention', offset: 0, length: 8 }, { type: 'mention', offset: 12, length: 8 },
  ] }
  expect(telegramMentions(message)).toEqual(['@far_bot', '@far_bot'])
  tg.push(a, { message: { ...message, message_id: 7 } })
  await confirmed()
  tg.push(b, { message: { ...message, message_id: 81 } })
  await confirmed()
  const mentions = calls.mock.calls.filter(c => c[1] === '/bridge/messages').map(c => (c[2] as any).mentions)
  expect(mentions).toEqual([['@far_bot', '@far_bot', '@lab_b_bot'], ['@far_bot', '@far_bot', '@lab_b_bot']])
  expect(onsen.messages).toHaveLength(1)
  tg.push(a, { message: { ...message, message_id: 8, caption: '小乙 @LAB_B_BOT', caption_entities: [{ type: 'mention', offset: 3, length: 10 }] } })
  await confirmed()
  expect(onsen.messages[1]!.mentions).toEqual(['@LAB_B_BOT'])
})

test('nested rich text keeps its basic-group key when the second bot sees more mention entities', async () => {
  const calls = spyOn(bridge.onsen, 'req')
  const rich = (text: unknown) => ({ blocks: [{ type: 'blockquote', blocks: [{ type: 'paragraph', text }] }] })
  const message = { chat: group, from, date, message_id: 7 }
  tg.push(a, { message: { ...message, rich_message: rich('@far_bot /help@next_bot 客人') } })
  await confirmed()
  tg.push(b, { message: { ...message, message_id: 81, rich_message: rich([
    { type: 'mention', username: 'far_bot' }, ' ', { type: 'bot_command', bot_command: '/help@next_bot' },
    ' ', { type: 'text_mention', user_id: 404, text: '客人' },
  ]) } })
  await confirmed()
  const posts = calls.mock.calls.filter(c => c[1] === '/bridge/messages').map(c => c[2] as any)
  expect(posts.map(p => p.mentions)).toEqual([[], ['@far_bot', '@next_bot', '404']])
  expect(posts[0].idem_key).toBe(posts[1].idem_key)
  expect(onsen.messages).toHaveLength(1)
})

test('a bare group slash is text and either bridge writes an addressed command for Onsen', async () => {
  tg.text(a, from.id, '/clear', { chat: supergroup })
  tg.text(a, from.id, '/clear@lab_b_bot', { chat: supergroup, entities: [{ type: 'bot_command', offset: 0, length: 16 }] })
  await confirmed()
  expect(onsen.messages.map(m => [m.text, m.kind, m.mentions])).toEqual([
    ['/clear', 'text', []], ['/clear@lab_b_bot', 'command', ['@lab_b_bot']],
  ])
})

test('membership transitions and migration are ordered PUTs; the new chat still needs its own allowlist entry', async () => {
  for (const u of [memberUpdate('left', 'member'), memberUpdate('member', 'administrator'), memberUpdate('administrator', 'kicked'),
    memberUpdate('left', 'member', 102), { message: { chat: group, migrate_to_chat_id: -10023, message_id: 6 } },
    { message: { from, date, chat: { id: -10023, type: 'supergroup' }, text: 'new group', message_id: 3 } }]) tg.push(a, u)
  await confirmed()
  const path = '/v1/bridge/chats/-23/members/lab-a', at = new Date(date * 1000).toISOString()
  expect(onsen.chatWrites).toEqual([{ path, body: { state: 'in', at } }, { path, body: { state: 'left', at } },
    { path: '/v1/bridge/chats/-23', body: { moved_to: '-10023' } }])
  expect(tg.callsOf(a, 'getUpdates')[0].allowed_updates).toContain('my_chat_member')
  expect(onsen.messages).toEqual([])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
})

test('disabling access suppresses join, leave and migration reports in an allowlisted group', async () => {
  const agent = bridge.agents.get('lab-a')!, access = agent.access()!
  expect(access.groups[String(group.id)]).toBeDefined()
  writeFileSync(join(agent.stateDir, 'access.json'), JSON.stringify({ ...access, dmPolicy: 'disabled' }))
  const calls = spyOn(bridge.onsen, 'req')
  tg.push(a, memberUpdate('left', 'member'))
  tg.push(a, memberUpdate('member', 'left'))
  tg.push(a, { message: { chat: group, message_id: 5, migrate_to_chat_id: supergroup.id } })
  await confirmed()
  expect(calls.mock.calls.filter(c => c[1].startsWith('/bridge/chats/'))).toHaveLength(0)
  expect(onsen.messages).toHaveLength(0)
  writeFileSync(join(agent.stateDir, 'access.json'), JSON.stringify(access))
  tg.push(a, memberUpdate('left', 'member'))
  await confirmed()
  expect(onsen.chatWrites).toHaveLength(1)
})

test('membership and migration from an unlisted group make no Onsen request even when the destination is allowed', async () => {
  const req = spyOn(bridge.onsen, 'req')
  const chat = { type: 'group', id: -404 }
  for (const [old, next] of [['left', 'member'], ['member', 'kicked']] as const) {
    const { my_chat_member } = memberUpdate(old, next)
    tg.push(a, { my_chat_member: { ...my_chat_member, chat } })
  }
  tg.push(a, { message: { chat, message_id: 3, migrate_to_chat_id: supergroup.id } })
  await confirmed()
  expect(req.mock.calls.filter(c => c[1].startsWith('/bridge/chats/'))).toHaveLength(0)
  expect(onsen.chatWrites).toEqual([])
})

test('missing chat endpoints log once per kind across bots and the next message is still written', async () => {
  for (const [token, id] of [[a, 101], [b, 102]] as const) {
    for (let i = 0; i < 2; i++) onsen.answers.push({ path: /PUT .*\/bridge\/chats\//, status: 404, json: { detail: 'Not Found' } })
    tg.push(token, memberUpdate('left', 'member', id))
    tg.push(token, { message: { chat: group, migrate_to_chat_id: -10023 } })
    tg.text(token, from.id, 'after', { chat: group })
    await confirmed()
  }
  expect(logs.filter(l => l.includes('404'))).toHaveLength(2)
  expect(onsen.messages.length).toBeGreaterThan(0)
  expect([...bridge.pollers.values()].map(p => p.stats.failed_tries)).toEqual([0, 0])
})

test.each([
  ['missing route', 404, 'not_found'],
  ['lost endpoint registration', 404, 'no_endpoint'],
  ['server failure', 503, 'unavailable'],
  ['connection loss', 0, 'ECONNRESET'],
] as const)('startup membership checks log %s at the right scope', async (_, status, code) => {
  const poller = bridge.pollers.get('lab-a')!
  await poller.stop()
  const send = bridge.onsen.fetchImpl
  const requests: string[] = []
  const mock = spyOn(bridge.onsen, 'fetchImpl').mockImplementation(async (url, init) => {
    const path = new URL(url).pathname
    if (init?.method !== 'PUT' || !path.endsWith('/members/lab-a')) return send(url, init)
    requests.push(path)
    if (!status) throw new Error(code)
    return Response.json({ error: { code } }, { status })
  })
  try {
    poller.start()
    // Each chat's first message waits for its startup membership check to finish.
    for (const chat of [group, supergroup]) tg.text(a, from.id, 'after startup', { chat })
    await confirmed()
    expect(new Set(requests).size).toBe(2)
    const warnings = logs.filter(l => l.startsWith('warn '))
    if (code === 'not_found') {
      expect(warnings.filter(l => l.includes('404'))).toEqual([expect.stringContaining('chat membership endpoint')])
    } else {
      for (const path of requests) {
        expect(warnings.filter(l => l.includes(`path=${path} error=`) && l.includes(code))).toHaveLength(1)
      }
    }
  } finally { mock.mockRestore() }
})

test('a basic group gets one outage reply even with different message numbers', async () => {
  onsen.mode = '503'
  for (const [token, id] of [[a, 7], [b, 81]] as const) tg.push(token, { message: { chat: group, from, date, text: 'offline', message_id: id } })
  await until(() => [...bridge.pollers.values()].every(p => p.stats.failed_tries > 0) && tg.sent.length > 0, 3000, 'outage notice')
  onsen.mode = 'up'
  await confirmed()
  expect(tg.sent.filter(r => r.text?.includes('Onsen 現在連不上'))).toHaveLength(1)
  expect(onsen.messages).toHaveLength(1)
})

test('edits address each bot and its local number even when both supergroup numbers match', async () => {
  const requests = spyOn(bridge.onsen, 'req')
  for (const [token, basicId] of [[a, 7], [b, 81]] as const) {
    for (const [chat, id] of [[supergroup, 7], [group, basicId]] as const) {
      const message = { chat, from, date, text: 'before', message_id: id }
      tg.push(token, { message })
      tg.push(token, { edited_message: { ...message, edit_date: date + 1, text: 'edit' } })
    }
    await confirmed()
  }
  const keys = requests.mock.calls.filter(r => r[1] === '/bridge/messages/edit').map(r => r[3]?.idem)
  expect(keys).toEqual(['tg:lab-a:-100212:7:edit:1700000001', 'tg:lab-a:-23:7:edit:1700000001',
    'tg:lab-b:-100212:7:edit:1700000001', 'tg:lab-b:-23:81:edit:1700000001'])
  expect(onsen.messages).toHaveLength(2)
  expect(onsen.edits.map(e => [e.member, e.chat, e.client_msg_id])).toEqual([
    ['lab-a', '-100212', '7'], ['lab-a', '-23', '7'], ['lab-b', '-100212', '7'], ['lab-b', '-23', '81']])
})

test('group receipts use only the addressed bot’s own alias; a privacy-filtered message gets no reaction from that bot', async () => {
  const message = { chat: group, from, date, text: 'both' }
  tg.push(a, { message: { ...message, message_id: 7 } })
  tg.push(a, { message: { ...message, text: 'only A saw this', message_id: 8 } })
  tg.push(b, { message: { ...message, message_id: 81 } })
  await confirmed()
  const at = new Date().toISOString(), chat = String(group.id)
  const receipt = (member: string, text: string) => {
    const row = onsen.messages.find(m => m.text === text)
    const alias = row.aliases.find((a: any) => a.member === member && a.chat === chat)
    return { type: 'receipt', seq: member + row.id, member, chat, at, state: 'in_session', message_id: row.id, client_msg_id: alias?.client_msg_id ?? null }
  }
  const missing = receipt('lab-b', 'only A saw this')
  expect(missing.client_msg_id).toBeNull()
  await bridge.drawBatch([receipt('lab-a', 'both'), receipt('lab-b', 'both'), receipt('lab-a', 'only A saw this'), missing])
  const seen = (token: string) => tg.callsOf(token, 'setMessageReaction').filter(r => r.reaction[0]?.emoji === '✍').map(r => r.message_id)
  await until(() => seen(a).length === 2 && seen(b).length === 1, 1500, 'recipient reactions')
  expect(seen(a)).toEqual([7, 8])
  expect(seen(b)).toEqual([81])
  expect(tg.callsOf(b, 'sendChatAction')).toHaveLength(1)
  expect(logs.filter(l => /^(warn|error)/.test(l))).toEqual([])
})

const feedMessage = (member: string, id: string, text: string) => ({
  type: 'message', seq: id, at: new Date().toISOString(), member, chat: String(supergroup.id),
  message: { id, from: member, body: { text }, attachments: [] },
})

test('the speaker draws its message once, only the receiving bot draws in_session, and the chosen bot draws the web echo', async () => {
  const chat = String(supergroup.id), line = feedMessage('lab-a', 'line', 'from A')
  await bridge.drawBatch([line, { ...line, seq: 'replay' },
    { type: 'receipt', seq: 'receipt', member: 'lab-b', chat, state: 'in_session', client_msg_id: '63', at: line.at },
    { ...feedMessage('lab-b', 'echo', 'from web'), message: { id: 'echo', from: 'guest', body: { text: 'from web' } }, origin_client: 'onsen' }])
  await until(() => tg.callsOf(b, 'setMessageReaction').length > 0, 1000, 'recipient reaction')
  expect(tg.sentTo(a, chat).map(r => r.markdown)).toEqual(['from A'])
  expect(tg.sentTo(b, chat).map(r => r.markdown)).toEqual(['〔guest 在 Onsen 傳的〕\n\nfrom web'])
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([{ chat_id: chat, message_id: 63, reaction: [{ type: 'emoji', emoji: '✍' }] }])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
  expect(onsen.reports.map(r => r.id)).toEqual(['line', 'echo'])
  await bridge.drawBatch([])
  expect(tg.sent).toHaveLength(2)
})

test('a DM uses the embedded Telegram topic name first and the stored name as fallback', async () => {
  const chat = { id: from.id, type: 'private' }
  onsen.identities.set(String(chat.id), 'tg-42')
  bridge.two.noteTopic('lab-a', String(chat.id), '7', '先前的名稱')
  const m = { chat, from, date, message_thread_id: 7, text: '私訊' }
  tg.push(a, { message: { ...m, message_id: 50, reply_to_message: { forum_topic_created: { name: '建立時的名稱' } } } })
  tg.push(a, { message: { ...m, message_id: 51 } })
  await confirmed()
  expect(onsen.messages.map(m => [m.client_msg_id, m.topic_name])).toEqual([['50', '建立時的名稱'], ['51', '建立時的名稱']])
})

test('one group topic serves both bots in feed order, including its inbound Telegram rename', async () => {
  const chat = String(supergroup.id), thread = 'thread-7'
  const open = { type: 'thread', member: 'lab-b', seq: 'open', chat, client_thread: null, thread, name: '原名', state: 'open' }
  await bridge.drawBatch([open, { ...feedMessage('lab-a', 'first', 'first'), thread }, { ...open, seq: 'again', member: 'lab-a' }])
  const ct = onsen.threads[0]?.client_thread
  expect(ct).toBeTruthy()
  expect(onsen.threads).toEqual([{ member: 'lab-b', chat, thread, client_thread: ct }, { member: 'lab-a', chat, thread, client_thread: ct }])
  expect(tg.sentTo(a)[0]?.params.message_thread_id).toBe(Number(ct))
  expect(tg.callsOf(a, 'createForumTopic')).toEqual([])
  tg.push(b, { message: { chat: supergroup, message_thread_id: Number(ct), forum_topic_edited: { name: '新名' } } })
  await confirmed()
  tg.push(a, { message: { chat: supergroup, from, date, message_id: 55, message_thread_id: Number(ct), text: 'after rename',
    reply_to_message: { forum_topic_created: { name: '原名' } } } })
  await confirmed()
  expect(onsen.messages[0]).toMatchObject({ client_thread: ct, topic_name: '新名' })
  expect(Object.keys(bridge.state.data.topics)).toEqual([chat + ':' + ct])
})

test('restart reads legacy topic keys, keeps the newest shared group name and isolates DMs', () => {
  const chat = String(supergroup.id), ct = '42', thread = 't'
  const record = { member: 'lab-a', chat, client_thread: ct, thread, name: 'old', state: 'open', at: 1 }
  writeFileSync(bridge.state.file, JSON.stringify({ topics: {
    ['lab-b:' + chat + ':t']: { ...record, member: 'lab-b', at: 2, name: 'shared' },
    ['lab-a:' + chat + ':t']: record,
    'lab-a:123:t': { ...record, chat: '123', name: 'private' },
  } }))
  const restarted = new Bridge(bridge.cfg)
  expect(restarted.two.threadOf('lab-a', chat, thread).client_thread).toBe(ct)
  expect(restarted.two.topicName('lab-a', chat, ct)).toBe('shared')
  expect(restarted.two.topicName('lab-a', '123', ct)).toBe('private')
  expect(restarted.two.topicName('lab-b', '123', ct)).toBeNull()
  restarted.state.flush()
})

const intakeAck = (seq: string, member = 'lab-b', id = '295', alias = '2') => ({
  type: 'intake_ack', seq, member, chat: String(group.id), client_msg_id: alias, message_id: id, at: new Date().toISOString(),
})

function restartDrawer() {
  const restarted = new Bridge(bridge.cfg)
  for (const [member, token] of [['lab-a', a], ['lab-b', b]] as const) {
    restarted.agents.set(member, new Agent(member, join(dir, member), 'test', { token, mtime: 0 },
      { bridgeDir: dir, tgOptions: bridge.cfg.tg, log: () => {} }))
  }
  return restarted
}

test('only the intake_ack member reacts on its alias, once across feed sequences and a restart', async () => {
  for (const [token, id, duplicate] of [[a, 733, false], [b, 2, true]] as const) {
    onsen.answers.push({ path: /POST .*\/bridge\/messages$/, status: duplicate ? 200 : 201,
      json: { data: { message_id: '295', to: ['lab-b'], duplicate } } })
    tg.push(token, { message: { chat: group, from, date, message_id: id, text: '@lab_b_bot' } })
    await confirmed()
  }
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([])
  expect(logs.filter(l => l.includes('to=["lab-b"]'))).toHaveLength(2)
  const cfg = bridge.agents.get('lab-b')!.access()!
  writeFileSync(join(dir, 'lab-b', 'access.json'), JSON.stringify({ ...cfg, ackReaction: '👍' }))
  await bridge.drawBatch([intakeAck('1'), intakeAck('2')])
  const restarted = restartDrawer()
  try { await restarted.drawBatch([intakeAck('3')]) } finally { await restarted.stop() }
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([{ chat_id: '-23', message_id: 2, reaction: [{ type: 'emoji', emoji: '👍' }] }])
})

test('a server-selected first writer uses its own alias and keeps the previous candidate’s acknowledgment after upgrade', async () => {
  bridge.state.flush()
  const snapshot = JSON.parse(readFileSync(bridge.state.file, 'utf8'))
  snapshot.groupAcks = { [JSON.stringify(['lab-a', '-23', '295'])]: { at: Date.now() } }
  writeFileSync(bridge.state.file, JSON.stringify(snapshot))
  const restarted = restartDrawer()
  try {
    await restarted.drawBatch([intakeAck('already-drawn', 'lab-a', '295', '732'), intakeAck('fallback', 'lab-a', '296', '733')])
  } finally { await restarted.stop() }
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([{ chat_id: '-23', message_id: 733, reaction: [{ type: 'emoji', emoji: '👀' }] }])
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([])
})

test('a late intake_ack preserves the recipient’s in-session reaction even across a restart; stale intake is ignored', async () => {
  const ack = intakeAck('late')
  await bridge.drawBatch([{ ...ack, type: 'receipt', seq: 'receipt', state: 'in_session' }])
  await until(() => tg.callsOf(b, 'setMessageReaction').length === 1, 1500, 'in-session reaction')
  await bridge.drawBatch([ack])
  const restarted = restartDrawer()
  try {
    await restarted.drawBatch([{ ...ack, seq: 'replayed' }, { ...intakeAck('old', 'lab-a', '296', '733'), at: new Date(Date.now() - OLD_MS - 1).toISOString() }])
  } finally { await restarted.stop() }
  expect(tg.callsOf(b, 'setMessageReaction')).toEqual([{ chat_id: '-23', message_id: 2, reaction: [{ type: 'emoji', emoji: '✍' }] }])
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([])
})

test('the DM bot acknowledges a fresh write once without waiting for intake_ack', async () => {
  onsen.identities.set('42', 'person')
  const message = { chat: { id: 42, type: 'private' }, from, date, text: 'dm', message_id: 9 }
  tg.push(a, { message })
  await confirmed()
  tg.push(a, { message })
  await confirmed()
  expect(tg.callsOf(a, 'setMessageReaction')).toEqual([{ chat_id: '42', message_id: 9, reaction: [{ type: 'emoji', emoji: '👀' }] }])
})

test('poller startup reports allowlisted and remembered alias chats once, and a kicked bot as left', async () => {
  const p = bridge.pollers.get('lab-a')!
  await p.stop()
  bridge.state.rememberGroup('lab-a', '-456')
  bridge.state.rememberGroup('lab-a', String(group.id))
  tg.fail.set('getChatMember', { times: 1, code: 403, description: 'Forbidden: bot was kicked from the group chat' })
  p.start()
  await until(() => onsen.chatWrites.length === 3, 2000, 'three distinct group memberships')
  await bridge.syncEndpoints()
  expect(tg.callsOf(a, 'getChatMember').slice(2)).toEqual([group.id, supergroup.id, -456].map(id => ({ chat_id: String(id), user_id: 101 })))
  expect(onsen.chatWrites.map(w => [w.path, w.body.state]).sort()).toEqual([
    ['/v1/bridge/chats/-23/members/lab-a', 'left'], ['/v1/bridge/chats/-100212/members/lab-a', 'in'],
    ['/v1/bridge/chats/-456/members/lab-a', 'in'],
  ].sort())
})

test('on restart a slow group check holds its first mention while the bot continues receiving DMs', async () => {
  const p = bridge.pollers.get('lab-a')!
  await p.stop()
  onsen.identities.set('42', 'person')
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const bot = p.a.tg, call = bot.call.bind(bot)
  const probe = spyOn(bot, 'call').mockImplementation(async (method, body, options) => {
    if (method === 'getChatMember' && String(body?.chat_id) === String(group.id)) await delayed
    return call(method, body, options)
  })
  try {
    p.start()
    tg.push(a, { message: { chat: { id: 42, type: 'private' }, from, date, message_id: 1, text: 'dm during startup' } })
    await confirmed()
    tg.push(b, { message: { chat: group, from, date, message_id: 2, text: '@lab_a_bot first' } })
    await until(() => tg.unconfirmed(b) > 0 && bridge.pollers.get('lab-b')!.stats.updates > 0, 1500, 'group update received')
    expect(onsen.messages.map(m => m.text)).toEqual(['dm during startup'])
    release()
    await confirmed()
    expect(onsen.messages.map(m => m.text)).toEqual(['dm during startup', '@lab_a_bot first'])
    const writes = onsen.requests.map(r => r.method + ' ' + r.path)
    expect(writes.lastIndexOf('PUT /api/onsen/v1/bridge/chats/-23/members/lab-a')).toBeLessThan(writes.lastIndexOf('POST /api/onsen/v1/bridge/messages'))
  } finally { release(); probe.mockRestore() }
})

const receipt = (id: number, state = 'blocked', more = {}) => ({
  type: 'receipt', member: 'lab-a', chat: '42', client_msg_id: String(id), message_id: String(9000 + id),
  at: new Date().toISOString(), state, blocked_by: 'usage_limit', ...more,
})
const warnings = (token = a) => tg.callsOf(token, 'sendMessage').filter(m => m.text.startsWith('⚠️')).map(m => m.reply_parameters.message_id)

test('TG 9676: 40 fresh blocked receipts on old messages draw nothing, a new wall refusal draws once', async () => {
  const old = new Date(Date.now() - OLD_MS - 1000).toISOString()
  for (let id = 1; id <= 40; id++) await bridge.drawer.enqueue(receipt(id, 'blocked', { message_sent_at: old }))
  const fresh = receipt(41, 'blocked', { message: { sent_at: new Date().toISOString() } })
  // A refused first attempt also has in_session and seen. Neither means there was a reply.
  for (const state of ['in_session', 'seen', 'blocked', 'blocked']) await bridge.drawer.enqueue({ ...fresh, state })
  expect(warnings()).toEqual([41])
})

test('TG 9676: use Telegram send time or one scoped history lookup, never receipt time or a guess', async () => {
  onsen.identities.set('42', 'person')
  const id = tg.text(a, 42, 'old', { date: Math.floor((Date.now() - 3 * 3600_000) / 1000) })
  await confirmed()
  await bridge.drawer.enqueue(receipt(id, 'blocked', { message_id: onsen.messages[0].id }))
  const recent = tg.text(a, 42, 'new')
  await confirmed()
  await bridge.drawer.enqueue(receipt(recent, 'blocked', { message_id: onsen.messages[1].id }))
  const at = new Date().toISOString()
  onsen.answers.push(
    { path: /GET .*\/messages\/9051$/, status: 200, json: { message: { agent: 'lab-a', id: 9051, chat: '42', client_msg_id: '51', at } } },
    { path: /GET .*\/messages\/9052$/, status: 503, json: {} },
    { path: /GET .*\/messages\/9053$/, status: 200, json: { agent: 'lab-b', at } })
  for (const n of [51, 52, 52, 53]) await bridge.drawer.enqueue(receipt(n))
  expect(warnings()).toEqual([recent, 51])
  expect(onsen.requests.filter(r => r.method === 'GET' && r.path.includes('/messages/'))).toHaveLength(3)
})

test('TG 9676: a later agent reply or completed turn suppresses replays across restart, scoped to that bot', async () => {
  const sent_at = new Date().toISOString()
  await bridge.drawer.enqueue(receipt(71, 'in_session'))
  await bridge.drawer.enqueue(receipt(72, 'seen'))
  await bridge.drawer.enqueue({ ...feedMessage('lab-a', '9073', 'answered'), chat: '42' })
  await bridge.drawer.enqueue(receipt(74, 'turn_end', { outcome: 'done' }))
  await bridge.drawer.enqueue(receipt(75, 'seen'))
  await bridge.drawer.enqueue(receipt(76, 'seen'))
  await bridge.drawer.enqueue({ ...feedMessage('lab-a', '9077', 'explicit reply'), chat: '42', reply_to_client_msg_id: '75' })
  bridge.state.flush()
  const restarted = restartDrawer()
  try {
    for (const n of [71, 72, 74, 75, 76]) await restarted.drawer.enqueue(receipt(n, 'blocked', { sent_at }))
    await restarted.drawer.enqueue(receipt(71, 'blocked', { member: 'lab-b', sent_at }))
    expect(warnings()).toEqual([76])
    expect(warnings(b)).toEqual([71])
  } finally { await restarted.stop() }
})

test('TG 9676: startup removes legacy warnings for old and answered originals and keeps a recent refusal', async () => {
  const now = Date.now()
  for (const id of [81, 82, 83, 84, 85]) bridge.state.data.blocked['lab-a:42:' + id] = {
    member: 'lab-a', chat: '42', msg: 100 + id, at: id === 84 ? now - OLD_MS - 1000 : now,
  }
  bridge.state.flush()
  const restarted = restartDrawer()
  restarted.onsen.token = () => 'test'
  onsen.answers.push(...[81, 82, 83].map(id => ({
    path: new RegExp('GET .*/messages/tg:' + id + '$'), status: 200,
    json: { agent: 'lab-a', chat: '42', client_msg_id: String(id), direction: 'in',
      at: new Date(now - (id === 81 ? OLD_MS + 1000 : 1000)).toISOString(), response_message_ids: id === 82 ? ['9999'] : [] },
  })))
  onsen.answers.push({ path: /GET .*\/messages\/tg:85$/, status: 503, json: {} })
  try {
    for (const agent of restarted.agents.values()) agent.username = 'lab_' + agent.member.slice(-1) + '_bot'
    await bridge.stop()
    await restarted.register()
    await restarted.syncEndpoints()
    expect(tg.callsOf(a, 'deleteMessage').map(m => m.message_id)).toEqual([181, 182, 184])
    expect(Object.keys(restarted.state.data.blocked)).toEqual(['lab-a:42:83', 'lab-a:42:85'])
  } finally { await restarted.stop() }
})
