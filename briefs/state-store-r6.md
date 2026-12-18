# state-store 第六輪：Mac 實機才出現的 3 件（同一分支，接在 889d7784 後面）

第五輪收下：12 件紅綠、熱路徑都在 10 ms 以下、全套 3,605 過 0 失敗。

6c058d7e 在一台 MacBook Air 上實機驗過（macOS 27.2.1、正式機同一顆 Bun 1.3.11、系統 SQLite 3.54.0）。結果在 `briefs/air-findings-6c058d7e.md`，請整份讀完。有 3 件是新版在 Mac 上才有的，99b11fe 在同一台機器上是乾淨的：

1. **`SQLITE_IOERR_VNODE`**：lanes-wo164-batch、lanes-wo218 收尾時出現
   - 要：測試收尾前停掉 pump 和計時器、關掉連線
   - 更重要的：證明正式程式裡沒有任何路徑會在連線開著時搬走、取代、刪掉 state.db、它的目錄或 `-wal`／`-shm`
     - 第五輪新增的發布、續接、清殘檔、身分檢查、隔離都要涵蓋
   - 在 Linux 上用「連線背後的 inode 變了」來模擬並測試
   - 讀連線碰到 IOERR_VNODE 時，正式程式要怎麼處理（降級加警報，或重開連線），要寫清楚並有測試
2. **`state-store-bench.ts` 用今天的日期失敗**，錯誤被吞掉：印出錯誤和階段，並修好
3. **`onsen-take-daemon`「C5 active connector schedules its own keepwarm … across restart」**：整檔跑時失敗一次，單跑兩次都過
   - 查清楚新版是否讓重啟或計時變慢（例如 FULL fsync、開機身分檢查），附數據
   - 不准只把逾時拉長

## 證明
- 3 件的紅綠測試
- 相關測試兩種模式全過
- 全套 1.3.11 一次
- 私人複本 check（今天、2027-06-01）和 live-check 在模擬模式 0 差異
- bench 今天、2027 都要跑得出來

## 規矩（同前）
- 只在 `~/codex-dev/state-store` 改，小步 commit，不 push、不併 main
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- 私人複本唯讀，只印計數、時間、大小，原檔不准刪

## 回報（最後一則）
- 逐件：修法、測試、commit
- 測試數字
- 私人複本結果
- bench 數字
- 做不到的
