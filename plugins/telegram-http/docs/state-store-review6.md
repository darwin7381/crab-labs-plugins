# 第十輪驗證紀錄

2026-12-18（Asia/Taipei），工作站 Linux，Bun 1.3.11（af24e281），SQLite 3.51.2。
[第六次審查](../../../briefs/review6-findings.md)對照程式版 `fcedd928`，其後的 `cb8a6be0` 只有兩份 brief。
以 `99b11fe1` 判定成因，另量 `5a2fabac` 的分頁效能。下列路徑相對於 `plugins/telegram-http`。
本輪未延後任何一件。[操作限制](state-store-known-issues.md)和[搬家步驟](state-store.md)另列。

## 逐件分類及證據

先在匯出的舊版程式上跑合成案例。舊版是 JSONL，沒有主庫的 SQL trigger，故以相同資料與同一寫入點的拋錯替代。
舊版沒有 `stopLanes()`，#2 以關閉原 Journal 模擬交接。#3 以程式碼比對。
再把本輪測試移到 `fcedd928`，兩種 WAL 的 26 個 `review6` 測試各自全部失敗。
同一批在修正後兩種 WAL 各通過 26 個。下表的紅、綠為每種模式的案例數，壓測和原有測試另計。

| 項目 | 相對 99b11fe 的分類與證據 | fcedd928 的失敗與修後驗證 | 提交 |
|---|---|---|---|
| #1 重啟釋放 Call | **原本就有**。實跑 Claims、ItemReceiver、Stop。舊版依序回報 in_session、cut，owns 已是 false，仍能預留 424 的結果鍵並引用 8888。 | 2 紅 → 2 綠。正常重啟和前次 cut 寫回遇 BUSY 都曾留下舊持有。initMain 選定世代後按 Claims 核對，重啟後 peer_claims 為空，查 424 只有 reply_to 424。 | `84015af8` |
| #2 晚到回呼重開寫入者 | **變嚴重**。舊版關閉後的回呼已能把只含 o 的義務陣列追加到 JSONL，蓋掉後繼的 new，接著碰到已關閉的 CompletedRows。這個分支還會無聲重開 SQLite 並占住獨占鎖。 | 2 紅 → 2 綠。舊版測試看到停機過早完成、close 後還能寫。現在停止排程，等 hook、請求和背景收據收尾，舊工作者回呼失效。close 後包含從未開過的 Journal 均拒絕 load、write、writePull、expire。後繼的 new 保留。另修離線量測工具，改用獨立 Journal 查 batchWakePlan。 | `8c5a8a26`、`ea820274` |
| #3 合法讀者誤停 | **新引入**。舊版 lanes-state.ts 寫 JSONL，無主庫的 WAL 開庫競態。輔助索引 lanes-archive.ts 設 5000 ms。第九輪將共用連線設為 0。 | 1 紅 → 1 綠，另有讀者競態與三項寫鎖時間測試。共用連線保留，等候調為 5000 ms。辨識最後讀者關檔時已解除連結的普通檔案，仍拒絕硬連結與符號連結。兩種 WAL 各 5 批、每批 300 次，誤停皆 0。 | `26b0bb42`、`f24eb4ad` |
| #4 持有證據及 observer | **變嚴重**。舊版在實際寫含 424 的 peer_claims 時注入拒寫，JSONL 已留 bound，但 Stop 會拋錯，未交出正文。分支延後 fold，正式持有證據落在 wake 後，拒寫仍回正文。 | 6 紅 → 6 綠。以交易內的 bound 列合併當輪事件，與真實 Claims 配對，在 wake 前同交易寫持有證據。trigger 確認第一筆 wake 已能看到 424。僅拒寫該持有時仍為 queued、0 筆 wake、無正文。必要回呼失敗鎖寫，選用觀察器記 error。 | `e9bafc60`、`ffd13abc`、`a7433aa7` |
| #5 致命停用後的提醒 | **變嚴重**。舊版 lanes.ts 的 dueTick 已有未接錯的 then，注入收據拒寫可重現 unhandled rejection。這個分支鎖寫後，晚回來的成功通知再寫必拋。 | 2 紅 → 2 綠。回傳時檢查停機、Journal 身分和致命狀態，整段 Promise 登記並接錯。收據被拒會記 error。另跑獨立程序，真正寫鎖下兩種 WAL 的未處理 rejection 都由 1 降到 0。 | `8c5a8a26` |
| #6 本機提醒消失 | **變嚴重**。舊版直接設 local_reminder 後拒收，送出前就已寫 told。分支的三次拒寫隔離會把更多承諾轉入同一路徑。 | 4 紅 → 4 綠。先送達或確認入持久 spool，核對期限及狀態後才標 told。等待時合併相同義務。測無 spool 拒收、重啟、改期、入 spool。實做三次拒寫隔離，送出途中或提交 told 後 SIGKILL，重啟跑五次 tick，兩個案例最終各接受一次。 | `94cf350a`、`e88e0088` |
| #7 interruptWake 重送 | **原本就有**。舊版 interruptWake 直接 setMain。只拒絕 interrupt_wake，三次相隔五秒的 tick 送三次。 | 1 紅 → 1 綠。串流成功後以 recordDelivery 寫收據。非 BUSY 的 trigger 拒寫也只送一次、停用並告警一次。 | `41bda680` |
| #8 mail-17 消歧 | **原本就有**。舊版實跑原檔的 mail-17 加快取 Call 17，裸數字查詢只回 Call。 | 4 紅 → 4 綠。以 peerReference 共用數字鍵，舊索引兼查 mail-N。原檔、新索引、舊索引、真正的本機 outbound handler 全部要求選 mesh 17 或 mail-17。 | `9476ea77`、`e88e0088` |
| #9 車道 mailbox_reply 全文 | **原本就有**。舊版實跑 200 字加提示，查詢回傳截斷的預覽，漏掉末句。 | 2 紅 → 2 綠。三處 peerPreview 呼叫與讀者共用上限。原檔與索引都核對有提示、剛好 200、主線 202 字完整、剛好 300 的情形。 | `9476ea77` |
| #10 thread 分頁 | **新引入**。舊版單次迭代，兩萬筆 17.37 ms，5a2fabac 用 rowid。第九輪改 id 游標後只按 peer 建索引，每頁重排。 | 1 紅 → 1 綠。升級建立 thread_peer_id(peer,id) 並移除舊單欄索引。範圍查詢不再用 TEMP B-TREE。既有 257 筆跨頁 compact 與重新歸檔驗證保留。 | `cb12f70f`、`46c91228` |
| 首次建歷史索引 | **變嚴重**。舊版 prepareLaneHistory 也是同步等待，99 MiB 實測 6.23 秒。原先由 --smol 子程序建，父程序 RSS 增約 4 MiB。共用連線改在 daemon 內建，記憶體負擔變大。 | 1 紅 → 1 綠。原先 pending 沒有 src。現在 import 在私有庫預建三種索引，保留完整行位移。半行補全、輪替及新增尾巴後，禁止重寫舊列的 trigger 未觸發，資料依序為 1、2、3。 | `21884ef0` |

