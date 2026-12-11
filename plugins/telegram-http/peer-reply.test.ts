import { expect, test } from 'bun:test'
import { asksForNoReply, peerReply } from './peer-reply.ts'

test('only the sender’s own unconditional instruction waives a reply', () => {
  expect(asksForNoReply('補上附件，不用回這一則。')).toBe(true)
  expect(asksForNoReply('如果退件，不用回。')).toBe(false)
  expect(asksForNoReply('上封寫「不用回」。')).toBe(false)
  expect(peerReply('上封寫「不用回」。請你定。')).toBe('decision')
})

test('a delivery can quote a question, confirm its own ETA, or assign a new cutoff', () => {
  expect(peerReply('【交件】報告已提交。「驗收了嗎？」是問卷的原題。請查收。')).toBe('none')
  expect(peerReply('收到，我會在 16:00 前回覆。')).toBe('none')
  expect(peerReply('收到。16:00 前回覆。')).toBe('deadline')
  expect(peerReply('已完成。幫我補一份。')).toBe('request')
})

test('read the actual mail ask alongside the delivered result', () => {
  expect(peerReply('結果如下。', { ask: '無需動作，供參考。' })).toBe('none')
  expect(peerReply('已提交。', { ask: '請你定' })).toBe('decision')
  expect(peerReply('已提交。', { ask: '誰負責？', noReply: true })).toBe('none')
})
