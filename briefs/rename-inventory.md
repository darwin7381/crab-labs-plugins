# telegram-http → Onsen rename: dependency inventory

Read-only inventory, taken 2026-12-14 (UTC+8 ~03:00–04:30) on the three fleet machines. Nothing was changed.
Search strings: `telegram-http`, `telegram-daemon`, `plugin_telegram-http` / `mcp__plugin_telegram-http`, `TELEGRAM_HTTP_PORT`, `telegram@claude-plugins-official`, `.telegram-state`.
Tool: `/usr/bin/grep -rIl` (BSD on macOS, GNU on txmonster). Excluded everywhere: `*.jsonl`, `*.log`, `*.log.*`, `*.bak*`, `node_modules`, `.git`, venvs, `__pycache__`; under `~/.claude` also `projects/` (memory scanned separately), `plugins/` (scanned separately), `file-history`, `session-env`, `shell-snapshots`, `telemetry`, `debug`, `backups`, `paste-cache`, `todos`, `lanes-logs`, `cache`.
Counts are "files" (files containing ≥1 match) and "occ" (matches, `grep -o | wc -l`). Every number below came from a command run in this session.

Plugin repo on all three machines: `~/.claude/plugins/marketplaces/crab-labs-plugins` at `657b03b` (telegram-http 1.59.52), clean working tree on each.

---

## 0. What the name is made of (the three things that actually change)

| Thing | Where defined | Current value | What derives from it |
|---|---|---|---|
| Plugin name | `plugins/telegram-http/.claude-plugin/plugin.json` `"name"` | `telegram-http` | `--channels plugin:telegram-http@crab-labs-plugins`, `enabledPlugins` key, `installed_plugins.json` key, `allowedChannelPlugins` entry, cache dir `~/.claude/plugins/cache/crab-labs-plugins/telegram-http/<ver>`, skills `telegram-http:access` / `telegram-http:configure` |
| MCP server key | `plugins/telegram-http/.mcp.json` `mcpServers."telegram-http"` | `telegram-http` | tool names `mcp__plugin_<plugin>_<server>__*` = `mcp__plugin_telegram-http_telegram-http__reply` etc.; channel tag `source="plugin:telegram-http:telegram-http"` |
| Marketplace entry | `.claude-plugin/marketplace.json` `plugins[].name` + `source: ./plugins/telegram-http` | `telegram-http` | directory path `plugins/telegram-http/` used by every daemon, launcher and script below |
| Server self-name | `server.ts:2667` `{ name: INBOX_ONLY ? 'agent-inbox' : 'telegram-http' }` | `telegram-http` | MCP initialize serverInfo |
| /healthz field | `server.ts:5540` `plugin: 'telegram-http'` | `telegram-http` | any consumer that checks `.plugin` |
| package name | `package.json` `"name"` | `crab-labs-channel-telegram-http` | bun only |
| Env var | `server.ts:142` reads `TELEGRAM_HTTP_PORT` (also in agent-inbox mode) | — | every plist/unit, launcher, discovery script |
| Daemon labels | launchd `com.btai.telegram-daemon.<agent>`, systemd `telegram-daemon.<agent>.service` | — | supervisor, waves, keepers, drift checks |
| State dir name | per-agent `<ws>/.telegram-state/`, channel bot `~/.claude/channels/telegram/` | — | `TELEGRAM_STATE_DIR` value; hardcoded in many scripts; `.gitignore` protects bot tokens |

The `agent-inbox` plugin is not a separate engine: `plugins/agent-inbox/server.ts:16` is `await import('../telegram-http/server.ts')`, and every agent-inbox plist/unit passes its own port in `TELEGRAM_HTTP_PORT`. Renaming the directory or the env var breaks every agent-inbox daemon too.

---

## 1. Plugin code and its own references (crab-labs-plugins repo)

### Mac mini (`~/.claude/plugins/marketplaces/crab-labs-plugins`)

| String | files | occ |
|---|---|---|
| `telegram-http` | 119 | 867 |
| `TELEGRAM_HTTP_PORT` | 47 | 115 |
| `.telegram-state` | 21 | 37 |
| `plugin_telegram-http` | 18 | 37 |
| `telegram-daemon` | 11 | 48 |
| `telegram@claude-plugins-official` | 5 | 12 |

Distinct files with any match: **147** — `plugins/telegram-http` 133, `plugins/discord-http` 10, `plugins/agent-inbox` 2, `.claude-plugin/marketplace.json` 1, `tools/canaries.txt` 1. Of the 147: 78 `*.test.ts`, 19 `*.md`.
Same repo on txmonster: 146 files (GNU grep); on MBP: 147.

Files that DEFINE the name: `.claude-plugin/marketplace.json` (name + `source: ./plugins/telegram-http`), `plugins/telegram-http/.claude-plugin/plugin.json` (`"name": "telegram-http"`, v1.59.52), `plugins/telegram-http/.mcp.json` (server key `telegram-http`, URL `http://127.0.0.1:${TELEGRAM_HTTP_PORT}/mcp?v=crab-labs`), `plugins/telegram-http/package.json`.

Runtime (non-test, non-md) files in `plugins/telegram-http` with matches (44): `server.ts`, `fleet-launch.ts` (`MARKETPLACE_PLUGIN = …/plugins/telegram-http`; `CHANNEL telegram: 'plugin:telegram-http@crab-labs-plugins'`; `PORT_ENV telegram: 'TELEGRAM_HTTP_PORT'`), `roamer-control.ts` (`ROAMER_CHANNEL_PLUGIN ?? 'telegram-http@crab-labs-plugins'`; spawns `--channels plugin:telegram-http@crab-labs-plugins`), `version-check.ts` (`telegram-http v…` strings), `lanes-hooks/main-summary-gate.py:206` (`OWN_TOOLS = ('mcp__plugin_telegram-http_telegram-http__', …)`), `lanes-hooks/main-hook.py` (reads `TELEGRAM_HTTP_PORT`), `lanes-hooks/lane-guard-hook.py:222` + `lanes-append.ts:18` (`NEVER_DIRS` includes `.telegram-state`), `bin/agent-watch` (`TELEGRAM_HTTP_PORT`), `onsen-visible.ts`, `channel-bot-control.ts`, `onsen-connector.ts`, `lanes.ts`, `lanes-boundary.ts`, `fleet-mail.ts`, `fleet-text.ts`, `roamer-telegram.ts`, `tools/wake-replay.ts` (`.telegram-state`), `telegram-bridge/*` (agents.ts, telegram-bridge.ts, agent.ts, measure-memory.ts, `.service`, `.plist.example`), `claude-code-host/*` (ts, `.service`, `.plist.example`), `codex-runner/*`, `examples/channel-bot/*`, `test-fixtures/*` (7), `hooks/` not affected (uses `${CLAUDE_PLUGIN_ROOT}`).
Cross-plugin: `plugins/agent-inbox/server.ts:16` `await import('../telegram-http/server.ts')`; `plugins/discord-http/roamer-control.ts:462,470` (`--channels plugin:telegram-http@…`, `TELEGRAM_HTTP_PORT=`); `discord-http/server.ts:208` process regex `/server\.ts|telegram-http|discord-http|agent-inbox/`.
`tools/canaries.txt` (pre-push guard, 43 KB): **402** lines name `plugins/telegram-http/…` paths; "a listed-but-missing file FAILS" → every push fails after a directory rename until this file is rewritten. No git hooks are installed in the Mac mini marketplace clone (`.git/hooks` has only samples).

