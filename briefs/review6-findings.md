## 1. 高危 — 重啟後，已釋放的 Call 仍能取得結果寫入權（前次 #1 未封住）

`lanes-main.ts:365–385`、`lanes.ts:7198–7226`、`onsen-claims.ts:351–356`

主線正在 prompt `p`，持有 Call `424`。daemon 重啟時，`initMain()` 先執行 `receiver.report(r.onsen_items, 'cut')`，之後才設定 `cur = g.id`。因此 Claims 更新觸發的 `journalMainPeerClaims()` 會在 `if (!g ...) return` 提早返回，舊的持有證據留在資料庫。

`savedMainCall()` 仍從 `g.peer_claims` 取得 Call，而 `reservePeerResultKey()` 只檢查 `peerResultKeyFree` 和 `claim_id`。

**跑過證明。** 用真正的 Claims、ItemReceiver、Stop hook，正常重啟即可重現。另測釋放時 SQLite BUSY，停用後重新啟動也能重現。兩種 WAL 結果相同。

```text
reports: ["in_session","cut"]
owns: false
active: true
nowHeld: []
snap: [{"item":"i","call":"424","claim":"c","event":"e",...}]
live: {"call":"424","reply_to":"8888",
       "result":{"idem":"call:item:i:c:result","reserved":true,...}}
```

查詢時間取自重啟完成之後。已確認能取得並消耗舊 Call 的結果鍵，沒有實際對外送出。

## 2. 高危 — 停機完成後，舊回呼可以重開寫入者，覆蓋後繼程序的狀態（前次 #6 未封住）

`lanes.ts:393–400,8054–8068`、`lanes-state.ts:55–60,99–105`、`lanes-events.ts:109–117,307–314`

`dueTick()` 的交接回報使用 `void pushJoey(...).then(...)`，成功後再執行 `events.set()` 和 `events.push()`。`stopLanes()` 只等待 `main.stop()`，沒有等待這個回呼。

正常 `Journal.close()` 把 `store` 清成 `undefined`，既有記憶體列仍在。晚到的回呼會透過 `open()` 重新取得寫入連線及目錄鎖，並用舊的 obligations 陣列覆寫資料庫。

**跑過證明。** 延遲傳送回覆，等 `stopLanes()` 完成，用另一個 Journal 新增義務 `new` 後關庫，再讓原傳送成功返回。

```text
stopped {"held":false,"lease":"free"}
successor [{"id":"o",...},{"id":"new","kind":"main","state":"open",...}]
after {"held":true,"lease":"Error: state writer in use ...",
       "obligations":[{"id":"o","state":"met",...}],
       "last":[{"seq":6,"state":"closed"},{"seq":5,"state":"closed"}]}
```

兩種 WAL 都丟了 `new`，事件被關閉。再次呼叫 `stopLanes()` 也沒有釋放重新取得的鎖。

## 3. 高危 — 只有合法讀者，也能讓 daemon 開機誤判外來寫入者（第九輪引入）

`lanes-store.ts:142–152`、`lanes-sqlite.ts:52–68`、`lanes.ts:418–436`

讀者雖然設定 `PRAGMA query_only=ON`，開啟 WAL 時仍需參與 SQLite 的共享記憶體初始化及 recovery。第九輪把 `busy_timeout` 改成零，並用 `(errno & 255) === 5` 將所有 BUSY，包括 `SQLITE_BUSY_RECOVERY`，判成外來寫入者。

**跑過證明。** 一個獨立程序反覆 `openState(path,true)`，確認 `query_only=1`，只執行 `SELECT count(*)` 後關閉。另一程序反覆開啟 Journal，沒有第二個 SQL 寫入者。

| 300 次開庫壓測 | 一般 WAL | 持久 WAL |
|---|---:|---:|
| SQLITE_BUSY | 38 | 54 |
| SQLITE_BUSY_RECOVERY | 6 | 149 |
| 其他開庫拒絕 | 3 | 0 |

首次 BUSY 堆疊指向 `lanes-store.ts:151:8`。另以實際 `lanesInit()` 重現：

```text
alerts: ["lanes disabled: state failure. Error: SQLITE_BUSY
external writer violated exclusive state ownership: database is locked"]
health: {"lanes_on":false,"lanes_state":"failed"}
```

這是刻意放大開關連線競態的壓測，比例不能當作正式機發生率。但 inbox 或工具恰好與 tg 同時開庫，確實足以觸發停用。

