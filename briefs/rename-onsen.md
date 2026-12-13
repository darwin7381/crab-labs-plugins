# rename-onsen phase 1: the program answers to both names (1.60.0)

Branch `codex/rename-onsen` from `main` @ a8875aa (1.59.53, the memory fix, live on all three machines since 2026-12-13 19:53Z). Chiron's v2 merge comes later as 1.59.54 on its own branch; Sonn will merge it with this one, so keep your changes mechanical where you can. Version **1.60.0**. **No deploy: push the branch only.**

## Why

The owner, 2026-12-13 (TG 9484, 9498):
> 「怎麼還繼續叫這個舊名字？不是應該進化成Onsen版本的名字嗎？」
> 「我要你們做的是真正的正規的東西」

The plugin and its per-agent daemons get the Onsen name. The full design, with four phases, is in Sonn's `knowledge/rename-plan.md`, a copy of which is in this brief's commit as `briefs/rename-plan.md`. The inventory of every dependency on the three machines is `briefs/rename-inventory.md`.

This branch is **phase 1 only**. The program must accept both names, so that every machine, setting and agent can move later one at a time. Nothing an agent sees changes when this version is deployed under the old name.

## Do

1. **Folder.** `git mv plugins/telegram-http plugins/onsen`. Add a relative symlink `plugins/telegram-http -> onsen` for one release. That keeps the 137 generated settings files with absolute hook paths working, and also agent-inbox's `../telegram-http/server.ts` import, the canaries, and every script that greps the path.
   - Prove the symlink works in a Claude Code marketplace clone: a hook path and `bun run plugins/telegram-http/server.ts` both resolve. If Claude Code's plugin install or cache copy does not keep symlinks, stop and report it. Do not work around it silently.
2. **Two plugin entries.** Register both `onsen` and `telegram-http` in `.claude-plugin/marketplace.json`, both pointing at the same code.
   - Each needs its own `plugin.json` name and its own `.mcp.json` server key: `onsen` gives tools `mcp__plugin_onsen_onsen__*`, and `telegram-http` keeps the old tool names.
   - Find the cleanest correct layout Claude Code supports, such as two plugin directories where one is a thin manifest pointing at the shared server, and document it.
   - One daemon serves one agent under one name. The MCP endpoint must work under the name the agent was launched with.
3. **Port variable.** The daemon and agent-inbox read `ONSEN_PORT` first and fall back to `TELEGRAM_HTTP_PORT`. The same applies to every other `TELEGRAM_*` variable that names the daemon itself, but not to bot-token or Telegram API variables, which really are Telegram. List each one.
4. **Hooks and gates that compare tool names** accept both the old and new forms:
   - the plugin's own `main-summary-gate.py`
   - the reply and ack checkers in `lanes-hooks/`
   - every place in the code that builds or matches `mcp__plugin_telegram-http_telegram-http__*`

   List the outside-the-repo copies from the inventory (`check_tg_reply.py`, `check_tg_opening_ack.py`, `joey_comms.py`). Sonn changes those in phase 2.
5. **Daemon discovery** in the repo's own scripts and code accepts both launchd labels (`com.btai.telegram-daemon.*`, `com.btai.onsen.*`), both systemd unit names (`telegram-daemon.*`, `onsen.*`) and both server paths. That covers fleet-launch, the codex-runner, the bridge or host if they live in this repo, and `bin/agent-watch`.
6. **Canaries.** Update `tools/canaries.txt` paths so pushes pass with the new folder.
7. **Do not touch** `.telegram-state` (it holds bot tokens and is protected by name in 64 `.gitignore` files and the lanes write ban), the agent-inbox plugin's own name, or Telegram-protocol code.

## Tests

- The full suite under the new path: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`.
- One test that starts two daemons at once, one launched as `telegram-http` and one as `onsen`. Both must take a Joey message, a mail, `/clear`, `/model`, reply and react with their own tool names, and their hooks and gates must pass for both names.
- One test that the old absolute hook path through the symlink still runs.

## Hand-back

- The branch pushed, with a list of every file and variable renamed or aliased.
- Proof of how the marketplace install treats the symlink and the two entries, with the commands and their output.
- The list of outside-the-repo items Sonn must change in phase 2.
- Full-suite numbers.
- Last commit: `git rm -r briefs`.
