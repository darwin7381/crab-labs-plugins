# 任務：測試的 fixture 程序要跟著測試結束；`item-daemon.ts` 不能無限長記憶體

## 一手證據（Hephaestus mesh-56274，12-21 10:0xZ，txmonster）
- 孤兒程序 pid 1497085，ppid 1：`plugins/telegram-http/test-fixtures/item-daemon.ts`，來自 `~/codex-dev/codex-wall-switch` 的測試
- RSS 80 GB，約每小時長 19 GB。照這個速度約 2 小時碰到 190 GB 的使用者上限，核心會開始殺最大的程序
- 被手動 SIGTERM 不退出，SIGKILL 才停；used 147 → 75 GB
- KOT 前一天也有同類殘留
- 這個 fixture 在 origin/main、rel-1.59.62、codex-wall-switch 都有

## 要做的
1. 找出哪些測試會啟動 `item-daemon.ts`（和其他 `test-fixtures/*` 的常駐 fixture），以及什麼情況下會變孤兒：測試逾時、失敗、bun test 被中斷、父程序被殺
2. 找出 `item-daemon.ts` 為什麼會一直長記憶體，修掉：沒人連線時也不能無限累積
3. 讓所有常駐 fixture 跟著測試結束，三層都要有：
   - 測試端：每個啟動 fixture 的測試在 `afterEach`／`afterAll`（也包括失敗和逾時）回收整個程序群組
   - fixture 端：偵測父程序消失（ppid 變 1，或指定的父 pid 不在了）就自己退出；對 SIGTERM 要真的退出
   - 上限：fixture 自己有最長存活時間（例如 10 分鐘）和記憶體上限，超過就退出並印一行原因
4. 加測試：殺掉測試程序（SIGKILL）之後，fixture 在幾秒內自己消失；fixture 對 SIGTERM 會退出
5. 其他會啟動子程序的測試，也照同樣規則檢查一輪，列出改了哪些

## 分支
- 在 `~/codex-dev/crab-labs-plugins` 從 `origin/main` 開 `fix-fixture-reap`（worktree `~/codex-dev/fix-fixture-reap`）
- 小步 commit，不 push、不併 main
- 之後我會把它併進 rel-1.59.62 和 codex-wall-switch

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不送任何東西；不讀不印憑證
- 暫存一律 `mktemp -d /tmp/rel-XXXX`，用完 `rm -r`
- 工作站上另有兩個 Codex（`suite-triage`、`parity-review3`），不要動它們
- 你自己起的程序，結束前全部確認收掉

## 回報（最後一則，繁體中文）
- 變孤兒的原因、記憶體長的原因
- 改法、commit
- 測試數字