## 4. 高危 — 真正的 Call 持有證據仍在 hook 交易之外，補寫失敗也會交還正文（前次 #5、#11 未完全封住）

`lanes-state.ts:246–264,289–291,304–317`、`lanes-main.ts:765,1210–1219,1858–1861`、`lanes.ts:495–497,7201–7211`

`writePull()` 依序寫 bound、呼叫 `bind()`、寫 wake。但記憶體 fold 延到最外層提交，`Claims.bind()` 觸發的 `journalMainPeerClaims()` 此時呼叫 `mainTurn()`，看到的仍是 queued，找不到新綁定的事件。

真正的持有證據靠提交後的 observer 補寫。而 `notify()` 用 `catch {}` 吞掉 observer 例外。

**跑過證明。** 使用真實 Claims 與 preliminary Stop，正常順序為：

```text
entries: [{"inTx":true,"binding":"queued"}]
seq 12  wake
seq 13  main  peer_claims[0].call="424"
```

正常執行時也觀察到兩筆相差 1 ms。以 wake 時間重查得到 `{"reply_to":"424"}`，到下一毫秒才得到正確的 `{"call":"424","reply_to":"8888"}`。

再用 trigger 僅拒絕含 Call 424 的持有證據：

```text
reply true
msg: "bound"
snap: []
reports: ["in_session"]
failed: true
```

`reply true` 表示 Stop 回傳的 block 仍含 `did="one"` 正文。bound、wake 已提交，持有證據缺失。前次回歸測試 `lanes-delivery-commit.test.ts:348` 用直接寫 `peer_claims:[]` 的替身，沒有走到這條實際查詢路徑。

## 5. 高 — 車道致命停用後，尚未完成的提醒會產生未處理 rejection（前次 #6、#7 未完全封住）

`lanes.ts:356–362,8024–8026,8061–8068`、`lanes-state.ts:37–41,99–100`

與第 2 件相同的提醒回呼，在致命停用時會走另一條失敗路徑。`dueTick()` 只在入口檢查 `journal.failed`，傳送返回後的 `.then()` 沒有檢查，也沒有 `.catch()`。

`Journal.fail()` 已鎖寫，回呼中的 `events.set()` 會再次拋出原始錯誤。外面的同步 `scheduled()` 接不到這個 rejection。

**跑過證明。** 讓提醒傳送停在 await，另一條連線持有 `BEGIN IMMEDIATE`，觸發 Journal 停用後才讓傳送成功。

```text
count: 1
unhandled: ["Error: SQLITE_BUSY external writer violated exclusive state ownership: ..."]
alerts: 1
health: {"lanes_on":false,"lanes_state":"failed"}
```

兩種 WAL 都重現。移除測試用 `unhandledRejection` listener，獨立 Bun 程序結束碼為 `1`。完整 daemon 是否另有全域攔截，未超出指定的 server.ts 範圍追查。

## 6. 高 — 隔離後恢復的本機承諾提醒，可以在完全沒送出時永久消失（前次 #8 未完全封住）

`lanes-state.ts:165–181`、`lanes.ts:8038–8039,8080,8094–8098`、`lanes-events.ts:331–335`

Item writer 連續拒絕三次後，新增的隔離處理會把承諾改成 `local_reminder:true`。但到期時先提交：

```ts
events.set(e.id, o.id, { told: true }, { tool: 'router' })
```

之後才呼叫 `pushJoey()`。未來的 `events.due()` 遇到 `o.told` 就跳過。

**跑過證明。** 在 `told:true` 提交後、呼叫傳送前，由 observer 對測試子程序送 SIGKILL。重新開機後連跑五次到期檢查。

```text
{"kill":"SIGKILL","beforeSend":true,"alive":true,
 "state":"open","told":true,"local":true,
 "attempts":0,"sends":0,"alerted":1}
```

另測傳送端明確拒收且沒有留下 spool，恢復傳送能力、重跑 tick、重新開機後，傳送嘗試總數仍是 1。隔離警報有完成，實際承諾到期提醒沒有送達。

## 7. 中高 — 中斷回合的喚醒成功後，收據遭拒會每五秒重送（前次 #3、#7 漏掉一條串流）

`lanes-main.ts:307–315,2310–2328`、`lanes.ts:521–525`

`interruptWake()` 在 `await E.offer(...)` 成功後直接執行：

```ts
setMain(g, 'idle', { interrupt_wake: true })
```