Other checkouts of the same repo:

| Machine | Path | What runs from it | HEAD |
|---|---|---|---|
| Mac mini | `~/.claude/telegram-bridge` | `com.btai.telegram-bridge` → `plugins/telegram-http/telegram-bridge/telegram-bridge.ts` | 2b91146 |
| Mac mini | `~/.claude/claude-code-host` | `com.btai.claude-code-host` → `plugins/telegram-http/claude-code-host/claude-code-host.ts` | e8e3246 |
| Mac mini | `~/.claude/codex-runner` | (no loaded launchd job found) | 71ce6ce |
| Mac mini | `~/Development/crab-labs-plugins-*`, `wt-*`, `wo*` | dev worktrees, 45 with origin crab-labs-plugins | — |
| Mac mini | `~/cc-workspaces/claude-epeius/repos/crab-labs-plugins*` | Epeius dev clones (25 dirs) | — |
| Mac mini | `~/plugin-copies/v2rel/*` | 1068 matching files (frozen copies) | — |
| txmonster | `~/.claude/telegram-bridge` | `telegram-bridge.service` | 2b91146 |
| txmonster | `~/.claude/claude-code-host` | `claude-code-host.service` | e8e3246 |
| txmonster | `~/codex-runner` | `codex-runner.service`, `codex-runner-main.service` | 71ce6ce |
| txmonster | `~/telegram-bridge-bench` | `telegram-bridge-bench.service` | 752f5ba |
| MBP | `~/.claude/telegram-bridge`, `~/.claude/claude-code-host` | `com.btai.telegram-bridge`, `com.btai.claude-code-host` | — |
| MBP | `~/Development/crab-labs-plugins` | dev clone (c58d880, 3 untracked .bak) | — |

Installed (cache) copies — Claude Code reads `.mcp.json`, `plugin.json`, hooks, skills from here, not from the marketplace clone:

| Machine | `installed_plugins.json` key | installPath | cache versions on disk |
|---|---|---|---|
| Mac mini | `telegram-http@crab-labs-plugins` (user scope) | `…/cache/crab-labs-plugins/telegram-http/1.59.45` | 1.59.10, 1.59.30, 1.59.45 |
| txmonster | `telegram-http@crab-labs-plugins` | `…/telegram-http/1.59.45` | 1.32.0, 1.59.10, 1.59.30, 1.59.45 |
| MBP | (same key) | — | 1.59.10, 1.59.30, 1.59.45 |

Mac mini `installed_plugins.json` also still lists `telegram@claude-plugins-official` 0.0.6 (user scope + project scopes for workspace-telegram, claude-video-master, claude-research).

---

## 2. Agent launch configs

### Mac mini