### 交付邊界

- #1 與 #4 使用實際 Claims 和 ItemReceiver，傳輸與 spool 由本機替身承接。過去時間的持有證據仍供歷史查詢。
  Claims 的 in_session 已被外部接受時，SQL 回滾不能撤銷該收據，故禁止交付正文並停用待核對。
- #4 不會在 COMMIT 前改公開的記憶體 fold。必要的持有證據寫入失敗會回滾交易。
  已經提交後才失敗的必要義務更新則鎖寫並拒絕回正文。一般 row、line、event、peer delivery 等觀察器失敗會留下 error。
- #6 採至少一次。外部已接受、told 尚未提交即中止時，重啟仍可能重送。隔離告警不能代替提醒收據。
- #8、#9 盤點 `lanes.ts` 全部三處 peerPreview。車道的 `reply_agent(call/mail)`（含共用該寫法的 send_to_agent）
  和 `mailbox_reply` 優先呼叫各為 200，主線 outbound 的 `send_to_agent(call/mail)` 和 `mailbox_reply` 為 300。
  剛好達上限的舊紀錄缺乏足夠資訊判定全文，仍須查原文。

## #3 如何決定鎖等待時間

[雙程序重現](../test-fixtures/state-reader-race.ts)先建空庫。讀者每次用 `openState(path,true)`，確認
`PRAGMA query_only=1`，只執行 `SELECT count(*) FROM transitions` 後關閉。收到讀者已完成首輪的訊號，
才由另一個程序連續建立、load、close 共 300 個 Journal。時間包含開庫、載入和關閉，每批按排序第 297 個樣本取 p99。

