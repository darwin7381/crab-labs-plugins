# w/r2 · area-lanes-routing.md A23–A44

The module lives in `src/lr2_/`. Each `Router<P>` belongs to a single TG agent. Its state is the A3 state object and its journal belongs to A1. A37 keeps the inbox retry queue in the node store. The only module hook is `src/main.rs` declaring `mod lr2_;`. No change to the actor's direct person delivery or its 2,500 ms readiness check.

## Implemented

| Sheet | File | Entry points |
| --- | --- | --- |
| A23 | hand.rs | as_wake, tap_wake, main_woke, main_took_items |
| A24 | hand.rs | handoff_main, hand_to_main, owner_of, joey_event_of, failed_handoff_text, step_line |
| A25 | hand.rs | add_to_main, wake_deferred, settle_reminder_write, settle_correction, inbound_correction |
| A26 | hand.rs | interim, outbound_gate, hop_warning |
| A27 | due.rs | watch_view, open_handoffs_lines, write_open_handoffs |
| A28 | due.rs | item_done, item_undone, handoff_done, delivery_mode_changed, due_tick, due_sent |
| A29 | queue.rs | new_lane, dispatch, enqueue, queue_run, coalesce, end_run |
| A30 | queue.rs | quota_used, slots, pump, session_busy, lane_may_take, chat_fetched |
| A31 | queue.rs | release_closed_queue, return_closed, return_detail, return_retry |
| A32 | steer.rs | lane_steer, sync_steer, queue_steering, recover_steering, steer_tick, reply_event, render_event |
| A33 | thread.rs | thread_gate, closed_action, stop_incoming, stop_thread, drain_stopped_thread, stop_notice_sent |
| A34 | action.rs | apply_rule, ledger_action, to_owner, record_only, recorded |
| A35 | mail.rs | rotate_mail_at_boot, mail_rotate_why, mail_lane, move_to_mail_lane, mail_wake |
| A36 | mail.rs | opened_mail, card_tool, card_wake |
| A37 | mail.rs | post_decide, decision_event, MailEvents, mail_due, mail_decision, mail_checked, post_mail_checked |
| A38 | worker.rs | worker_for_ticket, open_worker, write_anchor, finish_topic |
| A39 | alert.rs | repeat, fingerprint, severity, values, worse |
| A40 | alert.rs | incident, merge_incident, raise, reflex |
| A41 | control.rs | peer_hold, hold_lines, peer_gate, hold_command |
| A42 | control.rs | lanes_command, lanes_list, notify_profile, lane_close, close_timeout, close_record, schedule_topic_sweep, sweep_topics |
| A43 | route.rs | route_inbound, master_off, route_wake, gated, decided, compatibility, admitted, record_route |
| A44 | own.rs | followup_tick, fire_followup, followup_write, queued_check, submit_staged_checks, resume_self_items, route_own_item, route_resume, resume_delivered, retire_item_receipts, connector_changed |

No assigned sheets outstanding. Live operation requires the adjacent writer connections below.

## Merge connections

1. Build with the PCRE2 8-bit system library available (`libpcre2-8.so.0` on Linux or `pcre2-8` on macOS). The regex wrapper in pattern.rs supports Unicode and lookahead for previews and routing rules.
2. In r3's A55 startup after projection readiness, construct one `lr2_::Router::new(conf, ports, state, lanes_dir, transcript_dir, now_ms())` per TG agent on its routing task. Advance `now` from the node clock before each dispatch. Keep all callbacks on that same agent. Exclude direct person messages before routing.
3. Replace `Missing` with an implementation of the single `Ports` trait in mod.rs. Its defaults return absent, empty or no-op. `row/rows/write` use the r1 journal (creation order, including referenced completed records), `save` persists A3. Event writes must use the A1/A2 commit path including promise planning and change notification. `query` reads projections synchronously, `send` commits or schedules a callback, `request` runs on the routing task. Do not wait on I/O on the agent actor.
4. Connect r1 handover plans, status and hand_wake (live State and agent rules for wake::decide), obId, lastMessage, topicName, rememberOutbound, report, owns, hasScheduleReceipt, pending creates and Item writer to the matching operations. Wire r3 main enqueue, delivery state, main pump, focus, cards, Call resolution and ledger history. The wake tap is optional and must never post the legacy wake batch under take. Bind `/lanes/send` to the paired inbox. Forward Item write settlements to settle_reminder_write. Wire the run service's handoff_main tool and main delivery hooks to the entries above. During merge ensure run IDs and token fields match the old names. On a lab agent hand a peer Call back twice. Check reassignment, separate correction self Item, the same ho- number and an open main answer.

## AgentConf

Optional keys added at the end of config.rs, using the old defaults when absent.

