# telegram-http 混版驗收（v2 走領、main 走拉）

**回到原對話一項不成立。** 兩輪各跑兩個方向、兩種寄件位置。8 通 Call 的回覆全部回到原車道或原主線。8 封一般信的引用回覆全部進了 `ledger`。Core 對這 16 則回覆都回 HTTP 200。

**Call 結果隔離成立。** 8 次一般信引用合計寫入 0 筆結果。同一對成員實際回覆的 8 通 Call，各寫入 1 筆，正文與唯一的回覆 Item 均吻合。

**信箱要看原件從哪個入口寄出。** 從 mailbox MCP 寄出的訊息，4/4 回覆都收得到並可讀回原文。相同信箱身分從 Core mail 寄出的信，2/2 收到回覆，0/2 能在收件匣解析回原信。

## 實際環境

| 元件 | 本機執行的版本及配置 |
| --- | --- |
| main 寄、收件端 | 測試成員 `atlas`，獨立 detached worktree `823571c`，telegram-http 1.59.23，含 `a59efa6`。Core 的 delivery 讀回 `pull`。報告分支開自已前進到 `9681676` 的 `origin/main`。 |
| v2 寄、收件端 | 測試成員 `pheme`，另一個 detached worktree `46ea6c9`。package 和 plugin manifest 為 1.59.21，啟動列從 CHANGELOG 讀為 1.59.23。以 worktree SHA 識別。Core 切換 `pull → take` 回 200，daemon 的 `take_ready=true`。 |
| Fleet Core、PostgreSQL | 從 `92ea8ef0b11b2d400a26aa9b59356dcad0aaa41f` 匯出 `app/` 並啟動，逐檔核對 72/72 個 Git blob。兩端共用一個 Core，`/healthz` 回 `0.42.5`、`db=true`、`repairs.status=ok`。PostgreSQL 17.11，僅用 `127.0.0.1:55433`。 |
| 程序與依賴 | 每端各跑該版真正的 `plugins/telegram-http/server.ts` 和配對的 `plugins/agent-inbox/server.ts`。Bun 1.4.2、Python 3.12.13、Uvicorn 0.54.0、asyncpg 0.32.0。離線環境的 FastAPI 是 0.163.0，Core requirements 指定 0.162.4。 |
| 信箱與測試身分 | 本機 BTCC `bfa8870` 的 comms 和 mesh mailbox HTTP 路由，獨立 PG 資料庫。測試身分只對本輪有效。main 的舊 mail client 由 loopback 轉送器在缺少身分標頭的 Core mail 請求補上 `atlas` 測試身分，請求本文及回應原樣轉送。 |

兩端都設 `GENESIS_LANES=1` 和 `MAIL_ONSEN=1`。`ONSEN_SEND`、`ONSEN_PULL`、`ONSEN_OBSERVATION` 各指定本端成員。只有 v2 選取 `ONSEN_TAKE=pheme`。Core 與 BTCC 各綁本件獨用的 127.0.0.1 埠。兩端各有自己的 HOME、workspace、state、MCP 連線和 repo 內的測試資料。tmux 的入口固定帶本件 socket 的 `-S`。

## 回覆送達哪個對話

下表是 2026-11-29 15:34–15:39 UTC、`LANES_WAKE_DECIDE` 未設定的一輪。原件號和回覆號是寄件時可供引用的訊息編號，Item 是 Core 的 `inbox.id`。同一條非主線車道先在一個 run 寄信，再在下一個 run 發出 Call。主線透過配對 inbox 的 MCP `send_to_agent` 寄件，車道用其 run 專屬的 MCP `reply_agent`。對端引用實收的原件號回覆。

| 原寄件位置 | 原件號 → 回覆號 | Item 原 → 回 | 回覆最後到哪裡 | 回原對話 |
| --- | --- | --- | --- | --- |
| main 車道 `atlas.reflex.1` | 信 42003 → 82005 | 4 → 9 | `ledger`，主線投遞 0、車道 run 0 | 不成立 |
| main 車道 `atlas.reflex.1` | Call 82003 → 82007 | 6 → 11 | `atlas.reflex.1.r3` 收到 `base-L2-answer` | 成立 |
| main 主線 | 信 42004 → 82006 | 7 → 10 | `ledger`，主線投遞 0、車道 run 0 | 不成立 |
| main 主線 | Call 82004 → 82008 | 8 → 12 | 原主線的 `PostToolUse` 交付 `base-A2-answer` | 成立 |
| v2 車道 `pheme.reflex.3` | 信 42005 → 82011 | 14 → 19 | `ledger`，主線投遞 0、車道 run 0 | 不成立 |
| v2 車道 `pheme.reflex.3` | Call 82009 → 82013 | 16 → 21 | `pheme.reflex.3.r3` 收到 `base-R2-answer` | 成立 |
| v2 主線 | 信 42006 → 82012 | 17 → 20 | `ledger`，主線投遞 0、車道 run 0 | 不成立 |
| v2 主線 | Call 82010 → 82014 | 18 → 22 | 原主線的 `PostToolUse` 交付 `base-B2-answer` | 成立 |

