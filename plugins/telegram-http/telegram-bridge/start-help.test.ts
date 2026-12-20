import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeTelegram, until } from './fakes.ts'
import { Bridge, configFromEnv } from './telegram-bridge.ts'

const home = mkdtempSync(join(tmpdir(), 'bridge-commands-'))
const units = join(home, '.config/systemd/user')
const tg = new FakeTelegram()
const roamer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () =>
  Response.json({ agent: 'travel', connector: { roamer: true, on: true }, polling: false }) })
const bots = [
  { kind: 'Claude Code', member: 'alpha', name: 'Alpha 號' },
  { kind: 'roamer', member: 'travel', name: '旅行者' },
  { kind: 'codex-runner', member: 'astra-master-trader', name: 'Astra 交易員' },
  { kind: 'codex-runner', member: 'kot-astra', name: 'kot-astra' },
  { kind: 'agy runner', member: 'agy', name: 'Agy' },
].map((b, i) => ({ ...b, token: `${100 + i}:test`, dir: join(home, b.member) }))
const bridge = new Bridge(configFromEnv({ HOME: home, TELEGRAM_BRIDGE_MACHINE: 'test', TELEGRAM_BRIDGE_PLATFORM: 'linux',
  TELEGRAM_API_ROOT: tg.root, ONSEN_BASE: 'http://127.0.0.1:1', ONSEN_BRIDGE: '*',
  ONSEN_BRIDGE_STATE_DIRS: bots.filter(b => b.kind.includes('runner')).map(b => `${b.member}=${b.dir}`).join(','),
}), { log: () => {} })
const requests = spyOn(bridge.onsen, 'req').mockResolvedValue({ status: 403, json: null })

beforeAll(async () => {
  mkdirSync(units, { recursive: true })
  bridge.known = new Map()
  for (const b of bots) {
    tg.addBot(b.token, b.member.replaceAll('-', '_') + '_bot')
    mkdirSync(b.dir)
    writeFileSync(join(b.dir, '.env'), `TELEGRAM_BOT_TOKEN=${b.token}\n`)
    if (b.kind === 'Claude Code' || b.kind === 'roamer') {
      const extra = b.kind === 'roamer' ? ` ROAMER_MODE=1 TELEGRAM_HTTP_PORT=${roamer.port}` : ''
      writeFileSync(join(units, b.member + '.service'), `[Service]\nEnvironment=TELEGRAM_STATE_DIR=${b.dir} LANES_AGENT=${b.member}${extra}\n`)
    }
    bridge.known.set(b.member, b.member === 'kot-astra' ? '' : b.name)
    bridge.state.data.accepted.push(b.member)
  }
  await bridge.reconcile()
})
afterAll(async () => {
  await bridge.stop()
  requests.mockRestore()
  tg.stop()
  roamer.stop(true)
  rmSync(home, { recursive: true, force: true })
})

async function commands(b: typeof bots[number], sender: number, policy: string, pending = {}) {
  const file = join(b.dir, 'access.json')
  const data = policy === 'corrupt' ? '{' : JSON.stringify({ dmPolicy: policy, allowFrom: [42], pending })
  writeFileSync(file, data)
  const before = tg.sentTo(b.token).length
  tg.text(b.token, sender, '/start payload')
  tg.text(b.token, sender, '/help')
  await until(() => tg.unconfirmed(b.token) === 0, 3000, b.member + ' confirmed both commands')
  expect(requests).not.toHaveBeenCalled()
  expect(readFileSync(file, 'utf8')).toBe(data)
  return tg.sentTo(b.token).slice(before).map(s => s.text)
}

for (const b of bots) {
  const label = `${b.kind} (${b.member})`
  test(`${label} /start and /help for an allowed sender`, async () => {
    const expected = b.kind === 'roamer' ? [
      '（系統）Onsen 成員 旅行者 會把訊息轉交給你用 /roam 選的對話。',
      '（系統）訊息由 Onsen 成員 旅行者 轉送。用 /roam 切換對話，用 /roam_status 查看目前的對話。',
    ] : [
      `（系統）這個 bot 會把你的訊息交給 Onsen 成員 ${b.name}。`,
      `（系統）你可以傳文字、照片和檔案給 Onsen 成員 ${b.name}，回覆也會顯示在這裡。` + (b.kind === 'Claude Code' ? '用 /status 查看狀態。' : ''),
    ]
    expect(await commands(b, 42, 'pairing')).toEqual(expected)
    expect(await commands(b, 42, 'allowlist')).toEqual(expected)
  })

  test(`${label} /start and /help for a stranger`, async () => {
    const text = b.kind.includes('runner')
      ? `（系統）請先聯絡管理員開通權限，訊息才會送給 Onsen 成員 ${b.name}。`
      : `（系統）配對後，訊息才會送給 Onsen 成員 ${b.name}。先傳一句話取得配對碼，再請管理員在 Claude Code 執行 /telegram:access pair <配對碼>。`
    expect(await commands(b, 77, 'pairing')).toEqual([text, text])
    expect(await commands(b, 77, 'allowlist')).toEqual([])
  })
}

test('disabled or unreadable access stays silent even for a known sender', async () => {
  expect(await commands(bots[0]!, 42, 'disabled')).toEqual([])
  expect(await commands(bots[0]!, 42, 'corrupt')).toEqual([])
})

test('a pending sender can finish pairing even when all three slots are full', async () => {
  const pending = Object.fromEntries(['77', '78', '79'].map(senderId =>
    ['abcd' + senderId, { senderId, chatId: senderId, createdAt: Date.now(), expiresAt: Date.now() + 60000, replies: 2 }]))
  const finish = '（系統）配對後，訊息才會送給 Onsen 成員 Alpha 號。請管理員在 Claude Code 執行 /telegram:access pair <配對碼>。'
  const wait = '（系統）配對後，訊息才會送給 Onsen 成員 Alpha 號。目前配對名額已滿，請稍後再試。'
  expect(await commands(bots[0]!, 77, 'pairing', pending)).toEqual([finish, finish])
  expect(await commands(bots[0]!, 80, 'pairing', pending)).toEqual([wait, wait])
})

test('a runner with pairing enabled never directs the sender to Claude Code on a normal DM or approval', async () => {
  const b = bots.find(b => b.member === 'kot-astra')!
  writeFileSync(join(b.dir, 'access.json'), JSON.stringify({ dmPolicy: 'pairing', allowFrom: [] }))
  for (let i = 0; i < 3; i++) tg.text(b.token, 88, '你好')
  await until(() => tg.unconfirmed(b.token) === 0, 3000, 'runner pairing')
  const sent = tg.sentTo(b.token, '88').map(s => s.text)
  expect(sent).toHaveLength(2)
  expect(sent[0]).toMatch(/^（系統）你的配對碼是 [a-f0-9]{6}（約 30 分鐘後失效）。請聯絡管理員開通權限。$/)
  expect(sent[1]).toBe(sent[0])
  mkdirSync(join(b.dir, 'approved'))
  writeFileSync(join(b.dir, 'approved', '88'), '88')
  await bridge.pollers.get(b.member)!.approvals()
  expect(tg.sentTo(b.token, '88').at(-1)?.text).toBe('（系統）現在可以傳訊息給 Onsen 成員 kot-astra 了。')
  expect(requests).not.toHaveBeenCalled()
})
