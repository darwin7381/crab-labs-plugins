## 1.59.72 — 2026-12-26

- Match tmux session names exactly so a missing session cannot redirect reads, input or shutdown to a longer name.

## 1.14.7 — 2026-12-22

- The daemon holds a kernel lock on its local `STATE_DIR` until exit, using an exclusive SQLite transaction on `bot.lock.guard` and `bot.lock.flock` where flock is available. Stop the old daemon completely before upgrading or rolling back.

## 1.14.6 — 2026-11-28 (WO-168 item 8)

- The busy and resume-list checks read the telegram daemon's status record (`/healthz`, `onsen.status`) when `CHANNEL_BOT_STATUS_URL` is set and the record's look is under 5 s old; otherwise as before. Nothing sets that env today.

## 1.14.5 — 2026-11-17

- **A request without an `Authorization` header now gets 503, not 403.** Same fix as telegram-http 1.32.1 (see its entry): a token-less 401 or 403 makes Claude Code cache "needs auth" machine-wide under the server name, and sessions started within 15 min then skip the server. A wrong token still gets 403. Tests 35/0.

## 1.14.4 — 2026-11-13

- **`/effort` no longer changes the effort of every other agent on the machine.** Same bug and same fix as telegram-http 1.27.8 (see its entry for the CLI evidence). claude's `/effort` saves the level in the global `~/.claude/settings.json` as `modelSettings["<model>"].effortLevel`, so every TUI on the machine running that model inherited it. With scope=session (the default; opt out with `CHANNEL_BOT_MODEL_SCOPE=global`), the plugin snapshots `effortLevel` and `modelSettings` before it types `/effort`, and writes the effort fields back after the switch: on ✅, and also when it is unconfirmed or errors. Entries the TUI created are removed again, not left as `{}`. Other keys are not touched. The write is atomic (temp file + rename, mode kept).
  - This copy has never restored the global `model` after `/model` (telegram-http has since 1.12.x); that is unchanged here. Only `/effort` is scoped.
  - **`/effort auto` is confirmed** from the transcript ("Effort level set to auto") instead of timing out after 45 s with the key deleted.
  - Tests: `effort-scope.test.ts`, kept in sync with telegram-http's minus its picker cases (Discord has no bare-`/effort` picker). 32/32.

## 1.14.3 — 2026-11-12

- **`/kill_stuck` kills only this bot's own TUI.** It ran `pkill -9 -f 'claude.*--channels plugin:discord-http'`: every TUI that loads discord-http matches that pattern, so one `/kill_stuck` from Discord could SIGKILL every such agent on the machine. telegram-http fixed the same bug in 1.27.5 (research btcc 8863); this copy was missed. It now kills only the claude process in its own tmux pane (`ownClaudePids()`, shared with `/status`).
- **`/status` shows this bot's own TUI pid** instead of the first TUI `pgrep -f` listed.
- **`/model` no longer reports ✅ for a switch that never ran (research btcc 9070).** Same bug and same fix as telegram-http 1.27.7: the session transcript is the primary evidence; the screen check re-checks the picker after 1.2 s and only accepts a Set line under this command's own echo; settings.json counts only when the switch changes it. The confirm picker is now Entered only when it carries this command's keyword (`Switch model?` / `effort`), as telegram-http has done since #9.
  - Tests: `model-switch.test.ts`, kept in sync with telegram-http's.

## 1.14.2 — 2026-11-12

- **`/model` picker shows the current models (Joey TG 7059 "Fable都出到5.2了").** The list was Fable 5.1 / Opus 5.5 / Sonnet 5 / Haiku 4.5. It is now **Fable 5.2 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5**, matching platform.claude.com's models overview, with each row replacing its older version. Fable 5.2 needs Claude Code ≥ 2.1.321: on 2.1.281 the TUI answers `unrecognized_model`. The fleet moved to 2.1.322 the same day. Older ids still work when typed as `/model <id>`.

## 1.14.1 — 2026-11-06

- **MCP server instructions fit Claude Code's 2048-character cap.** The Discord block was 2,143 chars and cut off in the middle of the /discord:access prompt-injection refusal. Rewritten to 1,569 chars with every rule kept; a comment above the array records the cap. A running TUI keeps the old text until its next session start.

# Changelog

## 1.14.0 — 2026-10-20

