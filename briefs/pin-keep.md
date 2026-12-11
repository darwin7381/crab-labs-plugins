# pin-keep: a status message that is no longer pinned keeps being updated

Branch `codex/pin-keep` from `codex/onsen-watch` @ 33bf075. Paths under `plugins/telegram-http/`. No version bump (it is merged into 1.59.49); a CHANGELOG section headed `Unreleased — pin-keep`. **Hard stop: push by 16:50Z today (2026-12-11).** Suite green at every commit. Touch only `onsen-visible.ts` (class `StatusPin`), its tests, and the bridge's use of it if a signature changes (`telegram-bridge/agent.ts`): another codex call is working on `codex/watch` in other files.

## What happened (read from the live bridge on the Mac mini, 2026-12-11)

Joey TG sonn:9338 (15:53Z), verbatim: 「你現在釘選的狀態似乎跑掉囉，agent明明在動你卻顯示閒置／這個狀態咧壞了」.

- `StatusPin.pump` (about lines 414–421): before an edit, at most once a minute, `getChat(chat).pinned_message?.message_id`; `if (s.pinned && pid !== s.message_id) return this.stop(chat, s, 'unpinned')`. `stop` writes `status-pin-off-<chat>.json` and from then on nothing is sent or edited in that chat until someone deletes the file.
- The bridge log: `2026-12-09T08:37:13Z sonn: pin check in chat 1828173984: Telegram says message 7984 is pinned`, then `09:27:47.080Z … Telegram says nothing is pinned (the status message is 7984)` → `status message 7984 … was unpinned by Joey: no status message there any more`. The same second the same happened in the test account's chat (6736970916), which Joey does not operate.
- 23 of 30 members were turned off this way in Joey's chat between 12-09 06:36Z and 12-11 15:51Z, one at a time, every one with `why: unpinned`. The bridge itself never calls an unpin method. What made Telegram answer 「nothing is pinned」 is not known.
- Effect: the old status message stayed in the chat with the text it had that minute (an agent shown idle for two days while it worked), and nobody was told.
- Removing the marker file by hand made the bridge send and pin a new status message, and its next pin check found it pinned.

The rule today (1.5x CHANGELOG, WO-145 point 5): 「Joey unpins or deletes it = he does not want it」, also when he pinned another message after it. The button 「不要顯示這則」 under the message is the explicit way to turn it off.

## What to build

1. Not being pinned no longer turns the status off. `stop(…, 'unpinned')` goes away. When the check says the status message is not the pinned one:
   - nothing is pinned at all: pin it again (`api.pin`), once; remember when (`repinned_at` in the saved slot). If a later check finds it unpinned again within 24 h of that re-pin, stop pinning it (`pinned: false`, `pin_given_up: true`) but **keep editing it**. After 24 h one more re-pin may be tried.
   - another message is pinned (Joey pinned something newer): leave the pin state alone, keep editing.
   - In every case the text keeps following the status. One log line per change of pin state, not one per check.
2. The status is off in a chat only when: the button was pressed (`dismissed`), or an edit is refused because the message is gone (`deleted`). `deleted` is not final either: the next status change sends a new message and pins it, unless the off marker's `why` is `dismissed`.
3. Existing markers: at start, a marker whose `why` is `unpinned` is ignored and removed (one log line naming the chat); `dismissed` markers stay in force. `deleted` markers written before this version are treated as in 2.
4. `getChat` failing keeps its present handling (checked again later).

## Tests

- Unpinned → re-pinned once, edits continue; unpinned again within 24 h → not re-pinned, edits continue; after 24 h → one more try.
- Another message pinned → no re-pin, no stop, edits continue.
- The button → off, nothing sent; a restart keeps it off.
- Edit refused 「message to edit not found」 → a new message is sent and pinned at the next change.
- A start with an `unpinned` marker → removed, the status is sent again; with a `dismissed` marker → still off.
- The existing StatusPin and bridge tests, changed only where they asserted the old 「unpinned = off」 rule (list each one you changed and why).
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `codex/onsen-watch`.

## Hand-back

The branch pushed; what changed in the rule in three lines; the tests changed; the suite's numbers. Last commit: `git rm briefs/pin-keep.md`.
