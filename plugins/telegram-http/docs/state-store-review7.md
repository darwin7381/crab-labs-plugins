# 車道狀態庫第十一輪驗證

2026-12-19，工作站 Linux x64，Bun 1.3.11（af24e281e），SQLite 3.51.2。
[第七次審查](../../../briefs/review7-findings.md)的五件均已修復。以下的修前版本為 `15ec02c7`。
私人複本比對及跨版本啟動的舊版為 `99b11fe`。

## 逐件重現

兩種 WAL 各自把同一組 16 個案例放回 `15ec02c7` 匯出的外掛，再以本輪程式重跑。
每種模式修前 15 個失敗、1 個正常對照通過，修後 16 個全過。表內數字按單一模式計。

| 審查項目 | 分類 | 修前失敗 | 修後通過 | 提交 |
|---|---|---:|---:|---|
| #1 已釋放的 Call | 原本就有 | 2，另有 1 個對照通過 | 3 | `7c10c6a8` |
| #2 停用後的 worker | 新引入 | 3 | 3 | `a7939584` |
| #3 停機中的 outbound | 新引入 | 4 | 4 | `fbad6462` |
| #4 延期決定卡 | 變嚴重 | 2 | 2 | `0c6fd476` |
| #5 單一訊息查詢 | 新引入 | 4 | 4 | `9583bf3f`，量測補充 `e7ea171e` |

### #1 釋放與回覆

[交付測試](../lanes-delivery-commit.test.ts)使用 Claims、ItemReceiver、Stop hook 及本機 HTTP 替身。
開機時在 Claims 寫完 cut、主線選定世代前以 SIGKILL 終止子程序，這時才由 inbox 提交回覆。
下次開機，按提交時間回查仍能找到 Call 424。修前可取走結果鍵，修後只得到 `{"reply_to":"8888"}`。
另驗證 cut 後、終止報告尚未確認時也不能預留結果鍵。持有中的同一 claim 仍可預留一次並回覆後續訊息。

歷史紀錄用來識別引用。尚未決定如何傳送時，以查詢當下仍持有同一 claim 為準。
這也涵蓋釋放前已提交、釋放後才首次判定的回覆。已保存的傳送決定可以沿用。

### #2 逾時與清理

[測試](../lanes-evidence.test.ts)以實際路由啟動[本機 sleep 程序](../test-fixtures/lanes-worker-stop.ts)，
將上限縮到 200 ms。Linux 子程序用 `RLIMIT_FSIZE` 讓已開啟的 WAL 寫入得到磁碟 I/O 錯誤。
修前超時仍有一個 worker 和一筆執行中紀錄。修後告警一次，無須再呼叫 stop，250 ms 後存活數和執行中數都是 0。
正常 stop 也會終止 worker。另刻意丟棄第一次 SIGKILL，原本的逾時回呼仍執行第二次強制停止。
三種情境都檢查停止已完成、車道不再忙碌、SID 鎖、MCP 設定及執行權杖都已清除。
磁碟故障測試僅在 Linux 執行。Journal 停寫後的持久租約由下次開機的 restoreRuns 接管。

### #3 停機中的 HTTP

[分段 HTTP 測試](../lanes-evidence.test.ts)先完成 17，讓 18 進入讀取正文後開始停機，再送 19，
等 5 ms 才補齊 18。修前 18 回 200 但重開只剩 17。修後 17 和 18 都回 200，19 回 503。
重開後 ledger 和快照都有 17、18，18 保留 callId 與 awaiting。另啟動完整的本機 server.ts，
以 SIGTERM 重做同樣順序，兩種模式都收到 200、200、503，程序結束碼為 0。

分別讓 ledger 和快照寫入失敗，兩者現在都回 500。兩次寫入無共同交易，第二步出錯時可能留下 ledger。
inbox 收到明確的可重試拒收時，只重送本機回報，最多再試三次，依序等 250、750、1,500 ms。
500 或遺失回應時不自動重送。仍保留 daemon 的 2 秒強制退出期限。

