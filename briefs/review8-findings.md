## 1. 高危 — inbox 停機回 503，車道卻記成決定卡已成功交給主線

**分類：新引入｜跑過證明**

`server.ts:6096–6101`、`lanes.ts:8987–8997,9041–9053,11027–11037,11247–11255`

tg 正在運作，inbox 單獨重啟。此時車道呼叫 `decide_later`，inbox 的新停機處理回傳：

```ts
sendJson(res, 503, { error: 'lanes unavailable', retry: true })
```

但 `peerCall()` 對一般請求直接解析 JSON，沒有檢查 HTTP 狀態。

```ts
if (!ownership) return await r.json().catch(() => null)
```

`decide_later` 只檢查 `!r` 和 `r.isError`。兩項都不成立，於是從不存在的回傳內容取出 `mail_id`，得到 `NaN`，繼續寫入等待紀錄、建立延期交接、設定 `tok.handedOver = true`。

我用兩個本機 daemon 實例，讓 inbox 有一筆尚未完成的 `/lanes/mail-waiting`，開始停機後由 tg 的實際 worker 呼叫 `decide_later`。兩種 WAL 均重現。

```text
statuses: [["/lanes/mail-tool",503]]
called: 0
saidSuccess: true
handed: true
db_wait: [null]
main: [["open",true,null,null]]
```

最後一列依序是 state、defer、due_at、item。

信箱根本沒有這張卡，車道卻收到「It can wait」的成功答覆。主線沒有收到 Item，交接也沒有到期時間，更不會有對應的 `mail_due` 喚醒。

同一個錯誤判斷也存在於 `lanes.ts:8916–8919,8936–8938` 的 `mailbox_check`，可能把未成功勾掉的信記成已處理。

**99b11fe1 對照**　`lanes.ts:10722–10732,10888–10895,11054–11056` 原有呼叫端也只辨認 `isError`，但沒有本輪新增的通用 503 回覆。原本 mailbox 工具失敗會回 `isError:true`，連不上則回 `null`。

---

## 2. 高危 — worker 被殺掉後，它正在執行的命令仍能繼續，重啟又執行同一事件

**分類：原本就有，本輪直接修改的停機清理仍未封住｜跑過證明**

`lanes.ts:433–439,5100–5119,5188–5191,5247–5254,6750,6875–6892,6911`

本輪修正了 worker 本身的停止和清理，但處理的只有直接啟動的程序。

```ts
for (const {child} of running.values()) {
  if (child.exitCode == null && child.signalCode == null) {
    try { child.kill('SIGKILL') } catch {}
  }
}
```

worker 的退出回呼在停用時直接執行 `cleanup()`，清除執行紀錄、SID 鎖並完成停機等待。沒有確認它啟動的前景命令是否也已結束。

下次開機 `reapOrphan()` 仍只查原本的 `r.pid`。沒有 Onsen Item 引用、仍欠工作的事件，會由 `runEnded(...,{reason:'restore'})` 重新排入佇列。

我讓實際 `startRun()` 啟動一個 worker 替身，替身以普通前景 shell 執行：

```sh
/bin/sh -c 'echo $$ >> grandpid; sleep 4; echo done >> after'
```

沒有背景執行，沒有 detach。執行期間用 Linux 檔案大小限制讓 WAL 寫入真正收到 `SQLITE_IOERR_WRITE`。第一個 Bun 程序完成停機退出後，再啟動第二個 Bun 程序，讓它自行恢復佇列。

```text
WAL=0
alert 1
errno: SQLITE_IOERR_WRITE
ms: 32
running: 0
worker: false
shell: true
alreadyDone: false

overlap: true
queuedRuns: ["mesh-test"]
effects: ["done","done"]
```

持久 WAL 同樣重現，停機耗時 28 ms。

同一事件的兩份命令確實重疊執行。測試只寫暫存檔；若 worker 當時正在執行具有外部副作用的命令，就有重複執行的風險。

