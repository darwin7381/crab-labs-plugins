# Codex 與 agy 的用量上限交付路徑

## 改動前的逐路核對

下表行號固定在 telegram-http `a31eb0e2`（含 `1026d755` 至 `a31eb0e2` 六次改動），R 代表 `codex-runner/codex-runner.ts`。J 是 Joey-Crablabs-Skills `b76edfa` 的 `tools/harness/usage_wall.py`。B 是工作站 `~/codex-dev/bt-control-center` 的 `2d640ab`，F 是其 `backend/app/routers/fleet.py`，S 是 `scheduler-worker/worker.py`。A 是 codex-accounts `87cfc6b`，P 是其 `tools/quota-poller.py`。本機 fleet 程式以 12 月 21 日 `~/.claude/tools` 的 .py 為準，只核對釘選檔名與程式，未開啟任何登入、釘選內容或執行中服務。

| 列 | Claude 的實作 | runner 原有實作 | 要補的部分 |
|---|---|---|---|
| 1 偵測 | J:394–428 主線 StopFailure 的 rate_limit、billing_error 進入，J:440–467,539–592 再從紀錄辨認 429、種類和重置時間。lanes-main.ts:1809–1845 把額度和一般失敗分開。 | R:678–684,738–752,2557–2564 只認 Codex 非零退出與 usage limit 字串。agy.ts:22–32 讀 result，R 刻意跳過 agy。 | 兩種引擎的失敗事件、結構化錯誤和重啟接管。不能把回答中的關鍵字當失敗。 |
| 2 唯一來源 | J:6–17,130–159 每個 tmux 一檔。usage-wall.ts:75–145 依 tmux／agent／transcript 找檔，180 秒、OFF、USAGE_WALL_READ、5 秒快取。server.ts:1488–1529,3386–3394,3467,4732,5119 接 system-alert、keep-warm 與監看，keepwarm-local.ts:273–274 採用新鮮結果。S:346–384,810 讀 F:1475–1486,1648–1662 的結果。 | R:533–538,994–1016,1827 只有 runner 的 state.json。 | 輸出相容狀態與心跳，避免 J:717–744 替已離線的 runner 更新或拿 Claude 探測。 |
| 3 試探 | J:700–744,761–788 每 60 秒每組模型與帳號一次，成功重驗模型、帳號及最新拒絕。usage-wall.ts:18–20、lanes-main.ts:404–441,865–883 真人直接進，其他新項目每分鐘可探一次，已拒絕者不重複。 | R:251,1503–1509,1686–1695,1837–1857,1975–2005 預設 30 分鐘或到點，真人和 Call 可先試，已有單工與重啟接管。 | 一分鐘、同機共用結果、無本機工作、其他種類的新項目與過時結果。 |
| 4 換登入 | J:226–268,775–784 依實際 TUI 帳號，每輪重查，釘選比 TUI 新時先等重啟。 | R:1829–1857,1879 跟隨 symlink 看 inode、mtime、size，最慢 30 秒，拒絕時才取樣。 | 記住啟動時身分，處理執行中切換，agy 不可誤看 Codex 登入。 |
| 5 自動換帳號 | 本機 fleet-executor.py:232–244,404 呼叫 fleet-account.py:166–193 與 fleet_pins.py:161–242,564–680。釘選有 hold、依序選可用備援或退回艦隊，預設 95%，讀數過期保留。S:877–918,936–946,1044–1068 與 F:1360–1404,1416 另處理人設的預排，B/backend/app/sched_switch.py:187–237,272 以現用帳號的週／Fable 或目標可用觸發。F:780–831 的 recommended 是建議。 | R:1860–1889 僅重排和轉送。A/tools/codex-swap.py:130–176,254–283 有手動切換與驗證，P:367–457 可按 email 查窗口。 | 依本次需求在實際碰限時只挑本機有餘額的 Codex 帳號，跨程序上鎖、重驗、去重、換後重試，滿額或未知要保留工作並說明。 |
| 6 解除 | J:387–421,587–592,767–788 真回合 ok_turn 或同組成功 probe_retry，錯誤不解除。lanes-main.ts:1003–1008,1798–1805 消費一次許可。 | R:1890–1898,2562–2564 指定試探完成就清，但任意 ev.error 也能清。 | 排除無結果、一般錯誤、舊帳號與過期試探。 |
| 7 通知 | usage-wall.ts:197–269 每個 episode 一次進入、每個 cleared_at 一次解除，lanes.ts:444–447 免重複。J:844–917 在變動及每五分鐘送狀態，F:1541–1566 只有重開發動態、blind 呼叫 epeius。lanes-main.ts:1406,1637–1642,2058,2152–2206 區分主線卡住、仍受限。 | R:1880,1892,1900–1929 有持久化的 owner／報告對話 idem_key，寫死 Codex，沒有 BTCC。 | 兩引擎訊息、全滿原因、BTCC 狀態與保護事件。 |
| 8 Onsen 與釘選 | screen-status.ts:685–691,742–743 產生 usage_limit blocker，telegram-bridge/agent.ts:58–70,120–131,144–171,247–249 編輯同一釘選。 | R:3133–3155 observation 有 blocker，既有 bridge 共用。 | agy 也要走此路，等待、重啟及解除狀態要一致。 |
| 9 交付 | system-alert.ts:56–67,263–265,420–422 不逐條轉送牆內 API 錯誤，登入提示例外。lanes-main.ts:418–441,1816–1845 保留被拒項目，區分 usage_limit_probe。 | R:1860–1874,1931–1972,2121–2135 退回各自附件、保留 claim，WALL_FORWARD 轉 Call 與 critical，warning 留下。 | 先給換帳機會，真人、Mail、排程、警報、wake、take 與 pull 都要核對，保留原轉送去重。 |
| 10 誤判保護 | J:360–384,728–760,771–778 探通後 30 分鐘內沒真回合又拒絕算同次，重開一次，再次失準設 probe_blind，只認自己的成功。J:614–623,884–885 附留置量。 | R:1890–1898,2557–2564 沒有未確認、重開和 blind 紀錄。 | 對短命 CLI 做同等保護，保存重開與留置數。 |
| 11 重啟 | J:130–159,717–744 鎖、原子替換、清除七日後修剪。lanes-main.ts:1914–1919 跨代保存。 | R:994–1016,1042–1059,3096–3129 採回 running、重排 starting，重送未確認通知。 | 舊檔升級，保護狀態、進行中的換帳和試探都要跨重啟。 |
| 12 額度站 | P:826–905 每帳號推送，F:780–831 分開現用和推薦。 | P:419–457,507–541 依 email 去重，優先現用帳號，再用庫存，列使用機器。A/quota-pwa/server.py:745–765、static/app.js:2247–2268 取最新分配。P:460–482 另讀 agy /usage 群組。 | 驗證自動換帳後同一套額度與機器列表，排除無效讀數。 |

Claude 的 model 切換事實檔（J:495–518,595–608）、TUI 用量選單、每成員 fleet-pin 及上述 BTCC 釘選預排不適用於每次另開 CLI 的 runner。Codex 只有一份整機登入，這次授權的自動切換條件是已碰限。agy 使用自己的 CLI 登入，沒有 Codex 帳號庫、切換工具或每帳號的 Codex 額度視窗。不可替 agy 換掉整機 Codex 登入。