逐一以回覆事件 ID 查兩份本機 journal。車道的兩個成功案例各啟動 1 個原車道 run，沒有同事件的主線投遞。主線的兩個成功案例各有 1 則直接投遞、0 個車道 run。以 run prompt 或綁定中的主線回合讀回正文。主線摘要裡提及一則信，並不計入投遞。

### 四封信的請求與回應

1. 用 `line=mail` 寄給對端，填 `to/title/ask/text`。四次 Core `POST /api/onsen/mail/send` 都回 200，產生上表的信件號。這輪兩位成員收的是 Core 推到 session 的 `peer_mail` Item。用 `line=call`、`reply_to=<收到的信件號>` 和唯一的正文從收信車道引用回覆。
2. 下表是 daemon 實際送到 `POST /api/onsen/send` 的 JSON 欄位及 Core 回應摘錄。每列的 `kind="peer_call"`、`no_reply=true`、`dedupe="msg:<回覆號>"`，`refs` 只有本次的 `btcc_msg_id` 和回信車道的 `thread`。所有回應均為 HTTP 200、`duplicate=false`、`pulling=true`。
3. main 從 legacy inbox 的 GET/ACK 收回覆，v2 從 Item 收回覆。兩邊的路由 log 對四列都記為 `rule=mesh-no-reply → ledger — no session opened`。

| to | payload.text | payload.msg_id | payload.reply_to_id（JSON 型別） | payload.thread | results[0] 的 seq、call_id | 收件事件 |
| --- | --- | ---: | --- | --- | --- | --- |
| atlas | base-L1-answer | 82005 | `"mesh-42003"` | `pheme#t-2c0313` | `4, "4"` | `mesh-82005` |
| atlas | base-A1-answer | 82006 | `"mesh-42004"` | `pheme#t-2c0313` | `5, "5"` | `mesh-82006` |
| pheme | base-R1-answer | 82011 | `42005` | `atlas#t-d168ed` | `8, null` | `item-19-v1` |
| pheme | base-B1-answer | 82012 | `42006` | `atlas#t-d168ed` | `9, null` | `item-20-v1` |

main 的 `a59efa6` 會將數字型事件引用的 `mesh-` 前綴去掉。收件後查兩端 `state.json`，四個原信件號都沒有出現在寄件端的 `outbound`。另一次對照只靠引用找車道。main 車道 `atlas.mail.1` 寄出的 82011 在 v2 是 Item 19，沒有 `call_rows`。v2 主線引用它，實送 82023，`reply_to_id="mesh-82011"`，沒有 `thread` 或 `refs.call`。Core 回 200、seq 14，main 的 `atlas.mail.1.r4` 讀到完整正文，結果寫入 0 筆。這次寄件端的 `outbound[82011]` 有原車道紀錄。

## Item 與 Call.result

在拋棄式 Onsen DB 對 `calls.result_text` 的更新設 AFTER trigger，記下已提交且新值非空、與舊值相異的 `call_id` 及正文。每次引用前後取差，再讀回 `calls.result_text`、`response_inbox_ids` 和 `call_rows`。同一對端的信和 Call 同時在場，先回信、再回 Call。以寄件方向分開時，v2 回一般信 2 次、main 回一般信 2 次，兩邊各寫 0 筆。兩邊各回真正的 Call 2 次，各寫 2 筆。

| 原件 | 原 Item 最後狀態 | 回覆 Item 最後狀態 | 原 Call 的資料庫結果及回覆連結 |
| --- | --- | --- | --- |
| main 的信 42003、42004 | 4、7 都是 `waiting / reassigned / main` | 9、10 都是 `completed`，legacy ACK | 原信無 Call。Core 為兩則回覆新建 Call 4、5，兩者 `result_text=NULL`，連結皆為 `[]`。 |
| main 的 Call 82003、82004 | 6、8 都是 `waiting / reassigned / main` | 11、12 都是 `completed`，legacy ACK | Call 2 = `base-L2-answer` → `[11]`，Call 3 = `base-A2-answer` → `[12]`，各寫 1 筆。兩筆 `calls.state` 均為 `queued`。 |
| v2 的信 42005、42006 | 14、17 都是 `completed`，legacy ACK | 19、20 都是 `waiting`，無 session | 原信及兩則回覆均無關聯 Call，寫入 0 筆。 |
| v2 的 Call 82009、82010 | 16、18 都是 `completed`，legacy ACK | 21 = `claimed / pheme.reflex.3`，22 = `claimed / main` | Call 7 = `base-R2-answer` → `[21]`，Call 8 = `base-B2-answer` → `[22]`，各寫 1 筆。兩筆 `calls.state` 均為 `completed`。 |

