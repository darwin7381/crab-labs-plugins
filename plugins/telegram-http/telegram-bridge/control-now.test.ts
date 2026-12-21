import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SEND_NOW, SEND_NOW_LABEL } from '../control-wait.ts'
import { Agent } from './agent.ts'
import { FakeOnsen, FakeTelegram, until } from './fakes.ts'
import { Poller } from './inbound.ts'
import { OnsenClient } from './onsen.ts'
import { Drawer } from './outbound.ts'
import { StateStore } from './state.ts'

test('only the sender can use a waiting button, even when both people are paired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'control-button-')), sender = '1828', other = '1829'
  const tg = new FakeTelegram(), onsen = new FakeOnsen(), state = new StateStore(dir)
  const token = '71000001:fixture', identity = 'test'
  writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [sender, other], groups: {}, pending: {} }))
  onsen.creds.set(identity, 'telegram-bridge-test')
  tg.addBot(token, 'fixture_bot')
  const client = new OnsenClient(onsen.base, ''), log = () => {}
  client.token = () => identity
  const agent = new Agent('fixture', dir, 'test', { token, mtime: 1 }, { bridgeDir: dir, tgOptions: { apiRoot: tg.root }, log })
  const drawer = new Drawer({ onsen: client, state, log, agentOf: () => agent, useRich: false })
  const poller = new Poller(agent, { onsen: client, state, log, agents: new Map([[agent.member, agent]]), unknownChatEndpoints: new Set(),
    buttonKey: k => state.data.keys[k], pollTimeoutS: 1 })
  try {
    const text = '/clear 已排隊，正在等這個回合結束'
    await drawer.drawAction(agent, { chat: sender, assignee_client_user_id: sender, at: new Date().toISOString(),
      action: { id: 'a7', source: 'menu', state: 'open', body: { text }, options: [{ id: SEND_NOW, label: SEND_NOW_LABEL }] } })
    const [message] = tg.sentTo(token, sender)
    expect(message!.text).toBe(text)
    const [[button]] = message!.params.reply_markup.inline_keyboard
    expect(button.text).toBe(SEND_NOW_LABEL)
    poller.start()
    const press = async (id: string, who: string) => {
      tg.push(token, { callback_query: { id, data: button.callback_data, from: { id: Number(who) },
        message: { message_id: message!.message_id, chat: { type: 'private', id: Number(sender) } } } })
      const answer = () => tg.callsOf(token, 'answerCallbackQuery').find(a => a.callback_query_id === id)
      await until(() => !!answer(), 3000, 'callback answer')
      return answer()!.text
    }
    expect(await press('foreign', other)).toBe('只有送這條指令的人可以按')
    expect(onsen.resolves).toHaveLength(0)
    expect(await press('mine', sender)).toBe('已送出：⚡ 立即執行')
    expect(await press('repeat', sender)).toBe('已經處理')
    expect(onsen.resolves).toHaveLength(1)
    expect(onsen.resolves[0]!.body.client_user_id).toBe(sender)
  } finally {
    await poller.stop()
    tg.stop()
    onsen.stop()
    state.flush()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const first of ['confirmation', 'observation']) test(`/clear: the confirmation and the fresh pin reach Telegram inside the normal five-second edit interval (${first} first)`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clear-pin-')), chat = '1828', token = '123:fixture'
  const tg = new FakeTelegram(), onsen = new FakeOnsen(), state = new StateStore(dir)
  writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [chat], groups: {}, pending: {} }))
  const bot = tg.addBot(token, 'fixture_bot'), log = () => {}
  const client = new OnsenClient(onsen.base, '')
  onsen.creds.set('test', 'telegram-bridge-test')
  client.token = () => 'test'
  const agent = new Agent('fixture', dir, 'test', { token, mtime: 1 }, { bridgeDir: dir, tgOptions: { apiRoot: tg.root }, log })
  const drawer = new Drawer({ onsen: client, state, log, agentOf: () => agent, useRich: false })
  const observe = (activity: string) => agent.observe(chat, { presence: 'online', main_session_id: 'main',
    sessions: [{ id: 'main', kind: 'main', activity, blockers: [], activity_since: new Date().toISOString() }] })
  try {
    observe('running')
    await until(() => bot.pinned.has(chat), 2000, 'busy pin')
    const id = bot.pinned.get(chat)
    if (first === 'observation') observe('idle')
    else agent.pin().update(chat, '執行中・使用工具') // a busy edit is still pending when the confirmation arrives
    const text = '✅ 主對話已清除。它還查得到之前的對話。'
    await drawer.drawAction(agent, { chat, at: new Date().toISOString(), action: { id: 'a8', source: 'menu',
      summary: '要不要讓它看到 /clear 之前的對話？', body: { text }, options: [{ id: 'line', label: '開機不再附上之前的對話' }] } })
    expect(tg.sentTo(token, chat).at(-1)?.text).toBe(text)
    if (first === 'confirmation') observe('idle')
    await until(() => tg.callsOf(token, 'editMessageText').some(p => p.message_id === id && p.text.includes('閒置')), 1000, 'refreshed pin')
  } finally {
    agent.stop(); state.flush(); tg.stop(); onsen.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
