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
# watch v1.1: agents first (addendum to watch v1)

## Why (Joey, 2026-12-11, verbatim)

TG sonn:9357: 「這部分的功能現在更重要的是主管的／還有你應該要讓他支援他輸入要看的agent代號或名稱之類的，可以，可以一次多叫／而非都用區這樣操作靈活性太低了」

TG sonn:9359: 「你說這些Onsen有的很多是功能缺陷吧／例如那個指定下屬看他的對話紀錄這點／這部分重新想得解決／要完善到Nestor可以好好用它就滿足所有需求」

TG sonn:9362: 「不是你怎麼全部都只有為我怎麼用考慮，明明這東西90%的使用率是agent／你得都考慮好甚至優先考慮更多的agent cli 或api的使用場景要做到足夠好啊」

TG sonn:9354: 「不可以主動推額度相關的東西給agent／除非我特別給權限的，他們最多只能被動看」

So the user of `watch` is an agent nine times in ten: a supervisor checking its members many times an hour, any agent waiting for work it handed out, a script or a long-running service. A URL on a server is not a feature for them: the feature is a call they can make, cheap to read, that returns what they would otherwise dig out of another agent's files. The web page comes last.

The measure of done is not a test count. It is what the supervisor actually runs: the connector logs every time an agent still reads another agent's transcript, progress file, or loops on `sleep` to wait for someone (`crawl-log.jsonl`). Done = those classes go to zero for the trading desk's supervisor (Nestor), whose 36 hours to 12-11 15:58Z held: 241 reads of members' helper progress files, 53 reads of members' session files for a message's full text, 10 for Joey-to-member conversation, 13 for a member's model / context / whether a /clear took effect, 205 uses of a hand-made status board members write a line into, 120 uses of a hand-made deadline table, and 49 background wait loops (`desk_status.py wait` 20, `time_guard.py` 29).

## One engine, three entrances

The daemon owns the engine. The same request and the same answer through:

