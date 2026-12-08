# 每隻 agent 指定 Claude 帳號：五件共用的介面（Sonn 定，2026-12-08）

Joey（老闆）TG 9105：「我可以指定艦隊上的某一隻或某幾隻 agent 使用哪一個帳號的額度…在那個額度調整的網站我可以調整…從 tg btcc commandar 調整整個艦隊的額度…那時他們是要跟還是不跟…甚至能讓他們留下來釘在某個帳號上」。TG 9143／9144：「直接叫 codex 幫我們把這些開發好」「快點改讓 codex 最強模型來搞定」。

完整計畫（v2，做法 A）：https://notes.tempox.cloud/doc/agent-claude-v2joey-tg-9105-nMELgEWVkU （摘要在下面，以這份介面為準）。

## 已經實測過的事實（12-08 lab，Mac Claude Code 2.1.332、Linux 2.1.322）

- `CLAUDE_CODE_OAUTH_TOKEN` 放在專案／本機設定（`.claude/settings.local.json`）**會被 Claude Code 丟掉**（官方明文）。不要用那條路。
- `claude --settings <檔>` 裡的 `env.CLAUDE_CODE_OAUTH_TOKEN` 優先於 `~/.claude/settings.json`；整台的 settings.json 換帳號時，帶著 `--settings` 的那隻不動。
- `--settings` 那個檔**跑著的時候改了不會重讀**：換釘選＝重開那一隻（`--resume` 同一段對話）。
- 新開的 `claude -p --settings <檔>` 每次讀到檔裡最新的內容（分身用）。
- `~/.claude/settings.json` 的 env token 改寫（tmp＋os.replace）→ 跑著的 TUI 1–2 秒內下一個請求就換帳號，不用重開（Mac、Linux 都是）。改檔時 ConfigChange hook（matcher `user_settings`）會帶 `session_id`、`cwd` 觸發。
- 狀態列 JSON 有 `session_id`、`cwd`、`workspace.project_dir`、`model`，第一個回應後有 `rate_limits.seven_day.{used_percentage,resets_at}`；換帳號後下一個回應（429 也算）`resets_at` 就變成新帳號的。BTCC `/api/fleet/quota` 每個帳號的 `reset_7d` 各不相同 → 可以用它對出「這段對話實際在用哪個帳號」（±90 秒）。
- 帳號滿了的 429 會在 TUI 跳出擋住的選單「What do you want to do? 1. Stop and wait… 2. Wait here…」，沒人按就一直停著。

## 名字

- **agent id**＝manifest（`.cc-agent*.json`）的 `name`，沒有就用 manifest 所在資料夾名。例：`claude-athena`、`channel-bot`。跟 fleet-launch.ts 同一條規則（`m.name || basename(dirname(path))`）。
- **slot**＝`~/.claude/max-accounts/<slot>.token` 的檔名（email），例 `joey@cryptoxlab.com`。
- **machine**＝executor 的 `MACHINE`（`mac-mini`、`txmonster`、`mbp`）。

## 帳號檔（pin file）

- 路徑：`~/.claude/fleet-pins/<agent id>.json`（目錄 0700、檔 0600，建立當下就設權限：`os.open(..., 0o600)`／`fs.openSync(..., 0o600)`）。
- 內容只有兩種：
  - 跟艦隊：`{}`
  - 釘住：`{"env": {"CLAUDE_CODE_OAUTH_TOKEN": "<slot 的 token>"}}`
- 寫法：同目錄暫存檔（0600）→ rename／os.replace。
- 啟動程式：檔不存在就建 `{}`；存在就不動。executor 是唯一會把 token 寫進去的程式。
- token 值永遠不印、不進 log、不經網路；要對帳只用 sha256 前 12 碼。

## 啟動參數

每個主對話的 `claude` 指令、每個分身（車道）的 `claude -p` 指令，都帶 `--settings <帳號檔絕對路徑>`。

## BTCC 表 `fleet_agent_account`（PK: machine, agent）

