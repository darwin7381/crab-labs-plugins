# w/r1 • lanes routing A1–A22

All module paths below are relative to `src/lr1_routing/`. Only new modules are rustfmt targets. This branch leaves the live receiver and boot lifecycle to the writers named below. The local tests use a temporary database, a fake main adapter and loopback HTTP.

## Completed sheets

- A1 → `journal.rs` Journal::{attach,attach_at,load,ready,rebuild_batch,get,scan,commit,write,child_runs,snapshot}, `schema.rs`, `projections.rs` and `history.rs` finish_import, block, evidence. `peer_history.rs` supplies database_path, journal_path and Journal::peer_turn for the read-only historical view. The leased TG database is `<tg_state_dir>/lanes/state.db`, normalizing state.jsonl to state.db. The lanes database and archives remain compatible with other programs under the workspace. Each agent owns a distinct handle. Writer creation and recovery belong to p8.
- A2 → `reminders.rs` Journal::{flush_quarantine,flush_items,retry_writes,restore_rejected}. Pending writes commit with their event. Run quarantine at boot even without a client. Run retries before reconciliation and on the take due sweep.

- A3 → `state.rs` State::{load,peek,edit,put,delete,save}. Mutable access uses edit. Unchanged packed rows are read by peek.
- A4 → `archive.rs` archive_old, lane, thread, summaries, start_clocks and `history.rs` expire, history. Added the original lane, thread and cursor offset tables to the same workspace database.
- A5 → `audit.rs` append, ledger, route_row, files, snapshot, status_chunks, state and status.

- A6 → `mesh.rs` arrival, item_ref and Mesh::{deliver,event,bridge,thread_for_reply}, paired POST handlers and post/log_peer_arrival.
- A7 → `rules.rs` Cache::get and Router::parse with the comparator in `fleet.rs`.
- A8 → `rules.rs` source_kind, Router::item, item_refs and State::roster.
- A9 → `rules.rs` Router::{decide,batch}, tag and the existing wake::decide. Marked A9 fixes in `wake.rs` trim names, ignore empty gate/person target/map/tell and parse explicit batch deadlines.
- A10 → `timing.rs` Timing::{read_time,prepare}, parse and date. The prose grammar in `pattern.rs` links system PCRE2-8. Time conversion reads TZif data without changing process TZ.

- A11 → `keys.rs` State::{resolve,by_key,thread_link,tkey_owner,conv_owner,note_inbound}.
- A12 → `replies.rs` remember_outbound, route_inbound, route_opened, confirm_read, public, item_event_id. Per-key guard spans the delivery and removes itself on completion or cancellation.
- A13 → `decision.rs` status_of, member, running_lanes, wake_state, decide_for, own_tag.
- A14 → `decision.rs` action, trigger, effective, ev_class, notify.

- A15 → `titles.rs` title, topic_id, MemberNames, note_topic, refresh_dm, retitle, sent_mail_thread.
- A16 → `binding.rs` before_action, after_action, bind_thread, trigger_of_item, release_schedule.
- A17 → `sync.rs` install, reconcile, thread_events, sync_threads, conflict, refused and post_run. State snapshots preserve thread insertion order.

- A18 → `attention.rs` plan, run_events, lane_handoff, handoff_due, Wakes, handoff_wakes, wait_for_stop, same_matter.
- A19 → `countdown.rs` parse, redact, job, limit, interrupts, arm_countdown, countdown_call, end_countdown.
- A20 → `main_queue.rs` start_queue, enqueue, queued_for_offer, item_owed, status_changed, queue_counts.

- A21 → `to_main.rs` to_main, main_shortcut, direct and hop_warning. Summary stamps use timing::stamp.
- A22 → `to_main.rs` prior_handoff, route_main_item and to_main_form.

## Remaining sheets

None in A1–A22. Cross-branch adapters and live checks are listed below.

## Hooks and storage

- `main.rs` declares lr1_routing. No actor changes.
- No node.db additions. The existing lanes schema is in schema.rs (meta, state_identity, migration, sessions, resumes, transitions, evidence_gaps, message_refs, archive_files, blocks, block_keys, rows, archived, handoff_wakes, waiting_events, tagged, matters, shown, news). Writer additions are pending_items, quarantined_items and archive_evidence. Expiration uses system zlib and SHA-256 from libcrypto on Linux or CommonCrypto on macOS.

## Integration for Sonn

1. p8 supplies the checked writer connection and lease through S35–42. Create fresh lanes databases with schema::SCHEMA. Use peer_history::journal_path(&conf) and Journal::attach_at(db, false, Some(&lanes_dir)) once per TG agent in r3 A55. Pass the workspace lanes directory for old index retirement. Wait for ready with the original owner check before starting services, then drop the journal and lease on shutdown. For a peer claim pass the p8 read-only opener to Journal::peer_turn(file, at, reference, open). Use Journal::commit for atomic batches. Connect p8's failure latch and pull publication to this writer.
2. Adapt the take Item client to reminders::Items. The default receipt lookups return absent and settle is inert until connected to r2. Connect the local alert sink and call the above methods on the lane worker. Verify with cargo test --release lr1_routing using disposable state.