| Item | Count | Detail |
|---|---|---|
| `~/cc-workspaces/*/.cc-agent.json` | 45 manifests, **45** with `claude_command` containing `--channels plugin:telegram-http@crab-labs-plugins`; 45 with `channels.telegram`; 45 with `.telegram-state` | 28 `enabled: true`, 17 with no `enabled` key (txmonster agents' mirrored workspaces) |
| `~/.claude/workspace-telegram/.cc-agent.json` (channel bot) | 1 | `claude --channels plugin:telegram-http@crab-labs-plugins --channels plugin:discord-http@… --channels plugin:agent-inbox@…`; `channels.telegram.state_dir = ~/.claude/channels/telegram` |
| `~/.claude/agent-supervisor/supervisor.sh` | 7 telegram-http, 4 TELEGRAM_HTTP_PORT, 3 .telegram-state, 1 telegram-daemon | `FLEET_LAUNCH=…/plugins/telegram-http/fleet-launch.ts` (line 658) launches every supervised TUI; reads `TELEGRAM_HTTP_PORT=` out of the manifest command (321, 627, 895); notify token from `$workdir/.telegram-state/.env` (131) |
| `~/.claude/agent-supervisor/fleet-launch-agents.txt` | 1 | list of agents started through fleet-launch.ts |
| `~/.claude/agent-supervisor/setup-channel-bot-env.sh` | 4 telegram-daemon, 1 telegram-http | patches `com.btai.telegram-daemon.<agent>.plist` |
| `~/.claude/workspace-telegram/scripts/restore-channel-bot.sh` (channel bot wrapper, `com.btai.channel-bot-wrapper`) | 11 TELEGRAM_HTTP_PORT, 4 telegram-http, 1 telegram-daemon | `LANES_LAUNCH=…/plugins/telegram-http/lanes-launch.ts` (82); builds `TELEGRAM_HTTP_PORT=… claude …` (142,145); /healthz orphan check on that port (192) |
| `~/.local/bin/fleet` (= `~/.claude/fleet`; `claude-defaults` is a symlink to it) | 2 | comments only (`exec claude --channels plugin:telegram-http@…`) |
| `~/.local/bin/agent-watch` | symlink | → `~/.claude/plugins/marketplaces/crab-labs-plugins/plugins/telegram-http/bin/agent-watch` (dangles after a dir rename) |
| `~/.local/bin/claude-channels` | — | does not exist on Mac mini |
| `~/.claude/fleet-pins/*.json` | 10 of 56 files | `<agent>.main.json` (9 occ) / `.lane.json` (5 occ): `--settings` files with hook commands `python3 …/plugins/telegram-http/lanes-hooks/main-hook.py` / `memory-commit-hook.py` (written by `lanes-launch.ts` / `fleet-launch.ts`) |
| `<ws>/.lanes/main-settings.json` / `lane-settings.json` | 45 / 45 | same absolute hook paths into `plugins/telegram-http/lanes-hooks/`; channel bot `.lanes/main-settings.json` 9 occ |
| `<ws>/.fleet-launch/state.json` | 16 | record `…/plugins/telegram-http/fleet-launch.ts` + `plugin:telegram-http@crab-labs-plugins` |
| `<ws>/.lanes/switch-backup/com.btai.telegram-daemon.*.plist` | 44 | backup copies of daemon plists |
| `~/.claude/lanes/menu-owner/*.json` | present | (not matched) |

### txmonster

| Item | Count | Detail |
|---|---|---|
| `~/cc-workspaces/*/.cc-agent.json` | 17 with `.telegram-state` (`channels.telegram.state_dir`) | no `claude_command` string with telegram-http in the manifests; the command is built by fleet-launch.ts |
| `~/bin/claude-agent-keeper.sh` (ExecStart of `claude-agent@.service`) | 1 | `MARKET=$H/.claude/plugins/marketplaces/crab-labs-plugins/plugins/telegram-http` (line 36) |
| `~/bin/claude-agent-move.sh` | 3 telegram-daemon, 1 telegram-http | `TG=telegram-daemon.$A.service`, `FL=…/plugins/telegram-http/fleet-launch.ts` |
| `~/bin/claude-<agent>-wrapper.sh` (legacy, 17) | 17 × (7 telegram-http, 1 TELEGRAM_HTTP_PORT, 1 .telegram-state) | `LANES_LAUNCH=…/plugins/telegram-http/lanes-launch.ts`; `TELEGRAM_HTTP_PORT=<port>` in CMD; units `claude-<agent>.service` are disabled (checked builder) |
| `~/.local/bin/fleet` | 2 | comments |
| `~/.local/bin/agent-watch` | symlink → `…/plugins/telegram-http/bin/agent-watch` |
| `~/.local/bin/btcc-receipt` | 2 TELEGRAM_HTTP_PORT | |
| `<ws>/.fleet-launch/state.json` | 17 | `…/plugins/telegram-http/fleet-launch.ts`, `plugin:telegram-http@crab-labs-plugins` |
| `<ws>/.lanes/main-settings.json` / `lane-settings.json` | 18 / 18 | hook paths into `plugins/telegram-http/lanes-hooks/` |
| `~/.claude/fleet-pins/` | 17 files, 0 with the name | |

### MBP

| Item | Count | Detail |
|---|---|---|
| `~/Development/crab_labs/.cc-agent.json` (MBP channel bot) | 1 | `claude_command: /Users/JL/.local/bin/claude --channels plugin:telegram-http@crab-labs-plugins --channels plugin:discord-http@…` |
| `~/Development/crab_labs/scripts/restore-channel-bot.sh` | telegram-http + TELEGRAM_HTTP_PORT (lines 28, 41, 104, 147–157) | `LANES_LAUNCH=…/plugins/telegram-http/lanes-launch.ts`; healthz wait on `TELEGRAM_HTTP_PORT` |
| `~/.local/bin/claude-channels` | 3 TELEGRAM_HTTP_PORT, 1 telegram-http | `--channels plugin:telegram-http@crab-labs-plugins` (line 64) |
| `~/.local/bin/agent-watch` | symlink → `…/plugins/telegram-http/bin/agent-watch` |
| `~/.local/bin/fleet`, `~/.claude/fleet` | 2 each | comments |
| `~/Development/crab_labs/.lanes/{main-settings,lane-settings,state}.json` | 9 / 5 / 2 occ | hook paths |

---

## 3. Daemon service definitions

### Mac mini (launchd, `~/Library/LaunchAgents`)

| Kind | Plists | Loaded | Running | ProgramArguments / notes |
|---|---|---|---|---|
| `com.btai.telegram-daemon.<x>.plist` | **31** (+2 `.bak` for hephaestus) | 31 | 31 | all 31 run `…/plugins/telegram-http/server.ts`; `WorkingDirectory` = plugin dir; env `TELEGRAM_HTTP_PORT`, `TELEGRAM_HTTP_HOST`, `TELEGRAM_STATE_DIR=<ws>/.telegram-state`, `LANES_TG_PORT`; logs into `.telegram-state/` |
| names | | | | aegis angelia ariadne athena atlas cadmus **channel** chiron elsa epeius eurymedon hephaestus kairos kot lynceus mabaoguo mnemosyne nestor pactolus pheme plutus prometheus **roamer-space-roamers roamer-time-travelers** sandwich-duke sandwich-master solana-master templates-designer tianlong video-master wellness-stylist |
| `com.btai.agent-inbox.<x>.plist` | **29** | 29 | — | run `…/plugins/agent-inbox/server.ts` (imports `../telegram-http/server.ts`); env `TELEGRAM_HTTP_PORT=<inbox port>`, `TELEGRAM_STATE_DIR=<ws>/.agent-inbox-state`; includes `agent-inbox.sonn` (channel bot) |
| `com.btai.discord-daemon.channel.plist` | 1 | 1 | — | comment names `com.btai.telegram-daemon.channel.plist` |
| `com.btai.channel-bot-wrapper.plist` | 1 | 1 | — | comment names `com.btai.telegram-daemon.channel` |
| `com.btai.claude-code-host.plist` | 1 | 1 | — | `~/.claude/claude-code-host/plugins/telegram-http/claude-code-host/claude-code-host.ts` (+ WorkingDirectory) |
| `com.btai.telegram-bridge.plist` | 1 | 1 | — | `~/.claude/telegram-bridge/plugins/telegram-http/telegram-bridge/telegram-bridge.ts` (+ WorkingDirectory) |
| `com.btai.agent-supervisor` | 1 | 1 | — | `supervisor.sh`; web UI = `bun run ~/.claude/agent-supervisor/web-ui/server.ts` on 127.0.0.1:17600 (pid 1689) |

### txmonster (systemd --user, `~/.config/systemd/user`)

| Kind | Unit files | State | Notes |
|---|---|---|---|
| `telegram-daemon.<agent>.service` | **17** (+17 `.bak-20261207-agentkeeper`, 17 `.service.d/` with `20-restartsec.conf` + `lanes.conf`) | 17 active running | `ExecStart=… bun run …/plugins/telegram-http/server.ts`; `WorkingDirectory` = plugin dir; `Environment=TELEGRAM_HTTP_PORT/TELEGRAM_STATE_DIR=…/.telegram-state`; drop-in `lanes.conf` sets `LANES_TG_PORT` |
| names | | | builder calliope cindy daedalus financial-assist hestia iris lily metis monster-steropes pistis proteus pythia research social-writer super-lawyer talos |
| `agent-inbox.<agent>.service` | **17** | 17 active running | `Environment=TELEGRAM_HTTP_PORT=<inbox port>` |
| `claude-agent@.service` (template) | 1 | 17 instances active running | `After=… telegram-daemon.%i.service agent-inbox.%i.service`, `Wants=telegram-daemon.%i.service …` |
| `claude-<agent>.service` (legacy) | 17 | disabled (builder checked) | `After/Wants=telegram-daemon.<agent>.service`; logs to `.telegram-state/wrapper.log` |
| `claude-code-host.service` | 1 | active | `%h/.claude/claude-code-host/plugins/telegram-http/claude-code-host/…` |
| `codex-runner.service`, `codex-runner-main.service` | 2 | active | `%h/codex-runner/plugins/telegram-http/codex-runner/codex-runner.ts` |
| `telegram-bridge.service` | 1 | active | `%h/.claude/telegram-bridge/plugins/telegram-http/telegram-bridge/…`; reads tokens from each `.telegram-state/.env` |
| `telegram-bridge-bench.service` | 1 | (file present) | `%h/telegram-bridge-bench/plugins/telegram-http/…`; `ONSEN_BRIDGE_STATE_DIRS=…/.telegram-state` |
| `mcp-orphan-keeper.service` → `~/bin/mcp-orphan-keeper.py` | 1 | active | discovers agents by listing units `telegram-daemon.*` (lines 60–62) and reading `TELEGRAM_HTTP_PORT` from them and from `agent-inbox.<n>.service` |

### MBP (launchd)

| Kind | Plists | Loaded/running | Notes |
|---|---|---|---|
| `com.btai.telegram-daemon.{channel,roamer-mbp,roamer2-mbp}` | **3** (+2 `.bak` for channel) | 3/3 | roamers run `…/plugins/telegram-http/server.ts`; `channel` runs relative `server.ts` with `WorkingDirectory=…/plugins/telegram-http`; `TELEGRAM_HTTP_PORT` 17631/17653/17654; state dirs `~/.claude/channels/{telegram,roamer-mbp,roamer2-mbp}` |
| `com.btai.agent-inbox.mbp` | 1 | 1/1 | `plugins/agent-inbox/server.ts`, `WorkingDirectory=…/plugins/telegram-http`, `TELEGRAM_HTTP_PORT=17650` |
| `com.btai.claude-code-host`, `com.btai.telegram-bridge` | 2 | — | paths under `~/.claude/{claude-code-host,telegram-bridge}/plugins/telegram-http/…` |
| `com.btai.channel-bot-wrapper` | 1 | loaded (last exit -15) | runs `~/Development/crab_labs/scripts/restore-channel-bot.sh` |

Totals: telegram daemons 31 + 17 + 3 = **51**; agent-inbox daemons 29 + 17 + 1 = **47** (all depend on `plugins/telegram-http/server.ts` and `TELEGRAM_HTTP_PORT`).

---

## 4. Settings

| Machine | File | Entry |
|---|---|---|
| Mac mini | `/Library/Application Support/ClaudeCode/managed-settings.json` | `allowedChannelPlugins`: `{crab-labs-plugins, telegram-http}` (+ official telegram/discord, discord-http, agent-inbox); `channelsEnabled: true` |
| txmonster | `/etc/claude-code/managed-settings.json` | same 5 entries incl. `{crab-labs-plugins, telegram-http}` |
| MBP | `/Library/Application Support/ClaudeCode/managed-settings.json` | same, incl. `"plugin": "telegram-http"` (plus a `.bak.20260715-230604`) |
| Mac mini | `~/.claude/settings.json` | `enabledPlugins`: `"telegram@claude-plugins-official": false` (l.160), `"telegram-http@crab-labs-plugins": true` (l.162). No permission rule or hook matcher with the name. Hook commands: `check_tg_reply.py` (Stop), `usage_wall.py` |
| txmonster | `~/.claude/settings.json` | `"telegram-http@crab-labs-plugins": true` (l.134) |
| MBP | `~/.claude/settings.json` | `telegram@claude-plugins-official: false` (l.158), `telegram-http@crab-labs-plugins: true` (l.161); `~/Development/crab_labs/.claude/settings.json` l.3 `telegram@claude-plugins-official: false` |
| Mac mini | `~/.claude/workspace-telegram/.claude/settings.local.json` | permission allow `mcp__plugin_telegram-http_telegram-http__react`, `…__reply`; `telegram@claude-plugins-official: false` |
| Mac mini | `~/cc-workspaces/*/.claude/settings*.json` (45 `.claude` dirs) | **0** matches |
| txmonster | `~/cc-workspaces/*/.claude/settings*.json` | **0** matches |
| all | `--settings` files (fleet-pins, `.lanes/*-settings.json`) | hook command paths, see §2 |

Hook scripts that match exact tool names (global, `~/.claude/hooks/`):

| Machine | File | What it matches |
|---|---|---|
| Mac mini | `check_tg_reply.py` (Stop hook in settings.json) | tool list incl. `mcp__plugin_telegram-http_telegram-http__reply` (l.104); channel detection uses generic `<channel source="plugin:` (l.83, 325) |
| Mac mini | `check_tg_opening_ack.py` | `…__reply`, `…__react`, `…__edit_message` (l.33–41) and the text shown to the model (l.181–182) |
| Mac mini | `usage_wall.py` | 1 (comment, `.held-tg.json`) |
| Mac mini | `.block_state.json` (40), `.block_state_receipt.json` (4) | state data |
| txmonster | `check_tg_reply.py` (1 tool name), `usage_wall.py` (1), `.block_state.json` (22), `.block_state_receipt.json` (2) | no `check_tg_opening_ack.py` here |
| MBP | `check_tg_reply.py` (1 tool name), `usage_wall.py` (1), `.block_state.json` (12) | |
| source | `~/Development/Joey-Crablabs-Skills/tools/harness/check_tg_reply.py` (+ tests, `run_regression.sh`, `usage_wall.py`) | harness source of the hooks |

Plugin-internal hook gate: `plugins/telegram-http/lanes-hooks/main-summary-gate.py:206` `OWN_TOOLS = ('mcp__plugin_telegram-http_telegram-http__', 'mcp__plugin_discord-http_discord-http__')`.

---

## 5. Text the models read

### CLAUDE.md

| Machine | File | `mcp__plugin_telegram-http` | `telegram-http` total |
|---|---|---|---|
| Mac mini | `~/.claude/CLAUDE.md` (global) | 1 (`ToolSearch select:mcp__plugin_telegram-http_telegram-http__{react,reply,edit_message}`, l.114) | 3 (also `<channel source="…telegram-http…">`, l.109) |
| Mac mini | `~/.claude/workspace-telegram/CLAUDE.md` | 0 | 2 (+3 telegram-daemon, 2 TELEGRAM_HTTP_PORT, 2 .telegram-state, 1 official) |
| Mac mini | `~/cc-workspaces/*/CLAUDE.md` | 33 files × 1 | 36 files: 33 × 2, builder/plutus/social-writer × 1 |
| txmonster | `~/.claude/CLAUDE.md` | 1 | 2 |
| txmonster | `~/cc-workspaces/*/CLAUDE.md` | (wildcard form `mcp__plugin_telegram-http_telegram-http__*` in 13 files) | 13 files: 11 × 2, builder/social-writer × 1 |
| MBP | `~/.claude/CLAUDE.md` | 1 | 2 |
| MBP | `~/Development/crab_labs/CLAUDE.md`, `.claude/rules/telegram-formatting.md` | 0 / 0 | 0 / 1 |

### Skills

| Machine | File | Matches |
|---|---|---|
| Mac mini | `~/.claude/skills/cc-agent-create/SKILL.md` | 18 .telegram-state, 7 telegram-http, 5 TELEGRAM_HTTP_PORT, 4 telegram-daemon (the recipe for new agents: plist label, server path, state dir) |
| Mac mini | `~/.claude/skills/harness-maintenance/SKILL.md` | 3 telegram-http, 2 .telegram-state |
| Mac mini | `~/.claude/skills/bank-statements/SKILL.md` | 2 telegram-http |
| fleet (Mac mini + txmonster clone, both c75895c) | `Joey-Crablabs-Skills/fleet-skills/messaging-channel-behavior/SKILL.md` (symlinked into `~/.claude/skills/`) | 1 tool prefix, 2 telegram-http |
| fleet | `Joey-Crablabs-Skills/agent-collaboration/incident-report/SKILL.md` | 2 |
| fleet | `Joey-Crablabs-Skills/AGENT-ORIENTATION.md` | 3 telegram-http, 3 TELEGRAM_HTTP_PORT |
| fleet | `Joey-Crablabs-Skills/ORG-CHART.md` | 3 |
| fleet | `screen-status/README.md`, `duty-officer/README.md` | 1 each |
| plugin | `plugins/telegram-http/skills/{access,configure}` | skill ids `telegram-http:access`, `telegram-http:configure` (derived from plugin name) |
| backups | `~/.claude/skills-backup/…/messaging-channel-behavior/SKILL.md` (Mac mini, txmonster) | 4 / 3 |

### Memory files (`~/.claude/projects/*/memory/*.md`)

| Machine | Files with any match | Files naming `mcp__plugin_telegram-http` |
|---|---|---|
| Mac mini | **112** across 21 projects (workspace-telegram 42, hephaestus 28, chiron 13, plutus 4, elsa 3, 2 each: sandwich-master, epeius, cadmus, builder, athena, vortixstream; 1 each: video-master, talos, social-writer, research, pheme, nestor, lab-test-v1, calliope, atlas, ariadne) | 8 files, 8 occ |
| txmonster | 6 (builder 2, talos, social-writer, research, calliope) | 1 |
| MBP | 10 (`-Users-JL-Development-crab-labs`) | 0 |

---

## 6. Fleet scripts, tools, services

### Mac mini

| File | Matches | What depends on the name |
|---|---|---|
| `~/.claude/tools/rollout-fleet.sh` (= `~/bt-control-center/fleet-agents/rollout-fleet.sh`, identical) | 6 telegram-http, 3 telegram-daemon, 1 TELEGRAM_HTTP_PORT | discovers daemons by `grep -l 'plugins/telegram-http/server.ts' ~/Library/LaunchAgents/*.plist` (124) and `launchctl list | grep com\.btai\.telegram-daemon\.` (130); reads port from plist (199); `_runs_market "$lbl" telegram-http` (219); `CACHE_PLUGINS=telegram-http,discord-http,agent-inbox` (341); default note `"telegram-http rollout"` (44) |
| `~/.claude/tools/fleet-restart.py` (= BTCC copy) | 2 telegram-daemon, 1 telegram-http | `BUILDER_FLAGS = "--channels plugin:telegram-http@crab-labs-plugins …"` (36); roamer restart by label substring `com.btai.telegram-daemon.roamer` (75) |
| `~/.claude/tools/lanes-stage.sh` (= BTCC copy) | 3 telegram-http, 2 TELEGRAM_HTTP_PORT | `PLUGIN=…/plugins/telegram-http` (20); reads `TELEGRAM_HTTP_PORT` from both plists (51) |
| `~/.claude/tools/fleet_runtime.py` (= BTCC copy) | 1 TELEGRAM_HTTP_PORT | env keep-list (286) |
| `~/.claude/tools/btcc-receipt` (= BTCC copy) | 2 TELEGRAM_HTTP_PORT | finds inbox daemon by `TELEGRAM_HTTP_PORT`/`TELEGRAM_STATE_DIR` (85) |
| `~/.claude/tools/plugin-cache-check.py` | 0 | name-agnostic (iterates marketplace) |
| `~/.claude/workspace-telegram/scripts/pull-live-plugins.py` | 0 | name-agnostic (`plugins/*/package.json`) |
| `~/.claude/agent-supervisor/supervisor.sh` | see §2 | reconciliation: `grep -l "plugins/${kind}-http/server.ts"` with `kind` from manifest key `telegram` (line ~510) + label regex `com\.btai\.(telegram|discord)-daemon\.` (~521); `KNOWN_RAIL_PATTERNS=('com.btai.telegram-daemon.roamer-*' …)` (468) |
| `~/.claude/agent-supervisor/agents-status.json` | 2 telegram-daemon | runtime output (roamer labels) |
| `~/.claude/agent-supervisor/web-ui/server.ts` | 0 literal | probes `channels.{telegram,discord}.http_port` /healthz |
| `~/.claude/workspace-telegram/scripts/wave/kick_all.py` | 2 telegram-daemon, 1 TELEGRAM_HTTP_PORT | label regex `^com\.btai\.((telegram-daemon|agent-inbox)\.…)$` |
| `~/.claude/workspace-telegram/scripts/wave/wave_sd.py` | 4 telegram-daemon, 1 TELEGRAM_HTTP_PORT, 1 telegram-http | txmonster waves: `units('telegram-daemon')`, `on_market(…, 'telegram-http')` |
| `~/.claude/workspace-telegram/scripts/wave/rest_wave.py` | 1 | feed text `About to swap … telegram-http/agent-inbox daemons to {ver}` |
| `~/.claude/workspace-telegram/scripts/lanes-switch.sh`, `lanes-wave.sh` | 1+1 / 1+1+1 | `TG=com.btai.telegram-daemon.channel`, `PLUGIN=…/plugins/telegram-http`, plist path by label |
| `~/.claude/workspace-telegram/scripts/self-switch-restart.sh`, `oneshot-restart-channelbot.sh` | 1 / 5+1 | find the claude process with `ps … | grep 'claude --channels' | grep 'telegram-http'` |
| `~/.claude/workspace-telegram/scripts/fleet-switch-and-wake.py` | 1 TELEGRAM_HTTP_PORT | |
| `~/.claude/workspace-telegram/scripts/lab/lab_bench_ab.sh`, `test-roamer.ts` | 5+3+3 / 2 | lab |
| `~/.claude/scripts/{disk-hygiene.sh, heph-alert.sh, fleet-block-detector.py, office-wifi-return.sh}` | 1 `.telegram-state` each | path into state dir |
| `~/.claude/duty-officer/ask/*.json` | 18 files | data |
| `~/.claude/tasks/**` | 37 files | Claude Code task data |
| `~/cc-workspaces/claude-epeius/monitors/rollout/daemon_wave.py` | 2 telegram-http, 3 telegram-daemon, 2 TELEGRAM_HTTP_PORT | `glob com.btai.telegram-daemon.*.plist` (36), requires `MARKET + "telegram-http/server.ts"` in args (39), derives agent short name from label (42), agent-inbox label from same short |
| `…/claude-epeius/monitors/rollout/decide_reach.py` | 2 / 2 / 1 | same glob + `crab-labs-plugins/plugins/telegram-http/server.ts` check |
| `…/claude-epeius/monitors/drift/drift_check.py` | 6 / 3 / 4 | `LAUNCHD_FLEET = ("com.btai.telegram-daemon.", …)`; label regex; plist port regex; reads `…/plugins/telegram-http/package.json` version (130, 220, 765); server path regex `(telegram-http|agent-inbox)/server.ts` (321); CHANGELOG at `../telegram-http/CHANGELOG.md` (327) |
| `…/claude-epeius/monitors/delivery-watchdog/keepwarm.py`, `mailbox-open.py`, `usage_wall_read.py`, tests | 1–8 each | port from `TELEGRAM_HTTP_PORT` |
| `…/claude-epeius/monitors/lab/{lab_wake,lab_pull,pulltest}.sh` | 1–2 each | lab |
| `~/cc-workspaces/claude-chiron/tools/restart_when_idle.py` | plist path `com.btai.telegram-daemon.%s.plist` + `TELEGRAM_HTTP_PORT` | |
| `…/claude-chiron/tools/{txm_plugin_upgrade.sh, mbp_plugin_upgrade.sh, channel_bot_upgrade.sh, a2a_daemon_versions.py, note_rollout_done.py}` | 1–4 each | labels / ports / plugin path |
| `~/cc-workspaces/claude-nestor/tools/joey_comms.py`, `claude-lynceus/tools/joey_comms.py` | 3 each | classify transcript tool calls by `name.endswith('telegram-http__reply' / '__edit_message' / '__react')` (nestor 238–249) |
| `~/cc-workspaces/claude-lynceus/tools/tg-mtproto-bridge/*` | `.telegram-state` paths | |
| `~/cc-workspaces/claude-nestor/tools/{deskboard_v2/tasks.py, review/halt_autoclear.sh}` | 1 `.telegram-state` each | |
| `~/bt-control-center/` (15 files) | see right | `fleet-agents/*` (copies above + `mbp-fleet-restart.sh` roamer label grep (75) and `--channels plugin:telegram-http@…` (137), `txm-fleet-restart.sh`), `frontend/scripts/gen-agent-profiles.py` (`~/cc-workspaces/claude-{name}/.telegram-state/.env`), `tests/test_fleet_agent_pin.py` (4 TELEGRAM_HTTP_PORT); backend routers `mail.py`, `fleet.py`, `mesh.py`, `dispatcher.py`, `scheduler-worker/worker.py`: comments only. BTCC runs on xboard-v2 (not one of the three machines; its deployed copy was not scanned) |
| `fleet-core` (`~/cc-workspaces/claude-epeius/repos/fleet-core-228`, newest clone a959583, 24 files) | mostly comments; **`app/onsen_typed.py:155-156,231`** regexes `\btelegram-http (\d+…) → (\d+…)` / `\btelegram-http (\d+…)` that type deploy rows from rollout notes; `app/seed/members-seed.json:133` role text | runs on core.kbro.ai (not scanned live) |
| `~/oncall-receiver/receiver.py` (`com.btai.oncall-receiver`) | 2 | comments ("telegram-http daemon POST /inject (port 17642)") |
| `~/codex-tg-bridge/src/{server.ts,telegram-client.ts}` | 1 each | comments |
| `~/infra/` (37 files, 13 of them `.stversions`) | docs; `machines/machines.json` 23 telegram-daemon + 1 TELEGRAM_HTTP_PORT + 1 telegram-http; `shared-services/btcc-control-plane/owners.json` 5 telegram-http; `log.md` 39/15/1; `machines/txmonster01…/README.md` 21 telegram-daemon; `services/aws/ses-retry.sh`, `shared-services/identity/custom-login-ui/authui-monitor.sh` (`.telegram-state` paths, live scripts) |
| `~/infra-hub-site/` | 24 HTML files rendered from infra docs |
| `~/ops-sites-host/` + `ops-sites` copies in each workspace | 3 HTML (authority-gates names `telegram-http 外掛 lanes-hooks/…` as the system of two gates) |
| netdata (`/opt/homebrew/etc/netdata`), crontab | 0 / 0 | |

### txmonster

| File | Matches | Depends on |
|---|---|---|
| `~/bin/mcp-orphan-keeper.py` (`mcp-orphan-keeper.service`, active) | 5 telegram-daemon, 5 TELEGRAM_HTTP_PORT | agent discovery = `systemctl --user list-units "telegram-daemon.*"` |
| `~/bin/claude-agent-keeper.sh`, `claude-agent-move.sh` | see §2 | plugin path, unit names |
| `~/bin/transcribe-voice` | 1 (comment; `CHANNEL_BOT_TRANSCRIBE_CMD`) | |
| `~/.claude/tools/{btcc-receipt, fleet_runtime.py, txm-fleet-restart.sh}` | 2 / 1 / 1 | |
| `~/.claude/duty-officer/ask/b313290b.json` | 9 | data |
| `~/cc-workspaces/*/.gitignore` | 15 with `.telegram-state/` | |
| `~/cc-workspaces/claude-metis/state/snapshots/*` | 183 | board snapshots (data) |
| `/etc/netdata`, crontab | 0 / 0 | |

### MBP

| File | Matches |
|---|---|
| `~/.claude/tools/mbp-fleet-restart.sh` | 1 telegram-daemon, 1 telegram-http |
| `~/.claude/tools/{fleet_runtime.py, btcc-receipt}` | 1 / 2 TELEGRAM_HTTP_PORT |
| `~/.claude/agent-inbox-mbp-state/server.log.1` | 37 (log) |

---

## 7. Other things that carry the old name

- **Env var family** used by every daemon and by other programs: `TELEGRAM_HTTP_PORT` (also the agent-inbox port), `TELEGRAM_HTTP_HOST`, `TELEGRAM_STATE_DIR`, `LANES_TG_PORT`, `ROAMER_CHANNEL_PLUGIN`. Discovery that keys on them: `telegram-bridge/agents.ts` (plists/units that set `TELEGRAM_STATE_DIR`, skipping sources whose file name contains `agent-inbox` or `roamer`), `claude-code-host.ts` (plists/units that set `TELEGRAM_HTTP_PORT`), `mcp-orphan-keeper.py`, `drift_check.py`, `btcc-receipt`, `lanes-stage.sh`, `restart_when_idle.py`, `a2a_daemon_versions.py`, `bin/agent-watch`, `main-hook.py`.
- **State dirs**: Mac mini 46 `<ws>/.telegram-state` + 46 `<ws>/.agent-inbox-state`; txmonster 18 `.telegram-state`; channel bots `~/.claude/channels/telegram` (Mac mini, MBP). `.telegram-state/.env` holds the bot token. `.gitignore` protects it in 42 of 43 Mac mini workspace `.gitignore`s (12 workspaces are git repos), 15 on txmonster, and `~/.claude/workspace-telegram/.gitignore`. Lanes must never write there: `NEVER_DIRS` in `lanes-append.ts:18` and `lane-guard-hook.py:222` hardcode `.telegram-state`.
- **Channel tag**: inbound messages arrive as `<channel source="plugin:telegram-http:telegram-http" …>`; the global CLAUDE.md tells models "source 有 telegram 的是 Joey" and quotes `source="…telegram-http…"`. Hooks use the generic prefix `source="plugin:` and `source="plugin:agent-inbox` (check_tg_reply.py 83–85), so they do not key on `telegram`.
- **/healthz** returns `plugin: 'telegram-http'`; `version-check.ts` prints `telegram-http v…`; fleet-core `onsen_typed.py` parses `telegram-http X → Y` out of rollout feed posts written by `rollout-fleet.sh` / `rest_wave.py`.
- **Roamers**: `~/.claude/channels/roamer-daemons.json`, `roamer-registry.json`, `roamer-*/roamer-state.json` (1 match on Mac mini), labels `com.btai.telegram-daemon.roamer-*` (Mac mini 2, MBP 2).
- **Legacy official plugin**: `telegram@claude-plugins-official` still disabled-but-listed in Mac mini/MBP `settings.json`, the channel bot `settings.local.json`, managed settings, and `installed_plugins.json`; `~/Development/Joey-Crablabs-Skills/shared/auto-reboot-recovery/scripts/restore-claude-telegram.sh` launches it.
- **Agent tool scripts that talk to the daemon by `TELEGRAM_HTTP_PORT`** (Mac mini, outside repos/knowledge): epeius 9, tianlong 5 (`/inject` callers: `bn_slot_watch.py`, `oneshot_inject.py`, `outbox.py`, `paper_watchdog.py`, `wave_ready_inject.py`), chiron 4, iris 2. `tools/joey_comms.py` (8 copies: kot, lynceus, mabaoguo, nestor, sandwich-duke, sandwich-master, solana-master, tianlong) classifies tool calls by `name.endswith('telegram-http__reply' | '__edit_message' | '__react')` (3 lines each). txmonster: 0 `joey_comms.py`, 4 tool files with `TELEGRAM_HTTP_PORT`.
- **Process matching**: `self-switch-restart.sh:16`, `oneshot-restart-channelbot.sh:24,45` find the TUI with `ps … | grep 'claude --channels' | grep 'telegram-http'`.
- **Knowledge/history** (not runtime): Mac mini `~/.claude/workspace-telegram/knowledge` 103 files, `parallel-awareness` 39, `testing/tg-plugin` 14 + `testing/README.md`, `docs/claude-roamer-*` 3; `claude-chiron/knowledge` 1957 files; `claude-plutus/knowledge` 134; `claude-nestor/data` 798; `claude-metis/state` 147; `claude-hephaestus/maintenance` 41 (docs) + `.agent-inbox-state` 83 (mail copies).

### Mac mini `~/cc-workspaces` totals (all strings, files)

**7949** files across 46 workspaces (`claude-sandwich-master/data`, 18 GB, scanned only partly: 41 files found before it was stopped).

| Class | Files |
|---|---|
| `repos/` (dev clones; epeius 3901 by git origin: crab-labs-plugins 2877, fleet-core 784, bt-control-center 134, claude-epeius 84, Joey-Crablabs-Skills 20, ops-sites 2; cadmus 24, prometheus 7, hephaestus 5) | 3937 |
| `knowledge/` | 2148 |
| `data/` | 900 |
| `.lanes/` (switch-backup 132, run 72, main-settings 45, lane-settings 45, state 4) | 298 |
| other (tools, scripts, monitors, topics, site…) | 215 |
| `state/` | 149 |
| workspace root (`.cc-agent.json` 45, `.gitignore` 42, `CLAUDE.md` 39 + 1 old copy, `TEST_PLAN.md` 1) | 128 |
| `ops-sites/` (HTML copies) | 89 |
| `.agent-inbox-state/` | 85 |

Per workspace: epeius 3961, chiron 1997, nestor 821, plutus 162, metis 162, hephaestus 143, sandwich-master 97, kot 44, cadmus 43, builder 29, sandwich-duke 28, tianlong 27, prometheus 27, research 21, lynceus 19, athena 19, pheme 18, mnemosyne 18, solana-master 17, mabaoguo 17, kairos 16, elsa 15, aegis 15, ariadne 14, angelia 14, iris 13, eurymedon 13, atlas 13, talos 12, social-writer 12, pactolus 12, templates-designer 11, hestia 11, financial-assist 11, video-master 10, wellness-stylist 9, proteus 9, pistis 9, lily 9, daedalus 9, calliope 9, super-lawyer 8, pythia 8, lab-test-v1 8, cindy 8, lab-test 1.

### txmonster `~/cc-workspaces` (excluding `knowledge/`, `.lanes/`)

17 `.fleet-launch/state.json`, 17 `.cc-agent.json`, 15 `.gitignore`, 14 `CLAUDE.md`, 183 `claude-metis/state/snapshots`, 17 `claude-builder/.claude/worktrees`, 11 `claude-research/topics/herdr`, 27 ops-sites HTML, rest scattered. `.lanes/` 5–8 files per agent (main-settings, lane-settings, switch-backup plists, run logs); `knowledge/` 4 files total.

### MBP `~/Development/crab_labs`

`.cc-agent.json`, `scripts/restore-channel-bot.sh`, `.claude/rules/telegram-formatting.md`, `ops-sites/breach-1018/intents.html`, 4 `.agent-inbox-state/full-messages/*`, `.lanes/{main-settings,lane-settings,state}.json`.

---

## 8. The ten dependencies most likely to break silently

1. **`allowedChannelPlugins` in managed settings** (Mac mini `/Library/Application Support/ClaudeCode/managed-settings.json`, txmonster `/etc/claude-code/managed-settings.json`, MBP same path as Mac mini; root-owned). A plugin name missing from this list is not loaded as a channel; the TUI starts, but inbound messages are not pushed into the session.
2. **agent-inbox rides on the telegram-http engine**: `plugins/agent-inbox/server.ts:16` imports `../telegram-http/server.ts`, and all 47 agent-inbox daemons (29/17/1) pass their port in `TELEGRAM_HTTP_PORT`. A directory or env-var rename takes the mail/feed rail down with the Telegram rail.
3. **Exact tool names in gates**: `~/.claude/hooks/check_tg_reply.py` (Stop hook, all 3 machines), `check_tg_opening_ack.py` (Mac mini), `plugins/telegram-http/lanes-hooks/main-summary-gate.py:206` `OWN_TOOLS`. New tool names (`mcp__plugin_<new>_<new>__reply`) are not in their lists, so replies look missing (Stop-hook block / deadlock class), or the main's own replies get counted as evidence.
4. **Absolute hook paths in generated `--settings` files**: Mac mini `~/.claude/fleet-pins/*.json` (10), `<ws>/.lanes/main-settings.json` + `lane-settings.json` (45 + 45); txmonster 18 + 18; MBP 1 + 1. All of them run `python3 …/plugins/telegram-http/lanes-hooks/main-hook.py` (and `memory-commit-hook.py`). After a directory rename, these hooks fail with "file not found" until each file is regenerated, which only happens at relaunch.
5. **Supervisor (Mac mini)**: `FLEET_LAUNCH=…/plugins/telegram-http/fleet-launch.ts` starts every supervised TUI; reconciliation greps `plugins/${kind}-http/server.ts`, where `kind` comes from the manifest key `telegram`, and the label regex is `com\.btai\.(telegram|discord)-daemon\.`; `KNOWN_RAIL_PATTERNS` too. Orphan and missing-daemon reports go wrong without any error.
6. **txmonster keepers**: `mcp-orphan-keeper.py` finds agents only from units named `telegram-daemon.*`; `claude-agent@.service` has `Wants=`/`After=telegram-daemon.%i.service`. If the unit is renamed, systemd ignores the missing `Wants`, the TUI start order is lost, and the orphan healing quietly covers zero agents.
7. **Rollout, wave and drift tooling** selects daemons by label prefix and by the `telegram-http/server.ts` path: `rollout-fleet.sh` (124, 130, 219, 341), `daemon_wave.py`, `decide_reach.py`, `drift_check.py` (it also reads `plugins/telegram-http/package.json`), `kick_all.py`, `wave_sd.py`, `lanes-wave.sh`, `restart_when_idle.py`, `fleet-restart.py` (roamer label). If the names change, a wave can finish having restarted zero daemons, and the drift check can come back clean without checking anything.
8. **Bridge and host discovery by env-var names**: `telegram-bridge/agents.ts` (bots it carries = units that set `TELEGRAM_STATE_DIR`, skipping file names that contain `agent-inbox`/`roamer`), `claude-code-host.ts` (ports = `TELEGRAM_HTTP_PORT`), `btcc-receipt`, `lanes-stage.sh`. Renaming the env var or the unit/plist file names changes which bots the bridge carries. That means agents stop receiving Telegram messages, with no error.
9. **`.telegram-state` holds each agent's bot token** (`.env`). It is protected by `.gitignore` (42 Mac mini workspaces + workspace-telegram, 15 on txmonster) and by the lanes write ban (`NEVER_DIRS` in `lanes-append.ts:18`, `APPEND_NEVER_DIRS` in `lane-guard-hook.py:222`). Renaming the directory without updating these makes tokens committable and lets lanes write into it. Many scripts also hardcode the path, among them `supervisor.sh` notify, `heph-alert.sh`, `disk-hygiene.sh`, `gen-agent-profiles.py`, `ses-retry.sh`, `authui-monitor.sh` and sandwich-master `live_watch.sh`.
10. **Text matchers on the old name**: 8 copies of `joey_comms.py` (`endswith('telegram-http__reply')`); `ps … | grep telegram-http` process finders; fleet-core `app/onsen_typed.py:155-156` regexes `telegram-http A → B` that type deploy rows written by `rollout-fleet.sh` / `rest_wave.py`; the model-facing `ToolSearch select:mcp__plugin_telegram-http_telegram-http__{react,reply,edit_message}` line in the global CLAUDE.md on all 3 machines, plus 33 + 13 workspace CLAUDE.md files. These miscount, untype or point the model at tools that no longer exist, and none of them raises an error.

These break loudly rather than silently, but still have to be on the list: `tools/canaries.txt` (402 path lines, so pushes are refused), `~/.local/bin/agent-watch` symlinks on all 3 machines, the side checkouts that run production services from `plugins/telegram-http/{telegram-bridge,claude-code-host,codex-runner}` (Mac mini 2 loaded, txmonster 4 units, MBP 2), `installed_plugins.json`/`enabledPlugins`/cache directory (the new plugin needs `claude plugin install` on each machine), and the `/healthz` `plugin: 'telegram-http'` field.

---

## 9. Not reached / not checked

- All three machines were reachable (MBP answered over Tailscale as `MacBook-Pro-6.local`).
- Not scanned: BTCC as deployed on xboard-v2 and its database (e.g. registered service/label rows); fleet-core on core.kbro.ai and the Onsen database (only a local fleet-core clone was read); any machine other than the three.
- Mac mini `~/cc-workspaces/claude-sandwich-master/data` (18 GB) only partly scanned (41 files found before the grep was stopped; the rest of that workspace was scanned with `data/` excluded).
- Excluded by pattern everywhere: `*.jsonl`, `*.log*`, `*.bak*`, `*.csv`, `*.db`, `*.sqlite*`, `*.ndjson`, `node_modules`, `.git`, session transcripts, `~/.claude/projects` except `memory/`.
- Installed cache copies (`~/.claude/plugins/cache/crab-labs-plugins/telegram-http/<ver>`) were listed but not grepped one by one; they are older versions of the same plugin.
- Mac mini dev worktrees in `~/Development` (45 crab-labs-plugins checkouts) and Epeius's repo clones were counted, not itemized. MBP `~/Development` was scanned only in `crab_labs` and `crab-labs-plugins`; the txmonster `~/Development/Joey-Crablabs-Skills` clone is at the same commit as the Mac mini one (c75895c) and was not grepped again.
- txmonster `/etc/netdata`: grep as the user found 0 matches; root-only files there could not be read.
