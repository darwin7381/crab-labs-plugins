// Each batch arrives over five minutes without an urgency argument.
export const deliveries = [
  '報表已交付：/srv/reports/2026-12-15.csv，0 錯誤。',
  '你要的週報已上傳，連結：https://example.org/reports/42?view=full',
  '交件：對帳表已上傳，結果在附件。',
  '工單 #12183 已完成，PR #482 已合併，commit a82def1。',
  '【交件】WO-227 測試報告已提交，見 docs/wo227-bench.md。',
  '本輪淨額核對已完成。附上清單。',
  '報告 #37 已交付，檔案在 /tmp/report-37.pdf。',
  '交件 #37157：PR #318，commit 04f14b3，測試通過。',
  'Requested report attached. File: ./out/weekly.csv',
  'PR #219 merged, commit 062bc5a. Tests passed.',
] as const

export const updates = [
  '排程 #9900 完成，0 錯誤。',
  '排程任務 #9901 已成功，結果：/var/tmp/job-9901.json',
  'Scheduled job #9902 completed, no failures, 0 errors.',
  '例行檢查 #9903 正常，沒有失敗。',
  '進度更新：工單 #9904 已完成 60%，預計 16:30 交件。',
  '收到，照你定的 15:00Z。',
  '確認 15:20，照原定時間。',
  '好，15:40 前我交給你。',
  '時間確認：明天 14:30（台北時間），沒問題。',
  'Time confirmed for 09:30 UTC, ticket #512.',
] as const

export const sameKey = [
  ['report', '報表已交付：/tmp/change-12183.csv，0 錯誤。'],
  ['summary', '工單 #12183 已完成，摘要已上傳。'],
  ['ETA', '時間已確認，明天 10:00 可以。'],
] as const

// The kind comes from the arriving event.
export const urgentHandoffs = [
  ...[
    '部署重試 10 次失敗', '重試 30 次失敗', 'BTCC API is down', 'production site down',
    'API 回 500 錯誤', '伺服器當機', '連線逾時', '緊急…立刻處理', 'URGENT … ASAP',
    'error rate 40%', 'health check failing', '爆倉／保證金', 'margin call', '金鑰外洩',
    '對方等你回覆', 'Joey 剛在群組問進度', '#200000 Atlas 要排程',
  ].map(text => ['peer', text] as const),
  ['peer_call', '報表已交件'], ['call', '時間確認 16:30'], ['alert', 'routine result'],
  ['joey', '好'], ['telegram', '收到'],
] as const

// The clock is 03:00 UTC for the decision. Each lane explicitly asks to wait.
export const urgentDespiteWait = [
  ['scheduled', '例行結果：BTCC API is down，部署重試 10 次失敗'],
  ['peer', '金鑰外洩'],
  ['peer', '已停損 2 BTC，實盤虧損 3%'],
  ['peer', 'Joey 剛在群組問進度'],
  ['peer', '請在 03:30Z 前決定是否轉帳'],
  ['joey', 'Joey 說：好，幫我把 5000 USDT 轉到冷錢包'],
  ['joey', '好'],
  ['telegram', '收到'],
] as const
