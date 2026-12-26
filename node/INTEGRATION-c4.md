# c4 command integration

## Implemented sheets

| area-commands | Location under src |
| --- | --- |
| A57 | cmd4_commands.rs, Live::dispatch, lanes_command, list, lane_row, slots, Commands::quota_used. cmd4_text.rs, Zone::stamp and JS formatting |
| A58 | cmd4_commands.rs, Live::switch and master_off_route |
| A59 | cmd4_commands.rs, Live::notify and notify_profile |
| A60 | cmd4_commands.rs, Live::hold, end_hold and peer_hold_route |
| A61 | cmd4_events.rs, Live::digest_line, activity_list, hold_lines, saved_handoff and sentence_cut. cmd4_unicode.rs supplies Unicode token classes |
| A62 | cmd4_close.rs, Live::find_lane, lane_by_id, restore_thread and close_command |
| A63 | cmd4_close.rs, Live::close_lane, sync_steering, release_queue, release_item, return_closed_items, return_one and Live::complete |
| A64 | cmd4_close.rs, Live::steer_close, close_record, end_curator, start_topic_sweep, fire_due, finish_topic and thread_closed |
| A65 | cmd4_renew.rs, Live::main_command, handover_brief, expected_sessions, expect, generation_changed, signal_due and for_generation |
| A66 | cmd4_picker.rs, detect, generic_options, generic_title, large_heading, Picker::surface, hash6 and callback |
| A67 | cmd4_screen.rs, Screen::watch, tick, rearm, inspect_main_menu, Pane::surface, pick_wait, MenuOwner and menu_owner_of |
| A68 | cmd4_actions.rs, Screen::ask, after_grace, open_picker, observe, retire and hot_panes |
| A69 | cmd4_drive.rs, Screen::apply and drive |

## Remaining sheets

None. All 13 command sheets are implemented. The cross-branch interfaces below still need the other writers' implementations for live service.

## Existing files, configuration and storage

