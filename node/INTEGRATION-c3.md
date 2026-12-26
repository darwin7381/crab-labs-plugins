# c3 main controls

All paths below start at `node/src/ctl_main/`. Each instance belongs to one agent and one fixed tmux. Keep its tasks independent of person delivery.

| Sheet | Implementation |
|---|---|
| A25 | model.rs, valid_model, selection, receipt, Selection::matches |
| A26 | pane.rs, Binding::look, Tmux::snap/send, Reader::look/fresh |
| A27 | screen.rs, regions, facts, options, input_typed |
| A28 | screen.rs, classify, dialog_screen |
| A29 | binding.rs, registered, Controls::pane/first, Capture::read |
| A30 | binding.rs, choose, stop_limit, dismiss_limit, rearm and pane.rs, Reader::main_menu |
| A31 | lines.rs, Mark::read, back, Cursor::appended |
| A32 | transcript.rs, desired, remember, apply, begin and finish |
| A33 | transcript.rs, newest, scan and read |
| A34 | observe.rs, answer, launched, started, observed, poll and start_poll |
| A35 | scope.rs, ModelScope::capture/restore and home_model |
| A36 | picker.rs, status, model_menu, Status::lines/menu |
| A37 | picker.rs, switch, current_model |
| A38 | picker.rs, transcript_dir, session_effort, settings_effort, effort_menu and job.rs, Controller::run argument check |
| A39 | scope.rs, EffortSnapshot::read/fields/restore, effort_note and document.rs, Json::set |
| A40 | proof.rs, Queue::new/check, request_since |
| A41 | proof.rs, fresh, output, acceptable |
| A42 | execute.rs, Attempt::execute, Input::offer |
| A43 | execute.rs, Attempt::submit, Command::may_type |
| A44 | execute.rs, Submission::verify/proof and binding.rs, clear_applied |
| A45 | execute.rs, Submission::verify, proof.rs, Queue::check and request_since |
| A46 | execute.rs, Command::correct, Input::drop, Attempt::execute |
| A47 | command.rs, Controller::command, cleared_since, again, retry, reason |
| A48 | command.rs, Controller::switch_model with transcript.rs, begin and finish |
| A49 | job.rs, Controller::run, Job::bound, notice, before, finish, Slot::drop |

All 25 assigned sheets are implemented. No sheets are outstanding. The following cross-branch connections are required for live operation.

## Startup and storage

- `src/main.rs` declares `ctl_main` and calls `ctl_main::origin()` in main for the process receipt watermark.
- `src/http.rs` appends `Seat.control`. In `Node::start` the seat calls `Controller::start` for each connector member with a workspace. This constructs the A29 binding and starts the passive A34 poll. The timer holds a weak reference and skips overlapping reads. The unmerged branch retains Seat.control for c1 dispatch, so the compiler reports the unused field.
- `src/config.rs` adds optional AgentConf keys `channel_bot_projects_dir`, `channel_bot_control_wait_ms` (positive milliseconds override 600000), `channel_bot_model_choices`, `channel_bot_model_scope` (only global opts out of restoration) and `claude_config_dir`. Merge duplicate keys from c1/c2 once. Existing workspace, tmux and tg_state_dir apply.
- `src/store.rs` creates `ctl_model(agent TEXT PRIMARY KEY, seen TEXT NOT NULL)` for the observed process and model. It replaces internal model-observed.json storage. A37 still reads the legacy last-model-switch.json. External .cc-agent.json and settings.json retain their paths and format.
- No agent.rs hooks. Never await a control inside the actor. The controller belongs to one agent and one fixed tmux. Share its Arc across command, member and picker paths. Ordinary conversation delivery bypasses it.

## Wiring for Sonn

1. In `Node::start` replace `Arc::new(crate::ctl_main::Unconnected)` with the per-agent adapter implementing `binding::Registry` and `Services`. The defaults give no registration, no CLI or child evidence, and a write error. `binding::Io` is internal to c3. `Live` implements it with the guarded tmux binding and real clock.
   - `registration()` returns the lanes generation, expected session and ready live peer PIDs. `lookup(expected, peers, hook)` uses p2's shared registry arbitration from port-server-onsen S32–S34, preserving Absent vs Unidentified. The null expected and hook case is used to verify clear. The generation comes from the lanes registration path in port-lanes S3/S5.
   - `Services::replace` receives ordered pretty JSON including final LF. Use p10's port-control-docs S37 writer with symlink resolution, original mode and exact comparison when previous is Some. Return false on compare conflict. Keep the supplied key order. The fixture writer is test-only.
   - Connect `current_cli` and `tail` to c2 A19, including parseable final rows without LF. `children(dir, sid, own)` returns open child IDs and optional last_write_at from the background reader, using the separate reader for other directories.
