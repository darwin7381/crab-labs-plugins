# 走領副本換版審查 R6

**暫緩更換 chiron 與 lab-relay 的副本。** `ffc6bf5` 修好了 r5 的兩個重現。首切會攔住舊編輯與中斷的上傳，一般引用也不再污染同行的 Call。但主對話已經領到 Call 時，寄件端仍有兩條路會把真正的結果當成一般引用，回覆「已排隊，勿重送」。工具報成功時，文字已進收件匣，原 Call 的結果仍是空的。

本輪只審 `1142a12..ffc6bf5` 的變更。首切修正在 `926f755`，引用修正在 `be356f2`。`4efd379` 合入指定主線 `118b1f5`（1.59.20），`ffc6bf5` 加入上一輪的驗收紀錄。以下數字來自本輪 txmonster 實測。

## 已領 Call 的結果遺失，工具仍回成功

讓同一位同行送來 A、B 兩通 Call。B 留在 waiting，A 由真的 TG daemon 路由到主對話。MCP 收到 A 的投遞後，主對話以 `UserPromptSubmit` 綁定這個回合。送件前向 TG 的 `/lanes/call-answered` 核對 A 的 Call ID，送件後查 PostgreSQL 的 Item、`calls.result_text` 和 `response_inbox_ids`。

| 主對話以 `send_to_agent(line=call, reply_to=A)` 交結果 | `1142a12` | `ffc6bf5` |
|---|---|---|
| 兩端 lanes 開啟，只將持有查詢導向已關閉的本機埠，2 次 | 2 次工具錯誤，要求重試，出站 0 筆 | 2 次工具成功。Call 96、99 都無結果與連結。恢復查詢後再送，兩通才各有 1 筆具名結果 |
| 確認持有後實際停止 TG，保留 inbox 與 Core，1 次 | 工具要求重試，出站 0 筆 | Item 155 仍由 main 持有。收件 159 帶 `mesh-1644306`，Call 120 的結果為空、連結為 `[]` |
| 持有後只重啟 inbox 並關閉其 lanes，TG 保持開啟，2 次 | 2 次裸數字碰巧寫中 A，同一設定下引用 B 也會誤寫 B | TG 仍逐次確認 A 是 Call 110、111。兩次均提示成功，收件 149、152 只帶事件引用，A 的結果及連結都為空。引用 B 則安全 |

