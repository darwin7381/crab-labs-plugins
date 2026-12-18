# 第六輪驗證，連線存續、離線量測與 C5 重啟

基準是 `889d7784`。本輪在 Linux 工作站使用 Bun 1.3.11，程序與網路隔離，只連測試替身。
[操作說明](state-store.md)列出搬家、停機、還原及驗證命令。

## 車道庫的檔名與連線

在支援的目錄配置下，檢查 tg、共用讀庫程式、搬家和降版工具的檔案操作後，沒有找到會搬動、
覆寫或解除連結已開啟的正式 `lanes/state.db`、父目錄、`state.db-wal` 或 `state.db-shm` 的程式路徑。
有兩個原本可觸發的缺口。第一，發布或回收暫存庫時，閒置讀者和停在兩筆交易之間的子程序可能仍開著它。
第二，舊索引、輪替來源或降版暫存目錄若放錯東西，改名可能連帶移走整個庫。這兩類操作都已加保護。

此結論限於使用這些入口並遵守單一搬家程序約定的本機安裝。SQLite 自己管理 WAL 和 SHM 的建立、
截斷與最後關庫時的回收。檔案系統鎖屬協作式，無法攔下自行操作檔案的外部程序、未採用鎖的舊工具，
或其他程序在檢查後竄改路徑。手動維護須先關閉所有讀寫者。

| 路徑 | 可能改動的檔案和防護 |
|---|---|
| [開庫和安裝身分](../lanes-store.ts) `connectState`、`recordMigration` | 新主檔只用 `wx` 建立，既有主檔及附檔用 `lstat` 排除符號連結與目錄，附檔也拒絕多重硬連結。核對庫內 UUID 和 `.migrated`。只替換記號，殘留的 `.migrated.tmp` 必須是單一連結的一般檔，重新以 `wx` 建立。拒絕身分不符、空庫或未知版本，保留原物。 |
| [匯入與發布](../lanes-store.ts) `runImport`、`publish` | 自動建庫子程序只能寫私有快照。要求 `wal_checkpoint(TRUNCATE)` 的 busy、log、checkpointed 全為零，再嚴格關庫、取得目錄獨占鎖。用硬連結固定 `.publishing` 和月檔，只能連到尚不存在的正式主檔或 pending。發布失敗不刪正式名稱。 |
| 續接 `stageImport`、`resumePublication`、`recoverPublication` | 可把尚未發布的意圖檔改名為預搬意圖檔。已有發布目標時先比對裝置與 inode、來源紀錄和歸檔。完成後只移除額外名稱。已連上正式庫的讀者使用的路徑都保留。 |
| 清殘檔 `interruptedSnapshot`、`removeSnapshot` | 取得獨占鎖才檢查游標和清檔。保留已提交游標的未發布庫。僅允許私有 `.import-<UUID>` 或 `.pending` 名稱及其附檔，歸檔目錄逐一檢查並移除月檔，遇到子目錄或其他檔名就停止。沒有遞迴刪庫。 |
| `finishImport`、`retireIndexes` | 驗證來源才把一般檔改名加 `.imported`，拒絕把 `state.db` 和其附檔當成日誌。舊索引只處理 `journal-index.sqlite`、`journal-index.v2.sqlite`、`lanes-archive-index.sqlite`、`state.jsonl.peer.sqlite` 與各自的 WAL、SHM、回滾日誌。舊版寫入者及使用這些索引的讀者須先停機。 |
| 降版 `exportState`、[lanes-unarchive](../tools/lanes-unarchive.ts)、[輪替](../journal-files.ts) | 匯出持有讀交易，只發布到不存在的 JSONL，清理自己的 `.export-<UUID>`。舊格式合併處理獨立的工作區檔案，拒絕內含庫、子目錄或連結的降版暫存目錄。輪替及舊檔改名均檢查一般檔。 |
| 重建、壓縮與保留期限 | `LaneStore.rebuildBatch`、[LaneHistory](../lanes-history.ts) 和 [LaneArchive](../lanes-archive.ts) 在原庫透過 SQL 更新表和游標。壓縮車道歷史只換 `lanes-archive.jsonl`。工作區的 [state.json 與暫存資料](../lanes-state-file.ts) 是獨立檔案。[保留期限](../lanes-retention.ts)僅回收核對過的 gzip 月檔未提交尾段。 |
| 隔離與停用 | 狀態庫失敗時只停用車道並保留檔案。[server.ts](../server.ts) 中隔離投遞和損壞設定的路徑限於 inbox 的待送 JSON 及 access.json。[watch-keep](../watch-keep.ts) 寫入 watch-keep.rejected.json。這些路徑不接收車道庫或其目錄。 |

