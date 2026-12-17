import { expect, test } from 'bun:test'
import { asksForNoReply, hasSubstantiveAnswer, peerReply, shortAcknowledgement } from './peer-reply.ts'

test('acknowledgements must fit the whole short message, including after punctuation is stripped', () => {
  for (const text of ['收到，謝謝！', 'ＯＫ，收到了', 'OK 👍🏽', '了解，晚點給你', 'Noted, thanks!', 'acknowledged'])
    expect(shortAcknowledgement(text), text).toBe(true)
  for (const text of ['好，價格 1200', '收到，已上傳', 'OK 16:30', '👍 1200', '了解，晚點給你報價', 'acknowledged 5', '？', '收到'.repeat(7)])
    expect(shortAcknowledgement(text), text).toBe(false)
})

test('receipts and promises to answer later leave the request open only when they stand alone', () => {
  for (const text of ['收到～', '收到！稍後回覆你', '收到，晚點回你', '收到，我晚點回你', '了解，稍等', '收到，處理中',
    '好，我看一下', 'on it', 'Will do!', 'Roger.', 'OK, on it', 'Got it, will do', '收到，開工 🫡', '收到，馬上開工',
    '收到 開工了', '收到，馬上處理', '收到，我來處理', '收到，開始處理', '了解，馬上去做', '好，我去部署'])
    expect(shortAcknowledgement(text), text).toBe(true)
  for (const text of ['收到～價格 1200', '收到，我晚點回你，已上傳', '好，我看一下，沒問題', 'on it, ETA 5pm', 'will do 1200', 'Roger says yes'])
    expect(shortAcknowledgement(text), text).toBe(false)
})

test('promises do not settle Joey’s request even when they name the intended result', () => {
  for (const text of ['收到，我來部署，完成後回報', '收到，部署完成後再回報', '我馬上去部署 1.59.57', '好，我來檢查所有服務的狀態再把結果整理給你',
    'Starting the deployment now and will send an update later', 'On it, will report when done', '1️⃣ 🫡', '收到，' + '甲'.repeat(14),
    'Got it, will do! ' + 'a'.repeat(39)])
    expect(hasSubstantiveAnswer(text), text).toBe(false)
  for (const text of ['甲'.repeat(15), 'a'.repeat(40), '收到，馬上處理。修好了', 'Starting now. Health checks passed.',
    '收到，已部署', '現在已完成', '現在價格 1200', '報告在 docs/report.md', 'ＯＫ，價格 １２００'])
    expect(hasSubstantiveAnswer(text), text).toBe(true)
})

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

test('quoted or placeholder punctuation is not a question and an answer may still ask us to act', () => {
  for (const text of ['成本為 36 (?)', '原文「有貨嗎？」價格 36', 'URL https://example.org?a=1', '欄位 `x ?? y`', '你請我查的申請編號是 B33。', '請求結果為 200。']) {
    expect(peerReply(text, { answer: true }), text).toBe('none')
  }
  for (const text of ['價格多少？', '你同意嗎', 'Can you confirm?', 'Which one?', 'Price is 42. Proceed?', '是否可下單', '能不能加一份', '交付之後如何處理？']) {
    expect(peerReply(text, { answer: true }), text).toBe('question')
  }
  for (const text of ['請主線核准', '需要你批准', 'Please approve', 'Your decision is needed']) {
    expect(peerReply(text, { answer: true }), text).toBe('decision')
  }
})

test('bare questions keep the answer owed, including choices and price checks', () => {
  for (const text of ['報價 1200 還是 1500？', 'Tuesday or Wednesday?', '你那邊是 1,200？', '原欄位為？', '?', '？']) {
    expect(peerReply(text, { answer: true }), text).toBe('question')
  }
})
