import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelCommandEnv } from './test-fixtures/model-command-env.ts'
import { tgDaemonFixture, freePort, until, type TgDaemon } from './test-fixtures/tg-daemon.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startOnsenStandin } from './test-fixtures/onsen-standin.ts'

const startTgDaemon = tgDaemonFixture()

const root = mkdtempSync(join(tmpdir(), 'model-command-')), chat = '1828'
const identity = 'mesh_' + 'test'.repeat(8), fixture = join(root, 'identity')
writeFileSync(fixture, identity)
const onsen = startOnsenStandin({[identity]: 'adam'}, await freePort())
onsen.st.botUsername = 'fixture_bot'
const api = startBotApiMock(), inboxApi = startBotApiMock()
let tg: TgDaemon, inbox: TgDaemon
const received: string[] = []
const workspace = join(root, 'tg/ws')
// A draft in the box: nothing typed, so the choice is kept for the next start and the main is not restarted.
const forced = '已記下：opus（開起來就用）。直接換沒成功（輸入框已有文字），沒替它重開。'
const env = { GENESIS_LANES: '0', ONSEN_CREDENTIAL_FILE: fixture, ONSEN_OWNER: 'joey', ONSEN_PEER_LOOKUP: '0',
  ONSEN_BASE: 'http://127.0.0.1:' + onsen.port + '/api/onsen', ONSEN_BRIDGE_RETRY_MS: '100,200' }
const payload = (id: number, text: string, sent_at?: string) => ({ message_id: String(id), conversation_id: onsen.conv(chat), from: 'joey',
  via: 'telegram', kind: 'command', text, sent_at, client: {name: 'telegram', chat, msg_id: String(id), user: 'joey', user_id: chat} })
const post = (p: ReturnType<typeof payload>, receiver = tg) => fetch('http://127.0.0.1:' + receiver.port + '/onsen/person', {
  method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({kind:'person_message', seq: Number(p.message_id), dedupe: 'pm:' + p.message_id, payload:p}) })
const messages = () => onsen.connector.filter(r => r.kind === 'message').map(r => r.body.body)
beforeAll(async () => {
  for (const [i, cmd] of ['/model opus','/model@Fixture_Bot opus','/model haiku'].entries()) {
    onsen.put('adam','person_message',payload(901+i,cmd,i < 2 ? new Date(Date.now()-3600000).toISOString() : undefined), 'pm:' + (901+i))
  }
  for (const [id, sent] of [[911, new Date(Date.now() - 3_600_000).toISOString()], [912, undefined]] as const) {
    const web = { ...payload(id, '/model haiku', sent), via: 'web', client: null }
    onsen.put('adam', 'person_message', web, 'pm:' + id)
  }
  tg = await startTgDaemon(api, join(root,'tg'), Number(chat), { ...env, ...modelCommandEnv(root, workspace) },
    undefined, join(import.meta.dir, 'test-fixtures/model-command-main.ts'))
  const c = await tg.client()
  c.fallbackNotificationHandler = n => { if (n.method === 'notifications/claude/channel') received.push(String(n.params?.content)) }
  inbox = await startTgDaemon(inboxApi, join(root,'inbox'), Number(chat), {...env, CHANNEL_INBOX_ONLY:'1', ONSEN_PULL:'adam',
    ONSEN_PULL_WAIT_S:'1', ONSEN_PULL_BACKOFF_MS:'100', LANES_TG_PORT:String(tg.port), MCP_TOKEN_DIR:join(root,'tg/tok')})
}, 30000)
afterAll(async () => { await inbox?.stop(); await tg?.stop(); api.stop(); inboxApi.stop(); onsen.stop() })

test('the first pull acknowledges old or undated Telegram and web model commands with one refusal each', async () => {
  expect(await until(() => onsen.inbox.length === 5 && onsen.inbox.every(i => i.acked),15000)).toBe(true)
  // Old (an hour before the daemon) or undated: refused once, without asking Joey to send it again.
  expect(messages().sort()).toEqual([...Array(3).fill('沒做：這則 /model 是換版或重開之前 60 分鐘送的，太舊了'),
    ...Array(2).fill('沒做：這則 /model 是換版或重開之前送的，太舊了')].sort())
  expect(received).toEqual([])
},20000)

