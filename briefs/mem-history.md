# mem-history: a telegram-http daemon's memory grows with its .lanes history and never comes back

Branch `codex/mem-history` from `main` @ 657b03b (1.59.52, live on all three machines since 2026-12-13 15:07Z). Version **1.59.53**. **No deploy: push the branch only. Hard stop: push by 2026-12-14 06:00Z.** Keep the suite green at every commit, and list anything you did not finish. Files are in `plugins/telegram-http/`.

## Why

On 2026-12-14 at 01:00 Taipei time the Mac mini (24 GB) ran out of memory: swap went from 19.0 to 21.7 GB, load hit 445, and the owner rebooted it by hand. He asked: 「是不是他有什麼bug竟然會如此佔記憶體而且是持續的？是不是他的記憶體管理之類的機制有bug？」

What was measured (netdata on the Mac mini plus `vmmap` on live daemons):

- Swap has sat at 17–19 GB since 12-11, so the box was already near the edge. The 1.59.52 release did not move total bun RSS or swap.
- Three minutes after the reboot, the daemons' physical footprint was very uneven. sandwich-master was at **1.0 GB** and nestor at **0.7 GB**; most others were near 100 MB. Before the crash, after about 2 h of running, the two big ones were at 1.35 GB and 0.85 GB. Chiron's separate 1.59.40 copy had reached 1.8 GB after 9 days.
- What separates them is the size of `.lanes`:

| agent | lanes in state | `.lanes` total | biggest files |
|---|---|---|---|
| sandwich-master | 5,410 | 125 MB | ledger.jsonl 48 MB, lanes.jsonl 18 MB, state.json 15 MB, routing.jsonl 13 MB |
| nestor | 2,747 | 78 MB | ledger.jsonl 28 MB, state.json 9 MB, lanes.jsonl 9 MB, routing.jsonl 9 MB |
| sonn, epeius | about 166 | under 1 MB | |

- `vmmap` puts nearly all of it in WebKit Malloc, the JS heap. It is not mapped files.
- Already ruled out, measured offline against the real files:
  - The 1.59.50–52 children view: 300 compositions over nestor's data, then GC, and the heap stays at 20 MB.
  - `WatchWork` with its first read of a 48 MB ledger: the heap stays at 2 MB.
  - Parsing all of sandwich-master's `.lanes` and keeping every object: heap 147 MB, RSS 289 MB.
- So most of the footprint is **high-water from allocation churn**, not live objects. JSC does not give the memory back. Suspects are code paths that read and parse whole history files repeatedly. `lanes.ts` `readJsonl` (around line 3607) reads whole files and is called from `lastRunFresh` (lanes.jsonl), `handBackBlock` (ledger.jsonl), `listLanes` (lanes.jsonl) and `openedBy` (routing.jsonl). Other whole-file reads elsewhere may matter more. **Find out by measuring; do not assume.**

## A. Reproduce on txmonster, measured

Copies of the two agents' `.lanes` are on txmonster at `~/memprobe/sandwich-master-lanes/` and `~/memprobe/nestor-lanes/` (700, private data). Copy them into your sandbox. Never write back to them, and never push them anywhere.

- Start the real daemon with `test-fixtures/tg-daemon.ts`, lanes **on**, with a copy of sandwich-master's `.lanes` as its lanes dir. Lanes must never start a real `claude`: use the fixtures' `no-claude.sh` or the fake lane binaries the lanes daemon tests already use. No network: no Telegram (the bot mock), no Onsen, no real mesh.
- Drive realistic traffic for at least 15 minutes: inbound mesh events routed to lanes, lane runs that start and exit, ledger rows, the main's hooks. Reuse what the lanes daemon tests already do.
- Sample the daemon's physical footprint every 10 s. On Linux use `/proc/<pid>/status` VmRSS plus `smaps_rollup`, and Bun's `heapStats` through a test-only preload that answers on a signal or a file trigger. Do it for **1.59.46 (22af278)** and **1.59.52 (657b03b)** with the same data and the same traffic, and put both curves in the hand-back.
- Find the top allocators. Use `Bun.generateHeapSnapshot()` from the preload at two points about 10 minutes apart and diff them by type and count, plus a per-path allocation count (wrap `readFileSync` and `JSON.parse` in the preload and count bytes by caller stack). Name the code paths with numbers.

## B. Fix

- No recurring code path may read or parse a whole history file (`ledger.jsonl`, `lanes.jsonl`, `routing.jsonl`, transcripts). Read from the tail with `linesBack` / `transcript-lines.ts`, keep a small index, or look the answer up from state the daemon already holds. A one-off at boot is acceptable only if it is bounded.
- Old lanes stay out of the daemon's memory. Closed or idle lanes whose last run ended more than N days ago (default 7, setting `LANES_ARCHIVE_DAYS`) move from `state.json` to an append-only `lanes-archive.jsonl`. Archive at boot and once an hour. Anything that needs an archived lane (`lanes_list closed`, a thread that comes back) reads it from the archive by id. Its thread, topic, anchor and memory must keep working: check every reader of `S.lanes` / `S.threads` and say in the hand-back which ones you changed.
- Journals rotate. When `lanes.jsonl`, `ledger.jsonl` or `routing.jsonl` passes a size (default 8 MB, setting), the older part goes to a dated `*.YYYYMMDD.jsonl` next to it, never deleted. Readers that need history (`ledger_query` over a day, digests) read the rotated files by date. List every reader you touched.
- After the fix, the same 15-minute run on the sandwich-master copy must show the daemon's footprint settling, not climbing, and well below 1.59.52's. Put both numbers in the hand-back.

## Tests

- Unit tests for archive, lookup by id and rotation. A lane archived and then addressed again by its thread works exactly as before.
- A test that fails if any of the named recurring paths reads more than a bounded number of bytes from a history file per call. Count bytes through the fs layer.
- The full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`.

## Hand-back

- The branch pushed.
- The two measured curves for 1.59.46 and 1.59.52 before the fix, the curve after, and the top allocators with numbers.
- Per part, done or not done.
- The suite's numbers.
- Every reader of lanes state or history you changed.
- Last commit: `git rm briefs/mem-history.md`.
