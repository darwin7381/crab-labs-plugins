# watch-work: what a member is working on, a message's full text, and a runner's jobs (connector side, data)

Branch `codex/watch-work` from `sonn/rel-1549` @ 30bb9bc (1.59.49). Paths under `plugins/telegram-http/`. Read `briefs/watch-contract.md` first, whole: this branch builds the `work` block, `message <id>` and the `job` rows of its second half. Two other codex calls run at the same time against the same contract: `codex/watch-agent` (this repo: the watch request, the local endpoint, the `bin/watch` command: it owns `watch-tool.ts`, `watch-verdict.ts`, `watch-steps.ts`, `bin/`) and fleet-core `codex/onsen-watch-v11` (the server). Do not edit their files. In `server.ts` and `lanes.ts` add wiring only, in as few lines as you can (the other call wires there too).

**Hard stop: push by 18:00Z today (2026-12-11).** Parts in order, commit after each, suite green at every commit; what is not finished is listed. No version bump (merged into 1.59.50); a CHANGELOG section headed `Unreleased — watch-work`.

## Why (the supervisor's real workarounds, 36 h of his own tool calls)

- 205 uses of a hand-made status board: he asks each member to write a line about what it is doing, then reads the file.
- 120 uses of a hand-made deadline table with a wake-up loop.
- 13 reads of members' session files to learn the running model, how full the context is, whether a /clear took effect.
- 53 reads of members' session files to get the full text of a message whose hand-over was cut.

Each must become something he gets by asking, with no file of another agent opened.

## Part 1: `work` in the observation

New file `watch-work.ts`: composes the contract's `Work` for this agent's main from what the daemon already has:

- `model`: the model of the main's last genuine assistant row (`liveness.ts` has the reader used for /model); `context_tokens`: that row's `usage.input_tokens + cache_read_input_tokens + cache_creation_input_tokens`; both from the transcript's tail, bounded as the other readers are.
- `session_started_at` / `session_start`: the main's last SessionStart as the daemon recorded it (the registration: `source` startup / resume / clear / compact and its time).
- `focus`: the first 2 non-empty lines of `<workspace>/.lanes/focus.md` (strip a leading `- `), ≤ 300 chars, through `redact`. No file: null.
- `tasks`: from the reader the open-work Stop uses (the agent's own Claude Code Tasks): subjects of `in_progress` items (≤ 3, ≤ 120 chars each) and the count of open ones. Unreadable: null.
- `commitments`: the main's open promises from the ledger (the `commitment` tool's records that have no `commitment_done`): `{id, who, what ≤ 160, due}`, ≤ 5, soonest `due` first, then newest. Not the router's automatic 「主線會回你」 lines: only records made by the `commitment` tool.
- Composed when the record is composed, at most every 15 s; put into the observation as the optional key `work` when the switch `ONSEN_WORK` is on (machine config, default **off**: production Onsen rejects unknown keys until its next version is deployed). Always on `/healthz` as top-level `work`.
- Byte-identical observation when the switch is off (assert it).

## Part 2: the tool `message`

New file `message-tool.ts`, registered beside `chat_history` for the main and every lane kind: `message(id)`: the full text of one agent-to-agent message by the number an agent sees: `37042`, `mesh 37042`, `#206874`, `mail-206874`, a `btcc_msg_id`.

- First this agent's own records, whole and uncut: the ledger and the inbox store keep what arrived and what was sent (find where a hand-over's text is cut to 600 chars for display: the stored original is what this returns). Then Onsen `GET /v1/messages/<number>/full` (contract; 404 from an older server → say plainly that the server cannot give it yet).
- Output: one header line (from, to, line, time, number) then the text, never cut; longer than 60,000 chars: the first 60,000 and a line saying how many remain and that `message(id, part=2)` gives the next.
- 403 → 「你不是這一則的寄件人、收件人或他們的主管，讀不到全文。」 Unknown number → say so; never return a different message.
- Where a hand-over to the main or a ledger line is cut today, the cut marker names the call: 「…（全文：message(37042)）」 instead of 「（其餘見 ledger_query()）」. Change only that marker text.

## Part 3: a runner's jobs as rows (only if 1–2 are done and green)

`codex-runner/codex-runner.ts`: its observation today reports `background: { tasks: busy.length }`. Add `agent_details` rows, one per open job: `{id: <job id>, kind: 'job', for: <the member that sent the call>, description: <the #dev repo + branch, or the first 80 chars of the request>, started_at, last_activity_at: <the job folder's newest write or the last runner event>, state: 'running' | 'stopped' | 'finished', result: <for a finished one: the pushed branch @ short sha, or the failure in a few words>}`; a finished / stopped row is kept 10 minutes. Behind the same switch as the runner's other new fields, default off, since the production server rejects `kind: 'job'` until its next version.

## Tests

- Part 1: each field from fixtures; the bounds; redaction of `focus`; a router's automatic line is not a commitment; the switch off is byte-identical; `/healthz` shows it.
- Part 2: each id form; own-record hit returns the uncut text for a hand-over that was displayed cut; server hit; 403 / 404 / unknown sentences; the part mechanism; the new cut marker.
- Part 3: one open job, one finished kept then dropped, the switch off.
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `sonn/rel-1549`.

## Hand-back

The branch pushed; per part done / not done; the suite's numbers; one real-shaped `work` JSON and one `message` output; the exact lines you added in `server.ts` / `lanes.ts`; anything that did not match the code. Last commit: `git rm briefs/watch-work.md briefs/watch-contract.md`.