真正的 Call 回覆在兩方向的 `/send` 都帶原 Call 的 `refs.call` 及數字 `payload.reply_to_id`。v2 的一般 Core 引用則帶 `mesh-N`。表內的 Item 狀態讀於 15:39 UTC 收尾前。v2 的收信車道回覆後，測試用 run 結束，未結清的工作由 daemon 交回主線，歷史為 `created → claimed → in_session → reassigned`。

以上路由與結果兩項，整輪兩支 telegram-http 的 `[error]` 均為 0 行，兩支 agent-inbox 也各為 0 行。

## 信箱收到什麼、掛在哪一封

`mix-box` 是本機 BTCC 登記的 mailbox 身分，也列在 Core 的 `ONSEN_MAILBOX_IDENTITIES`。只有這個身分的 roster URL 使用 `/api/mesh/mailbox/mix-box/inject`。以相同身分實際寄件，再用該身分的 MCP `inbox` 讀回。判定「掛回原信」要求收件端可依回覆找到原件及原文。

| 原信入口及方向 | 原件 → 信箱收到的回覆 | 收件匣及資料庫讀回 | 判定 |
| --- | --- | --- | --- |
| mailbox MCP `send` → v2 → mailbox | 82020 → 82022 | v2 車道輸入 `mesh-82020`。inject 收到數字 `reply_to_id=82020`、`no_reply=true`，MCP 顯示 `replying to #82020: BOX-MCP-letter-v`，本文是 `BOX-MCP-reply-v`。 | 成立 |
| mailbox MCP `send` → main → mailbox | 82019 → 82021 | main 車道輸入 `82019`。MCP 顯示 `replying to #82019: BOX-MCP-letter-m`，本文是 `BOX-MCP-reply-m`。 | 成立 |
| Core mail → v2 → mailbox | 42001 → 82001 | 收到 `BOX-formal-reply-v`。MCP 顯示 `replying to #42001:`，原文為空。BTCC 查父列為 NULL。 | 不成立 |
| Core mail → main → mailbox | 42002 → 82002 | 收到 `BOX-formal-reply-m`。MCP 顯示 `replying to #42002:`，原文為空。BTCC 查父列為 NULL。 | 不成立 |

**兩封 Core mail 的重現。** 以 `mix-box` 身分向本機 `POST /api/onsen/mail/send`。送往 `pheme` 的本文是 `BODY of original formal mail v`，送往 `atlas` 的是 `BODY of original formal mail m`。兩次都回 200、`delivered=true`，分別給信件號 42001、42002，並建立 `peer_mail` Item 1、2。從實收的車道執行 `reply_agent(line=call, to=mix-box, reply_to=…)`。實際 HTTP 往返如下，僅摘錄本文欄位。

| 發出回覆 | 對本機 mailbox inject 的 POST | HTTP 回應 |
| --- | --- | --- |
| v2，輸入 `mesh-42001` | `{"from":"pheme","text":"BOX-formal-reply-v","msg_id":82001,"reply_to_id":42001,"no_reply":true}` | `200 {"injected":true,"active_sessions":0,"mode":"mailbox"}` |
| main，輸入 `42002` | `{"from":"atlas","text":"BOX-formal-reply-m","msg_id":82002,"reply_to_id":42002,"no_reply":true}` | `200 {"injected":true,"active_sessions":0,"mode":"mailbox"}` |

同一身分用 Core `GET /api/onsen/mail/42001` 和 `/42002` 都回 200，能讀回原文。BTCC 收件匣用 `agent_messages.reply_to_id` 接同表的 `id`，兩筆都接不到原列。Core 的 `mail` 表中以 42001 或 42002 為 `reply_to_id` 的回信也有 0 筆。對照組 82021、82022 用同一查詢，各接回正確的寄件人、原件與原文。兩種來源的號碼刻意分段，才能看出連結實際查哪個資料表。

Core mail 的原 Item 1 最後是 `waiting / reassigned / main`，2 是 `completed`，兩者都沒有 Call。mailbox MCP 寄出的原訊息則以 `peer_call` 進 Core，不能當作「回一般信」的陰性對照。原 Item 25 是 `completed`，26 是 `claimed / pheme.reflex.4`。這兩通 Call 9、10 各自的結果為 NULL、連結為 `[]`。回信走 mailbox inject，這四封信的回覆都存在 BTCC 的 `agent_messages`。

也把寄件順序反過來。main、v2 主線各送一則到 `mix-box`，信箱 MCP 讀到原文後以 `send(reply_to_id=原號)` 回覆。82015 → 82017 在 main 產生 Item 23（`completed`），82016 → 82018 在 v2 產生 Item 24（`claimed / main`）。兩筆 `reply_to_id` 都等於原號，兩個原主線的 `PostToolUse` 都交付了回覆正文，Core 結果新增 0 筆。信箱各案的 telegram-http `[error]` 行數均為 main 0、v2 0。

## 換一組路由設定複驗

