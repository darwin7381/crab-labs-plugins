# tg 一次跳升約 1 GiB 的調查

追蹤的原始碼是 `3860e31b`（rel-1.59.61），以下行號均相對於該版 `plugins/telegram-http/`。驗證用工作站 Linux x64、Bun 1.3.11。只用合成檔和離線傳輸替身，沒有正式資料、當時的逐秒取樣或 macOS 的重現結果。

**能重現單次事件的量級，還無法確定 12 月 18 日兩支程式各自走了哪條路。** 三明治大師的增量是 1,033 MB，Nestor 是 94 MB。兩筆都是相隔一小時的 mimalloc 欄位差。常駐集峰值、JSC 在某一刻計入的 heap、GC 後仍有參照的物件和 macOS 的 mimalloc 欄位有不同的計量範圍與時間點。下列實驗只能驗證程式可造成哪種配置，不能把相近的數字當作當晚的因果證據。

## 可能原因排序

依觸發條件與這一小時的吻合程度排列。第 1 至 3 項可用本目錄腳本重現。

| 順序 | 需要發生的事 | 配置量與約 11 倍差距 |
| --- | --- | --- |
| 1 | 主線收到帳號類 `StopFailure`，有已綁定、無其他輸出證據的非 take 訊息，`lanes-main.ts:1850–1887,1311–1317` 呼叫 `liveness.ts:99–132` | 每筆各做一次，單筆上限是 64 MiB **輸入**。時間窗從 8 放大到 64 MiB，乘上查詢次數、UTF-8 解碼寬度、JSON 物件密度與 GC 時機。合成資料下，一筆約 350 MiB，三筆約 1 GiB。兩者即使總檔長差很少，也能差一個數量級。三次警報被略過並不代表三筆綁定。 |
| 2 | 解除後 lane 開工要主線近況，或有歷史查詢，Onsen 查詢又失敗而容許回退，`lanes.ts:6093–6124`、`onsen-client.ts:2260–2326,2348–2410` | 舊版成本取決於本機兩代 spool 總長、列數、編輯數與同時查詢次數。64 MiB 純 status 就能超過 200 MiB。僅一支有解除紀錄，兩邊的 spool 大小、開工數、歷史查詢失敗次數不明。單有 status 逾時不會叫這段。 |
| 3 | 有待送的 item report，`onsen-client.ts:980–1012,1817–1835` 會在啟動重播或 FIFO 重試前走優先路徑 | 取決於尚未確認的全部報告數和原文大小，外加沿路解碼其他列。64 MiB 的密集報告就能達數百 MiB。只有一方有大量報告時差距可能很大。`enter alert` 在 take 已啟用或確認中會跳過，降低同時大量 take 回報的可能性，仍可能有舊積存。 |
| 4 | 解除後同組有大量暫停的訊息、卡片、未完成結果或對話，`lanes-main.ts:944–1008`、`onsen-client.ts:637–658,1128–1142,1548–1599` | 取決於這一組的字數、ID、活躍的排程結果及並行工作數。暫存、合併、送出時可能同時有多份。兩邊若積壓量差很多可放大，缺少這種積壓的證據。 |
| 5 | 另有 `GET /lanes/state`、大範圍活動清單、程式重啟、state cache 複製失敗或舊回報遷移，`lanes.ts:373,10981`、`lanes-state.ts:248–254`、`lanes-state-file.ts:217–229`、`onsen-client.ts:1066,1753` | 全部折疊後的紀錄、活躍索引、單一實體狀態檔或 rejected 檔可很大。這些操作有額外條件。未見通知或解牆直接呼叫狀態匯出，僅用 354/229 MB 推不出 11 倍。 |
| 6 | 單行異常龐大、長時間沒有換行、龐大 API 回覆或大量附件，`system-alert.ts:374–434`、`onsen-client.ts:1250–1267,1666–1680,2330–2345` | 取決於最大單列、回覆大小及同時在途份數。部分裁切前會建立完整字串或字元陣列。單一上傳有 25 MB 限制，缺少超長列、多份附件或成功收到巨量回覆的跡象。 |

