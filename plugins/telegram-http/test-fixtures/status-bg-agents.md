# 置頂背景子 agent 審查重驗

2026-11-29 在 macOS arm64 重驗 `chiron/status-bg-agents`。接手點為 `2aaa7e8`，全套測試的比較基準為 `1310d50`。Bun 為 1.3.11。

## 1.59.19 的 Sonn 漏算（fix1）

Sonn 的工作區 `.claude/workspace-telegram` 對應到 `-Users-btai--claude-workspace-telegram`，與 connector 算出的 projects 路徑一致。Claude Code 2.1.332 在 06:03 和 06:05 UTC 的兩次 `Agent` 呼叫都省略了 `run_in_background`，兩筆對應的工具結果都帶有 `status: "async_launched"`、`isAsync: true` 和 `agentId`。1.59.19 在讀到輸入時就略過這兩次呼叫，因此取得工具結果時已找不到派工。

以同一份主紀錄逐列重播，在第 3931、3932、3951、3952、3959、3969、3979、3981、4030 列取樣。基準 `f990576` 九次都是 0。修正後依序是 **0、1、1、2、2、1、1、0、0**。兩隻的完成通知排入佇列時仍計數，送達主對話時各扣一隻。第二隻在 06:07:30 UTC 交回後，子檔繼續寫到 06:07:53 UTC，隻數維持 0。

`background.agents` 計算已派到背景、尚未交回主對話的子 agent。輸入明示背景派工時即可計入，省略旗標時等同一個 `tool_use_id` 的成功背景啟動結果。主紀錄讀不到時才採畫面上的 agent 數。`background.tasks` 則照抄 Claude Code 狀態列的通用「N background tasks」數字，這一行沒有逐項列出身分。兩欄可能涵蓋同一工作，置頂數字只取 `agents`。回歸測試固定畫面為 3 tasks，驗證子 agent 交回前後 `(agents, tasks)` 依序是 `(1, 3)`、`(0, 3)`。

在 repo 內的 `.cx-test/workspace-x` 以私有 tmux socket 執行 Claude Code 2.1.332。模型替身發出省略背景旗標的呼叫，CLI 實際派工、執行 Bash 並寫回完成通知。本機 Onsen 替身收到 connector 的 PUT 後，交給 bridge 繪製置頂。以下為本機 Bot API 收到的正文及相應 observation 欄位，置頂時間為台北時間。

| 主對話 | 置頂正文 | `sessions[0].activity` | `background.agents` | `reported_at`（UTC） |
|---|---|---|---:|---|
| 派出後閒置 | 🟢1️⃣ 閒置（14:16 起）· 子 agent：核對背景紀錄（最後動作 14:16） | idle | 1 | 06:16:59.307 |
| 執行前景 Bash | 🟡1️⃣ 處理中（14:17 起）：Bash· 子 agent：核對背景紀錄（最後動作 14:16） | running | 1 | 06:17:20.061 |
| 收到完成通知後閒置 | 🟢 閒置（14:17 起） | idle | 0 | 06:17:48.832 |

三筆 observation 的 `shells`、`tasks`、`monitors` 都是 0。前兩筆的 `agent_details` 均為 `[{"description":"核對背景紀錄","last_activity_at":"2026-11-29T06:16:03.681Z"}]`。交回後省略該欄位。

<details>
<summary>本機 Onsen 收到的三筆完整 observation，順序同上表</summary>

