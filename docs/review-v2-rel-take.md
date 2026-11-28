| 嚴重度 | 情境 | 檔案與行 | 一句話 |
|---|---|---|---|
| 會掉東西 | 切走領，舊排程回執 | [onsen-client.ts:548](../plugins/telegram-http/onsen-client.ts#L548)、[onsen-client.ts:1488](../plugins/telegram-http/onsen-client.ts#L1488)、Core `onsen_calls.py:1286` | 舊 ACK 還沒到 Core 就切時，舊排程回執收到 200、退出待送，呼叫者到 Item 結案仍讀到空結果。 |
| 會掉東西 | 切走領，舊排程失敗回報 | main `lanes.ts:7598`、[onsen-client.ts:1503](../plugins/telegram-http/onsen-client.ts#L1503)、Core `onsen_calls.py:1277` | 即使舊 ACK 已提交，同一筆待送的 `failed` 在 main 重送後讀到 `failed`，切走領後重送卻讀到 `completed`。 |
| 會掉東西 | 走領，依 run 查 Call | [onsen-client.ts:199](../plugins/telegram-http/onsen-client.ts#L199)、[onsen-client.ts:1294](../plugins/telegram-http/onsen-client.ts#L1294)、Core `onsen_calls.py:1156` | 回執帶正確 run 卻缺 Call ID 時，較新的同行 Call 只要引用同一個 run 就會收到排程結果，之後同行送進自己的答案也改不回來。 |
| 會掉東西 | 走領，分身交排程回執 | [lanes.ts:7285](../plugins/telegram-http/lanes.ts#L7285)、[lanes.ts:8013](../plugins/telegram-http/lanes.ts#L8013) | 處理 run 764 的分身填 765，工具回報已排隊，765 收到 764 的摘要與清單，764 結案記「沒有回執」。 |
| 會掉東西 | 退回，待送的同行與排程回執 | [onsen-client.ts:527](../plugins/telegram-http/onsen-client.ts#L527)、[onsen-client.ts:787](../plugins/telegram-http/onsen-client.ts#L787)、main `onsen-client.ts:766`、`onsen-client.ts:889` | 同行與排程各一份待重送的真回執仍在磁碟，main 卻顯示待送 0，呼叫者兩筆都讀不到。 |
| 會掉東西 | 退回，待送回報與自我提醒 | [onsen-client.ts:742](../plugins/telegram-http/onsen-client.ts#L742)、main `onsen-client.ts:98`、`onsen-client.ts:904`、`onsen-client.ts:971` | main 把結案回報的 409 和未認得的自我提醒建立紀錄都移進拒收檔，兩件都退出自動重送。 |
| 要改才能切第一隻正式成員 | 雙向切換，撤回及待交件 | [onsen-inbox.ts:270](../plugins/telegram-http/onsen-inbox.ts#L270)、[server.ts:5249](../plugins/telegram-http/server.ts#L5249)、Core `onsen5.py:535`、`onsen_items.py:710` | 實際兩組 daemon 都把已撤回的同行呼叫送進分身車道，退回後舊收件匣也看不到仍在等的自我提醒。 |
| 要改才能切第一隻正式成員 | 退回權限 | Core `onsen_items.py:224`、`docs/CONTRACT.md:572`、`docs/CONTRACT.md:625` | 本機 Core 用有切換權的身分仍在預設設定收到 403，第 47 條寫正式機不開反切。 |
| 要改才能切第一隻正式成員 | 第 21 項另見主線斷線 | [onsen-claims.ts:167](../plugins/telegram-http/onsen-claims.ts#L167)、[lanes-main.ts:681](../plugins/telegram-http/lanes-main.ts#L681)、[server.ts:4621](../plugins/telegram-http/server.ts#L4621) | 查 Call 遇 503 後主線串流消失，Core 恢復且過了一整個租期，未交付的 claim 仍被續租，主線接回才繼續。 |
| 要改才能切第一隻正式成員 | 第 3 項，仍可重現 | [onsen-client.ts:615](../plugins/telegram-http/onsen-client.ts#L615) | 403 的第一行錯誤已寫出、重試標記尚未落盤時殺程序，重開會把同一錯誤再記一次，回執仍在。 |
| 只是觀察 | 第 5 項，修好 | [server.ts:5812](../plugins/telegram-http/server.ts#L5812)、[lanes.ts:644](../plugins/telegram-http/lanes.ts#L644) | 同工作區另一個 TUI 單獨連線得到 false，登記與車道主線的 UUID 相符、對端 PID 也相符時，`main_stream` 才轉真。 |
| 只是觀察 | 第 9 項，原重現修好 | [onsen-client.ts:568](../plugins/telegram-http/onsen-client.ts#L568)、[onsen-client.ts:747](../plugins/telegram-http/onsen-client.ts#L747) | 排程真無回執時只寫 Item 事件，舊 claim 有真回執待送時，新 claim 等它，晚到的真回執也能成為第一筆。 |
| 只是觀察 | 第 10 項，原重現修好 | [onsen-client.ts:542](../plugins/telegram-http/onsen-client.ts#L542)、[onsen-client.ts:1418](../plugins/telegram-http/onsen-client.ts#L1418) | 同一同行 Call 重新被領，前一個 claim 的真結果仍是 503 時，後一個 claim 也不會搶先報完成。 |
| 只是觀察 | 第 21 項，原重現修好 | [onsen-claims.ts:257](../plugins/telegram-http/onsen-claims.ts#L257)、[lanes-main.ts:585](../plugins/telegram-http/lanes-main.ts#L585) | 六次 503 沿用同一 claim，Core 恢復後主線收到一次，失敗計數為 0。 |

## 全套數字

在 `txmonster01-trx40-btoffice` 用 Bun 1.4.2，依兩個 commit 各自受 Git 管理的測試清單逐檔跑。每版 258 個 Telegram 檔（含子目錄）加 5 個 Discord 檔，每檔獨立啟動 `bun --no-env-file --no-install test ./<檔名>`。下表各格依序為**通過／失敗／跳過**。每列單獨計數，複驗不累加。

| 測試範圍 | 每版檔數 | 上次候選 `de13c4b` | 本次候選 `0c2830c` |
|---|---:|---:|---:|
| Telegram 原檔首跑 | 258 | 2238／68／11 | 2250／68／11 |
| Discord 原檔首跑 | 5 | 37／0／0 | 37／0／0 |
| **全 repo 原檔首跑** | **263** | **2275／68／11** | **2287／68／11** |
| 受環境影響的 Telegram 檔，以隔離 fixture 複驗 | 24 | 216／2／0 | 216／2／0 |
| 上列 24 檔替換首跑，其餘沿用原檔（含 Discord） | 263 | 2430／3／11 | 2442／3／11 |
| 走領 daemon 原檔另跑全檔 | 1 | 136／0／0 | 137／0／0 |
| **全 repo，採用上述 25 檔的完整複驗結果** | **263** | **2431／2／11** | **2443／2／11** |

**首跑新增失敗 0。** 兩版各 25 個檔案回傳非零，逐一依檔名和失敗案例名比對，清單相同。`onsen-take.test.ts` 從 165 過增至 176 過。`onsen-take-daemon.test.ts` 從 135 過、1 敗增至 136 過、1 敗。其餘 261 檔數字逐檔相同。

- 24 檔複驗有 22 檔在兩版全過。原 fixture 有的會碰禁用檔名、在 repo 外建暫存目錄，或超過 Unix socket 路徑長度。另有 `wo165` 依賴兩檔的修改時間有先後。隔離副本使用中性檔名、合成身分、repo 內短路徑及明確的時間先後，保留原斷言。首跑有些檔案在載入或 `beforeAll` 就中止，因此通過數的增幅大於原先的失敗數。
- 兩版的 observation 在 200 毫秒內預期 1 次 PUT，均收到 2 次，複驗各 9 過、1 敗。兩版的 PID 重用測試都用 macOS 日期字串對 Linux 的程序啟動 ticks，隔離後各 1 過、1 敗。另給可比較的 Linux 啟動值，各 2/2。這組平台對照另計，表內保留原案例的失敗。 [onsen-observation.test.ts:95](../plugins/telegram-http/onsen-observation.test.ts#L95)、[onsen-step3-daemon.test.ts:149](../plugins/telegram-http/onsen-step3-daemon.test.ts#L149)
- 第 25 個失敗檔是走領 daemon 原檔。「其他 PID 先連、忙碌主線較晚開 GET」在首跑等待主線健康逾時，兩版同一案例單獨跑均 1/1。完整原檔另外獨立執行，基準 136/136、候選 137/137，這兩次取代首跑計入末列。首跑逾時的原因不確定。第 5 項另用兩個存活 PID 覆驗。 [onsen-take-daemon.test.ts:203](../plugins/telegram-http/onsen-take-daemon.test.ts#L203)

## 在這個環境跑過的

出版單位是一隻成員。切過去和退回分別使用候選副本 `origin/chiron/v2-rel` 的 `0c2830c` 與 marketplace main `1310d50`（1.59.17），兩版沿用該成員的本機狀態目錄。全套回歸的比較基準是 `de13c4b`。表中未註版本的檔案屬候選版，main 的檔案在 `plugins/telegram-http/`，Core 行號來自本機 Fleet Core `88f54b1`（0.42.4）的 `app/` 和 `docs/`。上回第 4、22–28 項依這次的逐成員出版辦法移出判定。

額外的 25 個重現與對照中，20 個經 127.0.0.1 的真 Core HTTP 和 PostgreSQL，5 個用本機 HTTP 替身、程序或啟動器。25 個都得到下述預期觀測，有些斷言的是缺陷，沒有併入全套。這些測試使用合成身分，daemon 的 TUI 對端由 MCP SDK 或分身腳本擔任。資料庫使用 127.0.0.1:55433 上本輪專用的 `codex_call_1445` 前綴，測後查得剩餘 0 個。兩版各 379/379 個出版標記也用本機 ref 通過。

### 走領成員與上次五項

- **第 3 項，403 重試。** 在第一行錯誤寫完時送實際的 SIGKILL，同一目錄重啟再同步兩次，合計 3 次 PUT、2 行相同錯誤、0 列拒收，待送 152 bytes。對照組改在 404 拒收紀錄落盤後殺程序，合計 1 次 PUT、1 行錯誤、1 列拒收，待送 0。第 3 項沿用上次對重複錯誤日誌的門檻。這個中斷點沒有丟回執。 [onsen-client.ts:617](../plugins/telegram-http/onsen-client.ts#L617)
- **第 5 項，主線身分。** 真 daemon 與 MCP SDK 共用工作區，A 是車道主線，B 以另一個存活 PID 和 UUID 開通知 GET。A 沒登記時讀到 `active_sessions=1, main_stream=false`，恢復 A 的登記但只有 B 連線仍是 1／false，A 自己接回後才是 2／true。 [server.ts:5808](../plugins/telegram-http/server.ts#L5808)、[onsen-take-daemon.test.ts:209](../plugins/telegram-http/onsen-take-daemon.test.ts#L209)
- **第 9、10 項，舊 claim 的真回執。** 排程與同行各建一通。A 寫真回執，第一次 PUT 回 503。只把這筆測試租約提前到期，讓 B 重領並結束回合。再回一次 503，此時 Core 仍是 `claimed`、0 個 `completed` 事件、Call 結果為空。第一次 PUT 200 後才完成，兩個案例都讀回 A 原來的文字。另建一筆沒有回執的排程，完成前後共 0 次結果 PUT，事件 note 正是「沒有回執（run 682）」。重開後錯的主線 UUID 沒有補入，原 UUID 晚到的回執送 1 次，呼叫者讀到真結果。 [onsen-client.ts:568](../plugins/telegram-http/onsen-client.ts#L568)、[onsen-take.test.ts:2155](../plugins/telegram-http/onsen-take.test.ts#L2155)
- **第 21 項，主線查 Call。** 分身交回主線後，讓查詢連續 6 次回 503。第 47 秒執行 Core 的租約清理，仍是同一 claim，剩餘約 43 秒。約第 75 秒查詢成功，原主線收到 1 次並回報 `in_session`，0 次 `not_taken`、0 次失敗。另一組只回 1 次 503，隨即斷開主線 SSE 並恢復 Core。51 秒後 `in_session_at` 仍空，租約還有約 41 秒。接回後同一 claim 交付 1 次。程式在沒有主線串流時跳過重查，等待查詢期間也停掉 20 秒未綁定的計時器，活著的 daemon 仍把該 ID 列入續租。持續缺席沒有釋放時限。實測到主線接回為止。 [onsen-claims.ts:167](../plugins/telegram-http/onsen-claims.ts#L167)、[lanes-main.ts:681](../plugins/telegram-http/lanes-main.ts#L681)、[server.ts:4621](../plugins/telegram-http/server.ts#L4621)
- **兩種排程回執錯投。** 一組在真分身 MCP 工具上，把 764 這回合的 `receipt.run_id` 填成另一筆存在的 765。daemon 找不到吻合的本回合事件，仍回報已排隊。本機 Core 替身在 765 收到 764 的摘要及勾選清單。另一組在真 Core 建立排程 A，之後建立收件人相同、引用同一 run 的同行 Call B。用正確 run、無 `call_id` 的待送排程回執同步，查詢按新到舊回 B、A，連接器取第一列。以呼叫者身分讀回 A 仍空、B 是排程的文字。B 再送自己的真回執，呼叫者仍讀到排程文字。這個路徑需要回執缺 Call ID，已帶正確 ID 的回執直接寫指定 Call。 [lanes.ts:8013](../plugins/telegram-http/lanes.ts#L8013)、[onsen-client.ts:1291](../plugins/telegram-http/onsen-client.ts#L1291)、[onsen-take-daemon.test.ts:1978](../plugins/telegram-http/onsen-take-daemon.test.ts#L1978)
- **分身、信、保溫、漫遊。** 原檔涵蓋分身關閉時正在跑、還在排、已交回主線後才重啟，以及 SIGTERM／SIGKILL。結果 PUT 回應丟失時，用原鍵與本文重送。未讀信結案被送回等待，兩封合批的信各自結案。忙碌主線的保溫等到閒置才領。漫遊在同目錄雙 TUI、同 PID 換 UUID、跨切換的相簿、原 UUID 換 PID 回來等案例，都送到預期對話。所列案例在候選版逐檔執行中通過。 [onsen-take-daemon.test.ts:768](../plugins/telegram-http/onsen-take-daemon.test.ts#L768)、[onsen-take-daemon.test.ts:1445](../plugins/telegram-http/onsen-take-daemon.test.ts#L1445)、[onsen-take-daemon.test.ts:1710](../plugins/telegram-http/onsen-take-daemon.test.ts#L1710)、[onsen-take-daemon.test.ts:2084](../plugins/telegram-http/onsen-take-daemon.test.ts#L2084)、[onsen-take.test.ts:2028](../plugins/telegram-http/onsen-take.test.ts#L2028)、[onsen-take.test.ts:2417](../plugins/telegram-http/onsen-take.test.ts#L2417)

### 從 marketplace main＋走拉切到副本＋走領

1. **舊 GET 已存到磁碟，還沒交給車道。** 用 main 的收件匣留下待交的一列，切換後交換處理次序。舊副本先交時，本機交 1 次，Core 的 `legacy_acked` 結案，新連接器領不到。走領先拿時，舊副本仍交 1 次，新 claim 也能進 `in_session → completed`。同一件仍有效的工作多交一次符合規矩。若呼叫者已撤回，結果不同。用 main 留下已 GET、未 ACK 的待交同行 Call，切走領、撤回，再啟動候選的兩支 daemon。Core 一直是 `cancelled/withdrawn`、0 次 claim，新 agent-inbox 開始時先清本機待交，telegram-http 的車道日誌實際出現一筆 `mesh-peer-call → lane`。Core 契約第 97 條要求先停舊 GET。這一例在切模式時已經沒有 HTTP GET 在途，本機仍有一份待交副本。 [onsen-inbox.ts:225](../plugins/telegram-http/onsen-inbox.ts#L225)、[onsen-inbox.ts:270](../plugins/telegram-http/onsen-inbox.ts#L270)、[server.ts:5838](../plugins/telegram-http/server.ts#L5838)
2. **舊排程已交，成功回執還在本機。** 用 main 的 `CallFacts.receipt` 產生實際舊格式，讓第一次同步遇 503。舊 ACK 尚未到 Core 就切時，新版送出含 `state=completed` 和 `result` 的 PUT，得到 `200 / result=null`，兩次同步只送 1 次、待送 0。之後新 claim 完成，呼叫者的結果仍空。舊格式缺走領的回執標記，連接器依 200 推進 FIFO 游標。Core 在 Item 尚未完成時只記舊狀態事實。若 ACK 已在 Core 提交，同一份成功回執得到 200 並可讀回原文。即使舊 ACK 的 **200 回應遺失**，重送 ACK 也仍只交 1 次，成功回執可讀。 [onsen-client.ts:548](../plugins/telegram-http/onsen-client.ts#L548)、[onsen-client.ts:1488](../plugins/telegram-http/onsen-client.ts#L1488)
3. **舊排程失敗回報還在本機。** 同樣讓舊 ACK 提交後丟掉回應，留下真正的 `state=failed` 回報。留在 main＋走拉重送，PUT 200，呼叫者讀到 `failed`。切成走領重送，PUT 也是 200、待送同為 0，但呼叫者讀到 `completed`。此時 Item 已因舊 ACK 完成，Core 將補送的失敗記為舊端點事實。兩案各只有 1 次交付。原始寫入見 main `lanes.ts:7598`、`onsen-status.ts:215`，Core 處理見 `onsen_calls.py:1277`、`onsen5.py:581`。
4. **一般待送的交付回報。** 另跑既有 daemon 案例，在切換前的本機佇列留一筆 `k=d`。走領後 `/deliveries/batch` 收到 1 筆，原冪等鍵及內容相同。這次同步也送出了狀態和 observation，新指令完成。 [onsen-take-daemon.test.ts:1812](../plugins/telegram-http/onsen-take-daemon.test.ts#L1812)

### 從副本＋走領退回 marketplace main＋走拉

1. **反切能否執行。** 本機 Core 預設用已授權正切的測試身分反切，得到 403 `not_authorized`。只在這個拋棄式實例開啟反切後，才跑下列資料測試。有 claim 的列在反切交易變成 `waiting/cut`。正式機的版本、開關及操作權限未查。Core `onsen_items.py:224`、`onsen_items.py:231`，契約第 47、97 條。
2. **走領期間已產生的結果。** 同行與排程各留一份真回執和一個待結案回報，讓結果 PUT 遇 503，確認 Core 仍是 `claimed`。反切後以 main 開同一目錄，各同步兩次，每案 0 次結果 PUT、待送 0、呼叫者讀到空。原文和等待結案的資料仍完整留在 `scheduled-results.json`。main 只讀自己的 FIFO，留在 main 期間沒有自動補送入口。另一組把未送出的 `completed` 與建立自我提醒放在 FIFO，main 對前者送 1 次、收到 409 `not_take_member`，後者被判為無法讀取的列、0 次建立 POST。拒收檔增加 2 列，游標已走完。 [onsen-client.ts:747](../plugins/telegram-http/onsen-client.ts#L747)、[onsen-client.ts:787](../plugins/telegram-http/onsen-client.ts#L787)
3. **舊游標會交哪些工作。** 走領期間留下已領的同行 Call、已完成的排程、已撤回的同行 Call，另用走領端點建立一筆自我提醒。退回後，main 的舊游標依序拿到前三筆並 ACK，自我提醒仍在 Core 等待。另起完整的 marketplace agent-inbox 和 telegram-http，三筆都進入車道日誌，包含 `cancelled/withdrawn` 的同行 Call。這裡驗證到開車道，真人或模型的後續動作未執行。舊 GET 只按 `legacy_pull` 和游標位置選件，走領自建的 Item 寫入時該旗標是 false。Core `onsen5.py:535`、`onsen_items.py:710`，main `server.ts:5084`。
4. **TUI 路徑往返。** 實跑 `lanes-launch` 三次，依序從 marketplace、副本、marketplace 啟動器產生 `main-settings.json`。每次 9 個 hook 命令都指向當次版本。放入原 UUID 的 transcript 後，兩個方向都產生相同 UUID 的 `--resume`。另比對兩版的 `.mcp.json`、hooks、skills 和 `lanes-hooks/`，有差異的檔案只有 `main-hook.py` 和 `main-answered-gate.py`。 [lanes-launch.ts:41](../plugins/telegram-http/lanes-launch.ts#L41)、[lanes-launch.ts:88](../plugins/telegram-http/lanes-launch.ts#L88)

## 在這個環境跑不了的

- 每版同一組 11 個明示跳過，包括 macOS launchd／lsof 1 個、實驗室時鐘 shim 2 個、外部狀態檢查腳本 1 個，以及標註畫面、歷史例外、regions 與 JCS 資料 7 個。txmonster 缺對應平台或資料。原檔中需要開啟禁用檔名的步驟受阻，隔離 fixture 的結果另列在全套表。
- Core 指定 FastAPI 0.162.4，本機離線快取為 0.162.0，Uvicorn 0.54.0 使用基本 HTTP 傳輸。依本次範圍，正式機、共用測試台、線上 Telegram 及真人 Claude TUI 均未接觸。正式環境的設定、發生率與 macOS 服務管理器的實際換版順序不確定。

## 要負責人定的問題

1. Core 契約第 47 條目前寫正式機不開反切。第一隻若要保留「指回 marketplace＋切回走拉」的退路，由誰授權、用哪個受支援的入口執行？
2. 誰負責在兩個方向驗收在途資料？正切要能逐筆對上舊 GET 的待交／ACK、排程的成功或失敗和呼叫者所見。反切要處理待送回執、Item 回報、自我提醒及舊游標範圍內的撤回件。兩版的待送數字都可能已經是 0。
3. 排程缺 Call ID 或工具帶來不屬本回合的 run 時，由哪個 Item／Call 對應認定回執歸屬？若已寫進另一通 Call，誰有權更正呼叫者可讀的第一份結果？
4. 主線在查 Call 退避期間斷線後，原 claim 在什麼條件下應交回 Onsen？第 3 項已保住回執，是否仍維持上次對 403 重複日誌的切換門檻？

不能切