test('a foreign model mention reaches MCP as ordinary text and preserves the written recipient', async () => {
  const before = messages().length, text = '/model@other_bot opus'
  const seq = onsen.put('adam','person_message',payload(905,text,new Date().toISOString()), 'pm:905')
  expect(await until(() => onsen.inbox.some(i => i.seq === seq && i.acked) && received.some(t => t.includes(text)),15000)).toBe(true)
  expect(messages().length).toBe(before)
},20000)

test('model receipt precedes HTTP 200, and a transient result failure is retried with the same message key', async () => {
  const p = payload(907,'/model@FIXTURE_BOT opus',new Date().toISOString()), before = messages().length
  let rejects = 0
  onsen.st.messageStatus = b => b.body === forced && rejects++ === 0 ? 503 : undefined
  const r = await post(p)
  expect(r.status).toBe(200)
  expect(messages()[before]).toBe('正在換成 opus')
  expect(await until(() => messages().length === before+2)).toBe(true)
  const attempts = onsen.seen.filter(x => x.path === '/v1/messages' && x.body?.body === forced)
  expect(messages().at(-1)).toBe(forced)
  expect(attempts).toHaveLength(2)
  expect(attempts[0].body.idem_key).toBe(attempts[1].body.idem_key)
  expect(await (await post(p)).json()).toMatchObject({duplicate:true})
  expect(messages().length).toBe(before+2)
  expect(existsSync(join(workspace, 'restarts'))).toBe(false) // never restarted
  expect(JSON.parse(readFileSync(join(workspace, '.cc-agent.json'), 'utf8')).model_override).toBe('opus') // the saved choice
  onsen.st.messageStatus = undefined
})

test('a refused initial notice leaves the command undelivered for redelivery', async () => {
  const p = payload(908,'/model opus',new Date().toISOString()), before = messages().length
  onsen.st.messageStatus = () => 403
  expect((await post(p)).status).toBe(500)
  expect(messages().length).toBe(before)
  onsen.st.messageStatus = undefined
  expect((await post(p)).status).toBe(200)
  expect(await until(() => messages().length === before+2)).toBe(true)
})

test('bare model and its declined picker fallback both wait for Onsen to accept the answer', async () => {
  const menuApi = startBotApiMock()
  const menu = await startTgDaemon(menuApi, join(root, 'menu'), Number(chat), env)
  try {
    onsen.st.actionRefuse = { adam: 400 }
    for (const [i, receiver] of [menu, tg].entries()) {
      const before = messages().length
      const p = payload(920 + i, '/model', new Date().toISOString())
      onsen.st.messageStatus = () => 403
      expect((await post(p, receiver)).status).toBe(500)
      expect(messages()).toHaveLength(before)
      onsen.st.messageStatus = undefined
      expect((await post(p, receiver)).status).toBe(200)
      expect(messages()).toHaveLength(before + 1)
      expect(messages().at(-1)).toContain(i ? '選項沒辦法列出來' : '用法：/model')
      expect(await (await post(p, receiver)).json()).toMatchObject({ duplicate: true })
    }
    expect(onsen.actions.size).toBe(0)
  } finally {
    onsen.st.actionRefuse = {}
    onsen.st.messageStatus = undefined
    await menu.stop()
    menuApi.stop()
  }
}, 20000)

test('Onsen explicitly declining a result has the ordinary reply semantics', async () => {
  const before = messages().length
  let refused = 0
  onsen.st.messageStatus = b => { if (b.body === forced) { refused++; return 403 } }
  try {
    const p = payload(923, '/model opus', new Date().toISOString())
    expect((await post(p)).status).toBe(200)
    expect(await until(() => refused > 0)).toBe(true)
    await Bun.sleep(350) // beyond both shortened retry waits
    expect(refused).toBe(1)
    expect(messages().slice(before)).toEqual(['正在換成 opus'])
    expect(await (await post(p)).json()).toMatchObject({ duplicate: true })
  } finally { onsen.st.messageStatus = undefined }
})
