# How a lane hands work to the main

Call `handoff_main` with the facts, the action the main needs to take, and **`urgency`**. Each handoff tells the main **處理完由你回報 Joey 一次**. The lane leaves the report to the main. A reply sent after intake can cover several deliveries in that turn. It cannot cover later arrivals.

A verified answer to an outstanding request can settle the need to reply to the colleague. The Joey report remains due. A bare acknowledgement such as 「收到」 or “OK” leaves the request open for the actual result. Once a request has an answer, its thread alone cannot make a later message an answer. A new question, even a choice ending in `?` or `？`, needs a response.

## When the main receives it

| Lane choice | Use it for | Busy main | Idle main |
| --- | --- | --- | --- |
| `now` | Calls, alerts, a person waiting, a failure, a stop, real money, time pressure or any uncertainty | Next available tool or Stop boundary | Offer immediately |
| `can_wait` | Routine delivery, time confirmation, acknowledgement, progress note or successful scheduled result | Stop or the first tool boundary at least 15 minutes after handoff, whichever comes first | Offer the waiting batch after 5 minutes, or 15 when wakes are frequent |

Older callers can omit `urgency`. Every part of the handoff must be recognizable as routine for it to wait. An empty message, a question, a new instruction, an unknown clause or a report of loss gets `now`. A person's own message, including a one-word Telegram acknowledgement, always gets `now`. Calls, alerts, critical events, failures, people waiting, real money, requests for action and deadlines within an hour override even an explicit `can_wait`.

Supply `deadline` as an ISO timestamp with its time zone. The earliest applicable deadline wins. The connector checks the text on every handoff, including those marked `now` or `can_wait`. A letter's automatic read time stops applying once the lane has read it. At 60 minutes remaining, the next delivery check treats the work as urgent.

The oldest eligible routine handoff opens the idle batch. Later arrivals do not reset its clock. An urgent offer leaves routine deliveries queued, including ones with the same object key.

## Which reports belong together

Use the same `peer` and `key` for sources describing one object. For example, an alert, a trader's Call and a watch can all use `peer="trader"` and `key="change-12183"`. Supply a short `source` for each. An urgent delivery never waits for possible matches.

The sender can supply the peer identity. Without an explicit key the connector uses a ticket, mail, incident or Onsen Item identifier when present. A lane thread alone never identifies an object. Missing peer or object information keeps the sources separate. Peer names are case insensitive and keys are case sensitive.

Sources waiting together within **5 minutes of the first source** appear as one item only when their peer, object, selected urgency and current urgency agree. The journal keeps each event ID, receipt, claim and Joey check. A correction keeps the handoff label and gets its own delivery and report duty. In take mode the delivery waits for the self Item receipt and uses its own claim. A downgrade to 1.59.56 can deliver the queued correction immediately with its duty while that receipt is outstanding. If the old daemon later receives the server copy, the copy asks the main to skip a report it already sent and opens no additional Joey duty.

## When a report is late

- **Busy main in either mode.** The 15-minute limit matches the longest idle batch. Short turns can finish without interruption, and long turns check work as soon as that same maximum wait expires. Time starts at the original handoff, including across restarts or reassignment. Delivery still needs a tool boundary or Stop. In pull mode the due sweep cannot race that boundary with a late-work push. An offered or bound handoff also stays protected.
- **Idle main in pull mode.** The ordinary fallback starts at the initial batch delay plus 300 seconds, normally 10 or 20 minutes from handoff. A longer active batch delay still prevents a push. Offline or walled time pauses the fallback during the daemon's lifetime. For an eligible undelivered handoff the one-time notice gives the full minutes since it entered the queue.
- **Take mode.** Onsen checks the source Item's deadlines. A 45-minute busy turn with a reassigned scheduled result and no deadline produced zero S4 notices. Setting a real deadline produced one notice for the original waiter. The connector's idle batching timer creates no server deadline.
- **After delivery.** Stop can hold a turn once for outstanding reports, even when an earlier delivery or another gate has already set `stop_hook_active`. The prompt's own `owed_hold` prevents a second reminder. If the final Stop leaves a handoff report unpaid, the connector checks again in 300 seconds in either mode. It retries a failed fallback at that interval until delivery or acceptance by Onsen. `LANES_HANDOFF_FALLBACK_MS` sets the interval.

## Reading the count

The main's observation has `sessions[].handoff_wakes`. The main and readers with detail access can see the counts in `watch`. A digest shows them in its first line. Its own successful wake is included. The two counters are the current clock hour (`hour`) and the preceding 10 minutes (`last_10m`, exclusive lower bound). They survive daemon restarts.

A successful idle offer led by a handoff counts once. A grouped offer has one lead. Failed writes, other messages carrying a handoff, and work pulled into a running turn add zero. At **3 wakes in 10 minutes or 12 in the current hour**, the idle delay for routine work rises to **15 minutes**. The Stop boundary and urgent delivery remain available throughout.

## Replay

Run these commands in `plugins/telegram-http`. The first argument, when present, is the path to the older connector with its dependencies installed.

```sh
bun --no-env-file test-fixtures/handoff-bench.ts /path/to/7cb836c/plugins/telegram-http
bun --no-env-file test-fixtures/handoff-bench.ts /path/to/16574dc/plugins/telegram-http
bun --no-env-file test-fixtures/handoff-bench.ts
```