舊版 `usage-wall.ts:169–170,192` 在 clear alert 會建立一個 `Intl.DateTimeFormat`。依本機 repo 的[前次 Mac 量測](../../plugins/telegram-http/docs/intl-cache.md)，每次建構後留下 64 + 160 bytes 的原生配置。光靠這對配置累積 1 GiB 需要約 479 萬次，這些通知的呼叫次數無法解釋。兩個工作分支原本就包含格式器重用。

單看 keeper 輪詢、通知、正常 status / wake / call 重試、observation、同回合壓縮，都沒有找到直接把這兩份大檔整份讀入的路徑。後續若追查當晚，最有鑑別力的是主線是否真的收到失敗 hook、有幾筆符合 `outputOf` 的訊息、綁定前 15 分鐘到檔尾的位元組數，以及是否有離線歷史回退／尚未送出的 item report。單憑現有小時級數字無法還原這些量。

## 按事件追蹤原版

### 偵測及兩種通知

1. `server.ts:1490–1531` 建立 `WallReader`。`usage-wall.ts:16–23,75–145` 預設快取 5 秒，可由輪詢或其他讀者觸發。先檢查停用開關和 `OFF`。優先讀 tmux key 對應的整個 JSON，未命中才列目錄並逐一解析候選 JSON，跳過隱藏與 `.held-`。只保留最佳符合者及上次狀態。`updated_at` 與現在相差須小於 180 秒，transcript 只比對目錄名稱。記憶體和目錄筆數、最大狀態檔相關。
2. `WallReader.state` 在旗標、有效 episode 或清除時間變化時同步呼叫 `onWallChange`。第一次入牆會寫 `any new item is a probe` 後返回。這裡沒有移動全部佇列，也沒讀 journal、transcript 內容或 spool。
3. `server.ts:3378–3412` 用既有的 system-alert watcher。`system-alert.ts:51–52,365–368` 每 5 秒讓 `WallAlerts.tick` 檢查狀態。`usage-wall.ts:180–192,209–267` 在首次需要時整讀 `usage-wall-alerts.json`，每次要記錄 enter 或 clear 時遍歷 episode、清除超過 14 天的紀錄、整份序列化並原子替換。enter 每 episode 一次，clear 依 `cleared_at` 去重。enter 取錯誤文字前 500 字，另附 `lanes.ts:5076` 活躍 queued / offered 非 digest 的數目。`server.ts:1505–1516` 協調主線通知去重。實際送達走 connector owner 或 Telegram 收件人流程。這份小型通知紀錄與 lane 狀態分開。
4. `system-alert.ts:58–66,263–266,374–434` 另處理 OTLP 與 JSONL。後者每 20 秒看註冊主線檔。切檔時小於 256 KiB 從頭看，較大從 EOF 開始，截短才重設。單次讀至多 4 MiB，接上未完行、分行取錯誤和時間，有啟動前 120 秒的時間篩選。牆已涵蓋的錯誤記錄前 80 字後丟棄，不在解除時重放。若等 keeper 更新，才暫存 alert、來源和時間，最多等約 60 秒再由輪詢處理。未完行的累積長度沒有同樣的 4 MiB 上限。

### 主線被拒與等候

