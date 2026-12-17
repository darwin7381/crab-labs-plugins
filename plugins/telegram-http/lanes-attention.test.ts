import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { handoffPlan, sameMatter, wakeCounts, canWait, idleDelay } from './lanes-attention.ts'
import { memberView, memberLine } from './watch-view.ts'
import { ObservationAccepts } from './onsen-accepts.ts'

test('origin determines main offers and tool delivery while Stop checks every Joey report', () => {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/handoff-bench.ts')])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual([
    { name: 'call', wakes: 10, midturn: 0, checked: 10, reports: 10 },
    ...['mail', 'feed', 'scheduled', 'watch'].map(name => ({ name, wakes: 1, midturn: 0, checked: 10, reports: 1 })),
    ...['schedule-problems', 'lane-now'].map(name => ({ name, wakes: 3, midturn: 0, checked: 3, reports: 3 })),
    { name: 'same-key', wakes: 1, midturn: 0, checked: 3, reports: 1 },
    { name: 'same-key-now', wakes: 0, midturn: 1, checked: 3, reports: 1 },
    ...['halt', 'Joey', 'guest', 'express', 'mail-field', 'mail-body',
      'mail-now', 'feed-now', 'receipt-now', 'receipt-failed-run'].map(name => (
      { name, wakes: 0, midturn: 1, checked: 1, reports: 1 }
    )),
    { name: 'one-tool-40m', wakes: 0, midturn: 1, checked: 1, reports: 1, notices: [15] },
    { name: 'idle-menu', wakes: 4, midturn: 0, checked: 4, reports: 4, notices: [15] },
  ])
})

test('same peer, case-sensitive object, five minutes from first source and earliest deadline', () => {
  const origin = { source: 'call', key: 'ticket:ABC', peer: 'Trader', deadline: '2026-12-14T14:00:00Z' }
  const at = Date.parse('2026-12-14T12:00:00Z')
  const plan = (args: object = {}, later = 0) => handoffPlan({ urgency: 'can_wait', ...args }, origin, at + later)
  expect(sameMatter(plan(), plan({ peer: ' trader ', source: 'own watch' }, 300_000))).toBe(true)
  expect(sameMatter(plan(), plan({}, 300_001))).toBe(false)
  expect(sameMatter(plan(), plan({ peer: 'other' }))).toBe(false)
  expect(sameMatter(plan(), plan({ urgency: 'now' }))).toBe(false)
  expect(sameMatter(plan(), plan({ key: 'ticket:abc' }))).toBe(false)
  expect(canWait(plan({ deadline: '2026-12-14T15:00:00Z' }), at + 3600_000)).toBe(false)
  expect(canWait(plan(), at)).toBe(true)
  expect(canWait(plan({ urgency: 'now' }), at)).toBe(false)
  expect(() => plan({ urgency: 'normal' })).toThrow('urgency')
  expect(() => plan({ deadline: 'soon' })).toThrow('deadline')
})

test('clock and rolling windows cross an hour, survive wire negotiation and render in detailed watch', () => {
  const now = Date.parse('2026-12-14T10:01:00Z')
  const counts = wakeCounts([now - 600_000, now - 200_000, now - 90_000, now], now)
  expect(counts).toEqual({ hour: 1, last_10m: 3 })
  expect(idleDelay(counts)).toBe(900_000)
  expect(idleDelay({ hour: 12, last_10m: 0 })).toBe(900_000)
  expect(idleDelay({ hour: 11, last_10m: 2 })).toBe(300_000)
  const data = { sessions: [{ kind: 'main', id: 'main', handoff_wakes: counts, blockers: [] }], queue: {} } as any
  const accepts = new ObservationAccepts()
  expect(accepts.forWire(data).sessions[0]!.handoff_wakes).toBeUndefined()
  accepts.replace(['handoff_wakes'])
  expect(accepts.forWire(data).sessions[0]!.handoff_wakes).toEqual(counts)
  const raw = { agent: 'adam', observation: data }
  expect(memberLine(memberView(raw, now, false), now)).toContain('交接喚醒主線 本小時 1 次，近 10 分鐘 3 次')
  expect(memberView(raw, now, false, true).handoff_wakes).toBeUndefined()
})

const source = { source: 'lane', peer: 'trader', key: 'ticket:123' }
const at = Date.parse('2026-12-15T03:00:00Z')
const wording = [
  '報表已交件', '時間確認 16:30', 'BTC 日報已上傳', '虧損報表', '錯誤 0 筆', '0 failed',
  '例行結果：API 回 500', '網站掛掉了', '重試 3 次都沒成功', 'BTCC API is down', '金鑰外洩',
  '已停損 2 BTC，實盤虧損 3%', 'URGENT', 'Joey 在催', '請批准？', '好',
]

test('a lane judges its own findings, missing urgency always fails safe and source labels cannot set priority', () => {
  for (const text of wording) {
    expect(handoffPlan({ text }, source, at).urgency, text).toBe('now')
    for (const urgency of ['now', 'can_wait']) {
      const args = { text, urgency, source: 'alert', status: 'failed', line: 'call' }
      expect(handoffPlan(args, { ...source, kind: 'watch' }, at).urgency, text).toBe(urgency)
    }
  }
  expect(handoffPlan({}, source, at).urgency).toBe('now')
  expect(canWait(undefined, at)).toBe(false)
})