沒有通過第九輪的 `recordDelivery()`。一般 SQL 約束拒絕會被外層 `catch` 記成 warn，Journal 繼續運行，`interrupt_wake` 仍未設定。

**跑過證明。** 建立有待處理 peer 訊息的中斷回合，讓串流成功，trigger 只拒絕 `interrupt_wake:true`，連跑三次相隔五秒的 tick。

```text
offers: ["interrupt-wake","interrupt-wake","interrupt-wake"]
errors: ["SQLiteError: reject interrupt", ...]
alerts: []
failed: false
flag: null
```

重送的是中斷喚醒通知，沒有重送原訊息正文。BUSY 本身會被全域致命處理攔住，這個案例是非 BUSY 拒寫。

## 8. 中 — `mail-17` 格式的信件仍無法參與同號消歧（前次 #9 未封住）

`lanes.ts:11133–11147`、`lanes-history.ts:108–110,313–315`、`message-tool.ts:148–159,183–188,203–206`

主線 outbound 接受 `msgId:"mail-17"`，寫 ledger 時保留原始 `btcc_msg_id`。歷史索引和原檔掃描都只做 `.replace(/^mesh-/, '')`，查詢鍵卻是 `17`。

有同號 Call 快取時，`message(17)` 會直接回傳 Call，漏掉信件。

**跑過證明。** 用實際 `/lanes/outbound` handler 的本機替身請求寫入超過 300 字的信件，再放入同號 Call。

```text
{"msgId":"mail-17","http":200,"db":[{"msg":"mail-17"}],
 "read":"other → test｜call｜...｜mesh 17\ncall-body"}
```

對照組改用數字字串 `"18"`，正確回傳「通話和信件都有編號 18，請指定 mesh 18 或 mail-18。」原檔及索引均重現。

## 9. 中 — 車道的 `mailbox_reply` 優先呼叫會把 200 字預覽當全文（前次 #9 未封住）

`lanes.ts:8793–8794,11147`、`lanes-digest.ts:70–74`、`message-tool.ts:186–188,206`

車道的 `mailbox_reply` 優先呼叫使用 `peerPreview(text, 200, ..., 'call')`。主線同名工具使用 300。

MessageTool 卻只對 `reply_agent` 採用 200 字上限：

```ts
m[3]!.length >= (m[1]!.startsWith('reply_agent') ? 200 : 300)
```

因此 200 字加全文提示仍被當成完整訊息。

**跑過證明。** 正文採用 200 個「字」再加「請先暫停」，全文查詢替身可正常回傳完整內容。

```text
{"indexed":false,"tail":"字字字…（全文：message(17)）","gotFull":false,"retrieved":false}
{"indexed":true, "tail":"字字字…（全文：message(17)）","gotFull":false,"retrieved":false}
```

## 10. 中 — 歸檔 thread 分頁改用 id 後，同一 peer 的查詢成本接近平方成長（第九輪引入）

`lanes-archive.ts:95,238–252`、`lanes.ts:1154–1156,10980–10986,11144`

索引仍只有 `thread_peer ON thread(peer)`。新分頁每 128 筆重新執行 `WHERE id>? AND id<=? AND peer=? ORDER BY id LIMIT 128`。

實際查詢計畫：

```text
SEARCH thread USING INDEX thread_peer (peer=?)
USE TEMP B-TREE FOR ORDER BY
```

每一頁重新篩選及排序。主線發送沒有指定 thread、沒有引用、也沒有既有承諾時，`peerThread()` 會走完整個迭代器。

**跑過證明。** 同一 peer、打散的 thread id，分別執行前版及本版的 `LaneArchive.threads(peer)`，各三次取中位數。

| 同一 peer 的 thread 數 | 5a2fabac | fcedd928 |
|---:|---:|---:|
| 5,000 | 8.1 ms | 40.9 ms |
| 10,000 | 13.8 ms | 138.0 ms |
| 20,000 | 21.7 ms | 512.6 ms |

另用真正的 `LaneArchive.append()` 建檔並執行 `lanesInit()`，`peerThread()` 在兩萬筆時同步阻塞 **520.5～621.6 ms**。這是集中於單一 peer 的壓測資料，未假定正式機已有這個筆數。

---

## 首次開機阻塞與記憶體實測

`lanes.ts:473`、`lanes-history.ts:273–275`

使用 Bun 1.3.11、Linux SQLite 3.51.2，合成六份有效 JSONL，ledger 48＋8 MiB、lanes 18＋6 MiB、routing 13＋4 MiB，共 99 MiB、319,412 行。

