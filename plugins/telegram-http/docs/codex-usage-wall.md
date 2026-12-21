# Codex 與 agy 的用量上限交付路徑

## 部署前的四項檢查

1. 先關自動換帳，暫停網站整機切換和 runner 收件，備份程式、服務設定、工作日誌和歷史。對照每個 Call 的 claim、工作編號、合併關係、啟動時間、工具事件和 CLI 鎖。即使儀表顯示 idle，`queued` 的母件和子件也可能已執行。證據不足時保留 `held`，請主人逐件核對，禁止重送原文。
2. 分開記錄登入來源 `CODEX_RUNNER_AUTH_FROM` 和對話來源 `CODEX_RUNNER_SESSIONS_FROM`。前者是帳號庫目錄，後者是舊 Codex home，下面才有 `sessions/`。用日誌裡每個 session ID 對照唯一的 rollout 和 `session_meta.id`，遷移後再核一次。agy 要核對本機對話檔目錄。
3. 在升級與降版兩份服務設定都明寫相同的絕對路徑 `CODEX_RUNNER_CODEX_HOME`，每支一個服務使用者持有的 0700 目錄。移除 `inherit`，新版拒絕這個值，舊版會回到個人登入。核對來源與目標登入、鎖均為服務使用者所有的 0600 一般檔、連結數 1，裝置與 inode 組合互不相同。禁止輸出登入內容。
4. 先確認回退條件。逐件查明待轉送、`held`、舊版接續標記、待交付、失效登入及未確認的通知。查 CLI 自己的工作鎖和每次嘗試的鎖，即使監督程序消失也要等 CLI 結束。核對 BTCC 逐列接受解除，並在接收端確認 inactive。僅有 HTTP 200 或等滿 600 秒都不足以放行。

## 部署順序

1. 舊版把 `CODEX_RUNNER_SWAP_TOOL` 設空，停止收件，排空後停舊 runner。保留上述盤點及備份。不要刪除日誌或共用目錄。
2. 先更新 JCS 的 `usage_wall.py` 和排程。Claude 照舊每 60 秒執行 `--keep`。確認 hook、心跳和試探時間正常。另用 `--relay-runners` 每 60 秒補送 runner 的 BTCC 列。核對 launchd 或 systemd 使用者排程各有一份。對照 writer、agent、engine、tmux 和日誌 episode，只把確認屬於舊 runner 的頂層快照移到掃描範圍外保存。保留 Claude、OFF 和 relay 游標。
3. 各執行主機、網站與輪詢器先裝同層的 `codex_quota.py`，再裝 `codex-swap.py`。依 codex-accounts 的 `DEPLOY.md` 更新輪詢器、網站和前端。額度站帳號分配頁顯示每支已登記 runner 最近回報的帳號及待切換目標。
4. 整份更新 telegram-http，含共用讀取器、Python gate 與所有 runner 模組。確認 Bun 可使用 flock。同步重載 daemon。一般讀取器以 agent 找到 `runners/`，若同名且 daemon 帶明確 tmux，為 runner 指定 `USAGE_WALL_WRITER=codex-runner`。Claude 保留原設定。
5. 逐支在停止的服務環境帶入上述三個路徑，在 `codex-runner/` 執行 `bun codex-runner.ts --setup`。不加 `--force`。檢查既有實體副本和 rollout，來源忙碌或權限不合即停止遷移。agy 略過 Codex setup。
6. 核對 `ONSEN_OWNER`、備援通知對話及已有的轉送設定。先啟用一支，確認 claim、釘選、獨立 OK、中斷件保留、新工作放行及 BTCC 回執，並驗證忙碌中整機切換只顯示待辦，空檔才更新副本。再逐支啟用，最後解除自動換帳的空字串覆寫。

## 降版警告

**禁止直接將未決日誌交給 93c31606。** N26 實測舊版會把 `held`、`forwarding` 當成已結束，還會對待接續工作重新組出原指令。先停收、關自動換帳及網站整機切換，留新版處理待辦。停止 runner 後用相同環境逐支執行 `bun codex-runner.ts --check-downgrade`。退出碼 2 表示有阻礙或無法驗證。保留能讀日誌的版本與私有 home，核對或完成待辦後再檢查。此指令只查本機，還需人工驗證 BTCC 的解除列。

