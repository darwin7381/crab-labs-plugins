# Chiron 首切驗收

分支從 `dbd8fd1` 開始。功能驗收版是 `935cabc`。合併時的本機 `origin/main` 是 `7642531`，它比指定的 `4292a73` 多一筆 codex-runner README。套件和 plugin manifest 都是 1.59.18。以下主線對照全部使用 `4292a73`。

## 真 daemon 與 Fleet Core

在 `127.0.0.1` 啟動 Telegram connector、agent-inbox daemon 及 Fleet Core 0.42.5（`92ea8ef`）。兩種版本各跑下面四個情境。每次使用獨立的 Core、Onsen PostgreSQL 資料庫與本機測試身分。reply 和 send_to_agent 經 MCP 送入，notify 由停放訊息的 watchdog 觸發。結果直接讀 Core 的收件、訊息及 Call，並比對 daemon 的舊 FIFO 和 ACK 檔。

| 輸入 | 首切版 `dbd8fd1` | 驗收版 `935cabc` |
|---|---|---|
| 停機 spool 僅一行 `k=s, state=idle` | 首次檢查列出 FIFO，`take_ready=false` | 首次檢查通過，`take_ready=true` |
| 舊投遞、Call 回執及未 ACK 收件都在時，送出 reply、同行訊息、notify | take 等待確認，Core 收到 0 筆 | take 仍等確認，Core 收到 reply 1、同行收件 1、notify 1。三行舊 FIFO 與原 ACK 均保留，舊路寫入 0 次 |
| 引用同行一般訊息 `7101`，原訊息沒有 Call | MCP 回歸屬錯誤，同行收件 0 筆 | 收到 1 筆，`no_reply=true`。Core 的 `refs.item` 指向原收件，`refs.call` 空白，Call 結果 0 筆 |
| 原訊息 `7102` 屬於另一通實際存在、此回合未持有的 Call | MCP 回歸屬錯誤，同行收件 0 筆 | 收到 1 筆，`no_reply=true`，原 Call 結果仍為空。傳輸保留事件引用 `mesh-7102`，收件 daemon 以原編號查詢對話 |

Core 0.42.5 收到指向既有 Call 的純數字引用時，會把訊息當成該 Call 的結果。測試也驗到，使用事件引用時，Core 可為寄出的訊息另建一通沒有結果的 Call。一般訊息引用已有 Core 原生的 Item 連結。若要讓引用未持有 Call 的一般訊息也有同樣的網頁連結，需由 Core 提供只引用原訊息的寫入方式。

## 走領成員的模型切換

真 daemon 測試由本機替身提供 tmux 畫面與 Claude transcript。Telegram 指令、網頁指令與 Telegram 選單各走過一次成功切換。忙碌時收件先回報 `deferred`，主對話閒置後只向綁定的 pane 輸入一次 `/model opus`。主 transcript 出現成功紀錄後，收件回報 `completed`，並寫入 `model_override=claude-opus-5-5`。送鍵失敗回報 `not_applied`，中途重啟回報 `cut`。

## 全套比對

在隔離的 HOME 與工作目錄用 Bun 1.3.11 逐檔執行。兩版共用相同的相依套件、畫面樣本、記憶體測試身分與 loopback 限制。每次啟動真正的 tmux 都帶本件的 `-S` socket。另用合入的 codex-runner shim 啟動兩個真 tmux server，兩處建立同名 session，關閉其中一個後另一個仍可用。

| 版本 | 測試檔 | 通過 | 失敗 | 略過 | 合計 |
|---|---:|---:|---:|---:|---:|
| 主線 `4292a73` | 262 | 2,168 | 14 | 4 | 2,186 |
| 交付功能版 `935cabc` | 267 | 2,497 | 9 | 4 | 2,510 |

以檔案及案例名稱逐項比對，交付版新增失敗 0 案。收件與走領 daemon 兩個測試檔分別 179／179、147／147 通過。模型指令、主 pane 綁定、模型控制及 transcript 四個檔合計 30／30 通過。以本機分支及追蹤分支的完整 ref 和 SHA 執行 `tools/pre-push`，379 個 canary 全數通過。

下列案例在 `4292a73` 和交付版都失敗。交付版把這 7 個檔逐一重跑，得到 104 過、9 失敗、1 略過。

| 案數 | 測試 | 觀察 |
|---:|---|---|
| 7 | codex-runner 恢復（1）、lanes-m5-runs（1）、lanes-pl-s0lock（2）、lanes-golive-proc（1）、session-finder（1）、onsen-step3 的 SharedCli（1） | runner 禁止 `/bin/ps`，`pgrep` 回 3，`lsof` 讀不到測試 socket 的 PID。行程與 holder 斷言失敗，codex-runner 恢復案例回報 `failed`。 |
| 2 | onsen-step3 的檔案監看、onsen-step3-daemon 的狀態通知延遲 | registry 檔案變更監看等到 5 秒逾時。daemon 在輪詢時才回報狀態，重跑量到 1.90 秒，斷言上限為 1 秒。 |

兩版各略過 4 案。2 案讀取 Linux `/proc`，另 2 案需要 Genesis 的 Linux clock shim。這次使用 macOS。所有 Core 測試結束後，PostgreSQL 查得屬於本件的拋棄式資料庫剩 0 個。
