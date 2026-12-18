# 車道狀態資料庫 v1

車道的即時狀態在 `<STATE_DIR>/lanes/state.db`。上線後只有 tg daemon 寫入。切換前由 importer 建庫。
[lanes-schema.sql](../lanes-schema.sql) 是基礎建庫 SQL。寫入者還需執行 [connectState](../lanes-store.ts)
中的增量 DDL，包含 [archive_evidence 與索引](../lanes-call-evidence.ts)、pending_items 和 quarantined_items。
欄位只用 SQLite 的 INTEGER、TEXT 和 NULL。任務的業務規則仍可參考
[舊版 M1–M5 說明](state-journal.md)。

## 位置與連線

- tg 的 STATE_DIR 來自 `TELEGRAM_STATE_DIR`，預設 `~/.claude/channels/telegram`。嵌入式測試沒有傳 stateDir 時用 LANES_DIR。
- inbox 的 TELEGRAM_STATE_DIR 屬於 inbox 自己。`LANES_TG_STATE_DIR` 可明訂配對 tg 的目錄。
  有 `LANES_TG_PORT` 時，未明訂目錄的 inbox 在開機及每 30 秒查詢本機 tg 的 `/healthz`，
  核對 plugin、agent、絕對路徑 state_dir，使用該目錄下的 `lanes/state.db`。查不到時記 error 並重試，同一 agent 沿用上次核對成功的路徑。
  收到不同 agent 的身分時立即停止使用舊路徑，核對到同一 agent 的新路徑時才替換。
  message 查裸數字時會合併全文快取、待收訊息、狀態與 ledger 的種類。同號 call 和 mail 並存時要求指定
  `mesh N` 或 `mail-N`。剛好 4,000 字的歷史預覽仍可證明種類和編號，不能當全文。遠端回覆也要核對種類。
  已指定種類時可直接使用快取。探測失敗或資料庫損壞時仍可走原有的遠端全文查詢。
  首次未配對只會略過依賴 tg 索引的歷史。watch 和 message 照讀本機 ledger，子車道照讀 state.json 和 transcript。
  未設定配對目錄和連接埠且未啟動探測時才沿用 `<workspace>/.telegram-state`。讀者不會建立資料庫。
- LANES_DIR 通常是工作區的 `.lanes`，裡面的 `state.json` 仍保存車道設定、工作區與討論串。
  inbox、watch、匯出及驗證程式透過 `openState(path,true)` 開啟既有主檔。連線用 SQLITE_OPEN_READWRITE，
  不帶 CREATE，立即設定 `PRAGMA query_only=ON` 禁止 SQL 寫入。讀者不建庫、不升級、不執行搬家。
  macOS 上寫入者已離線時，SQLite 可能需要在目錄內建立 WAL 和 SHM，請保留這項權限。
  查詢跨數個 SELECT 或讀取歸檔時用一個讀交易固定版本。主檔、WAL 和 SHM 放在同一個本機檔案系統。
- 私有目錄 0700，檔案 0600。每個連線設 busy_timeout=5000、foreign_keys=ON、cache_size=-2048、mmap_size=0。
  狀態寫入連線確認 journal_mode=WAL，設定 synchronous=FULL。LaneHistory 的可重建索引連線設 NORMAL。只有本次獨占建立的新檔才能用 BEGIN IMMEDIATE 初始化 schema。
  PRAGMA user_version 必須是 1。遇到無法開啟、損毀或未知版本，回報錯誤並停止，禁止移走或清空主檔再建。
  macOS 用 Bun 所連結的系統 SQLite。所有主檔都保持具名，直到連線關閉。
- 寫入者開機時對 meta 做 `quick_check`，逐表從主樹取首列，另探測 transitions、rows、archived 的最後一列。
  這會碰到每張表的根頁與部分葉頁，無法涵蓋全部資料頁及索引。時間與範圍見[第七輪驗證](state-store-review3.md)。
- SQLite 的 statement 必須讀完或釋放後才可 await。`SQLITE_BUSY` 及其延伸碼（含 `SQLITE_BUSY_SNAPSHOT` 517）
  不鎖庫。Journal 寫入、LaneHistory 同步、待補確認和 resume 查詢在交易或查詢結束後重試一次。
  Hook 只能在外部收據成功前重試整個交易。若仍忙碌，呼叫端會收到錯誤或由週期工作下一輪重試。
  開機遇忙碌等 250 ms 再試，重建投影則等下一批。外部占用寫鎖時仍可能等到 busy_timeout。
