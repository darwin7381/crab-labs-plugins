# g3 integration on w/g3

All paths below start at node/src/lg3_ledger unless stated otherwise. The module root is node/src/lg3_ledger.rs.

## Completed sheets

| Sheet | File and entry points |
| --- | --- |
| A47 | results.rs, Book::record, hold, recover, restored_report, Member::record_item_report, import_results and calls.rs, Member::record_turn_result |
| A48 | results.rs, Member::sync_results, sync_one, archive, Book::release |
| A49 | calls.rs, Member::lane_target, lookup_unheld, remote |
| A50 | calls.rs, Member::main_receipt |
| A51 | notice.rs, Lane::notify, request_line, send_line and flush_held |
| A52 | receipt.rs, Lane::receipt and lane.rs, count, blocked and open_text |
| A53 | guard.rs, Guard::bash, endpoint, lane_response |
| A54 | guard.rs, main_gate, parse, submit |
| A55 | receipt.rs, Lane::restore_receipts and cut_receipt |
| A56 | deadline.rs, Timing::mail, prepare, body_deadline, deadline and clock |
| A57 | rotate.rs, Limits::from, Lane::rotate_boot, mail_lane, route_mail, mail_start and mail_exit |

A58–A69 are in progress in this branch.

## Hooks and persistent state

- src/main.rs declares lg3_ledger.
- src/http.rs port_router adds POST /lane-receipt. Node.seats is crate-visible for lane authentication. The native hook converts deny to the PreToolUse permission envelope.
- src/agent.rs Agent::on_hook calls main_gate after main validation. Agent::on spawns submit for a standalone Bash receipt. Its hook reply returns off the actor queue.
- src/onsen.rs adds Member.lg3, initialized in Member::new. Member::report calls hold_completion for completed reports before the normal outbox. The store, kick, rejected and notify members are crate-visible.
- src/connector.rs listen starts the independent result worker on confirmed take. It uses Member HTTP and never runs on the agent actor.
- src/tools.rs call dispatches receipt with the current prompt. g1 owns A4 discovery and caller checks. Use the embedded tg receipt schema.
- src/store.rs creates lg3_results, scoped by agent, with the member name used by outbox. The first import reads the receipt entries of the previous scheduled-results.json next to rejected.jsonl. The archive keeps its existing path. AgentConf adds lanes_tz, lanes_mail_rotate_tokens, lanes_mail_rotate_fresh, lanes_resume_max_age_ms and lanes_thread_budget. Defaults are Asia/Taipei, 600000, 100000, 86400000 and 1000000 respectively.

## Merge and live check

1. Before starting the connector install an Arc implementing Bridge in member.lg3.bridge with OnceLock::set. The default Absent has no held Calls, no events and no encoder. Connect Codec to g2 A45 for steps, outcome, stripping, report and result encoding. Connect bindings, save_main, replay and missing to g2 A46. Return only owned claims in delivery order, and all remembered main bindings. Keep the read and update inside the supplied store transaction. Use record_item_report for full A46 reports, has_call_result for the receipt predicate and release_claim_result after an accepted noncompletion releases a claim.
2. Feed pending take/scheduler c lines from g1 A23 through Bindings.fifo and advance their old cursor after transfer. Connect sync gating, recording, settlement and skipped accounting to o3. Ordinary Item reports use the node outbox. Wire mail/read side effects to the full report at the A23/A46 boundary. Have the connector kick the result queue on admission or gate changes. The outbox and result worker have separate backoff.
3. Start the merged release binary with the seat's normal node.toml, workspace, Onsen member, tg and inbox ports. Wait for confirmed take. Deliver a test schedule and call receipt on the registered main with its run_id, outcome and steps. Check the Call state PUT with the original idempotency key precedes Item completion. A second submission must preserve the first result. Confirm via the member's Call state and the outbox that a retryable response keeps completion pending.

The loopback tests use a disposable database and fake binding provider. Run cargo test --release lg3_ledger from node.

## Lane integration

Install the system PCRE2 8-bit runtime (libpcre2-8.so.0 on Linux, pcre2-8 on macOS) for the fixed legacy expressions in pattern.rs. Bridge::events gates Bash translation and Bridge::lane resolves a current bearer from the n-series lane registry. The default returns false and no lane. Pass the guard its current port, bearer and ordinary Bash policy. At boot call restore_receipts on g1 indexed events before g2 A46 waives pending receipts. Supply the newest ledger receipt per matching event to cut_receipt on a cut.

Populate lane::Lane from the running token, owner, queue, event versions and router state. Implement lane::Runtime for g1 event writes, lifecycle and ledger appends, lane label and obligation identity, n-series steering and blocked facts, g1 commitment detection/recording and promise checks, g2 followup cancellation and the outbound Joey sender. Its default returns no data and sends nothing. Dispatch Lane::notify after A89, Lane::receipt on lane tools/call and flush_held before live-owner exit. Verify with a schedule that reports before its receipt, one undone step, then a failed receipt. Only one notification should appear with the system line. Confirm Bash complete is denied with a receipt pointer on a lane, and submitted only as a standalone command on main.

Use a Timing cache per seat and configure it with lanes_tz. Run prepare on a non-wake peer mail before routing. The host supplies /usr/share/zoneinfo for IANA clocks. The parser uses the explicit transitions in TZif and ISO dates. The JavaScript runtime's permissive non-ISO date parser and recurring future zone rules after the last transition are unavailable.

At startup pass Limits::from(agent) to rotate_boot. Supply A2 last_fresh and g1 new_lane, routing verdict/dispatch and n-series queue, summary, decision regeneration, exit metrics, wall and pump callbacks via Runtime. Call mail_start before terminal handling, mail_exit at exit with ordered steps and redacted text. Test on a mail lane at 600000 fresh tokens. The next quiet reminder should start a new lane with the prior thread summary and leave pending waits intact.