test('the same words follow the human, alert, halt, call, mail or feed that brought them', () => {
  for (const text of wording) {
    for (const kind of ['human', 'guest', 'telegram', 'joey', 'joey_tg', 'joey_edit', 'joey_form', 'peer_call',
      'call', 'alert', 'critical', 'halt', 'stop', 'wd_stall']) {
      expect(handoffPlan({ text, urgency: 'can_wait' }, { ...source, kind }, at).urgency, kind + text).toBe('now')
    }
    for (const line of ['call', 'mail', 'feed']) for (const urgency of ['now', 'can_wait']) {
      expect(handoffPlan({ text, urgency }, { ...source, line }, at).urgency, line + text)
        .toBe(line === 'call' ? 'now' : urgency)
    }
    for (const kind of ['peer_mail', 'mail', 'feed']) {
      expect(handoffPlan({ text, urgency: 'now' }, { ...source, kind }, at).urgency, kind + text).toBe('now')
      expect(handoffPlan({ text, urgency: 'can_wait' }, { ...source, kind }, at).urgency, kind + text).toBe('can_wait')
      expect(handoffPlan({ text }, { ...source, kind }, at).urgency, kind + text).toBe('now')
    }
  }
})

test('scheduled results use the recorded status even when transported on a call', () => {
  for (const text of wording) for (const kind of ['schedule', 'scheduled']) {
    for (const status of ['ok', 'failed', 'timeout', 'stuck']) {
      const origin = { ...source, kind, status, line: 'call' }
      for (const urgency of ['now', 'can_wait'])
        expect(handoffPlan({ text, urgency }, origin, at).urgency, status + text).toBe(status === 'ok' ? urgency : 'now')
    }
  }
  const args = { text: '報表已交件', urgency: 'can_wait' }
  for (const line of ['mail', 'feed'])
    expect(handoffPlan(args, { ...source, line, status: 'failed' }, at).urgency).toBe('can_wait')
  for (const urgency of ['now', 'can_wait'])
    expect(handoffPlan({ urgency }, { ...source, kind: 'scheduled', line: 'call', status: 'normal' }, at).urgency).toBe(urgency)
  expect(handoffPlan(args, { ...source, failed: true }, at).urgency).toBe('now')
  expect(handoffPlan(args, { ...source, waiting: true }, at).urgency).toBe('now')
})

test('only the exact express marker interrupts independent of wording', () => {
  for (const kind of ['mail', 'scheduled', 'feed', 'watch']) {
    const plan = (text: string) => handoffPlan({ text, urgency: 'can_wait' }, { ...source, kind }, at)
    expect(plan('快遞特急件，URGENT').urgency).toBe('can_wait')
    expect(plan('摘要：【特急】報表已交件').urgency).toBe('now')
  }
})

test('a near or ambiguous mail clock raises can_wait and a later clock cannot demote now', () => {
  const plan = (text: string, when = at, urgency = 'can_wait') =>
    handoffPlan({ text, urgency }, { ...source, line: 'mail' }, when)
  for (const text of ['中午 12 點前', '12 點前給我', '半小時後要用', '一小時內要', 'need it in 30 minutes'])
    expect(plan(text).urgency, text).toBe('now')
  expect(plan('下午 1 點前回我', at + 90 * 60_000).urgency).toBe('now')
  expect(plan('1 點前回我', at + 90 * 60_000).urgency).toBe('now')
  expect(plan('今天 1 點前回我', at + 90 * 60_000).urgency).toBe('now')
  expect(plan('中午 12 點前', at + 60 * 60_000).urgency).toBe('now')
  expect(plan('晚上 8 點前').urgency).toBe('can_wait')
  expect(plan('晚上 8 點前', at, 'now').urgency).toBe('now')
})

test('mail uses the earliest absolute deadline and promotes at exactly one hour remaining', () => {
  const origin = { ...source, line: 'mail', deadline: '2026-12-15T07:00:00Z' }
  for (const urgency of [undefined, 'can_wait', 'now']) {
    for (const text of ['請在 03:30Z 前決定是否轉帳', '報表已交付，截止 03:30Z', 'Due in 30 minutes']) {
      expect(handoffPlan({ urgency, text, deadline: '2026-12-15T05:30:00Z' }, origin, at), text)
        .toMatchObject({ urgency: 'now', deadline: at + 30 * 60_000 })
    }
  }
  const args = { urgency: 'can_wait', text: '報表已交付，截止 04:10Z' }
  const later = handoffPlan(args, origin, at)
  expect(canWait(later, at + 10 * 60_000 - 1)).toBe(true)
  expect(canWait(later, at + 10 * 60_000)).toBe(false)
  for (const deadline of ['2026-12-15T04:00:00Z', '2026-12-15T02:00:00Z'])
    expect(handoffPlan(args, { ...origin, deadline }, at).urgency).toBe('now')
  expect(handoffPlan({ urgency: 'can_wait', text: '截止 03:30Z' }, { ...source, line: 'feed' }, at).urgency).toBe('can_wait')
})
