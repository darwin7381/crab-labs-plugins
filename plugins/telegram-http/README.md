# telegram-http

Telegram channel for Claude Code — **HTTP MCP daemon** edition.

Drop-in replacement for the official `telegram@claude-plugins-official` plugin. Same tools, same access control, same channel notification format. The only architectural change: the bot runs as a long-lived **HTTP MCP daemon** instead of a stdio child process of claude TUI.

> ⚡ **Quick start (first-time setup)**: [SETUP.md](./SETUP.md) — end-to-end tutorial in Chinese covering plugin install → bot configure (ackReaction emoji principles, dmPolicy) → managed-settings.json policy → launchd daemon → claude TUI startup (with required 2.1.140 pin) → pairing → end-to-end test → troubleshooting.
>
> 🤖 **Channel-bot mode** (1.1.0+): [ADVANCED-SETUP.md](./ADVANCED-SETUP.md) — drive a persistent claude TUI directly from Telegram with slash commands (`/clear`, `/resume`, `/model`, `/restart`, etc.). Same TUI process across switches, no message loss, fully remote-controllable from phone / iPad. Reference wrapper + plist templates in [`examples/channel-bot/`](./examples/channel-bot/).
>
> 🛰️ **Roamer mode** (1.4.0+): [ROAMER.md](./ROAMER.md) — one bot that lists every live claude session on the machine and hops between them (`/roam` inline picker, takeover, per-target routing). Includes full new-machine setup (env vars, plist template) and pitfalls.
>
> 📐 **Deep dive**: [ARCHITECTURE.md](./ARCHITECTURE.md) covers the design rationale, the upstream stdio death cycle, the replay queue, and debugging.
>
> 📋 **What changed vs upstream**: [CHANGELOG.md](./CHANGELOG.md).

## ✨ Highlights

- **Stable HTTP MCP transport** — no stdio death cycle; survives claude TUI restarts; pending messages replay from disk.
- **Multi-session broadcast** — one daemon serves many claude TUIs simultaneously.
- **Daemon-side keepalive (1.0.2+)** — TCP + SSE keepalive detects dead peers in 30-90s; mitigates the 2.1.141~2.1.148 client-side regression.
- **🆕 Full inbound context (1.13.0)** — replies carry the root message's text/sender/file (`reply_to_*`, `attachment_origin`, `reply_quote`), forwards carry the original author (`forward_*`), albums carry `media_group_id`, and animation/location/contact messages are handled instead of dropped. Attribute reference + agent-side reading guide: [docs/inbound-message-context.md](./docs/inbound-message-context.md).
- **🆕 Channel-bot TUI control plane (1.1.0+)** — opt-in slash commands intercepted by the daemon and applied to claude TUI itself via tmux send-keys + launchctl. From your phone/iPad you can:

  | Command | What it does |
  |---|---|
  | `/clear` | clear claude TUI context (same process, new session id) |
  | `/model` | tap-to-pick model keyboard with the **current model marked** (1.12.0) |
  | `/model <name>` `/effort <level>` | switch model / effort — **busy-safe** (waits for the turn to end instead of queueing), auto-confirms the switch picker, then sends a **verified ✅/⚠️ outcome notification** (1.12.0) |
  | `/codexgate` | enable the Codex stop-time review gate (types `/codex:setup --enable-review-gate` into the TUI, busy-safe + verified) (1.12.0) |
  | `/agents` `/mcp` `/help` | open native claude pickers (read-only inspection) |
  | `/sigint` | Ctrl+C — interrupt current claude turn |
  | `/restart` | full claude TUI restart via wrapper (~25s) |
  | `/kill_stuck` | `pkill -9` stuck claude + auto-respawn |
  | `/status` | daemon health + claude TUI pid |
  | `/resume_list` | list claude sessions (header shows current) |
  | `/resume <N\|uuid>` | inline-switch to a session via picker (~1.5s, same TUI process) |
  | `/resume_previous` | walk-back through session history one step at a time (chain semantics — no ping-pong) |

  Setup: see [ADVANCED-SETUP.md](./ADVANCED-SETUP.md) + the templates in [`examples/channel-bot/`](./examples/channel-bot/).

## Why this fork

The official plugin uses stdio transport: claude TUI spawns the bun process as a subprocess and pipes stdin/stdout. If claude closes the stdio (which it does periodically — observed every ~5 minutes in multi-channel setups), the plugin dies. With Grammy long-polling Telegram, every death drops messages and breaks reply flow.

This fork moves the bot daemon out of claude's process tree:

