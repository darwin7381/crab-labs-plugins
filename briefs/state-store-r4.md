# state-store 第四輪：macOS 上才會出現的兩個問題（同一分支，接在 fa5b0a85 後面）

## 背景
- 正式機是 macOS，Bun 1.3.11。macOS 上 Bun 用**系統內建的 SQLite**：3.54.0（Apple 編譯，`DEFAULT_CKPTFULLFSYNC`、`ENABLE_LOCKING_STYLE=1`、`DEFAULT_WAL_SYNCHRONOUS=1`…）
- Linux 上 Bun 用內建的 SQLite，行為不同
- 在一台 Mac 上，用正式機同一顆 Bun 1.3.11 跑 fa5b0a85，有這些失敗：
  - `lanes-store.test.ts` 31 個測試失敗 2 個：
    - 「catch-up closes a varied SQL workload…」：catch-up 後 `state.db.pending-wal`、`state.db.pending-shm` 還在（第 382 行）
    - 「stage archives expired rows…」：第 417 行 `openState(file+'.pending', true)` 丟出 `SQLiteError: unable to open database file`
  - `test-fixtures/state-store-check.ts`（今天、2027-06-01 各一次）：import 跑完（548,140 筆，18–29 秒）之後失敗
    - 輸出只有 `state comparison failed before completion`：check 的 `catch {}` 把錯誤吞掉了
    - 目錄裡留下 `state.db.import-<uuid>`、`-shm`、4.6 MB 的 `-wal`，推測是 importState 的 `incomplete import checkpoint`
  - `state-store-live-check.py`：那台 Mac 搬得比工作站快，回 `bulk import finished early`。這不是 bug，參數要能調小
  - `lanes-history.test.ts`（含跨版本）12/12 過

## 在 Mac 上用最小程式重現的兩件事（Bun 1.3.11 + 系統 SQLite 3.54.0）
1. **WAL 預設是「持久」的**：
   - WAL 庫做了 `PRAGMA wal_checkpoint(TRUNCATE)` 再 `close()`，`-wal`（0 bytes）和 `-shm`（32 KiB）**都會留著**
   - `close(true)` 一樣，再 `Bun.gc(true)` 也一樣
   - 先 `db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0)`（常數值 10）再 close，兩個檔才會消失
2. **WAL 庫的 `-wal`／`-shm` 都不在時，`new Database(f, { readonly: true })` 打不開**：`SQLiteError: unable to open database file`
   - 兩個檔在的時候唯讀開得起來
   - 目錄是可寫的，是唯讀連線自己建不了 `-shm`

## 要做的
1. **所有地方都不能用「`-wal`／`-shm` 在不在」來判斷關乾淨了沒**：import、stage、catch-up、publish、清殘檔、開機的存在檢查
   - 該消失的連線（import／pending／發布前）明確設 `SQLITE_FCNTL_PERSIST_WAL=0`
   - 或改成檢查 `-wal` 大小為 0、checkpoint 結果
   - 選一種並說明理由，兩個平台都要成立
2. **唯讀讀者**（inbox daemon、工具、驗證程式、`openState(...,true)` 的所有呼叫）：
   - 在 macOS 上，寫入者不在、`-shm` 也不在時，照樣要讀得到
   - 例如：開成 readwrite、不帶 create，加 `PRAGMA query_only=1`
   - 不准因此建出新庫，不准因此改到資料
3. **在 Linux 上模擬 macOS 的行為，讓測試在工作站就抓得到**：
   - 對每個連線設 `SQLITE_FCNTL_PERSIST_WAL=1`（每個平台都有這個控制碼，Apple 只是預設開）
   - 加一個測試模式（環境變數），讓整個相關測試集都用這個模式再跑一次
   - 第二件（唯讀開不起來）如果 Linux 重現不了，就用程式結構保證：讀者不再用 SQLite 的 READONLY 開 WAL 庫，並加測試
4. `state-store-check.ts`：錯誤要印出來，不能吞掉
5. `state-store-live-check.py`：寫入間隔改成參數，太快時直接說要調多少，或自動調整

## 證明
- 用 1.3.11，在「模擬 macOS」模式下，lanes-store、lanes-history（含跨版本）、相關的 37 個測試檔全過
- 一般模式也全過
- 私人複本的 state-store-check（今天、2027-06-01）、live-check 在模擬模式下 0 差異
- 寫一個 `test-fixtures/macos-sqlite-repro.ts`：照上面兩件事各跑一次，印出結果。我會拿到 Mac 上跑，確認修法在真的系統 SQLite 上成立

## 規矩
- 只在 `~/codex-dev/state-store` 改，小步 commit，不 push、不併 main
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- 私人複本 `~/codex-dev/leak/state.jsonl` 唯讀，只印計數、時間、大小。原檔不准刪

## 回報（最後一則）
- 修法和理由
- commit 清單
- 兩種模式的測試數字
- 私人複本的驗證結果
- macos-sqlite-repro.ts 的用法
- 做不到的
