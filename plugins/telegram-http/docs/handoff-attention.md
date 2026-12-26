# How a lane hands work to the main

Call `handoff_main` with the facts, the action the main needs to take, and **`urgency`**. Each handoff tells the main **處理完由你回報 Joey 一次**. The lane leaves the report to the main. A reply sent after intake can cover several deliveries in that turn. It cannot cover later arrivals.

## Choosing urgency

The router uses the sender, delivery line and recorded run status. Changing a summary from “0 failed” to “API 回 503” has no effect on its own. The `source` argument labels an entry for readers. Older callers that omit the required `urgency` get `now`.

| Origin of the handoff | Effective urgency |
| --- | --- |
| A person, including Joey or a guest, even a one-word acknowledgement | `now` |
| Call, alert, halt or explicit 【特急】 marker | `now` |
| Mail | `can_wait` until a deadline is at most 60 minutes away |
| Feed | `can_wait` |
| Scheduled run, even when transported on the call line | `now` for failed, stuck or timed out. `can_wait` for a recorded success |
| Lane's own finding or a run with no recorded result yet | Use the lane's choice. Choose `now` for immediate action, money at risk, someone waiting or uncertainty. Choose `can_wait` for routine deliveries or time confirmations |

Use `deadline` with an ISO timestamp and time zone. The earliest applicable deadline wins. The mail clock resolves the sender's deadline field and any deadline in the original letter. The router also checks a mail handoff's summary for a deadline. A deadline within 60 minutes, including one that has already passed, makes the handoff urgent. The router checks remaining time again while work waits. A lane can omit the original deadline or 【特急】 in its summary without losing either signal.

## When the main receives it

| Urgency | Busy main | Idle main |
| --- | --- | --- |
| `now` | Next tool boundary or Stop | Offer immediately |
| `can_wait` | Stop or the first tool boundary at least 15 minutes after handoff, whichever comes first | Offer the batch after 5 minutes, or 15 when wakes are frequent |

The oldest eligible routine handoff opens the idle batch. Later arrivals do not reset its clock. An urgent offer leaves routine deliveries queued, including ones with the same object key.

## Waiting for a milestone

The registered main can call `countdown(minutes=8, waiting_for="KOT milestone")` and **end its turn**. Use a short public label (1–80 characters). The pin and detailed `watch` show 「倒數中・到 00:04・在等：KOT milestone（最長 15 分鐘）」 through the existing Onsen job rows (`rows.job`).

- Give a positive whole number of minutes or `until="HH:MM"` for the next occurrence in Taipei. **Both forms cap the wait at 15 minutes.** For example, starting at 23:56, a request for 30 minutes or for 00:26 wakes the main at 00:11.
- Messages from any person, including Joey and guests, anything marked 【特急】, every Call (`line=call`), call/page alerts, halts and `now` handoffs reach the main immediately. Respond normally and end the turn again. The deadline stays fixed across turns and daemon restarts.
- Mail, feed, mail/feed alerts, `no_reply` notices, `can_wait` handoffs, watch results and board notices arrive together with 「倒數到了：在等 KOT milestone」. A busy main receives the batch at its next delivery boundary. An empty countdown still wakes the main.
- Only delivery to the main waits. Joey sees the same chat messages at the same times. Every held item keeps its own receipt and Joey-report duties.
- Only one countdown can run at a time. Call `countdown(minutes=0)` to end early and receive the queued work now.

`LANES_COUNTDOWN` is a comma-separated member list. The initial list is `nestor` alone. Set it to an empty string to disable new countdowns.

## What counts as an acknowledgement

A verified answer can settle the need to reply to a colleague. The Joey report remains due. A short acknowledgement leaves the original request open for its actual answer. Once a request has an answer, the thread alone cannot make a later message an answer. A new question, including a choice ending in `?` or `？`, needs a response.

The connector normalizes the message with NFKC, removes punctuation, spaces, emoji skin tones and the emoji presentation selector, then checks the **whole** result. It accepts up to 12 Unicode code points made from one or more entries below, ignoring English case.

- 收到、收到了、已收到、已收到了、收訖、好、好的、好喔、好哦、好啊、好呀、了解、了解了、瞭解、瞭解了、知道了、明白、明白了、謝謝、謝謝你、多謝、感謝、感謝你
- OK, okay, ack, acknowledged, got it, noted, thanks, thank you, thx
- 👍 👌 🙏 🫡 ✅

An acknowledgement may end in 晚點 or 稍後 followed by 給你、回你 or 回覆. For example, 「收到，謝謝」, 「OK 收到」 and 「了解，晚點給你」 keep the request open. A reply such as 「收到，價格 1200」 supplies an answer.

## Which reports belong together

Use the same `peer` and `key` for sources describing one object. For example, an alert, a trader's Call and a watch can all use `peer="trader"` and `key="change-12183"`. Supply a short `source` for each. An urgent delivery never waits for possible matches.

The sender can supply the peer identity. Without an explicit key the connector uses a ticket, mail, incident or Onsen Item identifier when present. A lane thread alone never identifies an object. Missing peer or object information keeps the sources separate. Peer names are case insensitive and keys are case sensitive.

