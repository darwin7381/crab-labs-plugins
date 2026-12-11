# watch: one tool to see an area, a member, and a session's last minutes (connector side)

Branch `codex/watch` from `codex/onsen-watch` @ 33bf075 (1.59.48: the child reader `children-view.ts` / `children-transcript.ts` / `children-daemon.ts`, `agentRows`, `queue.items`, `chat_history(agent=)`). Paths under `plugins/telegram-http/`. Read `briefs/watch-contract.md` first: it is the contract shared with Onsen (another codex call builds the server side on fleet-core `codex/onsen-watch-server` at the same time; neither waits for the other: build against the contract and fakes).

**Hard stop: push by 16:55Z today (2026-12-11).** Parts in order, commit after each, suite green at every commit; what is not finished is listed, not left half-wired. Version 1.59.49 (`plugin.json`, `package.json`), CHANGELOG entry above 1.59.48's.

## Part 1: the verdict (contract § Verdict)

New file `watch-verdict.ts`: a pure function from facts to `Verdict | null`, and the daemon wiring that gathers the facts it already has:

- the status record's view (state, `detail.tool {name, since, timeout_s}`, waiting / menu kind, walled, `background`): `screen-status.ts`, `onsen-status.ts`;
- the open Bash command: the main hook already posts `tool_input.command` for Bash to the daemon (`lanes-hooks/main-hook.py` about lines 143–150; the daemon masks it). Classify it locally (a wait or not, the planned seconds) and keep only that classification: the command text never leaves the function;
- the last tool calls of the main (name + a hash of command / target + time) for the polling rule: keep the last 8 in memory from the same hook events;
- the children view (`ChildrenReader`): running / finished / ended, each child's last activity;
- API error rows: the main transcript's tail (`liveness.ts` has `isGenuineAssistant` and the API-error predicate; the usage wall has its own detection: an error the wall detection calls a limit is `walled`, not `error_loop`);
- open Tasks: the reader the open-work Stop uses (1.59.25, `LANES_OPEN_WORK_STOP` code path) without requiring that switch;
- `queue.pending`.

The verdict is recomputed when the record changes and at least every 15 s, shown on `/healthz` as top-level `verdict`, and put into the status record and observation as optional `verdict` when the switch `ONSEN_VERDICT` is on (machine config, default **off**: production Onsen rejects unknown keys until its 0.44.1 is deployed). Thresholds: the contract's `WATCH_*` settings.

## Part 2: steps (contract § Steps)

New file `watch-steps.ts`: `recentSteps(transcriptPath, minutes, nowMs): Steps` from the transcript's tail (reuse the bounded readers; at most 2 MB; at most 60 steps; at most 30 minutes). `what` only through `toolWhat`; `text` through `redact` then cut to 200. `ms` = the time from a `tool_use` to its `tool_result`; `ok` = not `is_error`. A turn's first user row becomes a `prompt` step with who started it and no text. Works for the main's transcript, a lane's, a sub-agent's (`subagents/agent-<id>.jsonl`).

## Part 3: the tool `watch`

Registered beside `chat_history` / `lanes_list` (same server, every agent gets it). Parameters: `member?: string`, `target?: string`, `minutes?: number`. Unknown parameters rejected as 1.59.16 does.

