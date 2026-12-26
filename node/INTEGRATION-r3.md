# r3 · take-mode main routing

All paths below are under `node/src/lr3_/`. Each entry point takes one agent's data. The seat owns live state. Do not share journal snapshots across agents. This branch links the system SHA256 function (libcrypto on Linux, CommonCrypto on macOS) and PCRE2-8 (Linux soname libpcre2-8.so.0, macOS libpcre2-8).

## A45–A47

- A45 → context.rs `focus`, `boundary`, `launch_cards`, `long_card`, `tool_what`, `newest`. n1/n2 should call launch_cards on every launch with the agent's lanes directory and r1 state, after the recent chat block and before the previous summary. Save the updated boundary metadata and boundary_told with A3.
- A46 → context.rs `mail_route`, `mail_waiting`, `waiting`, `view`, `mailbox`. The paired inbox endpoint and in-process reads share the same Member-backed request.
- A47 → context.rs `accepted`, `MainContext::hook`, `Versions::observe`, `rules`, words.rs. Install a per-seat context::Extras with Seat.lanes.extras.set(Arc::new(adapter)). Connect main_event to the o-series hook observer, watch_names to the t-series watch desk, and restart_note to the t-series matching live process/session shell restart notice. NotInstalled has no observer, names or notice. Versions compares with the 1.59.71 hook contract. Use p7's nonmain reasons with `not_main`. No open-work scan runs in take mode.

### Existing files

- main.rs declares lr3_. http.rs adds Seat.lanes and initializes it in Node::start. port_router adds POST /lanes/mail-waiting. hook and main_event call MainContext::hook, translating successful additionalContext to the respective wire shapes.
- agent.rs adds HookEvent.hook_version and the internal lr3_rules ticket. Agent::on_hook calls accepted at the existing main-only boundary. Only the SQLite mark runs on the actor. Network enrichment runs on the HTTP task after the actor replies.
- onsen.rs exposes Member.credential, Member.net and Net.http within the crate to retain the inbox user agent on GET /mail/list. store.rs creates lr3_rules(agent, rules_shown). Retire this standalone mark when r1 supplies main.rules_shown in the same registration transaction.
- config.rs appends optional lanes_mailbox_read_ms (4000), lanes_countdown (nestor), lanes_defer_max_wait_s (2700). Share these with A19 and the deadline provider when merging.

### Verify

Build and test in node with `cargo build --release && cargo test --release`. Start the merged node with `target/release/onsen-node /path/to/node.toml` on an isolated machine. Use a configured agent with its normal workspace, Onsen Member and authenticated TG/inbox pair. Send SessionStart with source resume on /lanes/main-event for the expected main PID and session, then two UserPromptSubmit events with distinct prompts. Only the first gets the rules, mailbox and watch text. A matching shell restart note comes last. SessionStart clear skips the mailbox. Send PreCompact and SessionStart compact to see the block again. Edit .lanes/boundary.md and resume a lane to see the updated precedents.

## A48–A50

- A48 → digest.rs `View::line`, `words`, `clause`, `handoff`, `preview` and `statuses`. Pass r1's lane summaries, including archived lane labels.
- A49 → digest.rs `View::digest`, `standing`, `memory_facts`, `render`. Supply r1 journal rows in n order, including in-flight digests, active generation and A18 wake counts, plus r2's hold lines. Persist A3 boundary_told and send Digest.route and Digest.log to r1 routing and lane.digest observers. Use Digest.fields unchanged for the message journal.
- A50 → ledger.rs `query`, `indexed`, `activity`, `brief`. g4 and run tool handlers should call query with the agent's A4/A5 synchronized ledger in record order. indexed validates the segment and range from A5. The fleet clock uses Asia/Taipei (UTC+8). No new hooks, config or tables in this group.

Verify with an open peer duty, a Joey decision and a proposal. Deliver program work twice within one prompt. Check the first digest for all three, the second for new versions only. Compare ledger_query() with ledger_query(kind="action") and ledger_query(handoff=the exact handoff ID).

## A51–A54

