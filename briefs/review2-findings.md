## 1. 嚴重｜補尾已判定來源遭截斷，重新開機卻會發布空庫

`lanes-state.ts:64–69`、`lanes-store.ts:292–304,329–335`

先匯入一筆未完成的 event 到 pending，之後原始 `state.jsonl` 被截成 0 bytes。

`catchUpState` 正確拒絕，因為有這項檢查：

```ts
if (st.size < end) throw Error('state journal truncated below snapshot size')
```

但 daemon 開機走另一條路：

```ts
if (legacy) automaticImport(source,this.path,log)
```

只要 JSONL 還存在，`requireFresh` 就不檢查 pending。結果是跳過已知完整的快照，發布空資料庫，還把空 JSONL 改名為 `.imported`。

實測輸出：

```text
state journal truncated below snapshot size
lanes: ignoring unpublished state.db.pending; importing full state.jsonl
lanes: imported 0 transitions in 38 ms, 0 malformed JSON lines
boot { count: 0, pending: 1, source: false, retired: true }
```

原資料還在 pending，但正式車道已經用空狀態運作。

**確定程度：跑過證明。**

## 2. 嚴重｜peer 重送會採用已經失效的 Call 所有權

`lanes.ts:363–377,7080–7097,7116–7129`、`peer-history.ts:14–48`、`lanes-store.ts:253–264`

重現資料為 main 正持有 Call 424，對應同行訊息 8888。隨後 main 結束回合，寫入 `state:"idle", peer_claims:null`。

兩個情境都能讓新版錯認仍持有 Call。

- 降版 export 後，舊版追加解除持有的紀錄。重新升級時 DB 和 JSONL 並存，車道正確停用，但 `savedMainCall` 仍直接讀舊 DB。
- 解除持有的那行 JSON 少了最後一個 `}`。匯入器執行 `catch { invalid++; continue }`，peer 查詢仍接受先前的持有證據。

第一個情境的防線被這個條件跳過：

```ts
if (LANES_ON && (!journal || !main || !events))
  throw new Error('main router is starting')
```

第二個情境則是舊版 `99b11fe1` 的 `peer-history.ts:74` 原本會拒絕不完整證據：

```ts
if (invalid || incomplete) throw Error(...)
```

同一份合成資料實測：

```text
degraded failed  { call: "424", reply_to: "8888" }
reimport { count: 3, invalid: 0 } { reply_to: "424" }
torn     { count: 2, invalid: 1 } { call: "424", reply_to: "8888" }
```

連回覆目標都不同。測到的是實際 `savedMainCall()` 回傳值，沒有發送訊息。

**確定程度：跑過證明。**

## 3. 嚴重｜已有搬家證據，仍可用空 SQLite 開機

`lanes-store.ts:56–58,75–80,316–318,329–335`

先正常完成 migration，保留 `.migrated` 和 `.imported`，再將正式主檔換成一份合法空 SQLite，經 `VACUUM` 後大小為 4096 bytes。

新版只有在檔案不存在或大小為零時才執行 `requireFresh`：

```ts
if (basename(path)==='state.db' &&
    (!existsSync(path) || !statSync(path).size))
  requireFresh(...)
```

接著 `user_version=0` 且 `sqlite_master` 為空便直接建 schema。

實測：

```text
[ "state.db", "state.db.original",
  "state.jsonl.imported", "state.db.migrated" ] 4096
startup undefined journal 0
```

原本有等待投遞的訊息，開機後變成零筆，沒有進入 failed。

另外，全新直接使用 SQLite 的安裝不會建立 `.migrated`。在第一次歸檔前，checkpoint 後主檔被刪除或截成零，留下空 WAL／SHM 的情境也重現了 `load 0`。

**確定程度：跑過證明。**

## 4. 嚴重｜還原時配錯月歸檔，查 A 會拿到 B，甚至寫回主庫

`lanes-store.ts:188–205,374–379`、`lanes-queries.ts:94–95`、`lanes-gzip.ts:33–44`

建立兩個獨立資料庫，各自歸檔同月份的 event。兩份合法 gzip 都是 146 bytes，第一筆的 `n` 都是 1。將 B 的 gzip 放到 A 的歸檔位置。

啟動檢查只驗證大小：

```ts
statSync(path).size < end
```

取回歸檔列時只驗證 `n`：

```ts
const row = rows.get(n)
```