```json
[
  {
    "presence": "online",
    "presence_reason": null,
    "lifecycle": "ready",
    "main_session_id": "main",
    "sessions": [{"id": "main", "kind": "main", "thread_id": null, "activity": "idle", "activity_since": "2026-11-29T06:16:59.307Z", "turn": null, "doing": null, "blockers": [], "last_turn": {"id": "turn-1795932962977", "outcome": "done", "ended_at": "2026-11-29T06:16:03.110Z"}}],
    "background": {"shells": 0, "monitors": 0, "tasks": 0, "agents": 1, "agent_details": [{"description": "核對背景紀錄", "last_activity_at": "2026-11-29T06:16:03.681Z"}]},
    "queue": {"pending": 0, "unread_by_member": 0},
    "last_activity_at": "2026-11-29T06:16:03.681Z",
    "reported_at": "2026-11-29T06:16:59.307Z",
    "evidence": {"source": "classifier", "confidence": 0.99}
  },
  {
    "presence": "online",
    "presence_reason": null,
    "lifecycle": "ready",
    "main_session_id": "main",
    "sessions": [{"id": "main", "kind": "main", "thread_id": null, "activity": "running", "activity_since": "2026-11-29T06:17:20.061Z", "turn": {"id": "turn-1795933039654", "started_at": "2026-11-29T06:17:19.654Z", "trigger": {"kind": "other"}}, "doing": {"kind": "tool", "tool": "Bash", "since": "2026-11-29T06:17:19.699Z"}, "blockers": [], "last_turn": {"id": "turn-1795932962977", "outcome": "done", "ended_at": "2026-11-29T06:16:03.110Z"}}],
    "background": {"shells": 0, "monitors": 0, "tasks": 0, "agents": 1, "agent_details": [{"description": "核對背景紀錄", "last_activity_at": "2026-11-29T06:16:03.681Z"}]},
    "queue": {"pending": 0, "unread_by_member": 0},
    "last_activity_at": "2026-11-29T06:17:19.782Z",
    "reported_at": "2026-11-29T06:17:20.061Z",
    "evidence": {"source": "classifier", "confidence": 0.99}
  },
  {
    "presence": "online",
    "presence_reason": null,
    "lifecycle": "ready",
    "main_session_id": "main",
    "sessions": [{"id": "main", "kind": "main", "thread_id": null, "activity": "idle", "activity_since": "2026-11-29T06:17:37.560Z", "turn": null, "doing": null, "blockers": [], "last_turn": {"id": "turn-1795933063779", "outcome": "done", "ended_at": "2026-11-29T06:17:43.795Z"}}],
    "background": {"shells": 0, "monitors": 0, "tasks": 0, "agents": 0},
    "queue": {"pending": 0, "unread_by_member": 0},
    "last_activity_at": "2026-11-29T06:17:43.840Z",
    "reported_at": "2026-11-29T06:17:48.832Z",
    "evidence": {"source": "classifier", "confidence": 0.99}
  }
]
```

</details>

### fix1 全套與基準

Bun 1.3.11 逐檔執行全部 264 個測試檔。兩版使用相同的離線依賴、測試用 HOME、檔名攔截和本機服務。

| 版本與輪次 | 通過 | 失敗 | 略過 |
|---|---:|---:|---:|
| `f990576` 全套 | 2045 | 73 | 12 |
| fix1 全套 | 2047 | 74 | 12 |
| fix1 採用差異檔的逐版重跑結果 | 2048 | 73 | 12 |

唯一額外的失敗在 `onsen-observation.test.ts`。120 ms heartbeat 的兩次取樣相隔 112 ms，斷言下限為 115 ms。整檔逐版重跑各 10/10。其後 264 檔的具名失敗、略過與初始化錯誤一致，新增的三個回歸案例全過。兩個聚焦檔合計 26/26，166 個斷言。

共同的 73 個失敗結果中，54 個因 fixture 要開受限檔名而中止（其中一個初始化失敗，Bun 另列為 1 error），5 個需要 git push 建立測試 remote。其餘 14 個在兩版的程序查詢、lane、Action 和檔案監看測試中同樣失敗。12 個略過包括 Linux `/proc` 2 個、Genesis clock shim 2 個，以及隔離 HOME 缺少的畫面標註、Jev 資料和 Python checker 共 8 個。

## 真實 Claude Code 的置頂

