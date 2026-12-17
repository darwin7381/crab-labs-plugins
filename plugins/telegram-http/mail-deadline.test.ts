import { expect, test } from 'bun:test'
import { parseMailDeadline, mailTiming } from './mail-deadline.ts'

const sent = Date.parse('2026-12-09T03:00:00Z') // 11:00 in Taipei
const at = (text: string, zone?: string) => parseMailDeadline(text, sent, zone)?.at
for (const [body, minutes] of [
  ['半小時後要用', 30], ['中午 12 點前', 60], ['12 點前給我', 60], ['下午 1 點前回我', 120],
  ['20 分鐘內要', 20], ['一小時內要', 60], ['10 分鐘內處理', 10], ['need it in 30 minutes', 30],
  ['我半小時後要用', 30], ['二十五分鐘後給我', 25], ['十分鐘內回我', 10],
  ['I need it in half an hour', 30], ['we need this within one hour', 60], ['by noon', 60],
  ['need it by 12 pm', 60], ['before 1pm', 120], ['by 8 pm', 540], ['下午一點', 120],
  ['晚上 8 點前', 540], ['晚上八點半前', 570], ['下午 1 點 15 分前', 135], ['下午一點。', 120],
  ['昨天沒收到，今天中午 12 點前給我', 60], ['一小時後給我', 60], ['I need it by noon', 60],
  ['請幫我 10 分鐘內處理', 10], ['Can I get it by noon?', 60], ['晚上十二點前', 780],
] as const) test('mail request or short clock ' + body, () => {
  expect(at(body, 'Asia/Taipei')).toBe(new Date(sent + minutes * 60_000).toISOString())
})

test('short clocks respect the sender day, ignore quotes and keep the earlier deadline', () => {
  expect(at('明天中午 12 點前', 'Asia/Tokyo')).toBe('2026-12-10T03:00:00.000Z')
  expect(at('by 1 pm tomorrow', 'Asia/Tokyo')).toBe('2026-12-10T04:00:00.000Z')
  expect(at('「半小時後要用」\n> 中午 12 點前\n`by noon`')).toBeUndefined()
  expect(at('20 分鐘內要，10 分鐘內處理')).toBe('2026-12-09T03:10:00.000Z')
  for (const body of ['過去 10 分鐘內處理了三封信', '我半小時後回覆', '昨天中午 12 點前的成交', '會議下午 1 點開始', 'by 25 pm',
    '我下午 1 點前回覆', 'I will reply by 1 pm', 'I needed it in 30 minutes', 'I need to reply in 30 minutes'])
    expect(at(body), body).toBeUndefined()
})

for (const [phrase, minutes] of [
  ['20 分鐘內', 20], ['15 分钟后', 15], ['開錄後 15 分鐘交第一版', 15], ['一小時內', 60], ['兩小時後', 120], ['半小時內', 30],
  ['二十分鐘內', 20], ['一個小時內', 60], ['半個小時後', 30], ['一個半小時內', 90], ['1 hour from now', 60],
  ['within 1h', 60], ['within 45 minutes', 45], ['in 2 hrs', 120], ['WITHIN 1.5 hours', 90], ['within an hour', 60],
] as const) test('relative mail deadline ' + phrase, () => {
  const request = /[a-z]/i.test(phrase) ? 'please reply ' : '請 '
  expect(at(request + phrase)).toBe(new Date(sent + minutes * 60_000).toISOString())
})

