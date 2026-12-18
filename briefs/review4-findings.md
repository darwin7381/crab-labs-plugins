## 1. 未送出的訊息會在重啟後被當成已收到，最後直接結案

**`lanes-main.ts:955、1055–1066、1645–1649、1929、2216–2234、2275–2277`**  
**`lanes-state.ts:116–118、183–197`**

第七輪第 6 件修法引入。

take 模式下，一筆沒有 `onsen_items` 的 handoff，在 `reserveOffer()` 提交後、呼叫串流前被 SIGKILL。重啟時原 main 世代仍存活。

```ts
if (!this.reader) this.settleOffer(true)
```

這會將未送出的 handoff 改成 `offered`。接著：

- `offerNext()` 看見已有 `offered` 就返回，後續訊息全部排隊。
- take 模式的 `tick()` 在原本的 20 秒重送機制之前就返回。
- 沒有 Item claim，因此也沒有 Claims 計時器替它解套。
- 下一次人工輸入，即使沒有 delivery ID，`canBind()` 仍接受這筆 `offered`。最終 Stop 將它標成 `done`。

實際殺掉子程序，串流替身從未被呼叫。重啟後把 tick 時間推進 24 小時，再輸入人工 prompt。

```text
kill SIGKILL stream output "" pending 1
24h [] [["one","offered"],["two","queued"]]
manual {"additionalContext":""} bound
final {} done stop [ "two" ]
```

`one` 從未交付，人工 prompt 也沒收到它的內容，卻留下 `done / received=stop`。`two` 此時才送出。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 2. 正常的 resume 與 ledger 同步交錯，足以讓整個 daemon 永久停用車道

**`lanes-main.ts:820–846`**  
**`lanes-state.ts:23–29、237–245`**  
**`lanes-queries.ts:236–239`**  
**`lanes-history.ts:29–30、156–171`**  
**`lanes-sqlite.ts:34–44`**

第七輪第 11 件將原本已完整讀出的 `rows()` 改成：

```ts
for (const r of J().scan('msg', 'resume'))
  await restoreResumeClaim(receiver, r)
```

`scan()` 底層是尚未結束的 `stmt.iterate()`。遇到已結案、仍需補領的 resume 時，SQLite 讀取快照跨過了 `await receiver.receive()`。

等待期間，同一個 tg daemon 的另一條 `LaneHistory` 連線可以正常提交 ledger 索引。原連線恢復後執行 `J().write()`，就會遇到 `SQLITE_BUSY_SNAPSHOT`。

第六、七輪新增的錯誤鎖定把這個競態視為不可恢復的狀態故障。

實測使用真正的 `lanesInit()`、`main.tick()` 和 `laneHistory().sync('ledger')`，只替換外部 receive。

```text
before true undefined
after false failed true ["i"] 1 1
next SQLITE_BUSY_SNAPSHOT 517
```

車道停用、Journal 鎖死、發出一次警報。資料庫本身沒有損壞，也沒有第二個寫入程序。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 3. 時鐘回跳加上時間戳內截斷，仍會放行已解除的舊 Call

**`lanes-store.ts:396–399、478–486`**  
**`peer-history.ts:57–67`**

第七輪第 4 件尚未封住。

沿用作者的回歸案例，只改最後一行的截斷位置。

- 第 2 秒，prompt `p` 持有 Call 424。
- 第 5 秒，換到 `next`。
- 時鐘回到第 3 秒，寫解除紀錄時只留下前 26 bytes。
- 查詢第 4 秒的提交證據。

殘行為：

```text
{"ts":"1970-01-01T00:00:03
```

`gapInfo()` 只接受完整 ISO 時間戳。這筆缺口因此取得 `ts=null`，仍被歸到 `next`。

查詢又使用：

```sql
ts IS NULL AND
(gen IS NULL OR (gen=? AND prompt IS ?) OR after_seq<?)
```

第 5 秒的換輪不在查詢時間內，所以這筆缺口沒有擋住第 2 秒的持有證據。

```text
gap [{"after_seq":3,"ts":null,"gen":"g","prompt":"next"}]
lookup {"call":"424","reply_to":"8888"}
old Error: incomplete peer claim evidence in state journal
```

只缺最後一個括號時，新版正確拒絕。解除紀錄完整時，結果也正確：

```text
lookup {"reply_to":"424"}
```