| 欄 | 誰寫 | 意思 |
|---|---|---|
| workspace TEXT | executor | 工作資料夾 |
| pin_slot TEXT NULL | 網站／bot | 想要的：NULL＝跟艦隊 |
| on_full TEXT DEFAULT 'fallback' | 網站 | 釘的帳號滿了：`fallback`（暫回艦隊、能用了自動回去）／`hold`（不動，只通知） |
| pinned_by TEXT, pinned_at TIMESTAMPTZ | 網站／bot | 誰、何時改的 |
| file_slot TEXT NULL | executor | 帳號檔現在寫的 slot（NULL＝`{}`） |
| launch_pinnable BOOL | executor | 跑著的主對話 argv 有沒有帶 `--settings <這個檔>` |
| running BOOL | executor | 主對話在不在跑 |
| actual_slot TEXT NULL, actual_session TEXT, actual_at TIMESTAMPTZ | executor | 狀態列對出來的實際帳號、哪段對話、那次回應的時間 |
| state TEXT | executor | `ok`／`applying`（剛寫檔、在重開）／`fallback`（釘的滿了、暫用艦隊）／`mismatch`（設定和實際對不上）／`not_pinnable`（啟動參數還沒帶上，下次重開才生效）／`offline` |
| note TEXT | executor | 給人看的一句話 |
| reported_at TIMESTAMPTZ | BTCC | 最後一次回報 |

## API

- **executor → BTCC**：`POST /api/fleet/agent-report`（header `X-Alert-Token`＝fleet secret，跟 `/pending` 同一種），body `{machine, agents:[{agent, workspace, running, launch_pinnable, file_slot, actual_slot, actual_session, actual_at, state, note}]}`。有變才送，至少每 60 秒送一次。只更新 executor 那幾欄，不碰 pin_slot／on_full。這台沒列到的 agent → state `offline`。
- **BTCC → executor**：`GET /api/fleet/pending?machine=X…` 的回應多一個欄位 `agent_pins: [{agent, pin_slot, on_full, pinned_at}]`（只這台、只 pin_slot 不是 NULL 的列）。舊 executor 不認得這個欄位也不會壞。
- **讀**：`GET /api/fleet/agent-accounts`（走 `/api/fleet` 的 read gate）→ `{machines:[{name, online, account}], accounts:[{slot, usable, util_7d, fable_pct, reset_7d}], agents:[表的每一列, 時間用 ISO]}`。
- **寫**：`POST /api/fleet/agent-accounts`，body `{targets:[{machine, agent}], pin_slot: "<slot>" | null, on_full?: "fallback"|"hold", by: "<誰>"}`。權限：`require("btcc_admin","btcc_operator", allow_machine=True, allow_onbox=True, scope="fleet:agent-pin")`。驗證：pin_slot 不是 null 時必須是 `fleet_account_quota` 裡有的帳號；每個 (machine, agent) 必須是那台回報過的。回 `{ok, changed:[{machine,agent,pin_slot}], rejected:[{machine,agent,reason}]}`，每一筆改動寫一行進既有的變更紀錄（照 repo 現有的 audit／changes 做法）。

## 行為（誰做什麼）

- 釘住、改釘、解除 → executor 寫帳號檔，**重開那一隻**（走那台原本的重開路，接回同一段對話）。
- 切全隊（control bot 🔀、⏰ 預排）→ executor 只改 `~/.claude/settings.json`，**不重開**；跟艦隊的那些自己換過去，釘住的不動。用 ConfigChange 收據確認每段對話都重讀了，沒交收據的才重開那一隻。
- 釘的帳號滿了（BTCC `/api/fleet/quota` 那個帳號 `usable` 是 false；或這隻在跑 Fable、而那個帳號 `fable_status` 是 exhausted）且 on_full＝fallback → executor 把帳號檔寫成 `{}`、重開那一隻、state＝fallback；那個帳號又能用了 → 寫回、重開、state＝ok。on_full＝hold → 不動，state＝ok、note 寫原因。
- control bot 在 🔀／⏰ 確認訊息和結果推播裡列出釘住的；釘住帳號滿了／回去各推 Joey 一次。

## 部署

你（Codex）只寫程式、測試、推自己的分支。審查、合 main、部署到三台、真機驗證都是 Sonn 做。不要碰任何正式服務。