**99b11fe1 對照**　`lanes.ts:6540,6546–6552` 的逾時強制停止同樣只處理直接子程序。`4894–4913,5041–5048` 的開機恢復也只按原 PID 清理。這是原有問題，但本輪修改的 `stopLanes()` 和退出清理仍留下這條路徑。

---

## 3. 高 — ledger 寫入失敗，已送達的同行回覆沒有結清，重啟後誤催覆

**分類：變嚴重｜跑過證明**

`lanes.ts:320–330,8066–8092,11059–11063,11210–11244,11346–11352`

主線已經把答案送給 peer，inbox 提交 `delivered:true`、`reply_to:18`、`msgId:118`。只有 `ledger.jsonl` 遇到磁碟寫入錯誤。

`recordMainOutbound()` 的執行順序是：

```ts
rememberOutbound(...)
ledger(..., owner)
const answered = ... mainSentTo(...)
saveState(owner)
```

本輪新增的錯誤處理會在第二步直接拋出：

```ts
if (admitted) throw e
```

所以記憶體已經增加 outbound，但 `mainSentTo()` 或 `meetMailAnswer()` 以及快照寫入都沒有執行。HTTP 回 500，inbox 也不會重試這筆回報。

我預先建立約 3.86 MB 的 ledger，在該檔案大小設定 `RLIMIT_FSIZE`。當時快照只有 378 bytes，WAL 約 1.19 MB，兩者仍有寫入空間。

兩種 WAL 結果相同。

```text
117 200
status118: 500
failed: false
added: 0
memory: ["117","118"]
disk: ["117"]
alerts: 0
Error: EFBIG: file too large, write

restored: ["117"]
answers: ["met","open"]
falseReminders: 1
unanswered: true
```

重啟後，已收到答案的 peer 18 仍被當作等待回答，實際觸發了「主線還沒有回 peer」的提醒。

這是文件已知的「ledger 成功、快照失敗」以外的另一個方向。

**99b11fe1 對照**　`lanes.ts:308–316` 的 ledger 追加失敗只記錄錯誤並返回。`11006–11015` 仍會繼續執行 `mainSentTo()` 和 `saveState()`。本輪把單一稽核檔的寫入失敗擴大成義務結清和路由狀態一起遺失。

---

## 4. 高 — 停機期間已接收的 outbound 回 200，卻永久漏掉自動承諾

**分類：新引入｜跑過證明**

`lanes.ts:383–385,426–439,8406–8449,11172–11173,11236–11244,11342–11352`

沿用上一輪第 3 件的分段 HTTP 情境。tg 已進入 `readBody(req)`，此時開始正常停機，5 ms 後收完正文。

第十一輪確實保存了 outbound 和 action，但承諾檢查新增了這個條件：

```ts
background(answered.then(met => {
  if (liveOwner(owner)) return mainCommitmentCheck(...)
}))
```

而 `liveOwner()` 要求 `!stopping`。

因此這筆已經接收、最後回 200 的請求，一定會略過承諾檢查。開機也沒有從 action 補跑承諾判斷的機制。

我把相同文字分別送給兩名不同的同行，本機判斷服務固定回傳承諾機率 0.93。

> 我會在明天 10:00 前把端點規格整理給你。

17 正常完成，18 在停機中收完正文。兩種 WAL 均得到：

```text
before 200
during HTTP/1.1 200 OK
ms: 9
calls: 1
errors: 0

ledger:
  ["action",17]
  ["commitment",17]
  ["action",18]

restored: ["17","18"]
commitments: ["peer"]
```

第二名同行的承諾消失。整個停機只花 9 ms，沒有碰到兩秒強制退出期限，也沒有留下承諾判斷失敗的警告。