1. the MCP tool `watch` (in a session);
2. the shell command `watch` (installed with the fleet tools, on PATH for agents; a thin client of the daemon's local HTTP endpoint; works in Bash, in a background Bash, in a script, in a service that is not a Claude session when given a credential);
3. HTTP: the daemon's local endpoint `GET /watch` (what the CLI calls), and Onsen's API for callers on another machine.

Text output by default; `format: "json"` / `--json` gives the same content as JSON with `"v": 1` and fixed keys.

## The request

```ts
type WatchRequest = {
  who?: string | string[]      // agent ids or names; several at once. Absent = my area (my members, else myself)
  mine?: boolean               // what I launched: my sub-agents, my lanes, the work I gave to codex
  detail?: boolean             // level 2: each sub-agent / lane row, the queue, `work`
  target?: string              // a row's short handle (「大師#2」) or id: with `minutes`, that session instead of the main
  minutes?: number             // level 3: the steps of the last N minutes (1–30)
  since?: string               // history: state / verdict changes since (ISO or 「2h」)
  only?: 'problems'            // level-2 verdicts and members not reporting
  changed?: boolean            // only what changed since this caller's previous look (the daemon keeps the cursor per caller)
  limit?: number               // lines; default 40
  format?: 'text' | 'json'
}
```

Names: an agent id, the roster's display name, or a nickname from the roster. An unknown or ambiguous name is never guessed: the answer lists the close ones.

## The answer, as text

- Line 1: counts (「9 位：2 位要看、1 位額度受限、6 位正常；資料最舊 12 秒前」).
- One line per member, level 2 first, then by how long: a mark, the name, the verdict in plain words, since when and how long, the evidence, sub-agents `running／with a problem`, the queue count and its oldest item's age, and how old this member's report is. A report older than 60 s is marked 「（N 分鐘沒回報）」: stale data is never shown as current.
- `detail`: under the member, one line per row with a short handle (`#1`, `#2` …, stable while the row lives), then the queue's oldest items, then `work`.
- More lines than `limit`: the last line says how many were left out and how to narrow (`only`, names).
- The usage limit appears only as the member's verdict `walled` (「額度受限」), last, plain. No reset time unless the caller is on `QUOTA_TEXT_AGENTS`. Nothing here is ever pushed.

## `watch wait`: the thing agents do most

After handing work out, an agent waits. Today that is a hand-written loop around `sleep`. Instead:

```
watch wait <who…|--mine> --until <cond>[,<cond>…] [--timeout 20m]
```

- Conditions (any one ends the wait): `done` (a watched sub-agent / lane / codex job finished, or a watched member's turn ended and it is idle), `idle[:SECONDS]` (idle that long with nothing running), `stuck[:SECONDS]` (a level-2 verdict that long; default 120), `changed` (the verdict kind changed), `quiet:SECONDS` (a watched row silent that long).
- It blocks, prints one line saying which condition held for whom (and the row's last text when it finished), and exits 0; timeout exits 2 with the current one-line state of each; a name not found exits 3; the daemon unreachable exits 4.
- Meant for a background Bash (the session is woken when it exits) and for scripts. The waiting happens in the daemon (a long poll); no model call is made while it waits.
- As an MCP tool call it is not offered (a tool call must not block a turn): the tool's description points to the command.

## `work` (level 2, per member; visible to the member, its supervisor, auditors, the owner)

```ts
type Work = {
  model: string | null               // the main's current model
  context_tokens: number | null      // input side of the main's last genuine assistant row
  session_started_at: string | null  // the main's current session began (a /clear or a restart starts a new one)
  session_start: 'startup' | 'resume' | 'clear' | 'compact' | null
  focus: string | null               // the first 2 lines of the agent's focus card (.lanes/focus.md), ≤ 300 chars, masked
  tasks: { in_progress: string[]; open: number } | null   // ≤ 3 subjects ≤ 120 chars each
  commitments: Array<{ id: string; who: string; what: string; due: string | null }>   // ≤ 5 open, soonest first; what ≤ 160
}
```

It replaces the status board members were asked to write by hand, the deadline table, and reading a member's transcript for its model, context and whether a /clear took effect. It travels in the observation as the optional key `work`.

## `message <id>`

The full text of one message between agents (a call, a mail, a hand-over), by the number an agent sees (`mesh 37042`, `#206874`, a `btcc_msg_id`). Allowed: its sender, its recipient, a supervisor of either, auditors, the owner. Never cut; a long one is returned whole.

## Who sees what

- Myself and what I launched: everything.
- My members (I am their supervisor), or I am an auditor / the owner: everything.
- Any other agent: the state, the verdict's kind and since, the queue count, how old the report is. No evidence, no rows, no `work`, no steps. This is what an agent waiting on a peer needs (「它在忙、閒著、還是停住了」) without spending a turn of the peer.

## The hints (the harness part)

- When a Bash command reads another agent's transcript or progress file: the hint that names the `watch` call (v1).
- New: when a Bash command is a wait loop on another agent (`sleep` / `until` / `while` together with another agent's name, workspace or transcript path, or one of the known scripts with `wait`): one line naming `watch wait …`, and a `crawl-log.jsonl` row with class `wait_loop`.

## Additions to the wire (both sides)

- Observation: optional key `work` (the `Work` object above). Strings masked on both sides; an invalid `work` is dropped with one warning, the rest of the report kept.
- `background.agent_details[]`: `kind` also accepts `job` (a piece of work a runner such as codex is doing for someone), with the optional key `for` (string ≤ 120: the member that asked for it). A `job` row does not count against `agents`.
- Onsen, read side:
  - `GET /api/onsen/v1/watch?who=a,b,c` (absent `who` = the caller's area): one call for several members, each in the reduced or the full shape according to who asks (§ Who sees what); unknown names come back under `unknown: [{asked, close: [..]}]`; `names: {id: [display name, nicknames…]}` for the members returned.
  - `GET /api/onsen/v1/watch/wait?who=…&until=…&timeout=25`: long poll; returns as soon as a condition holds for a watched member (`{hit: {member, cond, row?, text?}}`) or `{hit: null}` at the timeout; the same conditions as the command. The command loops over it until its own `--timeout`.
  - `GET /api/onsen/v1/messages/<number>/full`: the whole text of one agent-to-agent message by the number agents see (mesh number, mail `#N`, `btcc_msg_id`), for its sender, its recipient, a supervisor of either, auditors, the owner.
  - `since` on `watch` for one member: the state / verdict changes in that span (from the status history).