完全沒有比對取回列的 `rec`、`id` 和資料庫目錄記錄。

實測：

```text
A 146
B 146
load 1 requested A { id: "B", from: "betty", text: "BBBBBBBB" }
reopen { id: "A", version: 2, from: "betty", text: "BBBBBBBB" }
```

`export` 同樣成功，匯出的第一筆變成 B。

觸發前提是還原或搬移時配錯歸檔，且 gzip member 可以正常解碼。這是多 agent 分開備份時需要注意的資料完整性問題。

**確定程度：跑過證明。**

## 5. 高｜發布歸檔途中遭殺掉，標準重試流程走不下去

`lanes-store.ts:409–423,442–448,485–506`

發布順序先建立 gzip hard link，最後才建立資料庫 hard link：

```ts
if (!existsSync(to)) linkSync(from,to)
...
linkSync(tmp,output)
```

我用子程序執行實際 `linkSync`，在第一份 gzip 連結完成後立即 `SIGKILL`。

**中斷 stage import**，留下 `state.db.pending.archive`，但沒有 `state.db.pending`。

```text
archive already exists: .../state.db.pending.archive
missing pending state database; run import first
```

**中斷自動匯入**，留下正式 `archive/`，但沒有 `state.db`，再次開機會拒絕。改走 import 和 catch-up，重建的 gzip 又因 inode 不同被拒絕。

```text
missing state.db with migration, archive or SQLite files present
conflicting archive: transitions-1970-01.jsonl.gz
```

來源仍在，沒有證明資料遺失。但兩條正常復原路徑都可能需要人工處理殘留檔案，延長停機。

**確定程度：跑過證明。**

## 6. 高｜交易失敗後，外部承諾投影和記憶體佇列仍會留下結果

這兩個呼叫順序在 `99b11fe1` 已存在。新版 SQLite 交易沒有涵蓋它們。

**承諾投影** — `lanes-events.ts:94–97`、`lanes.ts:418–419,4539,10363–10365`

```ts
promises?.(e.id, obs, ...)
const row = J.write('event', ...)
```

用 SQLite trigger 拒絕 event 寫入，接上只記錄呼叫的 Item writer，建立有期限的 commitment。

```text
reject {
  writes: [{ kind: "self", outcome: undefined }],
  events: 0,
  history: 0
}
```

本地完全沒有這件承諾，Item writer 已經收到建立要求。更新既有承諾也能重現投影顯示 `met`、資料庫仍為 `open`。

**執行佇列** — `lanes.ts:4815–4820,5106–5108,5444–5464`

```ts
queue.set(it.ev.id, it)
runRec(it, 'queued', ...)
```

以 trigger 模擬 run 寫入失敗：

```text
disk full { laneBusy: true, rows: 0, changes: 0, observers: 0 }
```

`pump()` 後續仍從這個 Map 取工作。重開機又會失去這筆未提交的排隊狀態。

**確定程度：跑過證明。外部 writer 使用 mock，沒有向 Onsen 發送。**

## 7. 高｜ledger 已寫成功，watch 卻持續報告過期的承諾

`lanes.ts:316–322`、`lanes-history.ts:80,141–146,279–286`、`watch-work.ts:47–66,96–98`

先成功建立承諾 a，再將「完成 a、新增 b」寫進 ledger，讓 SQLite 索引同步失敗。

寫入端只記警告：

```ts
catch (e) { D?.log('warn', ...) }
```

讀者的 `sync()` 直接返回，`hasLedger()` 只確認有沒有任一筆 ledger 來源。只要舊索引存在，就不會讀取實際更新過的 ledger。

以 trigger 製造同步失敗，重新建立 `WatchWork` 實測：

```text
base [ "a" ]
simulated failure
watch [ "a" ] ledger [ "b" ]
repaired [ "b" ]
```

在寫入端下一次成功同步前，監控會持續把已完成的承諾算進去，漏掉真正的新期限。

**確定程度：跑過證明。**

## 8. 高｜倒數期間，每五秒可能重複解壓數百次歸檔

`lanes-main.ts:494,518–520,543–545,653–655,2068–2070,2146`、`lanes.ts:449,1626–1627`、`lanes-gzip.ts:28,33–40`

程式自己的註解記錄交易台曾有 255 筆 queued，其中 254 筆已經 met 或 dropped。

