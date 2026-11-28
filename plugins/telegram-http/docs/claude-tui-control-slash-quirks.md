# Claude TUI control-slash forwarding — quirks & gotchas

Channel-bot mode forwards a few slash commands (`/model`, `/effort`, `/clear`, `/agents`, …)
into the claude TUI's tmux session via `tmux send-keys`. Driving a live TUI blind (no
human at the keyboard) hits several non-obvious behaviors. Each item below was reproduced
empirically on the lab bot (2026-07-03) while fixing Joey's "換 model 後卡住" report.
Read this before touching `tmuxSendKeys` / `forwardSharedTuiSlash`.

## 1. Model switches wait for an empty input box

Claude inserts tmux input at the cursor. Appending a slash to a draft can submit the whole line as a chat message. Both fixed and personal model controls wait for two idle samples, inspect the rendered input box (including wrapped text and dim suggestions), and recheck the pinned pane before typing. A draft belongs to its author. The connector leaves it for them to finish. Recent input from a tmux client also pauses the switch for two minutes, including after detaching.

## 2. `Escape C-u` in one send-keys call is an escape SEQUENCE, not two keys

The obvious "clear the line" is `Escape` then `Ctrl-U`. **Do not** put them in one call:
`tmux send-keys -t s Escape C-u` — the terminal reads `ESC` immediately followed by another
key as a single **escape sequence** (meta/alt), so the clear silently no-ops. (This was our
first, failed fix.) Send `C-u` **alone**. Also avoid a leading `Escape` entirely: at the
prompt it's unnecessary, and mid-turn `Escape` **interrupts** claude's running response.

## 3. Switching a registered agent

The workspace's `.cc-agent.json` stores Joey's assigned tier in `model`. A Telegram choice writes `model_override` and its UTC `model_decided_at` together. Choosing the registered ID clears the override immediately. Choosing an alias that resolves to the registered model clears it upon transcript confirmation. The return button and the exact message `回到登記` read the tier when the request arrives. With no tier, returning selects the CLI default. A clear retains its decision timestamp, including when the override was already absent. Telegram messages in the same second are ordered by their original numeric Onsen message IDs. An Action needs the resolution time of that exact press. An undated or superseded press asks the owner to choose again. Both Telegram and tmux keep a requested `[1m]` window in the current CLI session and store the base model for restart.

The supervisor's launch expression is `jq -r '.model_override // .model // empty' "$manifest"`. An empty result leaves the model flag unset. At startup and during polling, a confirmed difference between the main and the effective selection produces one owner notice identifying the agent, observed model, tier and override. The connector remembers the discrepancy across restarts and leaves the pane alone. On startup the manifest supplies the initial selection. The connector uses the existing main transcript as evidence of the live model and starts considering new terminal commands at the startup boundary.

An explicit Telegram request can wait for a turn, draft, recent keystroke, menu or missing main pane. The owner gets one waiting notice at the first blocker. After submission, the connector can answer its own model confirmation on the same pane. Enter requires the model question, the selected Yes option and its matching model label. An unnamed or conflicting target in this dialog gets Escape and a failure notice. A later tmux key or paste consumes the submitting command’s confirmation marker. Terminal activity, a return to the prompt, local command output, a main rebind and a connector restart also end automatic confirmation. The owner handles a dialog whose origin is uncertain. Ordinary commands wait for a positively identified main pane. A screen Action records the original main, pane, question and ordered labels and checks them again while applying the choice.

A matching local `/model` command and its own successful output, or a later main-thread API call, confirms the active model. A pinned date requires evidence of that date. A confirmed manual selection uses its command time to update the override. Telegram uses the originating message or button decision time when available. The connector records its own submissions by session, transcript offset and time before sending keys. Delayed output retains that provenance across daemon restarts. A later terminal command with evidence of human input on the original pane can take over. If an old unrecorded send could explain it as well, Joey receives a conflict notice and the manifest retains the current decision. A terminal command awaiting its own output or a later main-thread call produces one waiting notice.

Fifteen seconds after the second unconfirmed submission, the connector stops sending keys even if the pane has disappeared or become busy. It saves the failure notice in `model-reconcile.json` in the connector state directory, retries with the original message key or receipt, and includes `/restart` in the notice. A subsequent main record can still confirm the model. An explicit `/restart` checks the supervisor before closing the session. The confirmed result and any outstanding delivery receipt are checkpointed separately from the active switch. The connector follows held deliveries by their original Onsen message ID.

## 4. Usage limit menus and the usage-wall reader

The lanes owner checks the pane every second. The connector's model executor performs this check on agents with lanes disabled. Both select only **Stop and wait for limit to reset**. The driver rereads the live cursor and option label before pressing Enter. An unrecognized passive option or a menu that remains stuck goes to the ordinary menu handler for an owner choice.

When the main transcript confirms a switch, the connector atomically replaces `~/.claude/usage-wall/<tmux key>.model.json` once. It uses the same `wallKey(tmux)` and `USAGE_WALL_DIR` override as the wall state file. The `model` field holds the API model ID, including an explicitly pinned snapshot. The source is `tg-model` for Telegram or `tmux-model` for a confirmed manual command.

```json
{"model":"claude-opus-5-5","at":"2026-11-28T09:00:00.000Z","source":"tg-model"}
```

`at` is the timestamp of the confirming transcript record in ISO 8601 UTC. It stays fixed across idle polls, repeated requests for the active model, and delivery retries. A later explicit switch back can publish a new confirmation time. The keeper uses the fact only when `at` is strictly later than the most recent wall. The keeper reads this file for switch notifications. If a later main request contradicts the published model, the connector withdraws the obsolete fact and reports the discrepancy.

## 5. `/input` must stay verbatim

`clearFirst` is opt-in and used only for the known control slashes. `/input` raw passthrough
must NOT clear or alter the payload — it exists to type arbitrary keystrokes verbatim.

## 6. (2.1.206) A slash typed MID-TURN is queued as a CHAT message, not executed

Claude 2.1.206 puts input typed during an active turn into the queued-messages buffer
(`Press up to edit queued messages`). The command executes only when the turn ends — and
if it then opens the confirm picker, any short fire-and-forget confirm window is long dead
⇒ picker stuck forever. This was the root cause of "換 model 幾乎都失敗" (production agents
are almost always mid-turn). The connector waits for a stable, empty input box and retains the pending decision across daemon restarts.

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
