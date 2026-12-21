> 本文記錄舊版量測結果。現行狀態格式與升降版限制請見 [state-store.md](state-store.md)。

# Mac mini 記憶體事件與 telegram-http 1.59.53

1.59.54 的 [回退步驟](#rollback) 與 [開啟 Onsen 的重測](#onsen-replay) 在文末。前面的數據保留 1.59.53 當時的量測條件。

12 月 14 日 01:00 台北時間的重啟前，Mac 的 swap 已從 19.0 升到 21.7 GB，負載達 445。重啟後幾分鐘，sandwich-master 與 Nestor 的 daemon 已分別佔 1.0 與 0.7 GB。這些是現場交接的數字。以下是同一份 sandwich-master 副本在 txmonster 上的實測。

**最重的週期性配置來自寫 state。** 舊版只要開著，`floodTick` 即使沒有事件到期，也每 10 秒把整份約 14.5 MiB 的 state 轉成帶縮排的 JSON。一次正常車道啟動、結束或主線回報帳本也會各做一次。兩個舊版從啟動到回放結束，各轉了 227 次，各產生 3,302.0 MiB 暫存字串。另一個成本來自查詢，每一次篩選帳本都讀完約 45.7 MiB，才在 JavaScript 裡過濾。整份 state 序列化和帳本掃描都已存在於 1.59.46。1.59.52 的關閉清單另外重讀整份 lifecycle journal。現場記錄也顯示 12 月 11 日起已有 17–19 GB swap。反覆配置暫存物件會把程序的記憶體高水位推高，原本就吃緊的機器受到的影響更大。

在本機 15 分鐘的同流量回放中，1.59.53 最後五分鐘 RSS 中位數由 166.7 降至 157.6 MiB，少 9.1 MiB（5.4%），PSS 少 8.9%。三輪 daemon 的 swap 取樣都是 0。十秒取樣所見的最高 RSS 由 260.9 降至 160.6 MiB。Mac 全機 swap 的來源比例、重啟前數小時的行為，以及修正後的 macOS physical footprint，仍需現場量測。

## 同流量的三條曲線

![三版 daemon 的 Linux RSS 與 PSS，每十秒一點](mem-history-footprint.svg)

| 版本 | 開始 RSS | 結束 RSS | 末 5 分 RSS 中位 | 末 5 分 PSS 中位 | 末 5 分 private 中位 | 最高 RSS | 最高 PSS | 末 5 分 JSC heap 中位 | 末 5 分 RSS 斜率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.59.46 | 115.4 | 179.7 | 178.9 | 133.9 | 133.0 | 227.2 | 181.8 | 36.6 | 7.5 |
| 1.59.52 | 132.5 | 168.5 | 166.7 | 121.7 | 120.8 | 260.9 | 215.6 | 36.7 | 4.0 |
| 1.59.53 | 129.9 | 157.7 | 157.6 | 110.8 | 109.8 | 160.6 | 113.7 | 28.9 | 1.9 |

容量使用 MiB，斜率使用 MiB/min。末五分鐘是第 610 到 900 秒的 30 點。斜率使用這 30 個原始 RSS 點做最小平方法直線擬合。高水位是每十秒取樣所見的最大值，兩點之間可能有更短的尖峰。PSS 按比例分攤共享頁，private 是 `Private_Clean + Private_Dirty`。存活的 JSC heap、原生配置與 RSS 各自計量。每個版本的 91 筆逐點數據含 JSC capacity、extra memory、物件數與實際採樣時間。CSV 也收錄 Nestor 對照組與純 OS 量測，可按 `dataset` 和 `mode` 取用。[逐點 CSV](mem-history-samples.csv)

| 版本 | 第 300–590 秒 RSS 中位 | 末 5 分鐘前 6 點 RSS 中位 | 最後 6 點 RSS 中位 | 最後 6 點 PSS 中位 |
|---|---:|---:|---:|---:|
| 1.59.46 | 171.6 | 160.9 | 180.9 | 135.7 |
| 1.59.52 | 152.8 | 156.5 | 167.6 | 122.3 |
| 1.59.53 | 148.0 | 151.2 | 158.4 | 111.6 |

末五分鐘包含第 12 分鐘的 heap snapshot，新版 RSS 擬合斜率仍是 +1.9 MiB/min。快照後第 730–900 秒共 18 點，1.59.53 的 RSS 落在 157.0–160.6 MiB，頭尾各六點的中位數為 158.0 與 158.4 MiB。同一區間 1.59.52 在 165.4–222.2 MiB 之間波動。

純 OS 對照使用相同副本和相同流量，關閉配置計數與 heap snapshot，每十秒由 driver 讀取 `/proc`。另用只提供測試主線身分與 PID 的 preload 各重複一次。30 分鐘組每版各完成 90 次啟動與結束、90 筆帳本 action、361 次 hook、15 次帳本查詢、6 次關閉清單。

| OS 量測方式 | 分鐘 | 每版點數 | 1.59.52 末 5 分 RSS / PSS（MiB）| 1.59.53 末 5 分 RSS / PSS（MiB）| 末 5 分 RSS 斜率 1.59.52 / 1.59.53（MiB/min）| 全程 RSS 第 95 百分位 1.59.52 / 1.59.53（MiB）|
|---|---:|---:|---:|---:|---:|---:|
| 回放工具 | 15 | 91 | 175.1 / 129.5 | 146.7 / 99.9 | +3.59 / -0.34 | 177.0 / 147.9 |
| 只有測試主線身分的 preload | 15 | 91 | 171.0 / 125.6 | 145.0 / 98.3 | +2.97 / +0.05 | 174.4 / 145.6 |
| 回放工具 | 30 | 181 | 152.2 / 106.7 | 149.4 / 104.0 | +4.09 / -0.17 | 181.6 / 150.4 |
| 只有測試主線身分的 preload | 30 | 181 | 152.3 / 106.8 | 147.7 / 101.5 | -3.14 / -0.15 | 179.3 / 148.6 |

回放工具的 30 分鐘組，第 16–20、21–25、26–30 分鐘三個窗的 RSS 中位數在 1.59.52 為 165.2、151.7、152.2 MiB，在 1.59.53 為 146.6、148.5、149.4 MiB。獨立的 15 分鐘重測中，新版最後五分鐘頭尾各六點的中位數是 145.1 與 145.0 MiB。

## 回放與歸因

- 三個 checkout 分別是 `22af278`（1.59.46）、`657b03b`（1.59.52）與 `ea1122e`（1.59.53）。`2470a0b` 加入同一工具的純 OS 與可選時長量測。每個 daemon 都從同一來源的獨立副本啟動，原始 state 有 5,419 條 lane、7,073 個 thread。三份 journal 各有 30,124 筆 lifecycle、58,961 筆 ledger 和 25,640 筆 routing。
- 使用 Bun 1.4.2、真實 `server.ts`、`startTgDaemon`、Bot API mock 與只輸出成功結果的假 lane binary。只提供 .lanes 副本，外部的歷史 transcript 與 .telegram-state 由 fixture 使用新的目錄。所有請求都在 127.0.0.1。主線先註冊，其後每 20 秒收一次 mesh 郵件提醒。每輪含 4 個主線 hook、一筆本機帳本回報。每兩分鐘查近一天的 action，每五分鐘查 closed lanes。
- 每個版本各跑 900 秒。逐列核對新增的 45 筆 wake-mail route、45 次 spawn、45 次 exit 和 45 筆 ledger action。主線 hook 共 181 次，帳本查詢 8 次，關閉清單 3 次。回報使用本機記錄端點，沒有寄送訊息。只作讀取的初步回放沒有產生 action，本表採用有寫入且驗證過的新回放。
- 在註冊主線及 MCP client 後開始取樣。driver 每 10 秒讀 daemon PID 的 `/proc/status` 與 `smaps_rollup`，並送 SIGUSR2 讓測試 preload 取 `bun:jsc.heapStats()`。第 120 和 720 秒各請求一份 heap snapshot，只留下類別計數和 self size。堆積快照本身也會配置記憶體，三個版本在相同時刻量測。[回放程式](../test-fixtures/mem-history-replay.ts) · [量測 preload](../test-fixtures/mem-history-profile.ts)

### 呼叫路徑

每格是呼叫次數 / MiB。讀檔按 `readFileSync` 回傳的 UTF-8 位元組計，解析按 `JSON.parse` 輸入計，序列化只計回傳至少 16,384 個字元的大字串。各列有重疊，例如同一批資料先讀檔再解析。以下數字描述整段回放的資料量。

| daemon 內的路徑 | 1.59.46 | 1.59.52 | 1.59.53 |
|---|---:|---:|---:|
| 全部同步整檔讀取 | 727 / 386.22 | 790 / 438.88 | 779 / 20.92 |
| 全部 JSON.parse 輸入 | 477,650 / 380.98 | 627,118 / 479.07 | 14,483 / 19.73 |
| writeJsonAtomic → 完整 state，大字串輸出 | 227 / 3,301.99 | 227 / 3,301.99 | 0 / 0.00 |
| floodTick → saveState，大字串輸出 | 90 / 1,309.16 | 90 / 1,309.16 | 0 / 0.00 |
| startRun → saveState，大字串輸出 | 45 / 654.58 | 45 / 654.58 | 0 / 0.00 |
| onExit → saveState，大字串輸出 | 45 / 654.58 | 45 / 654.58 | 0 / 0.00 |
| HTTP 帳本回報 → saveState，大字串輸出 | 45 / 654.58 | 45 / 654.58 | 0 / 0.00 |
| ledgerQueryTool 整份 ledger 讀取 | 8 / 365.41 | 8 / 365.41 | 0 / 0.00 |
| queryLedgerBase → parseLedgerLine | 471,864 / 364.96 | 471,864 / 364.96 | 0 / 0.00 |
| listLanes → closedAt 整份 lanes 讀取 | 0 / 0.00 | 3 / 52.55 | 0 / 0.00 |
| listLanes → closedAt 解析 | 0 / 0.00 | 90,468 / 52.46 | 0 / 0.00 |
| WatchWork 首讀 → parseLedgerLine | 0 / 0.00 | 59,006 / 45.63 | 0 / 0.00 |
| loadState → readJson 讀取 state | 1 / 14.55 | 1 / 14.55 | 1 / 14.55 |
| 索引新增 ledger 列 → parseLedgerLine | 0 / 0.00 | 0 / 0.00 | 45 / 0.01 |
| 開機歸檔時還原單筆 lane / thread | 0 / 0.00 | 0 / 0.00 | 6,494 / 3.11 |
| WatchWork 從索引解碼承諾欄位 | 0 / 0.00 | 0 / 0.00 | 1,798 / 0.51 |
| startRun 讀取 mail lane system prompt | 45 / 1.96 | 45 / 1.96 | 45 / 1.96 |
| startRun 讀取 boundary.md | 45 / 1.41 | 45 / 1.41 | 45 / 1.41 |

新版仍會在需要持久化時原子更新 `state.json`。未動過的記錄可從啟動時建立的私有、已 unlink 暫存檔逐段複製，單筆被操作後則保留正常可變的物件。這讓大量重複寫出的資料避開 JS 堆積。暫存檔位於本機的 lanes run 目錄，建立後立即解除檔名連結，程序結束即釋放。本副本初次編碼約 9.1 MiB。初次載入舊 `state.json` 的一次整檔讀取仍列在表內。

初次為大型舊 journal 建索引的 Bun 子程序單獨計量。用相同三份原件副本，`/usr/bin/time -v` 測得 61.7 MiB 最大 RSS、1.37 秒，完成後退出。daemon 端的 parser 計數不含該子程序。新建或重建索引會依序讀完來源，每次以 64 KiB 前進並逐列投影，後續只追蹤新增的位元組。JSONL 列是完整解析的最小單位，單一超長列的暫存空間仍隨該列大小增加。這份副本三個 journal 的最大列分別為 8,815、9,127 和 955 bytes。可重建的 journal 索引在本副本約 55.1 MiB，archive JSONL 約 3.1 MiB。

為了捕捉兩個十秒取樣點之間的尖峰，另在沒有配置計數 preload 的 daemon 上連做三次「最近一天的 action」查詢。每次間隔四秒，呼叫期間每 25 ms 讀一次 RSS。1.59.52 三次峰值為 286.3、288.3、292.0 MiB，比呼叫前高 162.5、157.9、157.2 MiB。1.59.53 三次峰值為 134.3、132.8、130.8 MiB，比呼叫前高 5.4、0.7、0.8 MiB。三次往返分別耗時 335 / 272 / 286 ms 和 114 / 100 / 101 ms。

### Heap snapshot 差分

每格是第 2 分鐘物件數 → 第 12 分鐘物件數（增減）/ self size 增減 KiB。snapshot 能看見仍存活的物件。同一期間已被回收的暫存資料量可由上表追查。三版共 285 個物件類別。CSV 列出每一類的起迄數量與位元組。277 個名稱也出現在只餵合成事件的對照程序，其餘 8 類使用跨版一致的匿名編號。[Heap snapshot 差分 CSV](mem-history-heap.csv)

| JSC 類別 | 1.59.46 | 1.59.52 | 1.59.53 |
|---|---:|---:|---:|
| total | 372,221 → 373,285 (+1,064) / +1,610 | 376,644 → 377,319 (+675) / +1,481 | 237,370 → 238,076 (+706) / +2,639 |
| Object | 55,955 → 56,195 (+240) / +13 | 56,118 → 56,187 (+69) / +2 | 25,820 → 26,030 (+210) / +11 |
| string | 172,094 → 172,507 (+413) / +17 | 173,164 → 173,599 (+435) / +17 | 74,089 → 74,533 (+444) / -79 |
| Array | 15,551 → 15,585 (+34) / +1 | 15,584 → 15,616 (+32) / +0 | 4,855 → 4,870 (+15) / +0 |
| FunctionCodeBlock | 938 → 1,019 (+81) / +1,570 | 1,094 → 1,214 (+120) / +1,470 | 1,046 → 1,275 (+229) / +2,836 |
| Structure | 11,339 → 11,378 (+39) / +4 | 11,950 → 11,923 (-27) / -3 | 12,107 → 11,986 (-121) / -13 |

第 12 分鐘，1.59.52 有 377,319 個存活物件，1.59.53 有 238,076 個，少 139,243 個（36.9%）。其中字串由 173,599 降至 74,533 個。1.59.52 兩次快照間，物件 self size 共增加 1.45 MiB，其中 `FunctionCodeBlock` 增加 1.44 MiB。1.59.53 共增加 2.58 MiB，其中 `FunctionCodeBlock` 增加 2.77 MiB，其他類別合計下降。這些數字可分辨編譯後程式碼暖機與歷史記錄常駐的成本。

## 修正與讀取路徑

### Journal

- `appendJsonl` 為 lifecycle、ledger、routing 在啟動和寫入前檢查大小。`LANES_JOURNAL_MAX_BYTES` 預設 8,388,608。舊檔先改名為 `name.YYYYMMDD.jsonl`（UTC），同日後續用 `name.1.YYYYMMDD.jsonl` 等。既有的超大段原樣保留，所有舊段永久留在磁碟。索引依列內事件時間查詢，跨日和舊檔匯入都不依賴輪替當天的日期。
- `LaneHistory` 將來源 inode、已完成列的位元組位置和索引更新置於同一 SQLite 交易。輪替、重啟、殘缺的尾列與更換來源檔都可恢復。JSONL 是權威記錄。索引保存查詢用欄位與 settle 關係，分別索引 kind/時間、lane、event、handoff 與訊息編號。
- `lastRunFresh` 查最近 exit 的 fresh tokens，`handBackBlock` 查該 event 和 lane 的動作，`listLanes/closedAt` 找缺少關閉時間的舊記錄，`openedBy` 找第一筆開線 route。`ledgerQueryTool`、`queryLedgerBase` 與 `queryLedger` 使用同一個跨段查詢，保留 settle、總筆數、結果順序、文字過濾與交接內容。正規表示式可能檢查所有候選索引列，回傳集合最多 30 筆。
- `WatchWork.commitments` 按 main 的承諾和完成記錄對帳。`MessageTool.handoff`、`MessageTool.local` 透過 `ledgerRows` 查舊交接與升級前的寄件記錄。`LaneTitles.fallback` 跨最新 routing 段共讀最多 1 MiB。`tools/wake-replay` 的 agent 探索及離線 route 回放也納入舊段。
- 日摘要與日誌沿用 M3 的路由事件記錄，`digestInfo` / `digestLine` / `activityList` 從已摺疊事件取得工作內容，lane 標籤透過 `laneLabelOf` 找回。重啟時 `Journal.load` 逐列摺疊 state journal。`readJsonlFile` 逐列讀取單次 run 的 steering 回執。
- `WatchTranscript.read` 記住 inode、掃描位置與未完整列的起點，每次向前掃描最多 16 MiB，重建途中暫回傳未知。大型單列在遇到換行後，以 64 KiB 緩衝區抽取選定欄位。模型控制的 `lastAnswerModel`、`requestSince`、`controlOutput` 與 `newestChange` 設有歷史視窗。`submittedQueue` 與 `nextMainRequest` 從按鍵之前的位元組位置開始讀取新增資料。

### 1.59.55 的 take 升級

`LANES_DIR/journal-index.v2.sqlite` 同時索引帳本位置與歷史 Call 持有人。`state.jsonl` 仍留在 `TELEGRAM_STATE_DIR/lanes/`。若兩個目錄分開設定，開機和重送都使用同一個工作區索引。

- 從 1.59.53 或舊 take 分支升級時，保留原來的 `journal-index.sqlite`，從原始日誌分段建立 v2 索引。1.59.54 正式版已有的 v2 帳本位置和游標直接沿用。Telegram 與 inbox 同時開機時，任一方都能在單一交易中建好全部資料表。查詢批次摘要時會套用更正，精確符合 `refs.summary_item` 的原件優先於一般提及。
- 舊 take 的 `state.jsonl.peer.sqlite` 保留原樣。新版在開機逐列還原狀態時，從原始 `state.jsonl` 建立 `peer_change` 與 `peer_cursor`。重送依提交時間篩選，依檔案順序還原當時的持有人和引用。若開機未建索引，第一次重送會分塊補建。
- 若 SQLite 在開機途中寫入失敗，狀態還原從已套用的最後一列繼續。重送仍需核對證據，遇到損壞或未完的日誌列會保留待送結果。請保留原始日誌和分段，離線回退的步驟見下方 [Rollback](#rollback)。

### Lane 與 thread

`LANES_ARCHIVE_DAYS` 預設 7，允許 0 和非負小數。開機恢復 run 與 steering 後、以及每小時會檢查一次。已結束的 idle 或 closed lane 先寫入 append-only `lanes-archive.jsonl` 並 fsync，再由原子 state 快照移除。執行中、有排隊工作、steering、curator 寫入權或未完成 topic 關閉的 lane 留在活躍表。共享 thread、仍屬 main、近期有活動或仍待同步的 thread 同樣保有其狀態。可隨時從 JSONL 重建 archive offset 索引。重複歸檔取最新完整記錄，尚在 state 的資料優先。

本次回放歸檔 2,444 條 lane 與 1,917 個專屬 thread，結束時 state 有 2,975 條 lane、5,157 個 thread。舊 `state.json` 是 15,252,586 bytes，新版結束時是 8,059,141 bytes。差異同時包含移出資料及省去縮排。thread 的 key、sent 狀態、session、transcript 路徑、topic、anchor 與已讀記憶跟著本體保存。單次歸檔達 512 條時，daemon 回到事件迴圈後執行一次完整 GC，使該批物件可回收。被直接指派的 lane 或 thread 才恢復為可變物件。下表列出變更過的 state 讀取者。

| 用途 | 涉及的讀取者 |
|---|---|
| 找 thread、key 與 owner | `ensureThread`, `threadByKey`, `threadOwner`, `resolveThread`（含 quoted/topic lookup）, `laneOfRun`, `tkeyOwner`, `noteKeyMissing`, `bindThread`, `threadKeyKind`, `releaseScheduleThread`, `threadHandshake`, `threadConflict`, `mailReplyKey`, `threadOwnerFor`, `threadNotYours`, `noteInbound`, `peerThread`, `tokensPerEvent`, `threadRefused`, `convOwnerOf`, `ownTag` |
| 路由、承諾與寄件 | `tapRoute`, `routeResolvedEvent`, `mailRotateWhy`, `retireMailLane`, `mailLane`, `rotateMailLanesAtBoot`, `dueWake`, `dueWakeText`, `mailDecision`, `itemEventId`, `stopThread`, `toThreadOwner`, `applyRule`, `alertRepeat`, `incidentMerge`, `recordInbound`, `recordRoute`, `ownerOf`, `interimToPeer`, `dueTick`, `promiseCheck` |
| 恢復、排隊與 run | `lanesInit`, `loadState`, `saveState`, `runningLanes`, `syncSteer`, `armSteerTimer`, `restoreRuns`, `enqueue`, `coalesce`, `dropQueued`, `drainStoppedThread`, `followupTick`, `sessionBusy`, `startRun`, `curatorEnd`, `limitLines` 和測試入口 `__putQueue` |
| 工具、清單、topic、記憶 | `handoverBrief`, `callLaneTool`, `callMainTool`, `listLanes`, `findLane`, `laneRow`, `lanesCommand`, `topicLine`, `writeAnchor`（含歸檔中的開放 anchor 碰撞）, `laneLabelOf`, `retitleThreads`, `refreshDmTitles`, `handleLanesHttp`。完整 `/lanes/status` 逐筆輸出，同時保留回應的背壓和舊的 lanes/threads 格式。 |
| 子程序畫面與 guard | `daemonChildren` 的 tg/inbox 路徑會加入短歸檔期內仍在畫面時間窗的 lane，若同一 id 有兩份資料，以目前 state 為準。執行中的 lane 本體在啟動前已回到 state，lane guard 仍可讀取原 anchor 和記憶權限。 |

`laneById/threadById` 供會改變狀態的呼叫者使用。`laneSummary/threadMetadata`、`laneSummaries/threadSummaries` 與 topic 索引提供被動投影。直接讀取活躍表的其餘位置是新建 lane、有效 run token、當前運行／排隊／收尾或啟動時重建與同步的迴圈。`rebuildKeyIndex` 重建活躍 thread 的 key，`threadByKey` 可依歸檔索引補查。`LANES_WAKE_DECIDE` 開啟 Onsen spool 時，`syncThreads` 在存檔時遍歷活躍 thread，包含尚欠同步的更新。本次 daemon 回放關閉 Onsen，RSS 數字適用於表列的本機流量。已歸檔的主體不參加每次儲存的序列化。

## 驗證與重跑

Bun 全套測試均使用 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔> bun test --no-env-file`。Linux 測試程序只可連 127.0.0.1，檔案存取限制同樣適用於測試臨時建立的憑證路徑。

| 測試 | 總數 | 檔案數 | 通過 | 跳過 | 失敗 | 秒 |
|---|---:|---:|---:|---:|---:|---:|
| 1.59.52 全套 | 2587 | 291 | 2513 | 11 | 63 | 1022.72 |
| 1.59.53 全套 | 2593 | 294 | 2519 | 11 | 63 | 1031.03 |
| 1.59.53 可執行的 276 個測試檔 | 2485 | 276 | 2474 | 11 | 0 | 995.47 |

63 個失敗的測試名稱及所在檔案與 1.59.52 完全相同。測試準備要開啟的檔名分別為 `auth.json`（44）、`mesh-credential`（13）、`.env`（3）、`.secrets`（2）與 `*.credential`（1）。可執行組排除了這 18 個測試檔，因此同檔內原本可執行的案例只計在全套。另有 11 個測試自行跳過，涉及 macOS / launchd、實驗機時鐘 shim、Chiron 的標註畫面與外部檢核資料。

七個相關測試檔共 67 項全部通過。把輪替門檻調低到 256 bytes，13 個帳本與摘要測試也全部通過。sandwich-master 副本逐筆比對 2,444 條歸檔 lane 與 1,917 個隨附 thread，內容全部與原始副本一致。Nestor 的獨立 15 分鐘回放同樣有 91 個取樣點、45 次啟動與結束、45 筆帳本 action。末五分鐘 RSS 中位數 141.7 MiB。該副本 1,121 條歸檔 lane 與 721 個 thread 也全部一致。兩份副本各有兩個 SQLite 索引，四個均通過完整性檢查。兩者分別有 1,889 和 703 組歸檔 thread key 與 sent 狀態，逐組比對原始資料皆相同。這批實際歸檔的 lane 沒有已設定的 topic 或 anchor，回復 topic、anchor 和 chat_seen 的行為由具備這些欄位的合成工作線驗證。

另以本機 TypeScript 5.6.3 `--strict --noEmit` 比對 `lanes`、`children-daemon`、`watch-work`、`model-transcript`、`tools/wake-replay` 五個入口及其相依檔。1.59.52 有 30 項診斷，新版有 29 項，按檔名、錯誤碼與訊息比對，29 項均已存在於舊版。兩個回放與量測 fixture 單獨檢查為 0 項。

五個 fs 讀取迴歸使用三份各超過 2 MiB 的合成 journal，把要找的記錄放在最前面，再以 64 KiB 的輪替設定讓它們在開機時全數進入舊段。索引暖機後，`lastRunFresh`、`handBackBlock`、`openedBy`、`listLanes` 和 `ledgerQueryTool` 每次實際讀取原始 JSONL 均為 **0 bytes**，每個呼叫的測試上限為 65,536 bytes。SQLite 仍可能讀自己的索引頁。另以真實資料的 8 組查詢，比對 1.59.52 的完整帳本與 1.59.53 的已輪替帳本，8 組回應均逐位元組相同。還驗證了同日多次輪替、跨日、重啟重建、截斷檔、跨段比對、按 thread 路由後實際 spawn/exit、hourly 歸檔、被動 status 和巢狀 state 修改。

A 部分完成三個版本的實機 daemon 回放、曲線與配置歸因。B 部分完成歷史查詢、歸檔與輪替，Linux 的實際改善列於上表。全套測試指令已跑完，憑證相關案例的綠燈仍待能開啟合成測試憑證的環境確認。分支由 runner 推送，這次交接沒有部署。

Linux runner 可用下列指令重做單一版本。第一個參數是選定版本的 telegram-http 目錄（含已安裝的相依套件），第二個是唯讀副本，第三個指定全新的私有目錄。重跑另外兩版各用一個新目錄。機密路徑與 symlink 在複製時排除。原始資料與量測留在私有目錄，交接檔只含統計。

```sh
bun --no-env-file plugins/telegram-http/test-fixtures/mem-history-replay.ts \
  "$checkout/plugins/telegram-http" "$private_copy" "$new_private_run_dir" sandwich-master
```

命令尾端加 `--os-only` 可只取 `/proc` 數據，再加 `--minutes=30` 可把相同流量延長到半小時。

部署與 Mac 驗收由負責人決定。回放結果可作為分階段上版的對照，Mac 端仍需要同一 daemon 的 physical footprint、swap、流量與重啟前後時間窗，才能核對這次修正對整機的影響。輪替永久保存 journal，正式機的磁碟預算與容量告警門檻由負責人決定。

## Rollback

換版前，先停止這個工作區的 Telegram daemon、收件匣 daemon 和其他會寫索引的程序，確認服務管理器不會自動把它們拉起來。

### 回到 1.59.53

**從 1.59.56 直接換回 1.59.55、1.59.54 或 1.59.53 並重啟。** 1.59.55 沿用同一份帳本與 Call 索引。 1.59.54 繼續使用 v2 帳本位置並略過 take 增加的表。 保留歸檔、日誌分段和兩版索引，無需執行還原工具或刪除檔案。1.59.54 從 JSONL 建立自己的 `journal-index.v2.sqlite`，保留 1.59.53 的 `journal-index.sqlite`。1.59.53 會從上次的游標讀取新增的紀錄，缺少舊索引時會從日誌重建。再次升級時，1.59.54 也會補讀期間新增的紀錄。

### 回到 1.59.52

這一版只讀取 `state.json` 和現用的日誌。停機後，在 **1.59.54** 的 `plugins/telegram-http` 目錄執行下列指令。請把 `LANES_DIR` 設為車道資料夾，`TELEGRAM_STATE_DIR` 設為該機器人實際使用、存放 `bot.pid` 和 `bot.lock` 的目錄。兩個目錄都必須明確指定。請預留可容納完整 state、合併後日誌及原檔備份的空間。

```sh
bun --no-env-file tools/lanes-unarchive.ts "$LANES_DIR" "$TELEGRAM_STATE_DIR"
```

- 工具會在開始及換檔前檢查 PID、`bot.lock` 及狀態目錄內記錄的連接埠（`port`、`bot.port`、`http.port`、`http-port`）。若程序仍在執行、本機連接埠仍在監聽或檢查發生錯誤，工具會停止。
- 正常關機可能會移除 `bot.pid`。找不到它時工具預設拒絕還原。請先確認目錄無誤、所有相關程序都已停止，再於指令末尾加上 `--no-daemon-check`。這個選項只允許缺少 PID 檔，仍會拒絕已知的活程序或監聽中的連接埠。
- 目前 state 裡的資料優先。工具按 ID 分別取最後一次歸檔的車道和 thread，補回 sent 及 key，按 UTC 日期、同日段號、現用檔的順序合併三份日誌。舊的 state、歸檔、日誌分段、被取代的現用檔及索引都留在車道目錄下的 `lanes-unarchive-backup-*`。
- `lanes-archive.jsonl` 最後一列若缺換行且 JSON 不完整，工具會警告並略過該列，備份仍含原始位元組。已換行的列若無法解析，工具會報錯並保留現況。
- 合併完成後才啟動舊版。若中途停止，維持停機，再執行同一條指令。工具會接續 `.lanes-unarchive.pending` 裡已準備好的檔案。已完成的工作區再跑一次不會加倍寫入日誌。若工具回報原始資料損壞，先保留原檔並檢查錯誤所指的位置。

### 跨版本驗證

將 `LANES_15955_DIR`、`LANES_15954_DIR`、`LANES_15953_DIR` 與 `LANES_15952_DIR` 分別指向 `2ab1b70`、`f74fc85`、`a8875aa` 和 `657b03b` 的 telegram-http 目錄（含相依套件），執行 `bun test --no-env-file lanes-history.test.ts lanes-unarchive.test.ts`。第一組分別從 1.59.55、1.59.54 與 1.59.53 升級到 1.59.56，追加一筆帳本並建好 Call 索引，直接換回各自舊版查詢兩筆帳本，再次升級後比對結果和原持有人。第二組用 1.59.53 歸檔和輪替、連跑兩次還原工具，再用 1.59.52 啟動，核對 topic、開線來源、thread、帳本及 watch 承諾。

## Onsen replay

1.59.54 每次儲存會讀取 thread 摘要，對照已同步的 owner。只要 thread 或 sent 被修改、刪除或已取出供修改，下一次儲存就會重新比對。檢查 owner 時先看活躍車道，歸檔車道的狀態只查一次，重新歸檔時清空快取。暫存檔讀取失敗時，從上次成功的 `state.json` 取回仍由位移表示的列，保留本次變更，再完整寫檔。

兩個可重建索引都採用 WAL、5 秒 busy timeout 和 `synchronous=NORMAL`。SQLite 回報檔案損壞且沒有 WAL、SHM 或回滾日誌時，保留 `.bad-*` 原檔再重建。一般 SQL 錯誤或鎖定衝突會保留索引原位。歷史帳本按索引位置從日誌讀回選中的列，全文或正規表示式搜尋仍可能讀取所有候選列。合成大檔測試中，`handBackBlock` 和 `ledgerQueryTool` 各讀了 127 bytes，其餘三個查詢為 0。每次上限仍為 65,536 bytes。

1.59.53 與 1.59.54 用相同的 sandwich-master 原始副本、Bun 1.4.2 及同版測試工具。重跑時在前面的回放指令加上 `LANES_WAKE_DECIDE='*'`，並讓兩個 checkout 都使用 1.59.54 的 `mem-history-replay.ts`、`mem-history-profile.ts` 和 `tg-daemon.ts`。第一筆本機回報模擬新信，確認真的寫入一個 thread 事件。沒有連線到正式 Onsen、Telegram 或模型。

每次跑 15 分鐘，每 10 秒取樣一次，共 91 點。四次都核對了 45 筆路由、45 次啟動和退出、45 筆新帳本 action、181 次 hook、8 次帳本查詢、3 次 closed 清單及 1 筆 thread 事件。只回報回信的試跑沒有 thread 事件，未採用。以下單位為 MiB，中位數取最後 5 分鐘的 30 點，峰值取全程 91 點。

| Linux 量測 | 版本 | RSS 中位數 | PSS 中位數 | RSS 峰值 | swap 峰值 |
|---|---|---:|---:|---:|---:|
| 純 OS | 1.59.53 | 147.83 | 101.50 | 152.07 | 0 |
| 純 OS | 1.59.54 | 143.06 | 96.66 | 144.48 | 0 |
| 加入 heap 量測 | 1.59.53 | 161.09 | 114.77 | 190.45 | 0 |
| 加入 heap 量測 | 1.59.54 | 151.84 | 105.41 | 154.00 | 0 |

純 OS 兩版同期跑，均歸檔 2,472 條車道與 1,939 條 thread。另兩次在第 2、12 分鐘取 heap snapshot，較早啟動的舊版少兩條車道及兩條 thread 達 7 天門檻。第 12 分鐘的物件數從 288,360 降至 243,815。量測與其他本機測試有重疊，未量 macOS physical footprint 或正式主機的 swap。

### 寫入與磁碟

- 三組獨立的啟動及存檔測試使用空的遠端 thread 清單。第一次同步讀取的暫存列從 9,772 降至 1。隨後 30 次變更 topic 名稱，11 條已歸檔 owner 的查詢合計從 330 降至 0。三次的存檔中位數各為 37.1 / 36.3 / 36.1 ms 與 29.5 / 26.1 / 30.1 ms。
- 原始三份日誌共 79,046,987 bytes。先前測試原地轉換 journal index，關檔後量測從 57,745,408 降至 12,455,936 bytes。兩邊均為 58,961 列帳本和 31 個未完成承諾，SQLite 完整性檢查通過，12 組查詢與 1.59.52 全檔讀取結果逐位元組相同。為了支援直接回退，1.59.54 現在分檔建立索引，升級時須為新舊兩份索引預留空間。輪替日誌照常永久保存。
- 純 OS 兩次回放結束後，journal index 分別為 57,765,888 和 12,574,720 bytes，archive index 都是 1,032,192 bytes。四個索引完整性檢查都通過。數字不含執行中的 WAL 暫存空間。
- 啟動與每小時檢查到重複歸檔時，原子換入各 ID 的最新記錄，保留一份 `lanes-archive.jsonl.bak`。在純 OS 的額外副本刻意重複寫入完整一代，從 6,544,726 回到 3,272,363 bytes，備份 6,544,726 bytes。回退後逐筆比對 2,472 條車道、1,939 條 thread、1,911 組 key 和 sent，三份日誌位元組一致。這是重複寫入測試，正常回放沒有這個額外步驟。

### 1.59.54 回歸測試

四個測試檔涵蓋回退、索引、日誌及狀態存檔。把同一組測試放到 `a8875aa`，3 項通過，新增的 16 項全數失敗。修正後 19 項全數通過，共 112 個斷言。跨版本回退使用 1.59.53 歸檔與輪替，連跑兩次回退工具，再由 1.59.52 讀取。另測了兩個程序同時讀取與啟動、交錯列舉、損壞索引重建、第一次存檔遺失快取及中斷後續跑。

- thread 與 topic 共 95 項通過。輪替門檻設為 256 bytes 時，13 項帳本與摘要測試全數通過。狀態隨機測試使用三個種子（1、77、17781），共 54,000 次操作，結果全部一致。
- Linux 全套使用空的設定檔、隔離的 HOME 與臨時檔案存取限制，執行 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV="$empty" bun test --no-env-file --preload "$guard"`。296 個檔案共 2,603 項，2,526 通過、13 跳過、64 失敗（含 1 個載入錯誤），耗時 1,010.34 秒。全套啟動後才加入的首次存檔狀態測試已在下述分組重跑。
- 18 個檔案中有 62 項因合成憑證路徑被擋而失敗，另 1 項重啟測試受前一項中斷影響，多出兩筆模擬提示。這 63 項在 `a8875aa` 以相同限制重現，檔案與測試名稱完全一致。單獨重跑重啟測試及其必要的前置測試，2 項都通過。
- 額外的載入錯誤來自 `lanes-append.test.ts` 建立空目錄也被擋。允許建立空目錄、仍禁止開啟憑證檔，該檔 6 項全數通過。排除上述 18 個檔案，其餘 278 個檔案分四組重跑，共 2,488 通過、13 跳過、0 失敗。
- TypeScript 5.6.3 對相關入口及相依檔執行 `--strict --noEmit`，兩版各有 30 項診斷，檔案、錯誤碼和訊息一致。

### 1.59.54 回退與併發複驗

- 在隔離目錄用本機 Bot API 模擬器啟動各版 `server.ts`，依序核對 `/healthz` 回報的 1.59.53、1.59.54、1.59.53。升級後追加一筆，直接回退後舊版索引同時含有新舊紀錄。停機合併日誌後再啟動 1.59.52，也通過健康檢查。
- 另用兩份獨立資料副本各跑一次升級、追加、直接回退、再升級及離線回退。1.59.54 沒有改動 1.59.53 的索引檔案。兩份副本各 10 組帳本查詢在三版間逐位元組一致。離線還原後，車道及討論串的 ID 集合與原始副本相同，三份日誌完整保留，帳本各多出測試追加的一列。
- 兩個程序同時開啟全新和已損壞的索引，各測 2,000 次。索引損壞時，用獨立的 SQLite 寫入鎖讓兩個程序依序檢查，移動前再核對檔案的裝置編號及 inode。每次只備份一份損壞檔。歸檔另外隨機寫入 5,000 次，在合併前、合併後和重建索引後共比對 2,400 次 key，結果皆相同。
- 把本次修改的四個測試檔放到 `848244d` 執行，26 項通過、17 項失敗（包含工具參數變更）。修正後 43 項全數通過，連同其他相關測試共 14 個檔案、118 項全數通過。
- Linux 全套沿用上面的空設定檔、隔離 HOME 和憑證路徑限制，並指定兩個舊版目錄。296 個檔案共 2,620 項，2,544 通過、13 跳過、63 失敗，耗時 1,016.60 秒。對照 `848244d` 重跑涉及的 18 個檔案，失敗的測試名稱完全相同。62 項因合成憑證路徑被擋而失敗，另 1 項重啟測試受前項中斷影響，與必要的前置測試單獨重跑時兩項都通過。