另以實際 `99b11fe1` reader 驗證，降版後會拒絕這筆截斷證據。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 4. Hook 拉取已提交 `bound`，隨後 wake 寫入失敗，訊息會在沒有交付的情況下結案

**`lanes-main.ts:1150、1216–1232、1856–1861、1929`**

第七輪第 5 件的新綁定流程仍有這個失敗窗口。

```ts
bindGroup(all,g,prompt,r=>({via_pull:true,...}))
```

綁定交易已提交後，還會另外執行：

```ts
for (const r of got) J().write('wake', r.id, 'wake', ...)
```

直到這些寫入都成功，`PostToolUse` 才會取得 `pull()` 的結果並呼叫 `renderPulled()`。

實測放入一筆 Joey 訊息，用 trigger 只拒絕 `wake`，保留已成功的 `bound`。解除故障後重新開庫，重試同一個 prompt 的 hook。

```text
pull SQLiteError: reject
after [ "SQLiteError: reject" ] true bound true
retry {}
stop {} done stop []
```

第一次 hook 拋錯，第二次只找 `queued`，所以拿不到內容。最後 Stop 仍把該訊息標為已收到。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 5. 已綁定的 Item 仍可能被 20 秒計時器回報 `not_taken`

**`lanes-main.ts:1164–1175、1189–1190、1677–1684、2380–2385`**  
**`onsen-claims.ts:272–285、382–388、565–568`**

第七輪第 5 件的 spool 補寫機制與原本的租約計時器互相衝突。

`bindGroup()` 已把資料庫寫成 `bound`。如果此時 `Claims.bind()` 的第一次 `in_session` 回報遭 spool 拒絕：

```ts
if (row.last_outcome !== outcome &&
    !this.spool.recordItemReport(line))
  throw new Error(...)
this.replay(line)
this.clock(id)
```

拋錯發生在更新 `in_session_at` 和取消原計時器之前。

實測讓 claim 已經存在 19.9 秒，spool 只拒絕這一次 `in_session`，隨即恢復正常。

```text
submit: Error: could not spool item report for i
before bound true false [["i","in_session",false]]
after bound false false [["i","in_session",false],["i","not_taken",true]]
```

計時器成功回報 `not_taken`，Claims 放棄持有。`offerMissed()` 只處理 `queued` 和 `offered`，資料庫仍是 `bound`。

後續 pump 發現 `owns()` 已為 false，便刪除待補綁定。再次提交 prompt 也沒有補回 `in_session`。

**確定程度：跑過證明，兩種 WAL 均成立。已驗證本機回報與持有狀態，未向 Onsen 發送。**

## 6. 預搬在第一批提交前中斷，仍可能用空庫正常開機

**`lanes-store.ts:330–337、743–755、813–833`**  
**`lanes-state.ts:85–88`**  
**`journal-files.ts:44–46`**

第七輪第 1 件只保護了已經提交資料批次的情況。

預搬一開始就會提交原始來源指紋：

```ts
this.db.query('INSERT INTO import_progress VALUES(?,?,0)')
  .run(resolve(path),mark)
```

但是 `interruptedSnapshot()` 判斷是否保留快照時，要求：

```sql
SELECT 1 FROM import_progress WHERE offset>0
```

所以來源身分和原始大小都已經持久化，只要游標仍是零，快照就會被刪除。

實測來源包含 2,001 筆 open event。在指紋提交後、第一批 replay 前 SIGKILL，接著將合成來源截短至零，再執行 `lanesInit()`。

```text
kill SIGKILL before truncate 148965
original bytes: 148965 committed cursor 0
boot true undefined 0 0 snapshot 0
```

新庫正常啟用，零筆 event、零次警報，空來源也已被改名為 `state.jsonl.imported`。

另外測了預搬期間直接截短來源，第一次確實報 `short read of journal`，下次開機仍然接受空庫。

**確定程度：跑過證明，兩種 WAL 均成立。觸發條件包含來源截短。**

## 7. 一筆損壞的待寫提醒能阻塞後續所有提醒，健康狀態仍正常

**`lanes-state.ts:134–145`**  
**`lanes-sqlite.ts:74–85、93–105`**  
**`lanes-queries.ts:94–98`**

第七輪第 3、7 件交會處的缺口。

待補提醒依序處理：

```ts
'SELECT * FROM pending_items WHERE ?1 IS NULL OR event=?1 ORDER BY serial LIMIT 1'
```

