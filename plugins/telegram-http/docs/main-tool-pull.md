# 主線在 PostToolUse 取件前如何確認工具呼叫

同一個 session 裡的背景子 agent 能沿用主線的 `prompt_id`。[daemon](../lanes-main.ts) 在
`PostToolUse` 取件前，先[查驗主線 transcript](../lanes-turn-transcript.ts)。

1. 有 `tool_use_id` 時，只接受主線 assistant 的 `tool_use` 區塊中完全相同的 ID。日誌只留前 12 字。
   ID 格式不對或找不到時，不再嘗試用參數配對。
2. 缺少 ID 時，只查本輪開始或前次 `PostToolUse` 後新增的完整紀錄。最新的主線 assistant 訊息須有
   唯一一筆名稱與完整輸入相同的 `tool_use`，之後主線 user 訊息也須有對應該 ID 的 `tool_result`。
   同一步有兩筆相同呼叫、輸入已截短、帶有 agent 欄位、路徑衝突或無法查完整段時，一律不取件。

- [main-hook.py](../lanes-hooks/main-hook.py) 轉送 `tool_use_id`，並用 `has_agent_id`、
  `has_agent_type` 記錄欄位是否存在。有 `agent_id` 的子 agent 照舊走 `sub: true`，
  不附工具輸入、輸出或 transcript 路徑。缺少子 agent 標記的呼叫仍須查驗。
- daemon 使用已登記的 `g.transcript_path`。`PreToolUse`、`PostToolUse` 都不能指定或改寫這個路徑，
  包括 daemon 漏接 `SessionStart` 後，第一個收到的事件就是工具 hook 的情況。
- 從檔尾往前最多讀 1 MiB，每次最多 64 KiB。沿用 [linesBack](../transcript-lines.ts)，
  只採用換行結束、完整落在範圍內、小於 256 KiB 且可解析的列。排除側鏈、帶有子 agent 標記、
  與主線 session 或本輪 prompt 衝突的紀錄。
- 若無法確認，訊息維持 `queued`，不寫 `via_pull` 或取件喚醒紀錄，也不預取信箱和提及資料。
  下個通過查驗的工具呼叫或 `Stop` 可以照常交付。若工具紀錄尚未落盤或已超出讀取範圍，訊息就會晚一步送達。
  `UserPromptSubmit` 仍可在新提示接手時一併帶回中斷的工作。

## 升級時核對主線 hook

