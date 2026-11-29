# 置頂燈號背景子 agent 出版審查

**建議退回修正。** 在 txmonster 的本機 connector，主對話派出兩隻背景 agent，兩份完成通知合併交回後，`/healthz` 已讀到新的 transcript 時間，燈號的來源仍報 **2 隻，應為 0**。另一個可獨立重現的問題是，bridge 能把上一隻 agent 的 description 放到下一隻的置頂。兩項都會讓 Joey 從置頂讀到錯的工作狀態。

審查對象是 `origin/chiron/status-bg-agents` 的 `2aaa7e8`，基準是 `origin/main` 的 `1310d50`，依 TG 3246、3250、3253 的需求核對。兩版相差 9 檔，新增 521 行、刪除 35 行。以下行號以候選版為準。

## 影響出版的發現

### P1　完成通知已進主對話，計數仍清不掉

`record()` 要求文字以 `<task-notification>` 開頭，只讀第一段 `<summary>` 之前的 header，並只取第一個 `<task-id>`。txmonster 安裝的 Claude Code 2.1.322，其通知產生與重播程式都認得系統前言、`joinedNoticeLengths` 記錄的多份通知，以及重啟後在單一通知中列出多個已停止的 task ID。這些形狀用合成資料就能重現。輸入都是已送入主對話的 user row。 [通知解析](../plugins/telegram-http/background-agents.ts#L123)

| 寫入前 | 主對話收到的內容 | 應剩 | 實剩 |
|---|---|---:|---:|
| A | 裸 XML，明列 `completed`、`failed`、`killed`、`stopped` 或 `cancelled` | 0 | 五種均為 0 |
| A | 同一份完成 XML 前有 `[SYSTEM NOTIFICATION - NOT USER INPUT]` 前言 | 0 | 1 |
| A、B | 有前言的兩份完成 XML，以空白行連接，並有 `joinedNoticeLengths` | 0 | 2 |
| A、B | 同一個文字區塊連接兩份裸 XML | 0 | 1 |
| A、B、C | 重開後的一份 `stopped` 通知，header 依序列三個 task ID | 0 | 2 |

**如何重現。** 在同一 SID 各寫兩組 `Agent(run_in_background=true)` 的 `tool_use` 與 `async_launched` 結果，再追加上述合併通知。每份通知都帶自己的 child ID、原 tool ID 和 `completed`。本機 `server.ts` 經 MCP 建連，`/healthz` 在追加後 1,473 ms 已反映新 mtime，仍報 2 隻，第一筆明細仍是 C。這條路徑的問題發生在讀取 transcript，Telegram 編輯節流尚未介入。 [daemon 的兩個狀態出口](../plugins/telegram-http/server.ts#L4503)

<details>
<summary>可在候選版 repo 根目錄重播的雙 ID stopped 通知</summary>

這段程式只用合成資料。實際輸出依序是 2、1，兩隻均交回時應為 2、0。

```bash
bun - <<'TS'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BackgroundAgents } from './plugins/telegram-http/background-agents.ts'
const dir = mkdtempSync(join(process.cwd(), '.bg-review-'))
const put = row => appendFileSync(join(dir, 'main.jsonl'), JSON.stringify(row) + '\n')
try {
  for (const id of ['a', 'b']) {
    put({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id, input: { description: id, run_in_background: true } }] } })
    put({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'launched' }] }, toolUseResult: { status: 'async_launched', agentId: id } })
  }
  const reader = new BackgroundAgents()
  console.log(reader.read(dir, 'main').agents)
  put({ type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<task-id>a</task-id>\n<task-id>b</task-id>\n<status>stopped</status>\n<summary>2 stopped</summary>\n</task-notification>' } })
  console.log(reader.read(dir, 'main').agents)
} finally { rmSync(dir, { recursive: true, force: true }) }
TS
```

</details>

### P1　停止、重啟與重放有相反方向的錯數

- **停掉的還算著。** A 的 `TaskStop` 成功結果已進入主對話，帶 `task_id=kid-a`、`task_type=local_agent`，仍剩 1。若接著送一份裸 `killed` 通知才歸零。失敗的 stop 維持 1 是正確的。另一例是原 Agent 工具直接交回 `status=completed`，省略 `isAsync`。2.1.322 的同步結果可以省略這個欄位，候選版要求它明確等於 `false`，仍算 1。 [工具結果處理](../plugins/telegram-http/background-agents.ts#L110)
- **還在做的被移除。** 回報文字若只供 transcript 顯示（`isVisibleInTranscriptOnly=true`），候選版仍將 1 改成 0。沒有 `origin`、`turnOrigin` 或 `promptSource` 的相容格式裡，一筆一般 user row 貼上同一份 XML 也會變成 0。帶 `turnOrigin=human` 的對照組維持 1。只可把主對話真正收到的系統通知當成完成證據。 [行別篩選](../plugins/telegram-http/background-agents.ts#L95) [既有 transcript 讀者對顯示專用行的處理](../plugins/telegram-http/onsen-status.ts#L833)
- **同一檔案被改寫會沿用舊 agent。** 先讀沒有換行的派工行，單獨補一個換行並再讀，接著在同 inode 改寫成較大的新紀錄，讓舊 offset 的前一個 byte 也為換行。沿用中的 reader 回 1，從頭開啟同一檔回 0。原因是比對用的尾端只剩上次 `readSync` 讀到的那一個 byte。混有舊 SID 或已棄分支的合成 transcript 也會算入舊派工，讀者只看檔名與實體行序。正常 `/clear` 換 SID、原檔保留的 compaction、以及相同 tool ID 重放都有另做對照。 [游標與尾端比對](../plugins/telegram-http/background-agents.ts#L35) [派工去重](../plugins/telegram-http/background-agents.ts#L99)

### P1　兩個回報的隻數與時間相同，置頂仍可能指錯人

v1 observation 只有數字，bridge 另讀 `/status?agent=…` 取名稱與動作時間。比對條件是成員、非 offline、隻數和 `last_activity_at`。這個時間是主檔與**所有**子檔 mtime 的最大值，可以跨兩次派工相同。在先前 A、現在 B、兩邊都是 1 隻且時間相同的測試，舊 status row 的 `at` 甚至早了 8 秒，實際 `Agent.observe → StatusPin` 仍畫出 A。`at` 僅在不匹配時用來決定是否重試。另一個對照讓新舊隻數與最大 mtime 都不動，兩份 observation 的 `changeKey` 完全相同。 [bridge 配對條件](../plugins/telegram-http/telegram-bridge/outbound.ts#L121) [時間的來源](../plugins/telegram-http/onsen-status.ts#L1370) [observation 變更鍵](../plugins/telegram-http/onsen-observation.ts#L39)

### P2　主狀態文字被蓋掉，查明細失敗會多改兩次置頂

- 對同一筆帶 phrase 的 idle observation，基準顯示「🟢 主對話已完成上一輪（10:34 起）」。候選版加一隻後變成「🟢1️⃣ 閒置（10:34 起）」，原句消失。兩隻均已列名時還會加「等 2 隻」，條件寫成 `n > 1`。一至九的數字 emoji、十以上的 🔟、零與失連的單一 emoji，以及最多兩個名稱，均有通過的對照。 [idle 的文字分支](../plugins/telegram-http/telegram-bridge/agent.ts#L208) [數字與尾句](../plugins/telegram-http/onsen-visible.ts#L107)
- 對隻數、活動時間都相同的 observation，將明細查詢答案依序設成成功、503、成功，每筆相隔 6 秒。候選版先刪明細、再補回，對同一個 message ID **多做 2 次 edit**，基準為 0。相同答案連畫兩次增加 0 次寫入。在正常交回時另有 1 次應有的 edit。首次 send、pin 都是靜音，實驗未出現重發或再次 pin。 [明細降級與重試](../plugins/telegram-http/telegram-bridge/outbound.ts#L126) [同文去重與 5 秒節流](../plugins/telegram-http/onsen-visible.ts#L383)
- 首次 GET 在同成員、同 chat 的佇列內等待，timeout 是 1,500 ms。在固定暫停 25 ms 的 GET 期間，基準已能執行下一項，候選版必須等 GET 放行。`dismiss` 後重送正數 observation，兩版都沒有 Telegram 寫入，候選版仍多查 1 次。`pinAllowed` 檢查 DM 與允許成員，之後 `StatusPin.update` 才查關閉標記。 [佇列與查詢](../plugins/telegram-http/telegram-bridge/outbound.ts#L67) [置頂關閉標記](../plugins/telegram-http/onsen-visible.ts#L372)

## 效能

用 32 MiB 的合成主檔（32,768 行、每行 1,024 bytes），把 Bun 計時和 `strace` 讀取量分開量。表內時間為 txmonster 本機中位數，檔案在 OS 快取內。「首次」指新建 reader。讀取量只計主 JSONL 的內容，輪詢仍會 open 和 fstat。

| 情境 | 計時次數 | 每次主檔內容讀取或 metadata 開檔 | 中位數 |
|---|---:|---|---:|
| 首次讀健康的大檔 | 5 | 128 次，共 33,554,432 bytes | 24.80 ms |
| 大檔無變動 | 1,000 | 0 bytes（另追蹤 100 次） | 0.026 ms |
| 正常追加 142 bytes 派工 | 1 | 2 次，共 270 bytes，含 128 bytes 尾端比對 | 0.36 ms |
| 31 MiB 處有壞列，檔案無變動 | 100 | 0 bytes，回傳不可讀 | 0.030 ms |
| 同一壞列仍在，每次再追加 1 KiB | 5 | 另追蹤 3 次，共 98,304,000 bytes，每次 31.25 MiB | 23.55 ms |
| 第一隻未取得 ID，目錄有 1,000 個無關 sidecar | 12 | 每輪開 1,000 個 `.meta.json`，另追蹤 3 輪共 3,000 次 | 24.98 ms |
| 同目錄，launch 結果已給 child ID | 100 | 走已知 ID 的子檔 stat | 0.035 ms |

健康追加會沿游標往後讀。歷史壞列使每次檔案成長都重播同一段前綴，未解出 child ID 則會持續掃 sidecar。兩條都是 daemon 執行緒上的同步 I/O。另有兩項隨 session 增長的成本，`dispatched` 保留歷來 tool ID，取前兩隻也會先展開全部 pending。 [重播條件](../plugins/telegram-http/background-agents.ts#L35) [sidecar 遍歷](../plugins/telegram-http/background-agents.ts#L144)

## 跑過的

- **兩版真實 daemon，各 8 次觀察。** 使用本機 MCP、合成主 registry 和 transcript，`ONSEN_TAKE=0`、`ONSEN_PULL=adam`、關閉畫面判讀。候選版依序為閒置 0、派 A 後 1、只 enqueue 仍 1、交回裸通知後 0、派 B 後 1、切到 `/clear` 新 SID 後 0、派 C/D 後 2、交回兩份有前言的通知後仍 2。單隻派出與正確交回分別在 51 ms、969 ms 觀察到。基準八筆的背景均為 null。兩版主狀態八筆均是 idle，兩個 take 專屬欄位 `connector`、`held_item_ids` 都未出現，Bot API stand-in 各收到 0 次呼叫。
- **狀態與畫面。** 10 種狀態情境 × 6 種隻數（0、1、2、9、10、11），60/60 的前景 state、wake 判斷及各項非 agent 的 observation 資料與基準一致，60/60 通過 repo 的 v1 checker。逐一重播 19 份 repo 內畫面（含 txmonster 的 7 份 Claude Code 實機擷取），regions、畫面 hash、menu facts、程式判讀與 observation 均 19/19 相同。
- **生命週期與顯示探針。** 49 個本機檢查點（含上述矩陣的彙總檢查），25 相符、24 不符。這個數目包括相同根因的不同輸入，也包括下方列明的相容性假設。已覆蓋 daemon 重建、同一 SID 壓縮前後的未回報工作、已回報 tool ID 重放、一般 `/clear` 新 SID、無主檔時採畫面 4、有效主檔零隻覆蓋畫面 4、`queued_command` 的 text block、失敗的 stop，以及實際 `Agent`、`Drawer`、`StatusPin` 連到記憶體中的 Bot API。候選版新增兩個測試檔另有 10/10 通過、93 個 assertion。

### txmonster 逐檔全套

測試主機為 `txmonster01-trx40-btoffice`，Bun 1.4.2。從兩個 commit 各自匯出完整樹，以離線 cache 和相同 lockfile 安裝依賴。每個追蹤中的 `*.test.ts` 各啟一個 `bun test ./<檔名>`，兩版同一檔先後執行。測試程序使用 repo 內的暫存目錄、私有 tmux socket 與允許清單限制檔案，只能連自己的 127.0.0.1 stand-in。

| 範圍 | 基準檔數 | 通過 | 失敗 | 略過 | 候選檔數 | 通過 | 失敗 | 略過 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| telegram-http | 253 | 1968 | 59 | 11 | 255 | 1978 | 59 | 11 |
| discord-http | 5 | 37 | 0 | 0 | 5 | 37 | 0 | 0 |
| **合計** | 258 | 2005 | 59 | 11 | 260 | 2015 | 59 | 11 |

258 個共同檔的通過、失敗、略過數與具名失敗案例逐檔相同。基準 238 檔、候選 240 檔 exit 0。兩版另各有一個 setup 的 unhandled error，已反映在失敗檔，沒有另外加到 59 裡。`onsen-visible.test.ts` 各 31/31，`onsen-take.test.ts` 各 24/24，`onsen-take-daemon.test.ts` 各 40/40，後者包含舊 server 回到 pull、保持舊 observation 形狀的實際 daemon 測試。

採計的全套首輪結果為基準 1,995／69／11，候選 2,005／69／11（通過／失敗／略過）。修正測試環境對 `tmux capture-pane -S` 的參數轉交後，兩版各重跑 `onsen-connector-actions-daemon`、`onsen-screen-fast-daemon`、`onsen-screen-menu-daemon`，分別由 0/2、0/2、1/7 通過變成 2/2、2/2、7/7。上表每版每檔只取最後一次，未修改任何受測檔案。

**實際跑到斷言的共同失敗有 2 例。** `onsen-observation.test.ts` 的 60 ms heartbeat 期望一次，實得兩次。`onsen-actions-daemon.test.ts` 同檔已有 fixture 失敗，後續重啟案例期望 4 個訊息副本、實得 6 個。兩個 commit 都得到相同結果。

## 跑不了的

- 兩版各有 **56 個失敗結果** 源自 fixture 需要建立或開啟指定禁讀檔名，操作被攔下，包括 `codex-runner` 的 `auth.json`（38）、`claude-code-host` 的 `*.credential`、Jev 的 `.secrets`、多個 inbox/daemon 的 `mesh-credential`，以及 bridge 的 `.env`。這些檔名即使在測試暫存區也受限制。Bun 對整檔的 `beforeAll` 失敗有時只記 1 fail，這 56 個結果不能拿來推算有多少後續斷言通過。
- 另各 **1 個 setup 失敗** 是 `channel-bot-control-wo215.test.ts` 寫死 `/tmp/w215-*`，超出本次 repo 可寫範圍。上述 57 個 setup／fixture 結果加上已執行的 2 個共同斷言，即各版的 59 fail。
- 兩版各 **11 個 skip** 來自測試自身的條件。1 個只適用 macOS／launchd，2 個依賴 Genesis clock shim，8 個依賴 repo 外的 Chiron 標註畫面、JCS 問題檔、Python checker 或 Jev 紀錄。repo 內的 19 份畫面與 TypeScript checker 已在本機跑過。
- 正式 Telegram、正式 Onsen 與指定測試台的端到端結果都不在這次實測內。實測使用合成 transcript、daemon `/healthz`、本機 stand-in 或注入的 Bot API。尚無真實歷史 transcript 各格式出現頻率、線上推播紀錄或線上延遲數據。

## 逐一檢查 9 個變更檔

檔案都在 `plugins/telegram-http/`。其中三個是候選版新增的檔案。

| 檔案 | 與 `1310d50` 的差異及檢查結果 |
|---|---|
| `background-agents.ts` | 新增。主檔中工具名為 Agent 或 Task，且 `run_in_background === true` 才加入，以 tool ID 去重，子檔只供描述、對應及時間。通知前言、合併交回、stop 結果和改寫游標的反例如上。 |
| `background-agents.test.ts` | 新增 4 例。涵蓋安靜的子檔、失敗的 launch、sidecar、半筆 UTF-8、換檔、截短及重放。通知 helper 固定產出單一裸 XML，改寫案例的舊尾端恰好不同。 |
| `onsen-idle-agents.test.ts` | 新增 6 例。驗證每種在線狀態、1–11 隻、前兩名、回報晚到與舊重試取消。idle 的 phrase 固定是「閒置」，bridge 以假的 `observe` 收字串，因此無法看出原句消失或實際 edit 數。 |
| `onsen-visible.ts` | 新 formatter 在狀態 emoji 旁加 keycap，取前兩筆並以台北時間顯示子檔 mtime。時間為 null 時只顯示名稱，沒有可顯示明細時只剩 keycap。`StatusPin` 的 send、edit、pin、節流與關閉標記沿用基準。 |
| `screen-status.test.ts` | 兩個 working 的既有斷言新增 `detail.background.agents`。保留既有 `subagents` 斷言，沒有比對兩個計數採不同來源時的顯示。 |
| `screen-status.ts` | `finishRecord` 先算原狀態，再於在線時用 transcript 覆蓋背景 agent 數。其餘 shell、task、monitor 與 v1 格式保留。直接以 `statusLine(view)` 畫 working，畫面舊值 4、主檔 1 時，實得「🟡1️⃣ …等 4 隻子 agent」。這個矛盾出現在 published view 的 formatter。bridge 有 phrase 時走自己的映射。 |
| `server.ts` | 每 daemon 共用一個 reader，取 registry 最近選定的 main SID，必要時取 lanes SID。feed、即時查狀態與單次讀 pane 都可同步讀 transcript。既有 2 秒 feed 和原有的事件觸發會重新計數。派出／交回驗證走過實際 daemon。 |
| `telegram-bridge/agent.ts` | 將 background 傳給各在線狀態。離線仍只有一個燈號。idle 且隻數大於零時繞過 feed phrase。原本的 DM、允許名單、靜音與同 message ID 編輯行為有對照。 |
| `telegram-bridge/outbound.ts` | 只有 observation 分派改到 `drawObservation`。多出的 GET 可以造成錯配、等候或明細跳動。原本每 chat 的順序、批次只留最新 observation 以及其他 item 的 handler 未改。 |

走 pull 的成員仍由原有 mode probe 與開關決定，`feed` 只在 take active 時加 `connector`、`held_item_ids`。`memberStateOf` 用 `state`、`walled`、`compacting` 決定派工。雙版 daemon、60 組狀態與下表列出的 take/pull 測試，分別驗證發布出口、路由判斷和協定行為。 [take/pull 模式判斷](../plugins/telegram-http/onsen-take.ts#L17) [發布出口](../plugins/telegram-http/server.ts#L4505) [派工狀態](../plugins/telegram-http/onsen-wake.ts#L143)

<details>
<summary>全部測試檔的雙版結果（260 列）</summary>

每格依序為「通過／失敗／略過」，`—` 表示基準沒有該檔。檔名相對於各 plugin 目錄。

**telegram-http**

| 測試檔 | `1310d50` | `2aaa7e8` |
|---|---:|---:|
| `background-agents.test.ts` | — | 4／0／0 |
| `bot-menu.test.ts` | 3／0／0 | 3／0／0 |
| `channel-bot-control-wo168.test.ts` | 4／0／0 | 4／0／0 |
| `channel-bot-control-wo215.test.ts` | 0／1／0 | 0／1／0 |
| `claude-code-host/claude-code-host.test.ts` | 0／1／0 | 0／1／0 |
| `codex-runner/codex-runner.test.ts` | 5／38／0 | 5／38／0 |
| `duty-officer-actions.test.ts` | 28／0／0 | 28／0／0 |
| `duty-officer-rearm.test.ts` | 5／0／0 | 5／0／0 |
| `duty-officer-wo168.test.ts` | 17／0／0 | 17／0／0 |
| `duty-officer-wo97.test.ts` | 6／0／0 | 6／0／0 |
| `duty-officer.test.ts` | 31／0／0 | 31／0／0 |
| `effort-scope.test.ts` | 23／0／0 | 23／0／0 |
| `entities.test.ts` | 13／0／0 | 13／0／0 |
| `feed-onsen.daemon.test.ts` | 1／0／0 | 1／0／0 |
| `fleet-config.test.ts` | 3／0／0 | 3／0／0 |
| `fleet-mail-wo126.test.ts` | 5／0／0 | 5／0／0 |
| `fleet-mail.test.ts` | 34／0／0 | 34／0／0 |
| `hub-sync.test.ts` | 2／0／0 | 2／0／0 |
| `keepwarm-local.test.ts` | 23／0／0 | 23／0／0 |
| `lanes-a07.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-a3.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-a4.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-a6.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-append.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-b1.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-b12.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-b19.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-b20.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-b21.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-b8.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-c1.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-c2.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-c3.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-c5.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-c6.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-c7.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-card-update.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-claim-negation.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-coalesce.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-d1.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-d10.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-d11.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-d13.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-d14.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-d2.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-d3.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-d4.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-d5.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-d6.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-d8.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-dff.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-digest-m3.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-digest.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-dm-title.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-e12.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-e18.test.ts` | 11／0／0 | 11／0／0 |
| `lanes-e4.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-esc-hold.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-followup.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-g16.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-golive-a1.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-golive-a3.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-golive-a6.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-golive-c1.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-golive-c2.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-golive-c3.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-golive-c4.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-golive-c6.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-golive-c8.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-golive-defaults.test.ts` | 2／1／0 | 2／1／0 |
| `lanes-golive-handoffs.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-golive-jevkey.test.ts` | 1／1／0 | 1／1／0 |
| `lanes-golive-knowledge.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-golive-peer-scope.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-golive-proc.test.ts` | 1／0／1 | 1／0／1 |
| `lanes-golive-replyto.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-golive-router.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-golive-rules.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-golive-topics.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-h11.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-h14.test.ts` | 10／0／0 | 10／0／0 |
| `lanes-h6.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-handoff.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-hooks-d1.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-hooks-jevlog.test.ts` | 8／0／1 | 8／0／1 |
| `lanes-j1.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-jevlog.test.ts` | 8／0／1 | 8／0／1 |
| `lanes-k1.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-k2.test.ts` | 15／0／0 | 15／0／0 |
| `lanes-k3.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-lane-settings.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-m1-delivery.test.ts` | 13／0／0 | 13／0／0 |
| `lanes-m2-main.test.ts` | 32／0／0 | 32／0／0 |
| `lanes-m3-obligations.test.ts` | 55／0／0 | 55／0／0 |
| `lanes-m4-wake.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-m5-runs.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-mail-events.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-mail-handover.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-mail11023.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-main-adopt.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-main-heldstop.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-notify.test.ts` | 30／0／0 | 30／0／0 |
| `lanes-pl-d13.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-pl-d15.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-pl-n2.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-pl-s0lock.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-pl2-b1.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-pl2-ceh1.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-pl3-aidc.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-router.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-topics-anchor.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-topics-lifecycle.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-topics-mode.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-topics-model.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-topics-richlines.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-topics-send.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-topics-sendtimeout.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-topics-target.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-triage.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-v-carry.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-w-a.test.ts` | 10／0／0 | 10／0／0 |
| `lanes-w-b.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-w-c.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-w-d.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-w-e.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-w-f.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-w-fork.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-w-g.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-w-i.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-w-race.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-wo120.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-wo125.test.ts` | 19／0／0 | 19／0／0 |
| `lanes-wo127.test.ts` | 19／0／0 | 19／0／0 |
| `lanes-wo128-final.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-wo128.test.ts` | 10／0／0 | 10／0／0 |
| `lanes-wo129.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-wo131-boot.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-wo131-promise.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-wo131.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-wo132.test.ts` | 13／0／0 | 13／0／0 |
| `lanes-wo137-receipts.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-wo137.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-wo140.test.ts` | 7／0／0 | 7／0／0 |
| `lanes-wo141-wall-daemon.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-wo141-wall.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-wo144-gate.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-wo144.test.ts` | 9／1／0 | 9／1／0 |
| `lanes-wo148.test.ts` | 16／0／0 | 16／0／0 |
| `lanes-wo164-batch.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-wo164.test.ts` | 17／0／0 | 17／0／0 |
| `lanes-wo169.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-wo172.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-wo175-reply.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-wo175-wall.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-wo175.test.ts` | 14／0／0 | 14／0／0 |
| `lanes-wo177-reply.test.ts` | 10／0／0 | 10／0／0 |
| `lanes-wo177.test.ts` | 9／0／0 | 9／0／0 |
| `lanes-wo181-mention.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-wo181.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-wo192-router.test.ts` | 1／0／0 | 1／0／0 |
| `lanes-wo200.test.ts` | 51／0／0 | 51／0／0 |
| `lanes-wo201.test.ts` | 15／0／0 | 15／0／0 |
| `lanes-wo205.test.ts` | 8／0／0 | 8／0／0 |
| `lanes-wo218.test.ts` | 6／0／0 | 6／0／0 |
| `lanes-y-x1.test.ts` | 4／0／0 | 4／0／0 |
| `lanes-y-x2.test.ts` | 3／0／0 | 3／0／0 |
| `lanes-y-x3.test.ts` | 5／0／0 | 5／0／0 |
| `lanes-y-x4.test.ts` | 2／0／0 | 2／0／0 |
| `lanes-y-x5.test.ts` | 5／0／0 | 5／0／0 |
| `liveness.test.ts` | 5／0／0 | 5／0／0 |
| `mail-events.test.ts` | 4／0／0 | 4／0／0 |
| `mail-ring.test.ts` | 5／0／0 | 5／0／0 |
| `main-answered-gate.test.ts` | 11／0／0 | 11／0／0 |
| `main-hook-turn.test.ts` | 8／0／0 | 8／0／0 |
| `main-reply-check.test.ts` | 10／0／0 | 10／0／0 |
| `main-summary-gate-jev.test.ts` | 5／0／0 | 5／0／0 |
| `main-summary-gate.test.ts` | 4／0／0 | 4／0／0 |
| `mcp-auth.test.ts` | 8／0／0 | 8／0／0 |
| `mesh-identity.test.ts` | 9／1／0 | 9／1／0 |
| `model-switch.test.ts` | 10／0／0 | 10／0／0 |
| `onsen-actions-daemon.test.ts` | 9／3／0 | 9／3／0 |
| `onsen-actions.test.ts` | 23／0／0 | 23／0／0 |
| `onsen-album-daemon.test.ts` | 1／0／0 | 1／0／0 |
| `onsen-album-restart-daemon.test.ts` | 2／0／0 | 2／0／0 |
| `onsen-attachments.test.ts` | 4／0／0 | 4／0／0 |
| `onsen-calls.test.ts` | 25／0／0 | 25／0／0 |
| `onsen-client.test.ts` | 37／0／0 | 37／0／0 |
| `onsen-connector-actions-daemon.test.ts` | 2／0／0 | 2／0／0 |
| `onsen-connector-daemon.test.ts` | 15／0／0 | 15／0／0 |
| `onsen-connector-seg2-daemon.test.ts` | 10／0／0 | 10／0／0 |
| `onsen-connector.test.ts` | 10／0／0 | 10／0／0 |
| `onsen-files.test.ts` | 15／0／0 | 15／0／0 |
| `onsen-first-stop.test.ts` | 2／0／0 | 2／0／0 |
| `onsen-first.test.ts` | 21／0／0 | 21／0／0 |
| `onsen-form-close.test.ts` | 5／0／0 | 5／0／0 |
| `onsen-idle-agents.test.ts` | — | 6／0／0 |
| `onsen-inbound-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-inbound.test.ts` | 11／0／0 | 11／0／0 |
| `onsen-inbox.test.ts` | 20／0／0 | 20／0／0 |
| `onsen-mentions.test.ts` | 7／0／0 | 7／0／0 |
| `onsen-observation-daemon.test.ts` | 1／0／0 | 1／0／0 |
| `onsen-observation.test.ts` | 9／1／0 | 9／1／0 |
| `onsen-pull-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-reply-ref-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-screen-fast-daemon.test.ts` | 2／0／0 | 2／0／0 |
| `onsen-screen-menu-daemon.test.ts` | 7／0／0 | 7／0／0 |
| `onsen-self-handled-daemon.test.ts` | 4／0／0 | 4／0／0 |
| `onsen-spool-skip.test.ts` | 8／0／0 | 8／0／0 |
| `onsen-status-wo157.test.ts` | 9／0／0 | 9／0／0 |
| `onsen-status-wo162.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-status-wo165.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-step2-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-step2-lanes.test.ts` | 1／0／0 | 1／0／0 |
| `onsen-step2.test.ts` | 12／0／0 | 12／0／0 |
| `onsen-step3-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `onsen-step3.test.ts` | 39／0／0 | 39／0／0 |
| `onsen-take-daemon.test.ts` | 40／0／0 | 40／0／0 |
| `onsen-take.test.ts` | 24／0／0 | 24／0／0 |
| `onsen-visible-daemon.test.ts` | 5／0／0 | 5／0／0 |
| `onsen-visible-lanes.test.ts` | 4／0／0 | 4／0／0 |
| `onsen-visible.test.ts` | 31／0／0 | 31／0／0 |
| `onsen-wake-daemon.test.ts` | 3／0／0 | 3／0／0 |
| `onsen-wake-hand.test.ts` | 6／0／0 | 6／0／0 |
| `onsen-wake.test.ts` | 19／0／0 | 19／0／0 |
| `onsen-wo172.test.ts` | 11／0／0 | 11／0／0 |
| `ops-recipients.test.ts` | 4／0／0 | 4／0／0 |
| `receipt.test.ts` | 9／0／0 | 9／0／0 |
| `recipient-note.test.ts` | 4／0／0 | 4／0／0 |
| `rich-inbound.test.ts` | 3／0／0 | 3／0／0 |
| `roamer-sessions.test.ts` | 2／0／0 | 2／0／0 |
| `screen-status-daemon.test.ts` | 0／1／0 | 0／1／0 |
| `screen-status-observation.test.ts` | 14／0／1 | 14／0／1 |
| `screen-status-recorded.test.ts` | 0／0／2 | 0／0／2 |
| `screen-status-wo168.test.ts` | 28／0／0 | 28／0／0 |
| `screen-status-wo169.test.ts` | 23／0／0 | 23／0／0 |
| `screen-status-wo177.test.ts` | 10／0／0 | 10／0／0 |
| `screen-status-wo177b.test.ts` | 13／0／1 | 13／0／1 |
| `screen-status.test.ts` | 34／0／4 | 34／0／4 |
| `session-finder.test.ts` | 13／0／0 | 13／0／0 |
| `sonn-review-11516.test.ts` | 4／0／0 | 4／0／0 |
| `startup-picker-wo168.test.ts` | 4／0／0 | 4／0／0 |
| `system-alert.test.ts` | 12／0／0 | 12／0／0 |
| `telegram-bridge/telegram-bridge-stage2.test.ts` | 0／1／0 | 0／1／0 |
| `telegram-bridge/telegram-bridge.test.ts` | 0／1／0 | 0／1／0 |
| `telegram-bridge/voice.test.ts` | 3／0／0 | 3／0／0 |
| `usage-wall.daemon.test.ts` | 4／0／0 | 4／0／0 |
| `usage-wall.test.ts` | 16／0／0 | 16／0／0 |
| `wake-decide-daemon.test.ts` | 4／0／0 | 4／0／0 |
| `wake-decide-router.test.ts` | 18／0／0 | 18／0／0 |
| `wake-decide.test.ts` | 29／0／0 | 29／0／0 |
| `wo146-tool-text.test.ts` | 10／0／0 | 10／0／0 |
| `wo164-call-title-v3.test.ts` | 3／0／0 | 3／0／0 |
| `wo164-onsen-format.test.ts` | 6／0／0 | 6／0／0 |
| `wo164-thread-titles.test.ts` | 12／0／0 | 12／0／0 |
| `wo197-final.test.ts` | 6／1／0 | 6／1／0 |

**discord-http**

| 測試檔 | `1310d50` | `2aaa7e8` |
|---|---:|---:|
| `channel-bot-control-wo168.test.ts` | 2／0／0 | 2／0／0 |
| `effort-scope.test.ts` | 14／0／0 | 14／0／0 |
| `fleet-config.test.ts` | 3／0／0 | 3／0／0 |
| `mcp-auth.test.ts` | 8／0／0 | 8／0／0 |
| `model-switch.test.ts` | 10／0／0 | 10／0／0 |

</details>

## 要負責人定的問題

1. `TaskStop` 成功已進主對話、`completed` 卻明說仍在等自己的背景工作，以及已交回後由 `SendMessage` 喚回同一隻，各以哪個事件結束或重新開始計數？後兩種合成重放都得到 0。支援的舊格式也要列清楚，只有 `summary` 表示完成或用單 L 的 `canceled`，本次各得 1。
2. 新 SID 的檔案若是 0 bytes，只含摘要，或只有不可證明來源的舊列，應視為確定零隻，還是暫採畫面？目前空檔且畫面 4 隻會顯示 0。檔案缺失或首筆 JSON 只寫一半則採畫面。這項選擇會影響重開和 `/clear` 切換瞬間。
3. 明細應隨 observation 傳遞，還是讓 status 與 observation 帶可精確配對的版本？v1 目前只允許四個背景數字，這需要 connector 與 Onsen 合約負責人一起定。顯示文案也請 Joey 確認 N 指總數或未列出的數量。本審查按「超過兩隻才加等 N 隻，N 為總數」判讀。 [v1 背景欄位檢查](../plugins/telegram-http/test-fixtures/status-v1-check.ts#L27)

不能出版
