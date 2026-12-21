# state-store 第三輪：審查找到的 9 件（同一分支，接在 829e4847 後面）

第二輪收下：線上預搬加停機補尾 1.01 秒，Bun 1.3.11 和 1.4.2 結果一致。

這一輪是另一個 reviewer 讀 3ac6b561 找到的問題。reviewer 沒跑程式，下面的行號是 3ac6b561 的，請先確認第二輪之後是否還成立。每一件都要：重現的測試（修之前紅、修之後綠），加上修正。不成立的說明為什麼，附證據。

## 必修（上線前一定要好）

1. **降版，或 state.db 不見時，會靜靜用空狀態開機**（lanes-store.ts:174-178、lanes-state.ts:44-45）
   - 問題：
     - 搬家後 state.jsonl 改名，降回 99b11fe 會從空狀態開始，並寫一份新的 state.jsonl
     - 再升回來時，因為 state.db 已存在，這份新檔會被忽略
     - state.db 被刪時，會直接建一個空庫
   - 要：
     - 加 `bun lanes-store.ts export <state.db> <state.jsonl>`：輸出完整 transitions（含已歸檔的），讓 99b11fe fold 出一樣的狀態。這是降版的正式做法，要證明 99b11fe 讀 export 出來的檔，fold 結果跟 state.db 逐列一致
     - 開機看到有搬家痕跡（`state.jsonl.imported`、migration 紀錄、archive 目錄）但沒有 state.db：**拒絕用空狀態跑**
     - state.db 跟一份新的 state.jsonl 並存（降版期間寫的）：同樣拒絕，並在 log 和系統警報寫清楚
   - 拒絕的方式照第 3 點：daemon 照常服務，只有車道停用。不准默默清空，也不准默默忽略

2. **掃描可能拿到被歸檔兩次的列的舊版本**（lanes-gzip.ts:28-38、lanes-queries.ts:199）
   - 問題：`archivedRow` 的快取沒有確認是不是目前指到的那個 block
   - 例：E 先歸檔進 B1，之後被改、結束，又歸檔進 B9。掃描先為了 F 載入 B1，E 就從快取拿到 B1 裡的舊版
   - 影響：digest 的 news.pending 永遠清不掉
   - 要：照這個順序寫測試（expire 兩次再 scan），修掉

3. **任何狀態錯誤都會讓整支 tg daemon 開不起來**（lanes.ts:369-370、server.ts:4838-4841）
   - 問題：journal.load() 在 lanesInit 裡，而 lanesInit 在模組層級直接呼叫、沒有保護。schema 不對、db 壞掉、殘留的 -wal、搬家失敗，都會讓 Telegram 和 MCP 一起 crash-loop
   - 要：狀態載入失敗時，daemon 照常起來（Telegram、MCP、/inject 都在），**只有車道停用**；log 寫 error，並用現有的系統警報路徑通知
   - 另外：
     - 開機自動搬家時，SIGTERM 進不來。搬家會改成換版前離線做，但開機自動搬家這條路還在，要確認被殺之後不留 `state.db.import-*` 這類跟紀錄一樣大的暫存檔：開機時清掉
     - 寫清楚自動搬家最多會擋多久

4. **熱路徑會讀到已歸檔的列**（lanes-gzip.ts:14-24、lanes-retention.ts:69-81、lanes-schema.sql:51-53、lanes-queries.ts:166-169）
   - 問題：
     - batchTick 每秒跑，renderOpenHandoffs 每次 event 寫入都跑，兩個都會掃 `rows('event', …, 'waiting')`
     - `'recent'` 也會碰到已歸檔的列，每次都要 gunzip 加 JSON.parse 整個 block
     - `finished`／`all_rows` 是 UNION ALL view，兩邊欄位型別不同，SQLite 可能沒辦法逐表查
   - 要：
     - 每秒、每次寫入、每 2 秒的熱路徑，**一律不碰歸檔**
     - 在 1.3.11 用 `EXPLAIN QUERY PLAN` 列出 get、recent、tag scan、lastRunHead、batchTick 的查詢計畫，證明都走索引
     - 量 batchTick 一次和 Journal.write 一次的時間：用私人複本搬好、再模擬「2027-06-01 全部超過期限、已歸檔」的狀態去量
   - `synchronous`：state.db 維持 FULL。LaneHistory（ledger／routing 索引，可以從原始檔重建）改回 NORMAL，跟 99b11fe 一樣

5. **衍生的查詢表（tags／references／news／matters）在程式改了之後不會重建**（lanes-queries.ts:13-35、38-74、108-136；lanes-store.ts:36-43）
   - 要：meta 裡記 projection 版本，程式的版本比較新就重建（含已歸檔的）
   - 重建不可以讓開機變回幾分鐘：在背景小批做，做完之前查詢結果要對（或明確標示還在重建）
   - 測試：用舊版本號的庫，開機後要重建出新規則的結果

6. **sonn（channel bot）的 inbox daemon 找錯資料庫路徑**（lanes-store.ts:18-20）
   - 問題：sonn 的 tg state dir 是 `~/.claude/channels/telegram`，workspace 是 `~/.claude/workspace-telegram`，沒有 `LANES_TG_STATE_DIR`
   - 要：inbox 找配對 tg daemon 的狀態，要有可靠的來源，例如 tg daemon 的 /healthz 回報它的 state dir，inbox 用 LANES_TG_PORT 去問
   - 找不到資料庫時要寫 error log，不准靜靜回空結果
   - 測試要包含 sonn 這種配置

7. **保存期限**（lanes.ts:409-412、1006-1012）
   - 問題：
     - 第一次清理要等開機滿一小時，常重開的 daemon 永遠不清
     - 搬家後第一次要在主執行緒做 2,100 批
   - 要：
     - **搬家時就把超過期限的直接歸檔**，所以搬好的 state.db 一開始就是小的。預搬那一步做，不佔停機時間
     - 之後每小時的量就很小
     - 第一次清理改成開機後幾分鐘，不必等滿一小時
   - 報：私人複本用「今天」的日期搬家後 state.db 多大；用 2027-06-01 時又多大

8. **第一次開機在 daemon 裡重建 ledger／routing／lanes 索引**（lanes-history.ts:246-249）
   - 問題：99b11fe 是開一個短命的 `--smol` 子程序做，避免 daemon 留著記憶體高峰
   - 要：恢復子程序做法，或放進離線搬家那一步

9. **搬家把非字串 rec／id 的行和最後一行沒換行算成 invalid，peer-retry 查詢會被永久停用**（lanes-store.ts:147-148、peer-history.ts:19）
   - 要：
     - 照 99b11fe 的 fold 一樣略過這些行，不算致命
     - 最後一行沒換行的處理跟 99b11fe 一樣
     - peer-retry 不可以因為搬家時的計數就永久失效
   - 測試：搬一份含這幾種行的紀錄

## 規矩（同前兩輪）
- 只在 `~/codex-dev/state-store` 改，小步 commit，不 push、不併 main
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- 私人複本 `~/codex-dev/leak/state.jsonl` 唯讀，只印計數、時間、大小。用完的工作複本清掉，**原檔不准刪**
- 測試用 1.3.11（`~/.bun-versions/1.3.11/bun`）跑。最後跑一次完整的全套，跟 99b11fe 對照

## 回報（最後一則）
- 逐件：成立或不成立、修法、測試、commit
- EXPLAIN QUERY PLAN 和熱路徑時間
- 搬家後 state.db 的大小（今天、2027-06-01）
- 全套數字（1.3.11）和失敗對照
- 做不到的
