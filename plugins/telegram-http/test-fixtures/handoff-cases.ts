// All rows omit urgency. The kind comes from the arriving event.
export const urgentHandoffs = [
  ...[
    '部署重試 10 次失敗', '重試 30 次失敗', 'BTCC API is down', 'production site down',
    'API 回 500 錯誤', '伺服器當機', '連線逾時', '緊急…立刻處理', 'URGENT … ASAP',
    'error rate 40%', 'health check failing', '爆倉／保證金', 'margin call', '金鑰外洩',
    '對方等你回覆', 'Joey 剛在群組問進度', '#200000 Atlas 要排程',
  ].map(text => ['peer', text] as const),
  ['peer_call', '報表已交件'], ['call', '時間確認 16:30'], ['alert', 'routine result'],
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
