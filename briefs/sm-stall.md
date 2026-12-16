# 任務：三明治大師的常駐程式（telegram-http daemon）主執行緒一次卡 20–40 秒，找出卡住的那一步並修掉

## 背景
Joey 問：「三明治大師怎麼回事？怎麼會只有他離線？」（TG 9895）。查到的是：它的主線沒停，是 daemon 的 event loop 一直卡住。卡住期間它送去 Onsen（core.kbro.ai）的 status、observation、訊息都逾時，Onsen 收不到它的狀態，就把它標成離線；推給 Joey 的訊息也晚到。

## 一手證據（都在 `~/codex-dev/sm-stall-data/`）
- daemon：`plugins/telegram-http/server.ts`，版本 1.59.60，Bun。
- heartbeat 本來 30 秒一次。12-16 20:00–22:39Z 間隔都 ≤35 秒；22:40Z 起最長 61 秒。22:30–22:59Z 對 core.kbro.ai 逾時：sandwich-master 37 次、nestor 6 次，其他 agent 0。
- 同一段時間分身 4 槽全滿（cap 4），幾乎都是它自己的 alert-dispatcher 警報喚醒的；每條分身 resume 的 session 有 0.3–1M token。
- `state.jsonl`：它的 lanes 紀錄檔複本，307 MB，全隊最大。nestor 的是 199 MB，也是唯一另一隻有逾時的。**唯讀。內容是它的私人工作紀錄：不要印出任何列的內容，只印計數、時間、大小。**
- `sample-*.txt`：卡住時用 macOS `sample` 抓的 4 份堆疊。主執行緒 25–60% 的樣本在 `sqlite3_step` → `getPageNormal` → `pread` 讀頁（另有 JSC GC 的 `mach_vm_purgable_control`）。Bun 的 JS 幀沒有符號，看不出是哪個呼叫。
- 卡住當下 daemon 開著的 SQLite：`/var/folders/.../lanes-completed-<pid>-*/completed.sqlite` 164 MB（`lanes-completed.ts` 的 CompletedRows）；`.lanes/journal-index.v2.sqlite` 13.6 MB；`.lanes/lanes-archive-index.sqlite` 1.4 MB；`.lanes/peer-deliveries.sqlite`。
- Mac mini 記憶體很緊：24 GB 實體，swap 用了 10 GB。SQLite 的頁不在記憶體裡，每次讀都打到磁碟。

## 我懷疑但還沒證實的
`lanes-completed.ts` 的 `scan()`：沒有 selection 時整個 rec 全掃；`since` 用 `ms>=?`，但 `by_rec(rec,n,ms)` 的開頭不是 ms，所以範圍查詢實際上也是全掃；`unseen` 對每一列跑 NOT EXISTS。只要有這種查詢跑在每個事件的路上（路由、分身 spawn／exit、turn_end、status／observation、activity list、摘要），列數一多就會一次卡幾秒到幾十秒。**這只是猜測，你要用量測確認或推翻。**

## 要做的
1. **重現並量測**：用 `state.jsonl` 複本建出跟正式 daemon 一樣的 Journal／CompletedRows（照 `lanes-state.ts` 開機 fold 的路徑），對每個事件路徑上的函式計時，找出單次超過 100 ms 的呼叫。列出：函式、呼叫的地方、跑的 SQL、每次的毫秒數、一個事件會叫幾次。
2. **修**：讓每個事件在主執行緒上做的事跟歷史長度無關。可以用索引改寫、增量的計數或快取，或把不在送達路徑上的重活移開。行為不能變。也看一下 `journal-index.v2.sqlite` 有沒有同樣的問題。
3. **證明**：同一份 `state.jsonl`，修前和修後各量一次，列出每條事件路徑的時間。加測試：大量歷史下，每個事件的工作量有上限。

## 怎麼做
- 只在 `~/codex-dev/sm-stall`（分支 `sm-stall`）裡改，小步 commit，不要 push。
- 測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test <相關檔>`。全套很久，最後我來跑。
- 這台 Mac mini 上有幾十個 agent 在跑，記憶體很緊。量測一次只開一個程序，跑完就關。
- 不要碰任何正在跑的 daemon、launchd、agent 的工作資料夾，不要對任何人或 Onsen 送東西，不要讀或印任何憑證檔。

## 回報
最後一則要有：
- 量到的卡點：函式、SQL、毫秒數，附重現指令
- commit 清單
- 修前修後的對照數字
- 跑過的測試和數字
- 做不到的和原因
- 要我定的事
