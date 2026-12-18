## 1. 上一輪已解除的 Call，會被下一輪當成仍持有的 Call

`lanes.ts:492–494、7189–7214`  
`lanes-state.ts:198–203、239–241`  
`peer-history.ts:39–48、55–66`  
`lanes-sqlite.ts:38–54、72–74`

prompt `p` 持有 Call 424，對應原訊息 8888。結束 `p` 與開始 `q` 時，若清除 `peer_claims` 的寫入都遇到持續 BUSY，`q` 會繼承 `p` 的持有證據。

`journalMainPeerClaims()` 透過 observer 另外寫入 `peer_claims`。observer 的錯誤被 `try { o(row, line) } catch {}` 吞掉。第八輪又讓 BUSY 不再鎖庫，因此新 prompt 能正常提交，舊持有證據卻留著。`peerHistory()` 回推欄位時也找不到任何 `evidence_gaps` 可以阻止它。

用另一條 SQLite 連線持寫鎖，分別卡住兩次清除，實測輸出：

```text
locked main idle SQLITE_BUSY 5
locked main in_turn SQLITE_BUSY 5
q q owns []
rejected 1 enabled true alerts []
reply { call: "424", reply_to: "8888" }
repaired { reply_to: "424" }
```

`q` 實際沒有持有任何 Call，`savedMainCall()` 卻允許它用舊 Call 身分回覆。手動重新投影後才恢復正確。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 2. Item 沒有交付，仍會寫出 `completed` 收據

`lanes-main.ts:1186–1193、1833–1840、1887–1888`  
`onsen-claims.ts:382–388、566–568、646–652、667–679`

主線在 preliminary Stop 拉取一筆 Joey Item。`Claims.bind()` 先執行：

```ts
Object.assign(row, { session_id: session, registry_session: registrySession, turn })
```

接著寫入 `in_session`。如果 spool 拒收，SQL 交易會回滾，但上述記憶體修改仍存在。

`finalStop()` 只檢查 `row.turn === turn`，沒有確認 `in_session_at`。同一 prompt 隨後進入 final Stop，再收到 idle 狀態，就能把這筆從未交付的 Item 報成完成。

使用實際 Claims、ItemReceiver 和主線 router，讓本機 spool 只拒絕第一次 `in_session`。

```text
prelim Error: could not spool item report for b
after false [["b","in_session",false]] queued bound? 0 disabled false alerts 0
stop {}
final [["b","in_session",false],["b","completed",true]] still queued
```

兩個 Item 合併交付，第二筆拒收時也成立。第一筆已經寫出的 `in_session` 同樣沒有讓 `received` 變成 true，因為整個 `bind()` 尚未返回。

上輪第 5 件的 20 秒計時器案例通過了，但在計時器之前完成 Stop 的路徑仍有問題。

**確定程度：跑過證明，兩種 WAL 均成立。驗證本機收據，未向 Onsen 發送。**

## 3. 串流已成功，持續 BUSY 會重送同一訊息，並阻塞 daemon 約 10 秒

`lanes-main.ts:289–297、309–315、1050–1054、1068–1084`  
`lanes-state.ts:198–203`  
`lanes-sqlite.ts:38–43`  
`lanes-store.ts:114`

串流 `E.offer()` 已回傳成功。寫入 `offered` 時連續兩次遇到 BUSY，`recordDelivery()` 卻明確排除了 BUSY：

```ts
if (received() && !J().failed && !isBusy(e)) E.deliveryFailure?.(e)
```

外層只記錄 `retry on next tick`。該筆仍為 `queued`，下一輪會再呼叫一次 `E.offer()`。

另外，`wakeTimes` 在寫入 `offered` 之前就已增加，失敗後沒有復原。

用另一條連線持有 `BEGIN IMMEDIATE`，保留預設 `busy_timeout=5000`，讓串流替身回傳成功。

```text
pump ms 10015 timer ms 10017 offers [ "one" ] state queued busy warn 1 alerts 0
after tick [ "one", "one" ] offered wakes 2 1 alerts 0
```

持久 WAL 測得 `10013 ms`，零延遲計時器等了 `10015 ms`。記憶體喚醒次數為 2，資料庫只有 1。

Task 提醒也重現同一 ID 送兩次。這個案例完全沒有殺程序。

**確定程度：跑過證明，兩種 WAL 均成立。正式機發生持續寫鎖競爭的頻率未測。**

## 4. 已有的 `state.db` 無法寫入，開機和 `/healthz` 仍顯示正常，沒有警報

`lanes-sqlite.ts:46–54、67–74`  
`lanes-store.ts:103–114`  
`lanes.ts:11215–11217`  
`server.ts:6167`

已完成初始化的 DB，目錄仍可寫，但主檔被設成 `0444`。SQLite 可以開啟既有資料庫並讀取內容，第一次正式寫入才得到 `SQLITE_READONLY`。

