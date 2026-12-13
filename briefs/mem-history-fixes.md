# mem-history-fixes: the review findings on 1.59.53 (1.59.54)

Branch `codex/mem-history-fixes` from `main` @ a8875aa. That is 1.59.53, your memory fix from Call 17781, live on all three machines since 2026-12-13 19:53Z. Version **1.59.54**. **No deploy: commit on the branch; Sonn pushes after review.** Files are in `plugins/telegram-http/`.

An independent review of 1.59.53 found no way to corrupt or lose `state.json`. It did find six things to fix. Each finding below gives its file:line on a8875aa, the failure, and the expected fix. The reviewer's reproduction scripts are in `briefs/review-repro/`: a two-process SQLite lock (`busy*.ts`), statement reuse (`proxy-ops.ts`), the state fuzz (`fuzz-state.ts`) and the benchmarks. Turn the relevant ones into tests that fail on a8875aa and pass on your fix.

## 1. Rollback has to be possible (highest)

Rolling back to 1.59.52 works, but 1.59.52 never reads `lanes-archive.jsonl` or the rotated `*.YYYYMMDD.jsonl` files. So after a rollback:

- Joey's message in the topic of an archived worker goes to the main instead.
- A ticket whose worker is idle and archived opens a duplicate worker and topic.
- An archived keyed thread gets created again.
- `ledger_query`, `handBackBlock`, `lastRunFresh`, `openedBy`, the close times in `listLanes` and the watch commitments only see rows written after rotation.

Ship `tools/lanes-unarchive.ts`, run with the daemon stopped. It must:

- refuse to run while the daemon's pid is alive;
- merge the newest archive record per id back into `state.json`: the lane, `archived_thread.value`, `thread_sent` and `thread_keys`;
- concatenate the rotated segments and the live file back into each `*.jsonl`, in order;
- keep a backup of everything it replaces;
- be idempotent.

Test: archive and rotate a fixture with 1.59.53's code, run the tool, then load it with 1.59.52's reading code (the old readers, through a test harness). The lanes, the threads and the full ledger history must come back as they were before archiving.

## 2. A lock clash can stop the daemon from starting

- The archive index's SQLite has no busy timeout and uses rollback-journal locking (`lanes-archive.ts:53`).
- The inbox daemon opens it read-only on every children-view read (`children-daemon.ts:111`, `lanes-archive.ts:34`).
- The archive constructor always commits a write (`lanes-archive.ts:89`), so it fails at once with `database is locked` when a reader holds the file.
- `loadState` opens the archive without a try (`lanes.ts:997`), so `lanesInit` aborts and the daemon does not start. Rotation and history setup at `lanes.ts:327-330` have the same problem.

Fix:

- Use WAL plus a busy timeout, as `journal-index` already does.
- Skip the commit when there is nothing to write.
- Wrap the archive and history opens. A failure sets the bad index aside (rename it, never delete it) and rebuilds it. It must never abort startup.

Test: two processes, one holding a read while the other starts.

## 3. Two reads of the archive list at once can skip or repeat rows

`bun:sqlite` `db.query` reuses one statement per SQL text. `archive.summaries()` and `archive.threads()` (`lanes-archive.ts:147-153`) are generators that `statusJson` pauses mid-iteration (`lanes.ts:929`, `:9389`). Any other listing meanwhile restarts the statement, and on bun 1.3.11 the second read starts mid-way and skips rows.

Readers affected:

- the `writeAnchor` collision set (`lanes.ts:8534`): two workers can get the same anchor file;
- `findLane`, `listLanes`, `/lanes`;
- the handover brief;
- the handshake count.

Fix: a fresh `db.prepare()` per iteration, or collect the rows before yielding. Test: an interleaved iteration.

## 4. The thread saving is undone on the Mac's real settings

`~/.config/crab-labs-plugins/env` sets `LANES_WAKE_DECIDE=*`. With that on:

- `syncThreads()` runs inside every `saveState()` and walks every thread (`lanes.ts:1586`), which pulls every thread row (and its `thread_sent`) back into memory on the first save.
- `threadOwner` does one SQLite lookup per save for each live thread whose owner lane is archived (`lanes.ts:1269`, `:903`): 77 threads for nestor, 22 for chiron.

Your replay ran with Onsen off, so it did not cover this. Fix: walk stored summaries, or keep a set of changed threads. Re-measure with `LANES_WAKE_DECIDE=*` on the sandwich-master copy (`~/memprobe/`) and put the numbers in the hand-back.

## 5. Disk only grows

- Rotated journals are kept forever (`journal-files.ts:27-36`). That stays: they are the audit trail.
- The journal index stores full ledger text and refs (`lanes-history.ts:41-42`): 91 MB of index for 162 MB of journals on the Mac mini, 57.9 MB for sandwich-master.
- `lanes-archive.jsonl` is append-only and each hourly sweep re-appends any revived-then-re-archived lane.

Fix:

- Compact the archive: keep the newest record per id, rewritten atomically with a backup.
- Index only what lookups need, or cap it with a rebuild-on-demand path.
- `PRAGMA synchronous=NORMAL` on rebuildable indexes.
- Report the before and after sizes on the sandwich-master copy.

## 6. A broken archive or saved-rows file throws instead of falling back

- `lanes-archive.ts:18-27` and `:131-144` throw on an index mismatch, a missing file or bad JSON, and the exception escapes `laneById` / `threadById` into event routing.
- An object or array field in an indexed record throws during an index rebuild in the constructor, and that is fatal at startup.
- When reading the private saved-rows file fails, every later `writeLaneState` fails as well, and nothing shows it except a log line.

Fix: catch and log; treat as not found; rebuild the index; fall back to a full state write. Test each of these.

## Nits (do them)

- `topicLine` `String(l.topic) === String(k)` again (`lanes.ts:5966`).
- `findLane` matches ids case-insensitively again (`lanes.ts:8939`).
- Freeze the views `stateView` returns.
- `appendJsonl` must not log "append failed" when only the index sync failed.

## Tests and hand-back

- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`. Give the numbers, plus the new tests and their before/after.
- Re-run your sandwich-master replay with `LANES_WAKE_DECIDE=*` and give the numbers.
- The commit list and per-item done / not done.
- Last commit: `git rm -r briefs`.
