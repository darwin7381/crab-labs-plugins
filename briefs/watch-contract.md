# watch v1: the contract shared by the connector (crab-labs-plugins) and Onsen (fleet-core)

## Why (Joey TG sonn:9337, 2026-12-11 15:53Z, verbatim)

> 這種東西不可以總是干擾主管
> 額度受限的情況很多是我的配置和決策，不該用額度受限一直吵主管 這是原則
> 這種東西要想好一個機制配上harness可以讓主管自己來調用看某一區大家的狀況
> 而且更重要的不是額度受限的，而是那種無意義空等或者卡在額度以外的原因的狀況
> …這裏還得要分級，例如簡單看的就是nestor寫的那一些 複雜的則是可以直接看到他們這一分鐘來在幹嘛的

So: nothing is pushed to a supervisor. A supervisor (or Joey, or an agent about its own sub-agents) asks, and gets three levels:

1. **Area**: every member of my area, one line each, the ones to look at first.
2. **Member**: one member's sub-agents and lanes (one row each) and its queue.
3. **Minutes**: what one session (a member's main, a lane, a sub-agent) did in the last N minutes, step by step.

Levels 1 and 2 are always in Onsen (the member's daemon reports them). Level 3 is computed on request by the member's own daemon from its transcript: the watched agent spends no turn and no tokens, and a stuck one can still be watched.

Evidence for the need (Nestor's main, 36 h to 12-11 15:58Z, 4,128 tool calls): 241 reads of members' helper progress files, 53 reads of members' session files for message text, 10 for Joey-to-trader conversation, 13 for a member's model / context / whether a /clear took effect; Onsen's supervisor conversation read, status history and /said: 0 uses, because none has a tool, only a URL.

## Verdict (level 1), computed by the member's daemon from facts

```ts
type VerdictKind =
  | 'working' | 'idle'
  | 'sleep_wait'        // waiting in a sleep / polling loop
  | 'waiting_on_done'   // waiting for sub-agents that have all ended
  | 'idle_with_work'    // idle, nothing running, but work is open
  | 'menu_wait'         // sitting on a menu a human must press
  | 'tool_hung'         // one tool running past its own timeout
  | 'error_loop'        // repeated failures that are not the usage limit
  | 'children_quiet'    // every running sub-agent silent past the red threshold
  | 'walled'            // usage limit: information only, never an alarm
type Verdict = { kind: VerdictKind; since: string /* RFC 3339 */; evidence: string /* ≤ 160 chars, one line */; level: 0 | 1 | 2 }
```

`level`: 2 = look first (`sleep_wait`, `waiting_on_done`, `idle_with_work`, `menu_wait`, `tool_hung`, `error_loop`, `children_quiet`); 1 = information (`walled`); 0 = fine (`working`, `idle`). The usage limit is Joey's own configuration and decision: it is shown, last, and never raised.

Rules, first match wins (thresholds are settings with these defaults):

| kind | holds when | evidence |
|---|---|---|
| `menu_wait` | the status record's state is waiting on a menu for more than `WATCH_MENU_S` (60) | the menu kind |
| `walled` | the usage wall holds | until when |
| `error_loop` | the last 3 assistant rows of the main transcript are API errors that are not the usage limit, or the last 3 tool results are errors of the same tool | the status or tool, ×N |
| `tool_hung` | the open tool has run past its `timeout_s` + 30 s; with no timeout, past 15 min | tool name, minutes |
| `sleep_wait` | the open tool is a Bash whose command is a wait (only `sleep`s, or an `until` / `while` loop around a `sleep`) open for more than `WATCH_SLEEP_S` (60); or the last 3 or more tool calls within 10 min are the same tool with the same command / target (polling) | `sleep 600，已 4 分` or `同一個動作 ×5（8 分）`: numbers and the tool name only, never the command text |
| `waiting_on_done` | the main waits for sub-agents (or is idle with `background.agents` > 0) and for more than 60 s none of them is running (all finished, ended or stale) | `等 2 支，都已結束` |
| `children_quiet` | sub-agents are running and every one has been silent longer than `WATCH_QUIET_RED_S` (300) | count, the longest silence |
| `idle_with_work` | idle for more than `WATCH_IDLE_WORK_S` (120), no running sub-agent / shell / monitor, and it has open Tasks (pending or in_progress without `blocked_on`, or whose `next_check` has passed) or `queue.pending` > 0 | `閒 6 分；Task 3 件；佇列 2` |
| `working` | in a turn, none of the above | the open tool |
| `idle` | not in a turn, none of the above | background shells / monitors if any |

Also `WATCH_QUIET_WARN_S` (180): a running sub-agent silent longer is drawn yellow, longer than the red threshold red.

The verdict travels in the status record / observation as the optional key `verdict` (null or absent = not computed).

## Steps (level 3)

```ts
type Step =
  | { at: string; kind: 'tool'; tool: string; what: string | null; ms: number | null; ok: boolean | null }  // ms: until its tool_result; null while open
  | { at: string; kind: 'text'; text: string }        // an assistant text block: first 200 chars, whitespace collapsed, redacted
  | { at: string; kind: 'thinking' }
  | { at: string; kind: 'error'; text: string }       // an API error row: its status / short kind, no body
  | { at: string; kind: 'prompt'; text: string }      // a turn began: who started it (joey / a peer's name / system), no message text
type Steps = { target: string /* 'main' | a lane id | a sub-agent id */; from: string; to: string; steps: Step[]; truncated: boolean }
```

`what` follows the existing whitelist (`toolWhat` in `children-transcript.ts`): never a Bash command, never file content. `text` passes `redact` (`duty-officer.ts`). At most 60 steps, at most 30 minutes, at most 2 MB of transcript read.

## Peek (how level 3 reaches someone on another machine)

1. The asker: `POST /api/onsen/v1/members/<member>/peek {target, minutes}` → `{id}`. Allowed: the member itself, its supervisor, auditors, the owner (the rule `queue.items` uses). Written to audit_reads.
2. Onsen returns the open requests for a member in the response body of that member's observation PUT: `peek: [{id, target, minutes}]` (absent when none). The daemon PUTs at least every 15 s; while a request is open Onsen may ask for the next report sooner by `peek_again_s`.
3. The member's daemon composes the Steps and sends `PUT /api/onsen/v1/peek/<id> {steps}`; Onsen validates (keys, lengths, counts) and masks `text` again.
4. The asker reads `GET /api/onsen/v1/peek/<id>?wait=25` (long poll) → `{state: 'pending' | 'done' | 'expired', steps?}`. A request expires after 2 minutes; results are kept 10 minutes.

A member whose daemon is older answers nothing: the asker gets `expired` and says so plainly.