**99b11fe1 對照**　`lanes.ts:11009–11015` 在取得回答結果後直接呼叫 `mainCommitmentCheck()`，`8097` 的 `promiseCheck()` 也沒有這個停機拒絕條件。舊版可能因程序被強制終止而中斷，本輪在上述正常停機順序下會確定略過。

---

## 5. 高 — inbox 收到明確拒收後，只要第一次重試碰到 tg 換程序的空窗，就放棄整筆回報

**分類：原本就有，本輪新增重試仍未封住｜跑過證明**

`lanes.ts:11027–11037,11051–11064,11247–11249`、`docs/state-store.md:78–81`

本輪的重試迴圈：

```ts
for (const delay of [0, 250, 750, 1500]) {
  if (delay) await Bun.sleep(delay)
  const result = await peerCall(...)
  if (result?.retry !== true) return
}
```

`peerCall()` 把連線建立失敗也轉成 `null`。

正式換程序時，舊 tg 先回 503，隨後關閉監聽埠，新程序尚未開始監聽。第一次重試若落在這個空窗，`null` 就會讓整個迴圈返回，剩下兩次機會都不會使用。

我用實際本機 HTTP 監聽埠重現，先讓舊 tg 排空已接收的 17，拒收 18，關閉監聽埠，再在同一埠啟動新 tg。

```text
WAL=0
503 at 7 ms
Unable to connect at 259 ms
noteMainOutbound returned at 260 ms
new tg listening at 536 ms

outbound: ["17","19"]
actions: [17,19]
```

持久 WAL 下回報在 259 ms 結束，新 tg 同樣在 536 ms 可用。

這次第一次請求已明確收到拒收，第二次連 TCP 都沒有建立。沒有任何一次可能已經寫入 action，仍然永久漏掉 18。

**99b11fe1 對照**　`lanes.ts:10722–10732,10746–10752` 原本就只有一次回報，連不上會丟失。本輪直接修改了這條路徑，但新增重試只涵蓋每次都能收到 HTTP 拒收的情況。

---

## 6. 中高 — 延期卡先被主線看過、尚未決定，再次喚醒後仍會重複推送

**分類：變嚴重，上一輪第 4 件未完全封住｜跑過證明**

`lanes.ts:3036–3053,7851–7855,8152–8159,8220–8230,8254–8259,9166–9177`

本輪用 `dueGroup()` 合併延期卡的主線決定與同行答案，但只辨認 `defer`。

```ts
const card = answer(o)
  ? obs.findLast(x => x.kind === 'main' && x.defer)
  : o.kind === 'main' && o.defer ? o : undefined
```

有一條正常流程會建立第二個沒有 `defer` 的主線義務：

1. 同行問問題，車道用 `decide_later` 建立延期卡。
2. 車道接著用 `handoff_main` 表示事情不能再等，提前喚醒主線。
3. 主線收到交接，完成該輪 Stop，但尚未決定卡片，也沒有回答同行。
4. `mail_due` 到來。之前的交接已經 `met`，所以 `dueWake()` 建立新的交接。

```ts
handToMain(..., { card: true, woke: 'due' })
```

此時 `dueGroup()` 把同行答案配到舊的、已完成的 `defer` 義務，新交接則擁有另一個推送鍵。

我使用實際 `routeEvent`、`decide_later`、`handoff_main`、主線 `UserPromptSubmit`、`Stop` 和 `mail_due`，讓第二次交接未能送入主線。傳送端拒收十分鐘、沒有進 spool，再恢復傳送。

```text
main  met   urgent  defer=true
peer  open  answer
main  open  due     defer=undefined

tries: 20
accepted during refusal: 0

accepted after recovery:
  eve 在等主線回覆…
  這件事放在主線的信箱等決定…
```

兩種 WAL 均在恢復後的同一次 `dueTick()` 接受兩則提醒。傳送一路正常的對照組，也會在兩個不同的期限各推一次。

