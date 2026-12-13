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
  expect(pinLine({ ...st, sessions: [idle, { ...refused, kind: 'lane', id: 'desk' }] }, since, now)).toBe('⛔ 分身 desk ' + summary)
  expect(pinLine(st, since, now)).toStartWith('🟢 閒置')
})