第八輪的 `fatal()` 只收了 `READONLY_DBMOVED`，沒有一般的 `SQLITE_READONLY`，因此錯誤不會進入 `stateFailure()`。

非 root 身分重新開機，實際送入 `UserPromptSubmit`：

```text
uid 1000
boot true undefined [] []
prompt SQLITE_READONLY
SQLITE_READONLY 8 attempt to write a readonly database
after true undefined false 0 health true in db null
```

另以實際 daemon 加本機 Telegram 替身驗證 `/healthz`，依序為 `ok、lanes_on、lanes_state、polling`：

```text
readonly [ true, true, undefined, true ]
after [ true, true, undefined, true ] alerts 0
```

車道無法記錄新的狀態，監控卻持續顯示可用。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 5. `/clear` 後第一筆 hook 拉取仍可能沒有交付就結案

`lanes-main.ts:710–712、1193–1198、1816–1819、1836–1840、1887–1888、2019`

上輪第 4 件把 `bound` 和 `wake` 放入同一交易。但交易提交後、正文返回 hook 之前，仍有：

```ts
finishFirst(g.session_id)
delivered(got.map(r => r.id))
return all.map(r => J().get('msg', r.id)!)
```

`finishFirst()` 會另外寫入 `{ clear_first: null }`。這一步失敗，整個 hook 拋錯，正文沒有交出去，已提交的 `bound` 卻保留下來。

實際走 `SessionStart(source=clear)`、`UserPromptSubmit`、`PostToolUse`，只在清除 `clear_first` 時持有另一條 SQLite 寫鎖。

```text
first after clear true
locked main in_turn SQLITE_BUSY 5
SQLITE_BUSY
first bound failed false alerts 0 enabled true
retry {}
final {} done stop offers []
```

同一 prompt 重試拿不到正文，final Stop 直接結案。

preliminary Stop 的 `stop_held: true` 寫入也有同一窗口。拒寫後重試不再回傳阻止結束的 `block`。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 6. 交付寫回失敗已停用並警報，進行中的交付仍能繼續提交

`lanes-main.ts:309–315、1050–1055、1068–1084`  
`lanes.ts:390–397、415–424、487`  
`lanes-state.ts:28–37、89–107`

`deliveryFailure:failed` 會把 `LANES_ON` 設成 false，接著等待進行中的工作結束。只有 `onStateFailure()` 會設定 Journal 的 `fault` 並禁止後續寫入。

因此，非 BUSY 的交付收據錯誤可以觸發停用和警報，卻沒有鎖住正在使用的 Journal。

重現順序如下：

- 串流已開始，`offer()` 尚未返回。
- 同一筆訊息的 `UserPromptSubmit` 提早抵達。
- 注入 SQL 約束拒絕該筆 `bound`，確認車道停用並發出一次警報。
- 讓原來的 `offer()` 回傳成功。

```text
before offer return {
  lanes_on: false,
  lanes_state: "failed",
} false 1 queued seq 6
```

警報後查詢 `seq > 6`，仍有三筆新提交：

```text
msg   one          offered
msg   m-mxt0nvax-1 offered
wake  one          wake
```

此時 `journal.failed` 仍是 false。收到警報時的現場還會繼續變動。

**確定程度：跑過證明，兩種 WAL 均成立。使用 SQL trigger 注入收據拒寫。**

## 7. 單獨的 resume 已送出，寫回失敗會再次送出相同內容

`lanes-main.ts:1092–1105、289–297`  
`lanes.ts:517`

主線 idle，沒有其他待送訊息，存在已到重試時間的 `cut_turn`，例如 `why:'overloaded'`。

這條路徑直接執行：

```ts
const sent = await E.offer(...)
```

成功後直接呼叫 `J().write('main', ...)` 記錄 `resume_sent`，沒有經過新增的 `recordDelivery()`。

只在 `resume_sent` 寫入時持鎖，解除後再執行一次 tick：

```text
locked main idle SQLITE_BUSY 5
sent 1 stored undefined alerts [] failed false status true
sent 2 same true recorded 1 alerts 0
```

兩次送出的正文完全相同，資料庫只記錄一次。另注入非 BUSY 拒寫，也沒有停用或警報，且定時器的 `void main.tick()` 產生未處理的 rejection。

**確定程度：跑過證明，兩種 WAL 均成立。未在完整正式 daemon 驗證 rejection 是否導致程序退出。**

## 8. 提醒已移入隔離區，若在警報前中斷，重啟後永久漏報

`lanes-state.ts:174–186`  
`lanes.ts:469–472、4655–4677、8023–8024`  
`lanes-store.ts:963–966`

隔離處理先提交 `INSERT INTO quarantined_items` 和刪除 `pending_items`，然後才執行：

