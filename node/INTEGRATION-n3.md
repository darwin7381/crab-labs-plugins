# n3 · lane runs A49–A72

All paths below are in `src/ln3_run/`. The Rust entry points use the sheet's
JSON field names. One `Agent` belongs to one Seat. `Run` borrows the live token,
lane and ordered bound events, never the main actor. Invoke async operations in
the lane MCP task. The actor must never await them.

## Implemented

| Sheet | File and entry points |
|---|---|
| A49 | notify.rs · Run::render_line, send_line, flush_held, Agent::message_written |
| A50 | peer.rs · project, Run::advance, mod.rs · routes, send_route |
| A51 | peer.rs · call_ref, Agent::call_answered, Run::held_reply, reply_agent, fields |
| A52 | inbox.rs · mail_route, Agent::mail_tool, mail, send_mail_feed |
| A53 | timing.rs · Agent::timing, mail_read_time, parse |
| A54 | mailbox.rs · render_list, Run::seen, mailbox |
| A55 | mailbox.rs · Agent::peek_mail, route_mail, render_open, Run::mailbox |
| A56 | mailbox.rs · Run::mailbox, inbox.rs · Agent::ordinary |
| A57 | mailbox.rs · Run::mailbox, asks, inbox.rs · Agent::mail_tool |
| A58 | attention.rs · Run::handoff_plan, Agent::plan, as_wake, tap_wake, own_tag, handoff_due, can_wait, wait_for_stop |
| A59 | handoff.rs · Run::hand_to_main, Agent::content |
| A60 | handoff.rs · Run::wake_deferred, add_to_main, deferred, woken |
| A61 | handoff.rs · Run::interim |
| A62 | cards.rs · Run::card, critical, inbox.rs · Agent::post_card |
| A63 | cards.rs · Run::card (mailbox_card), carry |
| A64 | cards.rs · Run::card (decide_later) |
| A65 | cards.rs · Run::handoff_main, hand_back, appendix |

A66–A72 in progress, pending later commits.

## Hooks and installation

* main.rs declares ln3_run. http.rs Node::start creates Seat.ln3. port_router
  merges ln3_run::routes. POST /lanes/send and /lanes/mail-tool accept the seat bearer on the
  agent inbox port only. In-process sends use the same projection without
  opening a second socket or reading any bearer.
* AgentConf optional keys added at the end in config.rs are lanes_notify_profile
  (default), lanes_hop_limit (6), lanes_tz (Asia/Taipei), lanes_handoff_fallback_ms
  (300000), lanes_handoff_reply_min (30), lanes_resume_max_age_ms (86400000),
  lanes_followup_chain_max (4). lanes_tz_label defaults to UTC+8. store.rs adds ln3_item_spool and ln3_item_receipt, keyed by agent, for the self Item writer.
* Install PCRE2 8-bit runtime (Linux libpcre2-8.so.0, macOS libpcre2-8)
  and system zoneinfo for the original lookbehind, backreference and time rules.
  This uses no Cargo.toml edits.

## Bindings for Sonn

1. On each seat replace Missing with an Arc implementing Links for that agent.
   Missing returns null for unavailable peers. local is synchronous, call is
   asynchronous. The argument arrays at each call site preserve argument order.
   Bind event, msg, events.request/result/note/add/set, ledger and saveState
   to the journal and ledger writers, thread, threadByKey, thread.create,
   thread.patch/advance, stopThread, laneById, rememberOutbound, notify_profile,
   router.notify, pushes, pushes.set, botmsgs.set to that agent's router state.
2. Bind n2's claims.callsInTurn, claims.reply, syncSteer.replyEvent,
   heldRefusal, mainSameMatterGate, ownerClaimWarning, byJoeyRun, assistantStart,
   chatWaiter, peerDisclosureCheck, promiseCheck.background, and the inbox
   writer's sendToAgent (returns text, msgId, callId, delivered), peerDeliveries.warning.
   Bind pushJoey to S34 (returns id, spooled, said), logos to observations.
   Connect message_written after a lane write. Connect meetMailAnswer to the
   decision ledger. Bind checkPeerSend and peerDeliveries.options to the shared disclosure and guard checks, messageTool.mail to the original-message index and quotaTextAllowed to fleet rules. Bind awaitingMail, mailReplyKey, outbound and routeEvent to routing, peerDelivery to the session cursor, and mailChecked to decision settlement.
3. From A48 call render_line and send_line or retain the heldLine on the same token.
   From A33 map both reply_agent and send_to_agent to reply_agent and the four mailbox tools to mailbox. From run
   settlement A73 flush_held exactly once.
4. Build with cargo build --release. Configure the agent's tg_port, inbox_port,
   owner_chat, member, credential_file and node onsen_base in node.toml. Start
   the merged binary with that path, dispatch a controlled lane through the
   router and inspect its tools/call result, ledger and delivery. There is no
   lane launcher on this branch in isolation.

For handovers bind events.handOver to S28, events.push/open to the journal,
claims.owns/hasScheduleReceipt/report to Item ownership and reporting, and
main.enqueue, main.deliveryNow, main.generationAndOffer, main.mainPhase,
main.handoffWakes and main.wallDelivery to the main delivery writer. Bind
wakeState and agentWakeRules to routing, and messages, itemSeq, journal.wake
and wakeTap to delivery evidence. Bind queue, focusText, topicName and
event.lastBtccCall to the agent's indexes. Run handovers inside as_wake.
A60 hands an optional Item creation to its caller in Frame.write. It must be
recorded by the A69 writer before returning to the lane.

In the lane tool dispatch, pass mailbox_card and decide_later to Run::card
and handoff_main to Run::handoff_main. Bind steering, ledger.actions, addHold
and noteBlocked to the matching journal and n2 run operations. A65 records
corrections through items.rs Agent::record_item, including their pending flag.
A69 will drain this queue.
