| Onsen 出版審查項目 | 判定 | 嚴重度 | 檔案與行（候選版） | 重現結果 |
|---|---|---|---|---|
| 1　重畫時按選單 | 修好 | 只是觀察 | [server.ts:2066](../plugins/telegram-http/server.ts#L2066)、[duty-officer.ts:1811](../plugins/telegram-http/duty-officer.ts#L1811) | 兩版的啟動選單均回 202、取消一次、送零鍵，值班員也拒按已變動的問題。 |
| 2　歷史查詢與版號 | 修好 | 只是觀察 | [onsen-client.ts:1599](../plugins/telegram-http/onsen-client.ts#L1599)、[plugin.json:4](../plugins/telegram-http/.claude-plugin/plugin.json#L4) | 錯填 `query` 會提示用 `q`，兩版均未發出查詢，套件、manifest 及變更紀錄都保留 1.59.17。 |
| 3　結果重送與 4xx 日誌 | 換了一種壞法 | 要改才能切第一隻走領的成員 | [onsen-client.ts:520](../plugins/telegram-http/onsen-client.ts#L520)、[onsen-client.ts:821](../plugins/telegram-http/onsen-client.ts#L821) | 走拉的 FIFO 已恢復，走領遇 403 會保留結果，但第一行錯誤落盤後若立即被殺，同筆會再記一行。 |
| 4　呼叫的回覆引用 | 換了一種壞法 | 要改才能出版 | [fleet-mail.ts:335](../plugins/telegram-http/fleet-mail.ts#L335)、[lanes.ts:5887](../plugins/telegram-http/lanes.ts#L5887) | 未知的 `item-example` 已拒收，走拉時兩筆 did 合寫卻從拒送變成寄出，舊工具的單筆 did 也改了 `no_reply`。 |
| 5　換版確認主 TUI | 換了一種壞法 | 要改才能切第一隻走領的成員 | [server.ts:5808](../plugins/telegram-http/server.ts#L5808)、[onsen-status.ts:963](../plugins/telegram-http/onsen-status.ts#L963)、[SETUP.md:613](../plugins/telegram-http/SETUP.md#L613) | 走拉的計數已恢復，走領時主線登記缺席、同工作區另一個 TUI 有串流，就可得到 `main_stream=true`。 |
| 6　Telegram 編輯通知 | 修好（依裁示接受） | 只是觀察 | [onsen-edit.ts:37](../plugins/telegram-http/onsen-edit.ts#L37) | 缺原時間時，候選版顯示「改了那一則」，保留可辨認的 Telegram 訊息編號。 |
| 7　出版標記 | 修好 | 只是觀察 | [pre-push:12](../tools/pre-push#L12)、[canaries.txt:56](../tools/canaries.txt#L56) | 本機模擬 ref，main 377/377、候選版 379/379，兩次 hook 都回 0。 |
| 8　分身交回後主線被 cut | 修好 | 只是觀察 | [onsen-items.ts:40](../plugins/telegram-http/onsen-items.ts#L40)、[onsen-items.ts:108](../plugins/telegram-http/onsen-items.ts#L108) | 真 daemon 將分身關閉、主線綁定後重啟，再領仍交主線，沒有建立第二個分身接手。 |
| 9　缺排程回執與續租 | 換了一種壞法 | 要改才能切第一隻走領的成員 | [onsen-claims.ts:104](../plugins/telegram-http/onsen-claims.ts#L104)、[onsen-claims.ts:269](../plugins/telegram-http/onsen-claims.ts#L269)、[onsen-client.ts:656](../plugins/telegram-http/onsen-client.ts#L656) | 真缺回執時已能結案且不再續租，舊 claim 有實際回執仍待送時，新 claim 卻可搶先寫入「沒有回執」。 |
| 10　同行 Call 有結果才結案 | 換了一種壞法 | 要改才能切第一隻走領的成員 | [lanes.ts:7313](../plugins/telegram-http/lanes.ts#L7313)、[onsen-client.ts:119](../plugins/telegram-http/onsen-client.ts#L119)、[onsen-client.ts:658](../plugins/telegram-http/onsen-client.ts#L658) | 同一 claim 已會等 PUT 200，租約到期再領後，第二個 claim 卻能在所有結果 PUT 都回 503 時送出 `completed`。 |
| 11　延後交回時 GET 404 | 修好 | 只是觀察 | [lanes-main.ts:583](../plugins/telegram-http/lanes-main.ts#L583)、[onsen-claims.ts:251](../plugins/telegram-http/onsen-claims.ts#L251) | 主線先領再查 Call，404 後在 Core 結案，「Call 已不在」留在 completed 事件的 note，頂層 reason 為 null。 |
| 12　重畫中的按鍵跨重啟 | 移出這一版 | 只是觀察 | [server.ts:1998](../plugins/telegram-http/server.ts#L1998)、[duty-officer.ts:1069](../plugins/telegram-http/duty-officer.ts#L1069) | 撤回後，重畫中的舊按鍵會取消，值班員啟動清掉舊 Action，恢復同一畫面仍送零鍵。 |
| 13　列舉失敗與讀取畫面的區別 | 修好（恢復原行為） | 只是觀察 | [startup-picker.ts:278](../plugins/telegram-http/startup-picker.ts#L278)、[duty-officer.ts:979](../plugins/telegram-http/duty-officer.ts#L979) | 插入一次列舉例外後，兩版 watchdog 都觀察到原選單、空、空，值班員也沒有補按。 |
| 14　實錄的模型選單換確認畫面 | 修好（恢復原行為） | 只是觀察 | [server.ts:2095](../plugins/telegram-http/server.ts#L2095)、[startup-picker.ts:154](../plugins/telegram-http/startup-picker.ts#L154) | 私人 tmux 實錄重播在兩版都換了選單鍵，原模型 Action 各取消一次，此後 8.5 秒內也都沒有再開確認 Action。 |
| 15　值班員按鍵的輪詢時限 | 移出這一版 | 只是觀察 | [duty-officer.ts:1321](../plugins/telegram-http/duty-officer.ts#L1321)、[onsen-claims.ts:173](../plugins/telegram-http/onsen-claims.ts#L173) | 同一張選單一直不動，兩版均送四鍵、約 30.4 秒才返回，依決定留給選單分支。 |
| 16　漫遊無目的地的指令被 cut | 修好 | 只是觀察 | [server.ts:5185](../plugins/telegram-http/server.ts#L5185)、[onsen-take-daemon.test.ts:1309](../plugins/telegram-http/onsen-take-daemon.test.ts#L1309) | 首次 take 回應被扣住時殺 daemon，推進 50 秒再開，原來那筆無目的地的 `/roam_status` 能重領並完成。 |
| 17　Telegram 單幀重畫 | 移出這一版 | 只是觀察 | [startup-picker.ts:198](../plugins/telegram-http/startup-picker.ts#L198)、[startup-picker.ts:380](../plugins/telegram-http/startup-picker.ts#L380) | 兩版都在 Enter 後第 3 次擷取看到 rendering 就回 ok，依決定留給選單分支。 |
| 18　PUT 404 拒收檔與錯誤的順序 | 修好 | 只是觀察 | [onsen-client.ts:535](../plugins/telegram-http/onsen-client.ts#L535)、[onsen-client.ts:1176](../plugins/telegram-http/onsen-client.ts#L1176) | 拒收檔 append 完立刻 SIGKILL，重開同步兩次，合計 1 次 PUT、1 列拒收、1 行錯誤、待送 0。 |
| 19　未使用的選單函式 | 修好 | 只是觀察 | [startup-picker.ts:109](../plugins/telegram-http/startup-picker.ts#L109) | `paneHasPickerCursor` 在 main 有一處定義，候選版有零處。 |
| 20　啟動時的舊重開要求 | 修好 | 只是觀察 | [lanes-main.ts:274](../plugins/telegram-http/lanes-main.ts#L274)、[onsen-take-daemon.test.ts:208](../plugins/telegram-http/onsen-take-daemon.test.ts#L208) | 沒有主線串流時重啟，舊的用量探測重試被清掉，經主線 tick 後重開 TUI 的呼叫仍為 0。 |
| 21　主線查 Call 持續 503 | 新發現 | 要改才能切第一隻走領的成員 | [onsen-client.ts:885](../plugins/telegram-http/onsen-client.ts#L885)、[lanes-main.ts:591](../plugins/telegram-http/lanes-main.ts#L591) | 主線把查詢失敗報成 `not_taken`，三次後 parked，另一列完成後第四次讓原 Item 永久取消。 |
| 22　走拉的 MCP 工具說明 | 新發現 | 要改才能出版 | [lanes.ts:6490](../plugins/telegram-http/lanes.ts#L6490)、[lanes.ts:6921](../plugins/telegram-http/lanes.ts#L6921)、[lanes.ts:8280](../plugins/telegram-http/lanes.ts#L8280) | 分身照新說明向本回合呼叫者送明示 `line=call`、省略理由與引用，走拉實際拒送，主線也會看到走領才有的交回說明。 |
| 23　走拉的 mail、feed、relay 身分 | 新發現 | 要改才能出版 | [server.ts:364](../plugins/telegram-http/server.ts#L364)、[server.ts:378](../plugins/telegram-http/server.ts#L378) | 設定具名 Onsen 身分後，走拉的 Core 信件、貼文及同 base 的 relay 已改用該身分，main 在相同路徑使用成員原有身分。 |
| 24　走拉的收件日誌入口 | 新發現 | 要改才能出版 | [server.ts:4445](../plugins/telegram-http/server.ts#L4445)、[lanes.ts:9187](../plugins/telegram-http/lanes.ts#L9187) | 名單未開的 agent-inbox 收到本機授權的 `POST /lanes/inbound-log`，main 回 404，候選版回 200 並進入通訊日誌處理。 |
| 25　橋接器的明示成員對照 | 新發現 | 要改才能出版 | [agents.ts:135](../plugins/telegram-http/telegram-bridge/agents.ts#L135)、[agents.ts:161](../plugins/telegram-http/telegram-bridge/agents.ts#L161) | 同一目錄若也由另一名稱的漫遊 service 宣告，全員走拉時 main 保留明示成員，候選版從橋接清單移除它。 |
| 26　走拉遇一般 HTTP 409 | 新發現 | 要改才能出版 | [onsen-inbox.ts:261](../plugins/telegram-http/onsen-inbox.ts#L261)、[onsen-inbox.ts:328](../plugins/telegram-http/onsen-inbox.ts#L328) | 已列入本機名單、Core 仍走拉時，注入一般 conflict，main 暫停 60 秒，候選版記拉取錯誤並依退避重試。 |
| 27　切回走拉後的保溫紀錄 | 新發現 | 要改才能出版 | [keepwarm-local.ts:57](../plugins/telegram-http/keepwarm-local.ts#L57)、[keepwarm-local.ts:74](../plugins/telegram-http/keepwarm-local.ts#L74) | 同一份留有走領保溫標記的 transcript，第 51 分鐘 main 決定發出保溫，候選版認為缺近期實際工作而略過。 |
| 28　走拉的主線 hook 封包 | 新發現 | 要改才能出版 | [main-hook.py:131](../plugins/telegram-http/lanes-hooks/main-hook.py#L131)、[lanes-main.ts:1154](../plugins/telegram-http/lanes-main.ts#L1154) | 走拉遇到任務通知時，本機 hook 上報的來源改成 task-notification 並新增 channel_dids，所測回合仍綁到相同的 did。 |
| 29　背景分身計數 | 新觀察 | 只是觀察 | [onsen-status.ts:1380](../plugins/telegram-http/onsen-status.ts#L1380)、[onsen-status.ts:347](../plugins/telegram-http/onsen-status.ts#L347) | 缺 subagents 目錄時，內部計數由 null 變 0，送出的狀態在同一組輸入下相同。 |

| txmonster01-trx40-btoffice 逐檔全套 | 檔數 | 通過 | 失敗 | 跳過 | 說明 |
|---|---:|---:|---:|---:|---|
| main `1310d50`，原檔首次有效執行 | 253 | 1,946 | 63 | 11 | 24 檔非零退出 |
| 候選 `de13c4b`，原檔首次有效執行 | 258 | 2,238 | 68 | 11 | 25 檔非零退出 |
| main，逐檔複驗後 | 253 | 2,098 | 2 | 11 | 兩項共同失敗見下文 |
| 候選，逐檔複驗後 | 258 | 2,394 | 2 | 11 | 兩項與 main 相同，健康測試整檔重跑 136/136 |

**不能出版。** 上次 20 項中，12 項修好或依裁示接受，5 項換了一種壞法，3 項移出。第 21–29 項是這次新增的發現與觀察。基準是 `origin/main` 的 `1310d50`（1.59.17），候選是 `origin/chiron/v2-rel` 的 `de13c4b`。已核對 `f6deb6e..6efa903` 的 18 個第一父系提交及最後一次合併，兩個指定版本相差 81 檔。第 6 項照裁示接受，第 12、15、17 項移出，不列為出版障礙。

## 會改到走拉成員的行為

**送出呼叫。** 用真路由將同一位同行的兩個 Call 交給主線，在日誌取得兩個可回查的 did，再呼叫 `send_to_agent`。下表的次數取自實際工具處理器交給遞送函式的邊界。測試收件人全在本機。

| 輸入 | main | 候選 |
|---|---|---|
| 明示 call，`reply_to=item-example`，省略 because | 工具錯誤，0 次 | 工具錯誤，0 次 |
| 明示 call，兩個有效 did 以逗號合寫，省略 because | 工具錯誤，0 次 | 1 次，引用 Call 428，`no_reply=true` |
| 舊 session 的無 line 工具，單一有效 did | 1 次，`no_reply=false` | 1 次，`no_reply=true` |

第 4 項的差別出在 `sendCall` 先採用 Call 查找結果，再決定是否需要 because 和收件人是否要回覆。另以真分身的 `reply_agent` 試第 22 項，兩版實作都要求明示 `line=call` 時附理由或引用，均送出 0 次。只有候選版的說明承諾可自動連回呼叫者。主線的 `lane_close`、`commitment_done` 說明也一起改了。

**使用哪個身分、哪些路徑能用。** 用兩個不同的本機服務和兩個合成身分，分別跑未設、已設具名身分，Onsen／舊版 mail 與 feed，以及未設 BTCC base 的組合，兩版各 5 例。具名時兩版的 inbox pull 都用具名身分，舊 BTCC mail 都用原身分。切到 Onsen mail、Core feed 或 Core base 下的 relay，main 仍用原身分，候選改用具名身分。未設具名身分的兩組相同。這會改變遠端依哪個成員判斷權限。全部五組另對本機的 inbound-log 送相同請求，main 均為 404，候選均為 200。其餘服務是否實際使用這個舊版不存在的入口，未查部署資料。

**收件、重送與排程回報。** 正常拉取、落盤後重播、相同 seq 去重、遞送成功才 ack、暫時無法遞送後再試，兩版的 inbox 檔分別 20/20 與 21/21。排程的本機 BTCC 替身收到走拉的開工 ack 一次，走領時零次。舊格式的結果在兩版分別做兩次同步，PUT 回 200、202 均只送一次並結清，403、404 均只送一次且各有一筆拒收，四種情況都沒加 HTTP 冪等鍵。另將 Core 回應設成 `409/version_conflict`，本機名單未啟用時兩版均報錯，已列名時才出現第 26 項差異。這是注入的錯誤回應，線上的走拉端點是否會產生該回應不確定。Core 確實回 `take_member` 則屬已切走領的情況。

**橋接、通知與保溫。** 第 25 項用一個本機 systemd 漫遊 service 和手填的橋接對照重現。service 的身分是 `space-roamers`，明示名單只包含指向同一目錄的舊名。main 的待橋接清單有 1 名，候選為 0 名。這個篩選發生在取 `/healthz` 判斷走領之前，既有機器是否使用這種對照不確定。一般訊息、未讀信提醒、信箱查詢失敗時暫停提醒及用量牆通知，既有測試未見新的遞送差異。兩版的本機保溫檔分別 23/23、26/26。第 27 項只在同一段歷史帶有 `via="lanes" kind="keepwarm"` 時重現。若這是當天唯一一筆活動，51 分鐘後 main 決定發保溫，候選版決定讓快取冷卻。部署時從未走領的乾淨 transcript 沒有這筆標記。第 6 項字句是已獲接受的例外。

**健康、歷史查詢與 Stop。** 用實際 MCP 完成 initialize、initialized 和 tools/list，但不開通知 GET。未設走領名單，或已列名但 Core 仍選 pull，兩版均回 `active_sessions=1`、`sessions_with_open_sse=0` 且均未出現 `main_stream`。錯填 `chat_history({query:"needle"})` 均回工具錯誤、查詢 0 次。兩版的 `lanes-main-heldstop` 各 7/7，涵蓋擋 Stop 後 idle 6 秒維持綁定、下一個工具事件後恢復 4 秒、長時間連續 idle、以及新鮮的中斷畫面。針對第 28 項重播含舊 did 的 task notification，兩版均上報同一個 did，候選另送 `source=task-notification` 和空的 `channel_dids`，daemon 在走拉仍取原 did。第 29 項在已存在的 transcript 目錄下查不到 subagents 子目錄，兩版的 registry 分別回 null、0。讓 registry 在主線 final Stop 後 4 秒仍顯示 busy，兩版算出的公開狀態都是 idle、registry_stale=busy、background_agents=true。

## 走領後的結果、重領與主線身分

**同一筆工作可以有兩個 claim。** 第 9、10 項先以 claim A 綁入回合，寫入可識別的真回執，讓 PUT 回 503，再讓回合正常結束。此時 Core 替身仍是 claimed，本機 `held_item_ids` 已空，符合「不續租不擁有的 claim」。推進 46 秒後，讓同一個 Item 由 B 重領。兩次執行都使用實際的 ItemReceiver、Claims 和 OnsenClient。

- 同行 Call 在 B 沒有再寫回執。記錄依序是 A 的 in_session、實際回執 PUT 503、B 的 in_session、實際回執 PUT 503、B 的 completed。此刻結果仍是 null。本機真 Core 也在 B 結案時回傳空結果，等 A 恢復 PUT 200 才讀得到回執。
- 排程在 B 沒有再次呼叫 receipt。讓實際回執先遇到 503，再讓下一個 PUT 成功，第一份被收下的是 B 的「排程 run 823 正常結束，沒有回執。」B 隨即 completed。實際回執與補寫文字在本地分屬不同 claim。另用同一組連接器元件、實際 Core 與 PostgreSQL 重跑這個競爭。依序得到真回執 503、真回執 503、「沒有回執」200、原真回執 200。最後 GET 仍是「沒有回執」。Core 對既有結果保留第一份，實作在該版 `app/onsen_calls.py:526`。
- 舊問題的單一 claim 路徑已通過。主線與分身真正缺回執時均如實補寫，開立回執的 MCP 與 CLI 路徑亦通過。同行 Call 有回執且遇 202 時，daemon 等該 claim 的 PUT 200 才完成。舊狀態檔缺回執的案例跨重啟連送兩次 observation，均未延長舊約，Core 可在到期後重派。

**查不出 Call 會消耗實際工作的失敗次數。** 主線準備接回工作時只有直接 404 或已知終態能直接結案，這次補上了第 11 項。第 21 項是另一條分支。在 GET 回 503 時，daemon 每次都立即送 `not_taken`。在本機 daemon 與 HTTP 替身，三次後 Item 為 waiting/parked，另一列完成釋放它後，第四次轉 cancelled/gave_up，主線收到原文 0 次。另把相同回報交給本機 Fleet Core 0.42.4 與 PostgreSQL，Item 同樣永久取消，對應 Call 顯示 failed。最後把真 daemon 直接接到這個 Core，讓同一連接器先持有無關列，只對目標 Call 的 GET 注入 503。20.45 秒內共 4 次 GET 503、4 個 not_taken、0 次主線遞送，最後讀回 cancelled/gave_up。Core 的失敗上限與釋放規則見該版 `app/onsen_items.py:317` 及 `app/onsen_items.py:531`。

**主線換版驗證。** 第 5 項分兩步重現。先以預期的主線 A 登入、記下 UUID、關閉其串流並重啟 daemon。移走 A 的 registry 檔，在同一工作目錄登記另一個仍存活、有自己 PID、啟動時間和 UUID 的互動 TUI B，只開 B 的通知 GET。預期主線檔仍是 A，`/healthz` 已回 `active_sessions=1, main_stream=true`。測試用本機程序代表兩個 TUI，並注入已知的 socket 對端 PID。registry 找不到指定 UUID 時會選同工作區其他候選，健康檢查接著只比這個候選的 PID。此處實證的是換版程序會誤放行，未觀察到一則真的工作被送給 B。另跑漫遊成員同目錄雙 TUI、同 PID 換 UUID、舊回覆晚到、cut 後原 UUID 換 PID 回來等既有 daemon 案例，均交回預期對話。這些路徑與主線換版的身分檢查分開驗證。

**主線交回與錯誤日誌。** 第 8 項經過實際 `lane_close`、主線綁定與重啟。另由真 Core 查到 `in_session(adam.reflex.1) → reassigned(main) → in_session(main) → cut(main) → in_session(main)`，cut 時頂層 note 已清空，目標仍是 main。走領對直接結果 PUT 的 202、204、206、303、307、403、429、503 和斷線都會重試，直接 404 才放棄。拒絕後重試的本文和冪等鍵相同，單獨 GET 404 不會讓傳送器丟掉已有的結果。第 18 項用真 SIGKILL 卡在 404 拒收檔寫完的位置，恢復後結果如首表。第 3 項另把 SIGKILL 放在 403 的第一行錯誤剛寫完、refused 標記還沒保存的位置。重啟同步兩次，共三次 PUT、兩行相同錯誤、零列拒收，該結果仍待送。一般重啟與交錯處理其他 Item 不會重複這行日誌。

## 選單與上版重現

`9749512` 撤回 `d79eb28`。與本次 main 相比，值班員的實作相同，啟動選單實作的差異只剩刪掉第 19 項的未使用函式。實際測到的行為如下。

- 私人 tmux 的啟動選單被重畫時，在 Onsen 按原 Action，兩版都取消一次、沒有送鍵。值班員的權限問題改字後按第二項也均拒按。同目錄重新建立值班員並啟動，舊 Action 回 gone。舊版審查所用「重畫時先登記 deferred、重啟再按」的中間狀態已無法由這個選單產生。
- 將 repo 內 19 張純文字實錄全部交給兩版辨識器，19 張結果相同，其中 8 張有選單鍵。另將 `cc-05-model.plain` 與 `yes-no-confirm-1.txt` 餵給 watcher，並在真 tmux 及 HTTP daemon 重播。兩張實錄的鍵不同，兩版都取消原模型 Action 一次。保持確認畫面，再觀察 8.5 秒，兩版都沒有新增確認 Action，這也與 main 相同。值班員與啟動選單各注入一次列舉例外，沒有出現先前新增的補按或卡住舊 Action。
- 值班員看著同一張選單，兩版都送 Down、Enter 兩次。實際時間 main 30.410 秒、候選 30.411 秒。另把值班員控制與無關訊息放在同一頁，候選的 ItemPeek 在 30.422 秒後才處理下一列，前一列共送四鍵，Core 替身只收到 not_taken。另一組讓第一個 tmux 擷取子程序真的逾時，兩版都在 8.028 秒回空，第二個健康 pane 分別到 8.030、8.031 秒才被觀察。Telegram 啟動選單在使用者點選時遇到第一張重畫就回「選單已經不在了」，送 Enter 後讀到單張 rendering 就回 ok。第 15、17 項依裁示移出本版。

## 本輪提交覆蓋

- `9749512` 撤回按鍵保留邏輯。`9d91fd9`、`33e8710`、`5e1e131` 分別由拉取排程結果、主線／分身回覆引用、走拉與走領健康探針覆驗。
- `ee9503d`、`de335f7`、`0c86017`、`18757c2` 分別由交回主線再 cut、無目的地重領、舊重開日誌與未用函式、404 拒收時殺程序覆驗。
- `3fc39cc`、`8a83501`、`20bc119` 改動的結果保存、同行回執、延後查 Call，由第 9–11、21 項覆驗。`f10c0f8`、`f248443`、`59ea6f4`、`0ce78ca`、`6efa903` 對應的舊資料租約、收到同行答案不結掉呼叫者的 Call、主線 MCP／shell 回執及等主線登記的 daemon 案例均通過。
- `3c1b7ac`、`d7d6760` 由完整出版標記核對。合併提交 `de13c4b` 再與 `1310d50` 的原始分支執行同一套逐檔程序，包含 1.59.17 的 StopHeld。

## 在這個環境跑過的

以 Bun 1.4.2 和同一套離線鎖檔相依執行。對每一版列出 `plugins/telegram-http` 下所有受 Git 管理的 `*.test.ts`，含 codex-runner、claude-code-host 及 telegram-bridge 子目錄，每檔使用獨立程序執行 `bun --no-env-file --no-install test ./<檔名>`。所有 HTTP 測試限 127.0.0.1。初次啟動的 511 個程序都在預載入階段因暫存目錄的 /proc 別名無法建立子目錄而中止，沒有進入測試。換成 repo 內的實體路徑後，重新執行全部 511 檔。第二張表的首跑數含 Bun 對 beforeAll／載入例外計的失敗，不把未進入的案例當成通過。逐檔複驗每版每檔只計一次，自編重現另算。

- **首跑多出的 5 個失敗已逐案比對。** 候選新增的 `bench-cred.daemon` 有 5 例，分別是具名／未具名的 Onsen mail 與 feed、具名／未具名的 BTCC mail 與舊 feed，以及具名但沒有 BTCC base。5 例都在建立同一受限檔名時中止。改用中性名稱的合成 fixture 後候選 5/5，另將同組請求對 main 實跑，第 23、24 項記的是實際差異。候選另有 1 個新增的主線健康案例首跑失敗，main 則有 1 個舊回覆引用 daemon 檔在初始化時失敗，故淨差仍是 5。後者改用中性 fixture 後 2/2。候選的「其他 PID、主線較晚開 GET」單例獨跑三次均通過。再將同一個原檔完整獨跑，136/136 通過。首跑偶發失敗的原因不確定。第 5 項另有一組會穩定誤報的輸入。
- **兩版共同的失敗。** `onsen-observation.test.ts:95` 都預期 200 毫秒內只有一次 PUT，實得兩次。兩版都以小於等於一個 heartbeat 判定新鮮，計時器落在邊界會再送。兩版原檔重跑仍各 9 過、1 敗。`onsen-step3-daemon.test.ts:149` 的 fixture 用 macOS 的日期字串製造 PID 重用，在 Linux 與 /proc 的啟動 ticks 無法比較，中性 fixture 下兩版均為 1 過、1 敗。另改成 Linux 可比較的啟動值，兩版各 2/2，這組不替換總表的共同失敗。
- **環境差異。** 受限檔名以外，`channel-bot-control-wo215` 在 repo 外建固定暫存目錄，`onsen-step2` 及 `screen-status-daemon` 遇到 Unix socket 路徑限制。把合成目錄放在 repo 內短路徑後，兩版分別各 1/1、12/12、3/3。`onsen-status-wo165` 的兩個檔案可能同時戳，對照 fixture 明示第二個檔案較新後，兩版各 6/6。兩版其餘因受限檔名失敗的測試均在隔離副本複驗，原斷言照跑。另有主線健康單例的結果與第一次整檔不同，已按完整重跑列數。兩個版本均有 11 個明示跳過。
- **額外重現。** 手寫對照使用真工具處理器、真 daemon、私人 tmux、既有實錄與本機 HTTP 替身。手寫案例中有些特意斷言缺陷能重現，未加進全套通過數。main 28/28、候選 35/35，其中包含兩版各 5 組 agent-inbox 路徑對照。另計的 3 組實際 HTTP／資料庫案例均通過。
- **本機 Core。** 本機既有的 Fleet Core `88f54b1`（0.42.4）配 127.0.0.1:55433，7 個契約情境涵蓋失敗計數、交回再 cut、completed 事件 note、先存結果才結案、兩次寫入保留第一份、空的續租清單與過期、第二個 claim 無結果結案。再跑 3 個走實際 HTTP 與資料庫的情境，第 21 項用真 daemon，第 9、10 項用連接器的 ItemReceiver、Claims 與 OnsenClient，只注入指定的失敗，並提前到期本次建立的租約。只使用本次建立的 `codex_call_1412` 前綴拋棄式資料庫，結束後已刪除。兩邊的 `tools/pre-push` 都以本機 ref 輸入執行，全程沒有推送。

## 在這個環境跑不了的

- 原始 fixture 會開啟受限檔名，測試在該步被攔截。複驗使用中性檔名與合成身分，涵蓋後續斷言。第二張表保留兩種結果。
- 每版 11 個 skip 包含 macOS launchd/lsof 1 個、實驗室 clock shim 2 個、Chiron 的狀態檢查腳本 1 個，以及標註畫面、歷史例外、regions 與 JCS 資料 7 個。這台沒有相應平台或資料。第 14 項使用的是 repo 內可讀的實錄。
- Core 的快取相依是 FastAPI 0.162.0，指定的 0.162.4 未在本機快取。真人 Claude、真 Telegram、正式服務和共用測試台均未連線，無法量得正式機的設定分布與發生率。

## 要負責人定的問題

1. 已寫入錯誤「沒有回執」的 Call，及已成為 `gave_up` 的 Item，要由哪個維運入口補正或重新交付？現有 Core 會保留第一份結果。
2. 第一隻走領成員換版時，誰提供權威的主線 UUID／程序身分，供執行換版的人核對？測到同工作區的另一個 TUI 就足以讓目前的健康訊號亮起。
3. 部署前由誰核對現有具名身分與漫遊橋接對照的使用情況？這決定修正後還要覆驗哪些實際設定。按已定的走拉相容規則，第 4、22–28 項仍須在出版前處理。

不能出版