1. 另一個入口是 `lanes-hooks/main-hook.py:120,149,212–219`。hook 送 session、PID、prompt、路徑、錯誤種類及最多 300 字的原因給 `/lanes/main-event`。`lanes.ts:10969–10973,1298–1301` 讓狀態觀察者先看到事件，再交給主線。`lanes-main.ts:1638–1702` 檢查 process／session／subagent，更新檔案位置標記。單有 keeper 的入牆紀錄無法證明這個 hook 已送達。
2. `lanes-main.ts:1850–1865,484–487` 處理帳號類失敗。更新回合、清工具狀態，按 gen 與 prompt 選出尚未結束的 offered / bound 訊息，處理已有定向回覆的群組。含 `onsen_items` 的列走 `endClaim`，回報 `usage_limit` 或 `usage_limit_probe`。`server.ts:4893–4900` 的 blocked callback 只在未開啟 take 時寫 blocked 回報。這支路跳過下一步。非帳號類失敗另走 `failTurn`，結束 gen 或換 session 也可能要求相同的輸出判定。
3. 其他訊息限 `bound` 且非 digest 才呼叫 `outputOf`。`lanes-main.ts:1311–1317` 先接受先前的最終 Stop，或同 gen、prompt、時間符合的 hook 證據。剩下的需同時有路徑與可解析的 `bound_at`（缺時用 `ts`）。只有這些才呼叫 `genuineAssistantAfterFile`。
4. `liveness.ts:99–132` 從檔尾依次試 64 KiB、1 MiB、8 MiB、64 MiB。每輪都配置整個 Buffer、解碼、`split`、逐行 `JSON.parse`，先留下所有帶有效時間的完整物件，再判斷首個時間是否早到綁定前 15 分鐘或碰到檔首。未涵蓋才加大，超過最大窗回傳未知。覆蓋後用 response ID 集合排除綁定前已開始的回答，找第一筆真正的新 assistant 回答。重複掃描會同時留下工具結果、字串和剛解析的物件等待回收。稀疏中文字也能使一大段解碼字串採雙位元組表示。
5. `lanes-main.ts:1865–1887` 將有輸出的工作保留為中斷狀態，其他寫回 queued 並記拒絕的 gen、原因、等候與未讀資訊。`lanes.ts:442–456,2948–2972` 依涉及的卡片撤銷已告知標記。主線進入 walled，首次通知的原因裁至 200 字。訊息仍存原有 journal，沒有另外組一份所有歷史。
6. `lanes-state.ts:57–111,122–148,178–201` 的 `load` 是啟動時分段折疊 `lanes/state.jsonl`，以 16 MiB 為整理批次。活躍列在 Map，已完成列用 `CompletedRows` 的 SQLite 索引。寫入是附加單一變更、更新列和通知觀察者。`pending` 建活躍列的參照陣列再過濾排序，`scan/rows` 也可選取歷史。`GET /lanes/state` 例外會列舉四張表的全部折疊結果、複製欄位再編成 JSON。另有明確呼叫 `ledger_query()` 才走的活動清單（`lanes.ts:10109–10115,10653–10673`），預設 24 小時，整個查詢時段的事件原文都可能組在一起。
7. `lanes-main.ts:413–451,881–944` 區分本人新訊息、同一 process 已拒絕的舊訊息及其他新工作。本人新訊息可立即試，已拒絕的需等新 process 或有效清除，其他新工作受最近拒絕時間、約一分鐘間隔與其他交付條件限制。`lanes.ts:5094–5136,5263–5304` 的 lane 自身另有 `S.wall`、記憶體 queue、探測和退避。`lanes.ts:1104,1148` 儲存的是 `state.json`。`lanes-state-file.ts:171–229` 平時直接複製未變更區段，分項序列化，約 32 Ki 字元一批，複製失敗才回退至整份序列化。

### 解除、重試、換帳號與壓縮

