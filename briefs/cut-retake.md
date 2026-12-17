# 任務：take 模式下，被 Onsen 切斷（cut）後重取的 Item，常駐程式收下了卻再也不回報，Item 永遠停在 waiting

## 背景（Epeius 信 #212417，12-17）
WO-212 切換用的 SWITCHERS 會讓 Onsen app 重啟約 20 秒，兩次靠得近就切斷所有進行中的租約（45 秒）。被切的 27 個 Item 有 21 個後來完成了；6 個一直停在 `waiting`、reason `cut`，updated_at 從切斷之後就沒動過，也沒有 connector 再取：

| Item | 成員 | 類型 | 被切時間 |
|---|---|---|---|
| 58296 | hephaestus | alert | 09:15Z（更早也有 cut/failure） |
| 63378 | hephaestus | alert | 09:15Z |
| 59598 | lynceus | alert | 01:50Z |
| 62290 | sandwich-duke | alert | 09:14Z |
| 63478 | sandwich-duke | alert | 09:14Z |
| 64087 | sandwich-duke | peer_call | 09:14Z（之前 3 次 failure、parked、released、再 in_session） |

codex-runner 會把同一工作的 cut Item 取回並回報（kot-astra 64741 在 10:40Z 做了），telegram-http 常駐程式的 take connector 卻不會。

## 一手 log（各成員的 `<workspace>/.telegram-state/launchd.err.log`）
- hephaestus：`2026-12-17T09:16:18Z onsen inbox: item 978 (alert) from alert-dispatcher item:58296: handed on`；09:16:19Z item 1050 / 63378 同樣 `handed on`。之後沒有 `lanes: route item-58296-v…` 或 `item-63378-v…`，也沒有任何回報。這兩件當初分別由 reflex.155（12-16 08:11Z）、reflex.161（12-17 06:30Z）處理過。
- sandwich-duke：09:14:34–35Z 三件（62290、63478、64087）都 `handed on`，之後沒有 route、沒有回報。64087 之前由 reflex.433、reflex.435 處理過。
- lynceus：`2026-12-17T01:51:22Z item 344 (alert) … item:59598: handed on`，同樣沒有後續；12-16 16:13Z 由 reflex.44 處理過。

推測（要證實或推翻）：重取後 connector 把它交給 router，router 認得這個事件（item-<id>-vN）已經處理過（或同版本重複），就不再做事；可是也沒人把結果回報給 Onsen，Item 就永遠 waiting。

## 要做的
1. **重現**：寫測試。take 模式下，一個 Item 已經交給 lane 處理完（或還在處理），這時 Onsen 切斷它的租約，connector 重取。斷言：重取之後 Onsen 一定收到這個 Item 的回報。修前紅、修後綠。
   - 本地已經處理完的：回報 completed，帶當初的結果；沒有結果就照現有規則回報。
   - 還在處理中的：回報 in_session，接回原本那條。
   - 還沒處理的：照常交 router。
2. **修**：照第 1 點修 connector／router 的重取路徑。看 codex-runner 怎麼處理同一工作的 cut Item（`codex-runner/items.ts`、`codex-runner.ts`），對齊同一套規則。
3. **列出這 6 件現在該怎麼收**：用各成員 state 目錄（`.telegram-state/lanes/state.jsonl`、`.lanes/ledger*.jsonl`、`onsen` 相關狀態檔）判斷每一件本地是不是已經處理完，處理結果是什麼。只讀，不要改任何正在跑的 agent 的檔案。

## 怎麼做
- 只在 `~/codex-dev/cut-retake`（分支 `cut-retake`，從 `rel-1.59.61` 開）裡改，小步 commit，不要 push、不要併 main。
- 測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test <相關檔>`。跟 take、connector、onsen-items、wo200、wo212、lanes 路由有關的都跑。全套最後我跑。
- 這台機器負載很高，測試一次跑少一點的檔。
- 不要碰任何正在跑的 daemon、launchd、agent 資料夾（只讀可以），不要對任何人或 Onsen 送東西或回報，不要讀或印憑證。

## 回報
最後一則要有：
- 根因（附 log 或程式行號）
- 改了什麼
- commit 清單
- 新測試修前修後
- 跑過的測試和數字
- 6 件各自的判斷：本地處理過沒有、該回報什麼
- 做不到的和原因
