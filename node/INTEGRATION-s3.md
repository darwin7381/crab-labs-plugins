# s3 integration for w/s3

All module paths below are relative to `node/src/scr3_screen/`. `main.rs` declares `mod scr3_screen`. All timers and waits run outside the delivery actor. Run `cd node && cargo test --release scr3_screen` to exercise the fakes.

## A51–A52

* A51 → model.rs, `binary`, `ask_cli`, `parse`, `check_do`, `fixed_keys`. AgentConf adds optional `duty_officer_claude` for the executable. A6 (s1) supplies the workspace main helper settings path. Without a pin the command omits --settings.
* A52 → press.rs, `press_keys` and `wait`. Supply the s2 A47–A50 implementation of `Pane` (mod.rs), including its fresh look, notice and hint flags, per-pane switches, attendance time, tmux calls and redaction. Defaults decline input and hide text. The tests use a fake executable in a temporary directory and virtual time for pane movement.

## A53–A55

* A53 → asks.rs, `new_ask`, `load`, `deliver`, `open_action`, `reference`, `permission`. Keep the shared duty-officer ask JSON files used by the rulings tool under ~/.claude/duty-officer/ask. Use officer.rs `Actions` with s2 A36–A40, including pending-key shared permission adoption, late callbacks and permission grace on cancel. A missing Actions adapter returns no pane.
* A54 → asks.rs, `ask_joey`, `raw_ask`, `numbered_menu`, `program_ask`. A47 supplies the shared directory, config, log and recipients via `Duty`. raw-last uses its existing machine mtime.
* A55 → asks.rs, `cancel_orphans`, `ask_of_action`, `open_ask_for`, `close_gone`, `rearm`, `rearm_lanes`. Wire A35 to open_ask_for and A45–A46 to Duty::rearm_picker. The connector has no Telegram copies. Exercise by rearming an open question twice, then restarting and checking the old Action was cancelled once.

## A56–A57

* A56 → answer.rs, `ruling`, `mail_ruling`, `Mail::send`. AgentConf adds optional `duty_officer_rulings_to` (chiron), `fleet_core_base` (https://core.kbro.ai), and `channel_inject_token` for A61. onsen.rs makes `Member::credential` crate-visible for the duty User-Agent. Use only that reader for both the member and ~/.config/mesh/duty-officer.credential fallback. Unacknowledged mail goes to the shared ~/.claude/duty-officer/rulings-unsent.jsonl. Loopback tests exercise 201 and 503.
* A57 → answer.rs, `on_onsen`, `settled`. Pass the s2 resolver future and use the returned applied bit. A repeated control replays the saved disposition without a second key sequence. Test by answering twice on the same pane and verifying the closed metadata.

## A58–A60

* A58 → control.rs, `parse`, `separate`, `given`, `apply`, `wait_for_switch`, `post`. http.rs Node::start installs Controls before starting the connector. port_router adds POST /onsen/action (conversation only, Node::seat gate). agent.rs adds Handle.controls and its spawn initializer. Handle::waiting dispatches only controls through separate, before queuing ordinary rows untouched. connector.rs observe uses with_held while controls are outstanding. store.rs adds scr3_switch(agent,item,claim,pending_switch) for pending verification. Member handles take and durable report. No /applied request is sent.
* Replace control.rs Local's empty `Routes` and `Pane` implementations in install with s2's Actions, permission, picker, keyboard, clear and resolver callbacks, c2/s4's member-control accept, and the shared claim ledger's cancel_deadline. If a merged receiver already takes controls use given with the returned claim once, removing the duplicate take hook. The stand-in declines unknown controls. With those adapters connected, submit an Action control through Onsen, check completed or not_applied, and verify one set of keys.
* A59 → judge.rs, `record_press`, `program_press`. Supply Actions::pressed and pressed_permission. A60 → judge.rs, `handle`, `judge`, `call_model`. Supply Duty::bundle (A50, use Look.full or capture 60 lines), rules, budget, pin and event sink. Keep the model override absent to run the CLI. Test a disabled or dry pane before enabling real key input.

## A61–A63

* A61 → tick.rs, `refusal`, `refusal_gone`, control.rs `Local::send_alert`. Supply the node's btcc_base and the alert-enabled agent's channel_inject_token through existing deployment configuration. A third eligible picker within 30 minutes should alert once, with no further key or notice before the picker disappears.
* A62 → tick.rs, `start`, `tick`, `poll`, `step`. control.rs install starts the officer. Duty::targets, enabled, claim, release, owner, transcript_mtime and Pane::look are the s2 adapters. The default target set is empty. The A47 provider must create the shared duty directories. Enable one pane with dry_keys first. Check a stalled switch_confirm takes the program rule and a usage limit is left to the wall probe.
* A63 → trust.rs, `state_file`, `start_state`, `after_launch`, `watch`, `internal`. main.rs run dispatches the internal trust-watch subcommand before loading node.toml. The launcher writer should call after_launch after starting the TUI with the A6 launch plan, healthz, snapshot, AgentConf.fleet_launch_tmux optional path and background flag. The detached child receives the resolved binary. Check the trust result under the manifest's state path, default .fleet-launch/state.json. No ordinary reader presses a trust key.

## A64–A66

* A64 → limit.rs, `registered`, `Control::pin`, `pane`, `send`. Construct one Control per configured conversation tmux session. Adapt BoundIo::main to A8 with live model peers and the lanes generation, parent to c3's process facts and capture to A1. Supply Snap fields from A2–A4 (prompt regions, menu options, first dialog option offset and display width, typed and busy flags). Missing facts return no capture.
* A65 → limit.rs, `model_screen`, `dismiss`, `choose`, `close`. Use the same binding for the c3/s4 model controller. Passive watch calls pane only. Concurrent wall dismissals join on pane id.
* A66 → menu.rs, `Publisher::start`, `owner`, `pick`, `inspect`, `sentence`. Retain Publisher in the tg lanes owner while an A43 picker is installed. Check ~/.claude/lanes/menu-owner/<session>.json every 30 seconds. Connect Picker capture to A1 fresh(250), detect to A43, control to A65, rearm to A55 rearm_lanes, event/warn to the redacting lanes log and ledger to the router ledger. In the cleared wall probe call inspect(Some(picker), true), recheck readiness, and journal returned text as wall_menu only if asks is false. No direct tellJoey in take mode. On a paid-only test menu check resurfaced and zero keys.
