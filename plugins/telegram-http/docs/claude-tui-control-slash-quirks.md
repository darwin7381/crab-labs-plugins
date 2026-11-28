# Claude TUI control-slash forwarding — quirks & gotchas

Channel-bot mode forwards a few slash commands (`/model`, `/effort`, `/clear`, `/agents`, …)
into the claude TUI's tmux session via `tmux send-keys`. Driving a live TUI blind (no
human at the keyboard) hits several non-obvious behaviors. Each item below was reproduced
empirically on the lab bot (2026-07-03) while fixing Joey's "換 model 後卡住" report.
Read this before touching `tmuxSendKeys` / `forwardSharedTuiSlash`.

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

## 3. Switching a registered agent

The workspace's `.cc-agent.json` stores the tier Joey assigned in `model`. Only a human edits that field. Telegram `/model X` atomically sets `model_override`. Choosing the assigned tier removes the override field. The `回到登記（Y）` button and the exact message `回到登記` both look up the tier when the request arrives, including changes made after the menu opened. With no assigned tier, clearing the override restores the CLI default.

The supervisor's launch selection is `jq -r '.model_override // .model // empty' "$manifest"`. An empty result leaves the model flag unset. The connector uses the same precedence when the main diverges and when retrying a pending switch after a restart. The connector waits for the current turn to end and checks the input box again after clearing the draft. It accepts the Yes row for the requested model in both the older `Switch model?` dialog and the cached-conversation dialog in 2.1.332. A fresh conversation may apply the switch immediately.

The main session's JSONL transcript confirms the active model. An executed local `/model` followed by its own matching `Set model to …` output is enough to confirm while messages are held at a usage limit. A later main-thread `api-request.params.model` or `assistant.message.model` also identifies the current model. The latest main call supersedes an earlier command result. Each Telegram submission records its position in the transcript so old commands, including ones in the same millisecond, cannot acknowledge a new request.

A confirmed manual `/model` in tmux sets or clears the same override. An uncommanded change in the main transcript triggers a correction to the override if present, otherwise to the assigned tier. After two unconfirmed submissions the connector uses the supervised `/restart` path and waits for evidence from the restarted main. A pending switch survives a daemon restart.

## 4. Usage limit menus and the usage-wall reader

The lanes owner checks the pane every second. The connector's model executor performs this check on agents with lanes disabled. Both select only **Stop and wait for limit to reset**. The driver rereads the live cursor and option label before pressing Enter.

When the main transcript confirms a switch, the connector atomically replaces `~/.claude/usage-wall/<tmux key>.model.json` once. It uses the same `wallKey(tmux)` and `USAGE_WALL_DIR` override as the wall state file. The `model` field holds the API model ID, including an explicitly pinned snapshot. The `source` is `tg-model` for Telegram, `tmux-model` for a confirmed manual command, or `revert-to-registration` for a correction to the effective model, including an active override.

```json
{"model":"claude-opus-5-5","at":"2026-11-28T09:00:00.000Z","source":"tg-model"}
```

`at` is the timestamp of the confirming transcript record in ISO 8601 UTC. It stays fixed across idle polls, repeated requests for the active model, and delivery retries. A later correction back to the same model gets its own confirmation time. The keeper uses the fact only when `at` is strictly later than the most recent wall. The keeper reads this file for switch notifications. If a later main request contradicts the published model, the connector withdraws the obsolete fact while it restores the effective model.

## 5. `/input` must stay verbatim

`clearFirst` is opt-in and used only for the known control slashes. `/input` raw passthrough
must NOT clear or alter the payload — it exists to type arbitrary keystrokes verbatim.

## 6. (2.1.206) A slash typed MID-TURN is queued as a CHAT message, not executed

Claude 2.1.206 puts input typed during an active turn into the queued-messages buffer
(`Press up to edit queued messages`). The command executes only when the turn ends — and
if it then opens the confirm picker, any short fire-and-forget confirm window is long dead
⇒ picker stuck forever. This was the root cause of "換 model 幾乎都失敗" (production agents
are almost always mid-turn). The connector waits for a stable input box and continues watching the effective model across turns and restarts.

## 7. (2.1.206) Busy markers changed — keep `isClaudeBusy()` in sync

The footer is now `esc to interrupt` WITHOUT parens, spinner glyphs rotate through more
characters (`✶ ✳ ✻ ✢ …`), and the queued-state marker (`Press up to edit queued messages`)
is itself a busy signal. The old paren-only regex judged a mid-turn 2.1.206 TUI "idle".
New TUI versions keep adding spinner glyphs — when busy-detection misbehaves, capture a
live busy pane first and diff the markers.

## 8. Reading and driving the main pane

The connector binds the registered Claude PID to its tmux pane and targets that `%pane_id` for captures, keystrokes and limit menus. It verifies the pane PID and session name on each capture. Changing the active split or window leaves that binding intact. If the registered pane disappears or the main session is ambiguous, keystrokes wait.

A complete quota footer immediately below the input box can prompt an earlier transcript poll. A bare model name, translated picker, wrapped prose or old command echo supplies no model evidence. The connector sends the owner one confirmed result with a stable Onsen message key.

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
