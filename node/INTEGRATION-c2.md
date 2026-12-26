# c2 · Command integration

## Implemented

| Sheet | File and entry points |
| --- | --- |
| A19 | `src/cmd2_resume.rs` · `list_sessions`, `current_id`, `head`, `tail`, `excerpt` |
| A20 | `src/cmd2_resume.rs` · `load_chain`, `save_chain`, `Session::reply` |
| A21 | `src/cmd2_resume.rs` · `list_reply`, `picker` |
| A22 | `src/cmd2_resume.rs` · `Inline`, `switch`, `Offers`, `not_taken` |
| A23 | `src/cmd2_resume.rs` · `handle`, `select`, `resume` with an explicit reference |
| A24 | `src/cmd2_resume.rs` · `handle`, `resume` with no reference |
| A50 | `src/cmd2_starts.rs` · `Starts::{before_person,request,confirmed,hook,register,registration,arrived,quiet}`, `Cancel::cancel` |
| A51 | `src/cmd2_clear.rs` · `recording`, `Clear::{capture,after_clear}` |
| A52 | `src/cmd2_clear.rs` · `apply` and `src/cmd2_lines.rs` · `draw`, `flush`, `sync` |
| A53 | `src/cmd2_history.rs` · `history`, `args`, `via_header`, `Cutoffs`, `remote_miss` and `remote_header` |
| A54 | `src/cmd2_self.rs` · `list`, `mcp_call`, `Controls::call` |
| A55 | `src/cmd2_self.rs` · `Controls::{taken,accept,arm_timer}`, `Outcome` |
| A56 | `src/cmd2_self.rs` · `Controls::{publish,status_record}`, `Current::{current,before_clear}` |

## Sheets not done

None. All 13 assigned sheets have their code and tests. The cross-branch connections below are needed for the live fleet.

## Hooks and state

- `main.rs` declares `cmd2_resume`, `cmd2_starts`, `cmd2_clear`, `cmd2_lines`, `cmd2_history`, `cmd2_self`, `cmd2_time` and test-only `cmd2_test`. Self-control tests are in `src/cmd2_self_tests.rs`.
- `agent.rs` shares `cmd2_offers` between Agent and Handle at spawn and exposes `Handle.tx` within the crate for `Wake`. `on_hook` releases the hold on accepted SessionStart. `pump` checks `held` after the direct person path. `Inline` uses `Handle::snapshot` and the existing `commands::send_keys`.
- `config.rs` appends optional per-agent `channel_bot_projects_dir`, `channel_bot_resume_chain_file` and `lanes_dir` paths. Set `lanes_dir` only if the launcher puts `main-expected` outside `workspace/.lanes`.
- `store.rs` adds `cmd2_chain` keyed by agent and project. On the first read it imports the old JSON from the configured override or `/tmp/channel-bot-resume-chain.json`. Subsequent writes use SQLite per rule 4.

## Merge and live check

1. Set `channel_bot_projects_dir` on the target `[[agent]]` to its CLI project's directory of JSONL transcripts. Set `channel_bot_resume_chain_file` to that agent's prior chain path before first use if it had an override.
2. In c1’s command task after authorization and take, call `cmd2_resume::handle(conf, store, handle, text).await` on the normalized command text for `/resume <ref>`, `/resume_previous`, `/sessions`, `/list` and `/resume_list`. Pass `Reply.text` and the complete `Reply.keyboard` to c1 A16 in the original topic. A16 owns the limit of ten choices and fallback.
3. Start the merged node. From the owner's conversation send `/list` and compare the first 15 CLI files by modification time and the first ten options. The newest CLI transcript should have the pin.
4. In c1 A18 route a resume callback back through `handle` as `/resume <prefix>`. A `None` result falls through to c3 for bare `/resume`. On a test agent with two saved sessions, pick the second and confirm the new SessionStart. Send `/resume_previous` to return to the first, then inspect `/sessions` for the chain depth.

## Clear hooks and live check

- `config.rs` adds per-agent optional strings `onsen_record` and `onsen_agents`. Defaults are on and `*`. Coalesce duplicate definitions on merge.
- `store.rs` adds `cmd2_starts` for pending, registration and quiet, and `cmd2_lines` for the last 200 local lines. Both have an agent primary key. Until the first SQLite save each can read prior state from the TG state directory, respectively `watch-session-start.json` and `onsen/lines.json`.
- `agent.rs` loads the shared `cmd2_controls.starts` in `spawn`. `on_hook` calls `Starts::hook` for accepted main events. `on` calls `arrived` for eligible new rows and already pumps at the end of intake. `pump` checks quiet after direct delivery. `deliver_in_turn` checks it for old pulls.
- `onsen.rs` adds `Member.cmd2_clear` for the in-memory questions and counters. It exposes `store` and `rejected` within the crate. `Member::run_outbox` calls `cmd2_lines::flush` at the current row. Preserve this branch for `{"k":"l","r":...}` when merging the common spool. `tools.rs` makes `conversation` crate-visible. `http.rs` makes `Node.seats` crate-visible for per-port checks and loopback tests.

