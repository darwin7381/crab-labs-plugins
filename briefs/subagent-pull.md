# 任務：Joey 的訊息被交進背景子 agent，主線沒收到（交出去之前先確認是主線的工具呼叫）

## 一手證據（Nestor，12-20，Claude Code 2.1.332 互動模式，telegram-http 1.59.61）

### 日誌記錄
`lanes/state.jsonl` 裡兩則 Joey 訊息的紀錄：

| 訊息 | queued | bound（via_pull） | 標記 |
|---|---|---|---|
| tg 17623（m-mxw7k7yw-14c） | 18:57:25.594 | 18:57:30.974 | prompt_id = 主線這一回合 2d72c50b，wake 記 "pulled into the running turn" |
| tg 17628（m-mxw7opni-14h） | 19:00:55.134 | 19:00:55.298 | 同上 |

### 主線 transcript（cda37386…jsonl）
- 正常交進來的那兩則，都有 `attachment hook_additional_context hookEvent=PostToolUse`，時間跟 bound 差不到 50 ms：
  - 17620 在 18:55:04.025
  - 17622 在 18:56:33.972
- 17623 和 17628 在 bound 的時間點**沒有任何主線的 PostToolUse**：
  - 主線的 tool_result 在 18:57:14、18:57:51、19:00:36
  - 19:00:41–19:01:01 是主線的 API 請求
- 後來的情況：
  - 17628 到 19:03:47 才跟 17630 一起出現在主線
  - 17623 到 19:21 /clear 之後，以 interrupted 重新 offer，19:23 才進主線

### 背景子 agent
- 子 agent 是 `subagents/agent-a5dcaeb80b8e943b5`
  - meta：requestShape=background，general-purpose，model opus
  - transcript 每一列都有 promptId = 2d72c50b（主線的 prompt）、isSidechain=true
- 它的 tool_result 時間跟兩次 bound 對得上：
  - 18:57:31.191（Read 類輸出）
  - 19:00:56.834（Bash，輸出第一行是 `Sun Dec 20 19:00:55 UTC 2026`）
- 13 個子 agent 的 transcript 裡，沒有任何 `hook_*` attachment，也沒有這兩則的文字

### 程式現況
- `lanes-hooks/main-hook.py` 遇到 `agent_id` 會送 `sub: true`
- `lanes-main.ts` `mainEvent` 收到 sub 不 pull（002r）
- pull 只發生在 PostToolUse（和 Stop、UserPromptSubmit）

### 我在 Mac mini 的實測
- 用 2.1.332 `claude -p` 加一個記錄 hook 輸入的 PostToolUse hook，前景和背景子 agent 的 Bash 都**有** `agent_id`、`agent_type`
- 所以互動模式下這次為什麼沒被擋下，還沒有確證：可能是互動模式的背景 agent 沒帶 `agent_id`，也可能是別的路徑
- 不要假設，用下面的做法讓它不管原因都不會再發生

## 要做的
1. **交出去之前確認是主線的工具呼叫**：
   - main-hook.py 把 PostToolUse 的 `tool_use_id`（和 `agent_id`、`agent_type` 是否存在）一起送給 daemon
   - daemon 在 PostToolUse 要 pull 之前，確認這個 `tool_use_id` 出現在**主線 transcript**（`g.transcript_path`）裡 assistant 的 tool_use 區塊
   - 只讀尾巴、有上限，不要整份讀。heap-spike 分支的串流讀法可以參考
   - 不在主線的，或讀不到、確認不了的：不 pull，訊息留在 queued，等下一個確認過的邊界或 Stop
   - 寧可晚一步，不可交錯地方
2. **記錄**：每次 pull 在 daemon log 記一行：
   - 哪個 hook 事件、tool_use_id 前 12 字、有沒有 agent_id、確認結果
   - 被擋下的那種要特別標出來
   - 下次就能直接看到原因
3. **測試**（先寫會失敗的）：
   - 子 agent 的 PostToolUse（不帶 agent_id、prompt_id 跟主線一樣、tool_use_id 只在子 agent transcript）→ 不 pull、訊息還是 queued
   - 主線自己的 PostToolUse → 照常 pull
   - transcript 讀不到 → 不 pull，Stop 時照常交
4. 在 `docs/` 補一段說明，附上面的證據

## 分支
- 在 `~/codex-dev/state-store`（分支 state-store，HEAD 5a6bb1be）上做，小步 commit，不 push、不併 main

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不對任何人或 Onsen 送東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

  跑完要清掉
- 相關測試加全套，兩種 WAL 模式各一次

## 回報（最後一則，繁體中文）
- 改法
- 新的 log 長什麼樣
- commit
- 測試數字