- lanes_handoff_fallback_ms, lanes_handoff_reply_min, lanes_hop_limit, lanes_thread_budget, lanes_resume_max_age_ms, lanes_critical_deadline_ms
- lanes_max, lanes_quota_file, lanes_quota_used, lanes_quota_max_age_min, lanes_quota_one_slot_at, lanes_quota_half_at, lanes_session_busy_retry_ms, lanes_model, lanes_model_worker
- lanes_mail_rotate_tokens, lanes_mail_rotate_fresh, lanes_worker_topics, lanes_alert_repeat_minutes, lanes_alert_rerun_gap_s, lanes_alert_worse_frac, lanes_incident_window_s, lanes_close_grace_ms, lanes_topic_sweep_ms, lanes_notify_profile

Reconcile duplicate keys with the other branches at merge.

## Live callbacks and checks

At boot use the real workspace `.lanes` directory, write_open_handoffs and register it on journal event changes. Restore queue and synchronize each interrupted run's steering before recover_steering. Provide watch_view on watch delivery, item_done and item_undone on main receipt transitions, handoff_done only for the registered main. On delivery mode change reset modeInterval, driving mode_tick each second. Return pushDue jobs with their durable reference or null to due_sent on the same live router. The interval and timer notifications require the routing service scheduler. Call begin_stop on shutdown before draining the agent callbacks.

Connect S28 recordInbound and eventObligations, r1 stampKey, r3 digestLine, main chat and status, the platform sessionPids, argv, pidAlive and keeper to Ports. A30 sends startRun to the run service. A truthy return reserves a slot until started. Feed chat replies to chat_fetched and schedule pumpAt. Handle returnDetail via Member, then call return_detail and retryReturnsAfter via return_retry. Register TG POST /lane-steer behind the run service's Bearer lookup, passing None on failed authentication. For receiveForSession use concurrent batches under one three-second deadline, reporting late outcomes via the receiver. Expose the latest closed lane record through closedLane when closure races a take, returning null if still live. During startup use release_closed_queue if the lane closed before delivery and release_lane_item for individual late grants. Drive steer_tick on steerInterval until clearSteerInterval. Check a worker close and a merged incident on loopback with the hook reading run/steer/*.in.jsonl and writing *.out.jsonl.

A33 uses r1 thread ownership, p8 peer reply policy and receiver take results. Send stopNotice through the inbox, returning the delivery proof to stop_notice_sent. Call rotate_mail_at_boot before dispatch. Invoke move_to_mail_lane on a run-side renewal or cut and opened_mail on successful mailbox_open. Route the two decision tools to card_tool and pass lane mailbox requests to the inbox. Use S31 for meetCardAnswer, mainMailHandled and meetMailAnswer, and return background mailbox checks to check_off_result.

A37 adds `lr2_mail_events(ordinal, agent, id, body)` in store.rs. Construct one exclusive MailEvents per inbox, with the agent name and cloned Store. Pass accepted decisions through decision_event and emit. Implement routeRemote via the paired TG router. Tick first at 15 seconds then every 60 seconds. Map authenticated POST /mail/decide to post_decide with the MCP gate result, and POST /lanes/mail-checked to post_mail_checked. Call note_main_mail_checked after the main checks an item. To exercise the flow, park one card, decide it, then replay the decision and check that there is just one new run.

For A34 pass the A14 rule and A6 config to apply_rule. Connect trigger and thread lookups to r1 and receive to the take receiver. A38 requires GNU libunistring for NFKC (libunistring.so.5 on Linux, unistring on macOS). Set router.member to Some(member.clone()) from the agent. Provide botUsername, topicsUsable and pushJoey from the TG side. With a test owner and topic-enabled chat route two tickets for the same WO, check a single topic and knowledge/lines anchor, then close the lane. A39–40 use the A3 alerts and incidents maps. Provide the notify and alert projections and hook steering. Deliver twelve matching noncritical alerts with one incident, verify a single run and merged events, then send an escalated alert and check the warning.

Wire the c4 authorized TG command handler to lanes_command and the g4 main tools to peer_hold, lanes_list and lane_close. Provide registryNames, history opener and closedAt, and curatorEnd. Return closeTimer to close_timeout, cancel with cancelCloseTimer, and let the run service handle terminateRun on the indicated run only. Call close_record at run end. At startup call schedule_topic_sweep and deliver topicSweepAfter to sweep_topics. Wire dueAt to the receiver and onGateOpen to a full peek. Hold a registered agent for two minutes, send an Item and check that no claim is taken, then issue /lanes release and observe the full peek. Exercise /lanes off, on, notify tiered, list and close wo7 with a test worker.

Call route_inbound at the end of r1 A12 for program work. Supply A13 Ports::decide_for returning {v,item,st} or null and filling a missing event key, A14 ruleForVerdict, A16 replaceStoppedSchedule (return the new thread ID only on replacement) and bindThread, A15 noteMsgTopic, A22 routeMainItem and r3 toMain. Pass the shared state updates back before the next decision. Provide routerCfg, threadNotYours, tierFor, wallDelivery, resetNewLanes, noteInbound, callOfEvent and callRouted. With an active hold, /lanes off must deliver the next call directly to main. With the switch on, a held call must have neither a claim nor a local queue entry. Use a local sentinel override and check decided_by and wake_target on the routing row.