- main.rs declares cmd4_commands. config.rs adds AgentConf.cmd4, a flattened Settings struct with serde defaults. No other existing files or hooks changed.
- The per-agent TOML keys are lanes_dir, lanes_agent, agent_inbox_self, agent_inbox_registry, genesis_logos_url, lanes_max, lanes_quota_file, lanes_quota_used, lanes_quota_max_age_min, lanes_quota_one_slot_at, lanes_quota_half_at, lanes_notify_profile, lanes_tz, lanes_tz_label, lanes_block_facts, lanes_close_grace_ms, lanes_topic_sweep_ms, startup_picker_poll_ms, startup_picker_fast_ms and onsen_picker_perm_grace_ms. Reuse the merged equivalents for any shared keys. There is no [cmd4] subsection.
- No schema additions. The shared writer persists master_off, notify_profile, holds, restored threads and lanes, bindings, steering, topic_close, topic_done, curator and pending_lane_returns in the existing lane state. The command object holds the last slot count, closing runs, deadlines and in-flight returns until restart. Closure reads run/steer/*.out.jsonl, appends run/steer/*.in.jsonl and can remove run/memory-writer under the lane root.

## Wiring for Sonn

1. Create one Commands::new(&agent_conf) in the TG lane writer after its state is ready. Use Live { commands, state, host } with mutable references to that object and the writer's state.json view, or Value::Null when unavailable. Keep the actor free of command I/O. Run this synchronous entry under the writer's existing operation admission and drain guard.
2. Supply cmd4_commands::Host from the lane store, history and run owners (r1, g1, n1). Absent returns empty data and performs no writes. Implement save, append (with timestamp, rotation and index), open_event, note, running_count, running, opener, archived, ordered keys from the packed view, gate_open, due_at, stopping and route_tap. Use the same Commands instance for slots and profile. Implement Router from r1/r2 for decide, enabled mail no-reply test, answer, recorded decision, inbound bookkeeping and to_main.
3. c1 routes recognized /lanes through Live::dispatch(&asked) from the authorized, claimed command worker and sends the returned Some(text) with the command's normal answer in the same topic. Map Err to the stopped lane operation. Do not use this hook on regular person traffic. r2 calls master_off_route before peer_hold_route at the respective routeInbound branches. A returned decision finishes that route. Use a single copy of each branch where area sheets overlap.
4. For a live check set the TG workspace and owner, use a registered peer and start the merged node. Ask the agent for /lanes, /lanes notify tiered, /lanes off, /lanes on, /lanes hold <peer> 0.5 and /lanes release <peer>. Check the profile, original off timestamp and waiting item against state.json and routing.jsonl. Restore the prior settings.
5. Connect Host::events to the event journal. Since uses the last change, LaneTail requests the final n records in scan order, and Promises, Pending, OpenProposals and Event use the corresponding projections. Connect archived_summary to archive.summary. Supply close::Runs via Host::runs (n1/n2/n4, r2, g2). Provide archive lookups, the queue, current job updates with run journal writes, peer and mail evidence, event settlement, requeue, exact child TERM, curator wake and lazy push_joey. Absent has no runs or receiver. Use the existing Member in Host::member and the take receiver in close::Receiver. The receiver owns claim checks, binding, receive on the current detail row, and report acceptance counts.
6. Send Host::background futures to the shared drain tracker and post the returned close::Update to Live::complete on the original writer. Call start_topic_sweep at startup and return_closed_items on queue sweeps. Include Commands::wait_due() in the writer's Tokio select loop and call Live::fire_due when it completes. This arms the earliest deadline, including a single shared return retry. n4 calls close_record(id, {runId, evId, tools, lastText, lastResults, signal}) at run exit after the final line. g2 can use close_lane with Via::Main for lane_close. Install only one release, topic and closure path.
7. With owner_chat and a test worker topic configured, issue /lanes close 工作線 #2 for an idle test worker numbered 2. Check the unbound ticket, last three event lines in the ledger, closed thread and silent ending. Close a running disposable worker by its WO number. Check the close instruction, grace deadline, final ledger record and topic ending order.
8. Also send /main through Live::dispatch. Connect Host::main to the registered TG main through renew::Main (r3, g4 and main registration owner). Absent has no session. Supply the registered session and PID, targeted carry enqueue, obligation update, mark_end, refusal removal, mapped MCP ids and tools_changed. Use for_generation before offering a carry. Registration reads expected_sessions, calls expect when writing main-expected, and calls generation_changed on generation transitions. Persist main_gen and renew through the same lane writer. The deadline loop in step 6 also handles TERM and KILL. Never offer the carry on the old stream.
9. On a disposable keeper-managed agent issue /main RENEW to check usage and /main renew to request the change. Check run/renew for the replacement UUID and its trailing LF, the first carry on the new main, removal of the marker and the tools/list_changed notifications. The old main is signaled after 500 ms and probed again at 15 seconds. The test suite substitutes a fake process.
10. Share picker::detect with c3's A30 detector. picker::callback is the local zero-based spick string. Use one-based ids for Actions.
11. Create one screen::Screen::new(conf, host) per control-enabled TG agent. Implement screen::ScreenHost with the common reader's fresh visible captures (s1/c3), duty officer handles and rearm (s3), current main generation and the A30 connector dismissLimit operation. Absent has no captures, owner, officer, driver or Actions. Spawn Screen::watch with the user's home as the argument and retain its task through TG shutdown. Cancel and await it on shutdown. The task maintains ~/.claude/lanes/menu-owner/<sanitized tmux>.json. Start only one heartbeat and observer across the overlapping screen, lane and wall sheets. The wall owner calls inspect_main_menu and uses the result for its existing notice.
12. Supply screen::actions::Actions from c1/s2. open returns a stable handle key immediately and id resolves its current Onsen id. Map pending_or_open, cancellation, take-mode applied and waiting status to the shared services. Supply permission snapshots including whether each server is known non-main, pending removal, the mark_gone transition and save_perm_open for the existing permission writer. Connector copies are empty. In c1 A17 after waitForCreation, adopt and permission lookup, call Screen::apply(action_id, adopted_handle, option_id). Some(true) completes the claim, Some(false) means not_applied and None falls through to keyboards. There is no additional applied POST.
13. To check the fallback on an agent whose officer does not handle the pane, open a numbered /model menu there. Verify one Onsen Action, select a different option and check the verified cursor and Enter. Open a fresh menu and dismiss on the pane, then check cancellation after two readable absences. A Yes/No prompt carried by the permission relay must have just the permission Action.

## Verification

The cmd4 tests in cmd4_tests.rs, cmd4_screen_tests.rs, cmd4_events.rs and cmd4_picker.rs use temporary roots, a loopback Onsen with the existing Member reader, fake clocks, a scripted pane, claim and run adapters and fake process signals. No test opens a real agent workspace or sends keys to a real session.

Release build succeeded. All 58 release tests passed, including 32 for c4. They check separate member settings and slot histories as well as restart recovery and matching claim versions. The existing deprecation warning in watch.rs remains.

The 33-agent, 150-watch, 20 hooks/s, 15-second benchmark ran once on a release binary copy in a fresh temporary directory. The benchmark ran in its own process session with cleanup scoped to that session. All 150 watches survived handover and were adopted on restart. All 111 injected messages arrived exactly once.
