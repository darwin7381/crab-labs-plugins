# R6 主對話交回 Call 與 mailbox 引用驗收

在 `chiron/v2-rel` 比較起點 `ffc6bf5` 與修正 `5e6b56e`。每個重現各啟動真的 telegram-http、agent-inbox 與 Fleet Core 0.42.5。Core 的 72 個 app 檔案與 `92ea8ef` 相符。所有請求使用 127.0.0.1，每案各建一對 PostgreSQL 17.9 測試資料庫，結束即刪除。mailbox 使用可讀回請求內容的本機 HTTP 替身。

## 主對話的結果

同一位測試同行送來 A、B，指定 A 路由至 main，讓 B 保持 waiting。測試用 MCP client 收到 A 的投遞，透過 `UserPromptSubmit` 綁定回合。每次先向 TG 核對 A 的 Call ID，確認 Core 的 Item 是 `claimed` 且 `session_id=main`，再從 inbox MCP 執行 `send_to_agent(line=call, reply_to=A)`。

| 送出時的條件 | 次數 | 起點能讀回 A 的結果／連結 | 修正後能讀回 A 的結果／連結 |
|---|---:|---:|---:|
| 只把持有查詢導向已關閉的本機埠 | 2 | 0／0 | 2／2 |
| 停止 TG，保留 inbox 與 Core | 1 | 0／0 | 1／1 |
| 已綁定 A 後只重啟 inbox，關閉它的 lanes | 2 | 0／0 | 2／2 |

起點 5 次都提示已排隊，也都在收件匣找到文字。修正後 5 次的 `calls.result_text` 都與送出的文字相同，各有一個 `response_inbox_ids`，其值等於實際回覆收件的 ID。5 次的 B 都保有空結果、空連結。

- TG 停機時，在磁碟上讀到待送內容，Core 出站 0 筆。接著也重啟 inbox，再啟動 TG，背景重送後可讀回原結果。另一個案例在送出後結束了原 prompt。
- 分別在持有查詢中斷及持有查詢成功時，讓 Core 收下建結果的寫入、只遺失回應。每案共送出兩次，兩次的 `dedupe` 和 `Idempotency-Key` 都是同一個 `call:item:<item>:<claim>:result`。每案只留下一筆回覆及一條連結。
- 將結果佇列的目錄位置設成無法寫入。MCP 回 `isError=true`，提示「待送佇列寫入失敗，請重送」，Core 出站 0 筆。
- 補跑兩端 lanes 的四種開關配置，共 18 筆一般引用，原 Call 的結果及回覆連結都是 0。另在首切仍被舊 FIFO 與 ACK 缺口阻擋時中斷一次查詢，確認未持有的 B 仍可收到事件引用，Core 領件、ACK 和舊游標皆為 0。

## Mailbox

TG 開 lanes、inbox 關 lanes。分別由真正的 TG 分身呼叫 `reply_agent`，以及在首切等待期間透過帶配對身分的 `/lanes/send` 送出。每個入口各送一個數字和一個 Item ID，再從 mailbox 替身讀回 `reply_to_id`。

| 輸入 | 起點兩次讀回 | 修正後兩次讀回 |
|---|---|---|
| `71000303` | 裸數字 `71000303` | `mesh-71000303` |
| `item-303-v2` | 欄位皆缺少 | `item-303-v2` |

修正後 4 次 POST 都保留 `no_reply=true`。首切等待那組保留原 FIFO 前綴，游標為 0，向 Core 發出 `/send`、領件、ACK 各 0 次。

## 跑過的全套測試

以 Bun 1.3.11 在 macOS arm64 從各 plugin 目錄逐檔執行。每檔使用獨立的測試 home，所有 tmux 呼叫均顯式指定本件的 `-S` socket。比較使用指定的 main 提交 `118b1f5`。本機的 `origin/main` 後來指向 `e0aa9ef`，此分支保留 1.59.20。

| 版本 | 檔數 | 首輪通過／失敗／略過 | 逐檔複跑後通過／失敗／略過 |
|---|---:|---:|---:|
| main `118b1f5` | 264 | 2,197／11／4 | 2,198／10／4 |
| R6 `5e6b56e` | 270 | 2,525／12／4 | 2,527／10／4 |

對兩版逐檔重跑有波動的 lane 測試，統計取該檔最後一次完整執行。D13、topic anchor 和 topic lifecycle 最後均通過。複跑後兩版失敗的 10 個案例名稱完全相同，分布在 codex-runner 重啟、行程辨識與 session lock、registry 監看、lane 重啟與喚醒。此 runner 執行 `/bin/ps` 回權限錯誤，`pgrep` 回 3，registry 更新到狀態落盤在 R6 量到最慢 1.90 秒，該斷言要求小於 1 秒。

四份直接涵蓋 sender、結果佇列、配對 daemon 和 fleet 工具的測試合計 64/64。走領單元測試 179/179，真 daemon 測試 147/147。另用本機 Core 重跑 6 個 R5 首切案例，舊狀態快照放行，舊編輯、編輯回執、中斷上傳、wake 和未知種類均維持游標 0。最後查詢本件的拋棄式資料庫，剩餘 0 個。`tools/pre-push` 以本分支實際來源與目標 SHA 檢查，379 個 canary 全數通過。

## 跑不了的

兩版各有 4 個平台測試由測試本身略過。2 個需要 Linux 的 `/proc`，2 個需要 Genesis 的 Linux clock shim。

## 待負責人決定

R6 的程式規則已定。chiron 與 lab-relay 的實際換版時間由負責人安排。