這些訊息仍在 active Map，對應 event 超過保存期限後進入 gzip。倒數期間，`queuedForNotice` 和 `queuedForOffer` 都在判斷 `owed(r)` 之前呼叫：

```ts
interruptsCountdown(r)
```

該函式立即執行：

```ts
const event = r.event && J().get('event', r.event)
```

每次單點讀取建立新的解壓快取。

我建立 254 筆上述狀態及一筆尚未到期的倒數，計數實際 `gunzipSync` 呼叫，在非 take 模式執行一次真正的 `main.tick()`。

```text
startup undefined boot reads 254 owed 0
tick 254 ms 230
```

這條路徑由五秒計時器觸發。即使完全沒有待交付事項，單次仍同步阻塞 230 毫秒。開機重設倒數也有同樣成本。

**確定程度：跑過證明。耗時為 Linux 實測。**

## 9. 高｜查單一 prompt 實際掃過整批已完成訊息

`lanes-queries.ts:216,225–227`、`lanes-schema.sql:29–35,52–54`、`lanes-main.ts:483,719,727,1791`、`lanes.ts:421–422,7108,7656`

`turnWork()` 查詢指定 prompt，包含主線 Stop，以及持有同行 Call 時重建 `peer_claims` 的路徑。

雖然 schema 有 `rows_by_prompt`，實際查詢透過 `finished` view 執行：

```sql
SELECT id,rec,ts,state,created,n,version,fields,block
FROM finished WHERE rec=? AND prompt=? ORDER BY n
```

本機預設資料庫的查詢計畫：

```text
SEARCH rows USING INDEX rows_by_time (terminal=? AND rec=?)
USE TEMP B-TREE FOR ORDER BY
```

舊版同類查詢使用 `by_prompt (prompt=?)`。新版選到的索引沒有 prompt，必須逐筆回表過濾。

用約 2 KB 的訊息，查不存在的 prompt，九次中位數：

| 尚未歸檔的完成訊息 | 單次同步查詢 |
|---:|---:|
| 5,000 | 10.36 ms |
| 20,000 | 40.38 ms |
| 50,000 | 90.04 ms |

執行 `ANALYZE` 後查詢計畫會改變。這是本機預設統計資料下的結果，正式機 SQLite 3.54.0 的選擇仍待確認。

**確定程度：Linux 跑過證明，macOS 查詢計畫待測。**

## 10. 中高｜舊回合 peer 重送，四個 gzip member 被解壓 1,006 次

`peer-history.ts:20–30,38–45`、`lanes-retention.ts:113–138`、`lanes-gzip.ts:19–28`

舊版 main 正在 `in_turn`，沒有 `peer_claims` 欄位時，會先掃整個 generation 的訊息，再對每個不同訊息 ID 重新讀歷史：

```ts
for (const {change} of history(db,{gen:gen.id,at})) {
  ...
  const m = row('msg', change.id)
```

判斷訊息是否屬於目標 prompt，發生在重新讀取之後。

用同一 generation 下 1,000 筆不同訊息、不同 prompt，全部已歸檔，實際執行 `Journal.peerTurn()`：

```text
blocks { n: 4 }
result in_turn ms 1491 decompress 1006
```

一次重送查詢同步阻塞約 1.49 秒。這個成本會隨該 generation 曾經處理過的訊息數增加。

**確定程度：跑過證明。**

## 11. 中高｜inbox 短暫探測不到 tg，message 工具連已有的快取都可能查不到

`lanes-store.ts:23–46`、`server.ts:2377–2382`、`message-tool.ts:125–126,148–158,189–199`

未設定固定目錄、依賴 `/healthz` 找 tg 的 inbox，每 30 秒重新探測。一次探測失敗就清掉原先成功解析的目錄：

```ts
paired = {error}
```

之後 `readerStatePath()` 拋出 `paired tg state unavailable`。

`message-tool` 使用裸數字查訊息時，即使已經找到本地快取，仍會先查 state。這次例外發生在遠端全文 fallback 的 `try` 之前。

用 mock 模擬探測失敗，預先快取編號 17：

```text
mesh-17  ...known
17       paired tg state unavailable
18       paired tg state unavailable
requests: 0
```

本地 SQLite 損毀也得到 `file is not a database`、`requests: 0`。所以車道降級期間，MCP 雖能提供服務，這個工具仍會失效。