- 同一程序的讀寫者偵測到下列錯誤時，管理該庫的 tg 會鎖寫、允許回滾，停用車道並告警一次。
  [判定清單](../lanes-sqlite.ts)包含 `SQLITE_IOERR`（10，含 `SQLITE_IOERR_VNODE` 6922）、
  `SQLITE_CORRUPT`（11）、`SQLITE_FULL`（13）、`SQLITE_CANTOPEN`（14）、`SQLITE_NOTADB`（26）
  及以上各自的延伸碼，另含 `SQLITE_READONLY_DBMOVED`（1032）。無特定錯誤碼時才按磁碟映像或 schema
  損毀的診斷判定。歸檔驗證失敗、狀態欄位無法解碼為 JSON 物件也會鎖寫。獨立程序沒有跨程序通知。
  查詢參數錯誤、約束違反和一般 COMMIT 拒絕不會鎖庫。外部收據已成功的情形另見下方交付規則。
  `/healthz` 立即顯示 `lanes_on=false` 和 `lanes_state=failed`。先保留現場，停止所有讀寫者，核對整套資料再重啟。
  [第六輪驗證](state-store-round6.md)列出各檔案操作的範圍、獨立讀者的行為和 Linux 的 inode 測試。
- 備份時停寫、完成 checkpoint 並關庫後一起備份 state.db、state.db.migrated 和整個 archive 目錄。運行中單獨複製主檔可能遺失 WAL 裡的提交。
  另保存 LANES_DIR 原有的檔案。先還原同一批資料再啟動。

## 全新安裝的判斷

在建立檔案前先檢查整個狀態目錄。只有同時符合下列條件，tg 才能以空庫開始運作。

- 沒有 `state.db`，也沒有 `state.jsonl`。單獨存在合法的舊 JSONL 時只能匯入。
  既有 DB 即使是 0 bytes、可開啟的空 SQLite 或 `VACUUM` 後的空庫，一律禁止初始化。
- 沒有 `state.db.pending`、`state.db.pending.archive`、`state.db.migrated`、其暫存記號、
  `state.jsonl.imported*`、`archive/`、發布硬連結或已提交的搬家紀錄。
  有這些證據也禁止從頭自動匯入。若證據屬於可驗證的中斷發布，按下節續接。
- 正式庫和 pending 都沒有非空 WAL、回滾日誌或不安全的附檔。普通檔案形式的空 WAL 和 SHM 可由 SQLite 重用。

`state_identity(singleton,uuid)` 只有一列，singleton=1。uuid 取 16 個隨機 bytes，存為 32 字元小寫十六進位。
即使從未搬家，首次建立正式庫也會把它同步寫到 `state.db.migrated`，沒有換行。
往後開啟正式庫須核對此值。不要單獨替換主檔、月檔或記號。若把目錄內所有資料與安裝證據一起移走，
本機便無從區別該目錄與全新安裝。識別碼本身也不能偵測整套同一安裝的備份回退。

早期 v1 未使用歸檔的資料庫，寫入者在升級時補建識別碼與歷史查詢欄位。舊的空白 `.migrated`
必須有對應的 migration 紀錄。若已使用不含身分與摘要的舊月檔，新版會停止啟用車道。
升級這類測試版前，先用原版和確定配套的備份核對、匯出完整歷史，再依下方重新升級步驟預搬。
不要替來源不明的 gzip 補簽。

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
   在私有暫存庫的 `import_progress(source,identity,offset)` 先固定絕對路徑、來源指紋和起點 0。
   **只要有這一列便保留快照**，即使第一批尚未提交、offset 仍為 0。重啟會要求續搬，不得以空庫開機。
   每 2,000 筆或約 1 MiB 提交一批，提交範圍包含 transition、證據缺口、解析失敗計數和下一筆的 byte offset。
   原始範圍重播結束且指紋驗證成功後，同一交易寫 migration 並移除 import_progress。按預搬開始時間套用保存期限，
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
   發布前將已關閉的主檔用 hard link 固定為 `state.db.pending.publishing`（預搬）或
   `state.db.publishing`（正式發布），並同步上層目錄。接著建立每個歸檔月檔的 hard link（重試只接受同一 inode），
   同步 archive 目錄。再用不覆寫的 hard link 發布 `state.db`，建立 `state.db.migrated` 記號並同步上層目錄，
   再把來源改名為 `state.jsonl.imported`。若發布後中斷，下次開庫只補相同來源的改名，亦接受舊版
   `dev:ino:size:mtimeMs` 標記。保留同名備份並以 UUID 區分。來源目錄與 LANES_DIR 中的
   `journal-index.sqlite`、`journal-index.v2.sqlite`、`lanes-archive-index.sqlite`、`state.jsonl.peer.sqlite`
   和各自的 -wal、-shm、-journal 改名加 .imported。沒有提供 LANES_DIR 時，daemon 在下一次啟動處理工作區的索引。
