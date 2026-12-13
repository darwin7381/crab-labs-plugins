# mem-history-fixes round 2: downgrade safety and compaction order (still 1.59.54)

Branch `codex/mem-history-fixes` @ fe84f34 (your round 1). An independent verification confirmed all six findings and the four nits are fixed. It also reproduced two new problems and three leftovers. Fix them on this branch; keep the version 1.59.54 and add CHANGELOG lines under it. **No deploy; Sonn pushes after review.** Files are in `plugins/telegram-http/`.

## 1. Going back to 1.59.53 breaks startup (blocker)

1.59.53 is live on ~50 daemons, so a downgrade from 1.59.54 to 1.59.53 is the realistic rollback. Reproduced: after one 1.59.54 boot plus one new ledger line, 1.59.53's `lanesInit` throws `table ledger has no column named ts` from `prepareLaneHistory`; that call is unwrapped in 1.59.53 and `server.ts:4395` is not in a try, so the daemon does not start. Deleting `journal-index.sqlite*` first, or running the rollback tool first, avoids it.

Fix so a plain downgrade needs no manual step: give the new index schema its own file name (e.g. `journal-index.v2.sqlite`), build it from the journals when missing, and leave the old file for older versions (delete the old file only if it is older than 14 days and the new one is healthy, or not at all). Test: boot 1.59.54 on a 1.59.53 fixture, append, then boot real 1.59.53 code (`LANES_15953_DIR`, as your rollback test does) and check it starts and reads history. Update `docs/mem-history.md#rollback` to cover going back to 1.59.53 and to 1.59.52.

## 2. Compaction reorders thread keys

Reproduced (`lanes-archive.ts:181` with `:236`): T1 (closed, key K) archived with lane A; T2 (open, same key K) archived with lane B; lane A archived again without its thread. Before compaction `threadKey(K)` → T2; after → T1. `threadByKey` then treats K as free because T1 is closed, so a new item on K opens a duplicate thread. Fix both: compaction keeps the original relative order, and the key lookup prefers a non-closed thread (newest first) over a closed one. Test with that exact sequence.

## 3. Leftovers

- `handBackBlock` (`lanes.ts:2917`) can throw from the offset-based ledger read (`lanes-history.ts:142`, missing or replaced segment) after the hand-to-main step was accepted (`:7512`). Catch, log, fall back to rebuilding the index or to a block without history; never throw out of `handBackBlock`.
- Ledger-index migration race between the Telegram daemon and the inbox daemon (same state dir): `DROP TABLE ledger` without `IF EXISTS` and the check outside the transaction (`lanes-history.ts:35`). Make the migration idempotent and done inside one `BEGIN IMMEDIATE` transaction; never rename an index another process may hold. (With item 1's new file name this may become simpler.)
- `tools/lanes-unarchive.ts`: the "daemon alive" check passes when no pid file is found (`:12`), and the default path (`:77`) is wrong for the channel bot layout. Require the state dir explicitly; refuse when no pid file is found unless `--no-daemon-check` is given; detect a live daemon also by the port in the state dir if there is one. A torn last line in `lanes-archive.jsonl`: skip it with a warning, as the daemon does, instead of refusing.

## Hand-back

New tests per item (fail before, pass after); the related test files; the full suite (`TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`) numbers; commit list; last commit `git rm -r briefs`. Never open credential files (.env, *.credential, auth.json, .secrets, mesh-credential, .telegram-state).
