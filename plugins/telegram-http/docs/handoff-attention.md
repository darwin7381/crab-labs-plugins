# How a lane hands work to the main

A lane calls `handoff_main` with the facts, the outstanding action and an optional urgency. The lane leaves the report to the main. Every delivery still says **處理完由你回報 Joey 一次**. Stop keeps asking until the main sends Joey a reply after delivery. One reply can cover all the handoffs in that turn. Sending an earlier reply or receiving a peer's informational answer does not pay for a later handoff.

## When the main receives it

| Lane choice | Use it for | Busy main | Idle main |
| --- | --- | --- | --- |
| `now` | A decision due within an hour, a failure, a stop, real money or a person waiting | Next available tool or Stop boundary | Offer immediately |
| `can_wait` | A delivery, a confirmed time or a routine result | Stop, even if the idle timer has expired | Offer the waiting batch after 5 minutes, or 15 when wakes are frequent |

Set `deadline` to an ISO timestamp with its time zone when the lane knows a due time. The earlier of the lane's deadline and the underlying work's deadline wins. With 60 minutes or less remaining, the next delivery check treats the handoff as `now`. A letter's automatically computed read time has served its purpose once the lane has read it. When a lane omits `urgency`, the connector checks the event kind and failed outcome, human waiter, deadline and the lane's text for a failure, stop, real money or somebody waiting. It also reads decision deadlines in the text. Routine results, deliveries and time confirmations default to `can_wait`. State unusual urgency explicitly. Legacy hooks without handoff facts still deliver immediately.

The oldest eligible routine handoff opens the idle batch. Its clock starts at handoff, so later arrivals do not reset it. A new unrelated message cannot pull a routine result into a tool response. An urgent delivery can include the waiting evidence for the same matter in its idle offer.

## Which reports belong together

Use the same `peer` and `key` for every source describing one object. Give each a short `source` label. For example, an alert, a trader's call and a local watch can all use `peer="trader"` and `key="change-12183"`. Use distinct labels such as `alert`, `trader call` and `own watch`.

The peer defaults to the sender, then the local member. Peer names are case insensitive. Keys are case sensitive. The key defaults to the ticket (`ticket:<id>`), mail (`mail:<id>`), incident, thread, Item ID or event ID in that order. A missing source defaults to the arrival kind and the lane. Supply the shared pair explicitly when the sources have different senders or threads.

Sources waiting together within **5 minutes of the first source** appear as one item with every source and its text. The journal keeps the individual event IDs, receipts, take claims and Joey checks. A source arriving after delivery is a new update. An urgent delivery never waits for a possible match.

## Reading the count

The main's observation has `sessions[].handoff_wakes`. The main and readers with detail access can see the counts in `watch`. A digest shows them in its first line. Its own successful wake is included. The two counters are the current clock hour (`hour`) and the preceding 10 minutes (`last_10m`, exclusive lower bound). They survive daemon restarts.

A successful idle offer led by a handoff counts once. A grouped offer has one lead. Failed writes, other messages carrying a handoff, and work pulled into a running turn add zero. At **3 wakes in 10 minutes or 12 in the current hour**, the idle delay for routine work rises to **15 minutes**. The Stop boundary and urgent delivery remain available throughout.

## Replay

Run these commands in `plugins/telegram-http`. The first argument, when present, is the path to the older connector with its dependencies installed.

```sh
bun --no-env-file test-fixtures/handoff-bench.ts /path/to/7cb836c/plugins/telegram-http
bun --no-env-file test-fixtures/handoff-bench.ts
```

The fixture advances a test clock and drives the lane tool, session offers, tool hooks, Stop and the reply receipt. For each batch it verifies the individual obligations before replying, then checks that the reply clears them. All 24 source events reached the report check in both runs.

| Input | Idle wakes, 1.59.56 → 1.59.57 | Mid-turn deliveries | Source events checked | Report replies, before → after |
| --- | ---: | ---: | ---: | ---: |
| Ten different deliveries, 30 seconds apart | 10 → 1 | 0 → 0 | 10 → 10 | 10 → 1 |
| Ten more deliveries, omitting `urgency` | 10 → 1 | 0 → 0 | 10 → 10 | 10 → 1 |
| One key change via alert, trader call and own watch, one minute apart | 3 → 1 | 0 → 0 | 3 → 3 | 3 → 1 |
| Urgent stop during a tool call | 0 → 0 | 1 → 1 | 1 → 1 | 1 → 1 |

The urgent stop reached the running main on its next tool result. The fixture also checks promotion at the one-hour boundary, repeated Stop holds, corrections, the extended idle delay and restored counts. The [WO-227 replay](wo227-bench.md) exercises delivery across two local members.