4. **開機**只清除可確定未提交資料的空殼，以及已完成發布的同一檔案的多餘名稱。
   任何已提交批次都是救援資料。只要發現已提交的序號、證據缺口、重播進度或 migration，就保留私有庫和來源。
   來源缺失、遭截斷、被替換或驗證失敗時停止並告警。不可啟用空庫。
   自動匯入的同步等待上限為 **120 秒**，逾時強制停止建庫子程序。等待期間 daemon 不能處理 SIGTERM。
   發布、目錄同步及清理時間另計，檔案系統阻塞沒有硬上限。換版應先預搬，避免開機承擔這段等待。
   日誌記錄筆數、毫秒數和解析失敗數。空行、rec 或 id 非字串的行略過，停寫後可解析的無換行尾筆照收。
   `meta.invalid` 記 JSON 解析失敗次數。重送另按每輪的證據判定。
5. **降級**時只有車道停用。Telegram、MCP、`/inject` 繼續服務。
   `/healthz` 顯示 `lanes_on=false`、`lanes_state=failed`，日誌記 error 並呼叫 `sendOpsAlert`。
   實際轉送依既有 `SYSTEM_ALERT_FORWARD` 設定。來源遭截斷、指紋不符、DB 和新 JSONL 並存、
   身分不符或歸檔損毀時，先停寫並保留現場，核對完整的配套備份。不要藉由刪檔解除保護。

### 斷電或 SIGKILL 後如何恢復

保留全部檔案，沿用上面的 `src`、`db` 和同一個來源。下列指令都使用原本的兩個路徑參數。

| 中斷點 | 恢復操作 |
|---|---|
| 預搬尚未建好 pending，或有 `state.db.pending.publishing` 且尚無正式庫 | 重跑 `import`，再停寫執行 `catch-up`。直接補尾會先拒絕。驗證原指紋後從最後提交的行邊界接續。 |
| 舊補尾已發布正式庫卻遺留 `state.db.pending.publishing` | 停寫後重跑 `catch-up`。只有正式庫與該連結是同一 inode、來源紀錄及歸檔驗證成功才清理。衝突時保留全部檔案。 |
| 預搬完成，只有 pending，或補尾交易中斷、checkpoint 遇到 busy | 停寫並關閉讀者，重跑 `catch-up`。開機不會略過 pending。 |
| 出現 `state snapshot in use or directory locking unavailable` | 保留所有檔案，確認暫存庫的讀者與搬家程序已退出，並確認本機檔案系統支援目錄上的 `flock`，再重跑原命令。 |
| 自動建庫在寫入 migration 前中斷 | 尚無提交資料時可重新開機。已有提交時維持停寫，依序重跑 `import`、`catch-up`。舊暫存庫若缺少指紋，須保留原件並人工核對。 |
| 自動建庫已記錄 migration，還沒建立發布硬連結，包含只有子程序被殺的情況 | 保持來源停寫，依序執行 `import`、`catch-up`。開機會保留快照並提示操作。 |
| 自動匯入建立 `state.db.publishing` 後中斷 | 重新開機完成同一份快照的發布。主檔還沒連結時，也可保持停寫，依序執行 `import`、`catch-up`。 |
| 補尾發布月檔、主檔或改名來源時中斷 | 重跑 `catch-up` 或重新開機。已連結主檔時先核對 inode、來源紀錄和月檔，再完成改名和清理。 |