for (const [phrase, zone, expected] of [
  ['by 14:30', 'Asia/Tokyo', '09T05:30'], ['今天 18:00 前', undefined, '09T10:00'],
  ['今天 18:00 前', 'Europe/London', '09T18:00'], ['請在 14:30 前回覆', undefined, '09T06:30'],
  ['by 14:30Z', 'Asia/Tokyo', '09T14:30'], ['before 14:30 UTC+8', 'Europe/London', '09T06:30'],
  ['今天 18:00（台北時間）前', 'Asia/Tokyo', '09T10:00'], ['by 14:30 (UTC)', 'Asia/Tokyo', '09T14:30'],
  ['by 14:30 -05:00', 'Asia/Taipei', '09T19:30'], ['今天 18:00 +0800 前', undefined, '09T10:00'],
  ['台北時間 18:00 前', 'America/New_York', '09T10:00'], ['by 14:30 Asia/Kolkata', undefined, '09T09:00'],
  ['by 14:30 America/New_York', undefined, '09T19:30'], ['by 14:30 PST', 'Asia/Taipei', '09T22:30'],
  ['明天 09:00 前', undefined, '10T01:00'],
  ['by 14:30 tomorrow', 'Asia/Tokyo', '10T05:30'], ['by 14:30 Taipei time', 'Asia/Tokyo', '09T06:30'],
  ['今天下午 6:00 前', undefined, '09T10:00'], ['by 2:30 pm UTC', 'Asia/Tokyo', '09T14:30'],
] as const) test('mail clock ' + phrase + ' / ' + zone, () => {
  expect(at(phrase, zone)).toBe('2026-12-' + expected + ':00.000Z')
})

test('the earliest phrase wins, measured from sending, even after a delayed open', () => {
  const body = 'within 1h, 今天 11:15 前先交草稿，20 分鐘內定稿'
  const mail = { body, sent_at: new Date(sent).toISOString(), deadline: '2026-12-09T06:00:00Z' }
  const parsed = { phrase: '今天 11:15 前', at: '2026-12-09T03:15:00.000Z' }
  expect(mailTiming(mail, sent + 3600_000)).toMatchObject({ body_deadline: parsed, deadline: parsed.at })
  expect(mailTiming({ ...mail, deadline: undefined }, sent)).toMatchObject({ deadline: parsed.at })
  for (const deadline of ['2026-12-09T03:01:00Z', 0.1]) {
    expect(mailTiming({ ...mail, deadline }, sent)).toMatchObject({ deadline, body_deadline: parsed })
  }
})

test('the sender offset and daylight saving at the destination clock time are respected', () => {
  expect(mailTiming({ body: 'by 14:30', sent_at: '2026-12-09T12:00:00+09:00' }, sent).deadline).toBe('2026-12-09T05:30:00.000Z')
  const spring = Date.parse('2026-03-08T06:00:00Z')
  expect(parseMailDeadline('by 03:30 America/New_York', spring)?.at).toBe('2026-03-08T07:30:00.000Z')
  expect(parseMailDeadline('by 02:30 America/New_York', spring)).toBeUndefined()
})

test('quoted text, code and examples never supply a deadline or join adjacent fragments', () => {
  for (const example of [
    '> by 14:30\n >> 20 分鐘內', '「20 分鐘內」', '『今天 18:00 前』', '“within 1h”', '‘by 14:30’',
    '"within 1h"', "'within 1h'", '「前文\n20 分鐘內」', '`within 1h`', '```md\n20 分鐘內\n```',
    '轉述「他說「收到」20 分鐘內會回」', "Iris said 'it\u0027s due by 14:30'", '‘it’s due within 20 minutes’',
    '~~~txt\nby 14:30\n~~~', '```\nwithin 1h', '    by 14:30', '<blockquote>within 1h</blockquote>', 'by "then" 14:30',
    'On Tue, Iris wrote:\nwithin 1h', '-----Original Message-----\n20 分鐘內',
  ]) expect(parseMailDeadline(example, sent)).toBeUndefined()
  expect(at('> within 1m\n要在「10 分鐘內」結案？\n```\nby 11:01\n```\n麻煩 20 分鐘內回覆')).toBe('2026-12-09T03:20:00.000Z')
  expect(at('```within 1h```\nwithin the next 5 minutes')).toBe('2026-12-09T03:05:00.000Z')
  expect(at("It's due within 5 minutes")).toBe('2026-12-09T03:05:00.000Z')
})