另一輪於 15:27–15:33 UTC 執行，兩端各設 `LANES_WAKE_DECIDE=<本端成員>`，使用新建資料庫。以下的 Item 及 Call 號只屬於該輪。四封信的引用都得到 HTTP 200、`duplicate=false`。表中列出實際請求的 `reply_to_id`、回覆號及回應 `seq/call_id`，兩端路由均記 `wake:peer-no-reply → ledger`。

| 原寄件位置 | 一般信的引用 → 回覆號，Core 回應 seq/call_id | 信的 Item 原 → 回 | 真 Call 原號 → 回覆號，Item 原 → 回 | 回到哪裡，Core 結果 |
| --- | --- | --- | --- | --- |
| main 車道 `atlas.reflex.1` | `"mesh-41002"` → 81004，`6/"5"` | 4 → 9 | 81006 → 81009，11 → 14 | `atlas.reflex.1.r3`，Call 6 = `MC-reply-lane-call`，`[14]` |
| main 主線 | `"mesh-41001"` → 81001，`2/"2"` | 2 → 3 | 81002 → 81007，5 → 12 | 原主線，Call 3 = `MD-reply-main-call`，`[12]` |
| v2 車道 `pheme.mail.1` | `41006` → 81015，`10/null` | 19 → 21 | 81014 → 81016，20 → 22 | `pheme.mail.1.r5`，Call 9 = `VH-reply-lane-call`，`[22]` |
| v2 主線 | `41003` → 81005，`4/null` | 6 → 10 | 81003 → 81008，7 → 13 | 原主線，Call 4 = `VF-reply-main-call`，`[13]` |

收尾時，v2 收到的原 Item 2、4、5、11 都是 `waiting / reassigned / main`，main 收到的原 Item 6、7、19、20 均已 legacy ACK、狀態為 `completed`。回 main 的 Item 3、9、12、14 都是 `completed`。回 v2 的一般引用 10、21 都是 `waiting`，Call 回覆 13 是 `claimed / main`，22 已在 `pheme.mail.1` 完成。四次一般引用寫入結果合計 0，四次真 Call 各寫入 1。此輪的寄件端有記錄 mail thread 的 owner，例如 `key_kind=mail, key=41002` 屬於 `atlas.reflex.1`，普通引用的 `/send` 帶回對端車道 thread，未帶原信的 `refs.conversation`。

v2 主線另引用 81005，daemon 實送 `mesh-81005`，沒有傳 thread。main 依寄件紀錄將 81017 投回 `atlas.mail.1.r3`，run 讀到全文，原 Item 10 無 Call，結果增量 0（另一輪同樣對照是 82011 → 82023）。mailbox MCP 寄給 v2 的 81010 → 81012、寄給 main 的 81011 → 81013，皆由同一信箱讀回正確原文。原 Item 15 最後是 `waiting / reassigned / main`、16 是 `completed`，對應 Call 7、8 的結果皆為 NULL。此輪兩支 telegram-http 及兩支 agent-inbox 的 `[error]` 各為 0 行。

## 重跑與計數口徑

1. 在兩個指定 SHA 各建一個 detached worktree。從 Core 的固定 SHA 啟動本機服務，為 Core、Onsen 和 BTCC 在 55433 各建一個空 DB。設定本機 `ONSEN_BASE`、`FLEET_CORE_BASE`、`BTCC_API_BASE`、測試 roster 和本輪身分。以本輪切換人 `PUT /api/onsen/v1/members/pheme/delivery`，本文 `{"expected_mode":"pull","mode":"take"}`，讀回兩人的模式。
2. 從每個 worktree 用 `bun --no-env-file` 啟動該版兩個程序。用 `LANES_TG_PORT` 和 `LANES_INBOX_PORT` 配對，設定本機測試 owner。用 `SessionStart` 登記測試主線，透過主線 MCP 和車道 run 自己的 `/lane-mcp` 操作。非主線案例先以 Core 訊息開一條車道，再讓下一個觸發引用同一段，以便兩件獨立發送各有自己的 run。接收者、路由及領件/ACK 均由 daemon 執行。主線 hook 及車道 CLI 由本機腳本驅動。
3. 每封原信記下 `/mail/send` 回傳的 ID，每個 Call 另記 comms 號及 Core `call_id`。回覆前核對原 Item 類型。回覆後以 `payload.msg_id` 找 Core Item，對照路由 log、車道 run 或主線 `msg` 的 `bound` 紀錄。結果以 `AFTER UPDATE OF result_text ON calls`、`OLD.result_text IS DISTINCT FROM NEW.result_text AND NEW.result_text IS NOT NULL` 計數。信箱另以 MCP `inbox` 和 `agent_messages` 的父列驗證。
4. 每個 `server.log` 從啟動數到關閉，只計含字面 `[error]` 的行，stderr 的鏡像不重複計數。兩個驗收窗口各是 main TG 0、v2 TG 0、main inbox 0、v2 inbox 0。先前 15:26 UTC 的啟動試跑缺 `ONSEN_OWNER`，兩支 TG 各 1 行、兩支 inbox 各 0 行，設定本機 owner 後才開始跑案例。最後一次主輪健康讀值是 main inbox 339 次 pull、ACK 到 seq 14、錯誤 0，v2 inbox 舊 pull 為 0 次，v2 TG 仍為 `take_ready=true`。

