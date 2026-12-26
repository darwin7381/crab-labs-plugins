# g1 · Lanes ledger

All sheet numbers refer to area-lanes-ledger.md. Paths below start under src/lg1_/.

| Sheets | Implementation |
|---|---|
| A1 | mod.rs Ledger::append_jsonl, ledger, route_row, mirror, admit and may_persist. history.rs rotate, files and parse. |
| A2 | history.rs init, stage, sync_one, index, record, last_fresh, closed_at and opener. |
| A3 | history.rs Reader::rows, indexed, read_ledger, actions and receipt. |
| A5 | query.rs Ledger::query, filtered, search, format_row, preview and saved_preview. |
| A6 | digest.rs Ledger::activity, digest_line, standing, render, thread_summary and digest. |
| A7 | restart.rs Restarts::observe and finish, Ledger::recover_restarts, queue_summary and edit_summary. |
| A8 | state.rs State::load, pack, get, view, peek, recover, save and Ledger::save_state. |
| A9 | archive.rs sync_archive, archive_old, compact_archive, lane, thread, summaries, topic, status_json and recent. |
| A17 | time.rs waiter, chat_waiter, sentences, from_report, commitment_args, Ledger::promise_time and Zone. |
| A18 | events.rs open_event, put, set_obs, add_ob, note, push and plan_promises. |
| A22 | events.rs flush_with, flush_items and flush_quarantine, mod.rs Handle::drain. |
| A23 | spool.rs record_item, Sender::step, sync, legacy, reconcile and observe_item. |

A4, A10–A16 and A19–A21 are still in progress in this checkpoint.

## Wiring and checks

* main.rs declares lg1_. No actor or delivery changes. The writer uses an agent-specific connection to the node's WAL database on a blocking worker. Keep .lanes and its run/ under the configured workspace. Keep each agent's own workspace distinct.
* The g1 schema adds lg1_src, lg1_life, lg1_route, lg1_ledger, lg1_open_promise, the lg1_folded view and promise triggers. No config keys yet.
* p8 owns leases, migration and fatal writer handling. During import use history::stage with the borrowed node connection. For a paired inbox or independent reader pass the same agent and Snapshot::Borrowed or Snapshot::Path pointing to node.db. Pairing is local to the seat. The old per-daemon database stays untouched. Pass the admitted writer identity back for late writes. The router supplies the optional route tap.
* Run cargo test --release lg1_ from node/. Live tool and startup wiring follows in the next checkpoints.

* events.rs and spool.rs use lg1_rows, lg1_pending_items, lg1_quarantined_items, lg1_spool, lg1_rejected and lg1_item_ids in node.db. The private connector queue and receipts use SQLite under rule 4. g2 supplies spool::Observer for Item acknowledgements, creation callbacks and rejected-create recovery. Connect the alert callback to the system alert writer. The default absent alert callback leaves alerts pending.
* Build on the fleet Linux host with libpcre2-8.so.0 and libcrypto installed. patterns.rs uses PCRE2 for the sheet patterns and OpenSSL SHA256 for stable item signatures. No changes to Cargo.toml. The tests use an in-memory Onsen client double.
* archive.rs adds lg1_cursor, lg1_lane and lg1_thread. The archive file and state.json stay in the workspace. Thread synchronization is pending A10.
* n writers should feed tool_use and tool_result records to Restarts::observe, call finish before run exit, and pass interrupted run rows to recover_restarts during recovery. r writers should pass digest the current generation, mailbox view and wake counters, store its fields on the riding digest, and call queue_summary/edit_summary for non-personal summaries.
