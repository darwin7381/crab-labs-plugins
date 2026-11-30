import { expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_IDLE_AFTER_HOLD_MS } from './lanes-main.ts'

const L = await import('./lanes.ts?held-stop') as typeof import('./lanes.ts')
const dir = mkdtempSync(join(tmpdir(), 'lanes-held-stop-'))
process.env.LANES_DIR = dir
copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(dir, 'router.json'))
L.lanesInit({ role: 'tg', agent: 'nestor', workspaceDir: dir, transcriptDir: dir, httpPort: 0,
  log: () => {}, authOk: () => false, registryNames: () => [], sendBot: async () => 1, joeyChatId: () => '1' } as any)
L.__setMainConnected('held-stop')
const main = L.__main()
const hook = (event: string, prompt_id: string, fields: object = {}) => L.__mainEvent({ event, pid: process.pid, prompt_id, ...fields })
const stop = (p: string, phase: 'check' | 'final') => hook('Stop', p, { phase })
const handoffs = () => readFileSync(L.openHandoffsFile(), 'utf8')
let mid = 1626

async function message() {
  const meta = { chat_id: '1', message_id: String(++mid), user: 'joey' }
  const id = `tg-1-${mid}`, text = `Joey's question ${mid}`
  await L.routeEvent({ id, source: 'telegram', from: 'joey', text, meta, verified: true,
    notif: { method: 'notifications/claude/channel', params: { content: text, meta } } })
  const row = main.items(r => r.event === id)[0]
  expect(row).toBeDefined()
  return row
}

for (const gate of ['pull', 'hook', 'owed'] as const) {
  test(`a Stop held by ${gate} keeps the deliveries bound through six seconds of idle until the final Stop`, async () => {
    const p = `held-by-${gate}`
    const first = await message()
    await hook('UserPromptSubmit', p, { dids: [first.id] })
    expect(first.state).toBe('bound')
    const items = [first]
    if (gate === 'pull') {
      items.push(await message())
      expect((await stop(p, 'check')).block).toContain('這一輪先不要結束')
    } else if (gate === 'hook') {
      L.mainReplied(null, 1631, undefined, undefined, '1')
      expect((await stop(p, 'check')).block).toBeUndefined()
      await hook('StopHeld', p)
    } else {
      expect((await stop(p, 'check')).block).toContain('這一輪還欠事沒交代')
    }

    const at = Date.now()
    expect(main.statusIdle(true, at)).toBe(false)
    expect(main.statusIdle(true, at + 6_000)).toBe(false)
    expect(main.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: p })
    for (const item of items) {
      expect(item).toMatchObject({ state: 'bound', prompt_id: p })
      expect(handoffs()).toContain(item.event)
    }
    await stop(p, 'final')
    for (const item of items) {
      expect(item.state).toBe('done')
      expect(L.__events().get(item.event)?.obligations).toContainEqual(expect.objectContaining({ kind: 'main', state: 'met' }))
      expect(handoffs()).not.toContain(item.event)
    }
  })
}

test('an item queued between the Stop check and StopHeld reaches the main at its next check', async () => {
  const p = 'queued-during-hold'
  await hook('UserPromptSubmit', p)
  await stop(p, 'check')
  const item = await message()
  expect(item.state).toBe('queued')
  expect(await hook('StopHeld', p)).toEqual({})
  expect(item.state).toBe('queued')
  expect(item.prompt_id).toBeFalsy()

  expect((await stop(p, 'check')).block).toContain(item.id)
  expect(item).toMatchObject({ state: 'bound', prompt_id: p })
  await stop(p, 'final')
})

test('continuous idle after a held Stop eventually interrupts the turn and requeues its delivery', async () => {
  const p = 'hold-timeout', item = await message()
  await hook('UserPromptSubmit', p, { dids: [item.id] })
  await hook('StopHeld', p)
  const at = Date.now()
  expect(main.statusIdle(true, at)).toBe(false)
  expect(main.statusIdle(true, at + MAIN_IDLE_AFTER_HOLD_MS - 1)).toBe(false)
  expect(main.statusIdle(true, at + MAIN_IDLE_AFTER_HOLD_MS)).toBe(true)
  expect(main.currentGen()).toMatchObject({ state: 'idle', ended_by: 'interrupted' })
  expect(item).toMatchObject({ state: 'queued', reason: 'interrupted' })
})

test('fresh interrupted screen evidence closes a held turn on the first reading', async () => {
  const p = 'held-esc'
  await hook('UserPromptSubmit', p)
  await hook('StopHeld', p)
  const at = Date.now() + 1
  expect(main.statusIdle(true, at, at)).toBe(true)
  expect(main.currentGen()).toMatchObject({ state: 'idle', ended_by: 'interrupted' })
})

test('an ordinary turn and the next main tool event after a hold both require four seconds of idle', async () => {
  for (const p of ['ordinary', 'continued']) {
    await hook('UserPromptSubmit', p)
    if (p === 'continued') {
      await hook('StopHeld', p)
      expect(main.statusIdle(true)).toBe(false)
      await hook('PreToolUse', p, { tool_name: 'Read' })
    }
    const at = Date.now()
    expect(main.statusIdle(true, at)).toBe(false)
    expect(main.statusIdle(true, at + 3_999)).toBe(false)
    expect(main.statusIdle(true, at + 4_000)).toBe(true)
  }
})
