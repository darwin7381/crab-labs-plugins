## 1. 高危 — Call 已釋放，停機期間才提交的回覆仍能取得結果寫入權

**分類：原本就有，本輪修到但未封住（上輪 #1）｜跑過證明**

`lanes-main.ts:356–382`、`lanes.ts:529–532,7259–7294,7321–7328`、`onsen-claims.ts:235–248,351–356,594–608`、`peer-history.ts:12–15`

主線持有 Call 424。重啟時 Claims 已成功記錄 `cut`，但在 `initMain()` 完成核對前收到 SIGKILL。此時 inbox 才提交一筆回覆，取得斷線重試時間 `at`。

下次開機確實清掉了目前的 `peer_claims`，但補寫使用的是**下次開機的時間**。回查剛才的 `at` 仍會得到釋放前的持有證據。

```ts
// lanes.ts:7266
if (!g || !journal || !itemReceiver) return

// peer-history.ts:13
' ... AND ts<=?1'

// onsen-claims.ts:353
if (!row?.peerResultKeyFree || row.claim_id !== claim) return
```

`reservePeerResultKey()` 沒有其他證據能辨認這次提交已晚於釋放。

使用真正的 Claims、ItemReceiver、Stop hook、本機傳輸替身及實際 SIGKILL，兩種 WAL 均重現。

```text
before     {"reports":["in_session"],"owns":true}
child      SIGKILL {"reports":["cut"],"owns":false}
inboxQuery {"reply_to":"424","result":{"at":"2026-12-18T15:48:12.954Z"}}
after      {"owns":false,"snap":[],"live":{"reply_to":"424"},
            "retry":{"call":"424","reply_to":"8888",
                     "result":{"reserved":true,...}}}
```

這筆回覆是在 `owns=false` **之後**才提交，不能視為合法的釋放前歷史重試。已證明能消耗結果鍵，未實際對外送出。

**99b11fe1 對照**　`lanes-main.ts:339–345` 同樣先 `cut` 再設定 `cur`，`lanes.ts:7060–7083` 同樣在沒有當前世代時略過持有更新，`peer-history.ts:76` 同樣按提交時間回查。第十輪新增的開機核對只修正目前狀態。

## 2. 高危 — SQLite 致命錯誤停用車道後，執行中的 worker 失去強制停止機制

**分類：新引入｜跑過證明**

`lanes.ts:164,374–375,417–428,446–455,6736–6744,6786,6831,6870–6888`

worker 已啟動，接著另一筆狀態寫入發生磁碟 I/O 錯誤。daemon 進入降級模式，Telegram 繼續運作，既有 worker 卻可以超過原本的執行上限。

第十輪在逾時回呼加入了：

```ts
const limit = setTimeout(() => {
  if (!liveOwner(owner)) return
  // ...
  try { child.kill('SIGKILL') } catch {}
}, LANE_MAX_RUN_MS)
```

`liveOwner()` 在停用後必定為 false。`stopLanes()` 本身沒有終止這些 worker。stdout 回呼也略過預算檢查，exit 回呼則在 `running.delete()` 和 SID 清理前返回。

用實際 `startRun()` 啟動本機 sleep 替身，將原本 900 秒的上限縮短為 200 ms。執行中限制測試程序的檔案大小，使 WAL 寫入真正收到 `SQLITE_IOERR`。

兩種 WAL 結果相同。

```text
lanes disabled: state failure. SQLiteError: disk I/O error
{"alert":1,"failed":true,"lanes":false,
 "aliveAfterDeadline":true,"running":1}
{"alive":false,"runningAfterExit":1}
```

相同 worker、相同時限、沒有磁碟錯誤的對照組：

```text
{"alert":0,"failed":false,"lanes":true,
 "aliveAfterDeadline":false,"running":0}
```

因此即使告警和停用都正常，已發出的工作仍可能繼續執行，退出後也留下錯誤的執行中紀錄。

**99b11fe1 對照**　`lanes.ts:6546–6552` 的逾時回呼會執行 `child.kill('SIGKILL')`，`6677–6695` 的退出回呼會移除執行紀錄及 SID。`fcedd928` 也還沒有這兩個 `liveOwner` 提早返回。

## 3. 高 — 正常停機期間，已接收的 outbound 請求回傳成功，重啟後卻找不到紀錄

**分類：新引入｜跑過證明**

`lanes.ts:312–317,368–375,417–428,1307–1311,2156–2178,11129,11213–11246`

inbox 已開始 POST `/lanes/outbound`，tg 正在 `await readBody(req)`。此時開始正常停機，隨後正文收完。

第十輪會等待這筆請求結束，但兩個持久化函式都已停寫：