**99b11fe1 對照**　`lanes.ts:2872,7936–7942` 已有第二次交接缺少 `defer` 的問題，但舊版在送出前就寫 `told`，不會在這個拒收恢復情境重送兩則。新增的重試擴大了原有配對問題。

---

## 7. 中 — ledger 部分寫入失敗，下一筆成功回 200 的紀錄也會一起消失

**分類：原本就有，本輪修改的追加與成功判定仍未封住｜跑過證明**

`lanes.ts:320–331,11233–11244,11346–11352`、`journal-files.ts:27–36,41–59`、`lanes-history.ts:105–109,148–152,331–337`

`appendFileSync()` 寫入部分資料後遇到磁碟錯誤，檔尾可能已經多了半行 JSON。

本輪對失敗的 outbound 回 500，但沒有處理這個殘尾。下一次追加仍然直接執行：

```ts
rotateJournal(path, Buffer.byteLength(text), journalLimit())
appendFileSync(path, text, { mode: 0o600 })
```

只要還沒達到輪替大小，下一筆完整 JSON 就接在殘尾後面。索引和原檔回退讀取都會把合併後的整行當作無效 JSON 略過。

我讓訊息 18 的 ledger 實際寫入 63 bytes 後收到 `EFBIG`，解除限制，再正常提交 19。

```text
17 200
status18: 500
partial: 63
failed: false
19 200

lines: [17,"invalid"]
reboot: ["17","18","19"]
indexed19: 0
raw19: 0
msg19: 本機查無這則訊息，目前無法向 Onsen 取得全文。
```

兩種 WAL 均重現。19 已經回 200，快照也保留了路由，但本機 ledger 永久失去這筆 action。

**99b11fe1 對照**　`lanes.ts:308–317` 同樣直接追加 JSONL。`lanes-history.ts:108–109,141` 也會略過無法解析的行。第十一輪增加寫入錯誤回報，這個跨請求的連帶損失仍然存在。

---

## 8. 中 — 讀取舊 ledger 分段失敗，會把交接的補充文字當成完整交接

**分類：原本就有，本輪改寫的串流讀取重新引入此行為｜跑過證明**

`lanes-history.ts:182–215,305–337`、`message-tool.ts:143–156,220–225`

一筆交接原文在已輪替的舊分段，後來的補充在目前的 `ledger.jsonl`。

第十一輪改成讀到一筆就交給呼叫端：

```ts
if (id !== undefined) yield* history.messages(id,handoff,seen)
```

如果最新補充已經交出，接著讀取原文所在的舊分段失敗，且原檔回退也讀不到同一分段，`ledgerRows()` 會吞掉例外。

```ts
try { yield* readLedger(...) } catch {}
```

`handoff()` 仍用已取得的部分內容組成成功結果。

我用兩個實際輪替的分段，讓舊分段產生真實的 `EACCES` 開檔錯誤。兩種 WAL 的輸出相同。

```text
正常
lane1 → me｜handoff｜…｜ho-17
只在測試區執行

補充：改成下午

舊分段無法讀取
lane1 → me｜handoff｜…｜ho-17
補充：改成下午

readLedger error: EACCES
```

沒有任何內容不完整的提示。持續性的磁碟讀取錯誤也會走相同的例外處理，實測使用的是檔案存取錯誤。

**99b11fe1 對照**　`message-tool.ts:136–149` 和 `lanes-history.ts:194–202` 原本也可能把部分結果當成完整結果。`15ec02c7` 的 `readLedger()` 先用 `Array.from()` 收齊索引結果，原檔也先收齊 `hits`，讀取失敗前不會交出部分交接。第十一輪改成串流後重新出現。

---

## 9. 中低 — 主線短暫離線會清掉提醒的重試間隔及首次拒收紀錄

**分類：新引入｜跑過證明**

`lanes.ts:8176–8190,8220–8230,8246–8252,8264`、`docs/state-store.md:310–313`

