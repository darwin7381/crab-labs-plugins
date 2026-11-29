# 成員首次切換走領

1. Sonn 在舊副本確認連接器閒置，主線與分身都已交完手上的工作。核對本機待送的舊回報、Call 結果與排程結果均為 0。到 agent-inbox 確認 `onsen_pull.pending=0` 且 `last_seq=acked_seq`，已交付但還沒收到 ACK 的序號也算在途。
2. 停下舊副本的 telegram-http 與 agent-inbox，再核對最後落盤的待送與 ACK 游標。確認全空後才切換成員、換上 v2 副本，從同一份狀態重開兩支 daemon。
3. 新版首次 take 前會檢查本機待送與配對 inbox。如果日誌出現「舊路仍有在途」，依 `[warn]` 的 Call、run、FIFO 位置或 inbox 序號核對。新版每 60 秒重查。切換人應停下兩支 daemon，換回舊副本讓它完成原交付、結果與 ACK，核對清空後再啟動新版。保留原紀錄與游標。
4. 核對日誌的 `onsen take: started`，再以 Core 的 Item 事件核對首件交付。走領後需要退回版本時，將 `current` 指回上一個 v2 commit、重開兩支 daemon，沿用走領及同一份狀態。

lab-relay 曾使用 `0c2830c`。換它的副本前，由切換人核對本機待送的排程回執與 Call 歸屬，確認是測試資料後才清理。
