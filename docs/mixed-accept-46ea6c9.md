# telegram-http 混版驗收：v2 走領、main 走拉

**回到原對話一項不成立。** 兩輪各跑兩個方向、兩種寄件位置。8 通 Call 的回覆全部回到原車道或原主線。8 封一般信的引用回覆全部進了 `ledger`。收件端接受了這 16 則回覆。單看 HTTP 200 或工具顯示的 `delivered` 會漏掉 8 次錯誤分流。

**Call 結果隔離成立。** 8 次一般信引用合計寫入 0 筆結果。同一對成員實際回覆的 8 通 Call，各寫入 1 筆，正文與唯一的回覆 Item 均吻合。

## 實際環境

| 元件 | 本機執行的版本及配置 |
| --- | --- |
| main 寄、收件端 | 測試成員 `atlas`，獨立 detached worktree `823571c`，telegram-http 1.59.23，含 `a59efa6`。Core 的 delivery 讀回 `pull`。報告分支開自已前進到 `9681676` 的 `origin/main`。 |
| v2 寄、收件端 | 測試成員 `pheme`，另一個 detached worktree `46ea6c9`。package 和 plugin manifest 為 1.59.21，啟動列從 CHANGELOG 讀為 1.59.23。以 worktree SHA 識別。Core 切換 `pull → take` 回 200，daemon 的 `take_ready=true`。 |
| Fleet Core、PostgreSQL | 從 `92ea8ef0b11b2d400a26aa9b59356dcad0aaa41f` 匯出 `app/` 並啟動。兩端共用一個 Core，`/healthz` 回 `0.42.5`、`db=true`、`repairs.status=ok`。PostgreSQL 17.11，僅用 `127.0.0.1:55433`。 |
| 程序與依賴 | 每端各跑該版真正的 `plugins/telegram-http/server.ts` 和配對的 `plugins/agent-inbox/server.ts`。Bun 1.4.2、Python 3.12.13、Uvicorn 0.54.0、asyncpg 0.32.0。離線環境的 FastAPI 是 0.163.0，Core requirements 指定 0.162.4。 |
| 信箱與測試身分 | 本機 BTCC `bfa8870` 的 comms 和 mesh mailbox HTTP 路由，獨立 PG 資料庫。測試身分只對本輪有效。main 的舊 mail client 由 loopback 轉送器在缺少身分標頭的 Core mail 請求補上 `atlas` 測試身分，請求本文及回應原樣轉送。 |

兩端都設 `GENESIS_LANES=1`、`ONSEN_SEND`、`ONSEN_PULL`、`ONSEN_OBSERVATION` 為本端成員，`MAIL_ONSEN=1`。只有 v2 選取 `ONSEN_TAKE=pheme`。Core 與 BTCC 各綁本件獨用的 127.0.0.1 埠。兩端各有自己的 HOME、workspace、state、MCP 連線和 repo 內的測試資料。tmux 的入口固定帶本件 socket 的 `-S`。

## 回覆送達哪個對話

下表是 2026-11-29 15:34–15:39 UTC、`LANES_WAKE_DECIDE` 未設定的一輪。原件號和回覆號是寄件時可供引用的訊息編號，Item 是 Core 的 `inbox.id`。車道由兩個先後的真實 run 各寄一封信、一通 Call，兩次沿用同一條車道。主線透過配對 inbox 的 MCP `send_to_agent` 寄件，車道用其 run 專屬的 MCP `reply_agent`。對端引用實收的原件號回覆。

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

main 的 `a59efa6` 會將數字型事件引用的 `mesh-` 前綴去掉。收件後查兩端 `state.json`，四個原信號都沒有出現在寄件端的 `outbound`。另做一次只靠引用找車道的對照：main 車道 `atlas.mail.1` 寄出的 82011 在 v2 是 Item 19，沒有 `call_rows`。v2 主線引用它，實送 82023，`reply_to_id="mesh-82011"`，沒有 `thread` 或 `refs.call`。Core 回 200、seq 14，main 的 `atlas.mail.1.r4` 讀到完整正文，結果寫入 0 筆。這次寄件端的 `outbound[82011]` 有原車道紀錄。

## Item 與 Call.result

在拋棄式 Onsen DB 對 `calls.result_text` 的更新設 AFTER trigger，記下已提交且新值非空、與舊值相異的 `call_id` 及正文。每次引用前後取差，再讀回 `calls.result_text`、`response_inbox_ids` 和 `call_rows`。同一對端的信和 Call 同時在場，先回信、再回 Call。以寄件方向分開時，v2 回一般信 2 次、main 回一般信 2 次，兩邊各寫 0 筆。兩邊各回真正的 Call 2 次，各寫 2 筆。

| 原件 | 原 Item 最後狀態 | 回覆 Item 最後狀態 | 原 Call 的資料庫結果及回覆連結 |
| --- | --- | --- | --- |
| main 的信 42003、42004 | 4、7 都是 `waiting / reassigned / main` | 9、10 都是 `completed`，legacy ACK | 原信無 Call。Core 為兩則回覆新建 Call 4、5，兩者 `result_text=NULL`，連結皆為 `[]`。 |
| main 的 Call 82003、82004 | 6、8 都是 `waiting / reassigned / main` | 11、12 都是 `completed`，legacy ACK | Call 2 = `base-L2-answer` → `[11]`，Call 3 = `base-A2-answer` → `[12]`，各寫 1 筆。兩筆 `calls.state` 均為 `queued`。 |
| v2 的信 42005、42006 | 14、17 都是 `completed`，legacy ACK | 19、20 都是 `waiting`，無 session | 原信及兩則回覆均無關聯 Call，寫入 0 筆。 |
| v2 的 Call 82009、82010 | 16、18 都是 `completed`，legacy ACK | 21 = `claimed / pheme.reflex.3`，22 = `claimed / main` | Call 7 = `base-R2-answer` → `[21]`，Call 8 = `base-B2-answer` → `[22]`，各寫 1 筆。兩筆 `calls.state` 均為 `completed`。 |

真正的 Call 回覆在兩方向的 `/send` 都帶原 Call 的 `refs.call` 及數字 `payload.reply_to_id`。v2 的一般 Core 引用則帶 `mesh-N`。表內的 Item 狀態讀於 15:39 UTC 收尾前。v2 的收信車道回覆後，測試用 run 結束，未結清的工作由 daemon 交回主線，歷史為 `created → claimed → in_session → reassigned`。因此領件狀態、結果寫入和回到寄件人的哪一段各有各的讀值。

以上路由與結果兩項，整輪兩支 telegram-http 的 `[error]` 均為 0 行，兩支 agent-inbox 也各為 0 行。