成功後先同步目錄，再移除發布硬連結及同一份快照的暫存名稱。
若清理中斷且暫存檔仍指向已發布的 inode，重跑該階段命令就會完成清理。復原不會採用其他庫的月檔。
若來源已變動而無法驗證，保留來源及所有快照，先核對資料。此時重跑不能跳過驗證。

## 降回 99b11fe 及再次升級

停寫並備份整套資料。沿用上面的 db 和 src 路徑。舊版只讀 JSONL，原來的 .imported 沒有切換後的寫入。

```sh
bun lanes-store.ts export "$db" "$src"
```

若 pending_items 或 quarantined_items 尚有資料，export 會拒絕降版。先補完待寫提醒、核對隔離項目並停寫再匯出。
export 用同一個讀交易依 seq 合併熱庫和月檔，逐行寫入所有 change，包含 wake。
每筆證據缺口依 after_seq 寫一行 `!lanes-evidence-gap [時間或null,是否無法定位]`，包含第一筆之前的缺口。
此行刻意不符合 JSON 語法。99b11fe 的一般 fold 略過它，歷史 Call 則會拒絕不完整證據。
再升級會還原缺口，在原提交位置重新取得 gen 和 prompt。不可清除這些行。匯出的 transition 計數不含缺口。
逐筆驗證連號與 sqlite_sequence 總數，先同步暫存檔才發布，目的檔已存在就拒絕。
確認成功後啟動舊版。舊版寫過的 JSONL 是下一次預搬的來源。再升級前先關閉全部讀寫連線，才把舊庫、附檔、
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
| rows | 唯一鍵 (rec,id)。n 是所有種類共用的首次建立順序，亦為主鍵。created 是首次 ts，允許明示的字串 created 保留來源抵達時間。version 由 1 起每次加一。state、ts、ms 是最近一次值。fields 是合併後的 JSON 物件，排除 rec、id、state、ts、version。n 與 created 有例外時按下方規則儲存。 |
| rows 查詢欄 | terminal 對 msg/done、event/closed、run/exited、main/gone 為 1。lane、event、session_id、thread 和 prompt 分別複製 fields 裡同名字串及 prompt_id。run_ts、run_id 只在已退出且有實際 run 的記錄保存 ts 與字串化的 run。 |
| meta | singleton 固定 1。n 是已發出的最大建立序號，messages 是歷來建立的 msg 數，last_message 是最後一個新 msg 的 n，last_main 是最後註冊的 main id，pid 是該次的數字 PID，invalid 見搬家規則。projection_version、projection_target、projection_cursor 見查詢表重建規則。 |
| sessions | session_id 是目前註冊 PID 曾用的 session 主鍵，transcript 是對應 transcript_path，at_ms 是最後註冊時間。同 PID 的 clear 保留先前 session。 |
| resumes | key 對應仍在等待的 resume 項目，text 是可跨 ACK 與 PID 變動保存的原文。 |
| pending_items | serial 是處理順序，event 是事件 ID，payload 是帶原冪等鍵的完整 ItemWrite。attempts 記錄此筆的拒寫次數，升級時既有列從 0 開始。索引為 (event,serial)。 |
| quarantined_items | id 為隔離編號。保留原 serial、event、payload 和隔離原因 reason。 |
| archive_evidence | 以 transition 的 seq 為主鍵，保存歷史 Call 查詢需要的各次變動，包含顯式 null。 |
| message_refs | ref 是去除 mesh、mail、#、btcc_msg_id 前綴的十進位訊息編號，seq 是原 transition。只對 msg、run 本次的 notif.params.meta.btcc_msg_id 和有 ev 時的 ev、extra、steered 的 btcc_msg_id 或 id 去重建立。 |

每次 `write` 的順序如下。失敗必須回滾並讓呼叫端收到錯誤。

1. BEGIN IMMEDIATE。丟棄 undefined 及呼叫者嘗試覆蓋的 ts、rec、id、state。插入 transitions，
   留給 SQLite 分配 seq。寫入 message_refs。`wake` 到此提交，只通知 lineObservers。
2. 在 rows 和 archived 各自依 rec、id 找前值。若來自 archived，讀取指定 gzip member 的完整 row，並在交易內移除該 archived 指標。
   新列才增加 meta.n。若是新 msg，同時遞增 messages 並把 last_message 設成 n。重開沿用 n、created、version。