3. `http.rs` Seat and Node::start allocate a separate empty lr1 slot. port_router calls audit::state and audit::status for the two TG endpoints. After A55 obtains the writer, install State::load(agent_conf, journal) in seat.lr1 and run rotate_on_boot and archive::start_clocks(&seat.lr1, state.instance.clone()). Drop the old state on replacement. Populate State.main, running, queue, wall_active and person_target from the registered main, lane queue and wall. Wire Taps.sync to the lanes history index, journal.observe and Taps.main_event/calls/route to the Onsen observers and roster to the agent registry. Unattached callbacks are absent. With the existing bearer, GET /lanes/state and /lanes/status on the TG port. Until installation both return the retryable 503.
4. The additional AgentConf keys are lanes_agent, lanes_dir, lanes_archive_days, lanes_state_retention_days, lanes_journal_max_bytes, genesis_logos_url, lanes_router, lanes_wake_decide, lanes_tz, onsen_stuck_s, lanes_max, lanes_notify_profile, lanes_handoff_fallback_ms, lanes_handoff_reply_min, lanes_countdown, lanes_defer_max_wait_s and lanes_hop_limit. Deduplicate any identical keys with the other branches at merge.

5. `http.rs` Seat.lr1_peers and its initializer hold the Paired callbacks. port_router adds POST /lanes/route (TG) and /lanes/inbound-log (inbox). Install the r2 route dispatcher, A21 main fallback and authenticated inbound log callback before accepting work. Absent handlers return 503. Supply the existing authenticated clients to mesh::post and log_peer_arrival. No new credential readers. Linux uses libpcre2-8.so.0 and macOS needs libpcre2-8 on the linker search path.
6. Feed program rows from p1/p2 through mesh::arrival with one Mesh per role. Ingress supplies the other writers’ author resolution, cut/update/repeat, original cache, identity and deduplication checks, inbound log, route/direct and broadcast. Defaults have no records or handlers. Dispatch Own to A44, Resume to c2, Control to c1 and Message to the existing renderer. The direct person path never waits for any of these helpers. Set lanes_wake_decide to `*` or the agent name and use the agent's router.json. Verify an explicit wake_rules entry wins and missing router.json routes to main.

7. Use replies::route_inbound around the r2 resolved dispatcher. Supply p8 S29 shortAcknowledgement and pass only public(d) across the paired HTTP boundary. Supply the same function to route_opened and connect confirm_read to the mailbox client. Use note_inbound once the destination has been admitted. Implement decision::Inputs::status using the current status view (State::status applies onsen_stuck_s), can_probe with the process-local wall refusal check and incident with r2's eligible incident. The () implementation returns no status or incident. A wall annotation is observational. Test with two simultaneous replies to one outstanding call and an unrelated third call.

8. At boot supply titles::MemberNames::connect with the Member, slot and instance. Call retitle("start", now) and save changes. r2 surrounds dispatch with before_action and after_action. Lanes call release_schedule for a finished run and sent_mail_thread on new outbound mail. When TG, recording and keys are on, spawn sync::install with p1's S19–20 Spool implementation. () supplies no spool. Give contiguous t records to post_run and advance by the returned count only on success. Verify startup with an Onsen thread absent locally and a local one owned by another lane on Onsen. Inspect thread_handshake and the correction in /threads/events.

9. `tools.rs` list calls countdown::offer on TG or combined MCP. `mcp.rs` handle passes countdown requests to countdown::handle. r3 A55 calls State::start_queue on the installed TG slot once per boot after readiness in a Tokio context. MainHooks::is_main needs the p7 S1 MCP sid to PID map. Match only the current main PID. MainHooks::pump signals r3 A53–54 without waiting. Connect member, call_id, private_text, resume_owed and queue_details to the status, Call, S7 private notice, S12 resume and shared Onsen queue detail providers. Supply p8 event open/set/add, record_inbound, main_obs and handed obligations, and r2 hand_to_main. Uninstalled hooks provide no services. No inbox main queue. Set lanes_countdown to the member or `*` (default nestor). Start a countdown in the registered main, send mail then a no_reply Call, and check that the Call arrives and the mail waits until the timer. Check the status job with countdown::job.
10. The lane tools pass the live run token, lane and mutable work item to lane_handoff with the n/r2 steering callback. Keep the returned attention on the obligation, use handoff_due for the due sweep and promise_min for the A26 answer period, and add actual wakes to delivery.wake_times. r3 chooses one queued_for_offer lead and compatible riders, records handoff_wakes and requeues with back_reason. Call status_changed on every relevant member transition. No pump label bypasses the person check.

11. Wire r2 A43 to main_shortcut before the usual routing branch. A returned decision is final. Otherwise use to_main for an admitted main verdict and direct on throws. Bridge MainHooks::set Duty::Waiting to open main obligations with handoff and no item. For Duty::Id clear an item with null in the patch. Supply main_obs and handed from p8, hand_to_main from r2 with the supplied wake context. Use to_main_form for the TG page path from p1. For people keep p7 S13 and p6 S1 first and independent at 2,500 ms, including under the wall unless locally refused. Mirror the person delivery into the journal and reconcile by event/Item so the pump cannot issue a second push. Test a mention, a verified cancellation and a pair of cut mail returns after restart. Inspect the queued notices, original note and attention on each matching event.

## Verification

- Release build succeeded. All 57 release tests passed, including 31 under lr1_routing. The existing AsyncFd deprecation warning in watch.rs remains.
- Ran `bench/bench.py <copy> 33 150 20 15` once with a disposable HOME, the copied binary and process cleanup scoped to the new session. All 103 injected messages reached their agent exactly once and all 150 watches were adopted after SIGKILL. The cleanup wrapper verified that no processes remained in the test session.
- Production traffic and the other branches' adapters have not been exercised here.