1. `usage-wall.ts:164` 將 `probe_retry` 對應為重試成功。`probe_after_switch` 才是換帳號後探測。`usage-wall.ts:4–9` 指向 repo 外的 `usage_wall.py`。這版 tg 讀取 keeper 的決定，找不到在 tg 中排程換帳號的實作。`lanes.ts:5192–5214` 會檢查限額選單，`lanes-main.ts:299–310,1885` 可在被拒的 keeper probe 後要求 `server.ts:4903` 重啟 TUI。`lanes.ts:5333–5357` 另讀 `run/quota.json` 或環境變數調整 lane 名額。這三條路徑都不足以推定當晚有換帳號。
2. `server.ts:1518–1531` 只有原先 walled 轉為有效 clear 才寫 `the main's probe releases what the wall held`。舊狀態失效會帶 null 通知 lanes，沒有有效的主線 clear。之後若才收到一分鐘內的新 clear，會寫另一行並提早返回，主線可在後續讀到。`WallAlerts.tick` 獨立處理 clear alert，僅在曾記 enter 且這筆 clear 尚未告知時更新紀錄並送短訊息。
3. `lanes.ts:5283–5320` 的 `usageWallChanged` 在 take 模式排入 pump 及開閘通知。其他模式有 `S.wall` 時，新的 `ok_turn` 或 `probe_*` 解除 lane 的牆，儲存狀態、清計時器，20 ms 後喚起 pump。無佐證的解除讓 lane 先試。`lanes-main.ts:464–476` 同步重算主線可交付狀態，按秒處理 clear 時間，更新需要重試的列，再呼叫 pump。主線的 `uw_clear_used` 避免同一個 clear 無限重試。主線回合成功結束另有自己的恢復流程。
4. `lanes-main.ts:705–715,735–757,881–1040` 選一筆主件與可一起送的 queued 訊息。非 take 的延遲 Call 會用 `Promise.all` 等待逐筆狀態檢查，`onsen-client.ts:1395–1403,1434–1469` 以 3 秒總預算查詢，連不上先等，已結案則關閉。暫存量會隨同組 Call 數增加。核對版本後才組 `ids`、正文和通知。mentions 查最多 20 筆，信箱收到清單後顯示前 10 筆（`onsen-mentions.ts:15,29`、`lanes.ts:549–565`）。`lanes.ts:10590–10631` 依目前 prompt 和未見事件產生摘要，`lanes-digest.ts:155–187` 的一般事件行有 8 行預算，另外仍保留每個變動事件的 ID 與版本、固定提醒與未決提案。整組訊息的 `renderGroups` 和 `join` 仍依該組的正文總長。`lanes.ts:5395–5422` 另過濾、排序、合併 lane queue，預設最多 4 個並行名額。
5. `lanes-boundary.ts:32` 預設開啟主線近況。`lanes.ts:6007–6012,6093–6124` 在開工前按 lane 查最近 60 則，每則裁到 100 字，最後區塊約 1,500 字。預設總等候 3 秒，查詢分得 70%。`server.ts:5017` 進 `queryHistory`。若符合離線回退條件，舊版在裁切之前就已同步掃描整份 spool，計時器不能中斷同步解析。
6. `lanes-main.ts:1914–1987` 的 `compaction inside turn` 對應同一行程、同 session、回合仍開著的 `goesOn`。保留 prompt 與綁定，選取具牆紀錄的舊 gen，更新主列，重建規則、信箱、watch 內容並排程 pump。若換 session 或行程才可能另外結算中斷的工作。`watch-transcript.ts:29–100` 與 `transcript-lines.ts:36` 使用游標，每輪預設 16 MiB，`watch-verdict.ts:56–90` 看尾端 256 KiB。`background-agents.ts:100` 分 256 KiB 讀，可因換檔重播。`lanes-turn-transcript.ts:20–40` 只回看標記後增加的資料，但單列無大小上限。`onsen-status.ts:815–838` 的 transcript reader 每次至多讀 4 MiB，殘行超過 8 Mi 字元丟棄。這些旁路也要看新增量和單列長度。

## Onsen 斷線時的資料生命週期

