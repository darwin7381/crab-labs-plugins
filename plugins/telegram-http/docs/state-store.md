# 車道狀態資料庫 v1

車道的即時狀態在 `<STATE_DIR>/lanes/state.db`。上線後只有 tg daemon 寫入。切換前由 importer 建庫。
[lanes-schema.sql](../lanes-schema.sql) 是建庫時直接執行的 SQL。Rust 可以用 `include_str!` 載入同一份 DDL，
既有檔案直接開啟。欄位只用 SQLite 的 INTEGER、TEXT 和 NULL。任務的業務規則仍可參考
[舊版 M1–M5 說明](state-journal.md)。

## 位置與連線

- tg 的 STATE_DIR 來自 `TELEGRAM_STATE_DIR`，預設 `~/.claude/channels/telegram`。嵌入式測試沒有傳 stateDir 時用 LANES_DIR。
- inbox 的 TELEGRAM_STATE_DIR 屬於 inbox 自己。`LANES_TG_STATE_DIR` 可明訂配對 tg 的目錄。
  有 `LANES_TG_PORT` 時，未明訂目錄的 inbox 在開機及每 30 秒查詢本機 tg 的 `/healthz`，
  核對 plugin、agent、絕對路徑 state_dir，使用該目錄下的 `lanes/state.db`。查不到時記 error 並重試。
  兩者都沒設定才沿用 `<workspace>/.telegram-state`。讀者不會建立資料庫。
- LANES_DIR 通常是工作區的 `.lanes`，裡面的 `state.json` 仍保存車道設定、工作區與討論串。
  inbox、watch、匯出及驗證程式透過 `openState(path,true)` 開啟既有主檔。連線用 SQLITE_OPEN_READWRITE，
  不帶 CREATE，立即設定 `PRAGMA query_only=ON` 禁止 SQL 寫入。讀者不建庫、不升級、不執行搬家。
  macOS 上寫入者已離線時，SQLite 可能需要在目錄內建立 WAL 和 SHM，請保留這項權限。
  查詢跨數個 SELECT 或讀取歸檔時用一個讀交易固定版本。主檔、WAL 和 SHM 放在同一個本機檔案系統。
- 私有目錄 0700，檔案 0600。每個連線設 busy_timeout=5000、foreign_keys=ON、cache_size=-2048、mmap_size=0。
  狀態寫入連線確認 journal_mode=WAL，設定 synchronous=FULL。LaneHistory 的可重建索引連線設 NORMAL。只在空庫用 BEGIN IMMEDIATE 執行 DDL 再 COMMIT。
  PRAGMA user_version 必須是 1。遇到無法開啟、損毀或未知版本，回報錯誤並停止，禁止移走或清空主檔再建。
  macOS 用 Bun 所連結的系統 SQLite。所有主檔都保持具名，直到連線關閉。
- 備份時停寫、完成 checkpoint 並關庫後一起備份 state.db、state.db.migrated 和整個 archive 目錄。運行中單獨複製主檔可能遺失 WAL 裡的提交。
  另保存 LANES_DIR 原有的檔案。先還原同一批資料再啟動。

## 搬家

在 `plugins/telegram-http` 執行。先把 TELEGRAM_STATE_DIR 和 LANES_DIR 指向同一個安裝的狀態目錄和工作區車道目錄。
預留原件、完整新庫、VACUUM 工作檔、壓縮檔與暫時 WAL 的空間。兩次命令都傳正式庫名。一次只跑一個搬家程序。

```sh
export LANES_DIR="$WORKSPACE/.lanes"
src="$TELEGRAM_STATE_DIR/lanes/state.jsonl"
db="$TELEGRAM_STATE_DIR/lanes/state.db"

# 舊版 tg 繼續寫入。等命令成功才停機。
bun lanes-store.ts import "$src" "$db"

# 停止舊版 tg 和會更新舊索引的讀者，確認已關檔。
bun lanes-store.ts catch-up "$src" "$db"
# 成功後啟動新版 tg。
```

