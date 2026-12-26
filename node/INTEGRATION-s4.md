# s4 · screen and status A76–A98

## A76–A77 · external consumer

A72 explicitly places these contracts in integration tests. Only the separate bridge owns the bot, pin files and timers. The release node must never start a pin worker or read Telegram credentials.

| Sheet | Rust implementation |
| --- | --- |
| A76 | `src/scr4_bridge.rs` · `StatusPin::{new, restore_unpinned, track, callback, stop, update, retry_now, stop_timers}`. Test-only clock, atomic files and callback permissions. |
| A77 | `src/scr4_bridge.rs` · `StatusPin::{pump, checked, edit, finish, advance}`, `Call::{wire, post}`. Explicit completions can race new observations, deletion and dismissal. Loopback only, with a fixed inert bot path. |

Run `cargo test --release scr4_bridge` in `node/`. To check the integrated fleet, leave the existing Telegram bridge in charge. Configure the agent's Onsen member and start the merged node with its normal node.toml. Confirm A34–A35 publish the member observation. In a paired test DM verify that changing state edits one silent pin. Dismiss with 「不要顯示這則」 and verify no replacement after the bridge restarts. Only the bridge directory `pins/<member>` should change. The fixture writes disposable versions under a fresh temporary directory. There is no code for Sonn to enable in the production connector for these two sheets.

## Integration inventory

- Existing file changes so far are test module declarations in `src/main.rs`. `src/scr4_test.rs` provides a disposable directory and an ephemeral loopback HTTP server.
- No actor hooks, configuration keys, tables or production files added. No stand-ins for A76–A77.

## A78–A80 · connector and command views

| Sheet | Rust implementation | Join at merge |
| --- | --- | --- |
| A78 | `src/scr4_commands.rs` · `Menu::{prepare,put,completed,retry_due}` | c1 A2 / o2 A37 use one per-member Menu. Supply c1's enabled controls through `ControlMenu::controls`. The `()` stand-in returns None. Use prepare at connector start and when receiving resumes with connectorReady. On the existing 5000 ms timer call prepare only if retry_due. Send the returned body once on the connector task and pass the result to completed. |
| A79 | `src/scr4_commands.rs` · `control_text`, `ModelNotices::{new,next_key}`, tests of `commands::{parse,authorized,known}` | c1 A3–8 owns admission, authorization, the claim and dispatch. Use the normalized view after authorization. For model use one ModelNotices per invocation. Send its stale text instead of dispatching if present. Keep the same key for stale refusal. |
| A80 | `src/scr4_commands.rs` · `paired_status` | c1 A9 can use this on the command task with the configured tg_port, fixed session and `|s| async move { Ok(commands::own_claude_pids(&s).await) }`. The missing PID list is empty. Reply in the person's turn through c1. |

These are callable adapters. This branch installs no competing router or sender. Use the named owners' equivalent implementations where already supplied. Confirm that the member's command list starts clear, model, status. Address the bridge bot in a group as the owner and issue /status. Compare the displayed PID with the Claude process in that exact pane. Check an unknown slash in a DM still reaches the open conversation stream immediately.

The only new declaration for these three sheets is `mod scr4_commands` in `src/main.rs`. No new config or tables.

## A81–A84 · control and resume evidence

| Sheet | Rust implementation | Join at merge |
| --- | --- | --- |
| A81 | `src/scr4_member.rs` · `read`, `Request::{bind,body,confirm,confirmed_id}` | c2 A54 registers self_control only for a controlled main. Implement MainFeed with the A64 registration, stream and lanes ownership, A10 turn tap and A35 last published view. Its unit stand-in has no main. Store the binding before posting body. Confirm it on completion, clearing a failed requester only if still current. |
| A82 | `src/scr4_member.rs` · `Request::matches_item`, `edge`, `Bound::{status,current}` | c2 A55–56 and s3 A58 own the one pending item, duplicate id result and held claim. Recheck requester identity after confirmed_id. Call edge on every A35 record and at expiration, and current just before typing. Settle using the applied callback or earlier expiry. |
| A83 | `src/scr4_resume.rs` · `Session::preview`, `menu` | Implement Sessions with c2 A19–21 top-level project scan, last MiB of up to 200 parsed rows, and saved chain. The unit stand-in has no project. Pass the rendered rows to s2 A41, which limits the Action to ten options. |
| A84 | `src/scr4_resume.rs` · `callback`, `Pick::{resolve,finish}` | Have c2 A22–24 resolve on a new scan. Pass the returned full id to c2's inline switch, then save only the chain returned by finish. Neither the offer hold nor the idle predicate applies to ordinary input. |

Added `mod scr4_member` and `mod scr4_resume` in main.rs. No other hooks or local files. Check on a disposable paired agent by asking the main for self_control with a reason. Verify no action until the initiating turn ends and the record has been idle past settlement. Verify /sessions orders CLI sessions newest first and choosing an ambiguous prefix produces no key.

