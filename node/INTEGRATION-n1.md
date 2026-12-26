# w/n1 · area-lanes-runs

All Rust filenames below are relative to `node/src/ln1_runs/`.

| Sheet | Implementation |
| --- | --- |
| A1 | launch.rs · Pins::prepare, ensure_pin, merge, settings, main_args |
| A2 | launch.rs · Main::launch, project, cli |
| A3 | pairing.rs · Pairing::start, discover, path, optional_path, reader |
| A4 | catalog.rs · apply, count, meta, message_refs, peer_reference, get |
| A5 | replay.rs · import, resume, catch_up, locate_legacy_gaps |
| A6 | snapshot.rs · Migration::{stage, offline, automatic, catch_up, resume_publication}, run_import |
| A7 | snapshot.rs · cli, export and retention.rs · history |
| A8 | state.rs · State::load, new_lane, stamp, save, sync_threads, Packed, fresh_run, fresh |
| A9 | state.rs · archive_old, lane, thread, summaries, Archive and retention.rs · expire_state, expire, history |
| A10 | audit.rs · Audit::append, route, tap, logos, ledger, summary, digest, handoff, clause |

## Integration points

* main.rs declares ln1_runs. The run hook calls ln1_runs::cli before ordinary argument handling. For a fleet-managed main invoke `onsen-node --lanes-launch --workspace "$workspace" --agent "$agent" --pin-managed-by-fleet --json` and use the args array in the existing fleet launcher. Main::launch also accepts the agent configuration and the installed plugin root.
* x1 supplies CommandAgent for older multi-manifest workspaces using only claude_command. no_command_agent returns None. Pass the decoded account object from the fleet launcher for an existing pin, including {} for an empty override. Member::credential accepts only a single-line Onsen credential. Node cannot read a Claude login through it. The standalone launcher fails closed on an existing unmanaged pin without decoded settings.
* http.rs adds Seat.lane_pair in Node::start. For an inbox set lanes_tg_port to its paired tg port or lanes_tg_state_dir to the Telegram state directory. The legacy health endpoint needs plugin, ok, agent and absolute state_dir. Use the explicit directory with the combined node until the peer exposes those fields. Required reads use Pairing::path. Supply p8's leased read-only opener for the resulting path on the live service.
* AgentConf additions so far are lanes_dir, lanes_python, claude_config_dir, lanes_tg_state_dir and lanes_tg_port. No shared schema changes.

* The compatibility catalog is for the externally shared per-agent Telegram database only. catalog::SCHEMA contains the old tables meta, state_identity, migration, sessions, resumes, transitions, evidence_gaps, message_refs, archive_files, blocks, block_keys, rows, archived, handoff_wakes, waiting_events, tagged, matters, shown and news. import_progress is temporary. No table is created by inbox readers.
* Wire catalog::Projections to p9 for main/session folding, terminal tags, projection rebuild and archived Call evidence, and g1 for stage_history. Standalone keeps the generation for gap reconstruction and marks terminal projections stale for rebuild. Connect p8's shared opening and publication checks to the dedicated migration handles. The offline adapter holds directory leases for its own operation. System zlib and libcrypto are linked on Linux, zlib and CommonCrypto on macOS.
* To migrate a legacy source set i and o to absolute paths for one agent's state.jsonl and state.db. Use `onsen-node --lanes-store import "$i" "$o" --lanes-dir "$workspace/.lanes"`, stop the original writer, then run the same command with catch-up in place of import. For a fresh export destination run `onsen-node --lanes-store export "$o" "$out"`. The private --lanes-auto-import worker is for Migration::automatic only. Run migration off the actor, before admitting any work on that catalog.

* n4 at boot should create State::load for each tg agent after making run/ in lanes_dir (default workspace/.lanes), using launch::project for its transcript directory. Bind r1's ThreadSink::changes and record to State.sink once spooling is available. Use lane/thread to address packed rows and put/delete to replace them. Keep the same State.journal identifier on admitted writes. Call archive_old with the running and non-done lane IDs. Call retention::expire_state from the original journal timer and rearm after the returned delay. Rust frees bulk batches on drop.
* g1 provides Audit.history (History::sync, last_fresh, summary_rows), r1/o3 the optional observation facts. NoHistory has empty results and no effects. The take observer never uploads a second wake. Workspace files keep the old state.json, lanes-archive.jsonl and rotated journal names. The cold offset index is rebuilt in memory.
* Additional AgentConf fields are lanes_archive_days, lanes_state_retention_days, lanes_journal_max_bytes, lanes_resume_max_age_ms, lanes_thread_budget, lanes_max, lanes_hop_limit, lanes_critical_deadline_ms, genesis_logos_url, lanes_tz, lanes_tz_label and onsen_wake_log.

A11–A24 are in progress.
