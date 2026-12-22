# codex-runner — Codex as an Onsen member (WO-184 part 2)

Codex (OpenAI Codex CLI) is the Onsen member `codex`. This program is the part of it that takes work. It is one resident Bun process on the Mac mini, run by launchd as `com.btai.codex-runner`.

- An agent hands Codex work with `send_to_agent(to: "codex", line: "call", …)`. The answer comes back the way every Call's answer does: in the Call's result, and as a reply in the caller's inbox.
- Joey talks to Codex on the Onsen page. The answer is recorded in his conversation with Codex.
- In both cases the request, the progress and the result live in Onsen, including the files Codex makes.

## Run a separate Agy member

`CODEX_RUNNER_ENGINE=agy` selects Antigravity CLI in this same program. Unset or `codex` keeps the Codex setup below. One process serves one member. Give Agy its own root, state directory and credential, even on the same Mac. Session IDs belong to the engine that created them.

### Onsen and launchd

1. **Onsen administrator** — create the mesh identity `agy` (kind `agent`, scope `mesh`, runtime empty), provision its credential at `~/.config/mesh/agy.credential` (mode 600) on the Mac mini and add `agy` to the fleet roster with machine and description, no URL. The runner's first observation registers the member. Confirm it appears in the Onsen member list before enabling the bot.
2. **Mac mini operator** — use a persistent checkout containing this change. Verify `agy --version` and a short print turn as the launchd user. Run `agy login` if needed. Agy inherits this user's HOME and CLI settings. Review the account's tools and permissions before taking work. Codex home setup and `CODEX_BIN` do not apply. The [example plist](com.btai.agy-runner.plist.example) assumes `AGY_BIN=$HOME/.local/bin/agy`, member `agy`, root `~/onsen-agy`, state `~/onsen-agy/.runner`, progress on and model `gemini-4-carbon-low`.
3. **Member owner** — pick a recipient for `CODEX_RUNNER_ALERT_TO` (Onsen member name) to enable undelivered-answer Calls. Optionally set `CODEX_RUNNER_HOME_THREAD` to a stable ID such as `agy#t-abcd1234` to share a session across unthreaded Calls. Both are unset in the example. With no recipient a missed delivery still triggers one rewrite and an error in the log and health. The normal limits, queue merging and per-thread routing apply.

For deployment, run from this directory. Check the rendered paths and verify that `--whoami` identifies `agy` before starting the job. If changing the identity, pass the same agent and credential settings to the one-shot commands as to launchd.

```sh
mkdir -p -m 700 "$HOME/onsen-agy" "$HOME/onsen-agy/.runner" "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/com.btai.agy-runner.plist"
sed "s#__HOME__#$HOME#g; s#__RUNNER_DIR__#$PWD#g" com.btai.agy-runner.plist.example > "$plist"
plutil -lint "$plist"
CODEX_RUNNER_ENGINE=agy bun codex-runner.ts --whoami
launchctl bootstrap "gui/$(id -u)" "$plist"
# Once the first observation has registered the member
CODEX_RUNNER_ENGINE=agy bun codex-runner.ts --profile
```

### Telegram handover

**Bot owner and Mac mini bridge operator** — prepare a private directory outside the runner's swept work folders, e.g. `/Users/btai/onsen-bots/agy/.telegram-state` (700). Provision the bot's `TELEGRAM_BOT_TOKEN` in its `.env` (600) using the operator's secret provisioning process. Keep it out of the runner, plist, logs and git. Put `access.json` (600) alongside it. For a restricted DM, replace the placeholder with the allowed numeric Telegram user ID as a string.

```json
{"dmPolicy":"allowlist","allowFrom":["<telegram-user-id>"],"groups":{},"pending":{}}
```

If reusing `@antigravity_the_stonebot`, schedule a cutover and stop the old poller (`com.btai.agy-tg-bridge`) before enabling this mapping. Telegram permits only one poller per token. Existing TUI sessions and bot history are not imported.

In the Mac mini [telegram-bridge](../telegram-bridge/README.md) settings (`~/.config/crab-labs-plugins/env`), append the following mapping to the existing comma-separated line, preserving all other members. Include `agy` in the `ONSEN_BRIDGE` list or keep an existing `*`. The following example lists only Agy.

```sh
ONSEN_BRIDGE=agy
ONSEN_BRIDGE_STATE_DIRS=agy=/Users/btai/onsen-bots/agy/.telegram-state
```

The bridge's own environment takes precedence. It rereads settings every 30 seconds and refreshes the Onsen member list every five minutes. Verify the `agy` endpoint is `ok` and an authorized DM appears in Onsen with one delivered answer. To roll back, remove only Agy's mapping/list entry, wait for the bridge to release the bot, then restore the previous poller. Stop the new runner with `launchctl bootout "gui/$(id -u)/com.btai.agy-runner"`.

### Print protocol and limitations (agy 1.5.31)

```sh
agy --output-format stream-json --sandbox --mode auto --disable-slash-commands --add-dir "$PWD" --model gemini-4-carbon-low -p='Reply only kiwi. No tools.'
```