## 跑不了的

指定的本機功能案例均已執行。要完全重現 Core requirements，還缺 FastAPI 0.162.4。本機離線套件快取有 0.163.0。舊 BTCC `POST /api/mesh/mail/send` 在本機對兩位收件人均回 410（WO-160 已退役），兩封 Core mail 均已改從本機 `/api/onsen/mail/send` 實測。

每輪結束均關閉本輪程序、刪除 `codex_call_1902_core`、`codex_call_1902_onsen`、`codex_call_1902_mesh`，最後在 55433 查得三個名稱的剩餘 DB 數為 0。

## 待負責人決定

負責人需決定 chiron 切換是否等候一般信引用的原車道及原主線投遞修復，以及信箱驗收範圍是否同時涵蓋 mailbox MCP 寄件與 Core mail 寄件。

## 同版本對照（2026-11-29 UTC）

以 `9903aa5` 的兩輪混版為比較基準。每組只重跑一般信的四種寄件位置與 Core mail 信箱的兩個方向。兩位成員仍是 `atlas` 和 `pheme`，各用該組 SHA 的獨立 worktree，各啟動真正的 telegram-http 及配對的 agent-inbox。兩端均設 `GENESIS_LANES=1`、`MAIL_ONSEN=1`，採混版主輪的預設路由，未設定 `LANES_WAKE_DECIDE`。

每組共用一支本機 Fleet Core `92ea8ef`（72/72 個 app blob 相符，健康檢查回 0.42.5、`db=true`）及本機 BTCC `bfa8870` 信箱。每組從 PostgreSQL 17.11 的三個空資料庫起跑，位址為 `127.0.0.1:55433`。A 的兩個舊 mail client 各有自己的 loopback 轉送器，依上一輪方式補上本端測試身分。B 的兩端直接連 Core。兩組均用同一套離線依賴與本機程序驅動主線 hook、車道 MCP。

車道寄件先用一則獨立的 `peer_call` 開啟 reflex 車道，再讓該 run 以 `reply_agent(line=mail)` 寄原信，直到回覆完成路由才結束寄件 run。主線以 `send_to_agent(line=mail)` 寄件。四列都由對端實收原信的 mail 車道執行 `reply_agent(line=call, reply_to=原信號)`。信箱兩列則由 `mix-box` 直接呼叫 Core `POST /api/onsen/mail/send` 寄原信，再以該信箱身分讀 MCP `inbox`、核對父信及原文。每列獨立取前述 `calls.result_text` trigger 的已提交寫入差值，整組結束時再查一次。

### A　main ↔ main（823571c，pull / pull）

15:57:14–15:57:25 UTC。兩支 daemon 啟動列都報 `@823571c`，Core 對兩位成員均讀回 `pull`。每列第一個號碼是 Core mail 的信件號，第二個是回覆的 comms 號。信箱回覆存於 BTCC。表內該列的 `mesh-mail` 是原信抵達回覆者時的規則。

| 案例 | 原寄件處 → 回覆端 | 信件號 → 回覆號 | Core Item 原 → 回 | 實際回覆落點與路由規則 | Call.result 寫入 |
| --- | --- | --- | --- | --- | ---: |
| A1 | `atlas.reflex.1.r1` → pheme | 43003 → 83003 | 4 → 5 | `atlas` 的 `ledger`，`mesh-no-reply` | 0 |
| A2 | atlas 主線 → pheme | 43004 → 83004 | 6 → 7 | `atlas` 的 `ledger`，`mesh-no-reply` | 0 |
| A3 | `pheme.reflex.1.r1` → atlas | 43005 → 83005 | 9 → 10 | `pheme` 的 `ledger`，`mesh-no-reply` | 0 |
| A4 | pheme 主線 → atlas | 43006 → 83006 | 11 → 12 | `pheme` 的 `ledger`，`mesh-no-reply` | 0 |
| A5 | mix-box → atlas | 43001 → 83001 | 1 → 無 | 原信 `mesh-mail` 到 `atlas.mail.1`。回覆經 inject 到 mix-box，父列 NULL | 0 |
| A6 | mix-box → pheme | 43002 → 83002 | 2 → 無 | 原信 `mesh-mail` 到 `pheme.mail.1`。回覆經 inject 到 mix-box，父列 NULL | 0 |

**A1–A4 回到原對話均不成立。** 四封原信的 `/mail/send` 均回 200、`delivered=true`。引用回覆的 `/send` 均帶 `kind="peer_call"`、數字 `payload.reply_to_id`、`no_reply=true`，`refs` 只有本次的 `btcc_msg_id` 與回覆車道的 `thread`。四次均回 200，依表序的 `seq` 為 3、4、5、6，`call_id` 均為 null。四個回覆事件各記一行路由，主線投遞與車道 run 各為 0。原信與回覆 Item 均已 ACK、狀態為 `completed`，均無關聯 Call。

