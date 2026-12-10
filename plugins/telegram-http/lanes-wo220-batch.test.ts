import { expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deferMaxWaitS } from './lanes-boundary.ts'

test('an idle main gets one main_now hand-over for a due batch, including the card in its turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wo220-batch-'))
  const agent = 'wo220-batch'
  const oldDir = process.env.LANES_DIR, oldDecide = process.env.LANES_WAKE_DECIDE
  process.env.LANES_DIR = dir
  process.env.LANES_WAKE_DECIDE = agent
  try {
    const L = await import('./lanes.ts?wo220-batch') as typeof import('./lanes.ts')
    copyFileSync(join(import.meta.dir, 'lanes-router.fleet.json'), join(dir, 'router.json'))
    const warnings: string[] = [], offers: string[] = [], decisions: string[] = []
    L.lanesInit({ role: 'tg', agent, workspaceDir: dir, transcriptDir: dir, httpPort: 0,
      authOk: () => false, registryNames: () => [], mainStatus: () => ({ state: 'idle' }),
      log: (level, msg) => { if (level === 'warn') warnings.push(msg) }, streamOpen: () => true,
      notifySession: async (_sid, notif) => { offers.push((notif.params as { content: string }).content); return true } })
    L.__setMainConnected('test-stream')
    L.observeWakes((_line, ctx) => { if (ctx.rule === 'defer-batch') decisions.push(String(ctx.wake_target)) })

    const now = Date.now(), due = now + deferMaxWaitS() * 1000
    L.batchTick(now)  // empty mailbox
    const card = { mail_id: 220, urgency: 'defer', at: new Date(now).toISOString(), item: 'card', title: '測試卡', decide: '是否接受', card: {} }
    L.__setMailWaiting(async () => ({ ok: true, items: [{ id: card.mail_id, title: card.title, decide: card.decide }] }))
    L.__events().open('card-220', { class: 'peer', owner: 'lane', obligations: [], fields: { waits: [card] } })
    L.batchTick(due - 1)
    expect(offers).toBeEmpty()
    expect(decisions).toBeEmpty()
    L.batchTick(due)
    L.batchTick(due + 1)  // already in a batch
    await Bun.sleep(0)
    await L.__main().pump()
    expect(warnings.filter(msg => msg.includes('hand-over defer-batch'))).toBeEmpty()
    expect(decisions).toEqual(['main_now'])
    expect(offers).toHaveLength(1)
    expect(offers[0]).toContain('#220')
    const [item] = L.__main().items(r => r.kind === 'carry')
    expect(item.state).toBe('offered')
    await L.__mainEvent({ event: 'UserPromptSubmit', pid: process.pid, prompt_id: 'take-batch', dids: [item.id] })
    expect(item).toMatchObject({ state: 'bound', prompt_id: 'take-batch' })
  } finally {
    if (oldDir === undefined) delete process.env.LANES_DIR; else process.env.LANES_DIR = oldDir
    if (oldDecide === undefined) delete process.env.LANES_WAKE_DECIDE; else process.env.LANES_WAKE_DECIDE = oldDecide
  }
})