| 設定和負載 | 一般 WAL 寫入端開庫失敗 | 持久 WAL 寫入端開庫失敗 |
|---|---:|---:|
| fcedd928，0 ms，單批 | BUSY 50、BUSY_RECOVERY 15、附檔 1 | BUSY 267、BUSY_RECOVERY 8 |
| 2000 ms，補一次 lstat，前四批 | 0 / 1200 | 0 / 1200 |
| 2000 ms，測試及核對並行下再跑一批 | 0 / 300，另有讀端拒絕 1 | BUSY 3 / 300，最久 2004 ms |
| 5000 ms，仍只補一次 lstat，四批 | 附檔 1 / 1200，另有讀端拒絕 1 | 0 / 1200，最久 3633 ms |
| **5000 ms，辨認已解除連結的檔案，五批** | **0 / 1500** | **0 / 1500** |

只調 timeout，仍無法消除最後一個讀者關檔時的競態。額外記錄的拒絕均指向 -wal 或 -shm 的普通檔案，
連續兩次查詢仍可取得 nlink=0 的 inode。這種檔案已經沒有名稱，不能當成硬連結。新測試在獨立程序
模擬 nlink=0，再實際建立 -wal、-shm、-journal 的硬連結和符號連結，逐一核對讀寫端拒絕且目標檔案未變。

最終五批，時間單位為毫秒。讀端拒絕合計 0，所有批次的 BUSY、BUSY_RECOVERY 與其他拒絕均為 0。

| 批次 | 一般 WAL 讀取次數 | p99 | 最慢 | 持久 WAL 讀取次數 | p99 | 最慢 |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 778 | 4.53 | 5.01 | 5404 | 1347.82 | 1932.99 |
| 2 | 802 | 5.02 | 5.92 | 3603 | 631.45 | 3232.98 |
| 3 | 756 | 3.14 | 5.32 | 4188 | 333.66 | 1032.97 |
| 4 | 846 | 3.81 | 6.91 | 3626 | 332.31 | 932.27 |
| 5 | 767 | 6.66 | 24.63 | 2632 | 231.99 | 530.81 |

在高負載下，合法讀者與 Journal 競爭開庫的等待可超過 3 秒，故選 5 秒。只在 SQLite 內等候，
仍然是單一寫入連線。既有寫入者目錄鎖維持非阻塞。BUSY_SNAPSHOT 等 SQLite 無法用等待解決的情況，
一旦回傳仍直接停用，沒有應用層重送。壓測會刻意放大競態，數值不能外推為正式環境的發生率。

**長寫鎖及晚到回呼。** 以獨立 Bun 程序執行真實 lanesInit，在本機傳送替身保留未完成的 Promise。
另一條連線執行 BEGIN IMMEDIATE，計時一次 Journal.write 到拒絕，放鎖後讓提醒傳回，監聽 unhandledRejection。

| 版本 | 一般 WAL 等候 | 持久 WAL 等候 | 每種告警數 | 每種未處理 rejection |
|---|---:|---:|---:|---:|
| fcedd928 | 0.52 ms | 0.87 ms | 1 | 1 |
| 修正後 | 5005.96 ms | 5005.86 ms | 1 | 0 |

兩種模式都得到 `lanes_on=false`、`lanes_state=failed`。另以真正的 daemon、local Bot API 替身及
`/healthz` 驗證，持鎖寫入未落庫，polling 繼續且只告警一次。
handoff、Task、獨立 resume 三處外部成功後的寫回，原版均未等到門檻，修正後兩種模式均通過
4.9 至 7 秒的斷言，各只送一次。非 BUSY 的 resume trigger 拒寫仍在 1 秒內完成。

## #10 分頁與實際查找

[量測程式](../test-fixtures/state-threads-bench.ts)固定同一 peer，以 `i * 7919 % count` 打散 id，三次取中位數。
前三個數據欄是一般 WAL 的 LaneArchive.threads(peer) 完整迭代。右兩欄另建兩萬個真實 LaneArchive.append 記錄，
關庫後執行 lanesInit。以未指定 thread、引用及既有承諾的 peerThread 查詢，每次都核對選中最新一筆。
各欄時間單位為毫秒，排除建檔及初始化。

| 版本 | 5,000 | 10,000 | 20,000 | peerThread 一般 | peerThread 持久 |
|---|---:|---:|---:|---:|---:|
| 99b11fe | 4.93 | 8.77 | 17.37 | 30.17 | 未量 |
| 5a2fabac | 6.33 | 12.69 | 22.97 | 41.67 | 36.00 |
| fcedd928 | 45.84 | 146.48 | 511.75 | 557.32 | 552.15 |
| 修正後 | 7.81 | 12.73 | 22.36 | 38.13 | 34.10 |