| 類別和原版位置 | 會留什麼、何時再序列化 |
| --- | --- |
| 一般 FIFO，`onsen-client.ts:1320–1355,1479–1525,1533–1619,1717–1745,1817–1873,2086–2093` | 每筆新增時序列化一列到 `spool.jsonl`。`cursor.json` 記位移，失敗不越過該筆。只有送完且至少 4 MiB 才輪替到 `spool.1.jsonl`，所以斷線時**磁碟可持續成長**。一般 pass 單一執行，5 秒週期加合併後的 50 ms 喚起，退避由 1 秒倍增至 60 秒。一次從游標讀 1 MiB 並解析為原文加物件，沒有完整行的超長窗按不可讀處理。每次送出重新序列化當前同種類、至多 500 筆的批次。失敗後下次重讀這個窗。`service-http.ts:70–87` 和 `onsen-client.ts:1195` 的連線池汰換本身不掃 spool。 |
| status / wake，`onsen-status.ts:379–466`、`onsen-wake.ts:41,58,188–202` | status 改變即記，純活動時間變動節流，正常心跳 15 秒。快速通道另有一筆在途及一筆最新等待，失敗交給 FIFO。wake 只記這次路由，preview / sender 各 120 字、note 300、rule 80、各 ref 120。`Array.from` 會先展開完整輸入，裁切長度並非所有暫時配置的上限。 |
| calls state，`server.ts:5160–5161`、`onsen-status.ts:209–224`、`onsen-client.ts:1339,1383,1789,1982–2007` | 一般 Call 的狀態一筆一 PUT，並非整條 calls 歷史。`CallFacts` 這條路的結果文字最多 4,000 字，送出進度表預設超過 20,000 筆清 5,000，callFates 最多 2,000。另有下一列獨立的結果保存路徑。 |
| 排程結果、peer 與 outbound，`onsen-client.ts:637–658,899–966,1128–1166,1533–1599` | 啟動整讀 `scheduled-results.json`，未結案的工作存在記憶體物件中，變更時重寫，沒有看到全域筆數硬上限。依 claim / chat 建立工作與在途索引，`pendingBytes` 另把活躍項目序列化估大小。這個集合可能隨尚未結案的工作增加，不會因普通 status 重試就保存所有 status。 |
| 優先回報，`onsen-client.ts:980–1012,1820,1913–1981` | 有待確認的 `ir` 時，舊版用展開運算子把 `pendingReports()` 加到 FIFO 前面。它從 cursor 與 reportedThrough 較大者開始，一窗一窗掃到尾，保留所有報告原文及物件，才發第一筆 PUT。啟動時也會展開以便舊資料遷移。這解釋了為何「每窗 1 MiB」仍會有大尖峰。 |
| 本機歷史，`onsen-client.ts:2236–2246,2260–2326,2348–2410` | 同一成員、可在本機回答的查詢遇逾時等情況才回退。舊版整讀兩代檔、分行、把所有種類解析進陣列，再做訊息和編輯對照、排序、裁切。`findInbound` 在編輯或引用查找時也整讀分行。普通 status/batch 失敗本身不需要查歷史。 |
| observation，`server.ts:5190–5220`、`onsen-observation.ts:42,86–117,142–165` | **不進 spool**。一次一筆在途，另保留最新一筆。以排除 `reported_at` 的 JSON 作變化鍵，變化或 15 秒心跳送出，PUT 前再 JSON 編碼成 UTF-8，逾時 5 秒。舊的逾時內容不會排隊重送。HTTP 400 才會按錯誤去重寫 `screen-exceptions.jsonl`，去重集合上限 100 筆。回應可要求的 peek 另走回覆。 |

`screen-status.ts:484–487,586,700–791` 組的是當下狀態、時間、session、工具、阻塞與工作摘要，能力協商可增減欄位，take 時還可能有持有的 item ID。`watch-work.ts:31–107` 會讀 `focus.md`（前兩行，裁至 300 字）、未結任務（最多 3 個進行中標題）、ledger 索引中的未結承諾（列出 5 個，判斷用的期限則全留），並用 transcript 游標取壓縮次數等資訊。`lanes.ts:1581–1597` 與 `onsen-queue.ts:31–59` 會整理排序活躍列，對外最多 5 筆、每筆 preview 80 字。`onsen-agent-rows.ts:57,75–103` 至多 20 筆背景明細，what 120 字，完成後 result 最多 300 字。**可能有子工作 transcript 的短片段**，見 `children-transcript.ts:71` 的 `last_text`，沒有整份主對話。合成最小範例 674 bytes，加上 20 筆合成中文明細為 31,465 bytes。這是序列化樣本，實際欄位與 ID 數量會變，不是協定大小上限。

## 在 Mac Air 重現

在含有本次改動及 `3860e31b` Git 物件的本機 checkout 執行。沿用已安裝的 `plugins/telegram-http/node_modules`，不會安裝套件。舊版單一子行程可能超過 1 GiB RSS，請在有餘裕的測試機上跑。

```sh
cd ~/codex-dev/intl-cache
sh briefs/heap-spike-repro/run.sh > /tmp/heap-release.jsonl
sh briefs/heap-spike-repro/run.sh --current > /tmp/heap-fixed.jsonl
```

`run.sh` 預設用 `~/.bun-versions/1.3.11/bun`，可用 `BUN` 指定另一個絕對路徑。無參數用 `git archive` 把舊版 TypeScript 匯出到獨立暫存目錄，`--current` 讀當前工作樹。每個案例另起一個 Bun，清空繼承環境、給暫存 HOME、`TMPDIR=/tmp`、`CRAB_LABS_PLUGINS_ENV=/dev/null`、`--no-env-file --no-install`。腳本只產生合成資料，提供假的 fetch 與交付函式，不啟動 daemon，不需要連網。