## A85–A88 · evidence and pickers

| Sheet | Rust implementation | Join at merge |
| --- | --- | --- |
| A85 | `src/scr4_models.rs` · `Selection`, `Receipts::{read,requested,finished}`, `desired` | c3 A31–33 supplies marks and complete reverse records with offsets and opened inode checks. Supply its compare-and-write callback to read. A None scan is the unavailable answer. Keep one Receipts per agent from process start. |
| A86 | `src/scr4_models.rs` · `last_answer`, `Observed::observed`, `child_models` | Supply c3 A34 and x1 A18–21 process, file and saved observation access through Observations. Unit gives none. Use one agent poll, once at start then every second without overlap. After current(false) call observed(false, POLL_BYTES) even with no hit. For the picker use history and HISTORY_BYTES. Pass s1's open child records to child_models. |
| A87 | `src/scr4_picker.rs` · `model_menu`, `callback` | c3 A36 supplies per-agent choice and scope strings. Pass the rows to A41 as model_picker. Re-enter the command with the same switch hook on a valid tap. An invalid tap resolves false. |
| A88 | `src/scr4_picker.rs` · `effort_evidence`, `effort_menu`, `callback` | c3 A37–38 supplies EffortEvidence. Unit gives no rows or settings. Use its newest project transcript for tail(false), newest CLI for tail(true), same-tmux switch and ordered settings keys. Pass the resulting rows as other. |

Added `mod scr4_models` and `mod scr4_picker` in main.rs. No new configuration, tables or IO hooks. Test with /model then /effort on one paired main, checking the current marks against the most recent confirmed change or later reply.

## A89–A90 · settings and proof

| Sheet | Rust implementation | Join at merge |
| --- | --- | --- |
| A89 | `src/scr4_scope.rs` · `model_changed_by_control`, `Fields::{snapshot,restore_effort}`, `note` | c3 A35 and A39 supply file reads and atomic writes. Pass settings directly to serde as Fields to preserve original key order. Restore the model per attempt only on a matching change. Restore effort once after all attempts, using the earliest valid snapshot. Only write a changed result. |
| A90 | `src/scr4_proof.rs` · `Submission::inspect`, `request_since`, `Press::next`, `control_output`, `fresh_toast` | c3 A31, A40–41 own byte readers. Appended carries the opened inode and complete new rows from the bounded scan, including A27 selected fields on oversized exchange rows. Pass reverse records in an 8 MiB window for request_since and 1 MiB for control_output. A normal fixed-connector model switch has no press. Do not enable immediate mode to use Press. |

The two declarations in main.rs are `mod scr4_scope` and `mod scr4_proof`. No new traits, settings file access, configuration or tables. On an expendable main, check a session-scoped change restores only the corresponding defaults and that an old receipt cannot settle a new Action.

## A91–A94 · command screen transitions

| Sheet | Rust implementation | Join at merge |
| --- | --- | --- |
| A91 | `src/scr4_attempt.rs` · `Binding::after_look`, `Attempt::{first_error,initial,before_submit,submitted}` | Feed c3 A29, A42–43 registration and pane samples for one attempt. Use one binding per successful first look. A Recapture requires a new look of the same pane. Run before-type guards after obtaining input ownership, including for an adopted queue. |
| A92 | `src/scr4_attempt.rs` · `Verification::{observe,capture_failed,key_sent,still_correct}` | c3 A44–46 owns all guarded effects. Pass A90 evidence and the A64/A65 screen. For Choose, re-evaluate still_correct at each step. Call key_sent only after successful Escape or returned draft Enter. Release ownership and abort the wait on every exit. |
| A93 | `src/scr4_result.rs` · `Attempts::{new,refused,retry,finish_model}`, `clear_proof`, `switched`, `Restart::reply` | c3 A47–48 supplies timed reads and retries. After a missed clear sample through min(5000, verifyMs). Keep the same Attempts across retries. Only Decision::Restart calls s3 A69 with the source. |
| A94 | `src/scr4_result.rs` · `shared_command`, `wait_button`, `Receipt::{queued,on_bound,settle}` | Attach Receipt to c3 A49's existing tmux tail. An accepted queued receipt releases the person caller, never a member. Invoke on_bound on every binding and give the first returned receiver to A58. Settle before the effort note and A42 after-clear reply. Dropping the receipt cancels an unresolved switch. |

Only the declarations `mod scr4_attempt` and `mod scr4_result` were added to main.rs. No command task, tmux sender, retry timer or FIFO is started independently. For an integrated check, on an expendable main issue /model while busy and verify an existing dialog gets no confirmation. Issue /codexgate while busy and check for exactly one ⚡ 立即執行 Action. A95–A98 remain in progress.