```ts
retryBusy(()=>ack.immediate())
for (const {serial,reason} of bad) this.onQuarantine?.(...)
```

重啟只會補送 pending，沒有補發已隔離但尚未通知的警報。原本 event 上的 `o.self` 也使 `dueTick()` 略過本機提醒。

用實際 commitment 投影建立提醒，破壞 payload，在隔離交易剛成功時殺掉子程序。重啟後將時間推過到期時間，執行四次 `dueTick()`。

```text
kill SIGKILL before alert ""
restart true undefined
[ { event: "c", reason: "invalid payload" } ]
{ n: 0 } self true alerts 0 errors 0 writes 0
```

降版也被該筆紀錄擋住：

```text
Error: cannot export quarantined_items. Resolve outstanding reminders before export.
```

車道顯示正常，提醒沒有送出，操作人員也收不到隔離警報。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 9. 舊 ledger 的寄信預覽達到 300 字，裸編號仍會選錯另一人的通話

`message-tool.ts:154–156、182–189、204–207`  
`lanes.ts:11125–11132`

第八輪修正了 state 裡 4,000 字的預覽，但 ledger 還是使用：

```ts
if (m && m[3]!.length < (m[1]!.startsWith('reply_agent') ? 200 : 300)) {
  add(...)
}
```

超過或等於上限會連種類證據一起丟掉。ledger 實際寫入端使用 `peerPreview(..., 300, ...)`，同時保留 `refs.btcc_msg_id` 和 `refs.line`。

測試資料有兩筆同號訊息：

- 快取中，a 打給我的 Call 17。
- 舊 ledger 中，我寄給 b 的 Mail 17。

只改變寄信預覽長度：

```text
299 "通話和信件都有編號 17，請指定 mesh 17 或 mail-17。"
300 "a → me｜call｜2026-12-01T00:00:00.000Z｜mesh 17\ncall-body"
```

明確指定 `mail-17` 時，全文查詢替身能取得 `me → b` 的信件。

原始 ledger 和建立索引後的 ledger 都成立。上輪第 9 件只封住了其中兩種資料來源。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 10. 同一程序透過符號連結讀到壞資料，寫入者不會停用或警報

`lanes-sqlite.ts:10–26、59–65、89–94`  
`lanes-retention.ts:13–14、160、171–179`  
`message-tool.ts:125–127`

管理 DB 的 owner 使用 `resolve(db.filename)` 作為 Map 的 key。這個函式沒有展開符號連結。

寫入者以實體路徑開庫，同一程序的 MessageTool 透過符號連結開啟相同資料庫。讀者發現 `transitions.fields` 無法解析時，`stateFailure()` 找不到 owner，外層 MessageTool 又會捕捉錯誤並繼續 fallback。

實測兩個路徑的主檔 inode 相同。破壞一筆 run 的 `fields`，其餘輸入完全相同：

```text
same inode true
alias true failed false enabled true alerts 0
alias false failed true enabled false alerts 1
```

這會使本輪新增的「同程序讀者發現損壞即停用寫入者」依開檔路徑而失效。

**確定程度：跑過證明，兩種 WAL 均成立。正式部署是否有同程序混用實體路徑與別名尚待確認。**

## 11. Hook 交易回滾後，巢狀寫入仍可能更新記憶體並通知 observer

`lanes-store.ts:320–335`  
`lanes-state.ts:198–214`  
`onsen-claims.ts:234–248、566–568、598–599`  
`lanes.ts:7189–7199`

`writePull()` 的外層交易依序執行：

```ts
const rows = lines.map(line=>this.apply(line))
bind()
for (const wake of wakes) this.apply(wake)
```

`bind()` 可以經由 Claims 的 `save()` 呼叫 `onPeerClaimsChanged`，進而執行 `journalMainPeerClaims()`。這次巢狀 `Journal.write()` 在內層 savepoint 返回後，就立即 `fold()` 和 `notify()`，外層交易此時仍未提交。

測試讓主線先進入 `in_turn`，再接上 receiver，將 `claims.onPeerClaimsChanged` 接到 `L.journalMainPeerClaims`，只拒絕外層的 wake。

```text
before 3 undefined
post SQLiteError: reject
mem 4 [] observer [["m-mxt0nwhd-1",null,false],["2137687",[],true]]
disk [ { version: 3, claims: null } ]
```

observer 最後一欄是 `db.inTransaction`。它確實在交易內收到 main 的更新，外層回滾後記憶體 version 為 4，另一條連線讀取仍為 3。

**確定程度：跑過證明，兩種 WAL 均成立。測試明確接上現有的兩個 callback，正式環境接線位置超出本次允許閱讀的範圍，實際可達性待確認。**

## 12. `/lanes/status` 分頁途中遇到 archive 壓縮，會遺漏及重複列