- A51 → cards.rs Tracker::rebuild/observe/drain/wall_cut. Have r1 rebuild on startup and observe every journal write. Apply Changes.notes via events.note, settlements via events.set and ledger, and send logs to lanes.jsonl and the matching lane.card_told or lane.card_untold observer. Invoke wall_cut with p7's affected digests before processing new delivery.
- A52 → mentions.rs item_text, block, Mentions::fetch/read/health, fetch, attach, finish_first, delivered. Connect item_text at A6. Pass the actual paired flag, current generation, countdown and delivery eligibility. Commit the attach delta via A20, invoke delivered only after commit. config.rs adds lanes_mention_cards (comma list or "*") and lanes_mention_timeout_ms (2000). Each seat owns the counters and re-reads settings on configuration reload.
- A53 → delivery.rs Snapshot::candidates/group, offer_next, offered, failure, Streams::offer and offer_route. agent.rs appends lr3_streams to Agent and Handle at spawn. Agent::on registers a weak channel on StreamPeer and removes it on open, close or end. http.rs port_router adds authenticated inbox POST /lanes/offer with pid and notif.
- A54 → delivery.rs Snapshot::pullable/restrict/delivered, pull and is_info. Run only after S9 proof. Commit.ids excludes the digest on pulls.

### Program delivery integration

Implement delivery::Port in the merged r1/p7/p8 journal and serialized take pump. Unavailable has no generation, grants or transport. Snapshot needs A19/A20 owed and countdown sets, computed idle delay, S14 wall decisions, active version, private target set, in-flight set and member/handback status. checked and receive are S9/S20, render is S10/S12 (carry the resume once), offer can use Handle.lr3_streams.offer. Bridge prefetch, attach and mentions to A52 above. commit must run S40 writePull or offer transitions, claim/peer bindings, Snapshot::delivered and post-commit woke/bound callbacks. Keep agent.rs push_persons independent. No unmerged journal work is sent through the actor's older local-item pump.

Enable lanes_mention_cards for the agent. With an unread mention, queue batched program work and an eligible lead. Deny the lead once and check that the younger items stay untaken. After release check one notification with the lead did first, the younger items next and a single digest last. Check one post read per displayed numeric ID. Repeat with a routine handoff while busy and verify binding at Stop.

## A55–A57

- A55 → service.rs Service::start, fail, clocks, changed, observe_claims and Main::transcript, idle, tick. Use Startup for the ordered r1/r2, p8 journal and n-series run initialization steps. Startup.projections returns the pending projection future, if any. On a ready TG owner start clocks with the shutdown receiver, register the owner ID on the writer error callback, and stop on writer drain. Clock is p7/p8's status, resume, restart, report and pump interface. MainTick starts tick off the actor. CheckTranscript runs transcript with s-series status. No local batch or undelivered sweep runs. NotInstalled has no journal.
- A56 → service.rs Main::current/latest/phase/session/pid/delivery_now/sync_resume, counts, queued, refresh_joey, supplement. Supply the S16 verdict and member to delivery_now. resume_in_flight and cut_turn.at are millisecond timestamps. Supply Transitions from p7/p8 for cut fields, resume sync, finish, cut and settle. Publish counts through Seat.lanes.service.publish(id, counts) when r1 journal state or the screen status changes. Until started, health adds no synthesized lane counts. http.rs health and port_health call supplement, including TG mention stats when a Member is present. Configuration adds lanes_main_idle_confirm_ms (4000), lanes_main_stuck_ms (600000), lanes_topic_sweep_ms (3000).
- A57 → menu.rs Owner::publish, owner, owned, next_probe, usage_changed, detect, pick and Driver::inspect. On Startup MenuOwner spawn publish only for a named TG tmux with picker, using the real home and shutdown signal. One Driver per agent. PickerIo needs c3's verified main, pane and guarded keys plus duty-officer or picker rearm and ledger observers. NotInstalled cannot send any keys. On the main wall probe call inspect(true).

Verify by taking a projection rebuild through readiness and comparing /healthz on the two authenticated ports. Start a lane, observe the count, then stop the main and confirm the previous session and hook disappear. Verify the menu-owner file for the configured pane and use an isolated fake connector for the limit dialog tests.

## A58–A62

All five use tasks.rs Tasks with r1's scoped state and Router. The NotInstalled implementation declines allocation, has no live PID and no queue. Wire save/log/route/own_tag to A3/A5/A14 and ledger, note, handoff to the ledger, events and A23–24 owners. Use A29 allocation and enqueue. No new existing-file hooks or configuration.