1. **線上預搬**。來源必須只追加。`import` 打開來源，固定當時檔尾，只搬到該範圍內最後一個 LF。
   每 2,000 筆或約 1 MiB 提交一批到同目錄私有暫存檔。完成 fold 後，按預搬開始時間套用保存期限，
   有過期資料時先歸檔再 VACUUM。checkpoint、關庫後才建立 `state.db.pending`。同名加 `.archive` 的目錄
   存放待發布的壓縮檔，必須與 pending 一起保存。補尾可重新開啟這些列。補尾本身不跑整庫清理。
   不發布正式庫、不改名來源或舊索引。正式庫或 pending 已存在、目的地有非空 WAL 或回滾日誌時拒絕覆寫。
   `migration(source,identity)` 的 source 是來源絕對路徑。identity 格式為 `dev:ino:offset:pending:sha256`，
   offset 是下一筆的 byte offset，摘要是緊鄰它之前最多 65,536 bytes 的 SHA-256 小寫十六進位。
   起始檔尾有半行時另加 `:size:sha256`，保護當時檔尾的同長度視窗。半行留到補尾再讀。
   這些檢查無法偵測視窗外的原地改寫。
2. **停寫補尾**。`catch-up` 要求同一路徑、dev、ino，長度至少達到原始範圍且摘要相同。
   不符時報錯，保留 pending 和來源，不會自動重搬。先確認哪份來源完整，再決定是否把舊 pending 及其附檔
   另存後重新預搬。補尾只從 offset 讀到停寫後的檔尾，要求檔案保持不變。所有新增資料及最終標記
   `dev:ino:size:mtimeNs:sha256` 一起提交。交易中斷可重跑，提交後到發布前中斷可對未變的來源重試發布。
   使用相同的寫入規則，沒有 observer 或外部動作。Bun 1.3.11 搬家期間暫時提高 SQL 查詢快取上限，
   讓關庫時能釋放全部語句，離開同步搬家程序時復原。
3. **發布與留存**。預搬、補尾及完整匯入都要求 `PRAGMA wal_checkpoint(TRUNCATE)` 回報
   `busy=0, log=0, checkpointed=0`，`close(true)` 成功，關庫後 WAL 不存在或為 0 bytes。
   macOS 可保留空 WAL 與 SHM，SHM 只存可重建的索引。若有讀交易擋住 checkpoint，先關讀者再重試補尾，
   保留 pending 及其 WAL。成功發布後才移除 pending、其 SQLite 附檔與暫存歸檔。
   發布時先用 hard link 發布每個歸檔月檔（重試只接受同一 inode），
   同步 archive 目錄。再用不覆寫的 hard link 發布 `state.db`，建立 `state.db.migrated` 記號並同步上層目錄，
   再把來源改名為 `state.jsonl.imported`。若發布後中斷，下次開庫只補相同來源的改名，亦接受舊版
   `dev:ino:size:mtimeMs` 標記。保留同名備份並以 UUID 區分。來源目錄與 LANES_DIR 中的
   `journal-index.sqlite`、`journal-index.v2.sqlite`、`lanes-archive-index.sqlite`、`state.jsonl.peer.sqlite`
   和各自的 -wal、-shm、-journal 改名加 .imported。沒有提供 LANES_DIR 時，daemon 在下一次啟動處理工作區的索引。
4. **開機**。清除中斷留下的 `state.db.import-<UUID>`、其 SQLite 附檔與私有暫存歸檔。
   只有 JSONL 或 JSONL 加未發布 pending 時，保留 pending，從原件自動完整匯入。
   自動匯入的同步等待上限為 **120 秒**，逾時強制停止建庫子程序。等待期間 daemon 不能處理 SIGTERM。
   發布、目錄同步及清理時間另計，檔案系統阻塞沒有硬上限。換版應先預搬，避免開機承擔這段等待。
   日誌記錄筆數、毫秒數和解析失敗數。空行、rec 或 id 非字串的行略過，停寫後可解析的無換行尾筆照收。
   `meta.invalid` 只計 JSON 解析失敗，僅供診斷。peer-retry 另外核對該輪實際證據。
