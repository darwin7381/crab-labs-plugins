| 嚴重度 | 情境 | 檔案與行 | 一句話 |
|---|---|---|---|
| 會掉東西 | 舊版清完才切，排程已正式回報失敗 | [首切步驟 2](../wo213/take-cutover.md#L4)、Core `app/onsen_calls.py:1062`、`app/onsen_projection.py:15` | 排程發起者切前讀到 `failed`，兩支舊程序停止、待送與 pending 均為 0、ACK 已齊，切後同一通卻讀成 `completed`。 |
| 會掉東西 | 停舊程序到切 Core 之間收到並撤回同行 Call | [首切步驟 2](../wo213/take-cutover.md#L4)、[交付前重查](../plugins/telegram-http/onsen-client.ts#L1054)、Core `app/onsen_calls.py:1041` | 呼叫者已讀到 `cancelled`，切後變 `queued`，候選版領到後重查得到 `accepted`，確實交進分身一次。 |
| 會掉東西 | 首次探測得到未證實走拉的 4xx | [模式判讀](../plugins/telegram-http/onsen-take.ts#L41)、[待送放行條件](../plugins/telegram-http/onsen-take.ts#L64)、[確認走拉](../plugins/telegram-http/onsen-take.ts#L101)、[FIFO 處置](../plugins/telegram-http/onsen-client.ts#L1563) | Core 實際已走領，僅第一次探測注入400、404 或一般 409，三種情況都先送掉舊排程回執，待送歸零，ACK 後呼叫者讀不到原文。 |
| 會掉東西 | 告警後照手冊第 3 步，換舊副本處理 | [首切步驟 3](../wo213/take-cutover.md#L5)、marketplace `onsen-client.ts:983`、Core `app/onsen_calls.py:1286` | Core 維持走領時，舊成功回執早於 ACK 的 PUT 回 200 卻沒存原文，舊失敗回報在三種 ACK 時序都讀成完成。 |
| 要改才能切第一隻正式成員 | 告警後由舊副本交付已撤回的收件 | [首切步驟 3](../wo213/take-cutover.md#L5)、marketplace `onsen-inbox.ts:269` | 有 Call ID 和尚無 ID 的兩份舊 GET，新版都攔住，換回舊副本後兩件各進分身一次，Core 仍記為撤回。 |
| 可以之後 | 舊件告警的三個前提 | [首次檢查](../plugins/telegram-http/onsen-take.ts#L121)、[讀結果檔](../plugins/telegram-http/onsen-client.ts#L837)、[漫遊啟動順序](../plugins/telegram-http/server.ts#L463) | 模式端點持續 503、結果檔不可讀、漫遊仍待確認 Telegram offset 且沒有 bot token，三者都有其他診斷，但都收不到逐件的 60 秒告警。 |
| 可以之後 | 漫遊重查前原 MCP 串流斷線，同一個閒置 UUID 接回 | [重查時核對目標](../plugins/telegram-http/roamer-items.ts#L121)、[等待對話狀態改變](../plugins/telegram-http/onsen-claims.ts#L347) | 原對話從未收到通知就被記 1 次 `not_taken`，第 49 秒仍在 `waiting`，同一對話忙過再閒置才收到。 |

審查 `origin/chiron/v2-rel` 的 `0b8fd94`，與 r2 的 `e53adc1` 相差 7 個提交。首切的舊副本為 marketplace `1310d50`，正常退回為上一個 v2 副本。下列 Core 行號均指本機 `fleet-core@88f54b1`（0.42.4）。表內前兩項在舊版完成手上工作、核對落盤後仍會發生，已足以擋住 chiron。

## 首切與告警後的恢復

1. **已確認的排程失敗會改讀成完成。** 用 marketplace 的兩支常駐程式收一件排程，在實際分身 MCP 執行 `receipt(outcome=failed)`。工具確認已記錄，等分身結束、停兩支程序，重讀磁碟為待送 0 bytes、pending 0、`last_seq=acked_seq=1`。用排程發起者身分 GET 是 `failed`。只改 Core 成員模式，再 GET 已是 `completed`、`result=null`，此時新版尚未啟動。另用舊版實際的 `CallFacts` 和收件客戶端，分別測 ACK 已提交但回應遺失、FIFO 先送、ACK 先送。三種失敗回報在走拉時都取得 200 且讀回失敗，切後 3/3 改讀完成。相同時序的三份成功回執，原文 3/3 保留。舊版寫失敗時只送狀態，舊 ACK 已把 Item 記為完成。Core 切換後以 Item 計算 Call 狀態，只有帶 `result_outcome=failed` 的完成 Item 才顯示失敗。這裡掉的是呼叫者從 Call 讀到的失敗訊號。marketplace `plugins/telegram-http/lanes.ts:7598`，Core `app/onsen5.py:581`、`app/onsen_projection.py:15`、`app/onsen_calls.py:1062`。
2. **停舊程序後仍可進來一通又被撤回的 Call。** marketplace 查完空收件後停止，待送 0、pending 0、游標相等。此時同行送出 Call 再撤回，確認自己 GET 到 `cancelled`，然後才切 Core 與啟動候選版的配對程序。切後先讀到 Call `queued`、Item `waiting`。記錄候選版交付前的實際 HTTP，查同一個 ID 得到 `accepted`，接著 Item 有 `claimed → in_session`，接收者為 `adam.reflex.1`，舊收件檔逐位元不變。對照只移動撤回時間到切 Core 後、起新版前，同一條路只留下 `created → withdrawn`，0 次交付。切前已生效的撤回，在切後失去了阻止交付的效力。Core `app/onsen_calls.py:1381`、`app/onsen_calls.py:1041`。[交付前查 Call](../plugins/telegram-http/onsen-receive.ts#L64)
3. **第一次模式判讀可能在檢查前放行 FIFO。** 兩支候選程序都有配對 port，舊 inbox 已交付、尚欠 ACK，telegram-http 有一份具名成功回執。實際 Core 維持 `take`，只替換帶 connector 的第一次模式查詢回應，所有結果寫入與 ACK 都進真 Core。分別回 `400 invalid_request`、`404 not_found`、`409 version_conflict`，三次都是該回執的 `[warn]` 0 行、結果 PUT 1 次、待送 0。原 Item 尚在等待，含狀態與結果的 PUT 回 200，GET 仍為空，補舊 ACK 後是 `completed/null`。只換成 503 的對照是結果 PUT 0 次、待送保留 523 bytes。程式在沒有舊走領標記時把上述 4xx 視為已確認走拉，允許同步。這三個非走拉回應是故障注入，現場發生率不確定。[模式判讀](../plugins/telegram-http/onsen-take.ts#L38)、[同步開關](../plugins/telegram-http/onsen-client.ts#L1163)
4. **手冊第 3 步換回舊副本時，舊程式仍在對走領的 Core 寫。** 和第一點相同的六組回報，改在第一次檢查確實列出 FIFO 與欠 ACK 後才讓 marketplace 清。成功回執若比 ACK 早送，唯一一次 PUT 是 `200/queued/null`。舊版推進游標，接著 ACK 把 Item 結案，最後 `completed/null`。若 ACK 先送或先前已提交而只遺失回應，兩份成功原文都讀得到。三份失敗回報最後都讀成 `completed/null`。六組最後均待送 0、pending 0、游標相等，新版檢查都放行。另用舊版兩支程序恢復確已撤回的收件，GET 信封有 ID、或 GET 後由 Core 補建 ID，各有一筆 `mesh-peer-call → lane`。即使其後的舊 GET 被 Core 回 409，舊版已先交付、ACK。本組全程維持走領。marketplace `plugins/telegram-http/onsen-inbox.ts:269`、`plugins/telegram-http/onsen-client.ts:983`，Core `app/onsen_calls.py:1285`。[手冊第 3 步](../wo213/take-cutover.md#L5)

## r2 首表逐項複判

| r2 項目 | 在 `0b8fd94` 重跑的結果 | 判定 |
|---|---|---|
| 1　已 GET 的有效排程 | 在 marketplace 的真 GET 交付前停下。新版的 agent-inbox 開、關舊輪詢各重跑一次，排程仍在原檔、ACK 未前進，結果 PUT、take、路由均為 0。走拉中讓舊版自己完成的對照，分身回執成功，切後仍讀得到摘要。 | 新版拒絕接手這個重現已修好。告警後恢復另見上文第 4 點。 |
| 2　按舊訊息編號回覆同行 | `refs.call` 與只帶 `reply_to_id` 各測一件，候選均列出序號並留下原件。舊版在走拉中各交 ledger 一次、各 ACK 一次，切後兩份答案仍可讀。 | 修好。 |
| 3　`0c2830c` 已存錯 Call ID 的舊回執 | 用原版製造同 run 的排程 A、同行 B，原版選 B 並在 503 前存下 B。保留舊版實際產生的走領標記，從同一狀態啟動候選兩支程序，telegram-http 寫出 1 行含 B、run 與待送鍵的警告。結果 PUT、take 均 0 次，結果檔逐位元相同。獨立放行同步的對照仍會 PUT 到 B 一次並取得 200，B 後到的答案無法取代。 | 依決定由切換人處理 lab-relay。首次檢查能攔住，不能從該記錄推回 A。 |
| 4　分身／漫遊查 Call 一次 503 後持續續租 | 基準兩組在第 48、95 秒仍各只查過 1 次，原 claim 未交付。候選兩組各約第 1 秒第二次 GET 成功，同一 claim、各交原對話一次、0 次失敗。持續 49 秒不可讀時，第 47 秒各執行一次 Core 清租仍剩約 43 秒，第 61 秒第 7 次查詢才成功，沿用原 claim。退避中由另一個完成回報結案的兩組，各重查 1 次、交付 0 次。漫遊改選 B 而 A 仍在線，通知 A/B 為 1/0。 | 原來的永久 `claimed` 路徑已修好。串流斷線再接回的結果另列「可以之後」。 |
| 5　舊 GET 缺 ID，Core 補建後已撤回 | 讓 Core 一次建 Call 失敗，marketplace 真正收到 `call_id=null`，再讓 Core 補建 1 通並由發起者撤回。候選列出舊序號與欠 ACK，交付、take、ACK 均 0，原檔不變。已有 ID 的撤回件同樣受攔。 | 新版接手舊件的原路已修好。依手冊交回舊版仍會交付，見上文第 4 點。 |
| 6　同一個 403 重記一行 | 第一行錯誤落盤即 SIGKILL，重開合計 3 次 PUT、2 行錯誤、待送 152 bytes。404 在拒收歸檔後中斷則合計 1 次 PUT、1 行錯誤、1 筆歸檔、待送 0。 | 依決定接受。 |

### r2 承接的 14 個重現

| 原列次 | 本輪結果 |
|---:|---|
| 1 | **切前清完成功回執可保留，警告後恢復仍可掉結果。** 三種 ACK 時序見首切第 1、4 點。 |
| 2 | **換了一種壞法。** 舊版已確認的失敗狀態在乾淨切換後改讀完成。 |
| 3 | **依已定的現場處理辦法。** 同 run 另有較新的同行 Call，缺 ID、缺來源 claim 的舊回執寫入 0 次。用歷史 claim 驗證來源時，正確來源只寫 A 一次，無關來源寫入 0 次。已存錯 ID 的重現見 r2 首表第 3 項。 |
| 4 | **仍修好。** 手上是 run 764 卻填 765，MCP 回錯並指出 764，兩通都空、結果 PUT 0 次。省略編號時，同一回合有 0、1、2 通排程分別是回錯、只寫 764、回錯。[回執測試](../plugins/telegram-http/onsen-c5-lanes.test.ts#L251) |
| 5 | **依第 47 條。** 正常退回 `e53adc1`，同行及排程待送結果各 PUT 1 次、200，原文可讀。緊急反切 marketplace 的本機對照各 0 次結果 PUT。 |
| 6 | **依第 47 條。** 正常退回讀同一 FIFO，Item 結案 200、自我提醒建立 201、待送 0。緊急反切的舊版仍有 2 筆拒收。 |
| 7 | **首切分時序。** 正常探測會攔住有／無 ID 的舊撤回件。停舊程序後才收到並在走拉時撤回的重現見首切第 2 點。僅在本機測緊急反切，舊游標仍交出 3 件，走領自建提醒仍在 `waiting`。 |
| 8 | **依第 47 條。** 本機 Core 預設反切回 403。用捷徑走 `e53adc1 → 0b8fd94 → e53adc1`，三次均以兩個新 PID 起兩支程序，Core 全程 `take`，最後由舊 v2 送出前一輪留下的回執。兩組 `lanes-launch` 往返對照每次的 9 個 hook 都指向當次副本，有 transcript 時沿用原 UUID。 |
| 9 | **仍修好。** 主線查 Call 遇 503 後斷線，第 47 秒掃租已回 `waiting`，第 51 秒為 `waiting/cut`、0 次失敗。另測先接回、後清租，舊租已過期約 9.6 秒時交付 0 次，清理後新 claim 交付 1 次。 |
| 10 | **依決定接受。** 403 與 404 的中斷後數字見 r2 首表第 6 項。 |
| 11 | **仍修好。** 同工作區兩個活 PID，另一個 TUI 單獨開串流時，主線登記前後均為 `1/false`。主線自己接回才是 `active_sessions/main_stream = 2/true`。 |
| 12 | **仍修好。** 沒有排程回執時結果 PUT 0 次，事件寫「沒有回執（run 682）」。重開後錯 UUID 無法補，原 UUID 晚補一次便成為首筆結果。另測跨 claim 真回執優先。 |
| 13 | **仍修好。** 同行及排程各一組跨 claim，結果 PUT 依序為 503、503、200。200 前 Item 為 `claimed`、0 筆完成，200 後才結案，原文可讀。 |
| 14 | **仍修好。** 主線連線期間遇 6 次 503，掃租後仍是原 claim、0 次失敗。約第 75 秒恢復，原 claim 交付 1 次。 |

## 首次檢查的可見性

- **一般舊件會寫進 telegram-http 的 `server.log`。** 配對的 agent-inbox 提供磁碟上的 pending 與尚欠的 ACK。實測同一份同行回覆在第 0、60 秒各有一行 `[warn]`，含收件序號、Call 與欠 ACK 範圍。兩次之間未改檔。缺 Call ID 的信封仍列出序號。新版測試也驗證逐次縮短清單、全空才第一次放行。[配對查詢](../plugins/telegram-http/server.ts#L429)、[inbox 序號檢查](../plugins/telegram-http/onsen-inbox.ts#L105)、[一分鐘重查測試](../plugins/telegram-http/onsen-take.test.ts#L1075)
- **模式端點回 503 時，髒件還在，逐件警告要等模式確認。** 冷啟動留下 Call 113 的 FIFO，兩次真實間隔 60 秒的模式查詢都回 503，日誌有模式查詢的 info，含該 Call 的 `[warn]` 為 0。Core 恢復後用同一份狀態重開，立即寫出 1 行對應警告，take 0 次。與前述 4xx 的差別是 503 期間待送仍在。[探測與重試](../plugins/telegram-http/onsen-take.ts#L96)
- **程序可能在排入 60 秒重查前退出。** 保留一份真的舊排程結果檔，只讓程序對該檔得到 `EACCES`，資料仍在，啟動寫出 `[error]` 與一般的 `[warn] beforeExit code=0`，沒有含舊件的警告或重查。另一組讓本機 Telegram 替身拒絕確認 update 41，持久化 `pollOffset=42`，再移除本機 bot token 並重開漫遊程序。程序以 1 退出，stderr 有缺 bot token 的訊息，模式探測 0 次，舊件警告 0 行。現場服務管理器如何顯示這兩種退出不確定。[結果檔初始化](../plugins/telegram-http/onsen-client.ts#L824)、[程序異常日誌](../plugins/telegram-http/server.ts#L313)、[漫遊 offset 處理](../plugins/telegram-http/server.ts#L463)
- **漫遊重連後的等待可重現。** 第一次查 Call 遇 503，原串流關閉。原 PID、原 UUID 重新連線且一直閒置，到第 49 秒仍是 `waiting/not_taken`、1 次失敗、通知 0 次。讓原對話出現一次 `busy → idle` 後，第二次查 Call 成功，原對話收到 1 次。它有恢復條件，列可以之後。[紀錄等待條件](../plugins/telegram-http/onsen-claims.ts#L347)、[對話狀態比較](../plugins/telegram-http/roamer-items.ts#L30)

## 在這個環境跑過的

在 `txmonster01-trx40-btoffice` 使用 Bun 1.4.2。兩版分別從各自的 Git 樹列舉所有測試，Telegram 258 檔、Discord 5 檔，每檔另起一次 `bun --no-env-file --no-install test`。數字依序為通過／失敗／跳過。整檔複驗逐檔取代首跑成績，表內不重複累加。

| 逐檔全套 | 每版檔數 | 基準 `e53adc1` | 候選 `0b8fd94` |
|---|---:|---:|---:|
| Telegram 原檔首跑，含子目錄 | 258 | 2,274／64／11 | 2,278／64／11 |
| Discord 原檔首跑 | 5 | 37／0／0 | 37／0／0 |
| **全 repo 原檔首跑** | **263** | **2,311／64／11** | **2,315／64／11** |
| 受環境影響的 Telegram 檔，用隔離 fixture 重跑整檔 | 20 | 183／2／0 | 184／2／0 |
| 走領 daemon 用原檔獨立再跑整檔 | 1 | 137／0／0 | 139／0／0 |
| **全 repo，採用上述 21 檔的整檔複驗** | **263** | **2,445／2／11** | **2,449／2／11** |

- **候選新增失敗 0。** 原檔首跑兩版各有 21 檔回傳非零，逐檔比對失敗案例名稱一致。兩版共同的「其他 PID 先開串流、忙碌主線晚開 GET」首跑逾時，完整原檔複驗兩版均通過。額外只跑該組三種 PID 情形，基準 2/3、候選 3/3，逾時確切成因不確定。候選複驗合計多 4 個通過，來自 `onsen-calls` 33→32、`onsen-take` 175→177、`onsen-take-daemon` 137→139、`wo197-final` 7→8。[忙碌主線測試](../plugins/telegram-http/onsen-take-daemon.test.ts#L203)
- **剩餘兩個共同失敗。** 20 檔隔離複驗使用合成身分、中性 fixture 檔名與 repo 內暫存目錄，保留原斷言。兩版都在 200 ms 內預期 1 次 observation PUT、實得 2 次。另一例以 macOS 啟動時間字串核對 Linux PID。後者另以 Linux 可比較的啟動 ticks 跑，兩版各 2/2，表內仍保留原平台斷言的失敗。[observation 斷言](../plugins/telegram-http/onsen-observation.test.ts#L95)、[PID 核對](../plugins/telegram-http/onsen-step3-daemon.test.ts#L149)
- **另有 72 組針對性重現與對照。** 其中 63 組經 127.0.0.1 的 Fleet Core HTTP 與拋棄式 PostgreSQL，9 組使用本機程序、啟動器或 HTTP 替身。按上文情境分為舊 GET 與原擁有者 9、首切與恢復 17、模式回應 4、分身與漫遊 12、舊重現與退回 21、程序與警告 9。重現缺陷的案例也計入。兩個 ref 的出版標記另外各通過 379/379。測後查詢 PostgreSQL，本輪專用前綴 `codex_call_1505_` 的資料庫剩 0 個。完整 daemon 檔也涵蓋分身死亡與重啟、信、保溫、相簿及漫遊原對話。

## 在這個環境跑不了的

- 兩版各有 11 個測試明示跳過。macOS launchd／lsof 1 個、實驗室時鐘 shim 2 個、外部狀態驗證器 1 個、帶標註的畫面與 regions／JCS 資料 7 個。原 fixture 需要打開禁用檔名或寫 repo 外時受限，隔離複驗列在上表。
- 本機 Core 釘選 FastAPI 0.162.4，離線快取可用 0.162.0。HTTP 重現搭配 Uvicorn 0.54.0。目標端點的實際部署版本、chiron 的磁碟、lab-relay 的回執及人工切換均未驗。依任務範圍，正式機、共用測試台、線上 Telegram 和真人 Claude TUI 都未連線。

## 要負責人定的問題

1. 由誰負責保留走拉時已成立的 `failed` 與 `cancelled`，並用發起者的 GET 和切後的 Item 事件簽收？本機即使核對到待送 0、游標相等，兩種狀態仍會失效。
2. Core 已走領而首切警告仍有舊件時，誰負責核對撤回、確認每份結果已可讀，再授權恢復交付？現行第 3 步只靠舊版清空，可能留下成功假象。首次探測可放行 FIFO 的回應也需要與 Core 約定到錯誤碼。
3. 出版時由誰確認監控能看見模式探測長期失敗、結果檔不可讀及程序退出？只監看「舊路仍有在途」會漏掉這三種情況。lab-relay 的舊錯 ID 回執仍依既定現場清理決定處理。

不能切