候選版這 **5 次送件**都把文字存進同行收件匣，工具明示 `Do not send it again.`。兩端 lanes 都開時，`peerCall` 遇到斷線回傳 `null`，新的 `resolveMainCall` 直接用輸入的引用編號繼續送。inbox 關閉 lanes 時，MCP 選用的 `fleetDeps` 沒有持有查詢。兩條路都使 `sendCall` 失去 `refs.call`，最後以 `no_reply=true` 和 `mesh-<編號>` 送進 Core。正常查詢下同一主對話則能正確填入 A，B 保持空白。 [持有查詢](../plugins/telegram-http/lanes.ts#L5947) · [MCP 選擇寄件路徑](../plugins/telegram-http/server.ts#L2878) · [決定結果與引用](../plugins/telegram-http/fleet-mail.ts#L333) · [Onsen 寫入](../plugins/telegram-http/onsen-inbox.ts#L439)

## 新增的配對入口會走 mailbox 並遺失引用

TG 開、inbox 關 lanes，將測試同行的 roster URL 設為本機的 `/api/mesh/mailbox/eve/inject`。分兩組，各送一個數字引用、一個 Item 事件 ID。一組由真的 TG 分身經 `reply_agent` 送出，另一組讓舊 FIFO 與 ACK 缺口擋住首切，再以配對身分呼叫 `/lanes/send`。

起點兩組共 0 次 mailbox 投遞。候選版 4/4 回成功，替身收到 4 次 POST。兩個數字在 mailbox 是裸數字，兩個 Item 引用都從請求消失。在首切等待的那組，Onsen `/send`、領件和 ACK 都是 0 次，舊 FIFO 游標仍為 0。新增入口讓這兩筆新寫入直達 mailbox，而 `sendToAgent` 只在 Onsen 分支套用事件引用。這組的具體損失是收件方無法用 Item ID 找回原件。 [新增配對入口](../plugins/telegram-http/server.ts#L5496) · [mailbox 投遞](../plugins/telegram-http/server.ts#L2617) · [套用事件引用](../plugins/telegram-http/server.ts#L2643)

## 首切保留舊 FIFO（r5 第 1 項已修好）

每案以新的狀態目錄啟動 TG 與 agent-inbox，磁碟只有表內一筆舊紀錄。Core 已將該測試成員設為 take。

| 唯一舊紀錄 | `1142a12` | `ffc6bf5` |
|---|---|---|
| 狀態快照 `s` | ready | ready |
| `e / edit_delivered` | Core 寫入 1 張回執，游標 0 → 489 | 等待，回執 0 張 |
| `e / edit` | waiting Item 的預覽被改寫，游標 0 → 431 | 等待，Item 保留原文，編輯事件 0 筆 |
| 中斷上傳 `m / fw=1` | `files_lost=1`，訊息 5 的附件連結為 0，游標 0 → 561 | 等待，`files_lost=0`，新增訊息 0 筆 |
| 同行 Call 的 wake `w` | Core 寫入 1 筆 wake，游標 0 → 466 | 等待，wake 0 筆 |
| 未知種類 | 等待 | 等待 |

候選版五個等待案例均列出在途，舊 FIFO 前綴逐位元組一致，游標維持 0，領件及 ACK 各 0 次。另對兩版各檢查 38 組磁碟輸入。候選版 26 個舊列樣本僅放行 `s`，包含全部 15 個已知種類、帶 claim 或 takeResult 的舊結果、壞 JSON 與截斷尾行。4 組游標及啟動邊界均符合預期，包括啟動後才補齊的舊列。其餘 8 組涵蓋排程結果的 200、未封存／已封存的 404，以及待交收件、ACK 缺口和壞快照。38 組檢查都保留了原資料與游標。 [首切分類](../plugins/telegram-http/onsen-client.ts#L728) · [暫停領件](../plugins/telegram-http/onsen-take.ts#L104) · [inbox 在途檢查](../plugins/telegram-http/onsen-inbox.ts#L105)

## 一般 Onsen 引用保住未持有的 Call（r5 第 3 項已修好）

用真 Core 重跑普通同行訊息、已建立但未領的 Call、在回覆寫入前或寫入後才補建索引的 Call，以及 Item 事件 ID。補建使用 `fleet-core@92ea8ef` 的 `app/onsen_calls.py` 中的 `ingest_inbox`。四組都走 inbox MCP。TG 開 lanes 的兩組各加測一次配對端點和一次由實際持有另一通 Call 的分身呼叫 `reply_agent`。

| TG lanes | inbox lanes | 嘗試 | `1142a12` 送達／誤寫 | `ffc6bf5` 送達／誤寫 |
|---|---|---:|---:|---:|
| 開 | 開 | 7 | 7／2 | 7／0 |
| 開 | 關 | 7 | 4／2 | 7／0 |
| 關 | 開 | 5 | 0／0 | 5／0 |
| 關 | 關 | 5 | 4／2 | 5／0 |
| 合計 | | 24 | 15／6 | **24／0** |

候選版 24 筆在資料庫都帶事件引用及 `no_reply=true`，原 Call 新增結果 0 筆、回覆連結 0 筆。四組等待首切的 MCP／端點案例共 22 筆，全部保留舊 FIFO 前綴與 ACK 快照（`last_seq=8`、`acked_seq=7`），游標保持 0，Call 索引查詢也是 0 次。兩端 lanes 都開的分身引用 B 後，仍能以 `refs.call=70` 正確交回自己的 A，Core 只把收件 100 連到 A。 [引用編碼](../plugins/telegram-http/onsen-inbox.ts#L439) · [依回合和同行比對](../plugins/telegram-http/lanes.ts#L5915)

TG 開、inbox 關的分身也能安全引用 B，但交回自己已領的 Call 69 時，配對入口回 404。工具文字要求重試，Core 新增結果 0 筆。起點在相同設定也要求分身重試。 [配對入口的具名結果檢查](../plugins/telegram-http/lanes.ts#L9057) · [分身回執](../plugins/telegram-http/lanes.ts#L7048)

## 跑過的

在 `txmonster01-trx40-btoffice`（Linux x86_64、Bun 1.4.2），從兩個指定 Git 提交列出各 plugin 的 `*.test.ts`，每檔獨立執行 `bun --no-env-file test`。每檔使用獨立狀態，真正的 tmux 指令均明帶本件私有的 `-S` socket。以下每檔取最後一次完整執行。

| 版本 | 測試檔 | 通過 | 失敗 | 略過 | 合計 |
|---|---:|---:|---:|---:|---:|
| main `118b1f5` | 264 | 2,199 | 3 | 10 | 2,212 |
| 候選 `ffc6bf5` | 269 | 2,524 | 3 | 10 | 2,537 |

- 首輪直接執行從指定提交匯出的測試。候選為 2,386 過、67 敗、11 略過，主線為 2,066 過、61 敗、11 略過。部分檔案在初始化時中止。候選 21 檔、主線 20 檔在暫存副本重跑，程式與測試內的測試身分檔同步換名，固定暫存路徑導回本件目錄，沿用原斷言條件。另重跑兩版的本機 Git fixture（各 47/47）和附本機 JCS 題庫的畫面測試。上方配對 daemon 的 Core 重現均使用原提交的程式。
- 最終 3 個失敗按檔名與案例名稱完全相同。`onsen-observation` 預期 heartbeat 1 次、實得 2 次。`onsen-status-wo165` 移除指定 session 後預期選 `other.jsonl`，實得 `new-session.jsonl`。`onsen-step3-daemon` 給的是 macOS 日期格式的行程啟動值，Linux 的 `/proc` 使用 ticks，10 秒內沒出現預期的 `pid_reused`。
- 候選的 `onsen-take` 179/179、`onsen-take-daemon` 147/147、`onsen-calls` 33/33、`onsen-reply-ref-daemon` 5/5。兩版的背景 agent 測試均為 26/26。Git canary 候選 379/379、主線 377/377，候選另通過本機 `tools/pre-push` 檢查。
- 整合測試使用本機 Fleet Core `92ea8ef`，`/healthz` 證實 0.42.5、DB 可用且 repairs 正常。PostgreSQL 17.11 跑在 `127.0.0.1:55433`。測試以記憶體身分、腳本化的 MCP 客戶端和本機 mailbox 替身驅動真 daemon，由 Core 實際處理領件、建立索引和寫入結果。結束後刪除本件兩個拋棄式資料庫，查回剩餘 0 個。

## 跑不了的

- 兩版各略過 10 案。7 案需要 Chiron 的標註畫面、regions、既錄例外或外部 `status_v1_check.py`，2 案需要 Genesis clock shim，1 案限定 macOS 的 launchd／lsof。三個共同失敗已實際執行，列在上一節。
- Core 指定的 FastAPI 0.162.4 缺少離線套件，本機以 0.162.0 執行相同的 Core 提交。網路限本機，未能驗到這個套件的精確版本組合。
- TG 開、inbox 關的**冷啟動主對話**在兩版都記錄了路由，但 19 秒內未見該 mesh Item 送到主對話。這個前置條件未完成。混合設定的主對話結果以「先確認持有，再重啟 inbox」重現。分身案例從冷啟動即使用混合設定。

## 要負責人定的問題

1. 主對話交結果時，若寄件端暫時查不到持有者，應回可重試錯誤，還是保留待送結果並在恢復後補交？inbox 關 lanes、TG 仍持有 Call 的情況也需要明確的交付方式。
2. 等待首切時，配對入口可否直送 mailbox 型身分？若允許，數字與 Item 引用在 mailbox 請求中應使用哪個欄位，讓收件方能追到原件？

不能換