原先計畫用 `thread_peer (peer=?)` 加 `USE TEMP B-TREE FOR ORDER BY`。
升級後用 `thread_peer_id (peer=? AND id>? AND id<?)`，保留穩定的 id 游標及每頁 128 筆。
兩萬筆迭代約快 22.9 倍，實際 peerThread 已回到 5a2fabac 的量級。

## 第一次啟動的歷史索引

[量測程式](../test-fixtures/state-history-boot.ts)每次重建六個合成檔，ledger 48＋8 MiB、
lanes 18＋6 MiB、routing 13＋4 MiB，共 99 MiB、319,412 行。state 僅一筆，單獨觀察索引成本。
用不同程序分別做預搬、補尾和啟動，預搬後三個現行檔各追加一筆。兩版 state.db 均核對 319,415 筆索引。
舊 JSONL 版以 legacy 模式直接開機，無 state.db 或預搬，歷史為 319,412 行。

開機時間自載入模組完成起算，測同步 lanesInit 並在呼叫前排入 0 ms timer。RSS 取 Linux 開機程序的
maxRSS，增量為開機程序峰值減呼叫前 RSS，未計入預搬程序及舊版 --smol 子程序。這裡用本機依賴替身，
沒有計入完整 daemon 的其他初始化。

| 版本及模式 | 預搬 ms | 補 state ms | lanesInit ms | timer ms | 峰值 MiB | 增量 MiB |
|---|---:|---:|---:|---:|---:|---:|
| 99b11fe 初次 | — | — | 6233.60 | 6234.81 | 154.74 | 4.10 |
| fcedd928 一般 | — | — | 5122.52 | 5123.57 | 234.80 | 62.54 |
| fcedd928 持久 | — | — | 5005.63 | 5007.10 | 235.52 | 57.99 |
| 初測一般 1 | 5038 | 14 | 23.56 | 24.85 | 166.50 | 7.09 |
| 初測一般 2 | 5443 | 15 | 241.16 | 242.32 | 159.73 | 6.08 |
| 初測一般 3 | 5809 | 20 | 30.26 | 31.47 | 171.88 | 7.14 |
| 初測持久 1 | 6527 | 13 | 29.50 | 31.71 | 158.23 | 6.12 |
| 初測持久 2 | 5388 | 11 | 23.62 | 24.51 | 170.39 | 7.09 |
| 初測持久 3 | 4987 | 11 | 20.19 | 20.99 | 164.94 | 7.08 |
| 最終一般 1 | 5295 | 16 | 20.83 | 21.99 | 162.07 | 6.11 |
| 最終一般 2 | 5029 | 9 | 23.97 | 25.68 | 162.82 | 7.05 |
| 最終一般 3 | 5236 | 11 | 25.88 | 27.51 | 159.38 | 6.05 |
| 最終持久 1 | 5472 | 26 | 21.17 | 22.31 | 179.60 | 6.11 |
| 最終持久 2 | 5026 | 10 | 21.93 | 23.08 | 177.64 | 6.10 |
| 最終持久 3 | 5077 | 14 | 24.74 | 25.86 | 155.39 | 5.77 |

初測在移動索引工作後進行，保留最慢的 241.16 ms 樣本。最終在 `f24eb4ad` 用 5000 ms 設定重測。
最終三次一般與持久的開機中位數分別為 **23.97 和 21.93 ms**，timer 中位數為 25.68 和 23.08 ms。
開機 RSS 峰值中位數為 162.07 和 177.64 MiB，增量中位數為 **6.11 和 6.10 MiB**。
歷史掃描約 5 至 6.5 秒，移到舊 daemon 仍在追加期間的預搬。指定真實的 `LANES_DIR`，再依
[操作文件](state-store.md)執行 import、停舊版、catch-up、啟動新版。預搬和中斷續搬使用私有庫原有的
Database，無需另開正式庫。開機核對分段身分，正常只補尾。若輪替使現行檔暫時不存在或換 inode，
下一次掃描按分段順序處理。無預搬或大量更換歷史時仍需同步補建。

## 私人複本

只把指定的私人複本單檔唯讀掛入隔離程序。check 與 live-check 都先複製到工作區下的臨時目錄，
所有截尾、重播、重命名、歸檔和清理都在該目錄內進行。原檔執行前後均為 0400、
321,500,305 bytes，修改時間未變。報告只保留統計。