5. **保護與復原**。沒有正式庫，卻有 `.imported`、`.migrated`、archive、非空 WAL 或回滾日誌，
   或僅剩 pending 而無來源，禁止空庫啟動。正式庫和新 JSONL 並存時，除完全符合中斷發布標記的原件外也拒絕。
   讀庫、驗證歸檔長度或搬家失敗，只有車道停用，Telegram、MCP、`/inject` 繼續服務。
   `/healthz` 顯示 `lanes_on=false`、`lanes_state=failed`，日誌記 error 並呼叫 `sendOpsAlert`。
   實際轉送依既有 `SYSTEM_ALERT_FORWARD` 設定。停寫並保留現場，先還原完整配套備份或核對兩份歷史，再重啟。
   沒有來源及任何搬家痕跡的全新安裝才可建立空庫。單獨的 SHM 或空 WAL 可由 SQLite 重用。

## 降回 99b11fe 及再次升級

停寫並備份整套資料。沿用上面的 db 和 src 路徑。舊版只讀 JSONL，原來的 .imported 沒有切換後的寫入。

```sh
bun lanes-store.ts export "$db" "$src"
```

export 用同一個讀交易依 seq 合併熱庫和月檔，逐行寫入所有 change，包含 wake。
逐筆驗證連號與 sqlite_sequence 總數，先同步暫存檔才發布，目的檔已存在就拒絕。
確認成功後啟動舊版。舊版寫過的 JSONL 是下一次預搬的來源。再升級前把舊庫、附檔、
.migrated、.imported、archive 和 pending 整套另存，讓新庫及月檔有乾淨目的地，再執行 import 和 catch-up。
不要把新 JSONL 疊加到舊庫。若已發生分叉，保留兩邊並先核對缺少的紀錄。
`tools/lanes-unarchive.ts` 只處理獨立的 LANES_DIR 舊格式。

## 欄位與交易

所有時間字串用 UTC ISO 8601，固定毫秒和 Z。ms 與 at_ms 是 Unix 毫秒。計數、版本、序號及 byte offset
使用 SQLite 的 64 位元整數，與 Bun 互通範圍為 0 到 2^53−1。id 一律當字串。JSON 以 UTF-8 TEXT 存放，
保留未知欄位。布林投影用 0、1，缺值用 SQL NULL。JSON 內的 null 另有下述清除語義。

| 表 | 欄位與意義 |
|---|---|
| transitions | seq 是 AUTOINCREMENT 提交順序。ts、ms 是本次時間。rec、id、state 是種類、識別碼與寫入狀態。fields 是本次其餘欄位的 JSON 物件，包含顯式 null。registration 只在 main 這次帶非 null pid 時為 1。gen 只取 msg 本次帶的字串 gen。 |
| rows | 唯一鍵 (rec,id)。n 是所有種類共用的首次建立順序，亦為主鍵。created 是首次 ts，允許明示的字串 created 保留來源抵達時間。version 由 1 起每次加一。state、ts、ms 是最近一次值。fields 是合併後的 JSON 物件，排除 rec、id、state、ts、n、version、created。 |
| rows 查詢欄 | terminal 對 msg/done、event/closed、run/exited、main/gone 為 1。lane、event、session_id、thread 和 prompt 分別複製 fields 裡同名字串及 prompt_id。run_ts、run_id 只在已退出且有實際 run 的記錄保存 ts 與字串化的 run。 |
| meta | singleton 固定 1。n 是已發出的最大建立序號，messages 是歷來建立的 msg 數，last_message 是最後一個新 msg 的 n，last_main 是最後註冊的 main id，pid 是該次的數字 PID，invalid 見搬家規則。projection_version、projection_target、projection_cursor 見查詢表重建規則。 |
| sessions | session_id 是目前註冊 PID 曾用的 session 主鍵，transcript 是對應 transcript_path，at_ms 是最後註冊時間。同 PID 的 clear 保留先前 session。 |
| resumes | key 對應仍在等待的 resume 項目，text 是可跨 ACK 與 PID 變動保存的原文。 |
| message_refs | ref 是去除 mesh、mail、#、btcc_msg_id 前綴的十進位訊息編號，seq 是原 transition。只對 msg、run 本次的 notif.params.meta.btcc_msg_id 和有 ev 時的 ev、extra、steered 的 btcc_msg_id 或 id 去重建立。 |

每次 `write` 的順序如下。失敗必須回滾並讓呼叫端收到錯誤。