```ts
function appendJsonl(...) {
  if (stopping) return
```

```ts
function saveState(): void {
  if (stopping) return
```

handler 仍然更新記憶體中的 `S.outbound`，並執行：

```ts
saveState(); sendJson(res, 200, { ok: true })
```

用真正的本機 HTTP 連線分段傳送正文。訊息 17 正常完成，訊息 18 在開始停機後 5 ms 傳送剩餘正文。

```text
before  [ "HTTP/1.1 200 OK", true ]
during  [ "HTTP/1.1 200 OK", true ]
lanes: background work failed: Error: lanes stopped
stop took 8.25 ms

{"memory":["17","18"],"onRestart":["17"],"ledger":[17]}
```

持久 WAL 也是相同結果，停機耗時 9.17 ms。完全沒有碰到文件所述的兩秒強制退出期限。

訊息 18 的 Call 對應、等待回覆狀態及 ledger 紀錄全部消失。後續引用該訊息的回覆失去原本的路由依據。

**99b11fe1 對照**　`lanes.ts:308–317,1148–1150,10982–10990,11006–11015` 會在回傳成功前追加 ledger 並寫入快照，沒有這兩個停機略過寫入的判斷。

## 4. 中高 — 同一張延期決定卡，傳送恢復後會一次推送兩則提醒

**分類：變嚴重（上輪 #6 衍生）｜跑過證明**

`lanes-events.ts:272–281,331–340`、`lanes.ts:435,3018–3033,7633,7991–7992,8157–8189`

一張 `defer` 決定卡同時欠同行答案和主線決定。`mail_due` 喚醒主線後五分鐘，主線提醒傳送失敗，沒有進 spool。持續失敗直到同行答案也到期，此時傳送恢復。

`handOver()` 把 main 義務加在既有 peer 義務之後。`events.due()` 依陣列順序回傳，所以同行答案先處理。

```ts
const deferred = o.kind === 'peer'
  ? (e.obligations as Ob[]).filter(x=>x.kind==='main' && x.defer)
  : []

if (deferred.some(x=>sendingDue.has(dueKey(e.id,x)))) continue
if (deferred.some(x=>x.told)) { ... }
```

這只能阻止「main 已經開始送，接著處理 peer」的順序。實際順序是 peer 先送，main 隨後也送。兩者有各自的 `sendingDue` key。

我用真正的 `routeEvent(mail_due)`、`handOver()`、`dueTick()`，以本機傳送替身模擬拒收，逐秒推進 600 次檢查。

```text
due rule mail-due-wake
{"attempts":600,"accepted":[],"ledger":{"n":600}}

{"attempts":602,
 "accepted":["eve 在等主線回覆…","這件事放在主線的信箱等決定…"],
 "ledger":{"n":602}}
```

兩種 WAL 都重現。兩項義務最後皆為 `told=true`。

這裡沒有程序中止，也沒有「外部成功、尚未提交 told」的時間差。另可看到拒收期間，單張卡十分鐘已產生 600 筆 notify ledger。

**99b11fe1 對照**　`lanes.ts:7936–7942,7954` 在送出前就設 `told`，本身有上輪指出的漏送問題，但不會在這個拒收恢復情境再送兩則。原本就有的義務順序問題，因第十輪新增重試而擴大。

## 5. 中 — 修正 mail-17 消歧後，查單一訊息改為掃描全部 action

**分類：新引入｜跑過證明（Linux SQLite 3.51.2）**

`lanes-history.ts:52–59,227–230,319`、`message-tool.ts:157–158,182–190,205`

第十輪為了相容舊索引，把查詢改成：

```sql
WHERE msg IN (?1,'mail-'||?1)
  AND kind='action'
ORDER BY id DESC
```

實際 `EXPLAIN QUERY PLAN`：

```text
99b11fe1 查詢
SEARCH ledger USING INDEX ledger_msg (msg=?)

15ec02c7 查詢
SEARCH ledger USING INDEX ledger_kind_ms (kind=?)
USE TEMP B-TREE FOR ORDER BY
```

使用真正的 LaneHistory 建立分段 ledger，查詢已快取的 Call 17，輸入裸編號 `17`。每組七次取中位數，只有一筆符合。

| action 筆數 | 舊 SQL | 新 `messages()` | 完整 `MessageTool.call()` |
|---:|---:|---:|---:|
| 25,000 | 0.002 ms | 3.30 ms | 5.56 ms |
| 100,000 | 0.003 ms | 15.45 ms | 17.29 ms |
| 200,000 | 0.002 ms | 29.64 ms | 31.37 ms |

持久 WAL 下 20 萬筆的完整呼叫為 32.45 ms，查詢計畫相同。