第一行是成本量測，後面每行一例。`wall` 的三個參數依序為近似檔長 MiB、最近寫入的 MiB、需回查的已綁定訊息數。較舊的行時間在一小時前，近期的行在綁定時，每行約 4 KiB 工具結果中混有一個中文字。腳本呼叫實際 `createMain`、`Journal` 和失敗 hook，核對回查數與重新排隊數。`compact` 走同回合 SessionStart，驗證原綁定仍在。外部 watch、信箱與傳送服務沒有接入。`reports` 以大量重複的合成報告壓測優先路徑，沒有假設正式機有這種分布。

`before`、`after`、`gc` 欄位為執行前、回傳後及讓出事件迴圈再要求 GC 後的計數。`rss/heapUsed/external` 取自 `process.memoryUsage()`，`heapSize/extraMemorySize/objectCount` 取自 `bun:jsc.heapStats()`，`peakRSS` 取自 `bun:jsc.memoryUsage().peak`。強制 GC 只在離線腳本內。`ms` 不含取樣及建檔。峰值為行程歷來高點，對照時也應查看 `before.peakRSS`，若建檔已創高，不能把它全歸於事件。

### 工作站結果

表中單位是 MiB，以 `(after.peakRSS - before.rss) / 1048576` 計算，每格取 3 個獨立行程的中位數。此組測量的事件前高點與基準 RSS 最多相差 1.01 MiB。0.0 表示在這個精度下沒有新的可見峰值。

| 合成事件 | `3860e31b` | `heap-spike` |
| --- | ---: | ---: |
| wall 135 / 6 / 1 | 45.0 | 21.0 |
| wall 135 / 6 / 2 | 46.3 | 33.0 |
| wall 210 / 6 / 1 | 45.0 | 20.0 |
| wall 135 / 10 / 1 | 351.8 | 36.0 |
| wall 210 / 10 / 0 | 0.0 | 0.0 |
| wall 210 / 10 / 1 | 352.3 | 36.0 |
| wall 210 / 10 / 3 | 1,026.6 | 39.1 |
| compact 210 / 10 / 3 | 0.0 | 0.0 |
| fifo，64 MiB status，第一次送出就逾時 | 9.1 | 9.1 |
| history，同一份 status，離線查最近 5 則 | 238.5 | 63.9 |
| reports，64 MiB item report，第一次送出就逾時 | 326.1 | 15.1 |

- 兩組單筆回查只改總檔長，結果相近。把近期 6 MiB 換成 10 MiB，最終讀窗從 8 變成 64 MiB。三筆回查的舊版三輪為 1,019.0、1,026.6、1,037.2 MiB。發生的量級可重現，沒有從正式資料驗證 11 倍這個特定比值。
- 以第一輪三筆回查為例，原版事件後 JSC heapSize 比起點多 628.9 MiB，要求 GC 後僅多 0.1 MiB，RSS 仍多 632.2 MiB。修正後對應數字為 0.6、0.1、37.0 MiB。這組資料說明暫時配置就能把 RSS 高點推上去，無法用它判定持續洩漏。
- 64 MiB FIFO 的第一次 status 請求只有 95,011 bytes。優先回報第一次 PUT 的 body 只有 88 bytes，原版配置發生在送出前。修正版另做一次 256 MiB 的壓測，純 status 的 history 為 67.8 MiB，第一筆被擋的 reports 為 15.1 MiB。離線查詢仍需讀完整檔，這次 256 MiB 約花 569 ms。
- `state-store` 另跑一次相同矩陣，三筆回查、64 MiB history、64 MiB reports 的峰值增量依序為 37.0、66.9、15.1 MiB。

### 修正與剩餘限制

