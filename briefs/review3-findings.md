## 審查發現（依嚴重度排序）

### 1. 預搬已偵測到來源遭截斷，下次開機仍會刪掉可恢復的資料，並啟用空庫

**`lanes-store.ts:268–270、299–302、325–331、683–696`、`lanes-state.ts:81–86`**

上一輪第 1、5 件仍有缺口。

`replay()` 每 2,000 筆提交一次，但 `migration` 要等整份來源重播並通過驗證才寫入。

```ts
const result = this.replay(fd,0,end)
verify(path,mark)
this.db.query('INSERT INTO migration VALUES(?,?)').run(resolve(path),mark)
```

`interruptedSnapshot()` 只保留有 `migration` 紀錄的暫存庫，其餘直接 `removeSnapshot(tmp)`。

我用 2,001 件未結事件，在處理最後一筆時將來源截成空檔。預搬正確報錯，但接著呼叫真正的 `lanesInit()` 得到：

```text
stage result Error: state journal truncated below snapshot size
before { committed: 2001, cursors: 0 }
boot true undefined 0 [] private snapshot exists? false
```

另一次在第 2,001 筆前 SIGKILL，再截斷來源，也得到相同結果，當時已有 2,000 筆提交。

車道啟用、未結事件零筆、警報零次，原本可供救援的暫存庫也消失了。

**確定程度：跑過證明。** 正常只追加的來源不會觸發，來源異常時的恢復保護有缺口。

### 2. 降版 export 洗掉不完整的 peer 持有證據，可能讓舊 Call 重新取得回覆資格

**`lanes-store.ts:303–324、781–784`、`peer-history.ts:49–52`**

上一輪第 2 件未完全封住。

具體輸入為 main 持有 Call 424，下一行解除持有的 `peer_claims:null` 少了最後一個 `}`。新版匯入時會記錄 `evidence_gaps`，正確拒絕重送。

但 export 只輸出成功解析的 transition，而且每行補 LF。

```ts
for (const {seq,change} of history(db)) {
  ...
  writeFileSync(fd,JSON.stringify(change)+'\n')
}
```

實測依序經過原版讀取、新版匯入、export、原版讀取、再次升級：

```text
oldRaw Error: incomplete peer claim evidence in state journal
newBefore Error: incomplete peer claim evidence for the submitting turn
oldExported [{ event: "e", item: "i", call: "424", claim: "c" }]
newAfter { call: "424", reply_to: "8888" }
```

完整 JSON 但最後缺 LF 的持有紀錄也重現同樣問題。

**確定程度：跑過證明。** 使用 `99b11fe1` 的實際舊版 reader 和新版 `savedMainCall()`，沒有送出訊息。

### 3. SQLite 局部損壞時，車道可能完全不能寫，健康檢查仍然正常且沒有警報

**`lanes-state.ts:19–25、94–111、127–128`、`lanes-store.ts:191–194、225–227`、`server.ts:4855–4858、6167`**

開機讀取 active rows 和 metadata。transition 數量直接從 `sqlite_sequence` 取得。

```ts
SELECT seq FROM sqlite_sequence WHERE name='transitions'
```

運行中觸發停用的錯誤通知掛在 `onArchiveFailure()`。一般 SQLite 寫入遇到資料頁損壞時，沒有經過這個通知機制。

我建立正常資料庫，checkpoint 後只將 `transitions` 的 B-tree 根頁清零，保留其他表和安裝識別碼，再呼叫 `lanesInit()`。

```text
boot transitions 10 lanes_on true startup undefined []
write SQLiteError: database disk image is malformed
event open SQLiteError: database disk image is malformed
after true undefined 0 0 true
```

最後五個值分別是啟用狀態、啟動錯誤狀態、警報次數、錯誤日誌次數、`lanesHealth().lanes_on`。

**確定程度：跑過證明。** 兩種 WAL 模式均成立。上一輪第 3、4 件處理的空庫和歸檔損毀案例沒有涵蓋這種情況。

### 4. 系統時間往回跳時，壞掉的解除持有紀錄可能被歸到別的 prompt，放行舊 Call

**`lanes-store.ts:303–307`、`peer-history.ts:42–52`**

上一輪第 2 件的另一個缺口。

匯入時，缺口所屬的 prompt 取自當下按提交順序 fold 出來的 `last_main`。查詢時卻先依 `ts<=at` 排除紀錄，再選出該次提交的 prompt。

缺口檢查還要求：