**確定程度：跑過證明。**

## 12. 低｜`created:null` 和明示的 `n` 與舊 fold 不相容

`lanes-store.ts:193–202`、`99b11fe1` 的 `lanes-state.ts:143–147`

舊版逐欄套用時只忽略 `version`：

```ts
if (k === 'version') continue
if (v === null) delete row[k]
else row[k] = v
```

新版另行計算 `created` 和 `n`，並從 fields 移除這兩個欄位。

同一筆 msg 先寫 `created:"early", x:"was"`，再寫 `created:null, n:47, version:321, x:null`。

| 還原方式 | n | created | version |
|---|---:|---|---:|
| 舊版 fold | 47 | 不存在 | 2 |
| 新版 import | 1 | early | 2 |
| 新版 export 後舊版 fold | 47 | 不存在 | 2 |

三者都正確清掉 `x`。`n` 和 `created` 的差異是確定的，但本次範圍內沒有找到目前正式寫入端會產生上述特殊輸入。新版文件也已將 `n` 定為保留欄位。

**確定程度：相容性差異跑過證明，正式資料是否有此輸入待確認。**

---

## 已查過、確認通過的項目

測試環境為 Linux、Bun 1.3.11、SQLite 3.51.2。使用隔離的暫存 HOME 和合成資料，兩種 WAL 模式各跑一次。跨版測試使用 `99b11fe1` 的車道模組產生舊資料。沒有接觸正式機、agent 資料或實際對外發送。審查 worktree 已確認乾淨並移除。

- `lanes-store.test.ts` — 兩種模式各 37 pass、0 fail。
- `lanes-boot.test.ts` — 兩種模式各 3 pass、0 fail。
- `lanes-history.test.ts` — 兩種模式各 12 pass、0 fail，包含四種跨版升級情境。
- `lanes-index.test.ts` — 兩種模式各 8 pass、0 fail。
- `lanes-completed.test.ts` — 兩種模式各 10 pass、0 fail，包含大型資料 RSS 和 heap 測試。
- `message-tool.test.ts` — 兩種模式各 13 pass、0 fail。
- 7,200 筆合成紀錄跨版比對，`lastMain`、session transcripts、resume text、run heads、messageCount、lastMessage、active 集合與一般欄位完全一致。
- 同一批資料經 export、舊版 fold、舊版追加、重新升級，7,201 筆歷史完整，沒有重複套用。
- 正常頂層 null 清欄位、巢狀 null、version 遞增和重開已完成紀錄符合舊版。
- `Journal.write` 在 SQL 執行失敗及延遲外鍵造成 COMMIT 失敗時，記憶體物件與資料庫都維持原狀。
- `Journal.observe` 和 `observeLines` 均在成功提交後執行，失敗交易及開機載入沒有觸發。
- 寫入交易中途 SIGKILL，已提交的 100 個版本保留，第 101 個未提交版本沒有出現。
- `query_only` 讀者使用 READWRITE、禁止 CREATE，不能修改資料或建立資料表。
- 非空 WAL、缺少 SHM 的額外測試，兩種模式均讀回已提交訊息，重建 32,768 bytes SHM，`DELETE` 均被拒絕。
- `LANES_TEST_PERSIST_WAL=1` 確實留下持久 WAL／SHM，空 WAL 可以重用，非空孤立 WAL 和 rollback journal 會阻止覆寫。
- 正常 stage、跨 UTF-8 半行補尾、尾端交易回滾、busy checkpoint 後重試均通過。
- 正常歸檔寫完 gzip 但交易失敗，重試會截去未提交尾巴，沒有重複或漏掉歷史。
- 二次歸檔後可取得最新版本，跨月份及時鐘倒退的歷史仍按照 seq 還原。
- 進行中紀錄、已歸檔的 lastMain、resume、等待中的信箱決策，在正常歸檔後可還原。
- 已知損毀、未知 schema、缺少必要主檔和月檔時，既有降級測試確認 Telegram polling、MCP、inject 和警報回呼仍正常。
- 舊投影背景重建可以續跑，完成後自動恢復車道初始化。
- sonn 類型的 workspace 外 state dir，在 `/healthz` 正常及 agent 身分符合時可以找到正確資料庫。
- 限定審查範圍內，未發現仍以舊 `state.jsonl` 或已移除側索引作為正常線上讀取來源的路徑。