```ts
writer(JSON.parse(next.payload))
db.query('DELETE FROM pending_items WHERE serial=?').run(next.serial)
```

只要第一筆 `payload` 不能解析，後面的提醒就無法由全域補寫機制處理。JS 的 `JSON.parse()` 例外也不會進入新增的 SQLite 故障通知。

實測經由真正的事件投影建立兩筆待補提醒 `a`、`b`，只破壞 `a` 的 JSON，重新啟動並跑三次 `dueTick()`。

```text
flush SyntaxError: JSON Parse error: Unexpected identifier "X"
after true undefined false 0 0 0
[{"event":"a","ok":0},{"event":"b","ok":1}]
```

車道仍啟用，Journal 未標記失敗，零次警報、零次錯誤日誌、零次成功寫入。只有重複的 warn。

即使 JSON 都完整，讓 writer 持續拒絕 `a`、接受 `b`，結果也是：

```text
attempts [ "a", "a", "a", "a" ]
```

另測已結案的 `rows.fields` 損壞，重新開啟該列會拋出相同類型的解析錯誤，也沒有停用或警報。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 8. 已成功送出的 Task 提醒，重啟後會被同一世代再送一次

**`lanes-main.ts:339–345、1065–1068、2275–2277`**  
**`lanes-state.ts:183–197`**

第七輪第 6 件改變了 Task 提醒的提交順序。

```ts
settling = {accepted:ok,wake}
settleStream()
if (ok && it.task_checks)
  closeItem(it, { ...reason: 'task_check_delivered' })
```

`settleStream()` 已經提交 `offered`、喚醒紀錄並刪掉 `pending_offer`。Task 完成卻是另一筆交易。

實測串流明確回傳成功，在 `settleOffer()` 返回後立刻 SIGKILL。重啟後保留相同的 idle main，使用原有的非 take 租期機制。

```text
kill SIGKILL stream output "stream send one\n" pending 0
0 [] offered undefined
10000 [] offered undefined
30000 ["one"] done task_check_delivered
```

同一個 delivery ID、同一個 `task_checks`、同一個世代，成功送出兩次。

這違反 `lanes-main.ts:1067` 明訂的一次成功串流寫入即完成，以及 `lanes-open-work-stop.test.ts:297` 的去重條件。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 9. 歸檔信件恰好達到預覽上限，裸編號仍會回傳另一人的通話

**`message-tool.ts:153–174、199–201`**

第七輪第 10 件尚有缺口。

雖然現在快取只有一種訊息時會繼續查詢歷史，但歷史查詢會完全略過長度恰好 4,000 的訊息。

```ts
if (... || e.text.length === 4000) continue
```

因此連它的種類也被丟掉了。

沿用第七輪測試，快取有 `a` 寄給自己的 call 17，歸檔 run 有 `b` 寄來的 mail 17。只調整歸檔內文長度。明確指定 mail 時，本機遠端替身可以提供完整信件。

```text
3999  通話和信件都有編號 17，請指定 mesh 17 或 mail-17。
4000  a → me｜call｜1970-01-01T00:00:08.000Z｜mesh 17
      call-body
```

明確指定 `mail-17`，仍能取得 `b` 的信件。

裸編號會直接選定另一位寄件人的通話，即使歸檔仍明確保存 `id:'mail-17'` 和 `line:'mail'`。

**確定程度：跑過證明，兩種 WAL 均成立。**

## 10. 提醒積壓時，每次 event 更新都會掃待寫表，恢復補寫會同步阻塞 daemon

**`lanes-events.ts:100–102、114–120`**  
**`lanes-state.ts:134–145`**  
**`lanes-store.ts:179–180`**

第七輪第 7 件新增的 `pending_items` 只有 serial 主鍵，沒有 event 索引。每次 event 寫入後都會呼叫 `flush(e.id)`。

實際查詢計畫：

```text
SCAN pending_items
```

另外，全域補寫使用沒有批次上限的同步迴圈，每筆成功後各自提交 DELETE。

用 5,000 筆合成積壓提醒、每筆約 2 KB、writer 立即成功測量：

| 測量 | 一般 WAL | 持久 WAL |
|---|---:|---:|
| 查詢不在積壓表中的 event，平均每次 | 6.41 ms | 6.60 ms |
| 一次補完 5,000 筆 | 180.41 ms | 180.74 ms |
| 同時排入的零延遲計時器實際等待 | 180.52 ms | 180.89 ms |

