# 成員首次切換走領

1. Core 的成員模式仍為 `pull` 時，由 Sonn 在舊副本等主線與分身交完手上的工作。確認連接器閒置，本機待送的舊回報、Call 結果與排程結果均為 0。在 agent-inbox 核對 `onsen_pull.pending=0` 且 `last_seq=acked_seq`；已交付但尚未 ACK 的序號也算在途。
2. 停下舊副本的 telegram-http 與 agent-inbox，等舊 GET 結束，再核對最後落盤的待送與 ACK 游標。若仍有在途，保持 Core 為 `pull`，由舊版做完，再停機核對。全部清空後才 `PUT` 成員模式為 `take`，確認成功後以同一份狀態啟動新版兩支 daemon。
3. 切換後，新版先向 Core 確認走領，再檢查本機待送與配對 inbox。若出現「舊路仍有在途」，保留原紀錄與游標，將 `[warn]` 列出的 Call、run、FIFO 位置或 inbox 序號交給 Chiron。這些紀錄由 Chiron 逐筆決定。等候期間保持 Core 為 `take`、新版繼續運行，每 60 秒重查；檢查通過才開始領件。
4. 核對日誌的 `onsen take: started`，再以 Core 的 Item 事件核對首件交付。走領後需要退回版本時，將 `current` 指回上一個 v2 commit、重開兩支 daemon，沿用走領及同一份狀態。

首切檢查只略過舊 FIFO 的 `k=s` 狀態快照。游標後的其餘舊列都算在途，包括編輯、交付回執、尚在上傳的附件，以及種類不明或截斷的列。Chiron 可依日誌中的 FIFO 位移和紀錄識別碼逐筆核對。等待期間，agent 可照常透過 Onsen 送新的 reply、同行訊息及通知。

lab-relay 曾使用 `0c2830c`。換它的副本前，由切換人核對本機待送的排程回執與 Call 歸屬，確認是測試資料後才清理。
