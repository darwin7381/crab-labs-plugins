import { expect, test } from 'bun:test'
import { SinceTracker } from '../onsen-visible.ts'
import { pinLine } from './agent.ts'

test('a model refusal replaces the pin until the next healthy observation', () => {
  const now = Date.parse('2026-12-13T11:24:00Z'), since = new SinceTracker({ now: () => now })
  const summary = '被模型安全檢查擋下 2 次（最近 11:23Z，reasoning_extraction）'
  const idle = { kind: 'main', id: 'main', activity: 'idle', blockers: [] }
  const refused = { ...idle, activity: 'stuck', blockers: [{ reason: 'model_refused', summary }] }
  const st = { presence: 'online', main_session_id: 'main', phrase: '閒置', sessions: [idle] }
  expect(pinLine({ ...st, phrase: '停滯・模型擋下', sessions: [refused] }, since, now)).toBe('⛔ ' + summary)
  expect(pinLine({ ...st, sessions: [idle, { ...refused, kind: 'lane', id: 'desk' }] }, since, now)).toEndWith('\n⛔ 分身 desk ' + summary)
  expect(pinLine(st, since, now)).toStartWith('🟢 閒置')
})

test('permission, then usage limit take precedence over a refusal on the same session', () => {
  const now = Date.now(), since = new SinceTracker({ now: () => now })
  const refusal = { reason: 'model_refused', summary: '模型擋下' }
  const wall = { reason: 'usage_limit', summary: '用量受限' }
  const permission = { reason: 'permission', summary: '等待權限核准' }
  for (const [blockers, mark] of [[[refusal, wall, permission], '🟠'], [[refusal, wall], '🔴']] as const) {
    const main = { id: 'main', kind: 'main', activity: 'stuck', blockers }
    const st = { presence: 'online', main_session_id: 'main', sessions: [main], phrase: blockers.at(-1)!.summary }
    expect(pinLine(st, since, now)).toStartWith(mark + ' ' + st.phrase)
    expect(pinLine({ ...st, phrase: '' }, since, now)).toStartWith(mark)
  }
})

test('a lane refusal is a separate line below the main state and disappears on recovery', () => {
  const now = Date.now(), since = new SinceTracker({ now: () => now })
  const lane = { id: 'desk', kind: 'lane', activity: 'stuck', blockers: [{ reason: 'model_refused', summary: '模型擋下' }] }
  for (const [activity, reason, phrase, mark] of [['running', '', '執行中', '🟡'], ['paused', 'usage_limit', '用量受限', '🔴'],
    ['paused', 'permission', '等待權限核准', '🟠']]) {
    const main = { id: 'main', kind: 'main', activity, blockers: reason ? [{ reason }] : [] }
    const st = { presence: 'online', main_session_id: 'main', phrase, sessions: [main] }
    const line = pinLine(st, since, now)
    expect(line).toStartWith(mark + ' ' + phrase)
    expect(pinLine({ ...st, sessions: [lane, main] }, since, now)).toBe(line + '\n⛔ 分身 desk 模型擋下')
    expect(pinLine(st, since, now)).toBe(line)
    expect(pinLine({ ...st, sessions: [main, { ...lane, blockers: [...lane.blockers, { reason: 'permission' }] }] }, since, now)).toBe(line)
  }
})
