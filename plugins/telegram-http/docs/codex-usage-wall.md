# Codex 與 agy 的用量上限交付路徑

## 部署順序

1. 備份程式與設定。停用舊版整機自動換帳（`CODEX_RUNNER_SWAP_TOOL` 設空字串），暫停接新工作，排空舊 runner 並停止服務。保留各成員的狀態日誌、工作目錄、對話與登入。無法確認已完成的工作須先核對。
2. **先更新 JCS keeper**。確認 Claude 心跳與原有 hook 正常。舊版 runner 的公開檔在 `$USAGE_WALL_DIR` 頂層。逐一核對 writer、agent、engine、tmux 與日誌中的 episode 後，把確認屬於舊 runner 的檔案隔離至掃描範圍外保存。只看檔名無法證明所有權。保留 Claude 檔、鎖、游標及 OFF。BTCC 舊鍵若仍有效，等它過期並核對排程狀態，接收端新鮮度為 600 秒。
3. **更新 codex-accounts**。runner 主機與輪詢器主機都先裝 `codex_quota.py`，再放同目錄的 `codex-swap.py`。輪詢器主機接著更新 `quota-poller.py`，依該庫 DEPLOY.md 重啟。舊 `auto` 已停用。額度站手動選單仍只改所選機器的個人登入。
4. **更新整份 telegram-http**，含共用讀取器、`turn.ts`、`locks.ts`、`runner-gate.py` 和其餘 runner 檔案。確認 Bun 能載入 flock，服務的 PATH 有 Python 3 與對應 CLI。各成員的 root、state dir、Codex home 各自獨立。同一主機的 runner 與 keeper 必須使用相同 `USAGE_WALL_DIR`。
5. 在每支停止中的 Codex runner 環境指定初始來源 `CODEX_RUNNER_AUTH_FROM="$HOME/.codex-accounts/<email>"`，在 `codex-runner/` 執行 `bun codex-runner.ts --setup`，不要加 `--force`。舊連結會轉成實體檔，既有獨立登入會保留。以檔案中繼資料確認私有的 `auth.json` 與 `auth.lock` 均為 0600、單一連結，沒有共用 inode。避免顯示檔案內容。agy 使用自己的登入與 `--conversation`，略過 Codex 設定。
6. 確認 `ONSEN_OWNER` 或 `CODEX_RUNNER_REPORT_CONVERSATION` 及既有 `CODEX_RUNNER_WALL_FORWARD`。重載共用讀取器的 daemon，逐支重啟。先驗證 claim、舊工作與快照，再移除空字串覆寫並逐支重啟以開啟自動換帳。用既有狀態、釘選、心跳及額度卡驗收。不要用切換、轉送或真實交易當探針。

## 回退

先關自動換帳，排空並停新版 runner。保存每支 runner 的實體登入、工作與日誌。釐清 `held`、`starting`、`forwarding`、待送通知及接續工作後，再評估相容版本。直接讓舊 runner 讀取這些工作可能重送原指令。不要重建整機登入連結。

保留可辨認 writer 的 keeper，直到過期或停用的 active 已補送解除，並核對頂層再無舊 runner 文件。新版 `runners/` 在舊版 `*.json` 掃描範圍外。若仍有頂層舊檔，依部署第 2 步核對隔離後，才能回退 keeper。禁止清空共用目錄。回退網站工具時維持自動換帳停用。

## 工作、登入與通知

