# 第九輪驗證紀錄

2026-12-18 工作站 Linux，Bun 1.3.11（af24e281），SQLite 3.51.2。對照
[第五次審查](../../../briefs/review5-findings.md)的 `5a2fabac`，分支上的 `3c0303a9` 只增加工作說明。
下列行號指程式版 `215c5426`。操作及故障處置見[狀態庫文件](state-store.md)。

## 寫入連線盤點

掃描專案的 `new Database`、`openObserved`、`openState`、`connectState`、各 Store 與索引的建構點，
以及搬家命令和子程序。以下限正式程式的 state.db，包含它發布前的名稱。計數按 SQLite 實例，讀者即使
用 READWRITE 開檔，仍立即設 query_only=ON。程式路徑均相對於 plugins/telegram-http。

| 入口 | 5a2fabac | 第九輪 |
|---|---|---|
| SQLite 開檔 | lanes-store.ts 68、85、105 → lanes-sqlite.ts 68 | lanes-store.ts 68、122、142 → lanes-sqlite.ts 86。唯一的原生建構點。一般寫入先在 lanes-snapshot.ts 22 取得目錄鎖。 |
| Journal、LaneStore | lanes.ts 464 → lanes-state.ts 100 → lanes-store.ts 217，獨立寫入連線 | lanes.ts 464 → lanes-state.ts 105 → lanes-store.ts 266、92。stateHandle 依實體目錄和檔名取得共用寫入連線。 |
| LaneHistory | lanes.ts 325、473 → lanes-history.ts 30、280，額外一條 NORMAL 連線 | lanes.ts 324、473 → lanes-history.ts 31、273，同一個 Database，FULL。停用後晚到的查詢不能重開寫入者。 |
| 大量歷史建索引 | lanes-history.ts 285–297，達 8 MiB 另起 bun --smol 子程序開寫入連線 | 移除子程序。啟動時在同一 JS 執行緒同步建索引，首次建大索引可能增加開機時間。 |
| LaneArchive | lanes.ts 1187、1226 → lanes-archive.ts 79，額外一條寫入連線 | lanes.ts 1196、1235 → lanes-archive.ts 80，同一個 Database。 |
| 搬家、補尾、發布恢復 | lanes-store.ts 660、664、754、771、774、922，runImport 以 LaneStore 開啟快照或已連結的正式檔 | lanes-store.ts 708、714、805、826、830、976。先取目的地鎖，未發布檔另受快照鎖保護。恢復已連結的正式檔在同一把目的地鎖下開啟，strict close 後才交給常駐連線。 |
| 自動搬家 | lanes-store.ts 855、862 → lanes-auto-import.ts | lanes-store.ts 908、915。保留 120 秒可強制中止的子程序，只能寫專用 .import-UUID。正式庫尚未開啟，父程序持有目的地鎖，負責發布。 |
| export | lanes-store.ts 956，查詢連線，未排除 daemon | lanes-store.ts 1011、1015，先取相同的目的地鎖，仍只開 query_only 讀者。 |

第八輪常態有兩條寫入連線，使用歸檔時會有第三條。原本的建索引子程序只在大量補建時短暫存在。
本輪常態為 **一條**，沒有例外。retention、投影重建、peer_claims、pending_items 和 quarantined_items
直接使用 Journal 交給它們的連線。Claims 自身的 claims.json 和外部 spool 無法參與 SQLite 回滾。

查詢入口包括 peer-history.ts 27、lanes-retention.ts 174、lanes-archive.ts 55、lanes-history.ts 的
readLedger、inbox、唯讀 Journal、匯出與驗證。Apple 路徑保留 READWRITE、create=false、query_only
及既有 PERSIST_WAL 設定。onsen-peer-deliveries.ts 38 寫的是另一個檔案 peer-deliveries.sqlite。
測試用原生 SQLite 連線刻意模擬不遵守目錄鎖的外來程序。

## 故障重現

將同一批測試放入 `5a2fabac` 的程式複本。一般 WAL、持久 WAL 各 **37 紅、1 綠**。
唯一先前已通過的是第 5 件的非 BUSY 對照。新版各 **38 綠**。其中「警報端拒收一整頁」在舊版尚無
flushQuarantine，另於已有此介面的 `7cda186d` 重現第 33 筆未恢復。第 6 件的測試在 `f7de3167`
補齊啟動串流所需的 event，再回舊版確認警報後仍多提交三筆。第 9 件在 `221cb085` 補齊明確查全文後的路由查詢斷言。