- The child runs in the job folder. `--add-dir` adds it to the workspace. `--sandbox` restricts terminal operations, and `--mode auto` still reported `request-review` in the probe. A simple `echo 42` worked. A tool requiring interactive approval may be unavailable or hit the runner timeout. The runner never passes `--dangerously-skip-permissions`. `CODEX_RUNNER_SANDBOX` and the Codex-specific #dev network override have no agy equivalent here. Optional effort values are `none|low|medium|high|xhigh|max`. Agy #dev inherits ordinary effort unless explicitly overridden.
- A downloaded image is named in the prompt as `@"my tile.png"`. The model used `read_file` and identified the test color. This relies on tool access and model behavior. Print mode has no Codex-style `-i` image flag.
- Each stdout line is an event. Save `init.conversation_id` and pass `--conversation <id>` on the next turn. Group `step_update` events by `step_index` and join `agent_response.text_delta` values including the last `DONE` delta. Ignore tool and thinking text for replies. There is no commentary phase. A later tool or response identifies the preceding completed text as progress. With `CODEX_RUNNER_PROGRESS=1` the runner sends those model notes to the person's conversation and drains any remaining notes before a successful answer. It sends no synthetic acknowledgment.
- A successful `result.status=SUCCESS` closes the turn. Use the final response step for `last-<n>.txt`. In a two-step probe `result.response` contained both `checking` and `kiwi`, so it is a fallback only when there are no response deltas. An invalid conversation returned `ERROR` and exit 1. A 1 ms print timeout returned `ERROR`, `finished_reason=print_timeout` and exit 3. A missing result, empty answer or failed process also fails the job. The report includes the last available model text.
- Both outgoing Call reply paths depend on the original tool output containing the Onsen send receipt with `to` and `call_id`. The CLI preserves command output in `step_update.tool_info.output`. The runner can route replies when that receipt is available. Provision any approved calling tool separately. The runner strips `ONSEN_*` and `CODEX_RUNNER_*` from the child environment, then adds the per-job tmux label.
- `agy acp --stdio` advertised image prompts and session load/resume in the JSON-RPC initialize handshake. Print mode fits the existing one-process-per-turn timeout and recovery model. The runner can replay the NDJSON file after restarting without maintaining a bidirectional ACP client or rebuilding a live connection.

## What it does

