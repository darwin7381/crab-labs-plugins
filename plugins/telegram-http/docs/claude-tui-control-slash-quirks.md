# Claude TUI control-slash forwarding — quirks & gotchas

Channel-bot mode forwards a few slash commands (`/model`, `/effort`, `/clear`, `/agents`, …)
into the claude TUI's tmux session via `tmux send-keys`. Driving a live TUI blind (no
human at the keyboard) hits several non-obvious behaviors. Each item below was reproduced
empirically on the lab bot (2026-07-03) while fixing Joey's "換 model 後卡住" report.
Read this before touching `tmuxSendKeys` / `autoConfirmYesNoPicker` / `forwardSharedTuiSlash`.

## Connector `/model`

The connector accepts a Telegram command addressed to its own bot. Both Telegram and web commands with a
missing or pre-start send time get one reply asking the person to resend. The connector sends the acknowledgement
for `/model X` first, including the wait when the main is busy. A pull delivery waits for Onsen to accept this reply
before returning HTTP 200. The second reply reports the outcome. A claimed
Item runs the command once and closes on that claim, even if Onsen refuses the acknowledgement or the result.
Both replies use the connector sender's existing retries. An explicit HTTP 4xx ends that write.
Once Onsen accepts a message, its bridge owns Telegram delivery.

The main TUI must own a live MCP notification stream to this daemon and match its tmux pane. Lanes also checks
the main session ID. A window with synchronized input gets a refusal. tmux checks the option before every
command or picker key. On an empty prompt the connector types the command and Enter once. A complete quota dialog
allows the stop-and-wait choice. A model confirmation must show the complete requested target. The connector
reports drafts, other menus and uncertain identities. The startup watch only reads.

A successful native `/model` output with a newer timestamp updates `model_override`, including manual choices.
The registered tier clears a matching override. Verification accepts a newer success from the same session within
45 seconds of submission, including across JSONL replacement. Session scope restores the shared model default.
The keeper reads `model_override // model` when it launches the TUI. The older controls below apply to roamers
and other slash commands.

## 1. Input-box pollution — clear the draft first (Ctrl-U)

A control slash is typed **at the cursor**. If the user left an unsent draft in the TUI
input box, `send-keys "/model X" Enter` produces `<draft>/model X` and Enter submits the
**whole line as a CHAT MESSAGE** — the slash command never runs, the model doesn't change,
and to the user it looks stuck.

Fix: send `C-u` (clear-to-start) on its own `send-keys` call *before* typing the command
(`tmuxSendKeys(..., clearFirst=true)`). Verified: draft present → `/model` → draft cleared,
model switched cleanly, claude received no garbage.

## 2. `Escape C-u` in one send-keys call is an escape SEQUENCE, not two keys

The obvious "clear the line" is `Escape` then `Ctrl-U`. **Do not** put them in one call:
`tmux send-keys -t s Escape C-u` — the terminal reads `ESC` immediately followed by another
key as a single **escape sequence** (meta/alt), so the clear silently no-ops. (This was our
first, failed fix.) Send `C-u` **alone**. Also avoid a leading `Escape` entirely: at the
prompt it's unnecessary, and mid-turn `Escape` **interrupts** claude's running response.

## 3. The confirm picker appears LATE when claude is busy — poll long, in the background

With conversation history, `/model <id>` to a **different** model opens a
`Switch model? / ❯ 1. Yes / 2. No, go back` picker (and `/effort` similarly). Default cursor
is on Yes, so a bare `Enter` confirms it. Two traps:

- **Fresh conversation / same model → NO picker** (it just sets directly). So a smoke test on
  a brand-new TUI "passes" while real use with history sticks. Always test with history.
- **If claude was busy when the command landed, the picker shows up SECONDS later** (after the
  in-flight turn finishes). A short auto-confirm window (we had 3s) misses it → never
  confirmed → stuck forever. `autoConfirmYesNoPicker` polls ~25s. The caller must run it in
  the **background** (`void autoConfirmYesNoPicker(...)`) so the user's "✅ sent" reply is
  immediate — otherwise the no-picker path stalls the reply for the whole window.

