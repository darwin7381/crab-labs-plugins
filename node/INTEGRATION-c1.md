# c1 — area-commands A1–A18

## Sheets and entry points

| Sheet | Rust code |
| --- | --- |
| A1 | `cmd1_node.rs` Ctl::bind, origin, start, pane_record and `cmd1_process.rs` execute |
| A2 | `cmd1_node.rs` menu, report, ready, start and health |
| A3 | `commands.rs` authorized and read_bot_name, `cmd1_node.rs` Ctl::bot_at and bind |
| A4 | `cmd1_entry.rs` candidate, group_client, intercept, command_row, `commands.rs` parse, run and `cmd1_handlers.rs` dispatch |
| A5 | `cmd1_claim.rs` Switch::take, switch_result, transition, settled and recover, plus `cmd1_entry.rs` replay |
| A6 | `cmd1_reply.rs` turn, fact, stale and Asked::idem |
| A7 | `cmd1_reply.rs` thread, conversation, written and `commands.rs` say, plain |
| A8 | `commands.rs` run, START_TEXT and HELP_TEXT |
| A9 | `commands.rs` status_text, own_claude_pids, `cmd1_process.rs` health, processes and `cmd1_node.rs` health |
| A10 | `commands.rs` run and send_keys |
| A11 | `commands.rs` run and send_keys, `cmd1_handlers.rs` deliberate |
| A12 | `commands.rs` run and own_claude_pids |
| A13 | `commands.rs` restart, `cmd1_process.rs` restart_command, stop_pid and start |
| A14 | `cmd1_actions.rs` Actions::open, queue, call, take, health and Registry::keep |
| A15 | `cmd1_actions.rs` Actions::cancel, applied and resolver |
| A16 | `cmd1_keyboard.rs` Asked::answer, ask, choice_not_offered and ControlWait |
| A17 | `cmd1_keyboard.rs` parse and route, `cmd1_actions.rs` wait_for_creation and adopt |
| A18 | `cmd1_keyboard.rs` apply, callback_command and callback |

All 18 sheets are implemented for the fixed-session take connector. No sheets are outstanding. The shared handlers below remain integration points.

## Hooks

- `main.rs` main records the process origin.
- `http.rs` Node::start binds one Ctl per authenticated member, passed through `agent.rs` Deps, spawn and Handle. port_health supplies the owner, accepted menu count and fields read by /status on the conversation port. Agent::on Snapshot counts open streams and checks the registered session and PID for main_stream. Keep the corresponding health fields when merging the health writer’s response.
- `connector.rs` start arms per-agent timers. listen calls ready after the take probe succeeds.
- `commands.rs` declares the cmd1 modules and delegates argv execution and the process clock. The bridge lookup cache and failed-chat set live on the addressed Ctl.
- `agent.rs` spawn calls recover. Agent::on uses replay for completed commands. It checks Waiting before queueing, starts a command task and receives CommandDone with zero or one declined row. publish includes command claim IDs for renewal. acknowledged releases command deduplication. The task performs all HTTP and process work.
- `store.rs` adds cmd1_claim. `onsen.rs` exposes Member.kick so a transactional report wakes the shared outbox.

## Settings and integration

Use the existing `[[agent]]` name, member, workspace, tg_state_dir, tmux, tg_port and owner. Set owner explicitly in node.toml (trimmed like an explicit ONSEN_OWNER). AgentConf replaces daemon environment files. The member supplied by Node replaces the old environment name selection. Keep the existing node listener and port validation, including portless lab agents. The inbox port has no command menu.

New optional AgentConf keys are `channel_bot_wrapper_label`, `channel_bot_service_manager` (systemd-user on Linux, launchd elsewhere), `channel_bot_projects_dir` and `channel_bot_resume_chain_file`. The last two are independent inputs for the session readers. The new `cmd1_claim(agent,item,claim_id,pending_switch)` table holds live local claims. Their outcomes go to the existing outbox, and the actor receives the existing acknowledgments. Recovery cuts an interrupted command without replaying an unfinished verification.