3. 淺合併本次欄位，物件或陣列整個替換。頂層 null 刪除該鍵，巢狀 null 原樣保留。忽略外來 version。
   公開列按舊 fold 套用 n 和 created，含明示 null。資料表的 n 固定為原本分配的序號，用於主鍵、投影和 last_message。
   公開 n 不同時把它寫在 fields.n，刪除時存 JSON null。created 是字串時放 created 欄，其他值放 fields.created
   並把欄值設為空字串。解碼先套用 SQL 欄，再套用 fields 的覆寫與刪除，後續更新保留先前的刪除。
   依合併結果計算查詢欄，依 (rec,id) UPSERT rows，版本遞增。相同時間或時鐘倒退仍以版本及 seq 為準。
4. main 的 pid 只看這次 delta。註冊要覆寫 fields.session_started_at 為本次 ts，更新 meta.last_main 和 pid。
   PID 改變時清空 sessions。有 session_id 和 transcript_path 兩個字串才 UPSERT sessions。
   本次明示 resume_items 才整批更新 resumes。每項取 create.body.text、text、舊 key 原文中第一個非 null 值，
   排除空值、withdrawn、superseded。清單為 null 表示清空。
5. 同交易維護下節的查詢表。COMMIT 成功才變更記憶體中的 row、active 集合、lastMain，
   再呼叫 row observers 和 lineObservers。承諾的提醒鍵、完成狀態先在新 obligations 上算好，隨 event 提交。
   外部 Item writer 與 run 的記憶體佇列只在提交成功之後更新。載入與搬家不觸發通知。observer 是唯讀訂閱，異常不撤銷已提交的寫入。

### 交付順序與已知取捨

- 沿用 `99b11fe` 的順序。新 prompt 先寫入本輪狀態，再呼叫 `Claims.bind`，成功後才寫 `bound`。
  若 spool 拒收，不能留下已綁定的 Item。Hook 拉取依序寫入 bound、同步呼叫 Claims.bind、寫入 wake。
  Hook 的兩種資料庫寫入共用一個交易，提交後才更新記憶體、通知訂閱者並交還內容。wake 失敗時仍可重新拉取。
- 串流先呼叫 `offer`，等待期間不持有 SQLite 交易。明確失敗時保持 queued，不算喚醒。
  成功送出 Task 提醒立即寫 done，再檢查世代。同世代才計喚醒，僅將仍為 queued 的列寫成 offered，最後寫 wake。
  保留串流等待期間已收到的 bound 或 done。第七輪的 `pending_offer` 不再建立或讀取。舊庫殘表原樣保留，
  若換版時還有未核對的串流，應先查交付紀錄。重啟不會由意圖推定已送達。

**第三次審查第 5、6 件的取捨**。外部動作無法隨 SQLite 回滾。下表列出交易遭拒時應核對的兩端。

| 已完成的外部動作 | 寫回失敗時可能看到的狀態 |
|---|---|
| Item 已寫入 in_session | prompt 的 bound 遭拒，資料庫仍為 offered。Hook 的 wake 遭拒，整筆拉取回滾，資料庫仍為 queued。 |
| 串流已成功 | offered 遭拒時記憶體可能已計一次喚醒，資料庫仍為 queued。單獨拒絕最後的 wake 時，offered 可能已提交。 |

這些寫回若遭非 BUSY 錯誤拒絕，車道停用並警報一次。即使只是約束拒絕也會停止交付，健康的資料庫仍可獨立讀取。
先保留現場，核對 spool、接收端、世代、訊息 ID 與提交紀錄後再重啟。程序若在外部成功與第一筆寫回之間
被強制終止，可能來不及警報，重啟也可能重送。持續 BUSY 會回報忙碌，外部收據與資料庫仍須核對。

### 提醒的待補與隔離

take 模式有 Item writer 時，提醒與 event 一起提交。提交後才依序交給 spool，接受後才刪除。
重複 open、後續更新、啟動恢復和 dueTick 都能補做。重試同一 open 不增加 event 版本。
writer 已收下但確認交易中斷時會再呼叫相同冪等鍵，外部 writer 必須支援該鍵。