1. At c1 A4 before command dispatch, run `handle.cmd2_controls.starts.arrived(&row)` once after duplicate and author checks. If c1 consumes the row before Agent intake and this releases quiet, send `Msg::Wake` after releasing the busy keys. Consult `quiet()` for interrupted work wakeups. Leave direct delivery independent.
2. For c1/c3 A49 call `before_person(pid, sid, sender, user_id, command_id).await` on `handle.cmd2_controls.starts` at pre-type. Use the original Onsen message ID for command_id. Keep the latest cancellation handle and call `cancel().await` on failure. At receipt capture `Clear::capture(conf, chat, visible_ref, user_id, user, sent_at)` for a recorded person clear. On verification call `after_clear(member, &handle.cmd2_controls.starts, owner, actions, text).await`. Send any returned text in the original topic. None means answered.
3. Implement `cmd2_clear::{Actions,Action}` on c1 A14–A15 handles. Pass None until available. In c1 A17 after keyboard dispatch try `cmd2_clear::apply(seat, conf, action_id, option_id, now_ms()).await`. Some is the take result. None falls through.
4. Install the status writers’ `cmd2_starts::Monitor` on `handle.cmd2_controls.starts.monitor` at startup. An absent monitor reports no known launch and skips the registry notification. Its methods must use cached launch times, forward child resets and call the registry's confirmed-clear path with current model peers. Pass the generation timestamp to `registration` when reading session_start_by. When integrating the lanes journal pass the exact session_started_at to `register` in place of the current SessionStart hook clock.
5. On a test agent with owner configured, send `/clear`. Verify the single five-second Action, leave it untouched and confirm no restart line. Repeat and press `開機不再附上之前的對話`. Verify the local row and Onsen draw have the command’s original timestamp. A subsequent person message still goes directly to a ready stream.

## Startup history

- `http.rs` initializes `Seat.cmd2_history` and adds GET `/onsen/history` to `port_router`, made crate-visible for tests. The handler requires a conversation port and member. `onsen.rs` calls `cmd2_history::via_header` in `Member::request` to mark GETs in the scope of the member's hook query.
- Install the p10 S36 gate as `seat.cmd2_history.gate` implementing `cmd2_history::Gate`. Until then the node seat gate checks its existing accepted tokens. Install p2 S28–S29 as `seat.cmd2_history.reader` implementing `History`. Without a reader the route returns `chat_history failed: history reader unavailable`. The hook supplies via `hook`. Keep the MCP history via `tool`.
- In S28 call `remote_miss` for a restart-line 404 and add `remote_header` above a list. For the S29 local fallback call `Cutoffs::read(member, via).await` per query. Apply `after` to lists and prepend `header` using the specified chat or all in-scope messages. Use `detail` on the single local id with all same-chat rows, including quotes.
- With a drawn cutoff use the authenticated startup hook to request `GET /onsen/history?chat=18&limit=20` on the test member’s TG port (substitute the test chat). Check the UTC restart header and messages strictly after it. A later reply to an earlier id permits a hook lookup by id. Check that `chat_history` still sees both sides.

## Self-control

- `agent.rs` creates one `cmd2_controls` per agent at `spawn` and shares it with `Handle`. `open_turn` calls `prompt` for actual prompt ids. `publish` supplies current identity, status and live stream peer mappings to `Controls::publish`. Timers run only while a result is outstanding.
- `mcp.rs` calls `cmd2_self::list` in `handle` for the session-specific tool list and routes `self_control` through `mcp_call` before the generic refusal. Only a mapped conversation main can request a control. The POST uses `Member::request`. No local requester or authority is restored after restart.
- Set `handle.cmd2_controls.source` to an implementation of `cmd2_self::Source` from c3 and the status writers. Supply cached facts only. Require a unique registered model main, the tap's turn and last turn (watch only if no tap), and the latest public status view. Call `status_record()` after each status feed. Without the source, the branch uses the actor's main, observed real prompt, last turn and phase.
- In c1 A17 after take of a bare control with command, pass the original waiting JSON to `handle.cmd2_controls.taken(row.raw, &mut claim)`. Implement `SwitchClaim::switch_result` with c1 A5. Synchronously set the pending switch flag, keep its one claim on lease observations, report deferred, then map the future's true/false to completed/not_applied on that claim. This also handles validation failure. No separate outcome endpoint.
- Set `handle.cmd2_controls.slash` to a `cmd2_self::Slash` adapter for c1 A13 and c3 A49. Until installed execution returns false. Use member mode, local logging of the slash result only and no person hooks. For restart call `current.current(None, None)` immediately before restarting. For clear call `current.before_clear(pid, sid, will_type).await?` at each bound pre-type attempt in the shared queue. Return true only for a successful wrapper restart or verified clear. Failed execution cancels its pending attribution.
- On a test member with a registered main, open the TG MCP stream, wait for the peer mapping and inspect `tools/list`. During a real prompt use `self_control` with `{"command":"/clear","reason":"交接好了"}`. Check one Onsen acknowledgement, a held deferred item and no keys until final Stop plus 3000 ms with idle status. Verify one clear, one completed report, member attribution and no person Action. Repeat with a replacement prompt before execution and expect not_applied.

## Verification

- `cargo build --release` succeeded. The existing `watch.rs` deprecation warning remains. `cargo test --release` passed all 57 tests, including 31 c2 tests. The new Rust files pass `rustfmt --check`. The optional Clippy tool is absent from this toolchain.
- The tests use temporary project files, isolated SQLite stores, loopback servers, simulated keys and clocks, and test implementations of the shared interfaces above. No live agent or real tmux session was used.
- Ran `bench/bench.py <copied binary> 33 150 20 15` once in a fresh temporary directory. All 97 injected messages arrived once and finished. All 150 watches survived handover and were adopted after SIGKILL. The test ran in a separate process session with its cleanup commands scoped to that session. No processes remained there after cleanup.