| 工作站檢查 | 一般 WAL 比較數 | 差異 | 持久 WAL 比較數 | 差異 |
|---|---:|---:|---:|---:|
| check 今天（2026-12-18） | 548,140 | 0 | 548,140 | 0 |
| check 2027-06-01 | 548,140 | 0 | 548,140 | 0 |
| live-check | 736,580 | 0 | 736,580 | 0 |

check 以 99b11fe 的 Journal 載入匯出檔，比對全部 transition（含 52,791 筆 wake）、lastMain、訊息計數、
各表與工作集合。msg、event、run、main 分別為 18,151、20,461、15,344、93 列，仍開放 253、165、11、1 列。
live-check 固定 538,140 筆後，預搬期間每 10 ms 追加 50 筆，共 10,000 筆。補尾後與完整停寫匯入逐表核對，
共 23 表。一般模式預搬、補尾、停寫完整匯入為 35,841、1,108、37,892 ms，持久模式為 36,180、1,095、37,768 ms。
此項只比對狀態資料，工作區的歷史索引另以合成資料核對。

## 重現方式

在隔離的工作站、空白 HOME 與 TMPDIR、停用外部網路、已裝依賴的 plugins/telegram-http 執行。
舊版用 git archive 匯出外掛，將本輪測試或量測程式放進相同相對位置，不改舊版業務程式。
99b11fe 的首次開機在 state-history-boot.ts 後加 legacy。舊版故障注入的替代方式見首表。
私人複本指令與 60 份相關測試清單見[離線驗證](state-store.md#離線驗證)。

```bash
export CRAB_LABS_PLUGINS_ENV=/dev/null
for mode in 0 1
do
  export LANES_TEST_PERSIST_WAL="$mode"
  for file in lanes-{archive,delivery-commit,esc-hold,events,evidence,history,store}.test.ts
  do
    bun --no-env-file --no-install test "./$file" -t 'review6 ' || exit 1
  done
  bun --no-env-file --no-install test ./lanes-boot.test.ts -t 'review5 1 a foreign'
  bun --no-env-file --no-install test ./lanes-delivery-commit.test.ts -t 'review5 [37] stop'
  for run in 1 2 3 4 5
  do
    bun --no-env-file --no-install test-fixtures/state-reader-race.ts || exit 1
  done
  bun --no-env-file --no-install test-fixtures/state-threads-bench.ts
  bun --no-env-file --no-install test-fixtures/state-threads-bench.ts peer
  for run in 1 2 3
  do
    bun --no-env-file --no-install test-fixtures/state-history-boot.ts || exit 1
  done
  bun --no-env-file --no-install test-fixtures/macos-sqlite-repro.ts
done
```

## 最終測試結果

程式版 `f24eb4ad`，Bun 1.3.11。逐檔隔離，使用本機替身與獨立網路命名空間。
持久 WAL 是 Linux 上設 `SQLITE_FCNTL_PERSIST_WAL=1` 的模擬。未連線到任何正式機、Mac 或 Onsen。

| 範圍 | 模式 | 通過 | 失敗 | 略過 |
|---|---|---:|---:|---:|
| 外掛全部 331 份測試 | 一般 | 3743 | 0 | 13 |
| 其中 60 份相關測試 | 一般 | 1268 | 0 | 0 |
| 同一批 60 份 | 持久 | 1268 | 0 | 0 |
| 其中本輪 review6 | 各模式 | 26 | 0 | 0 |

- 表內以各檔完成後的結果統計，重跑不重複計數。`onsen-take-daemon.test.ts` 依測試名稱分七組，兩種模式
  分別核對 198 個不同名稱、合計 198 通過。每組的通過數加未選取數皆為 198。
- 最終一般 WAL 並行首跑有兩件失敗。`lanes-completed.test.ts` 的 digest 查詢 5215 ms 超過既有 5000 ms，
  原檔重跑兩次各 10 通過，該查詢 1577 和 1669 ms。`onsen-step3-daemon.test.ts` 在 lanes off 案例
  讀取仍在追加的測試 spool 時發生 JSON 未結束錯誤，原檔重跑三次各 2 通過。未改動這兩份測試或放寬門檻。
- 13 個既有條件略過包含真實 Claude CLI 兩件、Darwin 一件、實驗室時鐘 shim 兩件、螢幕評測與外部檔案八件。
  兩種 WAL 的 macos-sqlite-repro 都讀到一列，queryOnly=1、writeBlocked=true、createdMissing=false。
  本次沒有 Air 實機重測。