### #4 同一張卡的兩項義務

[到期測試](../lanes-evidence.test.ts)使用 handOver、routeEvent(mail_due) 及 dueTick，
核對義務順序為同行答案、主線決定。每秒檢查一次，共 600 次，期間傳送拒收且未入 spool。

| 版本 | 拒收期間嘗試 | 拒收期間 notify ledger | 恢復後接受 | 最終 notify ledger |
|---|---:|---:|---:|---:|
| 修前 | 600 | 600 | 2 | 602 |
| 修後 | 20 | 1 | 1 | 2 |

同一張卡共用傳送狀態和 30 秒重試間隔，收到確認後一次標記兩個仍有效的 told。
另驗證先收到同行答案的提醒收據，重啟後主線決定不再推送，獨立承諾仍會提醒。
重試時間留在記憶體。外部已收下、提交 told 前中止，仍可能跨重啟重送。

### #5 單一訊息的查詢計畫與時間

[索引測試](../lanes-history.test.ts)驗證舊、新鍵的合併順序，查詢途中索引失效時從原始分段續讀，
保留內容相同但位置不同的記錄。訊息和 handoff 都逐筆產生。MessageTool 在確認歧義時讀一筆立即停止，
同一個唯讀連線供 state 和 ledger 使用，呼叫結束前關閉。

[量測程式](../test-fixtures/state-message-bench.ts)攔取實際準備的 SQL 執行 `EXPLAIN QUERY PLAN`。
修前使用 `ledger_kind_ms (kind=?)` 並出現 `USE TEMP B-TREE FOR ORDER BY`。修後兩種模式使用相同計畫。
參數依序是 `17`、`mail-17`，沿用現有索引。

```sql
EXPLAIN QUERY PLAN
SELECT id,src,start,bytes FROM ledger INDEXED BY ledger_msg WHERE msg=? AND kind='action'
UNION ALL
SELECT id,src,start,bytes FROM ledger INDEXED BY ledger_msg WHERE msg=? AND kind='action'
ORDER BY id DESC
```

```text
MERGE (UNION ALL)
  LEFT
    SEARCH ledger USING INDEX ledger_msg (msg=?)
  RIGHT
    SEARCH ledger USING INDEX ledger_msg (msg=?)
```

合成四段共 200,000 筆 action，符合一筆。快取 Call 17 後輸入裸編號 17，每次核對結果。
每組暖機 2 次後取 7 次中位數，另以 `--steady` 暖機 30 次後取 101 次中位數。
各跑三個獨立程序，表列三組中位數的中位數，單位為 ms。排除建檔和索引，完整呼叫包含讀者開關庫。

| 模式 | 版本 | 樣本數 | messages | readLedger | MessageTool.call |
|---|---|---:|---:|---:|---:|
| 一般 | 修前 | 7 | 30.5125 | 32.6679 | 32.6078 |
| 一般 | 修後 | 7 | 0.0704 | 0.7858 | 0.9239 |
| 持久 | 修前 | 7 | 32.5602 | 32.7249 | 32.6386 |
| 持久 | 修後 | 7 | 0.0785 | 0.8078 | 0.9730 |
| 一般 | 修前 | 101 | 31.0036 | 32.1778 | 32.7277 |
| 一般 | 修後 | 101 | 0.0566 | 0.6745 | 0.7906 |
| 持久 | 修前 | 101 | 31.1898 | 32.4406 | 33.3464 |
| 持久 | 修後 | 101 | 0.0599 | 0.7317 | 0.8926 |

修後短測三組完整呼叫的中位數範圍為一般 0.9045–0.9339 ms、持久 0.9684–1.0384 ms。
持久模式有一組超過 1 ms。這些時間受工作站負載影響。

## 私人複本