- `liveness-wall.test.ts` 先在原行為量到單一 Buffer 9,871,908 bytes，超過測試的 256 KiB。`liveness.ts` 改用 `appendedLines` 的 64 KiB 分段，普通行至多 256 KiB，超長行用 `watch-json.ts` 的 `selectRecord` 逐段取時間、ID、model 和錯誤旗標。第一筆有時間的列若已太新，就直接換下一個窗。保留 response ID 與候選時間，保留檔案順序、同 ID 晚出現的舊時間、尾行未換行和原有 64 MiB 判定上限。記憶體仍包含窗內相異 ID，I/O 仍會隨需查證的訊息數增加。投影器只取短純量，超過 64 KiB 的單一中繼欄位會給 null。
- `onsen-spool-memory.test.ts` 修前首個 PUT 被擋之前解碼 1,258 列 status，離線歷史另解析 1,000 列無關 status。現在優先回報依讀窗迭代，首個 PUT 只需 FIFO 窗與當前優先窗。若第一個 report 在很後面仍得掃到該處。用送出前的檔尾作界線，並已測試舊報告多於執行期計數、PUT 期間追加、跨窗與游標重試。啟動時舊 C2 遷移只保留完成候選，重播從磁碟再走一次。
- `findInbound`、`localHistory` 用 `fileLines` 逐行讀兩代 spool，標準格式的無關種類在 JSON 解析前略過，保留跨代編輯語意。這消除了隨無關 status 歷史成長的整份字串和物件陣列。仍須保存相關訊息與編輯才能還原查詢，單一超長 spool 列、大量相關訊息、全量狀態匯出和未結案排程結果沒有全域記憶體硬上限。

## 正式執行時怎麼記

新程式在 `heap-spike.ts`，由 `server.ts` 原有 30 秒 heartbeat 呼叫。`TG_HEAP_SPIKE_MB` 是正數 MiB，可有小數，預設及無效值回落到 150。`heapSize` 比上一拍增加**超過**門檻才在同一行加上 `heap-spike` 和一個 JSON 物件。連續超過門檻只報第一次，有一拍增量回到門檻以下或等於門檻才重新啟用。沒有新計時器、連接埠、對外傳輸、heap snapshot 或正式執行時的強制 GC。取樣失敗會標示 `heapStats=unavailable`，不影響原有心跳。

### 300 萬物件的成本與取捨

`cost.ts` 保留 3,000,000 個普通物件。獨立測量的一輪共計 3,003,514 個物件、78 種型別，暖身 3 次後量 21 次，單位 ms。這是 Linux x64 的成本，Air 上請以腳本第一行結果為準。

| 動作 | 中位數 | p95 | 最大值 |
| --- | ---: | ---: | ---: |
| `bun:jsc.heapSize()` | 0.7146 | 1.0320 | 1.0634 |
| `bun:jsc.heapStats()` | 107.1815 | 111.3747 | 112.5010 |
| 已取得計數後 `Object.entries(objectTypeCounts)` | 0.0473 | 0.0727 | 0.0840 |

計時在讀取 `objectTypeCounts` 欄位之前就已付出約 107 ms。Bun 1.3.11 的 `heapStats()` 一次產生物件數和型別表，無法只靠少讀一個欄位省掉這個成本。靜置測試中 `heapSize()` 與緊接的完整取樣值最大差異為 0 bytes。

- 每拍用 `heapSize()` 做前後比較，沿用 `process.memoryUsage().external` 作為普通心跳的 `extraMemorySize`。後者在本機樣本與 JSC 相符，非同一時點的原子取樣。第一次心跳建立型別基準，以後只有新尖峰才呼叫 `heapStats()`。**只有這兩種心跳包含實測的 `objectCount` 及 JSC 的 `extraMemorySize`**。不把過期數值當成新讀值。
- `deltaBytes` 與 `deltaMiB` 是相鄰兩拍的 heap 差。`top` 是與**上一次完整取樣**相比的正增量，依物件個數排序、最多 15 組 `[型別, 增加數]`。`typesSinceMs` 清楚標出這段長度，可能遠大於 30 秒。物件個數不代表占用位元組數。
- `events60s` 來自原有 `onWallChange` 的 `wallEnter` / `wallClear`、主線 `sessionRegistered` 的 `compact`、`OnsenClient` 及 `OnsenActions` 的 `onsenRetry`。Onsen 重試包含退避後再次處理 FIFO、排程結果、peer、訊息送出、Call 查詢及 Action 重試。keeper 狀態過期不算 clear，單純回收 HTTP pool 或重新計算 observation 不算重送。每種只留最後一次時間。`laneSpawns60s` 取自 `lanes: spawn ` 紀錄，只保存時間並在心跳移除過期值。以單調時鐘計算最近 60 秒，不記訊息內容、對話、檔名或識別碼。
- 隔離環境實際跑 30 秒與 60 秒心跳，測試門檻 8 MiB。合成入牆、解除並保留 550,000 個物件後，`heap-spike` 分支第二拍記到 +17.34 MiB、Object +550,051。`state-store` 第二拍 +17.17 MiB、Object +550,050。兩者各一行尖峰，均包含 `wallEnter` 和 `wallClear`。
- 30 秒內長高又回收、首次心跳前的配置、緩慢分次累積，或只有 RSS / mimalloc 高點改變，都可能沒有 `heap-spike`。事件是在時間上相近的線索，無法單靠這行判斷哪個函式配置了哪些物件。