```sql
gen IS NULL OR (gen=? AND prompt IS ?) OR after_seq<?
```

我依提交順序寫入以下紀錄：

- 第 2 秒，prompt `p` 持有 Call 424。
- 第 5 秒，切換到 `next`。
- 時鐘回到第 3 秒，解除持有的紀錄最後一行被截斷。
- 查詢第 4 秒的提交證據。

```text
gap { after_seq: 3, ts: "...03.000Z", gen: "g", prompt: "next" }
torn { call: "424", reply_to: "8888" }
same time, complete { reply_to: "424" }
```

完整解除紀錄會排除 Call，截斷後反而認定仍持有。

**確定程度：跑過證明。** 觸發條件是時間回跳加上不完整紀錄。

### 5. `bound` 寫入回滾後，Claims 已持久化 Item 進入對話，車道卻查不到該回合的工作

**`lanes-main.ts:1587–1594`、`onsen-claims.ts:382–388、565–568`**

`UserPromptSubmit` 先執行：

```ts
receiver?.bind(r.onsen_items, 'main', prompt, g.session_id, ...)
```

接著才 `J().write('msg', r.id, 'bound', ...)`。

`Claims.bind()` 會記下 session、turn 並產生 `in_session` 回報。後續 SQLite 交易失敗無法撤銷這些動作。

使用實際的 `Claims`、本機 spool 替身，透過 SQL trigger 拒絕 `bound`：

```text
SQLiteError: reject
[ [ "i", "in_session", "p" ] ] offered 0
claims persisted true
```

重新開啟 Claims 仍認定 Item 已進入對話，資料庫是 `offered`，`turnWork()` 回傳零筆。

**確定程度：跑過證明。** `99b11fe1` 已有這個呼叫順序。上一輪第 6 件的交易保護沒有涵蓋這條路徑。

### 6. Stream 已成功交付後，`offered` 寫入失敗會造成重複交付，記憶體喚醒計數也會偏高

**`lanes-main.ts:1006、1030–1038`**

先 `await E.offer(...)`，再更新記憶體 `wakeTimes`，最後才寫入 `offered` 和 `handoff_wakes`。

我放入一件 queued handoff，讓本機 stream 替身回傳成功，用 trigger 拒絕 `offered`，解除 trigger 後再次 `pump()`。

```text
SQLiteError: reject
failed [ "one" ] { hour: 1, last_10m: 1 } [] queued
after [ "one", "one" ] { hour: 2, last_10m: 2 } [ 1797590144287 ] offered
```

同一個 delivery ID 交付兩次。記憶體算兩次喚醒，資料庫只留一次，重開機後兩者的限流結果會不同。

**確定程度：跑過證明。** 此順序在正式版已存在，SQLite 交易回滾仍可觸發。

### 7. 第五輪把 Item writer 移到 commit 後，但 writer 失敗會讓已提交的事件失去重試機會

**`lanes-events.ts:96–106、112–115`**

第五輪新引入的失敗路徑。

```ts
const row = J.write('event', ... )!
publish?.()
try { changed?.() } catch {}
```

`publish()` 拋錯時，事件已經提交，`changed()` 也不會執行。呼叫端重試相同事件時，`open()` 直接命中：

```ts
const was = get(id)
if (was) return was
```

我使用真正的事件投影流程，讓 Item writer 替身第一次 `recordItemWrite()` 拋錯：

```text
error Error: write failed db 1 writerCalls 1
retry 1 writerCalls 1
note writerCalls 1
```

事件存在且版本為 1，重試建立和後續 note 都沒有重新呼叫 writer。

**確定程度：跑過證明。** 已證明 writer 拋錯時的行為。正式機 writer 會在哪些故障下拋錯，以及其他背景修復途徑，未越過指定檔案範圍追查。

### 8. 預搬在 pending 連結後被殺，直接執行 catch-up 會回報成功，卻留下無法正常啟動的發布狀態

**`lanes-store.ts:572、581、622–628、759–767`**

上一輪第 5 件仍有一條恢復順序未封住。

我在 `linkSync(tmp,output)` 建立 `state.db.pending` 後立即 SIGKILL，保留 `state.db.pending.publishing`，追加一筆來源，再直接執行 catch-up。

```text
status SIGKILL
catchup { added: 1, count: 2, invalid: 0 }
boot Error: interrupted stage, rerun import and catch-up
retry-stage Error: ENOENT ... state.jsonl
retry-catchup { added: 0, count: 2, invalid: 0 }
boot2 Error: interrupted stage, rerun import and catch-up
```