在拋棄式 tmux 執行 Claude Code 2.1.332。模型、Jev、Onsen 與 Telegram Bot API 的替身都在 127.0.0.1。模型替身控制每支工具的完成時刻。Claude Code 實際派工、寫主檔和子檔、交付通知、執行 `SendMessage` 和 `/clear`。pull 與 take 各起一個經 MCP 連線的 connector，將實際 PUT 的 observation 交給 bridge。以下取自 Bot API 收到的訊息。

| 事件 | pull 的置頂文字 |
|---|---|
| 閒置，0 隻 | 🟢 閒置（09:55 起） |
| 派出 1 隻，主對話閒置 | 🟢1️⃣ 閒置（09:55 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 09:55） |
| 交回 | 🟢 閒置（09:55 起） |
| SendMessage 喚回同一隻 | 🟢1️⃣ 閒置（09:55 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 09:55） |
| 喚回後再次交回 | 🟢 閒置（09:55 起） |
| 主對話做事，同時有 2 隻 | 🟡2️⃣ 處理中（09:56 起）：Bash· 子 agent：核對報表（最後動作 09:56）、整理摘要（最後動作 09:56） |
| 兩隻一起交回 | 🟢 閒置（09:56 起） |
| 清除前，1 隻還在做 | 🟢1️⃣ 閒置（09:56 起）· 子 agent：驗證清除（最後動作 09:56） |
| /clear 換 SID，舊子 agent 仍在等待 | 🟢 閒置（09:56 起） |

take 的兩隻做事中是「🟡2️⃣ 處理中（09:56 起）· 子 agent：核對報表（最後動作 09:56）、整理摘要（最後動作 09:56）」。兩個 connector 的既有前景紀錄在此處相差工具名 `Bash`。子 agent 的隻數、名稱、順序和時間相同。

兩隻子 agent 都結束時，主對話的前景工具仍在執行。主檔先有兩筆 enqueue，兩個置頂都維持 2。前景工具放行後，2.1.332 將兩個 ID 寫成同一輪的兩筆 `queued_command`，同一個模型請求帶兩個 ID，置頂歸零。也用審查所用的 2.1.322 在選單開著時讓兩隻一起完成，退出選單後，同一輪有兩筆 user 通知，置頂從 2 變成 0。單一 user row 串接兩份有前言通知的格式另由真 daemon 重播。

## 審查反例

| 輸入 | 本版結果 |
|---|---|
| 裸 XML、有系統前言、單一文字塊串接兩份 XML、帶 joinedNoticeLengths 的合併交回 | 每個已交回 ID 都扣除，兩隻歸零 |
| 單一 stopped 通知列三個 ID | 3 → 0。另測在 summary 後列 ID，result 引述的其他 ID 保持原狀 |
| completed、failed、killed、stopped、cancelled、canceled、舊版 summary 表明完成 | 均結束該隻。completed 通知即使提到還在等自己的子工作也結束 |
| TaskStop 失敗或成功，隨後收到 killed | stop 後仍為 1，收到通知後為 0。同步 Agent 直接交回 completed 且省略 isAsync，以及啟動失敗，均為 0 |
| enqueue、一般 user 貼上 XML、明示 human、僅供 transcript 顯示、執行中的通知 | 維持 1。已送達的 queued_command 支援文字區塊 |
| 重播舊工具或通知、daemon 重建、同 SID 壓縮、分支回退 | 同一工具與已交回的一輪可重播。壓縮保留未交回的工作，分支依 parentUuid 恢復，異 SID 派工排除 |
| /clear、零 bytes、只有摘要、缺檔、首列寫到一半 | 可讀新主檔沒有派工即為 0，覆蓋畫面 4 隻。缺檔或尚無完整可讀紀錄時採畫面 4 隻 |
| 同 inode 改寫成更大的檔、單獨補換行、半個 UTF-8 字元、壞列再修好 | 游標與重建 reader 一致。補齊後可恢復讀取 |
| A、B 隻數相同，主活動時間與子檔時間相同 | A 換 B 只 edit 1 次。名稱和時間都取自同一份 observation，保留前景 phrase |
| 同分鐘內的活動、明細端點失敗又恢復、feed 實際回 200 → 503 → 200 | 同文 edit 0 次。跨分鐘 1 次、正常交回 1 次，沿用原 message ID。首次 send、pin 都靜音 |
| 同 chat 下一項、dismiss、群組與未允許的私聊 | 25 ms 內可執行下一項。關閉後重送、群組及未允許私聊均無 Bot API 寫入，獨立明細 GET 共 0 次 |
| 數字 emoji 與多隻文字 | 1–9 各用自己的 keycap，10、11 都用 🔟。超過兩隻才列「等 N 隻」，N 為總數。失連與 0 隻保留單一狀態 emoji |