In the take decoder, pass the row and decoded Item ref to route_own_item after not_before. A true return consumes that route attempt. Pass own resumes separately to route_resume and connect the S12 main resume controller, offer_missed, unbound_outcome, item_write_settled and resume_delivered. Provide ownTag from r1. On connector changes update receiver projections before calling connector_changed(can_receive, connector_ready). Set hasWriter only for an active take writer. Forward followup write receipts through settle_reminder_write and matching run receipts to submit_staged_checks. Restore the run queue before resume_self_items. Schedule a five-minute follow-up on a worker, restart the routing service before it falls due, and return the written self Item. Check the original event ID, one worker run and no new request. Check a superseded resume against the merged S12 controller. Its cancellation logic is owned by p7.

### Port inventory

The other-writer stand-in is Missing in mod.rs. The routing task supplies the following synchronous projections, journal operations, notifications and async requests through Ports. The input shapes are the JSON expressions at each call site. There is no global router.

- Journal and wake methods include row, rows, write, save, hand_wake and decide_for.
- Queries include `actions`, `argv`, `botUsername`, `callAnswered`, `callOfEvent`, `callsInTurn`, `canReceive`, `checking`, `claimsBlocked`, `closedAt`, `closedLane`, `contextPrefix`, `currentGen`, `deadlineMs`, `deliveryNow`, `destroyed`, `digestLine`, `evClassOf`, `eventObligations`, `focusText`, `genuineMainModel`, `handedObligations`, `handoffWakes`, `hasMainChat`, `hasPendingItemCreate`, `hasScheduleReceipt`, `hasWriter`, `inSession`, `inboundPeerReply`, `itemRef`, `journalFailed`, `laneHandoffPlan`, `lastFresh`, `lastMessage`, `mailReadTime`, `mainPhase`, `memberNow`, `memberOfTg`, `messageDone`, `opener`, `ownTag`, `owns`, `ownsVersion`, `pidAlive`, `quotaTextAllowed`, `registryNames`, `role`, `routerCfg`, `ruleForVerdict`, `runLive`, `runOf`, `sessionPids`, `stoppedDuringTake`, `summaryRows`, `taking`, `threadNotYours`, `threadOwner`, `threadOwnerFor`, `tierFor`, `topicName`, `topicsUsable`, `triggerClass`, `unboundOutcome`, `usageWall`, `waitingForBatch`, `wakeTap`, `wallActive`, `wallDelivery`, `writtenItemId`.
- Commits and scheduled notifications include `bind`, `bindThread`, `callRouted`, `cancelCloseTimer`, `cardsTold`, `checkOffLaneItem`, `claimsStart`, `clearModeTimersAndProbe`, `clearSteerInterval`, `closeTimer`, `confirmMailRead`, `curatorEnd`, `dueAt`, `enqueueMain`, `fetchMainChat`, `finishReview`, `flushQuarantine`, `itemWriteSettled`, `keepwarmRun`, `keepwarmStart`, `keepwarmStop`, `lanes`, `ledger`, `logos`, `mainMailHandled`, `meetCardAnswer`, `meetMailAnswer`, `modeInterval`, `newLane`, `noteInbound`, `noteMsgTopic`, `obId`, `observeWake`, `offerMissed`, `onGateOpen`, `peekReset`, `peekStop`, `peerDelivery`, `pumpAt`, `pumpMain`, `pushDue`, `recordInbound`, `registryStatusChanged`, `rememberOutbound`, `replaceStoppedSchedule`, `report`, `reportCommands`, `resetNewLanes`, `retryPromiseWrites`, `retryReturnsAfter`, `returnDetail`, `routeMainItem`, `routeResume`, `routeRow`, `settleUnrun`, `stampKey`, `startRun`, `steerInterval`, `stopNotice`, `terminateRun`, `toMain`, `topicSweepAfter`, `writeItem`.
- Asynchronous requests include `/lanes/mail-checked`, `/lanes/mail-tool`, `/lanes/send`, `mailbox_decide`, `pushJoey`, `receive`, `receiveForSession`, `routeRemote`.

## Verification on w/r2

The release build passed. All 63 release tests passed, including 37 in lr2_. The routing tests use per-agent fake clocks and ports, a temporary SQLite store and a loopback Onsen thread service. The standalone binary still needs the merge connections above for live lane routing. The existing watch.rs AsyncFd deprecation warning remains.

Ran bench/bench.py on a fresh copy with 33 agents, 150 watches, 20 hook events per second and a 15-second interval. Scoped the script's process matching to its own session. All 102 injected messages reached their agent exactly once and finished. All 150 watches survived SIGHUP and were adopted after SIGKILL.
