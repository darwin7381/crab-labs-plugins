# w/s1 · area-screen-status.md

All modules below live under `node/src/scr1_/`.

| Sheets done | Entry points |
| --- | --- |
| A1 | pane.rs — PaneReader::own, look, fresh, own_look_for, snap, parse, strip_ansi |
| A2 | screen.rs — region_parts, screen_activity |
| A3 | screen.rs — row_style, input_typed, menu_options |
| A4 | screen.rs — screen_facts, usage_notice |
| A5 | screen.rs — Parts::hash_lines, screen_hash, raw_hash |
| A6 | settings.rs — Manifests::prepare, helper_settings, with_account, list_args |
| A7 | registry.rs — SharedCli::for_agent, read, cli_entries, run_cli |
| A8 | registry.rs — Registry::note, confirmed_clear, inputs, last_activity |
| A9 | facts.rs — Allow::person, DeliveryFacts, handled_here, CallFacts |
| A10 | tap.rs — Tap::journal, turn_facts, trigger, thread_kind |
| A11 | tap.rs — Tap::main_event, shared, turn_detail, running_lane, queued_joey |
| A12 | program.rs — status_of, compute |
| A13 | judge.rs — parse_fleet_config, apply_fleet_config, Live, claude |
| A14 | judge.rs — key, parse_questions, QuestionFile, Verdict::validate |
| A15 | judge.rs — read_answers, Read::decide, verdict, exceptions, contradiction |
| A16 | diagnostics.rs — log_dir, redact_regions, Logs::bank |
| A17 | diagnostics.rs — Request::ask, Logs::evaluate and settle |
| A18 | reader.rs — Reader::active, sample, program_changed and runtime.rs — Runtime::start, look_now |
| A19 | reader.rs — maybe_ask, complete, selected, holds, for_look, health and runtime.rs — record_of, pane_record, finish |
| A20 | view.rs — record_view, publish_view, cleared_limit, Since::at |

A21–A25 remain in progress in this checkpoint.

## Integration

- src/main.rs declares scr1_. No other existing-file hook, or table yet.
- On Linux link against the installed PCRE2 8-bit runtime (libpcre2-8.so.0) and libcrypto. On macOS make libpcre2-8 available on the linker path. The hash functions use CommonCrypto there.
- Run `cd node && cargo test --release scr1_`. Share one PaneReader per agent for its configured tmux. The picker reads fresh(1000), the wall probe fresh(250), and a press uses own_look_for with the exact own target. None of these calls belongs on the delivery path. The automatic reader will land with A18.
- AgentConf additions in config.rs are lanes_agent, lanes_dir, onsen_registry_cli, onsen_claude_bin, onsen_shared_dir, onsen_sessions_dir, onsen_peer_lookup and onsen_registry_first_check_ms. Switches use strings. The existing workspace and tmux identify the owner.
- RegistrySource and NoRegistry are the interface and absent answer for p1/p2/p5 and lanes. Start after lane boot on the conversation side. Supply S9 regEntry to cli_entries, S32–34 selection, watcher, process and Streams, S3 background count and S4 peer lookup. A changed registry kicks the feed and lanes. Give confirmed_clear the exact cached Arc on acknowledged clear and call stop on shutdown. The shared listing uses the installation's existing agents-cli files.
- SecretSource and Unavailable isolate credential access under rule 6. The current Member reads a single printable Onsen credential only. Sonn must supply a Member-backed settings provider for populated account pins and Typesafe key files. No credential file is read by s1. Empty pins keep bare argv. Provide the same settings path to the duty model from its owning workspace.
- config.rs adds onsen_stuck_s and onsen_call_state. agent.rs appends tool_timeout_ms and interrupted to HookEvent.
- Journal and NoJournal are the lanes interface and absent answer. Attach Tap::journal to committed rows in order, with the M2 generation, event threads, thread aliases and Call lookup from lanes. Pass queued and offered pending msg rows only on the tg main. Assign facts.changed to the feed kick. In c1, supply the command answering scope to handled_here. In o2/o3, use album and delivered for tracked intake. CallFacts::find_run takes the client lookup. Take mode never sends independent delivery or Call reports.

- Added optional AgentConf fields crab_labs_plugins_env, lanes_log_root, jev_screen_questions, typesafe_key_file, typesafe_api_key, typesafe_base_url, typesafe_default_model, jev_screen_poll_ms, jev_screen_timeout_ms, jev_screen_max_per_min, jev_screen, screen_judge, onsen_observation, lanes_mention_cards, onsen_inbound, onsen_agent_rows, onsen_verdict, onsen_work and onsen_job_rows. Keep secrets out of diagnostics. File-backed live switches refresh together from the fleet switch file. A supplied value, including an empty string, wins. Diagnostics and the external log-dir pointer retain the lanes paths. No SQLite tables added.
- config.rs adds screen_registry_grace_ms. agent.rs spawn initializes the shared Hub on Handle and Agent. publish adds screen_session to Status. Agent::on_hook calls Hub::main_event before PID checks. Agent::on calls Hub::note_peer for a current StreamPeer and Hub::stop on EndStreams. All actor calls enqueue or set a flag. http.rs Node::start shares the manifest warning set and starts the per-member Hub. health appends screen_status from Hub::snapshot.
- Use handle.screens.get() for Runtime, subscribe() to kick s2 and read(true) for fed selections. Use current_status for an on-demand view without the registry-idle clock. Wire c3 to pane_record and s2/s3 to pane and record_of for the exact own look. Set officer commands with set_claude_commands. The live adapter starts with NoRegistry and Unavailable until merged with the providers described above.
