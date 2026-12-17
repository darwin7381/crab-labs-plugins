# 成員首次切換走領

混用 main 1.59.20 的同行時，先在這些同行的 TG router 套用本分支的 `a122d1c` 並重啟該服務，再啟動 v2 發送端。該提交可獨立 cherry-pick 到 `118b1f5`。以發問 lane 的 BTCC 編號做一次沒有 thread 的普通引用，確認回答回到發問 lane。原版 router 只查裸編號，Core 則會將裸編號的 `peer_call` 當作 Call 回答；普通引用在 Core 內仍使用 `mesh-N`。

1. Core 的成員模式仍為 `pull` 時，由 Sonn 在舊副本等主線與分身交完手上的工作。確認連接器閒置，本機待送的舊回報、Call 結果與排程結果均為 0。在 agent-inbox 核對 `onsen_pull.pending=0` 且 `last_seq=acked_seq`；已交付但尚未 ACK 的序號也算在途。
2. 停下舊副本的 telegram-http 與 agent-inbox，等舊 GET 結束，再核對最後落盤的待送與 ACK 游標。若仍有在途，保持 Core 為 `pull`，由舊版做完，再停機核對。全部清空後才 `PUT` 成員模式為 `take`，確認成功後以同一份狀態啟動新版兩支 daemon。
3. 切換後，新版先向 Core 確認走領，再檢查本機待送與配對 inbox。若出現「舊路仍有在途」，保留原紀錄與游標，將 `[warn]` 列出的 Call、run、FIFO 位置或 inbox 序號交給 Chiron。這些紀錄由 Chiron 逐筆決定。等候期間保持 Core 為 `take`、新版繼續運行，每 60 秒重查；檢查通過才開始領件。
4. 核對日誌的 `onsen take: started`，再以 Core 的 Item 事件核對首件交付。退回舊版或更換配對版本前，先停止接受新的 send，停 agent-inbox，讓現版 TG 繼續匯入並送完結果。使用該成員兩支服務**實際配置**的 TG 狀態目錄與配對 token 目錄執行下列唯讀檢查（預設 token 目錄是 `~/.claude/agent-inbox/mcp-tokens`）。

   ```sh
   python3 wo213/check-peer-results.py "$TELEGRAM_STATE_DIR" "$MCP_TOKEN_DIR" "$member"
   ```

   兩個計數都是 0、程式成功退出後，停 TG，再跑一次檢查。檢查失敗時保留原檔，啟動能處理 peer 結果的現版 TG，查明錯誤並確認訊息已送達。若日誌顯示永久拒收，到 TG 的 `onsen/rejected-peer-results/` 核對原因及受影響的收件人；該訊息尚未送達。通過後才將 `current` 指回舊版（含 `dbd8fd1`）並以同一份狀態重開兩支 daemon。升級時先啟動新版 TG，再開新版 inbox，避免新 inbox 寫出舊 TG 無法匯入的檔案。

   起完 inbox 之後，看兩支的 `/healthz` 的 `active_sessions`。TG 那一支會自己接回；inbox 那一支是 0，代表 TUI 在 inbox 停機的那段時間連不上（ECONNREFUSED）、已經放棄這個 MCP，這段對話的 `send_to_agent` 整組不見了。這時要重開那一隻的 TUI，接同一段（用 supervisor，或 lab 的 `tui-restart`），重開後再看一次是 1。lanes-hooks 沒變也一樣要看（chiron 2026-11-29T16:39Z 換 bbf459d 時就是這樣，Chiron mesh-15441）。

首切檢查只略過舊 FIFO 的 `k=s` 狀態快照。游標後的其餘舊列都算在途，包括編輯、交付回執、尚在上傳的附件，以及種類不明或截斷的列。Chiron 可依日誌中的 FIFO 位移和紀錄識別碼逐筆核對。等待期間，agent 可照常透過 Onsen 送新的 reply、同行訊息及通知。

lab-relay 曾使用 `0c2830c`。換它的副本前，由切換人核對本機待送的排程回執與 Call 歸屬，確認是測試資料後才清理。

混版驗收第 4 項（一端是不帶回補的 1.59.20）不再跑：全隊自 1.59.23 起都帶接收端回補（`a122d1c`，main 上是 `a59efa6`），之後每一版也都帶。只有 main 回退到 1.59.23 之前，這個組合才會再出現；真的回退時，先補跑這一項再切下一隻。這是提醒，不是關卡（Chiron #201480）。

## R6 後續追蹤

- G。歷史 Call 查詢遇到無法解析的 journal 行會持續重試。保留 handoff 及 journal，記錄損壞位置。後續以截斷行測試可恢復的範圍，避免將舊回答配到下一回合。
- H。背景送達後的 BTCC 狀態、主線 outbound 對照與 M3 義務需要依原回合補登。重送可能跨越重啟或新回合，後續以 Core 已收下但 ACK 遺失的案例驗證補登一次。
- I。首領等待時重啟對 FIFO 邊界的影響待重現。記錄首次啟動時的游標與檔尾，再比對重啟前後哪些行被歸為舊在途。
- J。持有同行唯一 Call 時，`because` 加上空白 `reply_to` 仍可能被 TG 推斷成回答。送新的獨立工作應等該 Call 釋放。後續在實際 TG 的 lanes 開／關組合測試明示工作與隱含回覆。