**A5、A6 信箱收件成立，掛回原信不成立。** 兩封 Core 原信均寄達，原 Item 均為 `completed`。BTCC inject 收到數字 `reply_to_id=43001`、`43002`，兩筆均回 `200 {"injected":true,"active_sessions":0,"mode":"mailbox"}`。信箱讀到 `A5-answer`、`A6-answer`，但各自的 `replying to #43001:`、`replying to #43002:` 後沒有原文。兩筆 `agent_messages.reply_to_id` 都等於原信號，在同表連父列都得 NULL。用同一身分向 Core 讀兩個信號可取得 `A5-original`、`A6-original`。各原信的 Core mail 子列與回覆 Item 均為 0。

以下依 A1–A6 列出 telegram-http 的路由 log 原行。前四行是回覆，末兩行是信箱原信。

```text
2026-11-29T15:57:19.787Z [info] pid=79 lanes: route mesh-83003 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:20.706Z [info] pid=79 lanes: route mesh-83004 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:21.720Z [info] pid=81 lanes: route mesh-83005 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:22.633Z [info] pid=81 lanes: route mesh-83006 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:17.690Z [info] pid=79 lanes: route mesh-43001 (mesh from mix-box) rule=mesh-mail → lane atlas.mail.1 — new session 4c3e0437-4c94-4f79-b796-198d0a91de8f
2026-11-29T15:57:18.617Z [info] pid=81 lanes: route mesh-43002 (mesh from mix-box) rule=mesh-mail → lane pheme.mail.1 — new session 912a8cc3-29cf-4332-bfb0-66e96fdfb336
```

六案 `Call.result` 合計寫入 0 筆。從啟動至結束，atlas、pheme 的 telegram-http 各有 0 行 `[error]`，兩支 agent-inbox 也各為 0。兩端 inbox 最後均 ACK 到 seq 6，pull 次數分別為 10、11，pull 錯誤均為 0。

### B　v2 ↔ v2（46ea6c9，take / take）

15:57:41–15:57:52 UTC。兩支 daemon 啟動列都報 `@46ea6c9`。在空庫對 atlas、pheme 各做一次 `pull → take`，Core 對兩位成員都讀回 `take`。兩支 telegram-http 均為 `take_ready=true`，兩支 inbox 的 legacy pull 次數均為 0。

| 案例 | 原寄件處 → 回覆端 | 信件號 → 回覆號 | Core Item 原 → 回 | 實際回覆落點與路由規則 | Call.result 寫入 |
| --- | --- | --- | --- | --- | ---: |
| B1 | `atlas.reflex.1.r1` → pheme | 44003 → 84003 | 4 → 5 | `atlas` 的 `ledger`，`mesh-no-reply` | 0 |
| B2 | atlas 主線 → pheme | 44004 → 84004 | 6 → 7 | `atlas` 的 `ledger`，`mesh-no-reply` | 0 |
| B3 | `pheme.reflex.1.r1` → atlas | 44005 → 84005 | 9 → 10 | `pheme` 的 `ledger`，`mesh-no-reply` | 0 |
| B4 | pheme 主線 → atlas | 44006 → 84006 | 11 → 12 | `pheme` 的 `ledger`，`mesh-no-reply` | 0 |
| B5 | mix-box → atlas | 44001 → 84001 | 1 → 無 | 原信 `mesh-mail` 到 `atlas.mail.1`。回覆經 inject 到 mix-box，父列 NULL | 0 |
| B6 | mix-box → pheme | 44002 → 84002 | 2 → 無 | 原信 `mesh-mail` 到 `pheme.mail.1`。回覆經 inject 到 mix-box，父列 NULL | 0 |

**B1–B4 回到原對話均不成立。** 四封原信的 `/mail/send` 均回 200、`delivered=true`。對端車道以實收信號引用，送至 Core 的 `payload.reply_to_id` 依序為 `"mesh-44003"` 至 `"mesh-44006"`，均帶 `no_reply=true`，`refs` 仍只有本次的 `btcc_msg_id` 和回覆車道的 `thread`。四次 `/send` 均回 200、`duplicate=false`，`seq` 依序為 3、4、5、6。Core 為回覆新建 Call 2、3、5、6，四筆皆為 `queued`、`result_text=NULL`、`response_inbox_ids=[]`。四個回覆 Item 都停在 `waiting`、無 session，journal 中主線投遞和車道 run 各為 0。同一 Item 可重複評估，B1–B4 在路由 log 各出現 4、3、2、1 次，每次都選 `ledger`。

**B5、B6 信箱收件成立，掛回原信不成立。** 兩封原信均寄達。兩條回覆車道輸入 `mesh-44001`、`mesh-44002`，inject 實收的 `reply_to_id` 分別是數字 44001、44002。兩次都回 `200 {"injected":true,"active_sessions":0,"mode":"mailbox"}`。MCP 讀到 `B5-answer`、`B6-answer`，父信號下的原文皆空，`agent_messages` 的父列皆為 NULL。用同一身分向 Core 可讀到 `B5-original`、`B6-original`，各信的 Core mail 子列與回覆 Item 均為 0。