來源以唯讀掛載提供，匯入、補尾和比對均在私人暫存目錄中進行。原檔的大小、權限和修改時間未變。

| 檢查 | 一般 WAL 比較數 | 差異 | 持久 WAL 比較數 | 差異 |
|---|---:|---:|---:|---:|
| check 當天（2026-12-19） | 548,140 | 0 | 548,140 | 0 |
| check 2027-06-01 | 548,140 | 0 | 548,140 | 0 |
| live-check | 736,580 | 0 | 736,580 | 0 |

check 包含 52,791 筆 wake。msg、event、run、main 依序有 18,151、20,461、15,344、93 列，
仍開放 253、165、11、1 列。live-check 預搬 538,140 筆，每 10 ms 追加 50 筆共 10,000 筆，
再補尾並與完整離線匯入逐表比對。預搬、補尾、離線匯入的時間一般為 33,971、831、37,541 ms，
持久為 37,974、1,181、37,609 ms。工作區歷史的查詢另用合成資料量測。

## 重現方式

從 plugins/telegram-http 逐檔執行。使用隔離的 HOME 和暫存目錄，封鎖外部網路，HTTP 只連本機替身。
舊版測試目錄以 git archive 匯出，修前只加入本輪測試、worker 替身和量測程式。
兩種 WAL 的設定、60 份相關測試與複本指令見[離線驗證](state-store.md#離線驗證)，
本輪 live-check 指定 `--interval-ms 10`。

```bash
export CRAB_LABS_PLUGINS_ENV=/dev/null
for mode in 0 1
do
  export LANES_TEST_PERSIST_WAL="$mode"
  for file in lanes-{delivery-commit,evidence,history}.test.ts
  do
    bun --no-env-file --no-install test "./$file" -t 'review7 ' || exit 1
  done
  for run in 1 2 3
  do
    bun --no-env-file --no-install test-fixtures/state-message-bench.ts --steady || exit 1
  done
  bun --no-env-file --no-install test-fixtures/macos-sqlite-repro.ts || exit 1
done
```

## 測試總數

| 範圍 | WAL | 通過 | 失敗 | 略過 |
|---|---|---:|---:|---:|
| 外掛全部 331 份測試 | 一般 | 3,759 | 0 | 13 |
| 既有相關 60 份 | 一般 | 1,284 | 0 | 0 |
| 既有相關 60 份 | 持久 | 1,284 | 0 | 0 |
| 含本輪加驗共 67 份 | 一般 | 1,378 | 0 | 0 |
| 含本輪加驗共 67 份 | 持久 | 1,378 | 0 | 0 |

各列範圍有重疊。加驗七份為 `lanes-{c1,d4,owed-reply,wo128,wo128-final,wo129}.test.ts`
和 `onsen-take-reply-ref-daemon.test.ts`。兩種模式都跑過從 1.59.61 啟動再升級的四個案例。
長檔 `onsen-take-daemon.test.ts` 依名稱分七組，各模式核對共 198 個不同案例。

首次執行有三處隔離環境問題。跨版本比較需要的舊 Git 物件在隔離環境外，補入唯讀的舊版封存庫後通過。
roamer-sessions 將 PID 1 視為無效，改由一般父程序啟動後三項全過。另一次修改執行中的隔離腳本，
導致八組長測試和一次一般 WAL 遠期 check 在結束時回 127，全部用固定腳本重跑，結束碼均為 0。
表內只計成功重跑的那次，未放寬測試期限或修改斷言。

13 個條件略過含兩個真實 Claude CLI、一個 Darwin、兩個實驗室時鐘 shim、八個螢幕評測及外部檔案案例。
持久 WAL 以 Linux 的 `SQLITE_FCNTL_PERSIST_WAL=1` 模擬。兩種模式的 macOS SQLite 重現程式皆讀到一列，
`queryOnly=1`、`writeBlocked=true`、`createdMissing=false`。本輪未在 Mac 或正式機執行。