每秒的 `dueTick()` 先把所有重試鍵列為可能過期：

```ts
const staleRetries = new Set(dueRetry.keys())
```

當主線暫時離線、正在處理交接，或處於暫停計時期間，程式會先 `continue`。保留重試鍵的操作卻在這些判斷之後：

```ts
staleRetries.delete(key)
```

最後便把仍未完成的提醒當作已不存在，刪掉它的重試時間。

我建立一張已到期、同行答案尚未到期的延期卡，傳送端持續拒收且未進 spool。第一次拒收兩秒後，讓主線離線，再過兩秒重新連線。tg 持續運作。

```text
mail-due-wake
tries: [0,4000]
notes: 2
active: "open"
```

兩種 WAL 均重現。同一提醒相隔 4 秒就再次嘗試，並重複寫入兩筆首次拒收紀錄。文件規定的最少 30 秒及只記首次拒收都沒有維持。

**99b11fe1 對照**　`lanes.ts:7936,7953–7954` 在送出前便標記 `told`，沒有本輪新增的重試快取和清除邏輯，因此沒有這種短時間重複拒收的行為。

---

## 查過、確定沒問題的項目

- 上輪 #1：Claims 已寫完 `cut`、開機核對前 SIGKILL，斷線提交的歷史回覆只能取得 `reply_to`，不能取得結果鍵。
- 上輪 #1：尚未確認終止報告的 claim 不能預留結果鍵；仍持有的相同 claim 可以預留一次並繼續回覆。
- 上輪 #2：直接啟動的 worker 在正常停止、SQLite 致命錯誤和第一次 SIGKILL 未成功的情境均會停止，SID 和執行中紀錄均清除。
- 上輪 #3：原始分段 HTTP 案例的 17、18 均回 200，19 回 503，重開後 17、18 的 action、callId 和 awaiting 都保留。
- 上輪 #3：ledger 或快照寫入失敗都回 500；明確拒收後第一次重試即成功的情境正常。
- 上輪 #4：原始單一延期交接案例連續拒收 600 秒，只有 20 次嘗試、一筆拒收紀錄，恢復後只推送一次。
- 上輪 #4：同行提醒先取得收據、主線稍後恢復的案例，跨重啟仍能去重，獨立承諾也沒有被消音。
- 上輪 #5：裸編號和 `mail-17` 使用兩次 `ledger_msg` 等值查詢及 `MERGE (UNION ALL)`，沒有掃全部 action 或建立排序暫存表。
- 上輪 #5：20 萬筆 action 的完整 `MessageTool.call()`，101 次穩態量測中位數分別為 0.755 ms 和 0.741 ms。
- 上輪 #5：索引中途失效但原始分段仍可讀時，訊息和交接都能回退且不重複，確認歧義後會停止迭代並關庫。
- SQLite 交易回滾後，原記憶體物件未被修改，兩種 observer 均未收到未提交的寫入。
- SQL 已寫完、commit 前 SIGKILL，重開後保留前 100 個已提交版本，未提交的第 101 版沒有出現。
- `query_only`：SIGKILL 後保留 WAL、移除 `-shm`，讀者能恢復 21 筆已提交 transition，`query_only=1`，DELETE 和 CREATE 均得到 `SQLITE_READONLY`。
- `LANES_TEST_PERSIST_WAL=1`：最後一條連線關閉後 `-wal`、`-shm` 均保留，未啟用時兩者均移除。
- 上輪指定的 16 個測試在兩種 WAL 模式均為 `16 pass / 0 fail`。

實測環境為 Linux、Bun 1.3.11、SQLite 3.51.2。macOS 系統 SQLite 3.54.0 的行為僅以持久 WAL 模式驗證，未直接在 Mac 執行。

審查用 worktree 已確認無程式變更並移除，隔離的測試依賴及暫存資料也已清除。沒有修改作者工作目錄，沒有 commit、push 或對外送出訊息。