每種模式各用三個新程序及全新索引執行 `lanesInit()`，另測一次已有索引的重啟。

| 量測 | 一般 WAL | 持久 WAL 模擬 |
|---|---:|---:|
| 首次同步阻塞 | 4.54～4.95 秒 | 4.44～4.69 秒 |
| 開機前排入的 0 ms timer 實際等待 | 4.55～4.95 秒 | 4.45～4.70 秒 |
| 其中 ledger 建索引 | 3.74～4.00 秒 | 3.62～3.81 秒 |
| 程序 RSS 峰值 | 225.8～230.2 MiB | 224.4～232.5 MiB |
| 相對呼叫前 RSS 增量 | 81.3～84.3 MiB | 78.1～85.4 MiB |
| 已有索引重啟 | 19.2 ms | 16.2 ms |

量測從模組載入完成後開始，使用 `/tmp` 合成資料及本機依賴替身。這段時間內 JS 事件迴圈確實無法執行其他回呼。沒有包含完整 daemon 的其他初始化、舊 state.jsonl 搬家時間，也沒有實測 macOS SQLite 3.54.0。

## 查過、在以下條件下確認沒問題的項目

- 前次 12 件對應的 38 個回歸案例，一般 WAL、持久 WAL 各 38 個通過。
- 10 份相關測試檔，一般 WAL、持久 WAL 各 **221 pass、0 fail**，包含跨版本案例。
- 單一寫入連線確實共用，Journal、LaneHistory、LaneArchive 取得同一個 Database，`synchronous=FULL`。
- 每種 WAL 各跑 1,500 輪一般寫入、巢狀 writePull、歷史同步、archive、compact、retention 及讀快照交錯，均為 `busy:0, errs:0`。
- 每輪壓測有 7,500 次 observer 通知，交易內通知數為 `0`，回滾沒有發布記憶體更新。
- 前次 #1 的真正外來寫鎖、BUSY_SNAPSHOT 及當次程序鎖寫，均有正確停用與一次告警。
- 前次 #2 的單筆與合併 Claims spool 拒收，不會由 final Stop 或 idle 假完成。
- 前次 #3 的 handoff、Task 和 #7 的獨立 resume 收據拒寫，原測試路徑均沒有重送。
- 前次 #4 的既有資料庫 0444 開機降級，Telegram 替身 polling 和健康檢查仍可用。
- 前次 #5 的 `clear_first`、`stop_held` 拒寫，bound 與 wake 一同回滾。
- 前次 #6 的已準備 statement、進行中 COMMIT、晚到的 history 查詢，致命停用後都無法再寫入。
- 前次 #7 的五秒 `main.tick()` 排程 rejection 已被接住。
- 前次 #8 的隔離交易、重啟補報、警報拒收後翻頁、第 33 筆恢復及匯出附檔防覆寫均通過。
- 前次 #9 的純數字 ID、`send_to_agent` 300 字及 `reply_agent` 200 字案例均正確消歧。
- 前次 #10 經目錄 symlink 發現損毀，能鎖住實體路徑的寫入者。
- 前次 #11 的 savepoint 回滾、外層回滾及提交後 observer 時機均正確。
- 前次 #12 的 257 筆 lane、thread 分頁中途重新歸檔與 compact，沒有重複或漏列。
- `query_only` 禁止 DML、DDL，不建立缺失的主檔。另以 SIGKILL 留下 2,068,272 bytes WAL，再移除 SHM，兩種模式均重建 SHM、讀回 30 筆，寫入得到 `SQLITE_READONLY`。
- 實跑 `99b11fe1` 舊 fold → 預搬 → 追加 → catch-up → 歸檔 → export → 舊版寫入 → 再升級，核對 lastMain、sessionFiles、resumeTexts、messageCount、run head、完整 run、null、n、created、version 均相符。已歸檔的 `childRuns` 只提供摘要，完整列另以 `get()` 核對。
- 搬家中途 SIGKILL、pending 殘留、發布恢復、gzip 未提交尾巴、二次歸檔及重開已過期列的相關測試均通過。
- 舊投影分批重建可恢復，sonn 類型的非 workspace 狀態目錄可經配對 tg 的 `/healthz` 解析。
- 離線 import、catch-up、export 與第二個寫入者的目錄鎖互斥測試通過。
- 審查 worktree 移除前 Git 狀態乾淨，worktree 和測試暫存資料均已移除。沒有修改作者工作目錄、commit、push 或對外傳送