B 的六封原信均無關聯 Call。收信車道結束後，原 Item 1、2、4、6、9、11 的歷史都是 `created → claimed → in_session → reassigned`，最後為 `waiting / main`。下列依 B1–B6 摘錄各事件第一次路由的 log 原行。末兩行是信箱原信抵達回覆者的紀錄。

```text
2026-11-29T15:57:46.999Z [info] pid=72 lanes: route item-5-v1 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:47.884Z [info] pid=72 lanes: route item-7-v1 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:48.922Z [info] pid=74 lanes: route item-10-v1 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:49.831Z [info] pid=74 lanes: route item-12-v1 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
2026-11-29T15:57:44.882Z [info] pid=72 lanes: route item-1-v1 (mesh from mix-box) rule=mesh-mail → lane atlas.mail.1 — new session e5d46afa-79b5-433e-b9ff-a0dae2471573
2026-11-29T15:57:45.811Z [info] pid=74 lanes: route item-2-v1 (mesh from mix-box) rule=mesh-mail → lane pheme.mail.1 — new session afaa56c9-9ec9-4633-876f-ee5a7793c105
```

六案 `Call.result` 合計寫入 0 筆。從啟動至結束，atlas、pheme 的 telegram-http 各有 0 行 `[error]`，兩支 agent-inbox 也各為 0。A、B 結束後均已停止本輪程序，於 55433 查得兩組共六個測試資料庫剩餘 0 個。

### 混版與 A 的差異發生在哪一步

兩個 SHA 的 `lanes.ts` 都在 `reply_agent` 的 `line=call` 分支依有無 `reply_to` 設定 `no_reply`。引用一般信的四列因此都帶 `no_reply=true`。

- **atlas 車道寄、atlas 主線寄（第 1、2 列）。** 混版由 v2 的 pheme 回覆。與 A 相比，差異先出現在送出端。`no_reply=true` 相同，但 A 送數字 43003、43004，混版主輪送字串 `"mesh-42003"`、`"mesh-42004"`。這些回覆未帶 `refs.call`。固定版 Core 的 `app/onsen_calls.py` 在 `ingest_inbox` 以 `_int(reply_to_id)` 辨認數字引用，只接受整數或純數字字串。主輪回 `call_id="4"`、`"5"`，混版複驗回 `"5"`、`"2"`，A 兩列均為 null。B 的兩端都是 v2，也產生空的 Call。三種組合對這些回覆的結果寫入均為 0。
- **pheme 車道寄、pheme 主線寄（第 3、4 列）。** 混版的 atlas 仍用 main 回覆。`reply_to_id` 與 A 同為數字，`no_reply=true`、`call_id=null` 也相同。改變的是回覆抵達原寄件者的路徑。A 的 pheme 拉到 `mesh-83005`、`mesh-83006` 並 ACK。混版主輪的 pheme 走領，看到 `item-19-v1`、`item-20-v1`，原報告收尾時兩個回覆 Item 都在 `waiting`。接收端預設路由在兩種情況都選 `mesh-no-reply → ledger`。
- **混版複驗的四列一般信。** 兩端開了 `LANES_WAKE_DECIDE=<本端成員>`，接收端寫出 `wake:peer-no-reply`，A、B 和混版主輪寫出 `mesh-no-reply`。兩條規則都把這四列送到 `ledger`。逐一在原寄件者的 `.lanes/state.json` 查找，A、B 各四個一般信號都沒有對應的 `outbound` 項目。與前述混版主輪一樣，回覆的 `refs` 沒有帶回原信的 `conversation`。

下列是既有混版主輪實收的四行 Core 請求與回應，順序對應第 1–4 列。每行保留原紀錄的正文標記、請求 JSON 和回應 JSON。