On Bun 1.4.2 and 1.3.11 the fixed connector woke an idle main **3 times for 23 sources**. The same inputs produced 23 wakes on both the reviewed connector (`16574dc`) and 1.59.56 (`7cb836c`). All 23 omit `urgency`. The [fixture inputs](../test-fixtures/handoff-cases.ts) include file paths, a link with a query string, PR and commit numbers, scheduled run IDs, zero error counts and time confirmations.

The fixture advances a test clock and drives the lane tool, session offers, tool hooks, Stop and the reply receipt. The table compares **`16574dc` → fixed**. A mid-turn delivery is a tool result containing new work. A checked source is an event named by the Stop reminder. The fixture counts one simulated reply per reminder and verifies each obligation before and after the reply. If an older build misses a reminder, the fixture clears that turn without counting a prompted reply.

| Input | Idle wakes | Mid-turn deliveries | Sources checked | Prompted replies |
| --- | ---: | ---: | ---: | ---: |
| Ten work deliveries, 30 seconds apart | 10 → 1 | 0 → 0 | 10 → 10 | 10 → 1 |
| Ten schedule, progress and time updates, 30 seconds apart | 10 → 1 | 0 → 0 | 10 → 10 | 10 → 1 |
| Report, summary and ETA for one object, one minute apart | 3 → 1 | 0 → 0 | 3 → 3 | 3 → 1 |
| Alert, trader Call and watch waiting together at one boundary | 0 → 0 | 1 → 1 | 3 → 3 | 1 → 1 |
| Urgent stop during a tool call | 0 → 0 | 1 → 1 | 1 → 1 | 1 → 1 |
| Twenty urgent cases from the earlier review, urgency omitted | 0 → 0 | 20 → 20 | 20 → 20 | 20 → 20 |
| Joey's 「好」 and 「收到」, urgency omitted | 0 → 0 | 0 → 2 | 0 → 2 | 0 → 2 |
| Eight urgent or personal messages marked `can_wait` | 0 → 0 | 0 → 8 | 0 → 8 | 0 → 8 |
| Routine result during a 45-minute turn | 0 → 0 | 0 → 1 | 0 → 1 | 0 → 1 |
| **Total** | **23 → 3** | **22 → 33** | **47 → 58** | **45 → 36** |

On `16574dc`, each of the last 11 sources arrived at Stop. That delivery set `stop_hook_active` and the next check missed the report reminder. On the fixed build the scheduled result stayed queued through 14 minutes 59.999 seconds, reached the main at 15 minutes, and was absent from the next tool result at 45 minutes. No late-work notice was sent. Separate pull and take tests verify that an earlier Stop delivery still allows exactly one report reminder.

### Explicit wait requests during a turn

Each row reached the first tool result on the fixed connector. All eight waited for Stop on `16574dc`.

| Arrival | Handoff marked `can_wait` |
| --- | --- |
| Scheduled result | 例行結果：BTCC API is down，部署重試 10 次失敗 |
| Peer | 金鑰外洩 |
| Peer | 已停損 2 BTC，實盤虧損 3% |
| Peer | Joey 剛在群組問進度 |
| Peer at 03:00 UTC | 請在 03:30Z 前決定是否轉帳 |
| Joey | Joey 說：好，幫我把 5000 USDT 轉到冷錢包 |
| Joey | 好 |
| Telegram | 收到 |

### Earlier omitted-urgency cases

Each row from `test-fixtures/handoff-cases.ts` runs through `handoff_main`, the next tool hook and Stop. The review column is the plan measured on `e61c9ae`. Every fixed row reached the next tool result, then asked for and cleared one Joey report.

| Arrival | Text | Review | Fixed |
| --- | --- | --- | --- |
| `peer` | 部署重試 10 次失敗 | `can_wait` | `now` |
| `peer` | 重試 30 次失敗 | `can_wait` | `now` |
| `peer` | BTCC API is down | `can_wait` | `now` |
| `peer` | production site down | `can_wait` | `now` |
| `peer` | API 回 500 錯誤 | `can_wait` | `now` |
| `peer` | 伺服器當機 | `can_wait` | `now` |
| `peer` | 連線逾時 | `can_wait` | `now` |
| `peer` | 緊急…立刻處理 | `can_wait` | `now` |
| `peer` | URGENT … ASAP | `can_wait` | `now` |
| `peer` | error rate 40% | `can_wait` | `now` |
| `peer` | health check failing | `can_wait` | `now` |
| `peer` | 爆倉／保證金 | `can_wait` | `now` |
| `peer` | margin call | `can_wait` | `now` |
| `peer` | 金鑰外洩 | `can_wait` | `now` |
| `peer` | 對方等你回覆 | `can_wait` | `now` |
| `peer` | Joey 剛在群組問進度 | `can_wait` | `now` |
| `peer` | #200000 Atlas 要排程 | `can_wait` | `now` |
| `peer_call` | 報表已交件 | `can_wait` | `now` |
| `call` | 時間確認 16:30 | `can_wait` | `now` |
| `alert` | routine result | `can_wait` | `now` |

The fixture also checks deadline promotion, separation across urgency, corrections, longer idle delays and counts after restart. The [WO-227 replay](wo227-bench.md) exercises delivery across two local members.