- `watch()`: the area.
  - Members: what Onsen returns for this agent (a supervisor's `GET /status?agent=*` is its own desk since Onsen 0.43.0; an agent with no members gets itself). One line per member, level 2 first, then by how long: a mark, the member, the verdict in plain words with since-time and minutes, the evidence, sub-agents `running / with a problem`, the queue count and the oldest item's age. A member with no `verdict` (older daemon) is shown by its state as today, marked 「（沒有判定）」.
  - Then this agent's own sub-agents and lanes from the local child reader (one line each: title, state, started, current step, seconds silent), so an agent watching its own helpers needs no server.
  - Last line: how to go deeper (`watch(member="…")`, `watch(member="…", minutes=3)`).
- `watch(member=X)`: X's detail from `GET /v1/members/X`: state, verdict, each `background.agent_details` row (title, state, model, started, last tool + `what`, `quiet_s` or computed from the times, parent / kind when present, result when present), the queue's oldest items. 403 → one plain sentence, as `chat_history(agent=)` does.
- `watch(minutes=N)` with no member: this agent's own main, or `target` = one of its own lane ids / sub-agent ids: `recentSteps` locally.
- `watch(member=X, minutes=N[, target=…])`: the peek (contract § Peek): POST, then long-poll up to 25 s; `expired` → 「X 的常駐程式沒有回應（版本太舊或不在線）。」
- Output is plain text lines an agent reads at a glance, times as HH:MM (UTC+8, like the pin), durations in 秒 / 分. No JSON dump.

The peek responder: the daemon reads `peek` from the observation PUT's response (`onsen-observation.ts`), composes the Steps for each request (its own main / lanes / sub-agents only) and PUTs the result; `peek_again_s` shortens the next report. Old servers return no `peek` key: nothing happens.

Tool description (Traditional Chinese, like the neighbours), to this effect: 「看現況：不帶參數＝你這一區每位成員一行（要先看的排最前）加上你自己派出去的子 agent；member＝那一位的每支子 agent 和佇列；再加 minutes＝它最近幾分鐘一步一步做了什麼。被看的那一隻不花回合。要知道別隻在做什麼、卡在哪，用這個，不用去讀它的紀錄檔或進度檔。」

## Part 4: the harness lines

- SessionStart of a main (the place the lanes rules are attached): one added line. With members: 「你有 N 位下屬（名字…）。看他們的現況用 watch()，看某一位最近幾分鐘用 watch(member, minutes)。不用翻他們的紀錄檔或進度檔。」 Without: 「你派出去的子 agent 和分身在做什麼：watch()。」 The members come from the same Onsen call, cached; Onsen unreachable → the second sentence.
- The moment of crawling: in the daemon's handling of the main's PostToolUse for Bash, when the command reads another agent's transcripts (`.claude/projects/-…-claude-<other>/`, or a script whose arguments name another agent and whose name is in a small list: `peer_sent.py`, `joey_comms.py`) or another agent's workspace progress files (`cc-workspaces/claude-<other>/…progress…`): append one row to `<TELEGRAM_STATE_DIR>/crawl-log.jsonl` (`at`, `agent`, `class`: session / progress / script, the script's name; never the command) and, at most once per 10 minutes per (agent, class), attach one line to the next thing delivered to the main through the existing PostToolUse additional-context path: 「你剛才直接讀了 <agent> 的紀錄檔（或進度檔）。這類現況 watch(member="<agent>") 或 watch(member="<agent>", minutes=3) 拿得到；拿不到的已記在 crawl-log，會拿去補。」 A switch `WATCH_CRAWL_HINT` (default on; off = log only).

## Tests

- Part 1: one case per row of the contract's table, with the precedence (a walled main on a menu is `menu_wait`; a limit error is `walled`, not `error_loop`); the Bash classification never returns command text (a command holding `TOKEN=abc123secret; sleep 600` gives evidence without the string); thresholds from settings; the switch off = record and observation byte-identical to 1.59.48.
- Part 2: tool steps with `ms` and `ok`, an open tool (`ms` null), text redacted and cut, a prompt step, the 60-step and 2 MB bounds, a half-written last line.
- Part 3: the area for a supervisor (three members, one without a verdict, order by level), for an agent without members, own children listed; member detail; own minutes; peek done / expired / 403; unknown parameter rejected; the responder answers a `peek` from a PUT response and ignores a target that is not its own.
- Part 4: both SessionStart sentences; the crawl patterns (hit and non-hit: the agent's own transcripts and memory folder are not a crawl), the rate limit, the log row has no command.
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `codex/onsen-watch`.

## Hand-back

The branch pushed; per part done / not done; the suite's numbers; one real-shaped `watch()` output and one `watch(minutes=2)` output as text; anything in the brief or contract that did not match the code. Last commit: `git rm briefs/watch.md briefs/watch-contract.md`.