1. BEGIN IMMEDIATE。丟棄 undefined 及呼叫者嘗試覆蓋的 ts、rec、id、state。插入 transitions，
   留給 SQLite 分配 seq。寫入 message_refs。`wake` 到此提交，只通知 lineObservers。
2. 在 all_rows 依 rec、id 找前值。若來自 archived，讀取指定 gzip member 的完整 row，並在交易內移除該 archived 指標。
   新列才增加 meta.n。若是新 msg，同時遞增 messages 並把 last_message 設成 n。重開沿用 n、created、version。
3. 淺合併本次欄位，物件或陣列整個替換。頂層 null 刪除該鍵，巢狀 null 原樣保留。呼叫者不能指定 n 或 version。
   依合併結果計算查詢欄，依 (rec,id) UPSERT rows，版本遞增。相同時間或時鐘倒退仍以版本及 seq 為準。
4. main 的 pid 只看這次 delta。註冊要覆寫 fields.session_started_at 為本次 ts，更新 meta.last_main 和 pid。
   PID 改變時清空 sessions。有 session_id 和 transcript_path 兩個字串才 UPSERT sessions。
   本次明示 resume_items 才整批更新 resumes。每項取 create.body.text、text、舊 key 原文中第一個非 null 值，
   排除空值、withdrawn、superseded。清單為 null 表示清空。
5. 同交易維護下節的查詢表。COMMIT 成功才變更記憶體中的 row、active 集合、lastMain，
   再呼叫 row observers 和 lineObservers。載入與搬家不觸發通知。observer 是唯讀訂閱，異常不撤銷已提交的寫入。

開機只讀 meta、`rows WHERE terminal=0 ORDER BY rec,n`、依 last_main 點查的最後世代，
以及 sqlite_sequence 中 transitions 的累計筆數。不要用 max(seq) 取代累計數，最近的歷史也可能全已搬出。
main 的恢復規則再按需查近期 wake 時間、尚欠的收據、卡片或特定 Item。一般查詢合併 active 與 finished 時按 n 排序。
`all_rows` 是 rows 與 archived 的聯集，`finished` 限 terminal=1。只有 fields 非空的熱資料可直接解碼。

## 已結束列的查詢表

這些表與 rows 共用交易。新舊狀態有任一方為 terminal，先刪除該 n 的舊投影，若新狀態仍為 terminal 再插入。
僅搬往歸檔時保留投影，讓舊的去重、已讀及待辦證據繼續有效。完整判定可與 [lanes-queries.ts](../lanes-queries.ts) 對照。

規則改版要同步提高 `lanes-store.ts` 的 projectionVersion 和建庫 SQL 的初值。舊 v1 缺欄位時以版本 0 補齊。
`meta.projection_version` 低於程式版本才重建，較高則拒絕啟用車道。重建期間 `/healthz` 顯示
`lanes_state=rebuilding`，車道等待，依賴投影的 Journal 查詢明確回報重建中。完成後自動繼續初始化。
每批處理最多 64 筆熱列或一個歸檔 member，間隔 5 ms。舊 member 的列只有當 archived 仍指向該 block 才採用。
projection_target 記目標版本，projection_cursor 非負時記上一個熱列 n，負值為 −(已處理 block + 1)。
游標隨該批變更一起提交。相同目標可續跑，目標改變則從頭重建，完成才更新 projection_version。

- `waiting_events(n,body)` 只保留仍有待決卡的結案事件完整 Row JSON。配合 tagged 的 waiting 鍵及記憶體內的開放事件，
  每秒檢查和交接清單重畫都不解壓。曾納入批次的卡只查 batched 鍵。recent 限熱表最後 128 個結案列及進行中列。
  兩秒狀態查詢從進行中的事件判斷佇列，舊 run 用索引中的時間和 run id。明確歷史查詢仍可讀回完整歸檔。
- `handoff_wakes(n,at_ms)` 每個已完成 msg 的 handoff_wakes 陣列元素一列。只查最近一小時，再合併 active。
- `shown(event,version,n)` 每個 done digest 的 events 物件中每一組 event id 與版本，n 是該 digest。查 max(version)。
  暫時 offered、bound 的 digest 只在記憶體參與已讀判定。