2026-12-22 在 Linux 的隔離環境以 Claude Code 2.1.332 執行 `claude -p` 和互動模式。
本機測試伺服器提供工具呼叫，CLI 實際執行 Read、Bash、Read，暫存 hook 收錄 stdin 和當下的 transcript。
兩種模式每次都收到 `tool_use_id`，與[官方 PostToolUse 範例](https://code.claude.com/docs/en/hooks#posttooluse-input) 相符。
當時主線檔已有同 ID 的 `tool_use`，尚未寫入這次的 `tool_result`，所以仍應優先確保 ID 傳到 daemon。

[lanes-launch.ts](../lanes-launch.ts) 會把 hook 的絕對路徑寫入啟動設定。若 daemon 持續報缺 ID，
核對該主線啟動時 `--settings` 指向的設定中 `hooks.PostToolUse` 所用的 `main-hook.py` 版本。
舊版 hook 可能漏送 ID。只更新 daemon 無法改變已載入的 hook 路徑。

## 如何讀 daemon 日誌

每次嘗試取件記一行。以下使用示意 ID，省略時間、層級和 pid。日誌中的 `agent_id` 和
`agent_type` 是欄位存在與否，`check` 表示是否准許進入交付流程。實際綁定仍以狀態庫的 `bound` 為準。

```text
lanes: pull BLOCKED event=PostToolUse tool_use_id=toolu_012345 agent_id=false agent_type=true check=not_found
lanes: pull event=PostToolUse tool_use_id=toolu_123456 agent_id=false agent_type=false check=main
lanes: pull event=PostToolUse tool_use_id=- agent_id=false agent_type=false check=main id_field=false
lanes: pull BLOCKED event=PostToolUse tool_use_id=- agent_id=false agent_type=false check=ambiguous id_field=true
lanes: pull event=Stop tool_use_id=- agent_id=false agent_type=false check=not_required
```

缺 ID 時，`id_field=false` 表示 daemon 收到的 HTTP 請求省略了 `tool_use_id` 欄位，
`true` 表示帶了欄位且值為 `null`。單看舊日誌的 `tool_use_id=-` 無法分辨這兩種情況。

| check | 判斷 |
|---|---|
| `main` | 找到主線 assistant 的同一筆工具呼叫 |
| `not_required` | `Stop` 或 `UserPromptSubmit` 可依原規則取件 |
| `subagent` | hook 已送出 `sub: true`，或缺 ID 且帶有 agent 欄位 |
| `missing_id` | ID 無效，或缺 ID 且缺少可供比對的完整工具名稱與輸入 |
| `missing_result` | 缺 ID，找到唯一相符的主線呼叫，但尚無對應結果 |
| `ambiguous` | 工具呼叫或結果無法唯一配對 |
| `no_transcript` | 尚無主線 transcript 路徑 |
| `unreadable` | 無法開啟或讀取主線檔案 |
| `not_found` | 讀取範圍內找不到符合條件的完整紀錄 |

查驗未通過時記為 `warn` 並標記 `BLOCKED`。`not_found` 本身無法區分落盤延遲、超出讀取範圍與其他來源的呼叫。

## 2026-12-20 Nestor #216518 的證據

環境為 Claude Code 2.1.332 互動模式、telegram-http 1.59.61。依 Nestor 提供的
`lanes/state.jsonl`，兩則 Joey 訊息都在主線同一輪 `2d72c50b…` 寫成 `bound`、
`via_pull: true`，wake 記為 `pulled into the running turn`。時間沿用原始紀錄。

| Telegram 與訊息 ID | queued | bound | 首次在主線看到 |
|---|---|---|---|
| 17623 · `m-mxw7k7yw-14c` | 18:57:25.594 | 18:57:30.974 | 19:21 執行 `/clear` 後以 `interrupted` 重新 offer，19:23 才收到 |
| 17628 · `m-mxw7opni-14h` | 19:00:55.134 | 19:00:55.298 | 19:03:47 與 17630 一起收到 |

主線 `cda37386…jsonl` 在 18:55:04.025 和 18:56:33.972 收到 17620、17622 時，
都有 `attachment hook_additional_context hookEvent=PostToolUse`，與各自的 `bound` 相差不到 50 ms。
17623、17628 綁定時沒有相應的主線 `PostToolUse`。附近的主線 `tool_result` 在
18:57:14、18:57:51、19:00:36，19:00:41 至 19:01:01 則在等待 API 回應。

背景 `subagents/agent-a5dcaeb80b8e943b5` 為 `requestShape=background`、`general-purpose`、
`opus`，每一列都有相同的 `promptId=2d72c50b…` 和 `isSidechain=true`。它在 18:57:31.191
有 Read 類結果，19:00:56.834 有 Bash 結果，首行為 `Sun Dec 20 19:00:55 UTC 2026`。
兩次時間都與綁定接近，但檢查的 13 份子 agent transcript 都沒有 `hook_*` 附件或這兩則訊息的文字。

回報者另在 Mac mini 以同版 `claude -p` 記錄 hook 輸入，前景與背景子 agent 的 Bash 都有
`agent_id`、`agent_type`。當晚互動模式的 hook 原始輸入仍未知，無法確定是否缺少欄位、經過其他路徑，
或哪個子 agent 實際看到了訊息。[回歸測試](../lanes-delivery-commit.test.ts) 用合成資料重現共用 prompt
且未帶 `agent_id` 的情況，驗證保留佇列、下一次主線取件以及 `Stop` 接手。
