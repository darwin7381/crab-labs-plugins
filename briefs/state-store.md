# 任務：車道狀態改成「資料庫就是狀態」（取代 lanes/state.jsonl 流水帳和它的 4 份索引）

## Joey 原話（12-18）
- TG 10006：「什麼叫開機整理？這什麼腦殘機制什麼東西？你又亂加了什麼？」
- TG 10010：「這個該做 還有這東西真的不做在Rust嗎？給我想清楚我要正規機制不要補丁」
- 我答應他的（10013）：
  - 狀態直接放資料庫，每件事一列、原地改，同一筆寫入順便記歷史
  - 開機只讀還沒結束的列；查歷史走索引；歷史過期就壓縮歸檔
  - 流水帳和 4 份索引全部拿掉
  - 資料表跟語言無關，之後 Rust 版直接沿用同一個資料庫檔

## 已否決的（不要做）
- **快照＋輪替流水帳**：分支 `journal-snapshot`（a3d15a3c，9 個 commit：32 MiB 輪替、archive link、generations、peer order…）是補丁，已停，不會上。可以讀它找邊界情況和測試點子，但**不要沿用它的設計**。
- **再加一份索引或快取蓋在流水帳上**：一律不做。

## 現況（一手，先讀）
- 設計文件 `plugins/telegram-http/docs/state-journal.md`（796 行）
- `lanes-state.ts` 的 `Journal`：
  - `write(rec, id, state, fields)` 把一行 append 到 `<STATE_DIR>/lanes/state.jsonl`，再 apply 到記憶體
  - `load()` 開機從頭 fold；完成的列進 `lanes-completed.ts` 的 `CompletedRows`（每次開機在 tmpdir 重建的暫存 SQLite）
  - Row 的 `version` ＝這筆有幾行，「version v 之後改過沒」靠它
  - `wake` 是決定的紀錄，不 fold
  - observers／lineObservers 在每次寫入後被叫
- 讀這份流水帳或它的索引的模組：
  - `children-view.ts`、`journal-files.ts`、`lanes-archive.ts`、`lanes-completed.ts`、`lanes-history.ts`（`journal-index.v2.sqlite`）
  - `lanes-index.ts`、`lanes.ts`、`message-tool.ts`、`onsen-wake.ts`、`peer-history.ts`（peer_cursor）
  - 其他程式（hooks、`tools/`、`agent-watch`、`onsen-history`、scripts）也要全部找出來
- 三明治大師的 `.lanes/` 實況：
  - `journal-index.sqlite` 58 MB（v1 殘留）、`journal-index.v2.sqlite` 16 MB、`lanes-archive-index.sqlite` 1.8 MB、`peer-deliveries.sqlite`
  - `lanes/state.jsonl` 332 MB、60 萬行（11-23 起）
  - 換 1.59.61 開機花 6 分半
- 已知的坑：
  - macOS 上 Bun 用系統的 SQLite。12-15 出過一次 macOS 才有的 SQLite crash（Athena 停 6 分鐘），Linux 測不到
  - 單一寫入者是 tg daemon；別的程序只讀

## 要做的
1. **`lanes-store`：一個 SQLite 檔 `<STATE_DIR>/lanes/state.db`**（WAL；寫入者一個，讀者可以多個）
   - **`rows`**：每個 (rec, id) 一列。現在 Row 的所有欄位（state、created、n、version、ts、fields）都要有；查詢會用到的欄位抽成有索引的欄（lane、event、session_id、terminal、更新時間…，照實際查詢決定）
   - **`transitions`**：每次 write 一列（seq、ts、rec、id、state、這次寫的欄位）。`wake` 只進這張
   - **write**：同一個交易裡寫 transitions、upsert rows（合併欄位、null 清欄位、version+1），commit 後才叫 observers
   - 寫失敗要讓呼叫端知道，不能靜靜吞掉
2. **`Journal` 對外 API 不變**（write／get／select／peerTurn／observers…），呼叫端照舊。
   - 開機只載入沒結束的列和 lastMain 那一類，**不 fold**
   - `CompletedRows`、`journal-index*.sqlite`、`lanes-archive-index.sqlite`、`peer-history` 的 cursor、`journal-files` 對 state.jsonl 的讀取，全部改成查 `state.db`，用不到的模組刪掉
   - `peer-deliveries.sqlite` 若跟流水帳無關，留著並寫清楚原因
3. **保存期限**：
   - `transitions`，以及結束超過 N 天的 `rows`，每小時小批搬出
   - 搬出時按月寫進壓縮歸檔 `<STATE_DIR>/lanes/archive/transitions-YYYY-MM.jsonl.gz`，再從資料庫刪
   - N 預設 30 天，用環境變數可調
   - 查歷史的工具查到歸檔範圍時要讀得到。不准丟任何一筆
4. **搬家（一次性）**：
   - 離線指令 `bun lanes-store.ts import <state.jsonl> <state.db>`，換版前先跑好
   - 開機看到 `state.db` 就用它
   - 只有 `state.jsonl` 時：照樣能開機（自動 import），但 log 要寫明花了多久
   - 搬完 `state.jsonl` 改名 `.imported` 保留；舊索引檔改名，不刪
5. **文件**：`docs/state-store.md` 寫 schema、每個欄位的意思、交易規則、保存期限、搬家。要寫到另一個語言（Rust）的程式照著就能讀寫同一個檔。`docs/state-journal.md` 標成已被取代。

## 證明（全部要有數字）
- **等價**：用 `~/codex-dev/leak/state.jsonl`（三明治大師的複本，唯讀）
  - 舊 fold 出來的結果 vs import 後 `state.db` 的結果：每個 table 的列數、每列的 state／version／欄位、active 集合、lastMain，全部逐列比對到 0 差異
  - 差異要列出來，不准只報總數
- **開機**：同一份複本，舊版 fold vs 新版開 `state.db`，cold／warm 各量；記憶體（RSS、JSC heap）也量
- **寫入**：每秒寫入量、單筆延遲，新舊對照
- **當掉**：寫到一半 SIGKILL，再開機，狀態要對
- **保存期限**：搬出、歸檔、再查回來
- **測試**：相關的測試檔全部過，新功能補測試；全套在工作站跑，數字照實報。失敗的要跟 99b11fe 的同一個檔對照，分清楚是新壞的還是原本就偶發

## 怎麼做
- 只在 `~/codex-dev/state-store`（分支 `state-store`，從 rel-1.59.61 99b11fe 開）改，小步 commit，不 push、不併 main
- 測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test <檔>`
- 這台是工作站 txmonster，不是 Mac mini。不要碰任何正式機、Mac mini、agent 資料夾，不要對任何人或 Onsen 送東西，不要讀或印憑證
- `~/codex-dev/leak/state.jsonl` 是某個 agent 的私人紀錄：只印計數、時間、大小，不印任何列的內容

## 回報（最後一則）
- schema 和設計
- commit 清單
- 等價比對結果
- 開機和記憶體，新舊對照
- 寫入效能
- 當掉恢復
- 保存期限
- 測試數字
- 動到的模組，和刪掉的模組
- 做不到的和原因
- 要我定的事
