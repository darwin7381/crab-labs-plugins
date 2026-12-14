import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { handoffPlan, sameMatter, wakeCounts, canWait, idleDelay } from './lanes-attention.ts'
import { deliveries, sameKey, updates, urgentDespiteWait, urgentHandoffs } from './test-fixtures/handoff-cases.ts'
import { memberView, memberLine } from './watch-view.ts'
import { ObservationAccepts } from './onsen-accepts.ts'

test('main offers, tool boundaries and actual Stop report checks for routine, multi-source and urgent handoffs', () => {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/handoff-bench.ts')])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual([
    { name: 'deliveries', wakes: 1, midturn: 0, checked: 10, reports: 1 },
    { name: 'updates', wakes: 1, midturn: 0, checked: 10, reports: 1 },
    { name: 'same-key', wakes: 1, midturn: 0, checked: 3, reports: 1 },
    { name: 'same-key-now', wakes: 0, midturn: 1, checked: 3, reports: 1 },
    { name: 'stop', wakes: 0, midturn: 1, checked: 1, reports: 1 },
    ...urgentHandoffs.map(([kind, text]) => ({ name: kind + ' ' + text, wakes: 0, midturn: 1, checked: 1, reports: 1 })),
    ...urgentDespiteWait.map(([kind, text]) => ({ name: 'can_wait ' + kind + ' ' + text, wakes: 0, midturn: 1, checked: 1, reports: 1 })),
    { name: 'busy-45m', wakes: 0, midturn: 1, checked: 1, reports: 1 },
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

test('lanes classify omitted urgency, preserving explicit choices and older clients', () => {
  const at = Date.parse('2026-12-14T08:00:00Z')
  const source = { source: 'call', peer: 'trader', key: 'a' }
  const infer = (text: string, kind = 'peer') => handoffPlan({ text }, { ...source, kind }, at)
  for (const text of ['報表已交件', '時間確認 16:30', 'routine result', '收到', '進度更新：完成 60%', 'ETA 14:00', 'The delivery is complete.', '報表已交件，沒人在等，沒有失敗']) {
    expect(infer(text).urgency, text).toBe('can_wait')
  }
  for (const text of ['The job is waiting for a timer', '例行結果，0 次失敗', 'scheduled job completed, no failures, 0 errors'])
    expect(infer(text, 'scheduled').urgency, text).toBe('can_wait')
  for (const text of ['週報請主線決定', 'unclear', 'ETA', '40%', '收到，改天要排程', '收到，可以嗎？', '交件。Tuesday or Wednesday?', '備份失敗', 'Reply blocked', 'Alice is waiting for a decision', '緊急停止', '實盤下單', 'Joey 在等', 'A customer is waiting', 'real money', '主線請在 30 分鐘內決定']) {
    expect(infer(text).urgency, text).toBe('now')
  }
  expect(infer('請接手', 'stop').urgency).toBe('now')
  expect(handoffPlan({ text: '結果' }, { ...source, failed: true }, at).urgency).toBe('now')
  expect(handoffPlan({ text: '決定', deadline: '2026-12-14T09:00Z' }, source, at).urgency).toBe('now')
  expect(handoffPlan({ text: '決定', deadline: '2026-12-14T09:01Z' }, source, at).urgency).toBe('now')
  expect(handoffPlan({ text: '交件', urgency: 'now' }, source, at).urgency).toBe('now')
  expect(handoffPlan({}, source, at).urgency).toBe('now')
  expect(canWait(undefined, at)).toBe(false)
})

test('omitted urgency only defers recognized routine work, calls and alerts always interrupt', () => {
  const origin = { source: 'lane', peer: 'trader', key: 'ticket:123' }
  for (const [kind, text] of urgentHandoffs) {
    expect(handoffPlan({ text }, { ...origin, kind }).urgency, text).toBe('now')
    if (kind !== 'peer') expect(handoffPlan({ text, urgency: 'can_wait' }, { ...origin, kind }).urgency, kind).toBe('now')
    else expect(handoffPlan({ text: '例行交件，' + text }, { ...origin, kind }).urgency, text).toBe('now')
  }
})

test('routine deliveries, progress and confirmations accept references but never hide another clause', () => {
  const origin = { source: 'lane', peer: 'trader', key: 'ticket:123', kind: 'peer' }
  const inputs = [...deliveries, ...updates, ...sameKey.map(([, text]) => text)]
  expect(inputs.filter(text => handoffPlan({ text }, origin).urgency !== 'can_wait')).toEqual([])
  for (const text of inputs) {
    expect(handoffPlan({ text: text + '\n另有一件事' }, origin).urgency, text).toBe('now')
    expect(handoffPlan({ text: text + '\n金鑰外洩', urgency: 'can_wait' }, origin).urgency, text).toBe('now')
    expect(handoffPlan({ text, urgency: 'now' }, origin).urgency, text).toBe('now')
  }
  for (const text of ['#9900', '/var/tmp/results.csv', 'commit 21c1abc', 'PR #318', '09:30 UTC', '0 錯誤', '報表已交付：/tmp/x.csv 請簽核', '報表已交付：/tmp/x.csv 另有安排'])
    expect(handoffPlan({ text }, origin).urgency, text).toBe('now')
})

test('delivery headings and run IDs preserve the result and never hide outages or a waiting customer', () => {
  const origin = { source: 'lane', kind: 'peer', peer: 'eve', key: '' }
  const routine = [
    '交件：PR #123 已開，commit abc1234。', '交件：你要的報表已上傳，連結在 https://example.org/files/42',
    '交件：週報已經上傳到 /tmp/weekly.pdf，請查收。', '本輪交件：報告已放在 /tmp/report.md。',
    '交件 #402，詳情見 https://example.org/r/402', '例行報表已上傳至 /tmp/out.xlsx', '排程 9900 已完成，無異常',
    'PR #198 已建立，commit 0123456，測試通過。', '確認時間：週五 16:30Z，照原定時間。', 'ETA confirmed: 14:00 UTC.',
    'Scheduled run #9900 succeeded, 0 errors.', 'Scheduled run #9876 completed, 0 failures.',
  ]
  for (const text of routine) expect(handoffPlan({ text }, origin).urgency, text).toBe('can_wait')
  for (const text of ['網站無法連線', '不能登入', '有風險要回覆', '帳號被盜', 'API unreachable',
    'customer awaits a reply', 'P0 incident', '15 minutes left until the deadline']) {
    for (const urgency of [undefined, 'can_wait'])
      expect(handoffPlan({ text: '排程 #9900 完成，' + text, urgency }, origin).urgency, text).toBe('now')
  }
})

test('urgent signals override can_wait anywhere in a handoff, including zero-count lookalikes', () => {
  const at = Date.parse('2026-12-15T03:00:00Z')
  const origin = { source: 'lane', peer: 'trader', key: 'ticket:123' }
  const urgent = [...urgentHandoffs, ...urgentDespiteWait]
  for (const [kind, text] of urgent) {
    expect(handoffPlan({ text, urgency: 'can_wait' }, { ...origin, kind }, at).urgency, text).toBe('now')
  }
  for (const signal of [...urgent.filter(([kind]) => kind === 'peer').map(([, text]) => text),
    '有人在等', 'Joey 在等', 'Alice is waiting for a decision', 'a customer is waiting', 'Reply blocked',
    '緊急停止', '停損', '實盤下單', '轉帳', '5000 USDT', 'real money', 'server crashed', 'key leaked',
    'backup timeout', '30 failures', '需要主線拍板', '可以嗎？', 'Tuesday or Wednesday?', 'STOP']) {
    for (const kind of ['scheduled', 'peer', 'mail', 'watch', 'followup', 'message']) {
      const text = '報表已交付：/tmp/ok.csv，0 錯誤。' + signal
      for (const urgency of [undefined, 'can_wait']) {
        expect(handoffPlan({ text, urgency }, { ...origin, kind }, at).urgency, kind + ' ' + signal).toBe('now')
      }
    }
  }
})

test('every urgency keeps the earliest text deadline, even without a decision keyword', () => {
  const at = Date.parse('2026-12-15T03:00:00Z')
  const origin = { source: 'lane', peer: 'eva', key: '', deadline: '2026-12-15T07:00:00Z' }
  for (const urgency of [undefined, 'can_wait', 'now']) {
    for (const text of ['請在 03:30Z 前決定是否轉帳', '報表已交付，截止 03:30Z', 'Due in 30 minutes']) {
      expect(handoffPlan({ urgency, text, deadline: '2026-12-15T05:30:00Z' }, origin, at), text)
        .toMatchObject({ urgency: 'now', deadline: at + 30 * 60_000 })
    }
  }
  const later = handoffPlan({ urgency: 'can_wait', text: '報表已交付，截止 04:10Z' }, origin, at)
  expect(canWait(later, at)).toBe(true)
  expect(canWait(later, at + 10 * 60_000)).toBe(false)
})

test('a person’s own message never waits, even a bare acknowledgement', () => {
  for (const kind of ['joey', 'telegram']) for (const text of ['好', '收到']) for (const urgency of [undefined, 'can_wait']) {
    expect(handoffPlan({ text, urgency }, { source: 'lane', peer: 'Joey', key: '', kind }).urgency, kind + text).toBe('now')
  }
})