`lanes-archive.ts:104–115、123–129、185–190、235–248`  
`lanes.ts:1150–1169、1202–1212`

第八輪為了避免慢速 HTTP 回應長時間持有 SQLite statement，改用 `max(rowid)` 和下列條件分頁：

```sql
WHERE rowid>? AND rowid<=?
ORDER BY rowid LIMIT 128
```

但 `compact()` 會執行 `sync(true)`，刪除並重新建立索引列。壓縮前的 rowid 游標不再對應壓縮後的位置。

建立 257 筆 lane 和 thread，讀出第一筆後暫停 iterator，重新歸檔第一筆並執行壓縮，再繼續讀取。

```text
compact true
both id rows 257 got 257 unique 256 miss [ "w128" ] dupes [ "w0" ]
both thread rows 257 got 257 unique 256 miss [ "t128" ] dupes [ "t0" ]
```

即使核對輸出總數也查不出來。`/lanes/status` 會輸出重複 JSON key，同時漏掉另一條始終存在的車道。資料庫本身仍有完整的 257 筆。

**確定程度：跑過證明，兩種 WAL 均成立。**

---

## 驗證範圍與限制

Linux、Bun 1.3.11、SQLite 3.51.2。使用隔離網路、臨時 HOME 和本機替身，沒有對外發送。

| 回歸測試 | 通過 | 失敗 | 跳過 |
|---|---:|---:|---:|
| 一般 WAL | 628 | 0 | 4 |
| `LANES_TEST_PERSIST_WAL=1` | 628 | 0 | 4 |

以上為 23 份測試檔的最終結果，不含另外執行的故障重現。四項跳過是 `lanes-history.test.ts:179–181` 需要完整舊版 daemon 目錄的跨版測試。

未使用正式資料，未在 macOS SQLite 3.54.0 實機驗證。審查 worktree 移除前確認 HEAD 為 `5a2fabac`、工作目錄乾淨，現已移除。

## 查過且通過的項目

- 上輪 #1，串流實際送出前 SIGKILL，重啟後仍為 `queued`，原世代可正常交付。
- 上輪 #2，resume 等待期間交錯 ledger 同步、單次 BUSY 與 BUSY_SNAPSHOT 重試，均未永久停用車道。
- 上輪 #3，時鐘回跳並在時間戳第 26 字元截斷解除紀錄，舊 Call 證據被拒絕，新證據仍可使用。
- 上輪 #4，單獨拒寫 hook 的 wake，`bound` 一起回滾，同一 prompt 重試只拿到一次正文。
- 上輪 #5，19.9 秒拒收 `in_session` 再讓 20 秒計時器到期，沒有留下已綁定的 Item。
- 上輪 #6，第一批搬移提交前中斷並截短來源，保留指紋及 offset 0，拒絕空庫正常開機。
- 上輪 #7，正常執行完隔離流程時，壞 payload 或連續拒寫三次不再阻塞下一筆提醒。
- 上輪 #8，Task 第一筆 `done` 收據提交後 SIGKILL，同世代重啟至 24 小時沒有重送。
- 上輪 #9，歸檔 run 與 local-inject msg 的 4,000 字預覽都能保留種類判斷。
- 上輪 #10，單一 event 查詢走 `(event,serial)` 索引，5,000 筆積壓分批處理，每批至多 32 筆，計時器能在補寫完成前執行。
- Air 路徑案例，符號連結工作區下主線和子車道 transcript 都能取得正確實體路徑。
- Air VNODE 案例，注入 6922 後舊連線標記失效，新連線驗證原有識別碼、筆數及檔案身分。Apple SQLite 原始失效原因仍未實機驗證。
- Air 的 C4 背景案例，兩種 WAL 各以 30 個獨立程序重跑，均未重現空陣列失敗。
- 持久 WAL 模擬，close 後實際留下 WAL 370,832 bytes、SHM 32,768 bytes。
- `query_only` 讀者，移除 SHM 後能重新開庫及讀取，寫入得到 `SQLITE_READONLY`，缺少主檔時不會建立空庫。
- `99b11fe1` 的一般串流、Task、prompt 與 hook 交付順序，正常成功路徑回歸通過。
- 串流等待期間提早收到 prompt，已經 `bound` 的訊息沒有被 `offered` 覆寫。
- 串流明確拒收，保留 `queued` 且不計喚醒。
- 一般寫入回滾、null 清欄位、version、created、n、結案後重新開啟的回歸測試通過。
- 匯入、補尾、發布中斷恢復、pending 殘留、降版匯出及重新匯入的既有 store 回歸測試通過。
- 投影重建遇寫鎖，解除後能繼續並恢復服務，沒有永久卡在暫停狀態。
- 損壞 DB 的降級開機測試，車道停用、警報一次，Telegram polling、MCP 及注入服務仍可運作。