# 常駐程序停機交接與回滾檢查單

**先停舊版，確認舊 PID 已退出，再由管理器啟動一份目標版本。** 1.59.63 沒有核心鎖，與 1.59.64 重疊可能同時處理同一個 bot。升級、回滾和重試都要逐項核對。任何一項無法確認就停在該步，避免啟動第二份。

## 1. 停機前記錄

- [ ] 每個 bot 記下主機、執行帳號、解析符號連結後的實際 `STATE_DIR`、埠、角色、管理域、Label 或 unit、入口與工作目錄。記下原版本、原提交與目標快照，核實服務使用 Bun 1.5.0 和 `BUN_OPTIONS=--dns-result-order=ipv4first`。只擷取必要欄位，勿保存整份環境、命令列或憑證。
- [ ] 在卸載前查管理器，記下原 PID、啟動時間、實際 Bun PID、wrapper、子程序及前置腳本。用 `ps -p "$pid" -o pid=,lstart=,stat=` 逐一留存比對基準。
- [ ] 查遍其他 domain、unit、重複 plist、watchdog、排程及手動程序，先控制所有可能重啟或重新載入的來源。另一個狀態目錄不受這把鎖約束，兩個埠也可能同時健康。
- [ ] 獨立 telegram-bridge 另列一項，記下 `TELEGRAM_BRIDGE_STATE_DIR` 和啟動來源。它不受 daemon 鎖保護。先核對實際停止期限，範例 unit 的 `TimeoutStopSec=20` 短於最長 300 秒的上傳。

## 2. 停掉原工作

依實際管理器選一條路徑。下文變數均取自第 1 節的記錄。

### launchd

- [ ] LaunchAgent 選登入使用者的 `gui/<uid>`，LaunchDaemon 選 `system`，並查同一帳號的 `user/<uid>`。以 plist 內的 Label 為準。用 `launchctl print "$domain/$label"` 核對狀態、入口與 PID，用 `launchctl print-disabled "$domain"` 核對停用覆寫。只在本機查看必要欄位。
- [ ] 執行 `launchctl bootout "$domain/$label"`，或依原 plist 執行 `launchctl bootout "$domain" "$old_plist"`，兩者擇一。務必指定工作，切勿只給 domain。單純 kill、kickstart 或只改磁碟上的 KeepAlive 都不能卸載工作。
- [ ] 確認 bootout 成功、正確 domain 仍可查詢，且該工作已不在其中。若報錯，先查錯誤及註冊狀態。切換若跨登入或重開機，排除舊 plist 自動載回的可能。繼續第 3 節。

### systemd 與 txmonster

- [ ] 以下以 user unit 為例，系統 unit 使用系統管理器，省去 `--user`。停止前後都執行下列查詢，另核對已載入的 ExecStart、ExecStartPre、工作目錄和 drop-in。記下原 ControlGroup。

```bash
systemctl --user show "$unit" -p MainPID -p ControlPID -p ActiveState -p SubState \
  -p Restart -p NRestarts -p ControlGroup -p TriggeredBy -p KillMode -p Result
systemctl --user list-jobs
```

- [ ] 控制 socket、timer、path、相依 unit 與外部啟動器。同步執行 `systemctl --user stop "$unit"`，確認命令成功。stop 會抑制本服務的 Restart=，單純 kill 可能引發重啟，disable 也不會停止現有程序。
- [ ] 查到 `ActiveState=inactive`、`SubState=dead`、`MainPID=0`、`ControlPID=0`。list-jobs 無同目錄的待執行工作。依 KillMode 核查原 cgroup 及其子群組已無 wrapper、guard 或 daemon，另查群組外的啟動器。
- [ ] txmonster 保留原 ExecStartPre。它只排序該次 unit 的啟動，清理腳本只處理 `bot.lock`，不核對版本，也不持有核心鎖。**禁止平行執行清理腳本**，包括人工執行或另一個 unit。繼續第 3 節。

## 3. 通過退出與對帳檢查後才可啟動

