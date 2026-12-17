# R5 首切與一般引用驗收

比較起點是 `1142a12`。兩項修正合入 `origin/main@118b1f5` 後，功能提交為 `4efd379`。套件與 plugin manifest 都是 1.59.20，主線已包含 `f990576` 和 `43dfa6a`。

## 首次切換

每案各自啟動 telegram-http 和 agent-inbox。Core 成員已切為 take，兩支 daemon 使用全新的狀態目錄，Telegram 的 FIFO 預先放一筆舊資料。以 daemon 日誌、游標和 Core 資料庫交叉核對。

| 舊 FIFO 唯一的紀錄 | 起點 `1142a12` | 合併版 `4efd379` |
|---|---|---|
| `s`，停機時 idle | 通過首切 | 通過首切 |
| `e`，edit_delivered | Core 存入 1 筆連到原訊息的回執 | 列入在途，回執 0 筆 |
| `e`，edit | waiting Item 的預覽變成舊編輯的文字 | 列入在途，原文保留，編輯事件 0 筆 |
| `m`，文件上傳中斷，`fw=1` | 游標越過 385 bytes 的舊列，`files_lost=1`，Core 有 1 筆訊息、0 個檔案連結 | 列入在途，`files_lost=0`，Core 新增訊息 0 筆 |
| `w`，peer_call 喚醒主線 | Core 存入 1 筆 wake | 列入在途，wake 0 筆 |
| 未知種類 | 列入在途 | 列入在途 |

合併版等待的 5 案都保留舊 FIFO 的原始位元組，游標維持 0，向 Core 領件 0 次。另以單元測試覆蓋全部 15 個已知種類、已越過的游標、帶 claim 的舊結果、未知種類、壞 JSON 與截斷尾行。

## 一般引用與 Call 結果

兩版使用同一份 Fleet Core 0.42.5（`92ea8ef`）及 PostgreSQL 17.9。三種數字引用分別在已有 Call、寫入回覆前才補建 Call、寫入回覆後才補建 Call 的條件下送出。原收件走 Core 的 `/send`，後兩案只暫緩原收件的索引，再由 Core 的 `ingest_inbox` 補建。另送一筆 Item 事件 ID。四種 lanes 組合都經 agent-inbox 的 MCP `send_to_agent`。TG 開 lanes 的兩組另測配對寄件端點，以及實際 TG lane 經 `/lane-mcp` 呼叫 `reply_agent`。

| TG lanes | inbox lanes | 一般引用嘗試 | 起點送達 | 起點誤寫結果 | 合併版送達 | 合併版誤寫結果 |
|---|---|---:|---:|---:|---:|---:|
| 開 | 開 | 6 | 6 | 2 | 6 | 0 |
| 開 | 關 | 6 | 3 | 3 | 6 | 0 |
| 關 | 開 | 4 | 0 | 0 | 4 | 0 |
| 關 | 關 | 4 | 3 | 3 | 4 | 0 |
| 合計 | | 20 | 12 | 8 | 20 | 0 |

合併版每筆一般引用均已存入收件匣，帶 `no_reply=true`。數字以 `mesh-<原編號>` 存入，Item 事件 ID 保留原字串。四組在送出過程中查詢 Call 索引 0 次，查資料庫均得到 0 筆結果、0 筆 response inbox 連結。這四組的 18 筆出站 `peer_call` 各自建立一通結果為空的 Call。

TG 分身案例由本機腳本扮演 Claude 工具客戶端，經過真 daemon 的路由、claim 和工具驗證。寄件時，分身已領取同一位同行的另一通 Call，被引用的原件仍在 waiting。一般引用後兩通 Call 都沒有結果。兩端 lanes 開啟的正向對照接著回覆手上那通 Call，Core 收到正確的 `refs.call`，寫入 1 筆結果、1 筆 response 連結，原來引用的 Call 仍為空。

## 全套比對方法

在 macOS arm64 以 Bun 1.3.11 從各 plugin 目錄逐檔執行 `bun --no-env-file test`。兩版都從指定提交匯出，共用離線相依套件及畫面樣本。每檔使用獨立的 HOME 和記憶體測試身分，固定暫存位置指向本件目錄。每次執行真的 tmux 都顯式帶本件的 `-S` socket。整合測試只連 `127.0.0.1`，兩版各驗證 12 組 daemon 情境。結束後查 PostgreSQL，本件資料庫剩 0 個。

## 跑過的

以各提交的 Git 檔案清單核對，每檔取最後一次完整執行的結果。另依檔名和案例名稱比對，交付版新增失敗 0 案。

| 版本 | 測試檔 | 通過 | 失敗 | 略過 | 合計 |
|---|---:|---:|---:|---:|---:|
| main `118b1f5` | 264 | 2,199 | 9 | 4 | 2,212 |
| 合併版 `4efd379` | 269 | 2,524 | 9 | 4 | 2,537 |

- 首輪全套 main 為 2,195 過、13 敗、4 略過，合併版為 2,524 過、9 敗、4 略過。兩版各重跑相同的 8 個測試檔。`lanes-wo131` 曾在兩版讀到尚未記錄的分身 argv，最後單獨重跑兩版都是 9/9。
- 合併版的 `onsen-take` 為 179/179，`onsen-take-daemon` 為 147/147，含忙碌時的模型切換 5/5。兩版各通過主 pane、模型指令、模型控制與 transcript 30/30，以及背景 agent 狀態統計 26/26。
- `tools/pre-push` 以 `refs/heads/chiron/v2-rel` 的實際來源及目標 SHA 作輸入，379 個 canary 全數通過。

兩版共同的 9 個失敗案例均已實際執行。7 案涉及行程辨識或重啟恢復，runner 禁止執行 `/bin/ps`，`pgrep` 回 3，`lsof` 查不到測試 socket 的 PID。另 2 案涉及 registry 檔案監看，一案等到 5 秒逾時，另一案以輪詢收到更新，合併版量到 1.90 秒，斷言要求小於 1 秒。

## 跑不了的

兩版各有 4 案由測試自行略過。2 案需要 Linux 的 `/proc`，2 案需要 Genesis 的 Linux clock shim。

## 首切處置

實際換版若列出舊 FIFO、排程結果或未 ACK 的收件，由 Chiron 逐筆決定其處置。本次驗收使用本機測試資料。