以上尚未計入真正 spool 的落盤成本。積壓期間，沒有待補提醒的其他 event 更新也會付出掃表成本。

**確定程度：跑過證明。積壓量為壓力測試條件，正式機延遲未測。**

---

## 查過且通過的項目

驗證環境為 Linux、Bun 1.3.11、SQLite 3.51.2。一般 WAL 與 `LANES_TEST_PERSIST_WAL=1` 各 **284 pass、0 fail、4 skip**，其中前次 12 件的 45 個回歸案例全部通過。四個 skip 是需要完整舊版 daemon 的跨版本測試，受指定檔案範圍限制，另以實際 `99b11fe1` Journal 和 peer reader 驗證。沒有實測 macOS 系統 SQLite 3.54.0。

- **開機 fold** — 15 筆混合紀錄比對舊版，完整 snapshot、lastMain、PID 重用、sessionFiles、resumeTexts、近期 run、messageCount、lastMessage 均一致，輸出 `new vs old []`、`rollback []`。
- **寫入語意** — `null` 清欄位、明訂 `n`、`created:null`、version、歸檔後重開及降版 replay 一致。
- **交易回滾** — row、history、延遲 COMMIT 失敗未改動 live object，兩種 observer 都未提前收到通知。
- **前次 #1** — 已提交第一批後中斷會保留資料，正常追加可續跑，沒有重複 transition 或 gap。
- **前次 #2** — 缺尾及完整 JSON 缺 LF 的證據，export 後舊 reader 和再次升級都正確拒絕。
- **前次 #3** — transitions 根頁損壞、SQLITE_FULL、查詢及 COMMIT 故障都能停用車道並只警報一次，Telegram polling、MCP、inject 繼續服務。
- **前次 #4** — 時鐘回跳但截斷行仍保有完整時間戳的案例已封住。
- **前次 #5** — 整組綁定回滾、帶或不帶 delivery ID 的重試、租約未更換時的正常補收據均通過。
- **前次 #6** — 拒絕預留時零交付，串流明確拒收可重試，成功後拒寫 offered 的原案例只補一次收據，先到的綁定不被覆蓋。
- **前次 #7** — writer 單次故障後，open、note、restart 都能使用原冪等鍵補寫，未結待辦會阻止 export。
- **前次 #8** — pending 連結後中斷、重跑 import 與 catch-up、舊版殘留發布意圖的清理均通過。
- **前次 #9** — 外置 state dir、首次配對失敗、資料庫損壞及讀取中途失敗，仍可使用本機承諾、期限、交接、children 和 transcript。
- **前次 #10** — 快取或 pending 的通話與正常長度的歸檔同號信件，已正確要求指定種類。
- **前次 #11** — 100 個歸檔區塊、25,600 筆紀錄，waiting resume 的 tick 六次測量均為零次解壓，首次 4.26–4.84 ms，後續 0.11–0.33 ms。
- **前次 #12** — 最早與最新歷史 Call 查詢均零解壓，冷熱合併、null 清除及舊投影重建通過。
- **換版與歸檔** — UTF-8 半行補尾、checkpoint busy、各發布階段 SIGKILL、gzip 寫後回滾、殘尾重試、二次歸檔、跨月與時鐘回跳的歷史順序均通過。
- **投影暫停** — 成功重建後恢復，注入重建故障後會結束等待並進入 failed、警報一次。
- **第四輪 WAL 修法** — 持久模式關庫後確實保留 WAL／SHM，移除 SHM 後讀者能重建並讀取，`query_only=1`、寫入得到 `SQLITE_READONLY`，讀者不建立缺失的主檔。
- **Air #1** — VNODE 15/15、WO-164 batch 4/4、WO-218 12/12，兩種 WAL 的收尾描述符檢查均通過。
- **Air #2** — bench 3/3，預設日期、指定日期及錯誤診斷通過。
- **Air #3** — 保留無關 503 的 C5 重啟案例通過，分別耗時 1,488.05 ms、1,662.06 ms。Air 原次逾時的實際原因仍無法確定。
- **舊檔讀者** — 指定範圍內未發現正常運行仍依賴已退役 state.jsonl 或四份舊側索引的路徑。

指定的 detached worktree 已確認乾淨並移除，隔離測試資料已清除。未修改作者工作目錄、提交程式或對外送出訊息