[暫存庫的鎖](../lanes-snapshot.ts)使用同一目錄的 `flock`。開啟私有庫之前取得共享鎖，直到
`close(true)` 成功才釋放。發布、移除或檢查無主快照須持有獨占鎖。檢查游標時由持鎖者直接開庫，
關閉後才回收。鎖無法取得就停止，程序終止由核心釋放。這避免在 SQLite 檔案上另開再關閉一個 fd。
一般正式庫讀寫不需這把鎖。Bun 透過 `bun:ffi` 呼叫本機 libc，工作站驗證了 Linux 分支，Darwin 分支仍待實機確認。

### 讀者遇到 SQLITE_IOERR_VNODE

- [連線處理](../lanes-sqlite.ts)在準備 SQL、執行和逐筆迭代時辨識 `SQLITE_IOERR_VNODE` 或 errno 6922。
  查詢失敗就拋錯，不重播可能已經交出部分結果的查詢。其他 SQLite 錯誤沿原來的路徑處理。
- 同一程序內，以正式庫的絕對路徑找到 [Journal](../lanes-state.ts)。立即拒絕後續寫入，退出目前的 SQL 呼叫後，
  [車道入口](../lanes.ts)設定 `lanes_on=false` 和 `lanes_state=failed`，記錄一次錯誤並呼叫一次
  `stateAlert`。實際轉送依現有 `SYSTEM_ALERT_FORWARD` 設定。停排程，等待執行中的 main pump 和 tick 結束再關閉連線。
  不自動改接路徑下的新庫。保留現場，停讀寫、核對主檔、附檔、記號、歸檔和來源，再以同一套資料重啟。
- 無本機管理者的獨立讀者記錄錯誤並拋出。短命查詢退出時關庫，快取的 LaneHistory 標記失效，
  下次取得時先關舊連線再依開庫規則重開。另一個程序的 tg 不會收到記憶體內的回呼。

### 收尾與故障測試

[lanes-vnode.test.ts](../lanes-vnode.test.ts) 在 Linux 實際改名目錄並放置不同 inode 的主檔。只有在原本
已開啟的檔案和現在的路徑身分不同時，才在 SQLite statement 執行點模擬 Apple 的延伸錯誤。
涵蓋獨立讀連線、逐列 scan、卡在非同步查詢的真實 pump，再檢查沒有送出、只告警一次、禁止再寫且替換檔未動。
同時以 dev/ino 核對四個正式名稱，涵蓋閒置讀者、另一行程清檔、續接、索引、身分、重建和降版。

WO-164 batch 與 WO-218 的清理程序先等 `stopLanes()` 完成，才停止本機替身和移除暫存目錄。
Bun 1.3.11 超過預設 20 個快取查詢時，呼叫 close 後仍曾看到 4 個描述符。本輪讓狀態庫同步準備固定查詢時
可用 128 個快取位置，隨即恢復原上限。[Linux 收尾斷言](../test-fixtures/lanes-shutdown.ts)直接查
`/proc/self/fd`，要求暫存目錄內沒有開啟的檔案。
