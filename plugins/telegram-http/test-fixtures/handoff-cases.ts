// Replay the same ten summaries across different sender lines. Each batch
// spans 4m30s. No code infers the origin or expected result from the text.
export const summaries = [
  'BTC 日報已上傳，連結：https://example.org/reports/42?view=full',
  '交件：對帳表已上傳，結果在附件。',
  '工單 #12183 已完成，PR #482 已合併，commit a82def1。',
  '虧損報表已交付：/srv/reports/2026-12-15.csv。',
  '例行檢查 #9903 正常，錯誤 0 筆。',
  'Nightly run #9904 finished. 213 passed, 0 failed.',
  '收到，照你定的 15:00Z。',
  '週報已上傳。附上 ETH、USDT 本週交易統計。',
  '進度更新：工單 #9908 已完成 60%，預計 16:30 交件。',
  'Daily error rate report attached. File: ./out/weekly.csv',
] as const

export const scheduledProblems = [
  ['failed', '例行結果：API 回 503'],
  ['stuck', '重試 3 次都沒成功'],
  ['timeout', '等待資料庫回應 120 秒'],
] as const

export const sameKey = [
  ['report', '報表已交付：/tmp/change-12183.csv，0 錯誤。'],
  ['summary', '工單 #12183 已完成，摘要已上傳。'],
  ['ETA', '時間已確認，明天 10:00 可以。'],
] as const
