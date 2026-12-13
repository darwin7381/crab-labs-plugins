# watch-ctx: context, compactions and model refusals a supervisor can see (connector side)

Branch `codex/watch-ctx` from `sonn/rel-1551` @ ae9e0e7 (1.59.51: full suite 2641 pass / 0 fail; 25/25 against a real fleet-core 0.44.6). Version **1.59.52** (`package.json`, `.claude-plugin/plugin.json`). **No deploy: push the branch only. Hard stop: push by 17:30Z today (2026-12-13).** Suite green at every commit; what is not finished is listed in the hand-back. Files are in `plugins/telegram-http/`.

**Read `briefs/watch-ctx-contract.md` first.** It has the why, the owner's rules, every field name, the two real record shapes and the wait words. The server side is a separate branch (fleet-core `codex/onsen-ctx`) written to the same contract; do not touch fleet-core.

## A. `work` gains the context and compaction keys (feature `work.context`)

- `watch-work.ts`: `context_limit`, `context_pct`, `context_at` from `~/.claude/quota-live/<session_id>.json` (read only `session_id`, `context_window_size`, `context_used_pct`, `context_at`; anything else in that file is account usage and must never be read into a value, a log line or a test fixture). The directory is overridable for tests the way the module already takes its other paths.
- `compactions` from the session transcript's `compact_boundary` records. Count them without reading a whole large file into memory each beat: the module already reads backwards in bounded chunks (`linesBack`) and keeps per-file state (`Commitments` folds only new complete lines); fold boundaries the same way, keyed by file id, so a 50 MB transcript is scanned once and then only its growth.
- `session_start_by`: in `channel-bot-control.ts` / `model-control.ts` the /clear that came through Onsen's control path knows its sender. Record `{session_id_before, by, at}` in the daemon's state dir; when the next registration for that main has `source: clear` within 2 minutes, `session_start_by` = that sender. A /clear typed locally (no record) → null. Survives a daemon restart (file, not memory).
- `doing.kind: 'compacting'` already exists (screen status). Check that a main mid-compaction reaches the observation as `doing.kind = compacting`; if it does, change nothing and say so in the hand-back.

## B. Blocker `model_refused` (feature `blockers.model_refused`)

- From `model_refusal_no_fallback` records, per the contract: active while the newest refusal is newer than the newest genuine assistant reply (use `liveness.ts`'s own definition), `count` since that reply, `last_at`, `category`; `activity` = `stuck` while active.
- Where the session's blockers are built today (`screen-status.ts` `blockers`, through `onsen-status.ts`): add `'model_refused'` to `BlockerReason`; the extra keys `count`, `last_at`, `category`. Lanes on and lanes off, main and lane sessions.
- It must not raise the main's own stuck alarm or any message to anyone: this is a fact on the status, not an event (the owner: nothing is pushed). Check `lanes-main.ts` WO-177 一 (a blocker the record names → no stuck episode) still holds for it.
- Never the explanation text, the request id or the refused message.

## C. Wait words `context[:PCT]`, `compacted`, `refused`

- `watch-wait.ts` `conditions()`: accept the three words (error message lists them); `evaluateWait` hits per the contract; `stuck` also hits on `refused` (the hit says `refused`). `compacted` compares against what it saw at the wait's start.
- Server 400 on a new word → evaluate it locally from snapshots, exactly like `offline` today.
- `watch-tool.ts` description, `bin/agent-watch` help, the CLI's exit codes unchanged.

## D. accepts and the view

- `onsen-accepts.ts`: feature names `work.context`, `blockers.model_refused`; `forWire` drops the new `work` keys / the new blocker when the server does not accept them (bytes as 1.59.51).
- `watch-view.ts`: member line `ctx 82%`; `⛔ 被模型擋下 N 次 HH:MM` first on the line while active; `--detail` line per the contract. No percentage when `context_pct` is null (never compute one from tokens).

## Tests (real shapes from the contract)

- A transcript with 2 refusals then no reply → blocker count 2, since = first, activity stuck; then a genuine reply → gone.
- A transcript with 3 `compact_boundary` records (auto, manual, auto) → count 3, newest's trigger and tokens; growth after the first read is folded without rereading.
- A quota-live record for another session → nulls; one with the three keys → carried as given; one that also has `seven_day_pct` → that key appears nowhere in the observation, the wire or the view (assert on the serialized bytes).
- /clear through the control path then a `clear` registration → `session_start_by`; a local /clear → null; a daemon restart in between → still set.
- Wait: `context:60` hit; `compacted` hit only on growth after start; `refused`; `stuck` waking on `refused`; the 400 fallback for each word.
- accepts off → wire bytes equal 1.59.51's for the same input.

## Hand-back

The branch pushed; per part done / not done; the suite's numbers (`TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`); one real `agent-watch <name> --detail` line from a run against fixtures with every new field set; last commit: `git rm briefs/watch-ctx.md briefs/watch-ctx-contract.md`.