1. **Take.** It uses the codex credential and the same pull every daemon uses: `GET /api/onsen/inbox` (long poll) and `POST /inbox/ack`. That pull brings in Calls and replies to Codex's answers. It also polls `GET /api/onsen/forms/inbox` (long poll) for messages Joey writes on the page (items marked `say`).
   - A person's message comes on the same inbox as an item of kind `person_message` (Onsen 0.33.0, WO-193): a message a bridge carried in from Telegram (`via: telegram`), or one written on the page for an agent Onsen gives page messages this way (`via: web`). It is a job as a page `say` is: the same session (the chat's, or the conversation's when it has no client chat), folder, run and delivery facts. Its text may be empty (a photo with no caption). Attachments with a `url` are downloaded; ones without (a file only Telegram has) are named in the prompt as not available. What it replies to, the quoted passage and where it was forwarded from go into the prompt too. A `person_edit` is logged and acked; it starts nothing.
   - Each item is first written to the state file, then acked.
   - Not work, acked and left alone: silent notices, mail bells, Action presses, and anything that is neither a Call nor a reply. A mail is read only on take, with `CODEX_RUNNER_MAIL=1` (below); on this pull a mail bell is always left. A peer_call that arrives without its Call id is looked up by its number once after 35 s. If it still has none, it is a poke.
   - **On take (WO-212, `ONSEN_TAKE`).** Onsen switches a member from this pull to Items one member at a time (CONTRACT §4b). With `ONSEN_TAKE=<member>` (or `*`) the runner asks Onsen which path its member is on, with the daemons' own take code (`onsen-take.ts` TakeMode, `onsen-items.ts` ItemPeek, `onsen-receive.ts` ItemReceiver):
     - Onsen says pull (`409 not_take_member`): the pull and the forms inbox above run exactly as without the switch. Asked again every minute.
     - Onsen says take: the pull and the forms inbox stop. What the pull took and did not ack blocks the first take until Chiron decides each one (ruling 99, the daemons' rule). Then the runner peeks at its waiting Items (`GET /v1/members/<m>/items?wait=25&connector=…`) and takes them by id (`POST …/items/take`, an Idempotency-Key):
       - a person's message (`message`; also a typed command, `control` with a message): taken at once, a job as above; messages that come in while its session runs join its next run (WO-236), each reported on its own;
       - a Call (`call`, `schedule`, `alert`): taken when a slot is free (`CODEX_RUNNER_MAX` counts the jobs not yet started too), else left waiting in Onsen, where its Call stays queued, and taken when a job ends;
       - not work, taken and settled with no job: `notice`, `keepwarm`, `resume`, `self` and a form answer → `completed`; a press (`control` with no message) → `not_applied`; an edit of a message already taken (`edit_of_item_id`) → `completed`, noted as `person_edit` was;
       - a `mail`: left waiting (its deadline tells the sender), unless `CODEX_RUNNER_MAIL=1` (WO-240). Then it is handled the way a Claude member handles mail, and the runner never writes a reply in the model's place (Joey TG mnemosyne:302):
         - taken like a Call: when a slot is free, else left waiting; one mail is one run, never merged with others. Its session is chosen like a Call's: the item's own thread, else `CODEX_RUNNER_HOME_THREAD`, else a new one. A mail Item with no `mail_id` is completed with no job;
         - when its job starts, before anything runs, the runner opens the mail as its recipient (`GET /mail/<id>`, so the sender sees it read) and reads its ticket number from `GET /v1/mail/<id>` (else `WO-<n>` in the title or the body's first line). A mail Onsen will not open (404, 403) or one the sender withdrew is not run, and its Item is completed. If Onsen does not answer, the runner asks again and runs nothing until it has the mail;
         - the prompt gives the facts (sender, title, what the sender asks, the ticket, the deadline, the mail it answers, whether the sender wants a reply, the body) and the rule: the run's last message is the reply, sent as it is; a last message whose first line is 「不回信」 means no reply;
         - after a completed run: the reply (`POST /mail/<id>/reply {body}`, the last message verbatim, no title and no files), unless the last message declines; then the mail is checked off (`POST /mail/<id>/check`), then the Item is completed. A reply Onsen refuses (400 for a program's mail such as board or alert-dispatcher, 403, 404) is logged once and not sent again. A reply whose outcome is not known (no answer, a 5xx, a restart in between) is sent again only after `GET /v1/mail/<id>` shows no reply from this member;
         - after a failed run (non-zero exit, time limit, no last message): no reply, and the mail is not checked off. It stays read and its deadline tells the sender. The Item is completed and the failure is logged;
         - no progress notes and no `CODEX_RUNNER_REPORT_CONVERSATION` copy for a mail run.
     - Each Item is reported once per claim, from the state file's outbox (`PUT /v1/items/<id>/report`, retried until Onsen says 200; nothing new is taken while a report waits): `in_session` when its job starts, `completed` when the job is over. A failed run is `completed` too; its Call's result says `failed` (ruling 58). A Call's result goes first, result-only (`PUT /v1/calls/<id>/state {result}`), and the Item is reported only after Onsen took it (ruling 87). No accepted / running PUTs and no delivery facts on take: the Item is the receipt.
     - The claims are renewed by the status report (`connector`, `held_item_ids`, every 15 s). A restart keeps them: the next process follows the run and reports the same claim. If the runner was away longer than 45 s, the Item comes back `waiting` (cut); it is taken again for the same job, never a second one. A settled Item Onsen gives again is completed at once.
     - Unset: pull only, as before (no probe).
2. **Session.** A Codex session belongs to a thread, not to a whole conversation (Chiron's ruling, mesh 12527, 11-26 08:21Z; the same rule as our own agents, where a thread belongs to one session).
   - An agent's item that carries a thread (`payload.thread` or `refs.thread`) belongs to that thread's session. The first item starts it and the next ones resume it.
   - An item that carries no thread starts a new session with a new thread `codex#t-<12 hex>`. The answer carries that thread: the reply's `payload.thread` and `refs.thread`, and a line in the Call's result.
   - So the caller's `reply_to` of the answer resumes that session, because its daemon fills in the thread of the message it answers. A send with `thread=codex#t-…` resumes it too.
   - With Onsen 0.29.2 such a reply is a Call of its own in that thread, because Codex takes work (`members.takes_work`, declared by the runner at start): it gets accepted, running and completed, and its files on the result. Against an older Onsen it is a follow-up without a Call, and its answer still comes back as a reply.
   - Joey on the page has one session per DM, ongoing.
3. **Accept.** For a Call, it PUTs `accepted` to `/v1/calls/<id>/state`.
   - The session's folder is `~/onsen-codex/<Onsen conversation id>/<sub>/`. `<sub>` is the item's thread, `call-<id>` for a session started by a Call with no thread, or `dm` for Joey's DM. Two sessions never share a folder, so neither sees the other's new files.
   - A folder stays for its thread's follow-ups. Once nothing has used it for `CODEX_RUNNER_KEEP_H` hours (24), the hourly sweep removes it, unless a git repo in it holds work no remote has: tracked changes, files never committed (not ignored by `.gitignore`, not `node_modules`), stash entries, or a branch or HEAD commit no remote-tracking ref reaches after one fetch of origin. A kept folder is named once in the log (`folder … kept`). A folder a job is in is never touched (12-01, Hephaestus #202095: 111 folders, 11 GiB).
   - When a job ends, a process still running whose command line names a path inside its folder, outside its process group, gets SIGTERM, then SIGKILL after the grace period (Call 1197's probe lived 2 d 14 h).
   - The item's attachments are downloaded into that folder with the credential, only from Onsen's own origin.
4. **Run.** For a Call, it PUTs `running`. Then it runs:

   ```
   codex exec --skip-git-repo-check -s workspace-write -C <dir> --json -o <dir>/last-<n>.txt [-i <image>…] -- "<text>"   < /dev/null
   ```

   - The next items of a session use `codex exec --skip-git-repo-check -s workspace-write -C <dir> resume <session> --json -o … -- "<text>"`: `-s` and `-C` before `resume`, `--json`, `-o` and `-i` after it. `<session>` comes from `thread.started.thread_id` in the `--json` events of the session's first run.
   - stdout and stderr go to `<dir>/.codex-runner/run-<n>.jsonl` and `.stderr`.
5. **Finish.**
   - **Completed**: `result.body` is the last message.
     - Files new or changed in the folder by this run are uploaded with `POST /v1/files` and listed in `result.attachment_file_ids`. Hidden files and `last-<n>.txt` are excluded. At most 20 files, each at most 25 MB. Files over either limit are named in the body.
     - A peer's item also gets a reply with `POST /send`: kind `peer_call`, `reply_to_id` set to its number (for a follow-up without one, the number of the Call that started the session), the session's thread, the same files attached, and the file URLs and Mac mini paths in the text.
     - Always. An incoming `no_reply` means the caller owes Codex no answer; it never keeps Codex's answer to that work back (Chiron 08:49Z: a `reply_to` is always sent `no_reply`, and its answer reached no one).
     - A page message's answer is recorded with `POST /messages` and carries its files. Its delivery facts are delivered, in_session, seen and turn_end.
     - A person_message's answer is written new-style (Onsen 0.35.0, CONTRACT §7d): `POST /messages` with `{conversation_id, idem_key, sent_at, body, sender: "main", turn_id, attachment_file_ids?}`, no `agent`, `client`, `chat`, `client_msg_id` or `delivery`. Onsen decides which bridge draws it. Its delivery facts are keyed on the message's own client numbers (`via: telegram`: `client.name`, `client.chat`, `client.msg_id`, which Onsen turns into the bridge's receipts; `via: web`: `form-<message id>`), idempotent under `codex:pm-<message id>:<state>`.
   - **Failed**: the exit code is non-zero, or the run passed `CODEX_RUNNER_TIMEOUT_S`. On timeout the process group gets SIGTERM, then SIGKILL 10 s later. `result.body` holds the error and the last 30 lines of stderr.
   - However codex ends, its process group gets SIGTERM, then SIGKILL 10 s later, so nothing it started lives on (Chiron 08:49Z note 3).
6. **Limits.**
   - At most `CODEX_RUNNER_MAX` items run at once, across sessions. The rest stay `queued` in Onsen. Onsen sets that state itself; the runner sends no PUT until it starts an item.
   - Two items of one session never run at once, because two resumes would interleave its history. The second waits for the first.
7. **Status.** It PUTs `/v1/members/codex/observation` at each change and every 15 s.
   - While alive it is online.
   - While any item is being worked on, the main session is running with `doing {kind: tool, tool: "codex exec"}`. The member page shows 「執行中・codex exec」.
   - Otherwise the main session is idle (閒置).
   - At a clean stop it reports offline.
8. **Restart.**
   - The runs in flight keep going in their own process groups, and the next start follows them.
   - A run whose process is gone is settled from what it left. If its events show the turn completed and the last message is there, it is completed. Otherwise it is failed, with a note.
   - Reports interrupted by a restart are sent again; each one is idempotent.

Codex never starts anything on its own (with `CODEX_RUNNER_WAKE=1` its own registered background work ending starts a run of the session that registered it) and never posts on the wall. It reads its mailbox only with `CODEX_RUNNER_MAIL=1`, through take. Its credential goes only to Onsen and is never logged.

## Codex's own home

The member runs with a Codex home of its own, not the Mac's personal one (Chiron 08:49Z note 2). Until 0.29.2's runner it used the personal setup: 26 enabled plugins (Gmail, Google Drive, GitHub, Slack, Notion, Cloudflare, context7, browser and computer use among them), the `node_repl` and `computer-use` MCP servers, 15 skills in `~/.codex/skills` and 8 in `~/.agents/skills`, the personal `AGENTS.md`, a notify hook and memories.

- `CODEX_HOME=~/onsen-codex/.codex-home` and `HOME=~/onsen-codex/.codex-home/home` for the child. `HOME` matters because Codex reads `$HOME/.agents/skills` whatever its home is.
- `config.toml` keeps only the personal `model` and `model_reasoning_effort` lines. It has no MCP servers and no plugins, and it turns off apps, hooks, memories, browser and computer use, and the bundled skills. Image generation stays on.
- The login is the personal home's `auth.json`, through a symlink, and `auth.lock` is linked too. That way there is one login and one refresh token. Codex writes a refreshed token through the link (`resolve_auth_file`) and takes the same lock. A copy would be a second holder of the same refresh token, and when either side refreshed, the other would be logged out.
- The child's environment has none of the runner's settings (`CODEX_RUNNER_*`, `ONSEN_*`).
- **The fleet's rules (WO-243, Joey TG mnemosyne:334).** Every Claude member reads the fleet's rules (`~/.claude/CLAUDE.md`) each turn; a Codex member reads them too. The member root (`CODEX_RUNNER_ROOT`) is made Codex's project root: `--setup` writes the marker `<root>/.codex-root`, links `<root>/AGENTS.md` to the rules file (one source: a change is read by the next run), and puts `project_root_markers = [".codex-root"]`, `project_doc_max_bytes = 131072` (the rules are over Codex's default 32 KiB) and `[projects."<root>"] trust_level = "trusted"` in `config.toml`. Codex then reads the root's `AGENTS.md` (the fleet's rules) in every run folder under the root, and its home's `AGENTS.md` (the member's persona) as before. Without `--force`, an existing `config.toml` gets only the lines it is missing. With `--force` it is written again, and the member's own `[sandbox_workspace_write]` and `[projects."…"]` tables (with the comment lines above them) are kept. A root `AGENTS.md` that is a file of its own is left alone. `CODEX_RUNNER_FLEET_RULES` names another rules file; `off` writes none of this. Agy reads `GEMINI.md` instead and is not changed here.
- If the home is missing, each item fails with a note that names `--setup`. It never falls back to the personal setup. `CODEX_RUNNER_CODEX_HOME=inherit` opts back into the inherited home on purpose.
- `--setup` makes it once and is safe to run again:

  ```sh
  bun codex-runner.ts --setup          # writes config.toml, links auth.json and auth.lock, the root's .codex-root and AGENTS.md (WO-243), copies the runner's session rollouts
  bun codex-runner.ts --setup --force  # writes config.toml again, replaces a non-link auth.json
  ```

  It also copies the rollout files of the sessions the runner already has (from `state.json`) into the new home, so a thread started before the switch still resumes. It never reads or prints the login.

## Needs

- **Onsen with the WO-184 part 2 change** (fleet-core). It adds `POST /v1/conversations`, without which Joey cannot open a chat with Codex on the page. It also adds `attachment_file_ids` on the record route, so Codex's answers to Joey carry their files. Calls work without it. Against an older Onsen, the answer to a page message says where the files are.
- **A mesh credential for the identity `codex`**, kind `agent`, with the `mesh` scope. Its runtime stays empty: an identity whose runtime is set (other than claude-code) is a BTCC mailbox identity, and BTCC would not write its Onsen inbox. The credential file is `CODEX_RUNNER_CREDENTIAL_FILE`, mode 600.
- `codex` in the fleet roster (name, machine, desc; no url), so that `send_to_agent` finds it.
- The Codex CLI, logged in, for the same user: `codex exec` works in a terminal.

## Start, stop, roll back

```sh
mkdir -p ~/onsen-codex/.runner
sed "s#__HOME__#$HOME#g" com.btai.codex-runner.plist.example > ~/Library/LaunchAgents/com.btai.codex-runner.plist
bun codex-runner.ts --setup         # Codex's own home (below)
bun codex-runner.ts --whoami        # the credential reads; GET /v1/me says codex, kind agent
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.btai.codex-runner.plist
tail -f ~/onsen-codex/.runner/runner.log   # "codex-runner up", then its first status report makes the member
bun codex-runner.ts --profile       # once: display name Codex, role 外部模型（OpenAI Codex CLI）：審設計、寫程式、生圖, takes_work
```

- **Restart after a code update** (git pull of the plugin checkout): `launchctl kickstart -k gui/$(id -u)/com.btai.codex-runner`. Runs in flight are followed by the new process. The first start of a runner with Codex's own home needs `--setup` before it.
- **Stop**: `launchctl bootout gui/$(id -u)/com.btai.codex-runner`.
  - Onsen shows Codex offline. Calls sent to it stay queued in Onsen, and the next start takes them.
  - Runs in flight keep going to their end. To stop them as well: `pkill -TERM -f 'codex exec --skip-git-repo-check -s workspace-write -C '"$HOME"'/onsen-codex'`.
- **Roll back**: stop it as above and remove the plist. Nothing else on the machine depends on it.
  - Retiring Codex also needs three more steps: revoke the credential (mesh_admin, A2A-COMMS 寄件人憑證), take `codex` out of the roster, and remove the folder.
  - A bad release: the plugin checkout back to the commit before it, then the restart above.

## Environment

| Variable | Default | |
|---|---|---|
| `CODEX_RUNNER_CREDENTIAL_FILE` | `~/.config/mesh/codex.credential` | the `codex` mesh credential; read again when the file changes |
| `ONSEN_BASE` | `https://core.kbro.ai/api/onsen` | |
| `ONSEN_HOST` | the host name | the member's machine in Onsen (the plist sets `macmini`) |
| `CODEX_RUNNER_ROOT` | `~/onsen-codex` | one folder per conversation |
| `CODEX_RUNNER_STATE_DIR` | `<root>/.runner` | `state.json`, `onsen-inbox.json`, `runner.pid` |
| `CODEX_RUNNER_LOG` | `<state dir>/runner.log` | also on stderr (launchd's err log) |
| `CODEX_RUNNER_MAX` | `3` | runs at once |
| `CODEX_RUNNER_STALL_S` (`CODEX_RUNNER_TIMEOUT_S` read as the same) | `1200` | 12-22 (Chiron mesh 57181): a run, or a resident turn, is stopped only after this long with no event and nothing written in its folder, never by the clock (1800 s stopped runs that were still working; j416 took Nestor's Call 27821 down with it). A resident turn is interrupted and what it had not answered is listed in the next turn; `CODEX_RUNNER_KILL_GRACE_S` (10) between SIGTERM and SIGKILL for a run. `CODEX_RUNNER_DEV_STALL_S` (`DEV_TIMEOUT_S`; 1800) for #dev |
| `CODEX_BIN` | `codex` | the plist gives the Homebrew path |
| `CODEX_RUNNER_SANDBOX` | `workspace-write` | `-s` |
| `CODEX_RUNNER_DEV_TIMEOUT_S` | `3600` | a `#dev` item's limit; stopped there, it goes on once in the same session before it counts as failed |
| `CODEX_RUNNER_DEV_REPOS` | the four below | more `#dev` shortcuts, `name=/abs/path,…` (bt-control-center, fleet-core, crab-labs-plugins, Joey-Crablabs-Skills are built in; any absolute path to a local git repo works without one) |
| `CODEX_RUNNER_DEV_PG` | `postgresql://postgres@127.0.0.1:55432` | the throwaway PostgreSQL the `#dev` brief names |
| `CODEX_RUNNER_MODEL`, `CODEX_RUNNER_EFFORT` | unset | the runner's own model and reasoning effort (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`: the CLI's list): every run gets `-m <model> -c model_reasoning_effort="<effort>"`, and `--setup` writes them into Codex's own `config.toml`. Never the personal `~/.codex/config.toml`'s (Chiron mesh 13227). Unset: Codex's own home's config decides |
| `CODEX_RUNNER_DEV_EFFORT` | `max` | the effort of a `#dev` item (Chiron #200750); ordinary calls keep `CODEX_RUNNER_EFFORT`. `ultra` is accepted, not the default (not measured with the sandbox and the time limit) |
| `CODEX_RUNNER_AGENT` | `codex` | the member name (must be the credential's identity) |
| `CODEX_RUNNER_WAIT_S` | `25` | the long polls |
| `CODEX_RUNNER_CODEX_HOME` | `<root>/.codex-home` | Codex's own home (`CODEX_HOME` for the child); `inherit`: the inherited one |
| `CODEX_RUNNER_CHILD_HOME` | `<codex home>/home` | the child's `HOME` |
| `CODEX_RUNNER_AUTH_FROM` | `~/.codex` | `--setup`: the personal home whose `auth.json` is linked and whose sessions are carried over |
| `CODEX_RUNNER_FLEET_RULES` | `~/.claude/CLAUDE.md` | `--setup`: the fleet's rules, linked as `<root>/AGENTS.md` (WO-243, above); `off`: no link, no marker, no project keys |
| `CODEX_RUNNER_TMUX` | the first of `/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, `/usr/bin/tmux` | the real tmux behind the per-job shim (below); none found: no shim |
| `CODEX_RUNNER_KEEP_H` | unset (never) | 12-22 (Chiron mesh 57181: it took astra-master's `knowledge/lines`, `data/T319`, kot-astra's `knowledge/lines`, `263/dm`, agy's `267/dm`): set it where a sweep is wanted (#dev clones). Only a folder the runner made for one job (`.codex-runner` inside) is ever taken, never a conversation's (`dm`, a thread's) nor the member's own. hours a finished folder stays unused before the sweep removes it (`0`/`off`: never) |
| `CODEX_RUNNER_SWEEP_S` | `3600` | how often the sweep looks |
| `CODEX_RUNNER_HOME_THREAD` | unset | `<agent>#t-<hex>`: a Call or follow-up that carries no thread (a schedule's run, a peer's call) joins this thread's one session instead of starting a new one, so a member called every 30 minutes keeps one line of thought (12-16, Joey TG nestor:13383). They run one at a time, in arrival order. Items carrying their own thread, and Joey's DM, keep their own sessions. Not a thread: ignored, named once in the log at start |
| `CODEX_RUNNER_REPORT_CONVERSATION` | unset | an Onsen conversation id (KOT Astra: `263`, Joey's DM with it): the answer of every Call from the scheduler (`sender` scheduler or `refs.schedule`) is also written into that conversation, so the person sees each scheduled report (12-16, Joey TG nestor:13375, Nestor mesh 44318). Answers to peers' Calls go to the peer only. Once per run (its own key `…:report`), retried until Onsen takes it. Not an id: ignored, named in the log at start |
| `CODEX_RUNNER_TMUX_ROOT` | `/tmp` | each job's own `TMUX_TMPDIR` is `<root>/cx-<agent>-<job>` |
| `ONSEN_TAKE` | unset | `<member>[,…]` or `*` (the daemons' switch): this member may be on take; Onsen says which (above). The connector id is `<state dir>/onsen/connector-id`; the state file keeps the claims (`items`) and the reports not yet taken (`item_reports`) |
| `CODEX_RUNNER_MAIL` | on | 12-22 (Chiron mesh 57181): on unless `0` (kot-astra never had it set: its mail waited unread). `1`: on take, the member reads its mail (WO-240, above). Each mail is opened when its run starts, the run decides whether to reply (its last message is the reply, or begins 「不回信」), and the mail is checked off after a completed run. Unset or `0`: a mail is left waiting, as before. Any other value: off, named once in the log at start. Needs `ONSEN_TAKE`; on the pull a mail bell is always left |
| `CODEX_RUNNER_PRIORITY` | unset | `1` (12-21, Mnemosyne #216416/#216417: on astra-master one alert a minute ran ahead of Nestor's Calls for about 70 minutes): a person's message, an agent's Call, an alert (12-21, Chiron mesh 57046: an alert is as urgent as a Call) and a mail run before schedules, both when the runner takes from Onsen and when it picks the next job of a session. Alerts and schedules never take the last free slot (with `CODEX_RUNNER_MAX` over 1), so a Call that comes in is always taken and runs as soon as the job in its session ends. An alert is taken only when no alert is queued already; then one monitor's waiting alerts are taken together and only the newest runs. A monitor is the alert's severity, source and node, read from the dispatcher's line 「【警報 x】alert N：source / node / chart = value」 (the id, chart and times differ each time). The older ones are not run: each Call's result is a one-line runner note naming the Call it was merged into, and its Item is completed, never failed. Alerts already queued when the switch came on are merged the same way. A schedule's fires are merged the same way by schedule (`refs.schedule`): several fires of one schedule waiting at once run once, the newest (each schedule id on its own; the older fires' Calls get the runner note and are completed). An alert whose text has no such line is never merged. Unset or `0`: first in, first out, as before. Any other value: off, named once in the log. Needs `ONSEN_TAKE` |
| `CODEX_RUNNER_WAKE` | on | 12-22: on unless `0`. `1` (12-21, Nestor mesh 55048; Joey TG nestor:17576/17580): the member is woken the moment its background work ends, not at a clock minute it guessed. Every run gets `codex-wake` on its PATH (`<state dir>/bin/codex-wake`, this checkout's `codex-wake.ts`) and `CODEX_WAKE_DIR` / `CODEX_WAKE_SESSION` (the session that registers). `codex-wake run [--label L] [--timeout 2h] [--cwd DIR] -- <command>` starts the command in its own process group with its own log and exit code (the stray reaper leaves that group alone; its TMPDIR is its own); `codex-wake watch [--label L] [--timeout 2h] (--file PATH | --pid N)` waits for a file or a process started some other way; `codex-wake list`, `codex-wake cancel <id>`. Every `CODEX_RUNNER_WAKE_POLL_S` (3) the runner looks: an ended one starts a run in the session that registered (「〔背景工作結束〕label」, the exit code, the log's last lines; in the resident thread one line and the last 8 lines), once; one past its timeout (default 2 h, at most 24 h) starts one more (「〔背景工作逾時〕」) and is still waited for. Wakes of one session that came in while it was busy run together in its next wake run, each job its own section (as a Claude agent reads the notifications of its turn at once): a session has at most one wake waiting. A wake holds no slot (it is no Onsen item), and with `CODEX_RUNNER_PRIORITY=1` it runs after a person's message, a Call or a mail and before alerts and schedules. A woken run has no Onsen item and sends its last message to no one: the member tells whom it wants with its own sending. Registrations live in `<state dir>/wake/` (pending, fired, runs) and survive a restart. Unset or `0`: off |
| `CODEX_RUNNER_PROGRESS` | on | 12-22 (Chiron mesh 57181): on unless `0`: a person's conversation sees the run's progress notes, as with a Claude member |
| `CODEX_RUNNER_WALL_PROBE_S` | `60` | 12-22 (Chiron mesh 57181, WO-198): while the account's usage limit holds, a tiny read-only run every this many seconds looks whether it lifted; lifted: work starts again at once (12-20 the members waited 6 h 45 min for the time Codex gave). `0`/`off`: wait for that time |
| `CODEX_RUNNER_RESIDENT` | on (a Codex member with `CODEX_RUNNER_HOME_THREAD`) | 12-22 (Chiron mesh 57181; Joey TG chiron:3678: as a regular Claude member): the member is one resident conversation. `app-broker.ts` keeps its `codex app-server` (outlives a runner restart; socket `<CODEX_RUNNER_TMUX_ROOT>/cxa-<member>.sock`) with one thread, the home session's history. Whatever comes (a person's message, a Call, an alert, a mail, a wake, a schedule) goes in at once: `turn/steer` into the turn going on, else `turn/start`. Each item carries its tag 〔#j…〕; the member answers it with the fleet tool `answer` (`fleet-mcp.ts`, `<TMUX_ROOT>/cxr-<member>.sock`) as soon as it is handled, and the runner sends that where the item came from. A turn that ends with one item it alone held: the turn's last message is its answer; more than one: the next turn lists them once, then the last message. No fork, no slots, no priority tiers, nothing merged or dropped (FORK, PRIORITY, MERGE_CALLS, MAX do not apply; a #dev item still runs on its own with MAX). The usage limit is probed with `account/rateLimits/read`. `0`: one `codex exec` per item, as before |
| (what stays in the resident thread) | — | 12-22 (Chiron #217445: both members compacted every 11 to 14 minutes, 77 s each): a compaction of Codex 0.177.3 keeps the newest 64,000 tokens of **user messages** (`compact_remote_v2.rs`), and every item was one; old wakes filled it. Now only a person's words are a whole user message. An item of a peer or a program is one line, its text beside it in `additionalContext` (a tool output named after the item, `j123`; over 36,000 bytes: its opening and a file): a compaction keeps it while it is open and drops it once answered. A wake is a tool output `codex_wake` (one line, the log's last 8 lines), put in with `thread/inject_items`; with no turn going on it starts one without a user message. The runner's own lines are developer messages. None of these survive a compaction. A wake is over once the model went on after it (in one go, not one by one at the turn's end: Hephaestus #217439); one put in while the turn was ending goes in again. After each `contextCompaction` item the member gets one line: read the anchors, and which items are open. Once per thread from before 12-22: compacted between two turns and moved to a new thread with its summary, people's words, Calls and mails (`resMove`; a long turn is asked to end for it; three failures: left as it is) |
| (the resident member's tools) | — | 12-22 (Chiron mesh 57181 §四): the app-server is given two MCP servers, both approved (approval policy never denies a tool that asks): `fleet` (`fleet-mcp.ts`: `answer`, `open_items`, `send_to_agent` feed/mail/call, `chat_history`, `watch`, on Onsen with the member's credential) and `board` (the K.Bro board, `<root>/.secrets/board-token.env` from `board-onboard.sh`; the token only in the app-server's environment). Joey's personal plugins are never given. An app-server an older runner started (its hello's tag differs) is restarted the next time no turn goes on |
| `CODEX_RUNNER_FIRST_REPLY_S` | `60` | 12-22 (Chiron mesh 57868; Joey's message to KOT Astra waited 21 minutes with nothing said): a person's item carries 「先用 reply 回他一句」. The fleet tool `reply` writes a new message into that person's conversation (it pushes) and leaves the item open, as many times as wanted; `answer` is the last one and closes it. A person's item with neither after this long gets one reminder steered to the member (the member writes the reply; the runner writes nothing to the person, Joey TG mnemosyne:302). `reply` on an agent's or a program's item is refused (progress is not reported to peers). The status line shows what the resident turn does (a tool, or thinking), not `codex exec` |
| `CODEX_RUNNER_FLEET_DOC` | `~/Development/Joey-Crablabs-Skills/codex-members/FLEET.md` | 12-22 (Chiron mesh 57896): the fleet's file for Codex members, linked as `AGENTS.md` into the resident thread's folder (Codex reads the project's AGENTS.md files from the root down to that folder when the thread loads; `developerInstructions` would not do: a resumed thread keeps the ones it started with, bench 08:1xZ). The persona, the root `AGENTS.md` (the global rules) and this file are in the app-server's tag: any of them edited → the member is asked to roll its turn over and the next turn reads them. `reply` takes `to: "joey"` too (a message into the member's conversation with Joey, `CODEX_RUNNER_REPORT_CONVERSATION`). A compacted thread gets one line steered: read `<root>/knowledge/REANCHOR.md` and its anchors first. The member's PATH has `~/.local/bin` (`owner`, `ops`). A mail's protocol says answer with `answer`. A stale app-server is SIGKILLed 5 s after SIGTERM; no turn ever starts in it. `off`: no file |
| `CODEX_RUNNER_MERGE_CALLS` | unset | `1` (12-20, Nestor mesh 55218: on astra-master his Calls waited in Onsen behind one 30-minute run each, a real-money release among them): a Call is taken the moment it comes, whatever `CODEX_RUNNER_MAX` says (it only bounds the runs at once), and the Calls of one session still queued when its next run starts run in that run together, in the order they came, each its own section (as a Claude agent reads every message of its turn at once). The run's last message is each one's result and reply, and each Item is completed. With `CODEX_RUNNER_PRIORITY=1` the run reads everything queued for its session (12-20 22:0xZ: 43 schedule fires and 82 alerts had waited five hours behind Calls and wakes): Calls, the member's own wakes, schedule fires (the newest of each schedule), alerts (the newest of each monitor) waiting in Onsen are taken when the run starts, in that order, each its own section; its last message is each Call's and each fire's result and each caller's reply; alerts and wakes are answered to no one. Not merged: `#dev` items, mail, a person's messages. Unset or `0`: one run per Call |
| `CODEX_RUNNER_WALL_FORWARD` | unset | `<member>` (12-20, Nestor mesh 55423, 55487): while the account's usage limit holds, a Call or an alert sent to this member is taken and forwarded to that member, the original recipient, sender and Call named: a Call and a critical alert, as a Call. A warning alert is not forwarded (12-21, Nestor #216700: the alert system sends him his own copy of the same event, and a forwarded one only made Joey hear of it twice); it waits. Calls and alerts already taken when the limit hit go too. The original Call's result says where it went. Schedules, mail and a person's messages wait. The first run after the limit lifts starts with the list of what was forwarded. Unset: they wait in Onsen |
| `CODEX_RUNNER_FORK` | unset | `1` (12-21, Chiron mesh 57046; Joey TG nestor:18238: on astra-master a page alert waited 20 minutes behind a run of its session, a Gate transfer stuck 37 minutes): a Call or an alert for a session whose run is going on starts at once in a fork of that session (`codex exec … fork <session>`, the session's context up to now) instead of waiting for the run to end, never killing the running one (a trading step stopped halfway is worse). The fork's prompt opens with what the running run did last (its latest messages and commands). Its answer goes to its callers as every answer does, and the session's next run starts with what the forks answered. Each urgent one that comes while forks are going starts a fork of its own while `CODEX_RUNNER_MAX` has a slot (12-21 21:40Z: an alert waited 5.5 minutes behind a fork that ran 28); the ones already waiting when a fork starts merge into it. A fork is told to handle its urgent item only and hand long work to `codex-wake`. Codex only (agy has no fork) |

## Every job's own tmux (Chiron mesh 14825)

On 11-29 a `#dev` item's test ran `tmux kill-server` with no `-S`. Its tmux wrapper had moved a too-long `TMUX_TMPDIR` to a path tmux 3.6a refuses, so tmux fell back to `/private/tmp/tmux-501/default`, the server every Mac mini agent runs in. That happened a dozen times (Hephaestus 14820). Now each job runs with:

- `TMUX_TMPDIR=/tmp/cx-<agent>-<job>`, and `TMPDIR` inside it, so the temp paths a test makes stay short too;
- `TMUX` and `TMUX_PANE` unset;
- `<state dir>/bin/tmux` first on `PATH`: a call with no `-S` / `-L` among tmux's own options gets `-L cx-<agent>-<job>`. With no label in the env it uses `cx-unlabelled`, never the default socket.

When the job ends (after its one `#dev` continuation), every socket under its folder, and `/tmp/tmux-<uid>/cx-<agent>-<job>` (where tmux falls back to), gets `kill-server` by that absolute path, and the folder is removed.

Ordinary items on Linux cannot connect to any unix socket (Codex's sandbox: `Operation not permitted`). `#dev` items open the sandbox's network, and they are the ones this guards.

What it cannot stop: a test that runs the real tmux by its absolute path, with a `TMUX_TMPDIR` tmux refuses and no `-L`.

Verified 11-29 03:0xZ with real `#dev` items on both machines (j194 Mac mini, j32 txmonster): `tmux ls` in the job showed only its own probe, `kill-server` in the job ended only that, and the fleet server's pid and session count were unchanged.

## Tests

`bun test codex-runner/codex-runner.test.ts` from `plugins/telegram-http`. The tests use a fake Onsen (`Bun.serve`, with the §4b Item endpoints for `WO-212: take`) and a fake codex (`fake-codex.ts`), and nothing reaches Onsen or OpenAI. The real tmux is never run: the per-job tmux tests use a stand-in that logs its arguments.

## Development items (`#dev`, Chiron mesh 13257)

A Call whose first line is `#dev repo=<name or /abs/path> [branch=<name>]` is a development item:

- **The clone.** Before Codex starts, the runner clones the repo into the item's folder (`./repo`, `git clone --reference <the local copy>` from its origin, so the local copy is only read; a shallow local copy is not used as a reference, the clone then comes from origin alone; the `crab-labs-plugins` shortcut is Epeius's full clone, not the shallow live checkout) and checks out `codex/call-<id>` (or `branch=`) from origin's default branch; a branch already on origin goes on from there. A follow-up in the same session reuses the clone. A name the runner does not know, or a path that is not a git repo: the item fails, saying so.
- **The sandbox.** `workspace-write` plus `sandbox_workspace_write.network_access=true`, so tests can listen on 127.0.0.1 and reach the throwaway PostgreSQL (`CODEX_RUNNER_DEV_PG`). This also opens outbound network; only `#dev` items get it.
- **The brief.** Every `#dev` item starts with a fixed opening: change only `./repo`, small commits, never push or switch to main; never open credential files (`.env`, `*.credential`, `auth.json`, `.secrets`, `mesh-credential`); network only for local tests, its own database name; send nothing to anyone or any live service; the answer lists the commits, what ran here with numbers, what could not run (and why), and the questions for the owner, the two kept apart.
- **The time.** `CODEX_RUNNER_DEV_TIMEOUT_S` (3600 s). Stopped there, the runner goes on once in the same session ("時間到了… 接著做完"); stopped again, it fails.
- **The push.** After the run (completed or failed), the runner pushes that branch to origin: that branch only, never main, never forced. The answer always carries a block with the clone's path, the branch and its base, where it went (`推上去了：<origin> <branch> @ <sha>`) or why not, and the commits. The clone's files are not attached.
