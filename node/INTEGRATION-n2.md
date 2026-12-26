# n2 · Lane attempts

All files below are in `src/ln2_runs/`. Run `cargo test --release ln2_runs` from node. Tests use disposable workspaces and synthetic processes. The crate uses the system PCRE2 8-bit library for the source patterns including lookarounds and backreferences (Linux libpcre2-8.so.0, elsewhere link pcre2-8).

## Sheets

- A25 → launch.rs start_run, supervise, argv, mcp_config and mod.rs bind, delivered
- A26 → stream.rs consume, settle, stderr, finish_stream and launch.rs supervise
- A27 → audit.rs restart, restart_ledger, interrupted_restart, remote and stream.rs consume

## Integration

- main.rs declares ln2_runs. No main actor changes. No new tables. AgentConf adds optional lanes_claude_bin, lanes_retry_backoff_ms, lanes_max_run_ms, lanes_thread_budget, lanes_main_stuck_ms, lanes_critical_deadline_ms, lanes_incident_window_s, lanes_budget_warn_frac, bash_default_timeout_ms, mcp_tool_timeout, lanes_main_same_matter_p, lanes_main_commit_p, lanes_main_commit_deadline_p, lanes_line_news_p and lanes_svc_allow. Reconcile duplicate keys with the launch and ledger writers at merge.
- Construct one Lanes per agent with the real Bridge (Unconnected returns null/unavailable). Give its Book the agent's workspace .lanes path, state, events and ordered queue from n1. Replace the whole owner when changing journals. Bridge.local is a non-reentrant local operation on this agent. Journal writes must be ordered and durable. Route saveState, runRec, threadFresh, pump, lanes.jsonl, ledger, eventNote and lane.* to n1 and the ledger/telemetry writers. Wire owns, in_session_at, bind and report to the take claim owner, checking version and updating the binding on rebind. Wire peerDelivery and readMail to the peer/mail owners.
- On a configured tg port after A23, call Lanes::start_run(event_id, acquired) from a lane task. Supply launchSettings (selected path or null) and prepareRun (A14–21, returning model, source, session argv, resume, system path, tools, turns, usd, agents, deny, env, prompt, transcriptDir, optional updated lane, boundary, cardUpdate and chat). Keep env out of telemetry. No start is possible with the stand-in. For a live check, send a test alert to this agent and verify the journal records leased then running, the child gets only the lane MCP server, and the Item report is in_session for that lane.
- On childExit schedule n4 A83 with Book.runs[lane], exit code and signal. n4 owns final reporting, removal of the live entry, transport, PID lock and private config, and restart recovery (use interrupted_restart). Do not call back into Book inside Bridge.local.

## Steering, hooks and status

- A28 → incident.rs note_incident and incident_merge
- A29 → steering.rs write_steer and take_steering, status.rs serve
- A30 → hook.rs deliver, render and entry
- A31 → steering.rs sync_steer, settle_steering, queue_steering and arm_steering
- A32 → status.rs check_stalls, running_lanes, identity, status, health and serve
- http.rs Seat and Node::start create one Lanes per seat. Node::seats is crate-visible. Node::end_streams calls stop. port_router merges routes and port_health adds the role fields. main.rs run handles --lane-steer-hook before reading node.toml. No main stream changes.
- In n1 A15 set the PostToolUse steering command to the absolute node binary followed by --lane-steer-hook. n4 A74 invokes the same command on Stop before Stop checks, returning any block immediately. Hook uses LANE_ID, LANES_DIR, LANES_HTTP_PORT and LANE_RUN_TOKEN in the child only. Retain run/steer/*.in.jsonl and *.out.jsonl. A92 passes the restored queue index to sync_steer before cut recovery. A83 takes settle_steering before removing the run and then calls queue_steering. A93 calls arm_stalls once and arm_steering after restore.
- Populate state.alert_senders from routing. Call incident_merge before selecting a fresh reflex and note_incident after selection. Use only for tg agent alerts. New personal rows go straight to main. Connect local incidentKey, laneBusy, noteAlert, recordInbound, eventObligations, eventSet, eventAdd, dispatch, lightEv, renderEvent, eventContext, memberOfTg, settleUnrun, onGateOpen, releaseLaneItem, handToMain and queueRun to n1, routing and ledger. Wire canReceive and async receiveForSession to the take owner (given and gone arrays of Item IDs, late outcome uses the current close request). Local currentGen, mainPhase, deliveryNow, laneSlots, summaryIds, archive and snapshot come from the main and journal owners. Feed refusedPids, mainHook, startup and journalFailed into state.
- Verify with two agent alerts for the same incident. At the next tool boundary the second enters extra once. On the authenticated tg port check GET /lanes/state, /lanes/turn and /lanes/status, POST /lanes/not-main, and /healthz. Run tokens apply only on the private lane routes.

## Lane MCP and read tools

- A33 → mcp.rs mcp, call, dispatch, cleanup_transport and schemas.rs tools
- A34 → read.rs watch. Pass the lane session as caller to the shared t2/t3 watch engine.
- A35 → read.rs message, local, full, display
- A36 → read.rs history and history_validate
- A37 → query.rs query, activity and filtered
- A38 → query.rs claim and release_claims, mcp.rs append_file
- A39 native guard is staged. A39–48 integration is in progress.
- The same http.rs route merge now includes /lane-mcp. In A83 invoke cleanup_transport before removing the run, and release_claims. For live testing initialize a mail and worker run from their generated MCP configs, verify that only mail lists mailbox tools, then claim the same workspace file on two active workers. A claim stays with its live holder until release.
- Connect async watch (args and caller) to the shared t2/t3 watchTool.call including the durable per-caller cursor, wait, peek and formatting logic. Connect readHistory to t1 with via tool and empty options. messageEvidence returns saved full bodies, pending rows, reverse history and newest-first ledger for the requested ID from t1/n1. mailTiming is n3 and sentRoute is the shared t1 lookup. Wire ledgerRows oldest first, scanEvents, digestLine, laneLabelOf, proposalWords and appendTool to the journal, digest and append writers. These are shared dependencies, so n2 adds no second cursor, inbox, append or ledger store. UTC+8 is the fleet zone.
- Route assistantStart and deliveryWarning locally. Async laneTool dispatches n3/n4 operations by normalized name and carries args, lane, run, event and optional before. Return a string for normal results or a single ImmutableReceiptError field for a receipt exception. Other exceptions are errors. Never serialize the run bearer in an operation.