| 件 | 綠測試數 | 故障及驗收條件 | 測試 commit | 實作 commit |
|---|---:|---|---|---|
| 寫入連線 | 3 | history 大檔不 spawn，Journal / history / archive 實例相同，FULL=2。獨立查詢快照不擋寫。同程序和跨程序拒絕第二個寫入者與離線命令。 | `e0794258` | `08ad328d` |
| 1 | 7 | vnode、boot。真實 BUSY 5、舊快照 517、模擬首次 517、開機 BUSY、持有證據鎖衝突和約束拒絕、實際 HTTP 健康檢查。禁止下一個 prompt 沿用 Call 424。 | `94e9f697`、`110292d9`、`4921ab19` | `08ad328d`、`f7de3167`、`215c5426` |
| 2 | 2 | delivery-commit。Claims、ItemReceiver 與主線跑 preliminary Stop、final Stop、idle。單筆拒收不新增綁定，合併第二筆拒收時鎖寫，兩例均無假 completed。 | `f2cc9edf` | `70fd29d8` |
| 3 | 2 | delivery-commit。handoff 與 Task 回報串流成功後由另一連線持鎖。兩次 tick 只 offer 一次，失敗不多算喚醒，首次 tick 小於 1 秒。 | `94e9f697` | `f7de3167` |
| 4 | 1 | boot。非 root 將既有主檔改成 0444，用真 daemon 和本機 Telegram 替身確認開機就停用，告警一次，polling 仍可用。 | `94e9f697` | `f7de3167` |
| 5 | 4 | delivery-commit。分別拒絕 clear_first、stop_held。bound 和 wake 一同回滾，重試只取得一次正文。另驗 BUSY 和一般拒寫都不在原呼叫內重播。 | `94e9f697`、`f2cc9edf` | `f7de3167`、`b4145985`、`b79fae69` |
| 6 | 3 | delivery-commit、vnode。拒絕 prompt 收據後讓原 offer 返回，seq 不再增加。捕捉讀者錯誤也不能 COMMIT 或執行已準備的寫入，收尾後晚到的查詢不會重建寫入者。 | `94e9f697`、`1b799306` | `f7de3167`、`7cda186d` |
| 7 | 3 | delivery-commit、boot。單獨 resume 寫回遇外來鎖或 trigger 拒絕都只送一次。獨立程序觸發 5 秒排程的 tick rejection，記錯一次，未處理數從 1 降至 0。 | `94e9f697`、`2137f88d` | `f7de3167` |
| 8 | 4 | evidence、vnode。隔離提交後警報前 SIGKILL，重啟兩次只補報一次，只恢復壞掉的那筆本機提醒。驗證舊表升級、回呼拒收、附檔防覆寫、確認失敗鎖寫及第 33 筆恢復。 | `e39345e3`、`1b799306`、`4921ab19` | `0c956075`、`215c5426` |
| 9 | 4 | evidence。原檔和索引分別驗寄信 300 字、回覆 200 字。裸編號要求指定種類，預覽不用作全文。 | `2132df1e`、`221cb085` | `bef347d1` |
| 10 | 1 | vnode。MessageTool 經目錄 symlink 讀到壞 JSON，實體路徑的 Journal 立即鎖寫、警報一次。 | `94e9f697` | `f7de3167` |
| 11 | 2 | delivery-commit。Claims 回呼造成的內層寫入遇外層 wake 拒絕，版本、欄位、計數與通知都不變。另測捕捉內層錯誤、外層回滾及成功時 observer 均在交易外。 | `f2cc9edf` | `b4145985` |
| 12 | 2 | archive。lane、thread 各 257 筆，第一筆後重新歸檔及 compact。id 游標每頁 128 筆，兩表各 257 個不同 id，逐一核對無缺漏。 | `2132df1e` | `ed00095c` |

### 重跑方式

在隔離網路、臨時 HOME、全新可寫的 SCRATCH 下逐檔執行。兩版均使用相同的最終測試檔。
舊程式對照只執行名稱含 `review5 ` 的項目。實際 daemon 測試的 API 及 Item、spool、通知端均使用本機替身。

```bash
for mode in 0 1
do
  for file in lanes-{archive,boot,delivery-commit,evidence,history,vnode}.test.ts
  do
    env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
      GIT_ALLOW_PROTOCOL=file LANES_TEST_PERSIST_WAL="$mode" \
      bun --no-env-file --no-install test "./$file" -t 'review5 '
  done
done
```

### 外來寫入者和正常讀者

- 真實 daemon 正常開機後，另一條 SQLite 連線執行 BEGIN IMMEDIATE，觸發 Journal 後繼續持鎖。
  兩種 WAL 均在放鎖前取得 `/healthz` 的 `ok=true, lanes_on=false, lanes_state=failed, polling=true`。
  本機替身收到一次含 external writer 的停用告警。放鎖後仍不能提交。舊版被寫鎖阻塞，健康檢查逾時。