保留新版獨立 relay 到 active 都已解除且回執完整。確認頂層沒有舊 runner 快照，再停 relay 排程，最後才回退 keeper 與網站。保留 `runners/` 的記錄，舊 keeper 不掃子目錄。

## 第四輪的執行與復原

每次上限中斷都把該次執行涉及的工作記成 `held`，原因是「撞到用量上限中斷」。即使事件流中沒有工具，也不重跑、不發接續指令、不轉送。升級時舊版待重做標記轉為人工核對。一般新工作仍沿用原對話。純時間逾時的 `#dev` 另見[既有問題](../../../docs/codex-runner-known-issues.md)。

| 情境 | 行為 |
|---|---|
| Onsen | Item 回報 `stuck`，保留 claim。take Call 只寫 `result.outcome=input_required`。pull Call 的結果必須搭配終態，用 `failed` 帶同一 outcome。空閒時顯示 `input_required`。 |
| 通知 | 設定 `ONSEN_OWNER` 或備援對話。進入、解除各一則。解除時合列工作、Call 或訊息編號、session、是否見過工具及最後工具，請主人決定是否重送。拒收會保留原鍵重試，顯示失敗狀態。 |
| 人工核對 | 主人決定重送時另送一件新工作。核對後可在對應成員環境執行 `bun codex-runner.ts --ack-held j123`。runner 收到控制檔後記錄核對時間，停止提醒，原件仍是 held，沒有改報完成。已有 held 日誌仍不可直接降版。 |
| 排隊 | held 不占執行名額。新工作照既有優先序排隊，解除後同一 session 也能執行。提示開頭提醒未核對的中斷件，不附原文或工具參數。跨來電者及帶附件的 Call 分開執行。若已設定轉送，沿用未開工 Call 與重大警報規則。 |
| 試探 | 專用暫存目錄只問 `Reply with the single word OK.`。Codex 用唯讀 ephemeral，agy 用獨立 print。Linux 需要 Landlock ABI 3，Darwin 需要 sandbox-exec。不能建立隔離環境就繼續等待。預設每 60 秒一次，換登入、換設定或到達重置時間可提早檢查。新訊息和 Call 不加速。所有被拒的模型都在同一有效登入下明確回答 OK 才解除。 |
| 放行 | 先記錄 Item 嘗試並核對 claim，將最早到期的單調時鐘期限交給 gate。在建立 CLI 前再確認期限。另有監督程序持鎖，gate 失聯時收尾同組程序。缺退出證據時保留工作供核對。 |
| 換帳 | 安裝與換帳只給 runner 私有存取副本，續期資料留在來源。升級既有副本也要停機執行 setup。整機指派先記錄後切換。核對前停止放行新工作，等 CLI 空閒後跟進。401 時每個同帳來源版本最多重取一次，更新該帳號庫後再驗證。agy 不使用 Codex 帳號庫。 |
| 狀態 | 日誌是唯一決策來源。每分鐘發布成員快照，180 秒過期。獨立 relay 跨成員輪替，只上報現況。逐列確認 `ok=true`、`upserted=1`、`skipped=[]`。舊版漏掉的重開、blind 和歷史缺口由 `usage_wall.py --status` 列出，查明後用 `--ack-runner-alert <id>` 核銷。 |

降版另核對換帳鎖、整機指派代次、私有目錄與實體檔版本，以及最後一次解除所屬 episode 和回執時間。[第四輪對照](../../../docs/codex-runner-review4.md) 記載舊版實測及修正範圍。

## 工作站重測

在本機的 `plugins/telegram-http` 目錄執行 `bash review3/review.sh all`，檢查仍適用的歷次案例、第四輪中斷流程、K7–K12、D1–D10、C1–C6 及 relay 解除回執。執行 `bash review4/baseline.sh` 對照分支前版本。腳本會使用同層三個 repo 及舊版 git 物件，並隔離網路。下方是額外回歸。跨庫整合測試需要上述 codex-accounts 副本，會同時啟動兩個 runner 實例、假的 CLI 與實際的本機換帳工具，所有登入均為測試產生的假資料。省略 `CODEX_ACCOUNTS_TEST_REPO` 時只跑本庫的測試。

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

## 第一輪完成時的歷史對照與測試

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