- `news(n,event,threshold,visible,pending)` 只記 version 大於 main_seen（預設 0）的結束 event。
  threshold 在 stopped_delivery 為真時為 1，其他取 version。visible 表示 owner 非 main，無其他 episode 主件，
  且沒有 repeat_of 或仍有 obligations。pending 等於 threshold 大於該事件已展示的最高版本（預設 0）。
  shown 的插入與刪除由 SQL trigger 更新 pending。
- `matters(subject,met,n)` 取 class 非 joey 的 event，逐一收入 kind=joey、state=met、有 subject 的 obligation，
  met 是字串 met_at 或空字串。同一 subject 以 met 再 n 降序取第一筆。
- `tagged(tag,n)` 是多值欄位與條件查詢的反向鍵。每一對只記一次。下表列出產生規則。
  以冒號串接前綴和值，數值使用十進位，JSON 鍵使用緊湊 UTF-8 JSON，保留陣列順序與值型別。

| tag 或前綴 | 取值 |
|---|---|
| waits、waiting | 有 waits 或 batch。waiting 限開放 batch 或存在未 decided 且未 checked 的 wait。 |
| proposals、openProposals | 有提案，後者要求至少一筆沒有 decision。 |
| cutReplies、wall、wakes、cards、boundary、resume、items | 分別為 reason=answered_before_cut 或未 done 且有 handled_by、有 wall_since、有 handoff_wakes、有 cards、有 boundary_card、有 resume_claim、有 onsen_items。陣列看非空。 |
| promises、receipts | obligations 有 self 或 level=commitment、有 kind=receipt。 |
| pendingItemReceipts、refusedReceipts | 前者有 onsen_items 且收據為 open、requested 或 handed。後者有 met 收據由 receipt 或 btcc-receipt 寫入，ref 存在且 schedulerAnswerOk 回報失敗，依 [lanes-boundary.ts](../lanes-boundary.ts) 的 HTTP 狀態與已完成判定。 |
| msg 的 item、check | onsen_items 的 onsen_item_id、task_checks 每個元素的 JSON。 |
| digest 的 card、boundary、shown-proposal | cards 的數字、boundary_card、proposals 各 id。 |
| event 的 summary、sender | 有 thread 且 visible 時用 thread。sender 用 thread，要求 from 存在且非 main、router、joey。 |
| event 的 proposal、receipt、batched、decision、btcc、event-item | proposal.id、receipt obligation 的 run_id、batch.cards 的數字、decision_mail_id、btcc_msg_id、onsen_item_id。 |
| event 的 wait、told-by | waits 的 mail_id，及有 told_at 時的 told_by。 |
| event 的 open-peer、peer-quote | 有 thread 且 peer obligation 的 owner=main。open 時收入 to，另逐一收入 req、sent 存在時的 JSON 陣列 [to,ref]。 |
| run 的 run、run-item | event 和 ev、extra、steered 內的 id，以及這些事件內 onsen_items 的 onsen_item_id。 |

## 每小時歸檔與讀回

`LANES_STATE_RETENTION_DAYS` 預設 30，必須是有限正數。預搬、開機後兩分鐘和其後每小時由 tg 選 ms 嚴格小於現在減 N×86,400,000 的
transitions，以及同條件且 terminal=1 的 rows。缺有效時間的列留庫。每類每批最多 256 列，fields 累積達 1 MiB 後停，
允許單筆超過。daemon 每批之間讓出事件迴圈 25 ms。這個期限與工作區的 LANES_ARCHIVE_DAYS 相互獨立。

- 依 UTC 月份寫入 `<STATE_DIR>/lanes/archive/transitions-YYYY-MM.jsonl.gz`，每批每月一個獨立 gzip member。
  每行是 `{"seq":整數,"change":{...}}` 或 `{"row":{...}}`。change 展開本次 delta 與 ts、rec、id、state，
  row 展開完整 Row，包含 n、version、created。保留舊版 row 供稽核，當前指標只指向最後一次搬出的版本。