test('ordinary durations, non-deadline times, invalid clocks or zones do not wake a reader', () => {
  for (const s of ['會議 14:30 開始', '跑了 20 分鐘', '20 minutes ago', 'within 0h', 'within -1h', 'by 25:00', 'by 14:71',
    'by 12:345', 'by 15:12:45', '20 分鐘前', 'by 12:00 UTC+25', 'by 12:00 Mars/Olympus', 'within 1horse', 'standby 14:30']) {
    expect(parseMailDeadline(s, sent)).toBeUndefined()
  }
})

test('60 KiB of zone-shaped tokens and repeated clock text stay under 50 ms per body', () => {
  for (const token of ['a/', 'a', 'by 14:30 America/New_York ', 'by 14:30 Mars/Olympus ']) {
    const body = token.repeat(Math.ceil(60 * 1024 / token.length))
    const start = performance.now()
    parseMailDeadline(body, sent)
    expect(performance.now() - start).toBeLessThan(50)
  }
}, 90000)

test('the parser bounds the body and shares one parse across copies of the same envelope', () => {
  expect(at('a'.repeat(60 * 1024) + ' please reply within 1h')).toBeUndefined()
  const m = { sent_at: new Date(sent).toISOString(), body: 'please reply within 1h' }
  const first = mailTiming(m, sent)
  expect(mailTiming({ ...m }, sent + 1000).body_deadline).toBe(first.body_deadline)
  expect(mailTiming({ ...m, body: 'please reply within 2h' }, sent).body_deadline).not.toEqual(first.body_deadline)
})

const ten = Date.parse('2026-12-09T10:00:00+08:00')
for (const body of [
  '過去 5 分鐘內 BTC 跌了 3%', '每 5 分鐘回報一次', '我 30 分鐘後回報', 'BTC moved 2% in 15m',
  'The job finished in 3 minutes', 'backtest ran in 2h', '今天 09:00 前的成交都已入帳',
  '今天 09:00 前', 'by 09:00', 'by 02:00 UTC', '請看最近 10 分鐘內的成交', '每 5 分鐘內請回報',
  '請查過去 10 分鐘內的錯誤', '已在 5 分鐘內完成', '請看完成後 5 分鐘內的紀錄',
  'In the last 30 minutes', 'it took within 3 minutes', 'I will reply within 30m', 'BTC fell within 15m',
  'Forwarded message\nplease reply within 1h', '---------- Forwarded message ---------\nby 14:30',
  '轉寄：上週的信\n請在 20 分鐘內回覆', '---- 轉寄的郵件 ----\nby 14:30', '> please reply within 5m',
  '<blockquote>please reply within 10m</blockquote>', '20 分鐘內', 'in 2h', '10 minutes from now',
]) test('no read deadline for ' + body, () => expect(parseMailDeadline(body, ten, 'Asia/Taipei')).toBeUndefined())

test('nearby requests, explicit PST, and sender and reader clock defaults', () => {
  for (const body of ['麻煩 20 分鐘內', '需要在 20 分鐘內', '要在 20 分鐘內', '20 分鐘之前回覆', '請 20 分鐘後回報',
    'please reply in 20m', 'within 20 minutes', 'respond in 20m ASAP', 'by 20 minutes from now', 'before 20 minutes from now']) {
    expect(parseMailDeadline(body, ten)?.at).toBe('2026-12-09T02:20:00.000Z')
  }
  expect(parseMailDeadline('by 14:30 PST', ten, 'Asia/Taipei')).toMatchObject({ at: '2026-12-09T22:30:00.000Z', zone: 'PST' })
  const old = process.env.LANES_TZ
  try {
    process.env.LANES_TZ = 'Asia/Tokyo'
    expect(mailTiming({ body: 'by 14:30' }, ten).deadline).toBe('2026-12-09T05:30:00.000Z')
    expect(mailTiming({ body: 'by 14:30', sender_tz: 'Europe/London' }, ten).deadline).toBe('2026-12-09T14:30:00.000Z')
    expect(mailTiming({ body: '今天 14:30 前' }, ten).deadline).toBe('2026-12-09T06:30:00.000Z')
  } finally { if (old === undefined) delete process.env.LANES_TZ; else process.env.LANES_TZ = old }
})
