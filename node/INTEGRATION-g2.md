# g2 · area-lanes-ledger

All paths below are in src/lg2_ledger. The module declaration is in src/main.rs. No new tables or configuration yet. The other sheets are still in progress.

| Sheet | Entry |
| --- | --- |
| A24 | reminders.rs · use_receiver, settled, result_refused, resume_self_items, route_own_item |
| A25 | reminders.rs · delivery_mode_changed, due_tick, pushed |
| A26 | commitments.rs · WatchCache::read, redact |
| A27 | memory.rs · ledger_write, facts, publish_facts, stop_facts |
| A28 | repository.rs · Memory::ensure_index, hook, commit and settings.rs · user_env, write_settings |
| A29 | memory.rs · memory_decide and repository.rs · Memory::write |
| A30 | memory.rs · curate and settings.rs · memory_guard, curator_prompt |
| A31 | memory.rs · curator_done, curate_stop, curator_end |
| A32 | repository.rs · Memory::history |
| A33 | repository.rs · revert |
| A34 | topics.rs · Threads, note_topic_name, topic_line, remember_message |
| A35 | topics.rs · anchor, own_anchor, context, knowledge_rule and unicode.rs · slug |
| A36 | topics.rs · worker_request, worker_opened, worker_task, opened_reply, ticket, dispatch_ticket |
| A41 | topics.rs · finish_topic, finish_sweep, Threads::state, topic_finished |
| A44 | followup.rs · schedule, check_receipt, end_run_checks, followup_tick, fire |

## Wiring for Sonn

1. In the tg writer allocate one Runtime per agent. Construct Lanes with A8's mutable snapshot, the workspace and .lanes paths, the agent id, runtime, journal adapter and current Unix milliseconds for each call. Keep this on the lane writer, off the main actor. Use the original JSON keys. Refresh queue, running, main generation and phase, member_state and connector mode before calling. Increment journal on replacement. The test Lab demonstrates these bindings.
2. Replace Absent (empty reads and no writes) with a Services implementation. g1 provides get and scan for journal rows and references in creation order, note and set_ob through A18 (self null means clear), save through A8, ledger through A1, new_lane through A10 and handoff_preview through A6. log goes to Logos. Forward post requests by name to the corresponding writer. For A24 bind and unbind callbacks with the generation returned by use_receiver. Feed written, pending, rejectedSelfCreates, recordItemWrite and retryPromiseWrites from A22–23. Connect owns to the claim owner. Wire msg updates, enqueue_main, setMainItem, pumpMain, gateOpen and private notices to the main queue. Forward routing, dispatch and runExited to the routing and run writers. Pass ownTag to the router before recording routeRow.
3. On take activation call resume_self_items. On mode changes reset timers per delivery_mode_changed. Schedule both ticks every second after checking ends. Have A12 refresh handoffs and supply refresh_at. Spawn each due push to the owner chat via pushJoey and feed the receipt or held result back to pushed, including null on failure. Only call route_own_item for due self or own rows. Personal input stays on direct main delivery.
4. Give the watch writer a WatchCache per seat. Supply g1's A3 folded open commitments reader and registration each heartbeat. Include visible in work and use all dues for the verdict.
5. Register followup with A4. Take the actual run token, call check_receipt on current receipts before publishing a check and append its suffix. Call end_run_checks on run removal. Verify by staging a followup twice with identical results except the clock. Only the first self should be posted.
6. src/agent.rs spawn binds a per-seat memory_facts watch sender on Handle to Agent. Agent::stop_check calls memory::stop_facts. After restore and each change to proposals, curator or shown-proposal message state, call publish_facts with the matching Handle. Supply A6 proposal and shown-proposal reference scans in Services. Map syncSteer, recordPromise and lanes.jsonl to the run and journal owners. SIGTERM targets the matching child only. Route handToMain through A66.
7. On the lane writer's blocking thread build Memory from the transcript directory's memory subdirectory and agent name, ensure_index before launching, and write_settings under .lanes. Use the user settings object for env and guards. Invoke the memory hook from PostToolUse and final main Stop, forwarding successful main context only. Keep the marker run/memory-writer. For protected file tools call memory_guard before ordinary checks and report a denial through the lane blocked hook. A4 dispatches ledger_write and curator_done to the verified lane, and memory_decide, curate_memory, curate_stop, memory_history and memory_revert to main. Test with a proposal, accept it, inspect history and revert its short id. No decision should reopen.
8. Supply archive summaries through A9. On tg, attach topic_line metadata to existing main delivery and remember names and sender ids on observation. Keep one Threads per seat. For open_worker build worker_request from current main events. In a spawned task with an owner chat and creator call Threads::open, return its result to worker_opened on the writer, then worker_task. With no creation capability pass None. Refuse with topics::REFUSED if opening failed. Only then request p5 S36's link, passing it to opened_reply. For work orders use ticket first and dispatch_ticket with the existing or newly opened id. A14's guard must reread own_anchor. ICU supplies Unicode categories, pictographs and NFKC on Linux and macOS. Without system ICU the fallback covers common emoji and Rust alphanumerics without compatibility normalization.
9. Run finish_sweep once 3000 ms after boot. On finishTopic call Threads::state closed in the background using the Onsen number and then push the supplied silent text even after failure. Call topic_finished with the icon result and message id. The separate Telegram bridge owns drawing, client_thread binding and ✅ edits. Check that two closes of one worker produce one PUT. The loopback test uses Onsen 42 and Telegram 71.