## 4. `tmux capture-pane -p` is unreliable for claude's alt-screen TUI

Picker/overlay detection reads the pane via `capture-pane`. It sometimes returns the
underlying buffer (stale scrollback) rather than the live overlay, and occasionally blank.
Detection (`isYesNoConfirmPickerOpen`) is therefore best-effort — which is *why* #3 pairs a
generous poll window with a default-cursor-on-Yes assumption rather than trusting a single
capture. Never gate a destructive/irreversible keystroke on one capture-pane read.

## 5. `/input` must stay verbatim

`clearFirst` is opt-in and used only for the known control slashes. `/input` raw passthrough
must NOT clear or alter the payload — it exists to type arbitrary keystrokes verbatim.

## 6. (2.1.206) A slash typed MID-TURN is queued as a CHAT message, not executed

Claude 2.1.206 puts input typed during an active turn into the queued-messages buffer
(`Press up to edit queued messages`). The command executes only when the turn ends — and
if it then opens the confirm picker, any short fire-and-forget confirm window is long dead
⇒ picker stuck forever. This was the root cause of "換 model 幾乎都失敗" (production agents
are almost always mid-turn). Since 1.12.0 `runTuiSwitchCommand` therefore waits for IDLE
before typing, and keeps watching (extending the window while the queued-marker is visible)
until it can verify the outcome.

## 7. (2.1.206) Busy markers changed — keep `isClaudeBusy()` in sync

The footer is now `esc to interrupt` WITHOUT parens, spinner glyphs rotate through more
characters (`✶ ✳ ✻ ✢ …`), and the queued-state marker (`Press up to edit queued messages`)
is itself a busy signal. The old paren-only regex judged a mid-turn 2.1.206 TUI "idle".
New TUI versions keep adding spinner glyphs — when busy-detection misbehaves, capture a
live busy pane first and diff the markers.

## 8. Verify success against a PRE-TYPE baseline — stale scrollback false-confirms

The pane may still show an IDENTICAL old command echo + its old `Set model to …` result
from a previous switch. Anchoring on "the last occurrence of the command string" confirmed
a switch that had not happened (bitten in lab 2026-07-10). Rules: count `Set model/effort`
occurrences BEFORE typing and only accept an INCREASE as pane evidence; for `/model <id>`
prefer the filesystem signal (`~/.claude/settings.json` `model` flips the moment the switch
applies — claude persists the choice globally).

## 9. (2.1.322) `/effort` saves a per-model default in the GLOBAL settings.json

`/effort <level>` writes `modelSettings["<canonical model>"].effortLevel` in
`~/.claude/settings.json`, which every TUI on the machine reads. A TUI on that model with no
`/effort` of its own inherits the level on its next settings reload. `max` is session-only and
writes nothing. `auto` deletes the key and leaves `"<model>": {}`. `/model <id>` writes only
`model`. The level picked in a session lives in memory and survives a settings change until
the model changes. Since 1.27.8 the plugin puts the effort fields back after the switch
(scope=session); see CHANGELOG 1.27.8.

The settings file therefore no longer says what a session runs. The effort a session actually
sent is the `effort` field on its assistant records in the transcript. `/effort auto` answers
`Effort level set to auto`, not a `Set …` line.

## 10. Claude Code 2.1.332 的「⚡ 立即執行」

2026-11-29 在拋棄式 tmux 執行 Claude Code 2.1.332。連接器透過 MCP 辨識主對話，每次 tmux 操作都指定該次測試的 `-S` socket。模型 API、Onsen 和 Telegram Bot API 由 127.0.0.1 上的測試程式回應。Claude Code 自己執行 Bash，在 45 秒的 sleep 前後各寫一個記號，並寫出主對話的 JSONL。

