# 主線在 PostToolUse 取件前如何確認工具呼叫

同一個 session 裡的背景子 agent 能沿用主線的 `prompt_id`。當主線有可交付的訊息時，
[daemon](../lanes-main.ts) 只在[主線 transcript](../lanes-turn-transcript.ts) 的 assistant
訊息中找到完全相同的 `message.content[].type = "tool_use"` 和 `id`，才允許該次
`PostToolUse` 取件。比對用完整的 `tool_use_id`，日誌只留前 12 字。

- [main-hook.py](../lanes-hooks/main-hook.py) 轉送 `tool_use_id`，並用 `has_agent_id`、
  `has_agent_type` 記錄欄位是否存在。有 `agent_id` 的子 agent 照舊走 `sub: true`，
  不附工具輸入、輸出或 transcript 路徑。缺少子 agent 標記的呼叫仍須查驗。
- daemon 使用已登記的 `g.transcript_path`。`PreToolUse`、`PostToolUse` 都不能指定或改寫這個路徑，
  包括 daemon 漏接 `SessionStart` 後，第一個收到的事件就是工具 hook 的情況。
- 從檔尾往前最多讀 1 MiB，每次最多 64 KiB。沿用 [linesBack](../transcript-lines.ts)，
  略過未換行、跨出範圍、達 256 KiB 或無法解析的列。排除側鏈、帶有子 agent 標記、
  與主線 session 或本輪 prompt 衝突的紀錄。文字引用、工具參數和 `tool_result` 都不能證明呼叫來自主線。
- 若無法確認，訊息維持 `queued`，不寫 `via_pull` 或取件喚醒紀錄，也不預取信箱和提及資料。
  下個通過查驗的工具呼叫或 `Stop` 可以照常交付。若工具紀錄尚未落盤或已超出讀取範圍，訊息就會晚一步送達。
  `UserPromptSubmit` 仍可在新提示接手時一併帶回中斷的工作。

## 如何讀 daemon 日誌

每次嘗試取件記一行。以下使用示意 ID，省略時間、層級和 pid。日誌中的 `agent_id` 和
`agent_type` 是欄位存在與否，`check` 表示是否准許進入交付流程。實際綁定仍以狀態庫的 `bound` 為準。

```text
lanes: pull BLOCKED event=PostToolUse tool_use_id=toolu_012345 agent_id=false agent_type=true check=not_found
lanes: pull event=PostToolUse tool_use_id=toolu_123456 agent_id=false agent_type=false check=main
lanes: pull event=Stop tool_use_id=- agent_id=false agent_type=false check=not_required
```

| check | 判斷 |
|---|---|
| `main` | 找到主線 assistant 的同一筆工具呼叫 |
| `not_required` | `Stop` 或 `UserPromptSubmit` 可依原規則取件 |
| `subagent` | hook 已送出 `sub: true` |
| `missing_id` | 缺少有效的工具 ID |
| `no_transcript` | 尚無主線 transcript 路徑 |
| `unreadable` | 無法開啟或讀取主線檔案 |
| `not_found` | 讀取範圍內找不到符合條件的完整紀錄 |

後五種記為 `warn` 並標記 `BLOCKED`。`not_found` 本身無法區分落盤延遲、超出讀取範圍與其他來源的呼叫。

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