## 測試與變更對照

兩個分支各用 `~/.bun-versions/1.3.11/bun`，`TMPDIR=/tmp`、`CRAB_LABS_PLUGINS_ENV=/dev/null`、臨時 HOME 和隔離網路。每個測試檔各開一個 Bun 程序，`onsen-take-daemon.test.ts` 依測試全名長度除以 8 的餘數分成互斥的 8 組，合計 198 項。相容性測試用本機 Git 歷史的程式碼。相關測試包含 usage wall、liveness、主線交付、Onsen 相關路徑、心跳與歷史重播，已計在全套內。

| 分支與 `LANES_TEST_PERSIST_WAL` | 相關通過 | Telegram 通過 | Discord 通過 | 合計通過 | 失敗 | 跳過 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| heap-spike | 581 | 3,545 | 37 | 3,582 | 0 | 13 |
| state-store，0 | 583 | 3,793 | 37 | 3,830 | 0 | 13 |
| state-store，1 | 583 | 3,793 | 37 | 3,830 | 0 | 13 |

- 表中用最後一次完整檔案或完整分組結果替換重跑前的數字，未重複加總。高並行時多項計時測試失敗，已降低並行數並錯開三套測試重跑。跳過的是外部畫面或驗證資料 8 項、實驗室模擬時鐘 2 項、真實 Claude CLI 2 項和 macOS 專用 1 項。
- 最後三套初跑分別有 1、1、0 項失敗。`heap-spike` 的 `main-shell-notice.test.ts` 等不到掃描完成，整檔重跑 9/9。一般 WAL 的跨 session 相簿案例在整組曾三次超出內部 5 秒等候，後來原始 `b1946fbe` 和修改版並排重跑相同分組都 25/25，另開三個 Bun 行程單獨執行也 3/3。同一行程用 `--rerun-each` 第二次開始會因暫存目錄已刪而在 `mkdtemp` 得到 `ENOENT`。保留原有逾時值，這項測試對環境仍敏感。
- 另以合成資料比對 `3860e31b`，含未換行尾列、亂序、跨窗和超長行的 200 次 transcript 判定、160 次離線歷史查詢、20 次入站訊息查找，結果一致。

| 內容 | heap-spike | state-store |
| --- | --- | --- |
| 合成資料與成本腳本 | `903b1583` | `abbb9a3b` |
| transcript 讀窗的失敗測試 | `9c494f3c` | `8b2ad603` |
| 逐段讀取輸出證據 | `729e3013` | `3344f4cf` |
| 優先回報與歷史查詢的失敗測試 | `09b55e76` | `561001fd` |
| 逐窗送回報、逐行讀離線歷史 | `78606e20` | `7ddc2bc3` |
| 尖峰判定與型別差值測試 | `c19ffe4b` | `8dda2fd2` |
| 心跳及事件接線 | `99954bd9` | `bd7a4add` |
| 舊回報多於新計數的失敗測試 | `20d09353` | `8597c5da` |
| 固定掃描檔尾、分段重播 | `0bd09ee0` | `bf247c86` |
| 壓縮和零筆回查的對照組 | `20d1c0cf` | `12f1f265` |
| 計入 Call 查詢與 Action 重試 | `17f4bcce` | `0405b034` |
