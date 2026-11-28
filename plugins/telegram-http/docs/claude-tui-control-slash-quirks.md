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

The workspace's `.cc-agent.json` stores Joey's assigned tier in `model`. The return button and the message `回到登記` select the tier at the time of the request, or the CLI default when no tier is registered. Telegram first saves the complete job, its writer version, target and original Onsen message number in the connector state directory. It then stamps the manifest with the decision time and identity. The supervisor continues to read the last confirmed `model_override // model` while the request is pending. Only matching evidence from the main transcript after submission commits the override. A confirmed return or an alias resolving to the registered tier clears it. A requested `[1m]` needs explicit window evidence for this switch. Both inputs store the base model for restart.

Telegram choices in the same second use the original numeric Onsen message numbers. A button needs the resolution time of the actual press. Its Action ID, creation time and delivery sequence cannot order it against a text message. If the order is uncertain, the connector holds the pane and asks Joey once to choose again. A superseded Telegram request receives a final outcome.

At startup the manifest supplies the initial confirmed selection. A difference proven by the main transcript produces one notice naming the agent, live model, tier and override. A pending Telegram job from an earlier writer version is retired with one request to resend. The same writer can resume a complete job on either side of the manifest write. A manifest message number without its job or a completion record produces one recovery notice. The separate usage-limit rule continues to choose **Stop and wait for limit to reset**.

A Telegram request waits for a busy turn, draft, recent terminal input, open menu or missing main pane, with one notice at the first blocker. A model command sent to the bound pane retains its confirmation marker while Claude draws the question. Enter requires a fresh matching question, Yes cursor and target. Evidence of another menu, command or keystroke, or a change of binding, ends that authority. An unverifiable confirmation that blocks further progress produces a separate handoff naming the current screen. After two unconfirmed submissions, the 15-second deadline also works while the pane is offline. The connector saves the failure notice and original delivery receipt in `model-reconcile.json`. Later proof can update the confirmed selection without a second terminal notification.

Terminal commands are silent on Telegram. The connector recognizes a fresh manual command or a command it already observed pending before restart, and pairs it with its own successful output or a subsequent matching main-thread call. A terminal keystroke cannot establish the origin of a delayed command. If an unresolved connector send also explains it, the connector preserves the confirmed decision and reports the conflict.

Ordinary control waits for a uniquely identified live main pane, including when a registry file for a possible main is incomplete. A screen Action keeps the original pane, session, question and ordered choices. During a wait it can observe that pane without sending keys. If it loses continuity of the question it cancels the Action and asks for a fresh choice. Each key still requires the original binding and question.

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
