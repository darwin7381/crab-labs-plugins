| 編號 | 嚴重度 | 檔案與行（整合版） | 發現 |
|---|---|---|---|
| 1 | 會壞正式的 | [duty-officer.ts:1835](../plugins/telegram-http/duty-officer.ts#L1835)、[server.ts:2061](../plugins/telegram-http/server.ts#L2061)、[server.ts:5467](../plugins/telegram-http/server.ts#L5467) | 未啟用走領的成員也會保留舊按鍵，畫面恢復後實際送出原版已取消的選擇。 |
| 2 | 會壞正式的 | [server.ts:2846](../plugins/telegram-http/server.ts#L2846)、[server.ts:4503](../plugins/telegram-http/server.ts#L4503)、[lanes.ts:6970](../plugins/telegram-http/lanes.ts#L6970)、[.claude-plugin/plugin.json:4](../plugins/telegram-http/.claude-plugin/plugin.json#L4) | 主線與分身的 `chat_history` 遇到錯參數會成功回傳最近訊息，套件版本也從 1.59.16 倒退為 1.59.14。 |
| 3 | 要改才能出版 | [onsen-status.ts:201](../plugins/telegram-http/onsen-status.ts#L201)、[onsen-client.ts:1320](../plugins/telegram-http/onsen-client.ts#L1320)、[onsen-client.ts:515](../plugins/telegram-http/onsen-client.ts#L515) | 舊拉取的 Call 結果也進入新重試佇列，202 與永久 403 都會持續重送。 |
| 4 | 要改才能出版 | [fleet-mail.ts:262](../plugins/telegram-http/fleet-mail.ts#L262)、[fleet-mail.ts:335](../plugins/telegram-http/fleet-mail.ts#L335) | 舊拉取的 `send_to_agent` 接受沒有對到 Call 的 `item-…`，把原本會拒絕的呼叫標為不用回覆。 |
| 5 | 要改才能出版 | [server.ts:5334](../plugins/telegram-http/server.ts#L5334)、[server.ts:5350](../plugins/telegram-http/server.ts#L5350)、[server.ts:5820](../plugins/telegram-http/server.ts#L5820) | 拉取模式的健康數字和告警變了，且主 TUI 失聯時，別的通知串流仍可讓 `active_sessions` 顯示 1。 |
| 6 | 要改才能出版 | [server.ts:4903](../plugins/telegram-http/server.ts#L4903)、[onsen-edit.ts:29](../plugins/telegram-http/onsen-edit.ts#L29)、[onsen-edit.ts:37](../plugins/telegram-http/onsen-edit.ts#L37) | 拉取成員收到的編輯通知會補原發送時間，查不到時也會改變顯示文字。 |
| 7 | 要改才能出版 | [tools/canaries.txt:57](../tools/canaries.txt#L57)、[tools/canaries.txt:304](../tools/canaries.txt#L304)、[server.ts:709](../plugins/telegram-http/server.ts#L709)、[server.ts:3373](../plugins/telegram-http/server.ts#L3373) | 整合版缺兩個自己要求的字串，發版用的 pre-push 檢查回傳 1。 |
| 8 | 要改才能切第一隻走領的成員 | [onsen-items.ts:38](../plugins/telegram-http/onsen-items.ts#L38)、[onsen-items.ts:106](../plugins/telegram-http/onsen-items.ts#L106)、[lanes.ts:1920](../plugins/telegram-http/lanes.ts#L1920) | 關分身交回主線後，若重啟發生在主線已承接時，下一次會把同一列交給另一隻分身。 |
| 9 | 要改才能切第一隻走領的成員 | [onsen-claims.ts:185](../plugins/telegram-http/onsen-claims.ts#L185)、[onsen-claims.ts:234](../plugins/telegram-http/onsen-claims.ts#L234)、[onsen-client.ts:503](../plugins/telegram-http/onsen-client.ts#L503)、[server.ts:4622](../plugins/telegram-http/server.ts#L4622) | 排程正常收工卻缺回執時，主線和分身都能留下持續續租、重啟也不報 cut 的 claim。 |
| 10 | 要改才能切第一隻走領的成員 | [lanes.ts:4040](../plugins/telegram-http/lanes.ts#L4040)、[lanes.ts:4057](../plugins/telegram-http/lanes.ts#L4057)、[onsen-status.ts:202](../plugins/telegram-http/onsen-status.ts#L202)、[onsen-claims.ts:234](../plugins/telegram-http/onsen-claims.ts#L234) | 同行 Call 已交本地回執摘要，Item 仍會在零次結果 PUT 的情況下完成，Core 的 Call 結果為空。 |
| 11 | 要改才能切第一隻走領的成員 | [onsen-client.ts:873](../plugins/telegram-http/onsen-client.ts#L873)、[lanes-main.ts:505](../plugins/telegram-http/lanes-main.ts#L505)、[lanes-main.ts:832](../plugins/telegram-http/lanes-main.ts#L832)、[lanes.ts:6115](../plugins/telegram-http/lanes.ts#L6115) | 延後交主線時，查 Call 的 GET 404 會把本地工作結案，Core 上已交回的 Item 卻仍是 waiting。 |
| 12 | 要改才能切第一隻走領的成員 | [server.ts:1947](../plugins/telegram-http/server.ts#L1947)、[server.ts:1995](../plugins/telegram-http/server.ts#L1995)、[server.ts:2046](../plugins/telegram-http/server.ts#L2046)、[duty-officer.ts:1055](../plugins/telegram-http/duty-officer.ts#L1055) | 重畫途中重啟會遺失原 Action 的按鍵，即使同一個 TUI 和選單都還在。 |
| 13 | 要改才能出版 | [duty-officer.ts:1027](../plugins/telegram-http/duty-officer.ts#L1027)、[duty-officer.ts:1094](../plugins/telegram-http/duty-officer.ts#L1094)、[startup-picker.ts:317](../plugins/telegram-http/startup-picker.ts#L317) | 一次列舉監看對象失敗，值班員會放棄按鍵，啟動選單監看器則仍把前後兩張畫面當作連續。 |
| 14 | 要改才能出版 | [screen-status.ts:329](../plugins/telegram-http/screen-status.ts#L329)、[screen-status.ts:346](../plugins/telegram-http/screen-status.ts#L346)、[server.ts:2103](../plugins/telegram-http/server.ts#L2103)、[duty-officer.ts:1112](../plugins/telegram-http/duty-officer.ts#L1112) | 實錄的模型選單切到確認視窗時，舊 Action 可以一直不關，同一個 pane 的新問題也無法出現。 |
| 15 | 要改才能切第一隻走領的成員 | [onsen-items.ts:150](../plugins/telegram-http/onsen-items.ts#L150)、[server.ts:5218](../plugins/telegram-http/server.ts#L5218)、[duty-officer.ts:1308](../plugins/telegram-http/duty-officer.ts#L1308)、[onsen-claims.ts:169](../plugins/telegram-http/onsen-claims.ts#L169) | 值班員首次驗證按鍵會占住整頁輪詢達 30 秒，鍵已送出，claim 卻先在第 20 秒退回。 |
| 16 | 要改才能切第一隻走領的成員 | [server.ts:5186](../plugins/telegram-http/server.ts#L5186)、[roamer-items.ts:79](../plugins/telegram-http/roamer-items.ts#L79)、[roamer-items.ts:96](../plugins/telegram-http/roamer-items.ts#L96) | 漫遊成員尚未選對話時可執行的連接器指令，遇到 cut 之後就無法再領。 |
| 17 | 可以之後 | [startup-picker.ts:233](../plugins/telegram-http/startup-picker.ts#L233)、[startup-picker.ts:415](../plugins/telegram-http/startup-picker.ts#L415)、[startup-picker.ts:427](../plugins/telegram-http/startup-picker.ts#L427) | Telegram 按鈕另有一套單張畫面判斷，重畫的一幀就能讓它回覆「claude 繼續了」。 |
| 18 | 要改才能切第一隻走領的成員 | [onsen-client.ts:1148](../plugins/telegram-http/onsen-client.ts#L1148)、[onsen-client.ts:1155](../plugins/telegram-http/onsen-client.ts#L1155)、[onsen-client.ts:1158](../plugins/telegram-http/onsen-client.ts#L1158) | 結果 PUT 404 的拒收檔寫完、錯誤日誌落筆前若重啟，這次拒收會留下零行 `[error]`。 |
| 19 | 只是觀察 | [startup-picker.ts:109](../plugins/telegram-http/startup-picker.ts#L109) | 舊函式 `paneHasPickerCursor` 在兩版的執行程式中都沒有呼叫者。 |
| 20 | 要改才能切第一隻走領的成員 | [lanes-main.ts:242](../plugins/telegram-http/lanes-main.ts#L242)、[lanes-main.ts:1436](../plugins/telegram-http/lanes-main.ts#L1436)、[server.ts:4360](../plugins/telegram-http/server.ts#L4360)、[channel-bot-control.ts:1504](../plugins/telegram-http/channel-bot-control.ts#L1504) | daemon 重啟前若有待重試的用量探測重開記錄，主 TUI 未接回時仍會自動要求停止並重開它。 |
| **結論** | | | **不能出版** |

## 範圍

以指定的 `origin/main`（`9ed3d4e`）作為舊拉取成員的行為基準，對照 `origin/chiron/v2-fix1`（`d79eb28`）。兩版共同祖先是 `6c1ee38`，兩個指定版本間共有 94 個檔案不同。內文未列目錄的程式行號均相對於整合版的 `plugins/telegram-http/`，基準版的行號另標 main。

## 出版會改到舊拉取成員

**1．人按的選項。** 兩版都關閉 `ONSEN_TAKE`，以相同選單進入 `/onsen/action`。在私人 tmux 的啟動選單重畫時按第一項，再讓原選單回來。main 回 202，隨後取消 Action，送出 0 鍵。整合版同樣回 202，隨後送出 1 次 Enter 並報 applied。值班員也做了獨立對照。改掉權限問題的一段文字，按第二項，再恢復原文，main 取消 1 次、送 0 鍵，整合版取消 0 次、送出 Down、Enter。兩個入口共用新邏輯，成員名單擋不住這個差異。現有 `duty-officer-actions.test.ts:215` 把新版結果列為期望，只驗了新行為。

**2．查歷史記錄。** 用 `chat_history({query:"needle"})` 呼叫兩版的工具處理路徑。main 回 MCP 工具錯誤、提示用 `q`，HTTP 查詢 0 次。整合版發出 1 次 `/messages?agent=adam&limit=20`，把一般查詢結果交給使用者。主線與分身接的都是 `queryHistory`。main 在 `onsen-client.test.ts:286` 起的錯參數測試沒有隨整合版帶回來。兩個版本欄位（`package.json:3` 與 plugin manifest）和 CHANGELOG 也都倒退。兩版已共有 1.59.15 的訊息 ID 查找實作，這次遺失的是 1.59.16 的參數驗證及發版記錄。

**3．回報與重送。** 拉取的排程回執仍由 `lanes.ts:8015` 進入 `CallFacts.receipt`。它產生的舊格式含 `body.result`，在 `onsen-client.ts:1320` 無條件被移出原佇列。對同一筆結果做兩輪同步，得到下表。main 的首送沒有 HTTP 冪等鍵，整合版每輪都帶同一鍵。新規則符合走領的結果契約，但在舊拉取上，永久拒收會變成一直待送的回執。

| 同一 PUT 每次都回 | main 的 PUT 次數及狀態 | 整合版的 PUT 次數及狀態 |
|---|---|---|
| 200 | 1，結清 | 1，結清 |
| 202 | 1，結清 | 2，仍待送 |
| 403 | 1，已存拒收檔 | 2，仍待送 |
| 404 | 1，已存拒收檔 | 1，已存拒收檔 |

**4．呼叫的收件語意。** 在沒有可對應 Call 的拉取工作裡，呼叫 `send_to_agent`，給 `line=call`、收件人、文字及 `reply_to=item-example`，省略 `because`。main 回工具錯誤，遞送函式執行 0 次。整合版只檢查字串前綴就認作回覆，執行 1 次，參數是 `no_reply=true`，數字引用和 Call ID 都是空的。收件端因此會把這件新工作視為不用回覆。既有 `onsen-reply-ref-daemon.test.ts` 兩例都通過，測到的是已知 Call 的引用和數字訊息 ID，未涵蓋找不到對應 Call 的 `item-…`。

**5．換版時的健康指標。** 兩個拉取 daemon 各建立一個已能列出工具、尚未開通知 GET 的 MCP session。main 報 1，整合版報 0 並記錄主線未接回。走領的 daemon 測試另驗了三種情況（`onsen-take-daemon.test.ts:182`）。完全沒有串流時為 0，只有其他 PID 或未知 PID 的串流時均為 1。主線在 registry 有記錄時，三者各有一個警告、零次重開 TUI。再測 registry 沒有主線、但有另一個 MCP client 接通時，實得 1，連主線未接回的警告也是 0 次。若換版程序把正數當成主線已接回，只有其他用戶端在線的情況會誤判。健康端點數的是全部活串流，警告另外比對主線 PID。

**6．編輯通知。** 同一則缺原發送時間的 Telegram 編輯，main 顯示「改了他 ??:??Z 那一則」，整合版顯示「改了那一則」。有快取時整合版會顯示原發送時間。兩版格式器對照與整合版的拉取 daemon 測試都驗到這個共用入口。這項差異只影響人讀到的文字。

**7．出版檢查。** 把目標 SHA 和模擬的 ref 資料送進本機 `sh tools/pre-push`。main 的 377 個標記全在，整合版的 379 個中有 2 個失敗。兩處都是呼叫或簽名已加入 `hooks`，舊標記仍要求完全相同的字串。這足以使有安裝此 hook 的出版環境拒絕該 ref。runner 是否安裝此 hook 未驗證。

## 走領後的交付與結果

**8．交回的目的地。** 讓同行 Call 進入 `adam.reflex.1`，從真實 MCP 工具呼叫 `lane_close`，主線收到「分身被關掉」並用自己的 did 承接。在主線回合結束前重啟 daemon，事件依序記下了這五步。

`in_session(adam.reflex.1) → reassigned(分身被關掉) → in_session(main) → cut(main) → in_session(adam.reflex.2)`

本機 Fleet Core 顯示重領清單為 `waiting / session_id=main / reason=cut / note=null`，Item 詳情仍有原來的 reassigned 事件和 note。重啟會關閉舊的本地承接記錄（`lanes-main.ts:263`）。新清單只有 `main + not_taken` 一定查詳情，`main + cut` 就套用一般路由。契約允許重交，這次壞在重交到了另一段對話。既有測試各自涵蓋主線承接後正常收工，以及承接前斷線，沒有涵蓋承接後這個重啟點。

**9．沒有生出排程回執。** 兩條 daemon 路徑都重現。其一讓排程分身正常退出但未呼叫 `receipt`。其二關分身，讓主線承接、final Stop 並回 idle。兩者都有只有 `completion`、缺 `receipt` 的 `scheduled-results.json` 項目。重啟後仍把原 Item 列進 `held_item_ids`。本機 Core 與 PostgreSQL 也停在 `claimed`，事件只有 created、claimed、in_session。按重啟後的持有清單再送兩次 observation，兩次都把同一 claim 的 `expires_at` 往後延。原因是等待結果的本地 completed 已讓 `owns()` 回傳 false，重啟跳過 cut，同時同步器遇到沒有回執就返回。只要觀測持續續租，程式沒有自行離開這個狀態的路。現有排程案例（`onsen-take-daemon.test.ts:1783`）全部先提供回執輸入。

**10．同行已交回的結果。** 分身收到帶 Call ID 的同行呼叫，透過 `receipt` 寫一段可辨識的摘要，再用 `notify_joey` 完成剩下的通知。daemon 的本地帳本有摘要，Item 回報依序是 in_session、completed，對該 Call 的結果 PUT 共 0 次。Core 的獨立驗證得到 Item 和 Call 均 completed，`Call.result=null`。分身收尾雖有把摘要交給 `calls.ended`，走領的 `CallFacts.emit` 會直接返回，只有 schedule 有等待結果的旗標。這個案例有一筆實際結果，因此觸及已定 87。另外發給 Joey 的通知無法替原呼叫者保存這筆結果。

**11．GET 404 的另一條路。** 延後交回主線的排程會先查 Call。在本機 HTTP 替身讓 `GET /v1/calls/<id>` 回 404，daemon 將本地訊息標為 `done/call_already_final`、結清主線義務。Core 替身上的列仍為 `waiting/reassigned`，主線收到 0 次，該列只留 in_session、reassigned。把同一 GET 改回 200、Call 為進行中，就能交到主線。這發生在下一次 take 之前，尚未送出結果 PUT。真實部署中此 GET 是否會遇到 404 不確定。這項重現只證明一旦遇到，兩邊狀態會分歧。

**12．重畫途中重啟。** 在真 tmux 的原選單上讓畫面暫時只剩重畫文字，讓人按的 control 進入 deferred。另一列 `/help` 在此期間正常完成。保持走領、只重啟 daemon，再恢復同一 pane 和選單。原列實際走 `deferred → cut → not_applied`，新開了另一個 Action，舊按鍵送入 TUI 共 0 次。啟動選單只把 Action 對應保存在記憶體，建立新 Action 時鍵還包含目前時間。值班員雖有落盤，啟動的 `cancelOrphans()` 會先取消原 Action。同目錄實測取消 1 次、恢復後回 gone。既有「重啟後能按」測試（`duty-officer-actions.test.ts:251`）沒有呼叫 `start()`。忙碌切換的 daemon 測試（`onsen-take-daemon.test.ts:2222`）在重啟前改回 409，只驗到 cut。

**16．漫遊成員沒有目標時的指令。** 在尚未選過對話的漫遊 daemon 送 `/roam_status`。本機 HTTP 替身已接受 take 後扣住回應，強制結束 daemon、讓測試時鐘前進 50 秒，再重啟。原列的事件只有 created、claimed、lease_expired，狀態為 `waiting/cut`。同時送的新 `/roam_status` 領 1 次、正常完成。舊列自始至終只領過 1 次，重啟後再領 0 次。直接從既有 cut 等待列啟動也得到相同結果。一般入口允許這類指令沒有目的地，cut 分支卻先要求 `ready(destination)`。目的地取自建立當時的選擇，當時未選過對話就一直是空值。

**18．拒收的兩個落盤點。** 在結果 PUT 真回 404、拒收檔 append 完成後，於發出錯誤日誌前對測試子行程送 SIGKILL，重啟並同步兩次。實得 PUT 1 次、拒收檔 1 列、錯誤日誌 0 行。恢復邏輯找到原拒收鍵就直接返回，跳過後面的日誌。一般 404 的原 claim 完成路徑另有驗證。這一項只影響契約要求的那一行告警。

**20．重啟後仍會執行舊的 TUI 重開要求。** 單純失去通知串流的啟動檢查只有警告。另一條路徑會在用量探測要求重開失敗時，把 `item_restart_retry=usage_limit_probe` 寫回主線日誌。把程式可寫出的這個狀態留在上次的日誌，關閉 MCP client，重啟走領 daemon 且不重連 TUI。實測 `/healthz` 為 0、警告 1 次，第一輪約 5 秒的 main tick 仍呼叫重開函式 1 次。測試攔住了該呼叫。實際接線會進入 `stopTuiForRestart`。這個重試沒有先驗證目前是否還有通知串流或對應的工作。C3 既有的「執行中、確認卡住」測試另有明確的重開條件，此處發生在只換 daemon 之後。

## 選單輪詢、逾時與舊路徑

**13．先分清楚哪項讀取失敗。** 單一 pane 擷取失敗時，兩個監看器會清除前一次關閉證據。列舉監看對象失敗時，值班員卻把例外轉成空清單，`release()` 對等待的按鍵執行 `finish(false)`。實測只丟一次列舉例外，原選單恢復後結果仍為 false、送出 0 鍵。走領時這個 false 會回報 not_applied。漫遊目標的 `tmux has-session` 逾時也會變成空清單（`roamer-control.ts:165`、`roamer-control.ts:1438`）。同一序列用在啟動選單監看器，第一次看到輸入框、一次列舉失敗、再次看到輸入框就會確認關閉，因為中間那一輪沒有呼叫觀察函式。現有 `startup-picker-wo168.test.ts:73` 注入的是擷取失敗。

**14．畫面很穩，舊問題仍不消失。** 用 repo 內的 19 張純文字實錄重放。啟動選單辨識器能在 `cc-05-model.plain` 找出可操作選單，`pickerScreen` 卻把種類判為空值，因為「Select model」下方還有一行選模說明，程式只比對題目的最後一行。換成完整的 `yes-no-confirm-1.txt` 後，辨識結果是 `switch_confirm`。每 2 秒讀一次、連讀 20 張，舊選單確認關閉 0 次。`MenuExit` 遇到未知原種類，只接受輸入框作為替代證據，所以繼續顯示相同確認選單也無法解開。在這個 pane，新 Action 會被 `holding` 擋下。只有重畫或不斷變動、看不出替代畫面時，繼續等待符合契約。現有跨種類測試用單行標題和人工編號的 effort 清單（`onsen-screen-menu-daemon.test.ts:211`），與這組實錄不同。

**15．其他列會等多久。** 將已開啟的值班員問題和無關訊息放在同一頁，按第二項，讓 tmux 替身持續回傳同一張完整選單。值班員按 Down、Enter，等 15 秒，再按一次並再等。第一次 `retry()` 返回後才有機會登記 deferred。連接器在約第 20 秒依未綁定計時器送出 not_taken，原工作又可被領。實測該次輪詢下一列到 **30.415 秒**才進入路由，前一列共送 4 個鍵，Core 替身只收到 not_taken。問題是回報與實際操作分歧，以及另一列的延遲。按鍵已登記 deferred 後，其他 Item 可照常完成（見第 12 項）。另外讓第一個監看目標的 tmux 子行程停到實際逾時，該次讀取在 8.054 秒回未知，下一個健康 pane 在 8.064 秒才被觀察。這段等待影響同一輪監看的其他 pane。

**17．Telegram 啟動選單的判斷。** `handleStartupPickerCallback` 對第一次重畫或讀不到的畫面會立即告訴 Telegram 使用者選單已不在。送出 Enter 後，`driveStartupPicker` 只要一次讀到沒有選單的文字就回 ok。用私人 tmux 接收 Enter，依序餵入完整選單、完整選單、`rendering`，第 3 次擷取就回 ok，共用辨識器對這張畫面回未知。Telegram 因此能顯示「已選好，claude 繼續了」。送出鍵與證實離開是兩個可分別觀測的事件。單張判斷在 main 已存在。

**19．未使用的舊函式。** 搜尋兩版的執行程式，`paneHasPickerCursor` 均只有定義處。

## 看過且在下列情況沒有發現問題

- 舊拉取正常收件、去重、`/inbox/ack` 及暫時遞送失敗後重送，在兩版的 inbox 案例均通過。成員被 Core 明確認作 take 時，舊 puller 會依 `409/take_member` 暫停。
- 拉取成員的訊息、用量牆和喚醒通知仍送舊回報。排程開始回執在 pull 實收 1 次，take 為 0 次。結束回執另見第 3 項。
- 拉取的本機保溫仍由 agent-inbox 依 `KEEPWARM_LOCAL` 查信及提醒。閒置保溫、未讀提醒、信箱查詢失敗暫停，以及走領自建保溫 Item 的案例均通過。
- 一般未結束、已綁定的列在 daemon 重啟後以原 claim 報 cut。測了 transcript 有結束標記、夾入另一個人的輸入及未完成的 Stop，均未據此推定完成。
- 走領的排程**已經產生結果**時，PUT 202、204、206、重新導向、403、429、503 或斷線均保留結果。實際 Core 收下但客戶端遺失回應後，共送了兩次 PUT 200、用了 1 把鍵，原 claim 只有 1 個 completed。直接 PUT 404 只送 1 次，也只完成原 claim 1 次。一般 GET 失敗沒有被結果傳送器當成直接 PUT 404。
- `lane_close` 關掉正在跑、排隊中、正要優雅退出的分身及處理信件的分身，均會以 `reassigned` 和「分身被關掉」交回。另送一次意外 SIGTERM，原 claim 報 cut、失敗次數加 1，能再領。
- 本機 Core 在有效持有人在線時會拒絕另一支連接器的查詢。兩支不同 ID 同時對同一列送 take，只有持有人取得 1 個 claim，另一支收到 `409/not_current_connector`，事件紀錄只有 1 次 claimed。
- 漫遊成員已有接收對話時，同一工作目錄內兩個有各自 UUID 的 TUI、切換對象後的晚到回覆，以及原對象換 PID 再上線，都通過既有 daemon 測試。第 16 項是建立指令時尚未選目標的情況。

## 在這個環境跑過的

| 版本與範圍 | 結果 |
|---|---|
| 整合版，19 個既有 Bun 測試檔 | **568 通過，0 失敗，2 跳過**。含走領單元 162、真 daemon 配本機服務替身 120、Actions／Calls／client／connector／inbox 109、Item 寫入 14、C5 分身 20、保溫 26、值班員 59、啟動選單及畫面 34、信件與用量牆 22、主線與分身的回覆引用 2。 |
| 指定 main，4 個既有測試檔 | **96 通過，0 失敗**，含 inbox 20、Calls 25、值班員 Actions 28、保溫 23。 |
| 本次兩版對照及故障重現 | **36 個獨立重現案例通過，0 失敗**。包含真 daemon、私人 tmux、19 張實錄、交回後的再次領取、SIGKILL 和刻意遺失回應。有些案例以重現缺陷為通過條件。基準版另略過 2 個只針對新版介面的探針。 |
| 本機 Fleet Core 0.42.4（`88f54b1`）與 PostgreSQL | **7 個情境**，涵蓋外來連接器查詢、同列並領、交回後 cut、排程缺回執、200 回應遺失、直接 404、同行結果。使用記憶體測試身分、127.0.0.1 HTTP 與 55433 上兩個獨立的拋棄式資料庫，完成後均已刪除。 |
| 本機出版標記 | main **377/377**。整合版 **377/379**，hook 結束碼 **1**，見第 7 項。 |

Bun 為 1.4.2，以離線鎖檔相依套件執行。私人 tmux 畫面擷取測試首次因 Unix socket 路徑過長失敗，改用 repo 內較短的暫存路徑後，該檔 28/28 通過，表中使用重跑結果。Fleet Core 使用本機已有的 FastAPI 0.162.0，該版 requirements 指定 0.162.4，結果對應前者。

## 在這個環境跑不了的

- `screen-status-recorded.test.ts` 的 2 例需要 Chiron 工作站的標註樣本與機器既有的例外記錄，隔離環境沒有這些資料。第 14 項使用的是 repo 內可重放的不同樣本。
- 未跑需要讀取憑證檔的全套整合測試，例如 `bench-cred.daemon.test.ts`。`onsen-screen-menu-daemon.test.ts` 的既有啟動流程會寫入及讀取測試憑證檔，因此改以記憶體測試身分啟動 daemon 複驗選單。真人 Claude TUI、Telegram、正式機與使用中的共用測試台也未連線，因此沒有全隊部署數據、實際發生率或真人端到端驗收。
- 本機快取未提供指定的 FastAPI 0.162.4，未用該相依版本重跑 Core。

## 要負責人定的問題

1. 主線接手排程時，由哪個入口提交含 run、outcome 與結果文字的回執？對已經留下「待完成、缺回執」的舊 claim，由誰安排重交？
2. 主線失聯、其他 MCP 用戶端仍在線時，換版程序需要讀哪個主線專屬就緒訊號？現有 `active_sessions` 和 `[warn]` 對應的對象不同。
3. 若遠端 Call 已終止或無法查到，但 Core 仍明列 Item 等待主線，誰負責將這列正式結案、用哪個 outcome？這個決定影響第 11 項的恢復方式。

不能出版