catch-up 已發布正式庫並將來源改名，卻留下預搬的 `.pending.publishing`。開機一看到這個檔案就拒絕啟用。

**確定程度：跑過證明。** 此案例跳過了文件指定的「先重跑 import」步驟。問題是 catch-up 接受這個狀態並回報成功，之後照錯誤訊息重試也無法恢復。未觀察到資料遺失。

### 9. inbox 初次配對失敗會連帶隱藏仍可讀取的本機承諾、交接及子車道

**`lanes-store.ts:42–51`、`lanes-history.ts:295–307`、`watch-work.ts:53–66`、`message-tool.ts:130–137`、`children-daemon.ts:119–127`、`children-view.ts:239–244`**

上一輪第 7、11 件仍有缺口。

首次探測 tg 失敗後，`paired` 存在但 `dir` 為 undefined，`readerStatePath()` 直接拋錯。

它在 `readLedger()` 和 `recentArchivedLanes()` 的參數求值階段就會拋錯，導致獨立的 `ledger.jsonl`、本機 `state.json` 讀取流程根本沒有執行。

我保留一件有期限的承諾、一件交接、一支有合法 transcript 的子車道，模擬首次探測失敗：

```text
配對失敗前
[["promise"],[2000],"test → me｜handoff｜...ho-42\nhandoff"]
mainKnown true read [ "abc" ]

配對失敗後
[[],[],"查無訊息 ho-42。"]
mainKnown true read null
transcript Error: paired tg state unavailable
```

另外，tg 的 `state.db` 存在但損壞時，`new LaneHistory(...)` 也會在 fallback 前拋錯，同樣讓 watch 的承諾及期限消失。移除合成的壞庫後，原始 ledger 內容立即可見。

**確定程度：跑過證明。** 首次配對失敗的影響持續到重新配對成功。

### 10. 第五輪的數字訊息快取提早返回，會把同號信件誤判成唯一的通話

**`message-tool.ts:153–164、199–201`**

第五輪將原本的：

```ts
if (ref.line && hits.size) return [...hits.values()]
```

改成：

```ts
if (hits.size) return [...hits.values()]
```

如果快取有 call 17，而資料庫舊 run 保存另一位寄件人的 mail 17，裸數字查詢會在掃描資料庫前返回。

```text
id:17      → a → me｜call ... call-body
id:mail-17 → b → me｜mail ... mail-body
```

把同一封信也放進快取後，裸數字查詢才正確回報：

```text
通話和信件都有編號 17，請指定 mesh 17 或 mail-17。
```

相同資料只因儲存位置不同，就會得到不同的消歧結果。pending 命中後的第二個提前返回也有同樣問題。

**確定程度：跑過證明。** 上一輪第 11 件的修法引入。

### 11. 已歸檔且等待中的 resume，每次 take-mode tick 都會重新解壓

**`lanes-main.ts:771–773、788–790、1186、2134`、`lanes-queries.ts:33、235–238`、`lanes-state.ts:170–173`**

`resume` 投影只判斷 `r.resume_claim` 存在。實際 pump 再過濾 waiting：

```ts
J().rows('msg', r => r.resume_claim && !r.resume_claim.waiting, 'resume')
```

`rows()` 取得完整 row 後才執行 predicate，因此已經解壓了最後會被跳過的紀錄。`endClaim()` 也確實允許 done 訊息保留 resume_claim。

合成 25,600 筆已歸檔訊息，每筆約 2 KB，100 個區段各留一件 waiting resume，連續執行真正的 `main.tick()`：

```text
tick ms 210 unzip 100
tick ms 188 unzip 100
tick ms 193 unzip 100
```

較小的四個區段案例同樣每次解壓四段，耗時 10–19 毫秒。這些等待項目全都沒有需要執行的 restore 工作。

**確定程度：跑過證明。** Linux 合成量測。上一輪第 8 件的零解壓測試未涵蓋此狀態。

### 12. 歷史 peer 查詢仍可能解壓整個世代，並把所有解壓內容同時留在記憶體

**`peer-history.ts:23–38、42–43`、`lanes-retention.ts:144–165`**

上一輪第 10 件新增 prompt 索引，但找 main 本身時，仍會逆序尋找所有必要欄位。

```ts
const missing = new Set(fields[rec])
...
if (!missing.size) break
```

舊世代從未寫過 `peer_claims` 時，這個條件永遠無法滿足。每個讀過的區段還會放進整次查詢共用的 `Map<number,Entry[]>`。