- 另以合成資料實測。Journal 和 archive 使用實體路徑，history 及 query_only 讀者使用同目錄別名。
  一個讀快照持續到 1,000 次提交結束，快照內仍是 0 筆，結束後為 1,000 筆。
  獨立程序實際呼叫 import、catch-up、export 三個 CLI 都被拒絕，持鎖者 SIGKILL 後 export 成功匯出 1,000 筆。
  重新開啟後以外來連線持鎖，從嘗試寫入到拒寫的一次觀測為一般 WAL 1.38 ms、持久 WAL 1.30 ms，
  均只警報一次。這次量測包含斷言時間，實際延遲依當時負載而異。
- 寫鎖屬於協作式保護。無視協定的工具仍能直接開啟 SQLite，未發生衝突的外部寫入也可能無法偵測。
  停用後重啟前須核對外部交付，無法使外部動作和 SQLite 跨程序原子提交。
- 隔離確認以既有本機告警回呼正常返回為界。已呼叫但未寫入 alerted 就重啟，可能重複通知。
  無外部收件保證。升級前 payload 已損壞又無 item_key 的列，無法唯一辨別同事件的多筆未確認提醒，
  本機恢復會涵蓋仍未取得外部 ID 的開放提醒，需核對舊 spool。

## 私人複本

來源以唯讀掛載提供，工作複本在暫存目錄中建立及移除。驗證前後原檔權限 0400、大小 321,500,305 bytes、
修改時間相同。以 `99b11fe` 作舊版對照，執行 [check 及 live-check](state-store.md#離線驗證)，
即時追加測試以 10 ms 間隔每批 50 行。下表只記筆數、耗時與差異。

| 驗證 | 一般 WAL 差異 | 持久 WAL 差異 | 每次核對 |
|---|---:|---:|---|
| check，2026-12-18 | 0 | 0 | 匯出與兩版載入各 548,140 條，含 wake 52,791 條 |
| check，2027-06-01 | 0 | 0 | 同上，含保存期限後的歸檔讀回 |
| live-check | 0 | 0 | 預搬 538,140 條、追加 10,000 條，與離線匯入逐欄比對 23 表共 736,580 列 |

兩版本各日期的 msg、event、run、main 總列數分別為 18,151、20,461、15,344、93。
未完集合分別為 253、165、11、1。live-check 一般 WAL 預搬、補尾、離線全搬分別為 42,945、924、
37,935 ms，持久 WAL 為 45,836、1,814、41,153 ms。執行時有併跑測試，數字僅作本次驗證紀錄。

## 回歸範圍

| 範圍 | 檔案 | 通過 | 失敗 | 跳過 | 未處理錯誤 |
|---|---:|---:|---:|---:|---:|
| telegram-http 全套，一般 WAL | 331 | 3,717 | 0 | 13 | 0 |
| 相關，一般 WAL | 60 | 1,242 | 0 | 0 | 0 |
| 相關，持久 WAL | 60 | 1,242 | 0 | 0 | 0 |

- 一般 WAL 的相關檔案包含在全套內。採用[原來的相關檔案清單](state-store.md#比較-macos-和-linux-的-wal-行為)
  加上 lanes-events.test.ts。兩種模式各包含 4 項跨版本測試。8 項原有測試改驗新的獨占與 BUSY 語義。
  `be7967e9` 改以獨立讀者檢驗損毀，修復後另開寫入者。13 個既有略過為 agent-settings 2、lanes-golive-proc 1、
  兩份 jevlog 各 1、screen-status 系列 8。
- 初次隔離執行時有誤用 fleet router 及父程序 PID 1 的環境問題。改用 test-fixtures/lab-router.json 和一般子程序後
  逐檔重跑。lanes-attention.test.ts 併跑時超過預設 5 秒，單獨原樣重跑 1.84 秒，9 項均通過。未放寬逾時。
- onsen-take-daemon.test.ts 整檔兩種 WAL 各 198 項通過，一般 855.03 秒、持久 855.02 秒。
  整檔執行期間仍有修改，因此最終程式再以 5 組互斥的名稱條件執行。各組分別通過 31、44、57、46、20 項。
  按測試名稱及出現次數逐一對照整檔，兩種 WAL 均無差異，總數只計一次。其餘檔案採最終程式逐檔結果。
- macos-sqlite-repro.ts 在工作站兩種模式下均讀到 1 列、queryOnly=1、writeBlocked=true、createdMissing=false。
  保留 VNODE、缺 SHM 和路徑別名的回歸測試。沒有上 Air、Mac mini 或正式機，Linux 模擬無法驗證 Apple SQLite 本身。
