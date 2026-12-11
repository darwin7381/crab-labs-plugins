# watch-wire: what the first real runs found (connector side)

Branch `codex/watch-wire` from `sonn/rel-1550-wip` @ 4462c1f (the four watch branches merged, version 1.59.50, full suite 2580 pass / 0 fail). Keep the version at 1.59.50. **No deploy: push the branch only. Hard stop: push by 19:20Z today (2026-12-11).** Suite green at every commit; what is not finished is listed. Files are in `plugins/telegram-http/`.

Two real runs were made after the merge, and everything below comes from them:
- **(R1) the merged code on real sessions of this fleet** (twelve agents on a Mac mini, read-only): sub-agent rows, Codex job rows and `mine` were right after small fixes (already in this branch: `children-jobs.ts` now reads the plugin's real format — title from `request.prompt`'s first line, result from the rewritten `summary` or `result.rawOutput`; `mine` includes the workspace's own Codex jobs). **Background-command rows were wrong on 6 of 12** (part 1).
- **(R2) three real daemons (supervisor, subordinate, peer) against a real fleet-core 0.44.2** on loopback: listing, detail, history, the peek relay, the peer's reduced view and `wait` worked. What did not is parts 2–5.

## 1. Background-command rows miss every command launched more than 64 KB ago

`children-shells.ts` `update()` cold-starts at `st.size - TRANSCRIPT_TAIL_BYTES` (64 KB). A daemon restart (every release) is a cold start, and a long-running background command is exactly the one launched long ago. Measured (reader cold-started, against the count the member's own screen shows, which Onsen already carries as `background.shells`):

| member | screen's count | rows found |
|---|---|---|
| sandwich-master, mabaoguo, solana-master, kairos, hephaestus | 1 | 0 |
| nestor | 0 | 1 (launched 3 min earlier) |
| kot, sandwich-duke, tianlong, plutus, epeius, chiron | 0 | 0 |

Their transcripts are 48–88 MB; the existing sub-agent counter (`background-agents.ts`) reads its transcript from offset 0 at start.

- On a cold start, read back to the start of the **owning process** (`owner.since`; a launch older than that is already marked ended), not to a fixed 64 KB: find that offset by timestamp (rows are in time order; a binary search over the file is a few reads), then drain forward. Do not block the event loop: bound each `read()` call (bytes and wall time), skip `JSON.parse` for lines that cannot matter (no `run_in_background`, no `Command running in background`, no task-return marker), and carry on at the next call. While the drain has not reached the tail, the view says so (`shells_scanning: true` on `/healthz.children`; the text view prints 「背景指令讀取中」) instead of showing none.
- `owner.since` unknown: bound the scan at 64 MB back and say in the view that older launches are not covered.
- The same process after `/clear` has a new session file while its old background commands live on; their launch is in the previous file. If the daemon already records the main's earlier session files for the same process (pid + start time), read those too; if it does not, leave it and say so in the hand-back.
- **Never show fewer than the screen says without saying it**: the member view (`watch-view.ts`) gets the screen's count (`shells`, already in `memberView`) and the rows; when the count is greater than the running shell rows, the member line reads 「背景指令 N（K 個有明細）」; when equal, 「背景指令 N」; zero, nothing. Same for `monitors` (count only).
- The nestor line (a row the screen did not count): check whether the row was a command that had already ended without a task-return record (the output file stopped changing and no process holds it), and whether `Monitor` / other tools produce the same receipt text. Report what you find; fix if it is a wrong `running`.
- Tests from the real shape: a launch 20 MB before the tail with the owner's start before it (found, running); a launch before the owner's start (ended); the drain bounded per call and complete after N calls; the count line.

## 2. Row fields the server has accepted since 0.44.0 and the connector never sends

`onsen-agent-rows.ts` still describes 0.43.3. R2: the supervisor saw 「#1 核對成交回報 執行中 … Read」 — the tool, not **what** it reads — and a finished child never reached the server, so `wait --until done` could not name the row or carry its result.

Server rules (`app/v1_status.py` `_check_agent_details`, 0.44.2): optional keys `what` (≤ 120), `parent` (≤ 120), `kind` (`subagent` | `lane` | `job`; **`shell` from the next server build**, see part 3), `depth` (1–9), `tokens` `{in, out}` (non-negative integers), `result` (≤ 300), `for` (≤ 120); `state` also `finished`; rows that are `stopped` / `finished` or of kind `job` (and, next build, `shell`) do not count against `agents`; at most 20 rows.

- Send, per row: `what` (the current tool's target, the same whitelisted value `/healthz.children[].doing.what` shows; never a command or a prompt), `kind`, `parent`, `depth`, `tokens`, and for a row that is over: `state: 'finished'` (it ended by itself) or `'stopped'`, with `result` (its last text, ≤ 300, masked).
- A finished / stopped row stays in the list 10 minutes (as `stopped` rows do today), running rows first, then the newest finished; the 20-row cap as today.

## 3. Send new things only when the server says it takes them (no per-machine switches to forget)

Today every addition has its own default-off switch (`ONSEN_WORK`, `ONSEN_JOB_ROWS`), and a field the server does not know makes it drop the whole `agent_details` list. Production is still 0.43.3 and will be upgraded separately.

- The observation PUT's 200 answer carries top-level `accepts: string[]`, alongside `peek`. Fleet-core a2aca75 lists `work`, `rows.detail`, `rows.job`, and `rows.shell`. A shell row, like a job row, does not count against `agents`. A later build may list `capabilities` after watch-harden merges.
- The connector sends a feature when the **last** answer listed it. No list in the answer (an older server): send none of them — byte for byte today's 1.59.46 report. After a daemon start the first report is the old shape; the answer decides the next.
- The existing switches stay as overrides read live: explicitly off (`0` / `off` / `false`) = never; explicitly on = send regardless of `accepts` (for a server known to take it); unset = follow `accepts`. This changes the defaults of `ONSEN_WORK` and `ONSEN_JOB_ROWS` from off to follow.
- `capabilities: ["peek"]` (strings ≤ 32, ≤ 16) in the observation when `capabilities` is accepted: the server will refuse a peek for a member whose report lacks it (`409 peek_unavailable`), and the view should print that reason (「對方的常駐程式太舊／不在線，看不了最近幾分鐘」) instead of waiting.

## 4. `mine` on the wire

R2: `agent-watch --mine` → the connector sends `GET /v1/watch?mine=1`, 0.44.2 answers 400 (it had no such parameter; the contract named `mine` for the tool only). The server gets it in `codex/onsen-watch-mine` (0.44.4):

- `GET /v1/watch?mine=1` (with or without `who`): besides what `who` selects, every member that reports at least one row with `for` = the caller; such a member comes in the reduced shape plus `background.agent_details` = only the rows for the caller (`id, kind, for, state, description, started_at, last_activity_at, quiet_s, last_tool, what, result, model`). With `mine=1` and no `who`, the caller's desk is not added.
- `GET /v1/watch/wait?mine=1&until=…`: conditions over those rows (`done` → `{hit: {member, cond, row, text}}`).
- Connector: read that shape (a reduced member carrying rows for me); the caller's own rows stay local. A server that answers 400 to `mine` (0.44.2) or 404 (older): fall back to the scan `legacy()` does, never an error to the agent.

## 5. One rule for `done` and `idle`

R2: the subordinate's main ended its turn while its child was still counted as running; the server (rightly) did not answer `done`, and at the 25 s poll boundary the connector's own `evaluateWait` did (`idle(m) && active(previous)` ignores running rows). For a remote member:

- `done` without a row = the member is idle **and** nothing of it is running (`running`, `shells`, `monitors`, no running row) — the same rule as the server's `idle()`; a main that went idle with children running is not done.
- When the server answers `/v1/watch/wait` with 200, its `hit` decides; the connector evaluates by itself only for its own member, for `mine` rows it holds locally, and when the server has no wait endpoint (404).

## 6. Small

- `rowLine`: a `started_at` on another day carries its date (use the view's `dayTime`); a sub-agent that started 15 h ago read as 「10:56 開始」.
- Leave `agent-watch` (the command's name), `watch-names.ts` and the view's wording as they are in this branch.

## Hand-back

The branch pushed; per part done / not done; for part 1 the table above re-measured if you can reproduce it (else say which fixture stands for it); the suite's numbers; last commit: `git rm briefs/watch-wire.md`.