2. In c1 A4 after authorization, model freshness checks and take, use `seat.control.as_ref()`. For bare /model or /effort await `model_menu()` or `effort_menu()` and send Menu.text with Menu.keyboard in one A16 reply. Pass typed model and alphabetic effort commands, the mapped /codexgate command, /clear and the shared bare commands to `controller.run(command, hooks).await`. Route c1 A18 presses and c2 member clears through that same Arc. Keep /input, signal, restart, kill and inline resume outside this queue.
3. Implement `job::Hooks` for the captured chat, source, claim and member. The only required method is `reply`. Missing optional callbacks give no action, no member, no clear marker and an unavailable restart. The reply adapter uses c1 A7/A16 with the original sender, topic and turn. Return `Error::WaitButtonUnavailable` for failed wait Action creation and `Error::Delivery` for a refused notice.
   - `wait()` supplies one new A16 object per bound attempt implementing `job::Wait`. Keep it with the Action, let c1 A18 call its `press()` on an authorized tap and cancel it on abort. The default NoWait never reports a press.
   - `switch_result(rx)` sets the A5 pending bit synchronously on first bind. Resolve an Action claim by rx, with channel loss handled as cut by the claim owner. A plain command keeps A5's plain outcome. The return of run can be an initial or queue acknowledgement. The proof and final reply are separate completions.
   - Implement `before_clear` returning a cancellation closure, `after_clear` returning true only if it sent the result, and `member/current/applied` with c2 A50–A56. `mark_clear` calls c1's deliberate end marker only when the captured source exists, with signalOnly true. `restart` invokes A13 for this Ctl with the same command source. Retain the wrapper error text.
4. For the lanes main picker connect `pane::Reader::main_menu` to the shared own reader and `controller.controls.dismiss_limit()` to the connector drive callback. `binding::rearm` takes `MenuOfficer` from the duty officer and c4 A67 startup picker. Its defaults handle no pane. Command captures always use the pinned Binding directly.

## Checks after merging

1. From node run `cargo build --release` and `cargo test --release`. The tmux test uses a private socket, session onwtest-c3-1 and cleanup on drop. Filesystem fixtures use temporary roots. The registration, keyboard, clock, clear and restart fixtures exercise the adapters without touching live services.
2. Configure a test connector member with its owner, workspace, fixed tmux, wrapper and matching .cc-agent.json tmux_session. Set channel_bot_projects_dir to its Claude project folder. Leave channel_bot_model_scope absent for session scope. Start the merged node on the test configuration. Register the main via the usual launcher and hooks, with one live ready conversation stream.
3. Send /model and /effort as the owner. Check seven and five one-button rows, Taipei evidence and the current checkmarks. During a running turn select Opus and queue /effort high. Check the queue acknowledgement, proof before Action settlement, final replies in order, .cc-agent.json model_override and restoration of shared settings. A personal message on the ready stream must still arrive immediately.
4. In that isolated test session check that a draft or synchronized input prevents any key. For /clear verify one submission, the same process changing session, the c2 follow-up and no duplicate send. Reopen status after node restart on that same TUI to check saved evidence. No live agent was used on this branch.

## Branch verification

The release build passed. All 82 release tests passed, including 56 control tests and the original 26. The control tests include a real private tmux server, a simulated clock, per-agent SQLite isolation, competing writes and the separate notice, verification and settlement events. The production adapters listed above still need merged testing.

Ran `bench/bench.py <copy> 33 150 20 15` once in a fresh temporary directory. All 106 injected messages arrived exactly once and all 150 watches survived SIGHUP and were adopted after SIGKILL. The 526 hook events had median latency 1.03 ms and p99 9.04 ms. Process matching during benchmark cleanup was restricted to its own process session. That session had no remaining processes after cleanup.