- A58 → renew, expected, registered, changed, schedule_signals. c4 calls renew after c1 claims the authorized command, with the username or ID and ledger::brief using the focus file and journal. Pass owe_main to A20 with the new SID target. Pass Router::signals to schedule_signals only with the identified live main PID. Use expected/registered on p7 session validation and changed on generation changes with clear_refusal and tools_changed.
- A59 → open_worker. Supply only current turn events, topic_names from S, and the g-series topic/anchor creator and topic link resolver via worker/link. An allocation failure leaves the queue untouched.
- A60 → fork. Use Main::session for the source. n-series starts the separate session.
- A61 → fan_out, report, result, deliver, synthesis, end. Call end from the terminal task exit and close paths even when a run never started. A24 receives an ordered wake with the complete carry.
- A62 → curate, curator_done, curate_stop, curator_end, end. Pass the transcript directory's memory subdirectory and latest proposal rows. terminate_run must signal the running child with SIGTERM, if present.

Verify on an isolated agent by opening one topic and fork, then three fan_out parts returned in reverse order. Only one synthesis should arrive. Grant/revoke a curator and inspect .lanes/run/memory-writer. For an authorized renewal verify .lanes/run/renew names the target and only that session receives the brief before the marker is removed.

## A63–A65

- A63 → recent.rs Current::doing, turn_now, line, context, quota_allowed and quota_setting. n1/n2 pass the current generation, latest tool, reply, focus and work rows with the s-series status and r1 run order. Feed the shared fleet setting reader into quota_allowed if there is no per-agent value.
- A64 → recent.rs fetch, block, take, for_run and launch. Wire History::query to the t-series chat_history formatter with role hook and inbound key collection. NotInstalled has no history. r2 should cache fetch for A30, n1/n2 consume take on entry, call launch before the previous summary and save the lane's seen tails. Pass (session ID, fork, resume).
- A65 → matter.rs note_mail, Gate::check, Jev::from, jev_log. n2/n3 need one Gate per run, note_mail on mail list and open responses, and check on proposed actions with Current::turn_now. Provide Audit for an authenticated Jev POST builder and the A5 log, ledger and observer. Direct Audit::jev to jev_log with the lanes directory, optional relocated log directory and simulated clock. NotInstalled has no Jev credentials and fails open. The gate never reads a key file. Pass token holds to A24.
- config.rs adds lanes_main_doing_newest_min (10), quota_text_agents, lanes_main_chat_timeout_ms (3000), lanes_main_same_matter_p (0.5), lanes_triage_timeout_ms (8000), typesafe_base_url and typesafe_default_model. No new hooks or tables in this group.

Verify with a mail lane on 週報 during a main turn on 週報. Resume the same lane after no new conversation messages to see one unchanged-history line. Check that checking and replying to the same mail produce one Jev request and that handoff_main remains usable.

## A66

- calls.rs call_ref_of, call_of_event, call_id, call_answered and routed. Store the optional call_ref_of value as event.call in p8 S28. Give r2 A43 the folded event and full resolved lane ID for routed. Implement Records using r1's event, msg and btcc reference indexes in the same journal. Only notices and interim answers may use call_answered. Use Take as the calls::Observer for this agent, or pass the o-series Call observer. Take counts ledger routes and receipt returns over. There is no take-mode state emission or deferred completion.
- http.rs port_router adds TG POST /lanes/call-answered through Node::seat. calls.rs route uses Seat.lanes.calls.held. Install p10's S33 Held per seat with held.set(Arc::new(adapter)), supplying main_call_reply and resolve_main_call. The t-series call tool calls Take::inbox_call_reply with the two actual switches and passes the resolved quote, Call and result to S33. NotInstalled has neither journal records nor a held Call. No new config or tables.

To verify, bind a peer Call 424 to the current main prompt for chiron and message 12601. POST JSON `{"to":"chiron","reply_to":"12601"}` to /lanes/call-answered with the normal local TG authorization. Check the returned Call and reserved key. Use a new turn with two held Calls for chiron, omit reply_to and check HTTP 409 with both IDs. A quote outside the held set can only name its original message.

## Release checks

The release build succeeded. All 62 release tests passed, including 36 under lr3_. One existing deprecation warning remains at watch.rs:262. Tests used a temporary home, an in-memory store and loopback fixtures. No live connectors or tmux sessions were used.

The requested bench/bench.py run used a copy of the release binary under mktemp with 33 agents, 150 watches, 20 hooks per second and 15 seconds. All 112 injected messages arrived exactly once and finished. All 150 watches survived the handover and were adopted after the kill. The benchmark ran in its own process session with pgrep and pkill restricted to that session.

## Remaining

None of A45–A66. The adjacent writers’ adapters and live checks above remain for integration.