- [ ] 逐一重查 `ps -p "$pid" -o pid=,lstart=,stat=`，包括原 PID、重生的 PID、子程序、wrapper、前置與啟動程序。對照啟動時間排除 PID 重用，若有 `Z` 等父程序回收。確認程序表可正常讀取，查詢失敗不能當作已退出。
- [ ] 核對實際目錄持有者與埠的監聽者，確認原實例及所有啟動來源都已停妥。63 在收尾前就會刪除 `bot.pid` 和 `bot.lock`，64 也先移走 `bot.pid`。檔案消失、健康端點中斷、埠釋出、等待固定秒數或退出碼為零，單憑其中任何一項都不足以交接。
- [ ] 獨立 bridge 等 feed 批次、poller 和重試收尾並確認程序已退出。離線備份 `state.json`，在下一版開始 tick 前逐件核對 `retries`（含舊版 `due=null`）、已確認的文字分段與附件 ID、`uncertain` 和待送的 `reports`。63 的重試可能已送達，回滾時 63 也不理解不明投遞的編輯限制。保留明確拒收的合法重試，未核實的項目先隔離對帳，無法證明未送達就不要自動補送。禁止兩份 bridge 共讀該狀態。
- [ ] 僅保留一個目標入口，核對快照、實際程式、狀態目錄和環境。若需切換現有工作目錄的程式碼，在本節通過後才切換。

## 4. 由目標管理器啟動一次

- [ ] **launchd** 執行 `plutil -lint "$new_plist"`，核對 Label、入口、目錄和 KeepAlive。若有 disabled override，只在確定需要時對目標執行 `launchctl enable "$domain/$label"`。執行一次 `launchctl bootstrap "$domain" "$new_plist"`。KeepAlive 可立即啟動，勿另行手動起程序。用 print 確認實例與 PID。
- [ ] **systemd** 若修改 unit 或 drop-in，執行 `systemctl --user daemon-reload` 並重查有效設定。若觸及啟動頻率上限，排除原因後才對該 unit 執行 `systemctl --user reset-failed "$unit"`。解除目標的暫時限制，執行一次 `systemctl --user start "$unit"`。重查第 2 節欄位，確認 active/running、ControlPID 歸零、MainPID 穩定、NRestarts 不再增加。只恢復目標需要的觸發來源。
- [ ] **驗收** 比對管理器 PID（有 wrapper 時追到實際 Bun PID）、啟動日誌、`bot.lock` 和 `/healthz` 的 pid、version、commit、state_dir、角色。只取必要欄位。版本檢查為非同步，初期可能為 null，等結果就緒。若顯示 no-git，另查快照來源。inbox 不回傳 state_dir，Discord 缺少相同版本欄位，須從管理器和實際目錄補查。bridge 另查註冊、feed、端點及日誌。
- [ ] 跨過設定的重啟或節流週期再核對一次，確認同一 PID、僅一份實例且未反覆重啟。若未通過，先停妥這次嘗試及其自動重啟，才可重試或回滾。

## 5. 回滾至 1.59.63

- [ ] 把 64 視為原工作，反向重做第 1–3 節。確認所有 PID 退出，獨立 bridge 已停機並完成對帳。保留 `bot.lock.guard`、`bot.lock.flock`、SQLite 附檔、bridge 狀態和 txmonster 原有的 ExecStartPre。
- [ ] 63 會忽略新版標記，仍有 TID、PID 重用、空白啟動時間、時區、ps 和並行啟動風險。只有完全停機且確認唯一障礙是失效的 `bot.lock` 時，才可離線備份移開這一份記錄。不可移除 guard。
- [ ] 依第 4 節只啟動一份 63，驗收版本為 `1.59.63`、提交為 `9f855cfe`，並再次確認 PID、目錄、角色和穩定性。

## 鎖與離線修復

Telegram、agent-inbox 和 Discord 以同一本機 `STATE_DIR` 為互斥範圍。所有入口須使用相同目錄和支援 SQLite 鎖的檔案系統。64 在 `bot.lock.guard` 取得 SQLite 獨占交易鎖，能使用 flock 時再獨占 `bot.lock.flock`。退出或崩潰時核心釋放鎖。空 guard 正常，執行中切勿搬移或替換檔案，否則可能鎖到不同 inode。

持鎖者原子寫入 `bot.lock`，供查閱 PID、啟動時間和 `kernelLock: true`。移動記錄不會釋放核心鎖。64 只在無標記的舊記錄有存活 PID 且 ps 啟動時間相符時拒絕接手。空檔、毀損、空白時間、EPERM、缺少 ps 或時間差都可能讓它接手。

- 遇到 `busy` 或 `pre-64 daemon`，查明持有者和啟動器，依第 1–3 節確認退出。不要用重建 guard 處理 busy。
- 遇到 `SQLITE_FULL`、`ENOSPC` 或寫入失敗，先處理空間、配額和權限，保留正常 guard。
- 僅在持續出現 `SQLITE_NOTADB` 或 `SQLITE_CORRUPT` 時，依第 1–3 節完全停機，確認無持有者後，把錯誤路徑的 `bot.lock.guard` 與同名 `-journal`、`-wal`、`-shm` 附檔整組離線備份移開。保留專用 `bot.lock.flock` 與業務庫 `lanes/state.db`，依第 4 節啟動單一程序重建 guard。