- **Daemon** runs as a launchd job, `PPID=1`, holds the Telegram poll slot forever
- **Claude** connects via `StreamableHTTPClientTransport` (HTTP + SSE) at `http://127.0.0.1:$TELEGRAM_HTTP_PORT/mcp`
- **Restarts** of claude TUI drop its session; the daemon keeps polling; the next claude opens a fresh session
- **Multi-session broadcast**: multiple claude TUIs can connect to one daemon (e.g. several workspaces sharing a bot)

All tools (`reply`, `react`, `edit_message`, `download_attachment`) and inbound `notifications/claude/channel` semantics are preserved. The `/telegram:access` skill works unchanged.

## Prerequisites

- [Bun](https://bun.sh) — `curl -fsSL https://bun.sh/install | bash`
- A Telegram bot token from [@BotFather](https://t.me/BotFather)

## Install

```
/plugin marketplace add darwin7381/crab-labs-plugins
/plugin install telegram-http@crab-labs-plugins
```

## Configure

1. Put your token in the channel's state dir:
   ```
   mkdir -p ~/.claude/channels/telegram
   echo "TELEGRAM_BOT_TOKEN=123456789:AAH..." > ~/.claude/channels/telegram/.env
   chmod 600 ~/.claude/channels/telegram/.env
   ```

2. Run the daemon. Two options:

   The daemon needs `node_modules/`. The `start` script in `package.json` runs `bun install --no-summary && bun server.ts`, so invoking `bun run start` handles install + run idempotently.

   **a. Direct (for testing):**
   ```bash
   cd ~/.claude/plugins/marketplaces/crab-labs-plugins/plugins/telegram-http
   TELEGRAM_HTTP_PORT=17631 \
   TELEGRAM_STATE_DIR=~/.claude/channels/telegram \
     bun run start
   ```

   **b. Launchd (recommended for production):**

   Drop a plist at `~/Library/LaunchAgents/com.you.telegram-daemon.plist`:
   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string>com.you.telegram-daemon</string>
     <key>ProgramArguments</key>
     <array>
       <string>/Users/YOU/.bun/bin/bun</string>
       <string>run</string>
       <string>start</string>
     </array>
     <key>WorkingDirectory</key>
     <string>/Users/YOU/.claude/plugins/marketplaces/crab-labs-plugins/plugins/telegram-http</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>PATH</key><string>/Users/YOU/.bun/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
       <key>HOME</key><string>/Users/YOU</string>
       <key>TELEGRAM_STATE_DIR</key><string>/Users/YOU/.claude/channels/telegram</string>
       <key>TELEGRAM_HTTP_PORT</key><string>17631</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>ThrottleInterval</key><integer>10</integer>
     <key>StandardOutPath</key><string>/Users/YOU/.claude/channels/telegram/launchd.out.log</string>
     <key>StandardErrorPath</key><string>/Users/YOU/.claude/channels/telegram/launchd.err.log</string>
   </dict>
   </plist>
   ```
   then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.you.telegram-daemon.plist`.

3. Set `TELEGRAM_HTTP_PORT` in the env of whatever shell launches `claude`, so the plugin's `.mcp.json` substitution picks up the right port:
   ```
   export TELEGRAM_HTTP_PORT=17631
   claude --channels plugin:telegram-http@crab-labs-plugins
   ```

4. DM your bot. First message triggers a 6-char pairing code; run `/telegram:access pair <code>` in claude to allowlist yourself. See [ACCESS.md](./ACCESS.md) for advanced setups.

## Per-bot configuration

Each daemon needs:
- a unique `TELEGRAM_HTTP_PORT` (one per Telegram bot you run)
- a unique `TELEGRAM_STATE_DIR` (so different bots don't share `access.json` or the advisory lock)
- a matching `.env` containing the bot token, at `$TELEGRAM_STATE_DIR/.env`

Running multiple bots = multiple daemons + multiple plists + multiple ports. claude TUIs running in different workspaces each get their own `TELEGRAM_HTTP_PORT` env and connect to the matching daemon.

## Required env

| Env var | Required | Purpose |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | The bot token from BotFather. Loaded from `$TELEGRAM_STATE_DIR/.env`. |
| `TELEGRAM_HTTP_PORT` | yes | TCP port for the MCP HTTP server (daemon binds, claude connects). |
| `TELEGRAM_STATE_DIR` | no | Where `access.json`, `.env`, `server.log`, `bot.lock` live. Default: `~/.claude/channels/telegram`. |
| `TELEGRAM_HTTP_HOST` | no | Bind host. Default: `127.0.0.1`. |
| `TELEGRAM_ACCESS_MODE` | no | Set to `static` to snapshot access.json at boot and never reload (useful for CI / locked-down deployments). |

## Daemon watches

The registered main can call `watch_keep` on its Telegram connector. Give each watch a short public name. A supervisor pulling detailed rows can see the name, age and state. The command, wait conditions and output stay with the owner.

Start a foreground command in the agent workspace or use the same conditions as `agent-watch wait`. Each example is one MCP call.

```json
{"name":"Build completion","command":"tail -n 20 -F logs/build.log","match":"build finished","timeout":"2h"}
```

```json
{"name":"Review","wait":{"who":"eve","until":"done,stuck"}}
```

Use `{"action":"list"}` for running watches and `{"action":"stop","id":"<returned id>"}` to stop one. The limit is 20 running watches per agent. The default timeout is 24 hours and the maximum is 7 days. The command runs under `/bin/sh` with a minimal environment. A literal match in stdout or stderr stops the command. The main receives a `no_reply` message with the exit code and up to the last 12 lines (4,096 characters).

Stopping a command sends SIGTERM to its process group, then SIGKILL to any survivors after five seconds. Keep commands in the foreground. Commands or scripts that detach themselves can escape cleanup on stop, timeout or restart. Command text containing `setsid`, `nohup` or `disown` requires explicit `"allow_detach":true`. The check cannot see inside scripts.

`/clear`, TUI restarts and account switches leave these watches running. After a daemon restart, the main gets one summary including the last output of interrupted watches. By default commands and waits end as `interrupted`. Use `"rerun_on_restart":true` only for read-only watches that can safely start over. Those watches keep their original deadlines and are listed in the same summary. The daemon stores the private registry in `watch-keep.json` and the latest command output in a bounded `watch-keep-<id>.tail` file in its state directory.

If a registry entry is invalid, the daemon moves it to `watch-keep.rejected.json` (mode `0600`) and tells the main which entry it skipped and why. Valid watches and pending results are recovered independently.

With lanes off, a result stays in the private outbox until the main's transcript shows its channel receipt. The connector waits for the client to be ready and retries missing receipts after the usual grace period. After the retry limit, delivery waits for a new stream.

## Onsen conversation history

Use `chat_history` from a main session or lane. Codex jobs and scripts can use `onsen-history` with the same parameter names prefixed by `--`. On startup the connector links both `onsen-history` and `agent-watch` into `~/.local/bin`. The command needs Bun on PATH and makes read-only requests to `ONSEN_BASE` (default `https://core.kbro.ai/api/onsen`).

```sh
onsen-history --from joey --since 2h --q '平均價|區間'
onsen-history --agent kot,sandwich-duke --direction out --full --json
onsen-history --scope subordinates --since 3d --until 1h --limit 50
onsen-history --ids '6402,tg:6420,#209031' --full
onsen-history --id_range 6398-6476 --export md > conversation.md
```

The command uses `ONSEN_CREDENTIAL_FILE` when set. Otherwise it reads the calling member's mesh credential under `.agent-inbox-state` in `AGENT_WORKSPACE_DIR`, the parent of `TELEGRAM_STATE_DIR`, or the nearest enclosing workspace. When both `ONSEN_CREDENTIAL_FILE` and `AGENT_WORKSPACE_DIR` are set, they must point to the same credential. The CLI prints the authenticated member from `/me` to stderr before showing results. It stops on a mismatch with `LANES_AGENT`, `AGENT_INBOX_SELF` or the member named by a configured `claude-<member>` workspace. Selecting `--agent` only changes which conversations to request. Supervisors can query their direct reports and auditors can query other members. One unauthorized member fails the whole request.

Search the original and edited text with `--q`. A vertical bar separates alternatives, so `'10%|file_name'` finds either literal string. The server returns HTTP 400 for a blank query. Withdrawn messages show a deletion marker and never match a text search. Full text marks continuation lines with `│`. Markdown indents every body line and adds a visible bar.

New selectors require Onsen 0.45.0. Both clients check for `history_search` before using them and reject incompatible responses after a rollback. A global ID requested for a member must first appear in that member's history. A multi-member query requires a chat or a start time. Lists default to the member's DM with Joey. Use `--chat` for a specific chat. `--id 6402` and `--id tg:6402` look up the chat's number. Quote Onsen IDs like `--id '#209031'`. Choose one of `--id`, `--ids`, and `--id_range`. Ranges include both endpoints. The default page has 20 messages, or 200 for IDs and ranges. Full lists and Markdown keep whole messages up to 2 MiB. To continue, pass the oldest returned Onsen number to `--before`.

Use `--json` for the server's JSON, with lists newest first. The first page counts up to 1,000 matches. With `--before` the server counts only the next page and checks for another result. When `total_capped` is true, `total` is a lower bound, displayed with `+`. The `size_cut` field counts rows omitted from this page by the byte limit. Text and Markdown show the selected messages oldest first. Combining `--json` and `--export md` returns an object with a `markdown` field. Errors go to stderr with a nonzero exit code. See `onsen-history --help` for all flags.

## Lane handoffs

Every `handoff_main` call requires `urgency`. Omission defaults to `now` for older callers. Human messages, Calls, alerts, halts, 【特急】, deadlines within an hour and failed, stuck or timed-out runs go first. Ordinary mail, feed and successful runs can wait. Choose `now` or `can_wait` for the lane's own findings. The main gets waiting work at Stop or in an idle batch. If a single tool call blocks delivery for 15 minutes, Joey gets a notice and the main gets the work at the next tool boundary. Use the same `peer` and `key` for sources about one matter. The main still owes Joey a report for every source. See [handoff timing and replay results](docs/handoff-attention.md).

## Observability

### Missing background counts

Check `onsen.status.detail.background` on the daemon's `/healthz`. A zero means the source reported zero. A null means the count is unknown. Detailed `watch` results explain a missing source. Onsen accepts these optional fields when it advertises `background.reasons`.

- The daemon reads the main session ID from the registry or the lanes journal. It looks under `~/.claude/projects/<encoded workspace>/<session>.jsonl`, replacing non-alphanumeric characters in `AGENT_WORKSPACE_DIR` with hyphens. The `agents_reason` field distinguishes an unknown session, a missing transcript and an unreadable transcript. When the screen supplies a fallback count, `watch` identifies it.
- Shells, monitors and tasks come from the screen. Check the launcher’s `CHANNEL_BOT_TMUX_SESSION`, control setting and `JEV_SCREEN` selection. The `screen_reason` field distinguishes an unconfigured screen, disabled reading and a temporarily unavailable screen.

In 1.59.56 a readable transcript with no pending agents produced `{"agents":0,"agent_details":[]}` on ordinary idle and working verdicts. Only `idle_background_running` copied the other three counters into the heartbeat. A partial observation could also hide the heartbeat's zero in `watch`. In 1.59.58 the heartbeat includes available counters on every online verdict and a partial card preserves the measured zero.

### Waiting for a member

`agent-watch wait <member> --until offline` ends when the member reports going offline or goes 90 seconds without a report. Use `offline:N` to change the threshold. A member that has never reported matches immediately. `stuck:N` also matches silence after the longer of N and 90 seconds. The output names the condition that woke the wait and exits with code 0.

The connector forwards `GET /v1/watch/wait?who=<member>&until=offline[:N]`. An offline hit carries `{hit: {member, cond: "offline", at, last_reported_at}}` and is available to peers. The connector checks snapshots for silence when the server returns 400 for this condition. A missing wait endpoint (404) uses snapshots for all conditions.

- `$TELEGRAM_STATE_DIR/server.log` — structured log with boot info, MCP session lifecycle, heartbeats every 30s, polling errors, exit reasons.
- `$TELEGRAM_STATE_DIR/launchd.{out,err}.log` — raw launchd capture (mainly for catching startup failures before our logger initializes).
- `$TELEGRAM_STATE_DIR/bot.lock` records the PID, start time and `kernelLock` marker. Preserve the permanent lock files `bot.lock.guard` and `bot.lock.flock`. See [daemon handoff and offline repair](docs/bot-lock.md).

## Compatibility

This plugin registers its MCP server as `name: "telegram-http"` and uses URL `http://127.0.0.1:${TELEGRAM_HTTP_PORT}/mcp?v=crab-labs` — distinct from the official plugin's `name: "telegram"` / `…/mcp` — so claude TUI's plugin MCP server dedup (which signs by URL) doesn't collide. **You can enable both `telegram@claude-plugins-official` and `telegram-http@crab-labs-plugins` simultaneously** in `enabledPlugins`. Use `--channels plugin:telegram-http@crab-labs-plugins` to direct channel notifications to this fork.

Inbound channel notifications in claude render as `<channel source="telegram-http" …>` (not `source="telegram"`) — the channel source name is whatever you put in --channels. Skill paths exposed are `/telegram-http:access` and `/telegram-http:configure`.

If you want to share `$STATE_DIR` with the official plugin (same `access.json`, same bot token), point both `TELEGRAM_STATE_DIR` env vars at the same dir. Run only one poller per bot. Other plugins and older releases may ignore these kernel locks. Disable their launchers and automatic restarts, then stop the old poller and wait for its PID to exit before switching.

## License

Apache-2.0. Derived from `claude-plugins-official/telegram@0.0.6`.