- **Loopback MCP token on `/mcp`.** Same mechanism as telegram-http 1.26.0 (see its changelog). A per-port token lives in `~/.claude/agent-inbox/mcp-tokens/<port>`. The TUI presents it through `headersHelper` (`mcp-auth-header.sh`). Mode is report-first unless `MCP_REQUIRE_TOKEN=1`, and `/healthz` gains `mcp_auth`. This closes the hole where another uid or a host-network container could reply as this Discord bot.
- `plugin.json` version is aligned (1.14.0) so that `claude plugin update` refreshes the cached `.mcp.json`. Tests 8/8.

## 1.13.6 — 2026-10-19

- **No deployment-specific defaults (chiron 5630)**: same machine-config loader as telegram-http 1.24.14 (`fleet-config.ts`, `~/.config/crab-labs-plugins/env`, plist env wins). `CHANNEL_BOT_WRAPPER_LABEL` has no built-in default any more; unset → `/restart` reports it cannot confirm a respawn instead of kickstarting a guessed label. Docs no longer carry internal links or launchd labels.

## 1.13.5 — 2026-10-04

- **Dead SSE sessions reclaimed under Bun**: same `req.socket 'close'` bridge as telegram-http 1.24.8 (identical SSE handler; see that entry for the lab reproduction and evidence). Rides the same wave as 1.13.4.

## 1.13.4 — 2026-10-04

- **pending GC no longer destroys undelivered messages (chiron 3947)**: same fix as telegram-http 1.24.7 — entries older than 7 days or past the 1000-file cap move to `inbox/undeliverable/gc-<file>` with a `warn` log instead of a silent `rmSync`. (discord-http has no ops-alert pipeline; the warn line is the signal.)

## 1.13.3 — 2026-09-24

- **/model picker: Opus 5 row → Opus 5.5 (Joey 6414)**: mirror of telegram-http 1.24.6; needs CLI ≥2.1.281.

## 1.13.2 — 2026-09-04

- **Fable 5 row removed from the /model picker (Joey 6392)**: mirror of telegram-http 1.24.3 — Fable 一律 5.1; `/model claude-fable-5` still reachable manually.

## 1.13.1 — 2026-09-04

- **/model picker offers Fable 5.1 + Opus 4.8 row replaced by Opus 5 (Joey 6383)**: `DEFAULT_MODEL_CHOICES` was frozen at Fable 5 and still carried Opus 4.8, which telegram-http's picker dropped back when Opus 5 superseded it (Joey 5461) — the two pickers had drifted. Now aligned: ✨ Fable 5.1 (needs CLI >=2.1.251; fleet on 2.1.259 since 2026-09-03) on top, 🏺 Opus 5 replacing 4.8 (4.8 still reachable via `/model claude-opus-4-8`).

## 1.13.0 — 2026-07-10

DC adaptation of [telegram-http 1.13.0](../telegram-http/CHANGELOG.md)'s
inbound-context work, mapped to Discord semantics. Attribute reference:
[docs/inbound-message-context.md](docs/inbound-message-context.md).

### Added — reply / forward context in inbound <channel> meta

Same complaint as TG (Joey: "Reply 或 forward 的時候沒有帶有根訊息、檔案和發送
者資訊?"), worse on DC: a reply arrived as a bare standalone message (root
text/sender/files invisible), and a FORWARD arrived as a completely **empty**
body — Discord puts forwarded content in `message_snapshots`, which the old
handler never read. New meta (sanitized, excerpts capped 200 chars):

- `reply_to_message_id` / `reply_to_user` / `reply_to_user_id` /
  `reply_to_text` — the replied-to root (text or media label, via
  `fetchReference()`; id alone survives a deleted root)