單一 event 依索引取件。全域補寫按 serial 讀取，每批最多 32 筆，每筆處理後檢查 8 ms 預算。
writer 在交易外執行，同批確認合併提交。尚有積壓時讓出事件迴圈，由計時器接續。單次同步寫入和交易本身沒有 8 ms 硬上限。
無法解析或欠缺必要欄位的提醒立即隔離。writer 暫時拒絕時留待重試，同事件的後續操作不得越過它，
其他事件可繼續。連續拒絕三次則隔離。移入隔離區與刪除待補列同交易，提交後每筆記一次錯誤並呼叫一次警報，
保留車道及選單功能。重啟不會再送隔離列。處理時先核對原鍵和 spool 收據，保留原件供追查，避免重複建立提醒。

### 啟動與工作集合

開機先核對已提交的壓縮區段，載入工作集合時只讀 meta、`rows WHERE terminal=0 ORDER BY rec,n`、依 last_main 點查的最後世代，
以及 sqlite_sequence 中 transitions 的累計筆數。不要用 max(seq) 取代累計數，最近的歷史也可能全已搬出。
main 的恢復規則再按需查近期 wake 時間、尚欠的收據、卡片或特定 Item。一般查詢合併 active 與 finished 時按 n 排序。
`all_rows` 是 rows 與 archived 的聯集，`finished` 限 terminal=1。只有 fields 非空的熱資料可直接解碼。

## 已結束列的查詢表

這些表與 rows 共用交易。新舊狀態有任一方為 terminal，先刪除該 n 的舊投影，若新狀態仍為 terminal 再插入。
僅搬往歸檔時保留投影，讓舊的去重、已讀及待辦證據繼續有效。完整判定可與 [lanes-queries.ts](../lanes-queries.ts) 對照。

本輪投影版本為 3。舊庫重建時，同一個歸檔 member 內的列與歷史證據一起處理。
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
| cutReplies、wall、wakes、cards、boundary、resume、items | 分別為 reason=answered_before_cut 或未 done 且有 handled_by、有 wall_since、有 handoff_wakes、有 cards、有 boundary_card、有 resume_claim 且非 waiting、有 onsen_items。陣列看非空。 |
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
  row 展開完整 Row。當公開 n 與 SQL 主鍵不同或已清除時，外層加 ordinal 保存實體主鍵。保留舊版 row 供稽核，當前指標只指向最後一次搬出的版本。
- gzip 使用 RFC 1952 的 FEXTRA，FLG=4。固定 10 bytes header 後依序是 XLEN=59、子欄位 ID 為 ASCII `LS`、
  LEN=55、16 bytes 的資料庫識別碼、7 bytes ASCII 月份及 32 bytes SHA-256。兩個長度是 little endian uint16。
  摘要的輸入依序為設定 FLG 後的固定 10 bytes header，以及完整 DEFLATE 資料和 gzip trailer。
  略過中間共 61 bytes 的額外欄位。讀者逐 byte 另行比對這段內容與資料庫身分、月份及摘要。
- `archive_files(month,end)` 記錄已提交的檔尾 byte offset。首次建立月份先確認沒有陌生同名檔，再獨立提交 end=0。
  `blocks(block,month,start,bytes,first_seq,last_seq,sha256)` 記每個 member 的主鍵、月份、起點、壓縮長度、seq 範圍與小寫十六進位摘要。
  無 transition 時兩個 seq 為 NULL。`archived` 保留查詢欄，以 block 取代 fields，用 n 在解壓後定位 row。
- `block_keys(kind,key,block)` 逐 member 去重，包含每筆的 (rec,id)，註冊另加 (registration,空字串)，
  綁定加 (gen,gen 值)，msg 明示字串 prompt_id 時加 (prompt,prompt_id 值)，訊息加 (message,ref)。只對符合的 member 解壓，仍須逐筆套用條件。
- 寫入者在 BEGIN IMMEDIATE 後檢查檔長。已提交部分短缺或讀取失敗要報錯。檔尾超過 end 是上次未提交的部分，
  首次追加回滾時先比對已寫出的 gzip 標頭和資料庫識別碼、月份前綴，後續追加回滾時先核對最後一個已提交區段。
  通過才截回 end。寫入並 fsync，首次建立也同步目錄。然後更新 end、blocks、block_keys、archived，
  刪除這批 transitions、message_refs 和已結束 rows，最後 COMMIT。失敗回滾，已提交 member 永不改寫。
  SQLite 刪除後的頁面由後續寫入重用，資料庫檔案不會立即縮小。