Sources waiting together within **5 minutes of the first source** appear as one item only when their peer, object, selected urgency and current urgency agree. The journal keeps each event ID, receipt, claim and Joey check. A correction keeps the handoff label and gets its own delivery and report duty. In take mode the delivery waits for the self Item receipt and uses its own claim. A downgrade to 1.59.56 can deliver the queued correction immediately with its duty while that receipt is outstanding. If the old daemon later receives the server copy, the copy asks the main to skip a report it already sent and opens no additional Joey duty.

## When a report is late

- **Busy main in pull or take mode.** If a tool call is still blocking a queued `can_wait` handoff at minute 15, the due sweep sends Joey one `handoff-due` notice. The clock starts at handoff and survives restart or reassignment. An idle fallback set for minute 20 cannot extend this wait. The main receives the work at the next tool boundary or Stop and still owes Joey the report. An offer or binding to the live turn, or a reply already covering the handoff, suppresses the notice. A queued `now` handoff uses the ordinary 300-second fallback.
- **Idle main in pull mode.** The ordinary fallback adds 300 seconds to the initial batch delay, normally 10 or 20 minutes from handoff. An active batch delay still prevents a push. Offline or walled time pauses the ordinary fallback during the daemon's lifetime. The one-time notice includes the full minutes in the queue.
- **Source Items in take mode.** Onsen checks each Item's own deadlines independently. The local handoff timer creates no server deadline. The busy notice comes from the connector, which can see that the main is inside a tool call.
- **After delivery.** Stop can remind the main once per event about outstanding reports, even when an earlier delivery or another gate has already set `stop_hook_active`. A later delivery in the same turn gets its own check. If the final Stop leaves a handoff report unpaid, the connector checks again in 300 seconds in either mode. It retries a failed fallback at that interval until delivery or acceptance by Onsen. `LANES_HANDOFF_FALLBACK_MS` sets the interval.

## Reading the count

The main's observation has `sessions[].handoff_wakes`. The main and readers with detail access can see the counts in `watch`. A digest shows them in its first line. Its own successful wake is included. The two counters are the current clock hour (`hour`) and the preceding 10 minutes (`last_10m`, exclusive lower bound). They survive daemon restarts.

A successful idle offer led by a handoff counts once. A grouped offer has one lead. Failed writes, other messages carrying a handoff, and work pulled into a running turn add zero. At **3 wakes in 10 minutes or 12 in the current hour**, the idle delay for routine work rises to **15 minutes**. The Stop boundary and urgent delivery remain available throughout.

## Replay

From `plugins/telegram-http`, run the same fixture against each connector with its dependencies installed.

```sh
bun --no-env-file test-fixtures/handoff-bench.ts /path/to/7cb836c/plugins/telegram-http
bun --no-env-file test-fixtures/handoff-bench.ts /path/to/d722516/plugins/telegram-http
bun --no-env-file test-fixtures/handoff-bench.ts
```

**All 69 source events kept their Joey report checks.** On Bun 1.4.2 and 1.3.11 the fixture drove the lane tool, idle offers, tool hooks, Stop and the reply receipt with a test clock. For each event it verified a Joey obligation, checked that Stop named the event ID and confirmed that a simulated reply cleared the obligation. A single reply can cover a batch.

| Measurement | 1.59.56 (`7cb836c`) | Reviewed (`d722516`) | 1.59.58 |
| --- | ---: | ---: | ---: |
| Idle wakes | 59 | 39 | 21 |
| Tool results with new work | 8 | 5 | 8 |
| Sources checked at Stop | 69 | 69 | 69 |
| Prompted replies | 67 | 47 | 29 |
| First Joey notice during one 40-minute tool call | Minute 5 | None | Minute 15 |

### Idle wakes by origin

The first five batches use the same [ten summaries](../test-fixtures/handoff-cases.ts) 30 seconds apart with `urgency="can_wait"`. The schedule problems also request `can_wait`. The lane chooses `now` in the next batch. The clock separates batches by over an hour.

| Batch | Sources | 1.59.56 | Reviewed | 1.59.58 |
| --- | ---: | ---: | ---: | ---: |
| Calls | 10 | 10 | 10 | 10 |
| Mail | 10 | 10 | 6 | 1 |
| Feed | 10 | 10 | 6 | 1 |
| Successful schedules | 10 | 10 | 6 | 1 |
| Lane findings marked `can_wait` | 10 | 10 | 6 | 1 |
| Failed, stuck and timed-out schedules | 3 | 3 | 1 | 3 |
| Lane findings marked `now` | 3 | 3 | 3 | 3 |
| Three mails about the same object | 3 | 3 | 1 | 1 |

### During a turn

The other ten sources arrived while the main was busy. One alert, a trader Call and the lane's own finding about the same object shared a single tool result. A halt, Joey, a guest, express mail and two mails with deadlines (field and body) each reached the first tool boundary on 1.59.58. On `d722516` the guest, express mail and body deadline waited until Stop.

For the last source the lane handed over 「例行結果：API 回 500」 as `can_wait`. A single tool ran for 40 minutes with no intermediate hooks. On 1.59.58 the sweep was quiet through 14:59.999, sent one notice at 15:00 and stayed quiet at minutes 16 and 40. The first tool result at minute 40 contained the handoff once. Stop still asked for the Joey report. Separate [pull and take tests](../lanes-owed-reply.test.ts) exercise the notice and the case where a tool boundary binds the work before the sweep.

The fixture also checks deadline promotion, corrections, longer idle delays and counts after restart. The [WO-227 replay](wo227-bench.md) covers delivery between two local members.
