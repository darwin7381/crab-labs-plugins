# onsen-watch: the connector half of WO-228, on top of 1.59.47 + the child reader

Branch `codex/onsen-watch` = `codex/wo227` (1.59.47, reviewed) + a snapshot of `codex/children-view` (413d19e: `children-view.ts`, `children-transcript.ts`, `children-daemon.ts`, `/healthz` key `children`; another codex call is still finishing its tests on that branch: do not rewrite those files' existing behaviour, extend them). Paths are under `plugins/telegram-http/`.

**Hard stop: push by 16:00Z today (2026-12-11).** Work in the priority order below, commit after each item, keep the suite green at every commit. Whatever is not finished by then: say so in the hand-back, do not leave it half-wired.

## Why

Joey TG 9321 / 9327 (12-11), verbatim: 「能否讓我能觀測到我的子agent狀態和他們正在幹嘛？」「限定1小時內完成，並且問Nestor是否有符合他們的使用需求」. Nestor (the trading desk's supervisor) needs, per member: one row per sub-agent (who, since when, last tool and when, state, usage), the queue's contents, and to read his members' conversations. Onsen's server side has been in production since 12-10 (0.43.0–0.43.3); the connector half is this branch.

## The server contract (production Onsen 0.43.3, `app/v1_status.py`)

Validation is strict: an unknown key or a bad value drops ALL of `agent_details`.

`background.agent_details`: at most 20 rows; rows whose `state` is not `stopped` must not outnumber `background.agents`. Each row:

- required: `description` (string), `last_activity_at` (RFC 3339 or null);
- optional: `id` (string ≤ 120: the Task tool_use id), `started_at` (RFC 3339 or null), `last_tool` (`{name: string ≤ 120, at: RFC 3339 or null}` or null), `state` (`running` | `walled` | `stopped` or null), `model` (string ≤ 120 or null);
- no other key.

`queue`: `pending`, `unread_by_member` (as today) + optional `oldest_at` (RFC 3339 or null) and `items` (null, or at most 5: exactly `{kind, from, at, preview}`, all strings, `preview` ≤ 80 chars, `at` RFC 3339 non-null).

Reading another member's conversation: `GET /messages?agent=<member>` (and `/messages/{id}`, `/alias/...`) is allowed to that member's supervisor and to auditors; anyone else gets 403.

## 1. `background.agent_details`: every running sub-agent, up to 20 rows

Today `background-agents.ts` stops at 2 rows of `{description, last_activity_at}`.

- Build the rows from the child reader (`ChildrenReader` / `daemonChildren`), not from a second tail reader. Sub-agents only (`kind: 'subagent'`), any depth, owned by the main or by a lane.
- Map: `id` = the child's Task tool_use id when known (meta.json `toolUseId`), else its agent id; `description` = title; `started_at`; `last_activity_at`; `model`; `last_tool` = the name and time of its last tool call (extend the transcript reader to keep the last `tool_use` it saw even when the child is now thinking or writing); `state`.
- `state`: `running`; `walled` when the child's last assistant row is a usage-limit API error (use the predicate the plugin already uses for the main's wall; do not write a new text match if one exists); `stopped` when it has no `finished` mark and its owner is gone (the reader's `ended`). A `finished` child is not sent (as today).
- `walled` and `stopped` rows stay for 10 minutes after the child's last write, then drop.
- `background.agents` keeps its present meaning and value. If the non-stopped rows would outnumber `agents`, cut them to `agents`.
- Cap 20: running first, then walled, then stopped; newest activity first.
- The pin and the status line stay as they are: `formatStatusLine` shows only the first 2. The pin text for 0 / 1 / 2 / 5 agents must be unchanged from 1.59.47 for the same children (keep today's order for the first two).
- Every row passes a local copy of the server's checks before it is sent (key set, lengths, time format); a row that fails is dropped with one log line, never the whole observation.
- A switch `ONSEN_AGENT_ROWS` (machine config, default on): off = today's 2-row shape exactly.

## 2. `queue.oldest_at` and `queue.items`

For pull members the connector knows the queue (M1 queued / offered items; lanes off: the delivery facts). Send `oldest_at` (when the oldest pending-or-unread item came in) and `items`: the oldest 5 as `{kind, from, at, preview}`.

- `kind`: what the item is in the connector's own vocabulary (joey, peer call, mail bell, schedule, alert, hand-over …), a short string.
- `preview`: the first 80 chars of the item's text, whitespace collapsed, passed through the masking the plugin already applies to text it shows elsewhere (find it; if there is none, mask what the repo's existing secret patterns match, and say which you used).
- Unknown → `oldest_at: null`, `items: null`. Never guess.
- The `Observation.queue` type in `screen-status.ts` and `test-fixtures/status-v1-check.ts` gain the two optional fields; the old two-field shape stays valid.

## 3. `chat_history(agent=…)`

`chat_history` gets an optional `agent` parameter: read that member's conversation with Joey (same `limit` / `since` / `until` / `q` / `id` as today) through Onsen's `/messages?agent=`. A 403 comes back as one plain sentence: 「你不是 <agent> 的主管或稽核，讀不到它的對話。」 Tool description: one added sentence. The unknown-parameter check (1.59.16) must accept `agent`.

## 4. Usage per sub-agent (only if 1–3 are done and green)

`/healthz` `children[].tokens: {in, out} | null`: the sum of `message.usage` (`input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens` → in; `output_tokens` → out) over the child's genuine assistant rows, counted once per `message.id` (one message is written as several rows). Incremental: remember the byte offset per child, read only new bytes, at most 4 MB per composition across all children; `null` until a child is fully counted. Not sent to Onsen (the server has no key for it yet).

## Tests

- 1: 0 / 1 / 2 / 5 / 25 children → rows, cap, order, the count rule; a walled child; a stopped child kept 10 min then dropped; a nested child; a lane's child; the switch off = byte-identical to 1.59.47; the pin text unchanged; each row validated by a TypeScript copy of the server's rules (put it in `test-fixtures/`).
- 2: a queue with 0 / 3 / 9 items; a preview holding a secret pattern is masked; an 81-char text is cut to 80; unknown → nulls; the old fixtures still pass.
- 3: `agent` is passed through; the 403 sentence; an unknown parameter is still rejected.
- 4: usage counted once per message id; a 6 MB transcript is counted over two compositions.
- Full suite from `plugins/telegram-http`: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`. Report the numbers; name any failure that also fails on `codex/wo227`.

## Version and notes

Version 1.59.48 (`plugin.json`, `package.json`). A CHANGELOG entry `## 1.59.48 — 2026-12-11` above 1.59.47's: what each item does, the switch, what is not sent yet. Move the `Unreleased — children view` section into it.

## Hand-back

The branch pushed; per item: done / not done; the suite's numbers; one real-shaped `background` + `queue` JSON as it would be PUT to Onsen; anything in this brief that did not match the code. Last commit: `git rm briefs/onsen-watch.md`.