生命週期與置頂的回歸可各自執行。 [主紀錄測試](../background-agents.test.ts) · [置頂與 feed 測試](../onsen-idle-agents.test.ts)

## 狀態、畫面與讀取成本

- 關閉畫面判讀的 MCP daemon 跑八個步驟，pull 與 take 各 8/8。計數依序為 0、1、1、0、1、0、2、0，前景八筆皆為 idle。最後的單列合併交回在 pull 的 1,881 ms、take 的 1,991 ms 檢查時點，healthz 與 PUT 均已顯示 0。兩個 take 專屬欄位只在 take 出現。基準版 pull 的八筆背景均為 null。這三組 connector 單獨測試的 Bot API 呼叫都是 0。
- 10 個狀態情境 × 6 種隻數共 60/60。前景、wake 決定與各項非 agent 的 observation 資料和基準一致。本版 60/60 通過 repo 的擴充 v1 checker，基準 60/60 通過原 checker。
- repo 的 19 份畫面逐一重播，含 7 份實機擷取。regions、畫面 hash、menu facts、程式判讀與 observation 均 19/19 相同。

下表計主檔 readSync 的 bytes 與 metadata 檔案的內容開啟次數。32 MiB 主檔共 32,768 列，壞列位於 31 MiB 處。

| 情境 | 次數 | 本版實際讀取 |
|---|---:|---|
| 冷讀主檔 | 5 | 每次 128 次讀取，共 32 MiB |
| 主檔無變化 | 1,000 | 0 bytes |
| 追加 142 bytes 派工 | 1 | 2 次，共 270 bytes，含游標前的 128 bytes |
| 壞列維持不變 | 100 | 0 bytes |
| 同一壞列後每次再追加 1 KiB | 5 | 共 5,120 bytes。接手版相同探針讀 163,840,000 bytes |
| 1,000 個無關 sidecar，第一隻沒有 ID | 冷讀 1、熱讀 12 | 建索引開 1,000 次。熱讀 0 次，接手版熱讀開 12,000 次 |
| 1,000 個 sidecar 都沒有 toolUseId | 熱讀 12 | 檢查檔案是否有異動，內容開啟 0 次。接手版開 12,000 次 |
| launch 已給 child ID | 100 | metadata 內容開啟 0 次，取子檔 mtime |

本版冷讀中位數 48.728 ms，無變動輪詢 0.011 ms。壞列後追加由接手版的 41.740 ms 降至 0.062 ms。有 1,000 個含其他 tool ID 的 sidecar 時，熱讀由 42.572 ms 降至 0.014 ms。1,000 份都缺 tool ID 時仍需檢查檔案有沒有更新，本機為 6.097 ms。

取明細時讀到兩隻即停止。reader 會保留本 SID 的派工、交回與分支索引，供 SendMessage 喚回及 parentUuid 重播，換檔或換 SID 時重建。

## 接收端合約

取兩個 connector 的十個實機時點，依 Python checker 的 observation 輸入格式移除 take 的兩個傳輸欄位。10 份 0 隻 observation 通過這台機器的 `rescue-site/onsen-ui/fixtures/v1/status_v1_check.py`。10 份有 1 或 2 隻的 observation 均回報 `background 欄位不符：['agent_details']`。同一份資料移除該欄位的對照可通過。此 checkout 只有 connector、bridge 和 TypeScript checker。Onsen 發布時需要接受選用的 `background.agent_details`，並把它與 `agents` 原樣送進同一筆 bridge feed。每筆明細含 `description` 與 `last_activity_at`，最多兩筆。0 隻沿用四個計數欄位。

