# watch-next: what the desk supervisor still pays for (connector side)

Branch `codex/watch-next` from `sonn/rel-1550-wip` @ 0a5f4bf (1.59.50 as it will be released: full suite 2624 pass / 0 fail; 23/23 against a real fleet-core 0.44.5). Version **1.59.51**. **No deploy: push the branch only. Hard stop: push by 20:50Z today (2026-12-11).** Suite green at every commit; what is not finished is listed. Files are in `plugins/telegram-http/`.

An independent pass mapped the supervisor's requirements page (49 rows) against 1.59.50: 14 met, 16 partly, 16 not, 3 out by the owner's rules. These three parts are the costliest of what is left, in his own incidents.

## A. An agent is told, once, which of its background commands died with its restart

His words (item 3): 「成員重開或換帳號時，死掉的背景程式列出來」. 12-10 03:27Z: he hit a limit, the owner switched his model (a restart with `--continue`), **23 watchdogs on real-money lines died with the old process and nothing told him**; he found out six minutes later by running `ps` himself. 12-09: the same, 21 of them, 8 minutes.

The data exists since 1.59.50: `children-shells.ts` marks a command launched before its owning process started as ended at that start (`ownerEnd`). Nobody is told.

- `Child` (shell rows) gets `ended_by?: 'owner'` when the end is `ownerEnd` (not a task return, not a turn end).
- When the cold scan for a main's **new process** has reached the tail (`shells_scanning` false) and it found commands that ended with the previous owner: one note to that main, once per process (`processKey`), only when the process started less than 15 minutes ago:

  `你這個行程是 HH:MM 啟動的。上一個行程開的背景指令有 N 個跟著結束了：「標題一」「標題二」…（最多 8 個；另有 K 個）。還要用的請重新開。現在還在跑的：agent-watch --mine。`

  The titles are the commands' own descriptions (as the rows show them); never a command line.
- Delivery: with the session-start context when the scan is already done by then (`watchLine` in `lanes-main.ts` `withMailbox`); otherwise at the main's next hook event that can carry additional context (the place `crawlHint` is added after a tool call; a UserPromptSubmit too). Lanes on and lanes off. Never as a turn of its own, never to lanes, never to anyone but that main.
- Once: keep the announced `processKey` in a small file in the daemon's state dir so a daemon restart inside the window does not repeat it.
- Out of scope, say so in the note's code comment: a restart without `--continue` (another session file, another pid: the journal does not link them); relaunching anything.
- Tests from the real shape: a transcript with 3 background launches (receipts as Claude Code writes them), then a registration by a new pid started after them → the note names the 3, once; a second registration / a daemon restart → nothing; a process older than 15 minutes → nothing; a command that ended by its own task return before the restart → not listed; the scan still running at session start → the note arrives with the next tool call.

## B. Waiting on someone who has gone silent ends

Today `evaluateWait` skips a member whose report is older than 60 s (`m.stale`), and the server skips one that is not live: a supervisor waiting `--until done,stuck` on a subordinate whose daemon or machine died waits to the timeout and learns nothing.

- New condition `offline[:SECONDS]` (default 90): the watched member has not reported for that long, or reports itself offline. Hit: `offline　<member>　最後回報 HH:MM（N 分前）`. Exit code 0 like the others.
- `stuck` **includes** it: `--until stuck` also ends when the member has been silent for `max(stuck seconds, 90)`; the hit line says which (`stuck` vs `offline`), so existing callers get woken without learning a new word.
- Connector: `watch-wait.ts` (local evaluation, the 404 / 400 fallbacks) and pass `offline` through to `/v1/watch/wait`; a server that answers 400 to `offline` (0.44.5) → evaluate that condition locally from the snapshots (do not fail the wait). The server side is a separate branch (`codex/onsen-watch-next`); write to the contract here: `GET /v1/watch/wait?until=offline[:N]` → `{hit: {member, cond: "offline", at, last_reported_at}}`, available to peers too (it reveals only that the member is silent, which `reported_s_ago` already shows).
- CLI help, tool description, tests (a member that stops reporting mid-wait; one that was never reporting: hit at once; `stuck` ending on silence; the 400 fallback).

## C. What the owner or the supervisor said is not buried in the queue list

His item 7: 「Joey 的話、主管的 GO 壓在裡面要標紅」. 12-10: a subordinate's queue was 320 deep and his release word was in it; the list shows the five oldest, so it was not there.

- `queue.items` stays at most five (the server's limit), chosen in this order: the owner's messages (oldest first), then the member's supervisor's, then the rest by age. `oldest_at` stays the oldest of all.
- Who the supervisor is: from the registry the daemon already loads (`reports_to`); unknown = only the owner's go first.
- `watch-view.ts`: such a line starts with 🔴 and says how long it has waited (`🔴 排隊 12 分　joey　…`); the member line adds 「其中 Joey N／主管 M」 after the queue count when either is non-zero (the counts over the **whole** queue, not the five). The counts ride in the observation only if the server takes them: use `accepts` — new feature name `queue.priority` → `queue.from_owner`, `queue.from_supervisor` (integers); not accepted = not sent, and the view shows what the five items show.
- Lanes on (`lanes.ts` `mainQueueCounts`, which since 1.59.50 counts only what the main is still owed) and lanes off (`onsen-status.ts` `counts`).
- Tests: 12 queued with the owner's at position 9 → it is among the five and marked; counts; the server not accepting → bytes as 1.59.50.

## Hand-back

The branch pushed; per part done / not done; the real text of the note in A from a run with a real daemon (the fixture's three commands); the suite's numbers; last commit: `git rm briefs/watch-next.md`.