- 發布與開機時依月份核對區段連續性、檔尾、每個 member 的壓縮內容摘要及標頭，不解壓。
  讀取歷史再逐區段核對才解壓。讀取完整列時另外核對 rec、id 和實體 n，失敗不得寫回。單點查詢每條連線
  只快取一個 member，檔案的裝置、inode、大小、mtime 或 ctime 變動即失效。掃描和巢狀讀取各自保存游標。
  同一程序內的查詢連線若先偵測到損毀，也會通知該庫的寫入者停止車道並發出警報。
- 歷史讀者以同一 SQLite 讀交易取得熱資料及已提交區段。依 seq 合併，可逆序，不能依檔名或時間排序。
  `peerTurn` 先過濾 ts 不晚於提交時間，再依 seq 逆序找最後註冊及個別欄位，顯式 null 阻止沿用更舊值。
  `stateChanges` 是包含歸檔的公開讀取器，message 工具以 ref 逆查，wake-replay 依提交順序重播決策。
  多個 member 的讀者可逐段用普通 gzip decoder，不能只讀檔案第一段。

### 同行 Call 的提交證據

DB 與 JSONL 並存，或路由器尚在重建或已降級，禁止用舊庫重送。搬家遇到壞 JSON 時，在
`evidence_gaps(after_seq,ts,gen,prompt)` 記下前一筆提交序號、可信的行首 UTC 時間、當時的 main 和 prompt。
無法判定時間時存 SQL NULL。可解析但缺 LF 的最後一行仍按舊規則 fold，該輪的 peer 證據則視為尚未完整。
查詢按提交順序核對該輪的缺口。時間只決定有日期的缺口在提交當下是否已發生。
時鐘回跳可能使中間一次換輪不在時間範圍內，仍須按 after_seq 拒絕跨越缺口的舊證據。
日期缺失或無法解析時，凡持有起點不晚於 after_seq，一律拒絕使用該證據，不論 gen 或 prompt。
在缺口之後才取得完整證據的新回合可正常重送。

早期 v1 搬家只計壞行總數。第一次升級時，若能以 migration 指紋核對原檔，逐筆比對原件與已提交的
transitions，只補寫缺口位置，不重播資料。比對結果衝突時停止升級。若原檔已移走或指紋不符，
把升級時的最後一筆 seq 記為證據無法驗證的上界，gen、prompt 和 ts 皆為 NULL。
依賴該範圍內的持有證據時拒絕重送，升級後取得完整證據的新回合仍可重送。任何版本都不以 `meta.invalid` 阻擋重送。

歸檔交易將 main、msg、event 的必要欄位同步投影到 archive_evidence，訊息本文仍留在月檔。
`peerTurn` 在同一個讀交易內依 seq 合併熱庫和投影，無須解壓或保存整個世代。
舊回合沒有 peer_claims 時，從兩側的 prompt 或 gen 索引逐筆查詢，再核對提交時各自的欄位。
候選 ID 最多暫存 128 個，超過後允許重查索引。缺少最新版投影時拒絕查詢，等待重建完成。
倒數檢查只讀 active event。turnWork 直接查兩個 prompt 索引。take 的 tick 只用 resume 投影找可恢復的收據，
先收完本次查詢再等待 receive。仍在 waiting 的收據可經 Item ID 查回，狀態改變後再加入投影。

## 工作區其他歷史

[lanes-history.ts](../lanes-history.ts) 與 [lanes-archive.ts](../lanes-archive.ts) 的附屬表同樣在 state.db，
由 tg 初始化。其他語言僅寫 M1–M5 時不需要更動它們。它們各有獨立來源。
ledger、routing、lanes 待索引量合計達 8 MiB 時，啟動短命的 `bun --smol` 子程序建索引，父程序再同步尾段。

- `src` 的 id 是分段編號，journal 是 ledger、routing 或 lanes，ident 是裝置與 inode，name 是檔名。
  bytes 是完整行邊界，size 和 mtime 是檔案大小與修改時間，tail 是該邊界前最多 96 bytes 的十六進位。
  `life(src,lane,kind,ts,fresh)` 記關閉或新鮮 token 數，`route(src,lane,rule,sender)` 記分流。
