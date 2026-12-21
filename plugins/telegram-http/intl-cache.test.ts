import { expect, test } from 'bun:test'
import { dateTimeFormat, wallClockFormat } from './intl-cache.ts'
import { simTime } from './lanes-followup.ts'
import { parseMailDeadline } from './mail-deadline.ts'
import { whenTaipei } from './model-control.ts'
import { hhmmTaipei } from './usage-wall.ts'

const midnight = Date.parse('2026-12-31T16:05:59Z')
const before = midnight - 10 * 60_000

test('the same locale and option values share one formatter regardless of property order', () => {
  const options = { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit' } as const
  const clock = dateTimeFormat('en-GB', options)
  expect(dateTimeFormat('en-GB', { minute: '2-digit', hour: '2-digit', timeZone: 'Asia/Taipei' })).toBe(clock)
  expect(dateTimeFormat('en-CA', options)).not.toBe(clock)
  expect(dateTimeFormat('en-GB', { ...options, hour12: false })).not.toBe(clock)
  expect(dateTimeFormat('en-GB', { ...options, timeZone: 'Asia/Tokyo' })).not.toBe(clock)
  expect(wallClockFormat('Asia/Taipei')).toBe(wallClockFormat('Asia/Taipei'))
  expect(dateTimeFormat('en-GB', options)).toBe(clock)
})

test('usage wall, model status and follow-ups keep their Taipei formats across New Year', () => {
  expect(hhmmTaipei(before)).toBe('23:55')
  expect(hhmmTaipei(midnight)).toBe('00:05')
  expect(whenTaipei(midnight, midnight)).toBe('00:05')
  expect(whenTaipei(before, midnight)).toBe('12-31 23:55')
  expect(whenTaipei(midnight, before)).toBe('01-01 00:05')
  expect(simTime(before)).toBe('2026-12-31 23:55')
  expect(simTime(midnight)).toBe('2027-01-01 00:05')
})

test('mail deadlines use the sender’s calendar day even when the same clock recurs in another zone', () => {
  for (const [zone, at] of [
    ['Asia/Taipei', '2027-01-01T12:15:00.000Z'],
    ['America/New_York', '2027-01-01T01:15:00.000Z'],
    ['Asia/Taipei', '2027-01-01T12:15:00.000Z'],
  ]) {
    expect(parseMailDeadline('by 20:15', midnight, zone)).toEqual({ phrase: 'by 20:15', at, zone })
  }
  expect(parseMailDeadline('by 20:15', midnight, 'Invalid/Zone')).toBeUndefined()
})