| 操作 | 主 pane 實際收到的鍵 | 原生行為與連接器回覆 |
| --- | --- | --- |
| Bash 執行中送 `/clear` | `/clear`、`Enter`。按鈕後一次送 `C-x C-s` | Claude 顯示 `⎿  Queued · ctrl+x ctrl+s to send now`。連接器送「/clear 已排隊，正在等這個回合結束」和按鈕。按下後 1.05 秒收到「✅ 主對話已清除。它還查得到之前的對話。」 |
| Bash 執行中選 Fable 5.2，再按立即執行 | `/model claude-fable-5-2`、`Enter`。有 `Switch model?` 確認框時，在核對 `Yes, switch to Fable 5.2` 後再送一次 `Enter` | 等待訊息是「正在換成 claude-fable-5-2，正在等這個回合結束」。Claude 直接顯示 `Set model to Fable 5.2 and saved as your default for new sessions`。Bash 做完 45 秒，前後記號都在。45 秒驗證窗結束後回「沒換成，畫面上是空白輸入框，剛才顯示「Set model to Fable 5.2 and saved as your default for new sessions」」。 |
| 同樣在 Bash 執行中選 Fable 5.2，讓回合自然結束 | 回合結束後才送 `/model claude-fable-5-2`、`Enter`。確認框照目標處理 | 主對話寫出 `<command-name>/model</command-name>` 和 `<local-command-stdout>Set model to …</local-command-stdout>`，回「✅ 主對話已切換為 claude-fable-5-2」。此時再按舊按鈕回「已經處理」。 |

`/clear` 的舊 transcript 依次記下 `enqueue`、`dequeue`、Bash 的錯誤結果及 `[Request interrupted by user for tool use]`。Bash 只有開始記號。同一個 PID、同一格 pane 的新 session 寫出 `<command-name>/clear</command-name>`，以及用 `parentUuid` 連回該命令的 `system/local_command` 空 stdout。這次原生快捷鍵中斷了執行中的前景工具，連接器送出的按鍵中沒有 Esc。

回合中直接切模型時，後續主對話的 assistant 記錄確實使用了 `claude-fable-5-2`。這次操作在 JSONL 中沒有 `/model` 入列或命令成功紀錄，連接器也沒有送 `C-x C-s`。畫面文字只用來說明當時為何無法回 ✅。切模型仍以主對話的原生命令成功紀錄更新 `model_override`。

兩個測試帳號都已配對，送件人也與該連接器的 owner 不同。另一人按兩種等待按鈕都收到「只有送這條指令的人可以按」。送件人第一次收到「已送出：⚡ 立即執行」，第二次收到「已經處理」。

### 2.1.332 回合中直接換模的驗證

按下「⚡ 立即執行」時，連接器記下主對話和 JSONL 位置。Claude 下次在主對話送出模型請求時，JSONL 的 `api-request` 帶有 `querySource: repl_main_thread`、`id` 和 `params.model`。assistant 的 `requestRef` 對應這個本機請求 ID。驗證器核對兩筆的 session、時間與模型，並在原 PID、原 pane 仍綁定時回覆。若先出現不符的主請求，後續請求不能替它補證。等候自然結束或跨 `/clear` 到新 session 時，原本的 `/model` 和 `Set model to …` 紀錄仍可確認切換。

實測在獨立 PTY 執行 Claude Code 2.1.332，連接器讀取該 PTY 的畫面並送鍵。模型 API 在程序內模擬，測試直接觸發等待按鈕的回呼；Claude 自己執行 8 秒 Bash、寫入 JSONL 和隔離的全域設定。

| 操作 | 主對話證據 | 連接器結果 |
| --- | --- | --- |
| 工具中按立即執行 | 下一筆主請求與對應的 assistant 都是 Fable 5.2 | ✅ 主對話已切換為 claude-fable-5-2 |
| 讓工具自然結束 | `/model` 和 `Set model to Fable 5.2` | ✅ 主對話已切換為 claude-fable-5-2 |
| 工具中按立即執行，API 回傳另一個模型 | 主請求指定 Fable 5.2，對應的 assistant 是 Sonnet 5.5 | 45 秒驗證窗到期，回「沒換成」及「請再送一次 `/model claude-fable-5-2`」 |

三次完成時，`settings.json` 的 `model` 都已還原為原來的 Sonnet 5.5。工具若超過驗證窗仍未返回，畫面上的成功提示只用於描述現況。