- `ledger` 的 id 是順序，src、start、bytes 是來源位置，ms、lane、event、kind 是選取欄。
  record、settles 是更正關係，handoff、msg、promise 是交接、訊息、承諾識別碼。
  watch 和 message 使用索引前先比對 ledger 的分段集合、檔名、dev/ino、大小與 mtime。來源超前、
  被換掉或有分段移除時直接讀來源。唯讀連線不會寫入修補索引。
  `folded` 解析帳本更正，`open_promise(promise,id)` 記未結承諾。這些檔案不包含車道狀態的 transitions。
- `cursor(ino,bytes)` 只追蹤獨立的 lanes-archive.jsonl 車道與討論串資料。lane、thread 的 start、bytes 指向原文，
  其他欄位是同名摘要，indexed_key 是歸檔討論串的路由鍵，closed_at 可由 rotated.at 補足。
  狀態匯出按 rowid 分頁，每頁最多 128 筆，讀完才交給 HTTP 回應。分頁期間不持有同一份讀取快照。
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
兩次獨立匯入的 UUID 必須相異，先各自核對每個 member 的身分及摘要。比較 state_identity 時只逐列比較 singleton，
其餘資料表逐欄核對。輸出時間、筆數和差異數，差異或未完成驗證時以非零結束。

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
一般模式沿用平台預設。以下在 Bun 1.3.11 逐檔執行 59 個相關測試檔，包含四個跨版本案例。

```bash
for mode in 0 1
do
  for file in $(git diff --name-only --relative 99b11fe fa5b0a85 -- '*.test.ts') \
    lanes-{evidence,recovery,hot,countdown,wo131-promise,wo169,wo218,vnode,unarchive,state-file}.test.ts \
    lanes-{delivery-commit,wo200}.test.ts children-view.test.ts \
    lanes-main-{adopt,clear,heldstop}.test.ts watch-work.test.ts keepwarm-local.test.ts \
    onsen-{c5-lanes,item-writes,take}.test.ts state-store-bench.test.ts
  do
    env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
      GIT_ALLOW_PROTOCOL=file LANES_15961_DIR="$OLD_PLUGIN_DIR" LANES_TEST_PERSIST_WAL="$mode" \
      bun --no-env-file test "./$file" || exit 1
  done
done
```

### 熱路徑測量

[第八輪驗證](state-store-review4.md)列出 5,000 筆提醒積壓時的查詢時間、首批數量及計時器延遲。
以空白暫存目錄執行 `bun --no-env-file test-fixtures/state-store-review4.ts` 即可重測。

[倒數、單點讀取、turnWork 與 peerTurn 的時間和查詢計畫](state-store-plans.md#第五輪熱路徑驗證)使用合成資料，
可直接執行 `bun --no-env-file test ./lanes-hot.test.ts` 重現。
[第七輪驗證](state-store-review3.md)另有 100 段歸檔的實測，以及開機 SQLite 檢查與全庫掃描的比較。
前三組用合成資料，開機檢查先把指定來源複製到工作目錄，量測範圍只含完整性檢查。

```sh
for metric in waiting latest early
do
  bun --no-env-file test-fixtures/state-store-review3.ts "$metric" 100
done
bun --no-env-file test-fixtures/state-store-boot-check.ts "$SOURCE_COPY" "$SCRATCH"
bun --no-env-file test-fixtures/state-store-boot-check.ts "$SOURCE_COPY" "$SCRATCH" 2027-06-01
```

要量預搬後大小與熱路徑，使用隔離環境。只在空工作區初始化車道，關閉計時器和網路，再載入工作複本。
batchTick 傳入 0 以免真的到期觸發喚醒。Journal.write 寫合成事件。各量 101 次，輸出首筆、中位數和 p95（毫秒）。
省略日期時用目前時間。傳入無效日期或執行失敗時以非零結束，標出階段和錯誤，省略解析失敗的輸入內容。

```sh
env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
  bun --no-env-file test-fixtures/state-store-bench.ts "$SOURCE_COPY" "$SCRATCH"
env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
  bun --no-env-file test-fixtures/state-store-bench.ts "$SOURCE_COPY" "$SCRATCH" 2027-06-01
```