- `archive_files(month,end)` 記錄已提交的檔尾 byte offset。首次建立月份先確認沒有陌生同名檔，再獨立提交 end=0。
  `blocks(block,month,start,bytes,first_seq,last_seq)` 記每個 member 的主鍵、月份、起點、壓縮長度與 seq 範圍。
  無 transition 時兩個 seq 為 NULL。`archived` 保留查詢欄，以 block 取代 fields，用 n 在解壓後定位 row。
- `block_keys(kind,key,block)` 逐 member 去重，包含每筆的 (rec,id)，註冊另加 (registration,空字串)，
  綁定加 (gen,gen 值)，訊息加 (message,ref)。只對符合的 member 解壓，仍須逐筆套用條件。
- 寫入者在 BEGIN IMMEDIATE 後檢查檔長。已提交部分短缺或讀取失敗要報錯。檔尾超過 end 是上次未提交的部分，
  重試先截到 end。寫入並 fsync，首次建立也同步目錄。然後更新 end、blocks、block_keys、archived，
  刪除這批 transitions、message_refs 和已結束 rows，最後 COMMIT。失敗回滾，已提交 member 永不改寫。
  SQLite 刪除後的頁面由後續寫入重用，資料庫檔案不會立即縮小。
- 歷史讀者以同一 SQLite 讀交易取得熱資料及已提交區段。依 seq 合併，可逆序，不能依檔名或時間排序。
  `peerTurn` 先過濾 ts 不晚於提交時間，再依 seq 逆序找最後註冊及個別欄位，顯式 null 阻止沿用更舊值。
  `stateChanges` 是包含歸檔的公開讀取器，message 工具以 ref 逆查，wake-replay 依提交順序重播決策。
  多個 member 的讀者可逐段用普通 gzip decoder，不能只讀檔案第一段。

## 工作區其他歷史

[lanes-history.ts](../lanes-history.ts) 與 [lanes-archive.ts](../lanes-archive.ts) 的附屬表同樣在 state.db，
由 tg 初始化。其他語言僅寫 M1–M5 時不需要更動它們。它們各有獨立來源。
ledger、routing、lanes 待索引量合計達 8 MiB 時，啟動短命的 `bun --smol` 子程序建索引，父程序再同步尾段。

- `src` 的 id 是分段編號，journal 是 ledger、routing 或 lanes，ident 是裝置與 inode，name 是檔名。
  bytes 是完整行邊界，size 和 mtime 是檔案大小與修改時間，tail 是該邊界前最多 96 bytes 的十六進位。
  `life(src,lane,kind,ts,fresh)` 記關閉或新鮮 token 數，`route(src,lane,rule,sender)` 記分流。
- `ledger` 的 id 是順序，src、start、bytes 是來源位置，ms、lane、event、kind 是選取欄。
  record、settles 是更正關係，handoff、msg、promise 是交接、訊息、承諾識別碼。
  `folded` 解析帳本更正，`open_promise(promise,id)` 記未結承諾。這些檔案不包含車道狀態的 transitions。
- `cursor(ino,bytes)` 只追蹤獨立的 lanes-archive.jsonl 車道與討論串資料。lane、thread 的 start、bytes 指向原文，
  其他欄位是同名摘要，indexed_key 是歸檔討論串的路由鍵，closed_at 可由 rotated.at 補足。
- `peer-deliveries.sqlite` 由 tg 和 inbox 在實際交付時各自記錄每個 agent、session、peer 的 Onsen id 與 bound_at。
  它包含狀態表無法推知的收件證據，兩個程序都需要寫入，故維持獨立。舊的 peer_cursor、peer_change 已移除。

## 離線驗證

工作站的 [Bun 1.3.11 查詢計畫](state-store-plans.md) 列出 get、recent、tag scan、lastRunHead 和 batchTick 的完整 SQL 與索引。

用 99b11fe 的 plugins/telegram-http 作為 OLD_PLUGIN_DIR，兩邊都要能載入相依套件。SCRATCH 指向可寫入、
空間足夠的私人測試目錄。驗證程式只複製來源，在隨機子目錄執行匯入與比對，正常結束時移除該子目錄。
最後一個參數是模擬搬家日期，省略時用目前時間。下列命令從新版本的 plugins/telegram-http 執行。

