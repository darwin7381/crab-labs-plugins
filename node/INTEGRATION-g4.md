# g4 · lane ledger A70–A91

## Interfaces

All modules below are children of `lg4_core`. Give them the rows of **one seat** in journal sequence order. Apply the returned `Effect` values in order inside the owning lane task. `Ledger`, `Run`, `Route`, `Logos` go to g1's appenders. `Open`, `Note`, `Add`, `Set`, `Inbound` go to the event store, preserving the optional seen bit. `Save` commits the shared snapshot. Enqueue, report, gate, exit and terminal work belong to the router, claim and run owners. Keep these operations off the main actor. This branch has no implementation of those writers.

## Completed sheets and live wiring

- A70 → `lg4_cards.rs::handoff`. At lane handoff_main pass the current token, lane, event, arguments, A65 attention and A52 receipt / bound-Call facts. Implement `Handover` with g3's A66–68 request, transfer, blocked-fact and interim operations and g1's indexed actions. Missing history gives the unavailable line. Feed mailbox_open attempts and same-matter refusals from g3 into the token.
- A71 → `lg4_cards.rs::waiting, View::{render,read,context}, with_mailbox`. On the first accepted, context-bearing main hook use with_mailbox with the watch context. On digest creation pass only the returned cards to g1. No marks on a context read.
- A72 → `lg4_digest.rs::Digests::{boot,observe,offered,bound,cut}`. Install one observer at g1 boot on the active messages and waiting events. Call offered after the main offer, bound after binding with the outbound map and read confirmation callback, cut on the wall with cut items and current rows. Pass shown versions from g1. No batch timer in take.

## Hooks and storage

- `main.rs` declares `lg4_core`.

- `config.rs` appends `lanes_mailbox_read_ms` (4000), `lanes_tz` (Asia/Taipei), `lanes_tz_label` (UTC+8). `store.rs` creates `lg4_mail_events(agent,body)` for the inbox-private FIFO, importing the old inbox mail-events.json once if present.
- `http.rs::Node::start` creates Seat.lg4_mail and its weak retry task using the port values already read by Node. port_router adds POST /lanes/mail-waiting and /mail/decide on the inbox role with Node::seat checks. port_health includes mailbox_decide_listed on tg.
- `tools.rs::list` adds the existing tg schema. `mcp.rs::handle` records main listing time and dispatches mailbox_decide on tg/all after main authorization. `inbox.rs::call,send` invoke sent, deadline and sent_note.

## Decisions

- A73 → `lg4_decision.rs::rules, master_off, route, checked`. Have r1–3 apply rules before matching and call master_off before that fallback, route on mail_event with g1's event rows, `Owners` (thread/lane lookup, g2/g3 rotation, summary, busy) and resume age 86400000 ms by default. Apply MeetAnswer through p8 S31, CheckMail asynchronously via g3 A58 and append checked on return. Pass decided to each queued run.
- A74 → `lg4_decision.rs::due`, `lg4_mail.rs::deadline,sent,sent_note`. Replace body_deadline (None) with g3 A56 using only body, sent_at/created_at and zone. Replace sent_routes (empty) with the route reader using the original limit. Retain sent_note when merging S21 sender text.
- A75 → `lg4_decision.rs::event`, `lg4_mail.rs::Queue::{open,emit,drain,tick}, Mail::start`. Configure both agent ports. The FIFO posts to the tg router's /lanes/route after 15 s then each 60 s and before new decisions. Until the router supplies that endpoint, successful decisions say queued.
- A76 → `lg4_mail.rs::Mail::decide,decide_http,validate,record,mcp_decide`. Replace main_mail_handled (no-op) with p8 S31. Set the agent's credential_file, workspace and inbox_port + tg_port with onsen_base. Initialize and list tools on the registered main tg session. Check /healthz and use mailbox_decide with the integer id of an undecided test card, decision as_recommended, then verify a single continuation. Repeat only with a disposable fixture to check a rejected decision.

## Renewal and prompts

- A77 → `lg4_renew.rs::command,brief,changed`. Have c4 dispatch authorized /main commands on the lane task with the seat's .lanes directory, g1 snapshot and a `Main` implementation for the registered pid, snapshot writer, ledger, g1 saved handoff preview and activity list, targeted carry enqueue via tg, end and tools-changed callbacks. Call changed on generation transitions. Verify the new session id in run/renew is the sole carry target. Only try this on a disposable main, as it retires the previous pid.
- A78 → `lg4_prompt.rs::system_file,identity,update,context,boundary,main_now,others,main_rules` and `lg4_words.rs`. Provide the seat's home, workspace, g2 memory directory, g1 appendable paths, A80 limits and A90 chat at lane start. Use system_file for the kind and store the updated lane card_hash in the shared snapshot. The SHA-256 fingerprint uses the system libcrypto on Linux and CommonCrypto on macOS.
- A71 hook wiring in `http.rs::hook,main_event` calls `lg4_mail::context_hook,hook` for seats with an inbox port. `agent.rs::on_hook` marks accepted prompts with a skipped HookEvent field. The HTTP task appends context on startup, clear (without mailbox), compaction or the first resumed prompt. Replace `watch_line` (empty) with the watch provider. Merge the rules_shown guard with the main journal's same-session flag. Keep network work off the actor.

## Outstanding

A79–A91 are in progress.
