# w/s2 · area-screen-status

All source paths below are under src/scr2_ unless qualified.

| Sheet | Implementation |
|---|---|
| A26 | work.rs Starts request, rollback, confirm, register, arrived, registration |
| A27 | work.rs Project, context, Transcript read, with_refusal, restore |
| A28 | work.rs Inputs, Work read and sessions, Accepts replace and wire |

The remaining sheets are in progress. Per-agent state uses store.rs scr2_state(agent,kind,body) instead of private daemon files. Starts loads the old watch-session-start.json once when present. Existing edits so far add the main.rs module, schema, HookEvent task_list_id/tool_brief/watch_hash/watch_command_clipped and AgentConf watch_menu_s, watch_sleep_s, watch_idle_work_s, watch_quiet_warn_s, watch_quiet_red_s, onsen_work, onsen_verdict and lanes_dir. Times are seconds. Feature settings take strings.

Inputs is the adapter for s1 generation/children, g* ledger and task rows, lanes and wall readers. Empty providers have no rows or paths. Supply the generation and exact hook transcript, lane id to path map, open ledger and task rows. The live feed and clear command hooks are pending A35 and A42. Link PCRE2-8 and the platform digest library (Linux libpcre2-8.so.0 and libcrypto, macOS pcre2-8 and CommonCrypto). Run cargo test --release scr2_ from node.

| Sheet | Implementation |
|---|---|
| A29 | verdict.rs Hooks hook, Reader read, wait, read_history |
| A30 | verdict.rs Clocks verdict, counts |
| A31 | status.rs Facts update, tick, remote |
| A32 | status.rs append, Batch, drain, classify |
| A33 | peek.rs recent, Peek answer |

onsen.rs adds Member.scr2_batch, exposes store, kick and rejected inside the crate, and calls status::drain in run_outbox for /status/batch. It uses the common outbox with report=0. AgentConf adds onsen_status_heartbeat_s (15), onsen_status_throttle_ms (1000), onsen_status_fast, onsen_record, onsen_agents, onsen_observation and onsen_wake_log (string switches). Activation comes with the feed in A35.

| Sheet | Implementation |
|---|---|
| A34 | feed.rs Put update, flush, note, send, take_refusal |
| A35 | feed.rs Compute feed and notify, run, mod.rs Screen local and health |

agent.rs spawn attaches one Screen to Agent and Handle. Agent::on sends unprocessed message identity to arrived, on_hook sends accepted main hooks to hook. http.rs Node::start configures it, end_streams signals stop, health and port_health merge health. connector.rs listen signals authority and observe runs the feed. No delivery path awaits status. SQLite scr2_state also stores since.

Set handle.screen.sources once before connector start. Implement feed::Sources using s1 registry, record and screen (including PreCompact), s3 controls, lane journal, open tasks, ledger, children, renewable claims, wall and Call providers. sample fills work::Inputs, record returns (view, observation). extras supplies registry mode, settling, screen, calls, forms and wake health. Enqueue notifications in the order in Compute::notify. Call screen.changed on journal, registry and screen changes. stop flushes delayed facts and ends readers. The default uses the existing connector body and accepted main hooks, without external providers. t* local watch calls handle.screen.local(). Feed starts on configured members. Supply onsen_observation="*" and onsen_agents="*" (defaults to selected here). Connect take_refusal to the take owner's startup validation before probing. On 409 the connector's existing taking flag is cleared.

Verify on a test member with observation enabled and /status/batch available. Start the node with the existing configuration, connect tg MCP and exercise a session start, prompt, PreToolUse and Stop. Compare the per-agent /healthz onsen.status.observation to the PUT and the local watch session work, then change accepts and check the next composition. Check /status?agent and status batch idem keys. Exercise compact through the s1 provider.

| Sheet | Implementation |
|---|---|
| A36 | actions.rs Actions open, askees, main_person, call and Handle tail |
| A37 | actions.rs Actions adopt, wait_creation, list, newest_permission, resolver and run |
| A38 | permissions.rs request, capabilities, Screen prompt and open_main, Relay |
| A39 | permissions.rs restore_permissions, expire_permissions, transport_close, permission_control |
| A40 | permissions.rs bind_permission, pressed_permission, shared, pane_action, officer_action, applied_ref and cancel_ref |

mcp.rs post handles the request on the actual session including initialize batches. handle advertises permission only on tg and all. agent.rs Agent::on records stream open, peer and closed generation, explicit transport close and end-streams in Relay. Socket loss drops liveness. The session eviction owner must call screen.transport_close(key,true) on GC. configure loads old open-permission-actions.json only without SQLite open_permissions. Only ids, versions and old copy references persist. onsen_owner falls back to owner and the access.json recipient mapping. onsen_perm_restart_grace_ms defaults to 180000. Actions.owner_reader and retry accept the live bridge owner/retry providers. Bind only the own pane. For s3 A58 wait_creation then adopt the control id and version and pass its handle and option to permission_control. None means no matching prompt. The claim owner reports the result. For A53–60 retain the binding value with each ask, use shared and await Handle.tail to learn the joined version. To find a permission blocker try newest_permission before s3's officer lookup.

With two test MCP sessions on tg, issue a permission_request on the second, select allow via the taken Action, and check only its stream got notifications/claude/channel/permission once. Verify transport DELETE cancels its open prompt. The picker takeover hook is completed with A45.