`readLedger()` 還會先同步執行 `Array.from(history.messages(...))`，所以呼叫端即使很快得到所需結果，也無法提早結束這次掃描。

**99b11fe1 對照**　`lanes-history.ts:59,216–218` 已有相同的 `ledger_msg` 索引，使用 `msg=? AND kind='action'`。舊 `message-tool.ts:136–137,183` 也是經過這個查詢。回歸可明確定位在本輪改寫的 ledger 查找，尚未直接驗證 macOS SQLite 3.54.0 的選計畫結果。

---

## 查過、在以下條件下確認沒問題的項目

- **上輪 #1**　正常重啟及前次釋放寫回失敗後，開機完成時的目前持有證據已清空。歷史重試仍有第 1 件的缺口。
- **上輪 #2**　Journal 關閉後拒絕重新 load、write、writePull、expire。延遲回呼沒有重新取得寫入鎖或覆蓋後繼義務。
- **上輪 #3**　合法讀者與寫入者競爭開庫，另跑兩種 WAL 各三批、每批 300 次，合計 1,800 次寫入端開庫，失敗 0、讀端拒絕 0。
- **上輪 #4**　真正的 Call 持有證據與 bound 同交易提交，第一筆 wake 已能讀到持有證據。拒寫時 bound、wake 均回滾，hook 沒有取得正文。
- **上輪 #5**　致命停用後的延遲提醒沒有未處理 rejection，收據拒寫有錯誤紀錄。
- **上輪 #6**　單一承諾在未進 spool 的拒收後會重試，持久 spool 取得收據後才標 told，舊收據不能支付改期後的義務。
- **上輪 #7**　interruptWake 成功後收據拒寫，會停用及告警，後續 tick 沒有重送。
- **上輪 #8**　`mail-17` 與 Call 17 在原始檔、新索引、舊索引及實際 outbound handler 均能正確消歧。
- **上輪 #9**　車道 200 字與主線 300 字的預覽界線正確，截斷的 `mailbox_reply` 不再當成全文。
- **上輪 #10**　`thread_peer_id(peer,id)` 消除分頁排序，兩萬筆 peerThread 實測約 29–31 ms，跨頁及二次歸檔測試通過。
- **開機 fold**　以 99b11fe1 Journal 直接比對未結列、完整列、lastMain、sessionFiles、resumeTexts、runHeads 的車道與 run 識別、messageCount、lastMessage、null 清欄、created、n、version，測試資料一致，load 期間 observer 呼叫 0 次。
- **首次歷史索引**　99 MiB 合成歷史、319,415 筆，預建後兩種 WAL 的 `lanesInit()` 分別為 16.42、15.87 ms。
- **預搬中止**　索引寫入途中實際 SIGKILL，再輪替、續搬及補尾，兩種 WAL 均得到 `n=60003, unique_n=60003, wrongOrder=0, pending=false`。
- **換版及降版**　尾端半行、UTF-8 跨界、來源指紋改變、提交後重試發布、殘留 pending、禁止空庫開機均通過。另實跑 export → 99b11fe1 Journal 追加 → 再升級，fold 一致。
- **交易與歸檔**　寫入失敗回滾、commit 前 SIGKILL、gzip 尾端中斷、歸檔重試、跨月順序、冷列重新開啟及歷史讀取測試通過。
- **query_only 與持久 WAL**　寫入 30 筆後直接 SIGKILL，移除 `-shm` 再讀，兩種模式均得到 `query_only=1, timeout=5000, n=30, last=30`，DELETE 與 CREATE TABLE 均回 `SQLITE_READONLY`。持久模式關庫後 WAL 和 SHM 確實保留。
- **降級開機**　用本機 Bot API 替身跑實際 daemon，損壞資料庫、執行中讀取失敗、外來寫鎖逾時均正確停用及告警一次，polling、MCP、inject 和 `/healthz` 測試通過。
- **投影重建**　開機進入 rebuilding 後能恢復相依功能，中斷續建及冷熱投影修復測試通過。
- **其他程序讀者**　inbox 配對 tg state dir、sonn 類型的獨立目錄及主線 MCP 本機讀取測試通過。

**驗證範圍**　指定的 Bun 1.3.11、Linux SQLite 3.51.2。上輪 26 個 `review6` 案例在兩種 WAL 各自全部通過。四個需要完整舊版 daemon 的跨版本 fixture，因範圍外依賴的匯出介面不同而未完成，另以舊版 Journal 直接驗證換版資料。未在 Mac 或正式機執行。

指定的 detached worktree 已確認無修改並移除，暫存測試資料已清理。沒有修改作者工作目錄、commit、push 或對外送信。