- `<state dir>/state.json` 保存工作、attempt、episode、轉送和待發通知。執行過工具或證據不足時，Codex 用原 session 的 `resume`，agy 用原 conversation，僅送一則檢查進度與接續工作的短訊。僅明確未執行工具時可重送原指令。缺少對話或結果矛盾時保留 `held`，依轉送或主人設定通知核對。核對 Call、對話及業務憑據後決定後續工作。交易冪等由交易台負責。
- runner 持有程序鎖，每次啟動先記錄 attempt，驗證監督程序身分、connector、每個參與工作的 claim 與 Call，再落盤放行。既有程序僅接管觀察。無法確認程序歸屬時不傳訊號。磁碟寫入失敗時停止，修復後由原日誌重啟。
- 轉送前保存收件者、內容與固定鍵。若回執未知，只能以原鍵向原收件者重查或重送。禁止本機執行或另選收件者。已綁定接續的工作不轉送原文。若無法確認權限，繼續保留原紀錄。
- 自動換帳等這支 runner 空閒，鎖住工作與兩端登入並重驗版本，從本機帳號庫複製到專用 home。同目錄暫存後原子替換。身分只用 email，版本只用檔案中繼資料。帳號及模型的拒絕獨立記錄，最多連換兩次。缺乏可信重置時間的拒絕不會因等滿一分鐘而消失。
- 一般錯誤、矛盾事件和逾期結果都不能解除上限。登入、模型、設定、episode 和代次均需符合。預設每 60 秒由隔離的暫存對話試探。空佇列探測成功只暫時解除，之後再撞牆仍屬同一 episode。重開一次後再失準會設 `probe_blind`，不再依計時器重跑工作。
- 每個 episode 進入一次，實際成功確認解除後再通知一次。舊日誌優先沿用既有通知，缺資料時依舊狀態建立固定鍵補送。每次重送沿用收件人及鍵。未設定通知對象時保留本機狀態。
- runner 維護 `~/.claude/usage-wall/runners/runner-<agent>.json`，寫入與刪除均會核對所有權。心跳有效 180 秒，確認解除七天後只清一次。keeper 在 Claude 全機鎖外以獨立鎖及游標補送，總預算 25 秒。BTCC 用 `runner:<engine>:<agent>` 隔離同名 tmux。發送前記錄可能已生效的 active，OFF、檔案消失或過期均補送解除並保留重開及 blind 歷史。

## 工作站重測

在本機的 `plugins/telegram-http` 目錄執行。跨庫整合測試需要上述 codex-accounts 副本，會同時啟動兩個 runner 實例、假的 CLI 與實際的本機換帳工具，所有登入均為測試產生的假資料。省略 `CODEX_ACCOUNTS_TEST_REPO` 時只跑本庫的測試。

```bash
(
  set -eu
  T=$(mktemp -d /tmp/rel-XXXX)
  trap 'rm -r "$T"' EXIT
  A="$HOME/codex-dev/codex-accounts"
  J="$HOME/codex-dev/jcs-usage-wall/tools/harness"
  mkdir -p "$T/home"
  unset BTCC_URL FLEET_SECRET ONSEN_OWNER ONSEN_CREDENTIAL_FILE ONSEN_BASE AGENT_INBOX_SELF CODEX_HOME CODEX_RUNNER_ROOT USAGE_WALL_DIR
  BUN="$HOME/.bun-versions/1.3.11/bun"
  export PATH="${BUN%/*}:/usr/local/bin:/usr/bin:/bin" HOME="$T/home" GIT_ALLOW_PROTOCOL=file GIT_CONFIG_NOSYSTEM=1
  export CODEX_ACCOUNTS_TEST_REPO="$A" USAGE_WALL_RESTART_CMD=/bin/false
  TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null "$BUN" test --timeout 30000 ./runner-review.test.ts ./codex-runner ./usage-wall.test.ts ./usage-wall.daemon.test.ts ./keepwarm-local.test.ts ./system-alert.test.ts ./watch-verdict.test.ts ./lanes-wo141-wall.test.ts ./lanes-wo141-wall-daemon.test.ts ./lanes-wo175-wall.test.ts
  TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null "$BUN" test --timeout 30000
  export TMPDIR="$T" CRAB_LABS_PLUGINS_ENV=/dev/null PYTHONDONTWRITEBYTECODE=1
  (cd "$A" && python3 -B -m unittest discover -s tests -v && node --check quota-pwa/static/app.js)
  cd "$J"
  python3 -B tests/test_usage_wall.py
  python3 -B tests/test_usage_wall_tmux.py
  python3 -B -m unittest discover -s tests -p 'test_usage_wall*.py'
)
```

<details>
<summary>第一輪歷史對照（包含已被取代的共用登入及通知設計，部署請依上文）</summary>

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

## 完成後的對照與測試

以下行號對應 telegram-http `f1212372`、JCS `6d0b5c9`、codex-accounts `68104f0`。R、J、A、P 延用上表記號。W、G、T 分別是 `codex-runner/` 下的 `runner-wall.ts`、`group-probe.ts`、`codex-runner.test.ts`。K 是 JCS 的 `tools/harness/tests/test_usage_wall_runner.py`，Q 是 A 的 `tests/test_poller.py`。