```text
base-L1-answer {"to": "atlas", "kind": "peer_call", "payload": {"text": "base-L1-answer", "logged": true, "msg_id": 82005, "reply_to_id": "mesh-42003", "no_reply": true, "thread": "pheme#t-2c0313", "hop": 2, "lane": "pheme.mail.1", "owner": "讀信線#1", "turn_id": "pheme.mail.1.r2"}, "dedupe": "msg:82005", "refs": {"btcc_msg_id": 82005, "thread": "pheme#t-2c0313"}, "no_reply": true} {"results": [{"to": "atlas", "seq": 4, "duplicate": false, "call_id": "4", "pulling": true, "recipient": {"state": "busy", "reported_s_ago": 0, "reporting": "live"}}]}
base-A1-answer {"to": "atlas", "kind": "peer_call", "payload": {"text": "base-A1-answer", "logged": true, "msg_id": 82006, "reply_to_id": "mesh-42004", "no_reply": true, "thread": "pheme#t-2c0313", "hop": 3, "lane": "pheme.mail.1", "owner": "讀信線#1", "turn_id": "pheme.mail.1.r3"}, "dedupe": "msg:82006", "refs": {"btcc_msg_id": 82006, "thread": "pheme#t-2c0313"}, "no_reply": true} {"results": [{"to": "atlas", "seq": 5, "duplicate": false, "call_id": "5", "pulling": true, "recipient": {"state": "busy", "reported_s_ago": 0, "reporting": "live"}}]}
base-R1-answer {"to": "pheme", "kind": "peer_call", "payload": {"text": "base-R1-answer", "logged": true, "msg_id": 82011, "reply_to_id": 42005, "no_reply": true, "thread": "atlas#t-d168ed", "hop": 2, "lane": "atlas.mail.1", "owner": "讀信線#1", "turn_id": "atlas.mail.1.r2"}, "dedupe": "msg:82011", "refs": {"btcc_msg_id": 82011, "thread": "atlas#t-d168ed"}, "no_reply": true} {"results": [{"to": "pheme", "seq": 8, "duplicate": false, "call_id": null, "pulling": true, "recipient": {"now": true, "why": null}}]}
base-B1-answer {"to": "pheme", "kind": "peer_call", "payload": {"text": "base-B1-answer", "logged": true, "msg_id": 82012, "reply_to_id": 42006, "no_reply": true, "thread": "atlas#t-d168ed", "hop": 3, "lane": "atlas.mail.1", "owner": "讀信線#1", "turn_id": "atlas.mail.1.r3"}, "dedupe": "msg:82012", "refs": {"btcc_msg_id": 82012, "thread": "atlas#t-d168ed"}, "no_reply": true} {"results": [{"to": "pheme", "seq": 9, "duplicate": false, "call_id": null, "pulling": true, "recipient": {"now": true, "why": null}}]}
```

下列是混版主輪四行、複驗四行的接收端路由紀錄，各按相同列序排列。舊採集器保留了每行自事件 ID 起的原文，複驗的 `mesh-81001` 另有含時間與 PID 的完整原行。

```text
mesh-82005 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
mesh-82006 (mesh from pheme) rule=mesh-no-reply → ledger — no session opened
item-19-v1 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
item-20-v1 (mesh from atlas) rule=mesh-no-reply → ledger — no session opened
mesh-81004 (mesh from pheme) rule=wake:peer-no-reply → ledger — no session opened
2026-11-29T15:28:48.566Z [info] pid=78 lanes: route mesh-81001 (mesh from pheme) rule=wake:peer-no-reply → ledger — no session opened
item-21-v1 (mesh from atlas) rule=wake:peer-no-reply → ledger — no session opened
item-10-v1 (mesh from atlas) rule=wake:peer-no-reply → ledger — no session opened
```

### 三種組合並排

**兩個不成立都能在 main ↔ main 和 v2 ↔ v2 各自重現。** 相同預設路由下，各組一般信回到原對話都是 0/4，Core mail 的回覆掛回原信都是 0/2。信箱這一步，三組都把原件寫在 Core `mail`、回覆寫在 BTCC `agent_messages`。信箱依回覆的數字引用在 BTCC 同表找父信，能讀到回覆正文，找不到 Core 的原件。

本次指定的 12 案均已執行。離線環境沿用 FastAPI 0.163.0，Core requirements 指定的 0.162.4 未能實跑。負責人需決定這兩項既有行為是否阻擋 chiron 切換，以及 Core mail 信箱驗收是否要求能從回覆讀回父信原文。

各格依序列出回覆落點、路由 rule、`Call.result` 寫入筆數。前四列的 `ledger` 均在原寄件者那一端。信箱兩列的 rule 屬於原信，回覆由 BTCC inject 收件。混版複驗輪的信箱案例從 mailbox MCP 寄件，沒有該輪 Core mail 原件可比較。

| 原件及回覆方向 | main ↔ main（A） | v2 ↔ v2（B） | 混版主輪（atlas main，pheme v2） | 混版複驗（atlas main，pheme v2，啟用 wake 決策） |
| --- | --- | --- | --- | --- |
| atlas 車道寄 → pheme 回 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `wake:peer-no-reply` · 0 |
| atlas 主線寄 → pheme 回 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `wake:peer-no-reply` · 0 |
| pheme 車道寄 → atlas 回 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `wake:peer-no-reply` · 0 |
| pheme 主線寄 → atlas 回 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `mesh-no-reply` · 0 | ledger · `wake:peer-no-reply` · 0 |
| Core mail → atlas 回 → mix-box | 已收，父列 NULL · `mesh-mail` · 0 | 已收，父列 NULL · `mesh-mail` · 0 | 已收，父列 NULL · `mesh-mail` · 0 | 該輪未測 Core mail |
| Core mail → pheme 回 → mix-box | 已收，父列 NULL · `mesh-mail` · 0 | 已收，父列 NULL · `mesh-mail` · 0 | 已收，父列 NULL · `mesh-mail` · 0 | 該輪未測 Core mail |
