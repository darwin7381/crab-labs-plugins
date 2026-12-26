# n4 · Take-mode run lifecycle

All file names below are under `node/src/ln4_runs/`. One runtime and its mutable state belong to one agent. The production lane journal, launcher, renderer and claim spool are being ported on other branches. The functions here operate on their rows. No second snapshot database, new schema or main delivery gate is introduced.

## Sheet map and connections

- A73 → `receipt.rs` · `fingerprint`, `same_outcome`, `finish`. n3 calls after A72 has accepted a current-turn receipt, spooled any result, stored stepList and closed accounts. Pass the stripped summary, cleaned report, steps, notDone, blocked facts and original sender as Accepted. ReceiptIo connects n3's queuedCheck, endRun(dropped), withdrawCheck, chainEnded, submitStagedChecks and flushHeld, n2's noteBlocked and commitment deadline matcher and the promise journal. Default callbacks represent absent services.
- A74 → `stop.rs` · `hook`, `post`, `Live::check`, `decline_aid`. n1's command hook can continue to use the original sibling steering and Stop scripts. The Rust hook takes A30's deliver callback. n2 must register the live token and a StopSource on the agent's Seat.lane_stops when it registers the run, and remove it at cleanup. Supply the latest calls, primary and complete event set, class and ordered open event texts. Forward owed to the claim spool and stop_held to logos(lane.stop_held). Without registration the route refuses the bearer.
- `mod.rs` · Journal is the n1/p8/g1 writer interface. Map State and Lane to the shared snapshot, Item to the queue, save/snapshot to synchronous persistence barriers, event/note/open_text/open_obs to the event journal, ledger/audit/logos to the existing writers. Use the ordered lane, steering and followup views. Test fakes live in tests.rs only.

## Existing files

- src/main.rs declares ln4_runs.
- src/http.rs Seat and Node::start append a per-seat Stop registry. Node.seats is pub(crate) for the run bearer check. port_router mounts POST /lane-stop on the agent ports with a tg-only handler.

## Verification and rollout

Build in node with cargo build --release and run cargo test --release. Connect the above services in the merged agent's lane runtime outside the main actor. Start the merged binary with the agent's node.toml, workspace, tg_port, inbox_port and existing Onsen member configuration. Use a test lane with steering and an outstanding peer obligation. Check that Stop presents steering before the service aid or the one owed warning. Accept a followup receipt repeating the prior finding with a changed clock and check that staged work is cancelled before withdrawal and the separate promise is in the ledger.

## Worker and task tools

- A75 → `topics.rs` · Workers::open_lane for tickets or open_worker for main. Supply next worker number, owner chat, current turn's joeyWords, and Bridge::new(member, onsen_base, known bot name or empty). The per-agent bridge uses Member and commands::bot_name. Keep workers and bridge per agent. These async operations run off the agent actor.
- A76 → `topics.rs` · anchor, slug, plain_name. `unicode.rs` loads the host ICU (versioned libicuuc on Linux, libicucore on Darwin) for Extended_Pictographic, general categories and NFKC. Install ICU for full Unicode behavior. Without ICU only basic emoji stripping and alphanumeric classification apply. A10 supplies Journal::stamp for configured zones (default UTC+8).
- A77 → `tasks.rs` · fork. Supply main's registered session. n1 A21 consumes fork_from and n3 A65 owns the hand-back refusal.
- A78 → `tasks.rs` · fan_out, report_result and fanout_result. A79 → deliver_synthesis and synthesis_handover. A80 → curate_memory, curate_stop, curator_done and curator_end. Pass LANES_DIR and the agent transcript directory joined with memory to curate_memory.
- TaskIo connects n1 allocation (apply options and insert lane and thread), enqueue and route, n3 own_tag and hand_to_main, ledger open proposal rows and n2 terminate (SIGTERM the matching live run). Main tools call the above after registered-main authorization. Lane tools pass fanout or synthesis from the live run only.
- A81 → `topics.rs` · reserve, Finish::send and Finishing::spawn/drain. The lane runtime sends a reserved finish through its per-agent Finishing. FinishIo forwards to n3 pushJoey and the ledger writer. Drain on shutdown.