- `reply_to_attachment_count` / `reply_to_attachments` — root files; agent
  pulls them with `download_attachment(chat_id, reply_to_message_id)`
  (pull-by-id replaces TG's `attachment_origin="reply"` smuggling)
- `forward_origin` (user|bot|webhook|**unknown** — Discord snapshots omit
  the original author by design; resolution is a best-effort source-message
  fetch that works when the bot can read the source channel) +
  `forward_from` / `forward_from_id` / `forward_channel` /
  `forward_channel_id` / `forward_guild_id` / `forward_message_id` /
  `forward_date` / `forward_attachment_count` / `forward_attachments`
- forward body = snapshot content (or a media label) instead of ''
- `download_attachment` falls through to snapshot attachments, so
  downloading a forwarded file "just works" on the forward message id
- No `reply_quote` (Discord has no partial-quote) and no `media_group_id`
  (DC multi-attachment is natively one message) — documented in the doc.

### Added — sticker / poll rendering (previously an empty body)

Sticker-only and poll messages delivered `content=''` (nothing for the agent
to see). Now rendered as `(sticker: <names>)` / `(poll: <question>)` bodies
with trusted meta copies (`sticker_count`/`stickers`, `poll`) — an in-content
label alone is forgeable. Voice-message/GIF uploads were already covered by
the attachments list (no DC animation/location/contact message types exist).

Verification: strict tsc clean + daemon smoke-boot; NOT lab-tested against a
live Discord bot (no DC lab bot on this machine) — see the doc's verification
note for the untested sub-shapes.

## 1.12.0 — 2026-07-10

Ported from [telegram-http 1.12.0](../telegram-http/CHANGELOG.md) (version jump
1.6.x → 1.12.0 re-aligns with the companion plugin, same convention as the
1.2.x → 1.5.0 jump). The TG side of this logic was reproduced + verified on
lab bots 2026-07-10; the DC port is the same orchestration code verbatim
(shared tmux/claude-TUI mechanics, protocol-independent), verified here by
strict typecheck + unit tests + daemon smoke-boot — **not** re-tested against
a live Discord bot (no DC lab bot exists on this machine).

### Fixed — /model & /effort "幾乎都失敗" on claude 2.1.206

A control slash typed while claude is MID-TURN is queued as a CHAT message
("Press up to edit queued messages"); when the turn ends the queued command
opens the "Switch model?" confirm picker after the old ~3s fire-and-forget
auto-confirm window (DC's was even shorter than TG's 25s) is long dead →
picker stuck forever. `runTuiSwitchCommand` now waits for idle BEFORE typing
(≤10min; dismisses leftover confirm pickers), types with Ctrl-U draft-clear,
Enter-confirms the picker whenever it appears, and VERIFIES the switch took
effect. `isClaudeBusy()` updated for 2.1.206 markers (paren-less
`esc to interrupt`, new spinner glyphs, queued-state marker).

### Added — real switch-outcome notification

Immediate reply only says sent/scheduled; a follow-up reports the VERIFIED
outcome: ✅ with evidence (global settings.json `model` flip, or a fresh
"Set model/effort …" pane line counted against a pre-type baseline so stale
scrollback can't false-confirm), or ⚠️ "sent but unconfirmed" with pane tail.
Confirmed /model switches also warn the value became the machine-wide global
default.

### Added — bare /model tap-to-pick buttons with current-model marker

DC previously had NO bare-`/model` picker (usage text only). Ported the TG
inline keyboard (`modelChoices()`, `CHANNEL_BOT_MODEL_CHOICES` env override)
including the 1.12.0 current-model marker: `✅ <label>（目前）` on the active
model + a `目前模型: <id>（source）` line. Detection, newest wins: last
confirmed switch (state file, DISCORD_STATE_DIR first) → newest assistant
record's `message.model` in the current session jsonl → global settings.json
default. `model:<value>` button callbacks are validated (id-charset regex)
and routed through the same busy-safe /model path.

### Fixed — roamer takeover killed the target tmux & kicked attached humans

`/roam` takeover of an existing-but-unbridged tmux did `tmux kill-session`
(iron-rule violation: never touch attached sessions). Now uses
`tmux respawn-pane -k` — only the pane process is replaced; the session and
any attached client survive; relaunched claude joins the bridge with
`--resume` continuity.

### Changed — roamer /restart & /kill_stuck = full target restart with auto reconnect

Both now do a FULL restart of the roamer-managed target from persisted
metadata (tmux/cwd/session_id in the roamer state file): kill + recreate the
SAME-NAMED tmux (tmux itself may be the wedged part; dead targets are
rebuildable — no early-out on a missing tmux), relaunch a bridged claude with
`--resume`, auto re-bridge, keep chatting — no re-/roam needed.

### Added — /codexgate command

`/codexgate` types `/codex:setup --enable-review-gate` into the attached
claude — channel-bot and roamer modes. Same busy-safety as /model plus a
verified follow-up (fresh pane-echo evidence vs a pre-type baseline).

## 1.6.5 — 2026-07-03

### Added — auto-reclaim pre-fix log bloat on daemon start (no manual script)

1.11.1/1.6.4 capped FUTURE growth but a machine that already accumulated a giant
server.log still had to be truncated by hand — which nobody would remember to do.
Now `reclaimBloatedLogsOnStartup()` runs on every daemon start: it rotates an
oversized live log and DELETES any archive far larger than a healthy rotation
(a real archive is <= ~cap; a multi-GB one is pre-fix accumulation). So any machine
just does `git pull` + daemon restart and the disk space comes back automatically.
Verified: planted a 60MB server.log → daemon start → reclaimed to 4KB, no archives.

## 1.6.4 — 2026-07-03

### Fixed — server.log self-rotation (prevents unbounded growth / disk-fill)

server.log had no size cap and grew unbounded — one host's hit **14GB** and filled
the disk (631MB free). Added in-plugin rename-rotation in `log()`: past 20MB the
current log rotates to `.1`/`.2` (keeps 2 archives), checked every 200 log calls.
Since `appendFileSync` reopens per-call there's no held fd, so plain rename is safe
and the next write re-creates a fresh file. **In the plugin so every machine is
protected** (git pull + daemon restart), not just one host's launchd job.

## 1.6.0 — 2026-05-25

Synced from [telegram-http 1.6.0](../telegram-http/CHANGELOG.md): adds `/input <text>` raw passthrough slash command. Sends text as keystrokes to the channel-bot's tmux session (multi-line supported, each line gets its own Enter). Lets the user type literal slash commands the plugin would otherwise intercept — e.g. `/input /plugin install foo`. See telegram-http CHANGELOG for full rationale.

## 1.5.1 — 2026-05-25

Synced from [telegram-http 1.5.1](../telegram-http/CHANGELOG.md): picker driver replaces regex-based busy-detection with proactive Escape + Ctrl-C before driving the picker. Eliminates `/resume_list` button-click false-positive "claude TUI busy" failures (Joey msg 1572).

## 1.5.0 — 2026-05-25

Synced from [telegram-http 1.5.0](../telegram-http/CHANGELOG.md). Identical feature set: shared TUI slash forwarder, context-aware high-level helpers, roamer parity with channel-bot commands (`/resume_list /resume /resume_previous /restart /kill_stuck`), cross-protocol auto-discovery via `roamer-daemons.json`, history-aware takeover (resume latest non-empty session in target's project), picker driver busy-guard now polls up to 20s instead of failing immediately.

Version jump from 1.2.x → 1.5.0 to align with telegram-http (companion plugin sharing the same channel-bot-control + roamer-control architecture).

## 1.2.1 — 2026-05-24

Synced from [telegram-http 1.3.1](../telegram-http/CHANGELOG.md): 4-step defensive picker driver (Pre-Escape, busy guard, verify picker open, verify picker closed) prevents the `/resume` picker from getting stuck open when daemon-driven from rapid button taps or restart races. Fixes the 2026-05-24 claude-builder silent-drop incident.

## 1.2.0 — 2026-05-24

Synced from [telegram-http 1.3.0](../telegram-http/CHANGELOG.md): `/resume_list` now renders sessions as Discord buttons (ACTION_ROW + ButtonBuilder, 3 buttons per row, max 5 rows). Click → `interactionCreate` → `handleCallbackData` → `/resume <uuid>` flow. Eliminates the list-idx → picker-idx mapping that caused the 1.2.5 off-by-one bug.

## 1.1.5 — 2026-05-24

Synced from [telegram-http 1.2.6](../telegram-http/CHANGELOG.md): every Discord channel notification now has a trailing `[protocol] ...reply via mcp__plugin_discord-http_discord-http__reply...` reminder. Contextual companion to the Stop-hook infrastructure fix; addresses LLM attention dilution against the one-shot CLAUDE.md model.

## 1.1.4 — 2026-05-24

Synced from [telegram-http 1.2.5](../telegram-http/CHANGELOG.md): fixes `/resume <N>` and `/resume_previous` off-by-one — picker excludes the current session, so array idx N maps to picker idx (N - 1).

## 1.1.3 — 2026-05-24

Synced from [telegram-http 1.2.4](../telegram-http/CHANGELOG.md): tail excerpts now show last 2 *user* questions only (not mixed user+assistant), `readJsonlTail` window widened to 1MB / 200 records, also filter `Continue from where you left off` and `<user-prompt-submit-hook>` framework injections.

## 1.1.2 — 2026-05-24

Synced from [telegram-http 1.2.3](../telegram-http/CHANGELOG.md): tail excerpts now skip pure tool_use / tool_result records and `<local-command-…>` / `Caveat:` framework injections, walking back through up to 40 records / 128KB so resume picker rows always show real prose, not `[tool_result]` noise.

## 1.1.1 — 2026-05-24

**Resume replies now show session-tail excerpts** — synced from
[telegram-http 1.2.2](../telegram-http/CHANGELOG.md). `/resume`,
`/resume_previous`, and `/resume_list` now include the last ~3 user/assistant
messages of the target session so the user can recognize WHICH conversation
they just switched to (id prefix + first message wasn't enough).

Includes new helpers `readJsonlTail`, `extractMessageExcerpt`,
`formatResumeReply`, and a `lastMessages?: string[]` field on `ClaudeSession`.

## 1.1.0 — 2026-05-23

**Channel-bot TUI control plane** — Discord parity for the feature shipped in
[telegram-http 1.1.0~1.2.1](../telegram-http/CHANGELOG.md). When the daemon
is configured with `CHANNEL_BOT_TMUX_SESSION` (and friends), slash commands
from Discord are intercepted and applied directly to the claude TUI via
tmux send-keys / launchctl / pkill, instead of being forwarded as chat
content. Functional list:

- **tmux send-keys** (claude TUI alive, no restart):
  - `/clear` `/help` `/agents` `/mcp` — claude native slashes
  - `/model <name>` `/effort <level>` — switch model / effort
  - `/sigint` — Ctrl+C, interrupt current turn
- **system control** (launchctl / pkill):
  - `/restart` — graceful claude TUI restart via wrapper kickstart
  - `/kill_stuck` — `pkill -9` against claude TUI, wrapper respawns
  - `/status` — daemon healthz + claude TUI pid
- **session resume via picker** (1.5s inline-switch, same TUI process):
  - `/resume_list` — list claude sessions (header shows current)
  - `/resume <number|uuid>` — pick a session, picker drives via Down × N + Enter
  - `/resume_previous` — walk back through session history one step at a time (chain semantics, no ping-pong)

### Implementation
- Added `channel-bot-control.ts` — a near-verbatim copy of
  `telegram-http/channel-bot-control.ts` (only the `--channels` plugin
  filter substring in `pkill`/`pgrep` differs). The two files must be
  kept in sync; the file's docstring spells this out. Both daemons drive
  the SAME claude TUI when configured with the same `CHANNEL_BOT_TMUX_SESSION`
  and share `/tmp/channel-bot-resume-chain.json`, so `/resume_previous`
  walk-back stays coherent across the Telegram and Discord entrypoints.
- Wired into `handleInbound` between the permission-reply intercept and
  the typing-indicator — when `msg.content.trim().startsWith('/')` and
  control mode is enabled, `handleControlSlash` runs first.
- Reply callback wraps `msg.reply()` so users see status updates in Discord
  (the daemon's CLI log is invisible to them).

### Required env vars (opt-in, same as telegram-http 1.1.0)

| Var | Purpose |
|---|---|
| `CHANNEL_BOT_TMUX_SESSION` | tmux session name where claude TUI runs (enables the feature when set) |
| `CHANNEL_BOT_PROJECTS_DIR` | claude's project dir for session listing |
| `CHANNEL_BOT_WRAPPER_LABEL` | launchd label for graceful restart |
| `CHANNEL_BOT_NEXT_ARGS_FILE` | path the wrapper reads for `--resume` overrides (1.1.0 only; 1.2.0+ inline-switches via picker) |
| `CHANNEL_BOT_RESUME_CHAIN_FILE` | walk-back chain state (default `/tmp/channel-bot-resume-chain.json`) |

### Security
Slash interception runs AFTER the existing `gate()`/`access.allowFrom`
check. Non-allowlisted senders never reach this code.

## 1.0.2 — 2026-05-22

Dead-transport detection patch. Same architecture and rationale as [telegram-http 1.0.2](../telegram-http/CHANGELOG.md). Counters claude-code 2.1.141~2.1.148 silent HTTP MCP transport drop regression that leaves the daemon broadcasting forever to silently-dead claude TUI sessions.

### Added

- **TCP socket keepalive on SSE GET handler** — kernel probes every 30s.
- **Application-level SSE keepalive comments** — `: keepalive <ts>\n\n` every 30s; on write failure the daemon marks the session dead, destroys the socket, and lets the SDK clean up.
- **`res.once('close', ...)` defensive cleanup** — clears the keepalive timer if Node closes the response before our `finally`.

### Verified concurrently with telegram-http 1.0.2

Both daemons observed accumulating thousands of zombie sessions (Discord daemon had **2332** at the time of the patch). Discord daemon restart wiped them; post-patch new claude TUI re-handshaked and inbound channel messages flow normally.

## 1.0.1 — 2026-05-14

Compatibility + docs release. No daemon code changes.

### Fixed
- **`.mcp.json` URL now distinguishable from upstream `discord@claude-plugins-official`** to avoid claude TUI's plugin MCP server dedup. Same root cause and fix pattern as [telegram-http 1.0.1](../telegram-http/CHANGELOG.md). Added `?v=crab-labs` query string + inner `mcpServers` key renamed to `discord-http`.

### Added
- [SETUP.md](./SETUP.md) — pointer to shared [telegram-http SETUP.md](../telegram-http/SETUP.md) (architecture identical, only env vars / paths differ; SETUP doc has a translation table).

### Known issues
- Same as telegram-http 1.0.1 — pin claude binary to 2.1.140 until 2.1.141 HTTP MCP transport regression is fixed upstream.

## 1.0.0 — 2026-05-14

Initial release of `discord-http` as a Crab Labs fork of `discord@claude-plugins-official` v0.0.4.

### Architecture

- **Replaced stdio MCP transport with HTTP MCP daemon** (`StreamableHTTPServerTransport`).
  Plugin runs as a long-lived launchd process, claude TUI connects via HTTP.
  Decouples bot lifetime from claude TUI lifecycle. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full rationale.
- **Multi-session broadcast** — a single daemon can serve multiple claude TUI sessions concurrently.
- **Disk + memory replay queue** — messages that arrive during claude restart gaps, SSE handshake races, or daemon restarts are persisted to `$STATE_DIR/inbox/pending/` and replayed on the next session's GET. Hourly GC prunes >7 days / >1000 entries.
- **Advisory file lock** (`bot.lock`) — prevents two daemons from sharing the same `$DISCORD_STATE_DIR`.

### Observability (new vs upstream)

The official Discord plugin had no file logging, no heartbeat, no advisory lock — this fork adds the full observability layer:

- File log at `$STATE_DIR/server.log`
- 30s heartbeat with uptime / RSS / `ws` state (discord.js gateway status) / session count
- SIGPIPE handler
- `beforeExit` / `exit` handlers capture last-moment state
- Boot config dump on startup
- Advisory lock at `$STATE_DIR/bot.lock`

### Removed from upstream

- `process.stdin.on('end', shutdown)` and `.on('close', shutdown)` — same architectural vulnerability as the telegram fork addressed
- `client.login()` with no retry on failure — replaced with `loginLoop()` that backs off on initial login errors

### Preserved from upstream (unchanged semantics)

- All 5 tools: `reply`, `react`, `edit_message`, `download_attachment`, `fetch_messages`
- `access.json` schema and `/discord:access` skill (skills/ copied verbatim)
- Inbound `<channel source="discord" ...>` notification format including `attachment_count` / `attachments` meta keys
- Permission request button UI (`ButtonBuilder`, `ActionRowBuilder`, `interactionCreate`) and "yes xxxxx" text reply intercept
- Pairing flow (6-char hex code, 1h expiry, 3-attempt cap)
- DM channel ↔ user ID mapping (`dmChannelUsers`)
- Thread → parent channel gate lookup
- Recently-sent message ID tracking (for thread-reply mention detection)
- Static mode (`DISCORD_ACCESS_MODE=static`)

### New env vars

- `DISCORD_HTTP_PORT` (required) — TCP port for the MCP HTTP server
- `DISCORD_HTTP_HOST` (optional, default `127.0.0.1`) — bind host

### Breaking changes from upstream

- `.mcp.json` is now `{ "type": "http", "url": "http://127.0.0.1:${DISCORD_HTTP_PORT}/mcp" }` instead of stdio command. Claude must have `DISCORD_HTTP_PORT` set in its env to load the plugin.
- Claude no longer spawns the plugin as a child process — daemon must be running independently (launchd).

## Unreleased

### Added
- `GET /healthz` endpoint — JSON snapshot of daemon state for supervisor health checks (bot username/tag, uptime, RSS, active session count, polling/ws state, pending disk count, pid).
