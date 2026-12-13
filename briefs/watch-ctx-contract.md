# watch-ctx contract (connector 1.59.52 ↔ Onsen 0.44.7)

The same file sits in both repos (crab-labs-plugins `codex/watch-ctx`, fleet-core `codex/onsen-ctx`). Field names here are final; if one side needs a change, write it in the hand-back, do not rename on one side.

## Why

The owner (Joey, to the desk supervisor Nestor, 2026-12-13 11:21Z): 「你看得到你的下屬的context主畫面的狀況嗎？無法的話去跟Sonn申請Onsen功能增加」. Nestor decides when to /clear a subordinate from these numbers, and today reads session files by hand.

Two incidents of the same day: (1) subordinate 馬保國, 11:13Z and 11:23Z: both of its main's replies were blocked by the model's safety check (`model_refusal_no_fallback`). For 12 minutes Onsen showed it `idle` with no blockers; Nestor found it only by reading its session file. (2) Kairos at 617k tokens, conversation open since 12-08; 天龍 at 791k: nothing in Onsen says so.

Already in 1.59.50/0.44.5 (not live yet, do not redo): `work.model`, `work.context_tokens`, `work.session_started_at`, `work.session_start` (startup | resume | clear | compact), steps (`agent-watch <who> --detail`).

## Owner rules that bind this (do not break)

- **Nothing is pushed to a supervisor.** The owner ruled that supervisors pull and wait themselves (TG 9337); the three transitions Nestor asked to have pushed are **wait conditions** instead (below). No new notice, no new message to anyone.
- **No quota to agents** (TG 9354): the 5-hour / 7-day percentages, reset times or any account usage are never read into, sent in, or shown by any of this. The statusline record holds them; read only the three context keys named below.
- **No screen and no command text** (Nestor's owner rule nestor:9435): data comes from the session file, the statusline record and the connector's own events, never from tmux and never as a command line or prompt text.

## Observation: per session `work` (feature `work.context`)

New keys next to the existing ones:

| key | type | source |
|---|---|---|
| `context_limit` | integer or null | Claude Code's own `context_window.context_window_size` for this session (statusline record, below) |
| `context_pct` | number or null | Claude Code's own `context_window.used_percentage`: the number on its status line (since Claude Code 2.1.336 a percentage of the auto-compact window; before that of `context_window_size`). Carried as given, never computed by us |
| `context_at` | ISO string or null | when Claude Code produced those two (the record's `context_at`) |
| `compactions` | `{count, last_at, last_trigger, last_pre_tokens, last_post_tokens}` or null | the `type:"system", subtype:"compact_boundary"` records of this session's transcript: `count` = how many; the newest one's `timestamp`, `compactMetadata.trigger` (`auto` or `manual`), `compactMetadata.preTokens`, `compactMetadata.postTokens`. null when the transcript cannot be read; `{count:0,…nulls}` when it has none |
| `session_start_by` | string or null | only when `session_start` is `clear` and the /clear reached the connector through Onsen's control path: the Onsen member or account that sent it. Typed locally or unknown: null |

Statusline record: `~/.claude/quota-live/<session_id>.json` (written by the fleet's status line script on each machine; Sonn adds the keys outside these repos). The connector reads **only** `session_id`, `context_window_size`, `context_used_pct`, `context_at` from it. A record whose `session_id` is not this session's → null for all three. A missing key → null.

Real `compact_boundary` record (shape):

```json
{"parentUuid":null,"logicalParentUuid":"51b0…","isSidechain":false,"type":"system","subtype":"compact_boundary","content":"Conversation compacted","level":"info","compactMetadata":{"trigger":"auto","preTokens":968224,"postTokens":19401,"cumulativeDroppedTokens":948823,"durationMs":81969,"preCompactDiscoveredTools":["…"],"preservedSegment":{"headUuid":"…","anchorUuid":"…","tailUuid":"…"}},"timestamp":"…","sessionId":"…"}
```

## Observation: blocker reason `model_refused` (feature `blockers.model_refused`)

From `type:"system", subtype:"model_refusal_no_fallback"` records in the main's or lane's transcript. Real record (Claude Code 2.1.332, 馬保國 11:13:23Z):

```json
{"parentUuid":"5f0f…","isSidechain":false,"type":"system","subtype":"model_refusal_no_fallback","content":"","level":"warning","originalModel":"claude-opus-5-5","requestId":"req_…","apiRefusalCategory":"reasoning_extraction","apiRefusalExplanation":"This request was blocked as it seems to violate …","refusedUserMessageUuid":"3df9…","isMeta":false,"uuid":"9f66…","timestamp":"2026-12-13T11:13:23.785Z","sessionId":"7f4d…","version":"2.1.332"}
```

- Active while the newest such record is newer than the session's newest genuine assistant reply (`liveness.ts` meaning of genuine). The next genuine reply clears it.
- Blocker: `reason: "model_refused"`, `since` = the first refusal after the last genuine reply, `until: null`, `menu_kind: null`, `assignee` = the member itself, `action_id: null`, `summary` = `被模型安全檢查擋下 N 次（最近 HH:MMZ，<category>）`. Extra keys: `count` (refusals since the last genuine reply), `last_at`, `category` (`apiRefusalCategory`, or null).
- While it is active the session's `activity` is `stuck`.
- Never sent or shown: `apiRefusalExplanation`, `requestId`, the refused message.

## Wait conditions (`/v1/watch/wait?until=…`, `agent-watch wait`, the `watch` tool)

| word | hit when | hit line |
|---|---|---|
| `context[:PCT]` (default 80) | a watched session's `context_pct` ≥ PCT | `context　<member>　82%（820k／1M，HH:MM）` |
| `compacted` | a watched session's `compactions.count` grew after the wait started, or its `session_start` became `compact` after the wait started | `compacted　<member>　第 6 次 HH:MM（968k→19k）` |
| `refused` | a watched session has an active `model_refused` blocker | `refused　<member>　被模型擋下 2 次，最近 HH:MM` |

- `stuck` **includes** `refused` (the hit line says which), so existing `--until stuck` callers are woken without learning a new word.
- Comma lists as today. A server that answers 400 to a new word (0.44.6 and older) → the connector evaluates that word locally from snapshots, as it does for `offline`.

## accepts

Server `accepts` gains `work.context` and `blockers.model_refused`. Connector: a feature the server does not accept → those keys / that blocker are left out of the wire (bytes as 1.59.51); the local watch record keeps them.

## Read side

- `GET /api/onsen/v1/members/<name>`: `sessions[].work` carries the new keys; `sessions[].blockers` carries `model_refused`.
- `GET /v1/watch`: both visibility levels carry `context_pct`, `context_limit`, `compactions`, `session_start_by` and the blocker (none of it is quota).
- `agent-watch` member line: `ctx 82%`; `⛔ 被模型擋下 2 次 HH:MM` first on the line while active. `--detail`: `context 820k／1M（82%，HH:MM）　壓縮 6 次（最近 MM-DD HH:MM，auto 968k→19k）　開始：clear（nestor HH:MM）`.