Check open_worker with a title containing emoji. Confirm a numeric Onsen thread, a greeting and a file under knowledge/lines. Close it and confirm the thread state changes and a silent line appears once. Check a fork's first resume source, a fan-out with out-of-order answers and one ordered synthesis carry, and curate_memory followed by curate_stop. The run/memory-writer marker must disappear.

## Closing and process exits

- A82 → `close.rs` · find_lane, Closing::command (authorized c4 /lanes close) and lane_close (main), timeout and record. Construct one Closing per agent. Have the lane worker consume the supplied channel and call timeout(lane,run) for each message. CloseIo supplies n1's last digest lines, releaseQueued and return sweep, n2's current run id, sync/release of closed steering and system steering, the event writer and Finishing::spawn.
- A83 → `exit.rs` · Attempt::finish, cleanup and total. n2 feeds the child exit or error to the same Attempt. Supply its A14/A26 cap values (Limits), HTTP port, observed tool calls, final per-call usage and optional result usage. ExitIo connects owner status, conditional running and queue removal, token/transport teardown, drain completion, A49 held send, A27 restart evidence, A31 steering and A38 file claims. Use the attempt identity when releasing handles. A spawn failure passes no pid.
- A84 → Process::reason and Attempt::classify. ExitIo supplies holdMet, blockedFacts and noteBlocked, mergedEvents, the schedule receipt lookup and n1 endRun. A85 → Attempt::partial, step_line, death_line, failed_handoff_text and wall_down. Connect A18 quotaTextAllowed, A12 moveToMailLane and the agent's own probe cancel, waiting count and pump. A returned Ended goes to A88. None means this callback has no further settlement.
- src/config.rs appends optional per-agent millisecond keys lanes_close_grace_ms (30000), lanes_retry_backoff_ms (5000), lanes_topic_sweep_ms (3000) and lanes_mailbox_read_ms (4000). No schema changes.

Close a running worker and check it receives the close instruction immediately, can still report, and the topic closes after its last line. Confirm a child exceeding grace receives SIGTERM only when its run ID still matches. Check lanes exit metrics, claim release, and that a local budget-cut mail job without a closing action moves only once.

## Terminal settlement

- A86 → `settle.rs` · release_schedule, task_owed, end_task, end_words. A87 → exit_rule. A88 → Settlement::run_ended. A89 → report sequence within run_ended, calls_ended and Main. Use Settlement::new(LANES_DIR, agent_conf).finish for each n2 child listener, which runs A83–89 in order and saves/pumps. For pre-start terminal outcomes supply an Ended directly to run_ended. Use the same A11 queue and run records throughout.
- SettleIo connects n1 queue_run, A22 keeperForLane, n3 handoff, r2 no_wake and p1/p2 claim and receiver APIs. Reads must see the effects of the preceding report. Receiver.report owns the current-version check, awaiting/duplicate rules, result-before-completion ordering and durable POST spool. Never issue a second report from the existing main actor. Call observer activation comes from the agent's Onsen recording and call-state gates. Return None for call_of_event without the observer. Connect calls_ended to CallFacts.ended in take mode, which only removes its later entry. MainCallbacks passes through offer_missed, unbound_outcome, item_write_settled and route_resume to main.
- To verify on a merged test agent, interrupt discovery without side effects twice. Expect one same-session reconnect and then reassignment with no intervening completion. Contrast an ordinary local job dying three times, with waits of 5 and 10 seconds. Check a scheduled run whose receipt preceded a cap has one result then completion, and an unanswered Stop-held alert is completed before exit handover eligibility is tested.

## Pending

A90–A95 are in progress.