## 全套與差異重查

兩版的 Telegram 與 Discord 依同一組 lockfile 及本機快取安裝。每個追蹤的 `*.test.ts` 各起一個 Bun 程序，使用隔離的 HOME、暫存目錄和 tmux。標註畫面、JCS 問題檔和 Python checker 使用本機唯讀資料的副本。對照的 71 份標註與 71 份 regions fixture 也跑進兩版既有測試。

候選版最後一輪並行全套有 2,019 通過、74 失敗、5 略過。與先前的基準結果相較，五個個別失敗都保留案例並重跑。

| 候選版額外失敗的案例 | 診斷與重跑 |
|---|---|
| lanes-topics-lifecycle 的重啟收尾 | 等待舊 run token 清空超過 8 秒。整檔獨立重跑 7/7 |
| lanes-topics-richlines 的第一則 rich message | Bot API 已記下正確正文、topic 和通知設定，斷言當下還沒讀到回應後才寫的送達日誌。相同條件獨立跑兩輪，兩版每輪均 4/4。只讓本機 Bot API 的回應晚 150 ms，兩版同一日誌斷言都失敗，均 3/4 |
| onsen-screen-menu-daemon 的 permission prompt | 並行首輪尚未看到預期日誌。單獨重跑整檔 7/7 |
| onsen-step3 的 runCli timeout | 400 ms 超時時測試子程序尚未寫下 PID 檔。獨立重跑該案例通過 |
| onsen-take-daemon 的 late lane hook | 首輪耗時 3,993 ms，斷言門檻 3,750 ms。獨立重跑整檔 40/40 |

首次基準全套也出現過 lanes-wo131 的 4 個失敗，該檔單獨重跑全數通過。以上重跑均使用原測試斷言。

兩版在相同的標註 fixture 下都完成逐檔全套。基準的並行結果為 1,999 通過、71 失敗、5 略過。對有差異的檔案採用最後一次未修改斷言的獨立結果，258 個共同檔案的通過、失敗、略過數及具名失敗逐檔一致。

| 版本 | 測試檔 | 通過 | 失敗 | 略過 |
|---|---:|---:|---:|---:|
| 1310d50 | 258 | 2,004 | 66 | 5 |
| 本版 | 260 | 2,027 | 66 | 5 |

兩個背景 agent 測試檔共 23/23，151 個斷言。兩版的 onsen-visible 各 31/31，onsen-take 各 24/24，onsen-take-daemon 各 40/40。

### 跑到斷言的共同失敗

每版 10 例。程序查詢及 session lock 共 4 例，涉及 lanes-golive-proc、lanes-pl-s0lock 和 session-finder。onsen-step3 的失效 lock 持有者與檔案監聽時限共 2 例。其餘 4 例是 lanes-m5-runs 的重啟計數、onsen-actions-daemon 的訊息副本數、onsen-screen-fast-daemon 的選單取消時限，以及 wake-decide-daemon 的 hand-over 日誌斷言。

### 跑不了的

- 每版 51 個失敗結果在 fixture 開啟受限檔名前攔下，涉及 auth.json 33、mesh-credential 12、其他 .credential 1、.env 3、.secrets 2。另有 5 個失敗結果需要 git push 才能建好測試用的本機 remote。這 56 個列入全套的 66 個失敗。
- 每版 5 個測試自行略過，包括 Linux /proc 2 個、Genesis clock shim 2 個、隔離 HOME 裡沒有的歷史 Jev 例外紀錄 1 個。
- 正式 Telegram、Onsen 與測試台的交付均未連線驗證。實際接收端對有明細 observation 的支援及發布順序，需要由 Onsen 負責人確認。
