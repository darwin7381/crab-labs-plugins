# MacBook Air 實機驗證 6c058d7e（macOS 27.2.1、Bun 1.3.11 正式機同一顆、系統 SQLite 3.54.0）

## 過
- `test-fixtures/macos-sqlite-repro.ts`：正常
- `lanes-store.test.ts`：37/37
- `lanes-history.test.ts`（含 4 個跨版本）：12/12
- 私人複本 `state-store-check`：今天、2027-06-01 都是 548,140 筆、0 差異
- `state-store-live-check.py --interval-ms 10`：18 張表 736,579 列，0 差異
- `state-store-bench` 2027-06-01：write p50 0.154 ms、p95 0.221 ms
- 全套共 315 個檔案過

## 新版才有、要處理的（同一台 Air 上 99b11fe 是乾淨的）
1. **`lanes-wo164-batch.test.ts`、`lanes-wo218.test.ts`**：測試本身全過（4/4、12/12），但檔案結束時有 `# Unhandled error between tests`：
   - 錯誤：`SQLiteError: disk I/O error`，`code: "SQLITE_IOERR_VNODE"`，errno 6922
   - 位置：`lanes-queries.ts:227` scan ← `lanes-state.ts:149` ← `lanes.ts:10177 proposalsOf` ← `standingLines` ← `digestInfo` ← `lanes-main.ts:683 attachInfo` ← `offerNext` ← `pump`
   - Apple 的 SQLite 在開著的連線底下檔案被搬走或刪除（vnode 變了）時，會報 IOERR_VNODE，Linux 不會。看起來是 pump 在測試收掉暫存目錄之後還在查
   - 要：
     - 測試收尾前，停掉 pump 和計時器、關掉連線
     - 更重要的是確認正式程式裡沒有任何路徑會在連線開著時搬走、取代、刪掉 state.db、它的目錄或 -wal／-shm：發布、降版、清殘檔、重建、retireIndexes 都要查
     - 寫明結論，必要時加防護
   - Linux 上可以檢查連線背後的 inode 有沒有變，用這個模擬
2. **`test-fixtures/state-store-bench.ts` 不帶日期（今天）**：只印 `benchmark failed`，第 50 行的 `catch` 把錯誤吞掉了
   - 要：印出錯誤和階段，並修好今天這個情境（2027-06-01 是好的）
3. **`onsen-take-daemon.test.ts`**：整檔跑時「C5 active connector schedules its own keepwarm … across restart」失敗 1 次
   - 99b11fe 整檔 198/198
   - 單獨重跑兩次都過，像是計時相關的偶發
   - 要：查清楚新版是不是讓這個案例更容易逾時（例如每次寫入 FULL fsync 讓重啟變慢），不要直接把逾時拉長了事

## Air 環境造成、新舊版一樣（不用處理）
Air 沒有 tmux：
- `onsen-connector-seg2-daemon`、`bench-cred.daemon`、`channel-bot-control-wo215`、`model-command-daemon`、`net-recover-daemon`
- `onsen-connector-actions-daemon`、`onsen-pull-comparison`、`onsen-screen-fast-daemon`、`onsen-screen-menu-daemon`、`onsen-self-handled-daemon`
- `onsen-step2-daemon`、`onsen-step2`、`wo197-final`

`main-shell-notice`：新版 8 過 1 敗，99b11fe 7 過 2 敗。
