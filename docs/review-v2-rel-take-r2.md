| 嚴重度 | 情境 | 檔案與行 | 一句話 |
|---|---|---|---|
| 會掉東西 | 第一次走領，舊 GET 裡的有效排程 | [server.ts:2191](../plugins/telegram-http/server.ts#L2191)、[onsen-inbox.ts:249](../plugins/telegram-http/onsen-inbox.ts#L249)、[lanes.ts:7304](../plugins/telegram-http/lanes.ts#L7304) | 排程交進分身一次，正確的 run 回執卻遭拒，結果 PUT 0 次，舊 ACK 已把 Item 結案。 |
| 會掉東西 | 第一次走領，按舊訊息編號回覆的同行答案 | [server.ts:5242](../plugins/telegram-http/server.ts#L5242)、[onsen-inbox.ts:248](../plugins/telegram-http/onsen-inbox.ts#L248) | 舊收件把原 Call 的完成狀態當成略過答案的理由，收件人本機交付 0 次，ACK 已前進。 |
| 會掉東西 | 從 `0c2830c` 升版，上一版已把錯的 Call ID 存入待送回執 | [onsen-client.ts:1308](../plugins/telegram-http/onsen-client.ts#L1308)、[onsen-client.ts:1326](../plugins/telegram-http/onsen-client.ts#L1326) | 新版把排程文字寫進另一通同行 Call，待送歸零，同行後來提交自己的答案也改不回來。 |
| 要改才能切第一隻正式成員 | 平常走領，分身或漫遊交付前查 Call 遇一次 503 | [onsen-receive.ts:59](../plugins/telegram-http/onsen-receive.ts#L59)、[lanes.ts:5425](../plugins/telegram-http/lanes.ts#L5425)、[roamer-items.ts:121](../plugins/telegram-http/roamer-items.ts#L121)、[onsen-claims.ts:109](../plugins/telegram-http/onsen-claims.ts#L109) | 兩條路在 Core 恢復後都持續續租，第 95 秒仍是同一 claim，查詢合計 1 次，交進對話 0 次。 |
| 要改才能切第一隻正式成員 | 上次撤回項目的另一個時序，舊 GET 早於 Call 建立 | [server.ts:5241](../plugins/telegram-http/server.ts#L5241)、[server.ts:5272](../plugins/telegram-http/server.ts#L5272) | Core 已補建 Call，呼叫者也已撤回，候選版仍把缺 Call ID 的舊收件交進分身一次。 |
| 可以之後 | 上次第 3 項，403 的重複日誌 | [onsen-client.ts:617](../plugins/telegram-http/onsen-client.ts#L617) | 在第一行錯誤寫完時殺程序，重開仍有兩行相同錯誤，回執保留，依負責人決定接受。 |

審查對象為 `origin/chiron/v2-rel` 的 `e53adc1`。全套比較基準與現有走領副本均取 `0c2830c`，兩者相差 9 個提交。第一次切換從 marketplace main `1310d50` 出發。正常退回沿用走領模式和同一份本機狀態，只換 v2 副本並重開兩支常駐程式。就準備切換的 chiron 而言，表內前兩項可直接從 main 首切觸發，分身卡住也能在全新的走領狀態觸發。升版待送回執一項另適用於已在舊 v2 的成員。正式成員是否已有這些在途資料不確定。

## 在這個環境跑過的

逐檔全套以外，另完成 **55 次重現與對照**（含版本及設定對照）。其中 47 次經 127.0.0.1 的實際 Fleet Core HTTP 與 PostgreSQL，8 次用本機 HTTP 替身、程序或啟動器。這些數字含成功重現缺陷的案例。兩支常駐程式按情境實際啟動，TUI 對端由 MCP SDK 或分身腳本擔任。資料庫使用 127.0.0.1:55433 上的專用名稱，測後確認本輪前綴 `codex_call_1468` 的資料庫剩 0 個。

### 查到的交付與結果

1. **舊排程已 GET，尚未交付或 ACK。** 用 marketplace 的 `OnsenPuller` 把 Core 真正回傳的排程存好，在交付前停止。切走領後先開 telegram-http，再開持有舊收件的 agent-inbox，兩端都有設定對方的本機 port。候選版確實等到第二支啟動才標記清完。run 8052 在車道日誌出現一次，分身用同一個 run、摘要和步驟呼叫 MCP 的 `receipt`，工具回「你手上的是 沒有 Call」。舊收件進車道時沒有走領的 Item／claim 綁定，工具只能從本回合持有的 claim 找 Call。呼叫者讀到 `completed`、`result=null`，Item 只有 `created → legacy_acked`，後面沒有可領的工作。保留舊輪詢與關掉輪詢只清在途，各重現一次。記錄 HTTP 的一輪，結果 PUT 為 0。`0c2830c` 對照使用同一份 GET，呼叫者讀到了摘要和步驟。這和「切前已經寫入 FIFO 的回執」是兩個不同的時間點。 [server.ts:2191](../plugins/telegram-http/server.ts#L2191)、[onsen-claims.ts:137](../plugins/telegram-http/onsen-claims.ts#L137)、[lanes.ts:5909](../plugins/telegram-http/lanes.ts#L5909)
2. **已完成的外呼回來一份真正的答案。** A 呼叫 B，B 用 `payload.reply_to_id` 回原訊息編號。Core 正確地把這列登記為原 Call 的回覆，marketplace 取得的信封有 `call_id`，原始 `refs` 只有訊息編號。候選版看到原 Call 已完成，將收件記為 `undelivered=1`，本機路由 0 筆，接著 ACK。原 Call 裡仍查得到答案文字，收件人失去的是這次本機收件。相同答案若另帶 `refs.call`，候選版交給本機 ledger 一次。`0c2830c` 的兩種格式都交到 ledger。Core 的舊 GET 會為回覆附上所屬 Call ID，走領 API 才依 `call_rows.role` 補出標準的 Call ref。Core `app/onsen5.py:484`、`app/onsen_calls.py:477`、`app/onsen_v1_items.py:133`。 [server.ts:5242](../plugins/telegram-http/server.ts#L5242)、[onsen-inbox.ts:259](../plugins/telegram-http/onsen-inbox.ts#L259)
3. **舊 v2 存下的錯投目標會穿過升版。** 在真 Core 先建排程 A，再建一通引用同一 run 的同行 B。用 `0c2830c` 同步只有 run 的舊回執，舊版選到較新的 B，先把 B 的 ID 寫入 `scheduled-results.json`，第一次結果 PUT 回 503。此時兩通 Call 結果皆空。改由 `e53adc1` 開同一目錄並同步兩次，結果只有一次 PUT 到 B，回 200。以呼叫者身分讀回，A 仍空，B 是排程的摘要。B 再交自己的真回執，仍讀到排程摘要。新版只對尚無 ID 的舊回執驗證 Item 來源。對照測試中，缺 ID 但有正確歷史 claim 的回執只 PUT 到 A 一次，錯的歷史 claim 則 PUT 0 次。舊版 `lanes.ts:8013`、`onsen-client.ts:1294–1302`，Core 首筆結果規則見 `app/onsen_calls.py:530`。 [onsen-client.ts:1307](../plugins/telegram-http/onsen-client.ts#L1307)
4. **新加的交付前重查會讓分身及漫遊持續佔住 claim。** 分身接一件排程，另一個獨立實例讓已選定、連線且閒置的漫遊 TUI 接一件同行 Call。兩組各只讓第一次查 Call 回 503，接下來立刻恢復。從另一條連線查同一 Call 均成功。第 47、94 秒各執行一次 Core 的租約清理，第 48、95 秒兩組都仍是原 claim，分別約剩 42、40 秒，失敗計數 0，Item 事件都只有 `created → claimed`。分身沒有 `in_session`，漫遊 TUI 沒收到通知。正常可讀的候選對照各查 1 次，分身進入 `in_session`，漫遊收到 1 次。`0c2830c` 同樣能交付兩件。候選版把下次可查的時間存在記憶體，並暫停未綁定的逾時計時器。分身取得空集合後沒有安排重查，漫遊直接返回，而兩者的 claim 仍在續租清單。只要維持原狀，就沒有自行重查或放租的保證。實測到第 95 秒，額外工作或人工重啟可能改變此狀態。 [onsen-claims.ts:196](../plugins/telegram-http/onsen-claims.ts#L196)、[onsen-claims.ts:300](../plugins/telegram-http/onsen-claims.ts#L300)、[lanes.ts:318](../plugins/telegram-http/lanes.ts#L318)、[server.ts:4634](../plugins/telegram-http/server.ts#L4634)
5. **早於 Call 建立的舊 GET 能把撤回件交進分身。** 在真 Core 只讓一次 `/send` 的建 Call 步驟暫時失敗。按 Core 的既有行為，訊息成功入匣，marketplace GET 到 `call_id=null` 並存下。跑 Core 自己的補建程序產生 1 通 Call，切走領，由呼叫者撤回，再啟動候選的兩支常駐程式。車道日誌有 1 筆 `mesh-peer-call → lane`，舊 ACK 已前進，Core 仍是 `cancelled/withdrawn`、0 次 claim。這一輪沒有竄改 GET 信封。若 GET 當時已有 Call ID，同樣步驟的路由為 0，這是上次撤回重現已修好的範圍。Core `app/onsen_calls.py:592`、`app/onsen_calls.py:835`。 [server.ts:5241](../plugins/telegram-http/server.ts#L5241)

### 上次報告逐項複判

列次沿用 `8483836` 的 `docs/review-v2-rel-take.md` 首表。兩個版本的本機收件都可能交到一份仍有效的工作，允許的重交不列作缺陷。

| 上次列次 | 重現 | `e53adc1` 的結果 |
|---:|---|---|
| 1 | 首切前，舊排程成功回執已在 FIFO | **修好。** 舊 ACK 尚未送出時，初次 PUT 200 的結果仍空，接著補送純結果，ACK 後同步，合計 3 次 PUT，呼叫者讀到原文、待送 0。ACK 已提交時只需 1 次 PUT。 |
| 2 | 首切前，舊排程失敗回報已在 FIFO | **修好。** 舊 ACK 已提交但回應掉了，只交付 1 次。候選版先讀到 `completed`，再補 `outcome=failed`，2 次 PUT 均 200，最後讀到 `failed`、待送 0。留在 main 的對照也讀到 `failed`。 |
| 3 | 排程只有 run，同 run 另有較新的同行 Call | **原錯投修好，升版仍有錯投。** 新版直接處理缺 ID、缺 claim 的舊回執時，兩通結果皆空，原文留在待送。若舊版已在失敗重送前存下錯 ID，新版會寫錯 Call，見上文第 3 點。 |
| 4 | 分身把回執寫成另一個 run | **修好。** 持有 764 卻填 765，分身 MCP 回錯並列出 764，兩通結果皆空，PUT 0 次。原測試也覆蓋同回合恰有一通排程時省略號碼能成功，零通或多通回錯。 |
| 5 | 退回 main，同行及排程待送回執失去讀者 | **依第 47 條不改。** 緊急反切對照仍有兩份回執各 0 次結果 PUT。正常退回前一個 v2 時，同行及排程各 PUT 1 次、200，呼叫者均讀到原文，Item 已完成。 |
| 6 | 退回 main，待送 Item 回報及自我提醒被拒 | **依第 47 條不改。** 緊急反切對照仍產生 2 筆拒收。正常 v2 退回讀同一 FIFO，結案回報 200、自我提醒建立 201，待送 0。 |
| 7 | 雙向的撤回件及尚待交付的自我提醒 | **首切原重現修好，缺 ID 時仍交付。** 有 ID 的撤回件未進車道，無 ID 的重現見上文第 5 點。緊急退回 main 的舊游標仍交出 3 件，含撤回件，走領自建的提醒仍 `waiting`。依新決定不計反向發現。 |
| 8 | 退回 main 需要反切權限 | **依第 47 條不改。** 本機 Core 預設反切回 403。正常 v2 退回全程 `take`。 |
| 9 | 第 21 項另案，查 Call 時主線斷線 | **修好。** 第一次 503 後斷開主線並恢復 Core。第 47 秒清理已經 `waiting`，第 51 秒仍是 `waiting/cut`、0 次失敗。接回後以新 claim 交付 1 次。另把接回提前到 Core 清理前，舊 claim 已過期約 9.6 秒時仍交付 0 次，清理後用新 claim 交付 1 次。 |
| 10 | 第 3 項，403 日誌寫完、重試標記尚未落盤時 SIGKILL | **依決定接受。** 同目錄重開合計 3 次 PUT、2 行錯誤、0 筆拒收、待送 152 bytes。404 已歸檔後中斷的對照為 1 次 PUT、1 行錯誤、1 筆拒收、待送 0。 |
| 11 | 第 5 項，另一個 TUI 在同一工作區開通知串流 | **仍修好。** 兩個存活 PID，用 A 作為車道主線。A 未登記而 B 連線、A 已登記而僅 B 連線、A 本人接回，依序讀到 `active_sessions/main_stream` 為 1/false、1/false、2/true。 |
| 12 | 第 9 項，沒有排程回執、晚到回執、跨 claim 優先順序 | **仍修好。** 結案前後結果 PUT 0 次，事件為「沒有回執（run 682）」。重開後錯的 UUID 無法補，原 UUID 補 1 次便讀到真回執。若前一 claim 已有真回執，兩次 503 之後第一次 200 才結案。 |
| 13 | 第 10 項，同行 Call 再領時前一個結果仍在重試 | **仍修好。** 跨 claim 的結果回應依序為 503、503、200。在 200 前 Item 保持 `claimed`、0 筆 `completed`，之後才完成，呼叫者讀到前一 claim 的原文。 |
| 14 | 第 21 項，主線連線中連續收到 5xx | **仍修好。** 6 次 503，第 47 秒原 claim 仍有效、0 次失敗，約第 75 秒恢復，沿用原 claim 交付 1 次，沒有 `not_taken`。分身與漫遊的單次 503 另見上文第 4 點。 |

**正常退回也實際換過副本。** 同一次測試讓捷徑依序指向 `0c2830c → e53adc1 → 0c2830c`，每一步都從捷徑重開 telegram-http 和 agent-inbox，逐一核對兩個新 PID 的健康回應、連接器的 observation 及 Core 模式。最後一次從同一目錄重播候選版遇 503 留下的排程回執，呼叫者讀到原文。分開執行兩組 `lanes-launch` 往返，含 marketplace 首切的舊重現，每次產生的 9 個 hook 全部指到當次副本，有 transcript 的各次沿用同一個 UUID。比較 marketplace 和候選版的 `.mcp.json`、hooks、skills 和 `lanes-hooks/`，差異只有後者的 `lane-guard-hook.py`、`main-answered-gate.py`、`main-hook.py`。候選版與前一提交 `69ac559` 只有測試檔不同。 [lanes-launch.ts:41](../plugins/telegram-http/lanes-launch.ts#L41)、[lanes-launch.ts:88](../plugins/telegram-http/lanes-launch.ts#L88)

### txmonster 逐檔全套

`txmonster01-trx40-btoffice`、Bun 1.4.2。兩版各自列舉 Git 管理的測試，每個檔案獨立執行 `bun --no-env-file --no-install test ./<檔案>`。以下為**通過／失敗／跳過**。複驗只用整檔結果取代同檔首跑，單例重跑另外列計。

| 範圍 | 每版檔數 | `0c2830c` | `e53adc1` |
|---|---:|---:|---:|
| Telegram 原檔首跑，含子目錄 | 258 | 2,250／68／11 | 2,251／69／11 |
| Discord 原檔首跑 | 5 | 37／0／0 | 37／0／0 |
| **全 repo 原檔首跑** | **263** | **2,287／68／11** | **2,288／69／11** |
| 受環境影響的 Telegram 檔，隔離 fixture 複驗 | 24 | 216／2／0 | 216／2／0 |
| 以這 24 檔的完整複驗取代原檔，含 Discord | 263 | 2,442／3／11 | 2,443／4／11 |
| 走領 daemon 原檔，再跑完整一檔 | 1 | 136／1／0 | 137／0／0 |
| **全 repo，採用上述 25 檔的完整複驗結果** | **263** | **2,442／3／11** | **2,445／2／11** |

- **首跑新失敗共 1 個。** 逐檔逐案例比對，兩版各有 25 檔回傳非零。唯一增加的是執行中的分身一次領齊相簿的案例。堆疊在測試清理讀車道日誌，對尚未寫完的一行做 `JSON.parse`，回 `Unterminated string`。同一原檔重跑，候選 137/137。相簿單例每版再跑 3 次，各 3/3。這次新失敗沒有顯示相簿少交。 [onsen-take-daemon.test.ts:70](../plugins/telegram-http/onsen-take-daemon.test.ts#L70)、[onsen-take-daemon.test.ts:81](../plugins/telegram-http/onsen-take-daemon.test.ts#L81)、[onsen-take-daemon.test.ts:942](../plugins/telegram-http/onsen-take-daemon.test.ts#L942)
- **共同失敗及剩餘差異。** 兩版首跑都有「其他 PID 先連，忙碌主線稍後才開 GET」等 `main_stream` 逾時。整檔複驗基準仍逾時，候選通過，兩版單跑此例各 1/1。確切的時序成因不確定。其餘通過數有變動的檔只有 `onsen-c5-lanes.test.ts` 的 20 → 21、`onsen-calls.test.ts` 的 31 → 33、`onsen-take.test.ts` 的 176 → 175，這三檔兩版均 0 敗。 [onsen-take-daemon.test.ts:203](../plugins/telegram-http/onsen-take-daemon.test.ts#L203)
- **24 檔的隔離重跑。** 保留斷言，改用合成身分、中性 fixture 檔名、repo 內短暫存路徑，並給依賴 mtime 先後的案例兩個不同時間。兩版各有 22 檔全過。各剩 2 個共同失敗，一個在 200 ms 內預期 1 次 observation PUT、實得 2 次，另一個用 macOS 啟動日期字串比 Linux 的程序啟動 ticks。PID 那一檔另外換可比的 Linux 啟動值，兩版各 2/2，表內保留原平台斷言的結果。 [onsen-observation.test.ts:95](../plugins/telegram-http/onsen-observation.test.ts#L95)、[onsen-step3-daemon.test.ts:149](../plugins/telegram-http/onsen-step3-daemon.test.ts#L149)
- **其餘走領路徑。** 候選的完整 daemon 檔通過分身關閉、SIGKILL 後重播、兩封信合批結案、保溫跨重啟、同工作區的兩條漫遊串流，以及跨切換的相簿各交原對話。套件也驗過未讀信回到等待、忙碌主線的保溫等到閒置、切換前的交付回報沿用原冪等鍵。兩個 git ref 的出版標記本機檢查各 379/379。 [onsen-take-daemon.test.ts:768](../plugins/telegram-http/onsen-take-daemon.test.ts#L768)、[onsen-take-daemon.test.ts:1662](../plugins/telegram-http/onsen-take-daemon.test.ts#L1662)、[onsen-take-daemon.test.ts:2132](../plugins/telegram-http/onsen-take-daemon.test.ts#L2132)、[onsen-take-daemon.test.ts:2401](../plugins/telegram-http/onsen-take-daemon.test.ts#L2401)、[onsen-take.test.ts:2069](../plugins/telegram-http/onsen-take.test.ts#L2069)

## 在這個環境跑不了的

- 兩版各有 11 個明示跳過，含 macOS launchd／lsof 1 個、實驗室時鐘 shim 2 個、外部狀態驗證器 1 個、標註畫面與 regions／JCS 等資料 7 個。txmonster 缺對應平台或資料。需要以禁用名稱開檔的原 fixture 受限，能用合成 fixture 複驗的結果已另外列出。
- 本機 Fleet Core 為 `88f54b1`（0.42.4）。它釘選 FastAPI 0.162.4，離線快取可用的是 0.162.0，以上 Core HTTP 重現使用該版與 Uvicorn 0.54.0。依指定範圍，正式機、共用測試台、線上 Telegram 與真人 Claude TUI 都未連線。lab-relay 和 chiron 的實際待送內容、正式機版本及現場操作先後均未驗證。

## 要負責人定的問題

1. 首切時已落在舊收件匣、尚未交付的排程，由舊版完成並驗收到回執，還是由新版接手並保留可驗證的 Item／Call 歸屬？兩條途徑的驗收都要包含呼叫者讀回原文。
2. 對已跑過 `0c2830c` 的成員，由誰核對舊待送回執的目標？若第一筆結果已寫進別通 Call，誰有權核對原始回執、修正兩通 Call 並確認兩邊讀值？

不能切