```sh
TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null bun --no-env-file test-fixtures/state-store-check.ts \
  "$OLD_PLUGIN_DIR" "$SOURCE_COPY" "$SCRATCH" 2027-06-01
LANES_15961_DIR="$OLD_PLUGIN_DIR" TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null bun test lanes-history.test.ts
TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null bun test lanes-store.test.ts
```

第一個命令讓 99b11fe 讀取 export 的檔案，逐列比較舊版 fold 與新庫的所有欄位、未完集合、lastMain 和訊息計數，再按原始順序核對每筆 change。
每個差異輸出類別及從 1 開始的序號，另以 0 表示整體計數或 lastMain。任何差異或執行中斷都以非零結束。
中斷時印出階段、錯誤及堆疊，隱去 JSON 解析錯誤可能引用的原文。
第二個命令包含四個從舊版啟動再換新版的測試，沒有指定舊版目錄時略過。第三個命令包含交易中 SIGKILL、
讀取快照和跨語言測試，後者使用 Python 3 標準庫的 SQLite。

要比較兩階段和一次停機全搬，用下列指令。將要測的 Bun 放在 PATH 第一位。需要 Python 3、至少 10,001 行的
大型來源和可容納一份來源、兩個資料庫與 WAL 的私人暫存空間。

```sh
python3 test-fixtures/state-store-live-check.py "$SOURCE_COPY" "$SCRATCH" --interval-ms 25
```

驗證只操作暫存目錄中的複本。先留出最後 10,000 行，等第一批寫入 WAL 後，預設每隔 25 毫秒追加 50 行。
舊版的第三個位置參數仍可指定毫秒數。匯入提前完成時會按已寫入的比例建議較短的間隔，0 表示連續追加。
檢查 pending 位移後，停寫並執行 catch-up，再用相同複本做一次完整離線匯入。
Python 負責追加和計時，`state-store-live-verify.ts` 用 Bun 以主鍵順序逐欄核對全部資料表，無主鍵時按 rowid 排序。
輸出時間、筆數和差異數，差異或未完成驗證時以非零結束。

### 比較 macOS 和 Linux 的 WAL 行為

在 `plugins/telegram-http` 執行，使用空白暫存目錄中的合成資料，不需提供狀態庫或 JSONL。

```sh
CRAB_LABS_PLUGINS_ENV=/dev/null bun --no-env-file --no-install test-fixtures/macos-sqlite-repro.ts
```

先看 SQLite 預設、強制持久化和關閉持久化三次 checkpoint 與關庫後的附檔大小，`null` 表示檔案不存在。
接著測試原生 READONLY 在附檔齊全及缺少時的讀取結果。最後確認沒有附檔時 `openState` 仍讀到一列、
`queryOnly=1`、`writeBlocked=true`、`createdMissing=false`。原生 READONLY 的結果依平台而異。

在上述兩個比對指令前加 `LANES_TEST_PERSIST_WAL=1` 即可模擬持久 WAL。每個 Bun 狀態庫連線都會呼叫
`fileControl(SQLITE_FCNTL_PERSIST_WAL, 1)`，包含匯入子程序、待發布庫、讀者及測試 daemon。
一般模式沿用平台預設。以下在 Bun 1.3.11 逐檔執行本次搬家涉及的 37 個測試檔，包含四個跨版本案例。

```sh
for mode in 0 1
do
  for file in $(git diff --name-only --relative 99b11fe fa5b0a85 -- '*.test.ts')
  do
    env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
      GIT_ALLOW_PROTOCOL=file LANES_15961_DIR="$OLD_PLUGIN_DIR" LANES_TEST_PERSIST_WAL="$mode" \
      bun --no-env-file test "./$file" || exit 1
  done
done
```

### 熱路徑測量

要量預搬後大小與熱路徑，使用隔離環境。只在空工作區初始化車道，關閉計時器和網路，再載入工作複本。
batchTick 傳入 0 以免真的到期觸發喚醒。Journal.write 寫合成事件。各量 101 次，輸出首筆、中位數和 p95（毫秒）。

```sh
env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
  bun --no-env-file test-fixtures/state-store-bench.ts "$SOURCE_COPY" "$SCRATCH" 2027-06-01
```
