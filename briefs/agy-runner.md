# 任務：讓 agy（Antigravity CLI）成為 Onsen 成員，行為跟 KOT Astra（codex-runner）一樣

Joey 原話（TG 9862，2026-12-16 07:41 台北）：「Agy的麻煩也升級到最新版本／然後把它對照該有的機制和接上onsen等都像剛剛codex一樣做到吧／一樣叫codex開發」
agy 已經是最新版 1.5.31（`agy update` 確認過）。

## 現況
- agy 現在只有一支獨立的 Telegram bridge（`~/agy-tg-bridge/`，launchd `com.btai.agy-tg-bridge`，bot @antigravity_the_stonebot），用 tmux 驅動 agy 的 TUI。它沒接 Onsen：沒有 Onsen 成員、對話不在 Onsen、沒有本次 codex 那些機制。
- KOT Astra（Codex 成員）走的是 `plugins/telegram-http/codex-runner/codex-runner.ts`：從 Onsen 收件匣取工作，跑 `codex exec --json`，答案寫回 Onsen 的對話，Telegram 由 Mac mini 的 telegram-bridge 代為收發（`ONSEN_BRIDGE_STATE_DIRS`）。今天剛補齊的機制都在這支裡：
  - 回覆 key 帶成員名、409 換 key 重送（WO-235）
  - `CODEX_RUNNER_PROGRESS`：跑的時候把模型自己寫的中途說明逐則送出（commentary）
  - 失敗或逾時送出「做到的最後一段」
  - 送達檢查寫進磁碟，沒送到重寫一次，再沒到就呼叫 `CODEX_RUNNER_ALERT_TO`
  - 同一段排隊的訊息併成一跑（WO-236）
  - 自己打出去的 Call 的回覆（兩種形式）交回原 session（WO-237）
  - `CODEX_RUNNER_HOME_THREAD`
  - 🔴 **禁止任何程式代寫、用成員口吻說話的回覆**（例如自動回「收到」）。Joey 明令，已經刪掉，不要再做。

## 要做的
1. 讓同一支 runner 也能驅動 agy：加一個引擎設定（例如 `CODEX_RUNNER_ENGINE=agy`），codex 的行為完全不變。
   - 先自己弄清楚 agy 非互動模式怎麼用，在本機用便宜的模型實測，例如 `agy -p "hi" --output-format stream-json --model gemini-4-carbon-low`。要查的事：事件格式；session／conversation id 從哪裡拿；怎麼接續（`--conversation <ID>`）；圖片怎麼帶；中途說明在哪個事件；最後答案在哪個事件；失敗長什麼樣；權限（`--dangerously-skip-permissions` 或 `--mode`）；工作目錄（`--add-dir`）。也看一下 `agy acp`，判斷哪一種比較適合 runner，寫下理由。
   - agy 的事件轉成 runner 現有的概念：session id、commentary（中途說明）、最後答案、turn 結束或失敗。
   - 上面那些機制在 agy 下都要能用。用不了的，寫清楚原因。
2. 測試：仿 `fake-codex.ts` 寫 `fake-agy.ts`。agy 引擎至少測：新 session、接續、中途說明、最後答案、失敗、併跑、送達檢查。codex 現有的測試要全部照過。
3. 文件：README 加一段 agy 怎麼開一個實例，附 plist 範例（`com.btai.agy-runner.plist.example`）。也寫清楚要接 Onsen 還需要誰做什麼：建 Onsen 成員和它的憑證、bot 的 .telegram-state 怎麼準備、ONSEN_BRIDGE_STATE_DIRS 那一行。

## 怎麼做
- 只在這個 repo（`~/codex-dev/agy-runner`，分支 `agy-runner`）裡改，小步 commit，不要 push。
- 跑測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test codex-runner/`
- 實測 agy 只用便宜的模型和很短的 prompt。不要開或改 `~/agy-tg-bridge`、不要碰任何正在跑的服務、不要對任何人或 Onsen 送東西、不要讀或印任何憑證檔。

## 回報
最後一則要有：commit 清單；agy 非互動模式的實測結論（事件格式摘要，附你實際跑的指令）；在這個環境跑過的測試與數字；做不到的和原因；要我定的事。