我建立同一世代的 25,600 筆 transition，分成 100 個 gzip 區段，每個區段都有 main 更新，最新 prompt 只命中一件訊息。

```text
reads: 100
ms: 389
rssMiB: 372
```

同一資料立即再查仍解壓 100 段，耗時 217 毫秒。

另一組有完整持有證據、每段都有新註冊的資料，查最新時間只讀一段，查最早的 Call 則讀 100 段，耗時 220 毫秒，RSS 增加 162 MiB。

**確定程度：跑過證明。** Linux 合成量測，實際阻塞時間取決於歸檔分布及內容大小。這是歷史查詢路徑。

---

## 查過、確認通過的項目

驗證環境為 Linux、Bun 1.3.11、SQLite 3.51.2。一般與 `LANES_TEST_PERSIST_WAL=1` 兩種模式各有 285 個選定測試通過，另執行上述故障注入。未在 macOS 實測。依白名單限制，`lanes.ts` 本體只透過測試呼叫，上一輪編號依 `docs/state-store-review2.md` 核對。審查 worktree 已確認乾淨並移除。

- **開機 fold**　以同一組 15 筆資料對照 `99b11fe1`，PID 重用、`/clear`、gone 後的 `lastMain`、sessionFiles、resumeTexts、runHeads、messageCount、lastMessage 及完整 snapshot 一致。
- **上一輪 #1**　已完成 pending 或已提交 migration 游標後，來源截斷會保留原件並拒絕啟用。
- **上一輪 #2**　正常時間順序下的半行、缺 LF、跨輪沿用舊持有、降版後雙檔並存及早期 v1 證據檢查通過。
- **上一輪 #3**　VACUUM 空庫、主檔遺失、零長度主檔及其他安裝的合法空庫均拒絕啟用並通知。
- **上一輪 #4**　同長 gzip 交換、暖快取後替換、首次歸檔回滾、rec/id/n 錯配及運行中歸檔損壞警報通過。
- **上一輪 #5**　依文件順序恢復預搬、自動匯入、補尾及硬連結發布的 SIGKILL 測試通過，未發現重複套用。
- **上一輪 #6**　Journal 寫入、event 建立、結案和 run 排隊的 SQL 拒絕測試通過。另注入延遲外鍵造成真正 COMMIT 失敗，兩種 observer 均零次，資料庫與記憶體維持 queued。
- **上一輪 #7**　資料庫仍能開啟但 ledger 索引落後時，watch 和 `readLedger()` 可直接讀來源的新承諾。
- **上一輪 #8**　既有倒數及一般 tick 案例零解壓，254 次相同區段的單點讀取共用一次解壓。
- **上一輪 #9**　`turnWork` 的實際 SQL 使用熱庫及歸檔 prompt 索引，測試查詢計畫沒有全表掃描或額外排序。
- **上一輪 #10**　同一 prompt 的分次設定、改綁、清除及跨 gzip 區段歷史查詢結果正確。
- **上一輪 #11**　sonn 類型的外部 state dir 探測、已確認配對後的短暫失敗、agent 更換失效及遠端全文替身測試通過。
- **上一輪 #12**　明示 `n`、`created:null`、欄位刪除、外來 version、歸檔後重開和 export 交給舊版 fold 的結果一致。
- **歸檔**　進行中列保留、跨月份依 seq 合併、gzip 寫入後交易回滾、殘尾重試、二次歸檔和重新開啟冷列通過。
- **換版**　UTF-8 跨預搬邊界、補尾整筆交易回滾、checkpoint busy 後重試及正常歷史 export 通過。
- **第四輪 WAL**　讀者以 `readwrite:true,create:false` 開啟，`query_only=1`，缺 SHM 時可以重建，DELETE 和 CREATE TABLE 均被拒絕，主檔不存在時不會建立。
- **第四輪 WAL**　持久 WAL 模式下，空 WAL 和 SHM 不阻擋發布，含資料的孤立 WAL 及 rollback journal 仍會阻止覆寫。
- **降級開機**　已涵蓋的啟動故障下，Telegram polling、MCP、`/inject` 和警報替身正常。
- **投影重建**　成功後恢復車道，另注入重建交易失敗，`lanesReady` 正常結束、狀態轉為 failed 並發出一次警報，沒有永久停在 rebuilding。
- **舊檔讀者**　指定範圍內沒有找到仍以已退役的 `state.jsonl` 或四份舊索引作為正常車道狀態來源的讀者。