Replace `cmd1_node::fresh_record` with the screen writer's fresh own-pane look and classifier. The fixed own session is filtered from the legacy login watcher. No roamer authentication probe runs.

Wire the following handlers in `cmd1_handlers.rs` to c3 main_control and picker (with c2 clear hooks), c2 resume and c4 lanes and main_renew. A missing command handler returns false. After a local take that result sends not_applied and preserves the original text for ordinary routing. Clone Asked when a notice or verification outlives the handler. The clone shares the switch and model notice counter. Pass sender, command_id, user_id, sent_at, chat, reference, thread and switch through to the handler. Call switch_result synchronously with its verification future. Send text and optional buttons via `Asked::answer`. Pass a ControlWait for a wait button and call its finish method when the attempt ends. Replace `cmd1_reply.rs` note_sent with the lane topic book. Connect cmd1_handlers::finish_inbound to p3’s InboundStore.finish for both keys. Connect release_quiet and resume_after_clear to c2’s session start tracking and the lanes pump. Keep the ordinary arrival release in the shared person path. Merge command intake with the shared group, edit, album, chat queue and alias helpers in p2/p3 and o1–o3. Use one command and Action dispatch path if the overlapping sheets also install hooks.

Connect `cmd1_handlers.rs` mark_end to p8's main generation stop bookkeeping. `MemberHook` lets c2 supply current and applied for a member restart. Automatic recovery may call `commands::restart(ctl, None, Some(pid), false)`. The tmux and supervisor tests substitute argv results per agent and never operate an actual fleet session.

The per-member `Ctl.state.actions` handles unresolved menu creation, cancellation and resolution lookup. Use a single registry with the overlapping o2 and o3 Action sheets. Health adds `onsen.actions` to the conversation port.

Connect `cmd1_handlers.rs` self_control to c2 acceptance. The current missing receiver resolves false. Connect permission and forget_permission to s2, screen_picker to c4, clear_choice to c2, duty to s3. For each Action handler, None means unknown and Some(false) is a definitive failed press. The duty handler can use Actions::resolver. No separate /applied request runs in take mode. Keep a single take/renewal and outbox implementation when folding cmd1_claim into p1’s shared claim tracking. The switch registration must pin the original claim ID and suppress its unbound timer.

## Live check for Sonn

1. In the agent's existing node.toml entry configure the member, credential_file, connector_id_file, tg_port, workspace, tmux, owner and wrapper keys. Keep the existing onsen_base and state_dir. Use the installation's existing access.json.
2. Build with `cd node && cargo build --release`. Start `target/release/onsen-node /path/to/node.toml` as the agent's take connector. Wait for take readiness.
3. GET `http://127.0.0.1:<tg_port>/healthz`. Confirm connector.owner and connector.commands_reported equal the configured owner and 14. Verify clear then model lead Onsen's menu.
4. In an allowed direct chat send /help and /start. Verify one Onsen answer per command, a daemon turn for an allowed UID and completed reports. Send /nosuch and verify the main receives the original text. Repeat with an addressed owner command in an allowed group.
5. Send /status and compare its session count, pending files and first Claude PID with the conversation port and configured tmux session. Verify /input and stop/restart operations only on a disposable supervised agent.
6. With c2–c4 wired, send /model, /effort and /resume_list in a topic. Confirm one expiring Action per menu, the right assignee and no duplicate text. Press once, inspect the item report and the original topic, then repeat the press in a second item to see cancellation. Verify a failed wait from another sender leaves the control unrequested.

## Verification

The release build succeeded. All 68 release tests passed, including 42 added by c1. The Onsen fixture binds 127.0.0.1 on port 0. The subprocess timeout uses a temporary child. The remaining command tests record simulated tmux, ps, kill, systemctl and launchctl calls. The only production inputs needed from the other writers are the bindings above.

Ran `python3 bench/bench.py <copied-binary> 33 150 20 15` once with the binary in a fresh temporary directory. A separate process session scoped pgrep and pkill to this benchmark. All 107 messages reached the agent exactly once. SIGHUP kept 150 watches and the replacement process adopted all 150 after SIGKILL. The benchmark recorded 548 hook events and a 1.15 ms median round trip.