| 列 | 結果 | 改後走法 | 回歸測試 |
|---|---|---|---|
| 1 偵測進入 | 已補 | R:747、2738，agy.ts:16，W:27–69。讀 CLI 失敗事件的類型、代碼、原因、429、重置時間。啟動失敗且尚無 session 時也檢查明確的 CLI 額度診斷。即使退出碼為零也能辨認，模型正常答案不參與分類。 | T:3047、3201、3323、3334、3351、3399 |
| 2 唯一來源 | 已補 | R:1855–1877，W:91–128。每位成員由自己的 runner 決定狀態並發布同格式心跳。usage-wall.ts:69、79、121、250 和 J:417、725、880 消費同一份結果。 | T:3047、3382，usage-wall.test.ts:97，K:48、64、96 |
| 3 試探 | 已補 | R:1525、1712、1878–1940、2127，G:18–94。保留真人與 Call 立即試，其他新項目距最近拒絕滿一分鐘可試。到點可直接試一件，定時預設 60 秒，即使空佇列也依引擎、模型、登入共用。 | T:2341、2501、2561、2576、2608、3234、3244、3274 |
| 4 換帳後 | 已補 | W:71、R:1890、1902、1932、1958、2133、2632。啟動 CLI 時先記錄登入檔中繼資料，等待時每秒檢查。重啟、手動切換、舊回合較晚被拒絕都會重新核對。換帳時不用等舊登入的查詢或試探結束。agy 只看自己的檔案。 | T:2442、3047、3073、3143、3160、3186、3201、3289 |
| 5 自動換帳 | Codex 已補，agy 不適用 | W:132–156、R:1917、2004，A/tools/codex-swap.py:135、300 和 A/tools/codex_quota.py:16、96。拒絕後先查本機備援，換帳後試探。全滿或無法確認就保留原規則，定時再次確認碰限時重查。agy 沒有這份登入或帳號庫。 | T:3095、3111、3143、3262、3432，Q:106–177 |
| 6 解除 | 已補 | R:1902、2033、2770。真回合須完成且引擎所用的登入、模型、上限事件與拒絕次數相符。空佇列的共用成功可暫時解除，保留誤判保護。 | T:2545、2561、3047、3084、3409 |
| 7 通知 | 已補 | R:2027–2080、usage-wall.ts:250。每次進入及各次解除各送一則，重送沿用同一收件人與去重鍵。J:880–975 依序轉交 BTCC，續用 F:1541–1566 的重開動態與 blind 呼叫。 | T:2589、3111、3129、3289、3409，K:74、87、110、120 |
| 8 Onsen 與釘選 | 已有，補 agy 覆蓋 | R:3361、telegram-bridge/agent.ts:131、142、211。兩個引擎都以 `usage_limit` blocker 進入同一釘選，重置時間經過也要等通過試探才移除。 | T:2442、3047，含真正的 pinLine 輸出 |
| 9 交付 | 已補 | R:1525、1712、1942、2004、2083、2110、2127。拆回合併的工作、附件與 claim。先嘗試本機恢復，再依 take 的轉送設定交付 Call 和 critical。warning、信件、排程、喚醒、真人訊息保留。system-alert.ts:56–67 會抑制牆內逐條 API 錯誤。 | T:2341、2376、2501、2561、3047、3095、3274 |
| 10 試探失準 | 已補 | G:18，R:1902、1958–1980、2145、2650。共用回覆須正常結束且答 OK。不確定就繼續等。未經真回合確認的成功在 30 分鐘內重遭拒絕，同工作重開一次，再失準進入 `probe_blind`，只認自己的成功。 | T:3084、3212、3364、3399、3409，K:87 |
| 11 重啟 | 已補 | R:766、1009、1060、1855、2004、2063、3309。舊檔升級、接管兩種 CLI、重查未完成的切換、取回原工作和通知。W:115 七天後移除已解除的公開檔。 | T:2501、2589、2628、3111、3143、3212、3303、3364、3382 |
| 12 額度站 | 已有，補共用查詢與驗證 | P:370、396、443 以同一組 RPC 讀 Codex 視窗，各帳號列一次並附現用機器。agy 依 `/usage` 的模型群組呈現。既有 PWA 介面可直接沿用。 | Q:69、85、106、178，A/tests/test_browser.py:20、test_site.py:53、185 |

</details>
