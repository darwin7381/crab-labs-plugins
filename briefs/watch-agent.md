# watch-agent: the watch an agent actually uses (connector side, engine + command)

Branch `codex/watch-agent` from `sonn/rel-1549` @ 30bb9bc (1.59.49: `watch-tool.ts`, `watch-verdict.ts`, `watch-steps.ts`, the child reader, `quotaTextAllowed`). Paths under `plugins/telegram-http/`. Read `briefs/watch-contract.md` first, whole: its second half (「watch v1.1: agents first」 and 「Additions to the wire」) is what this branch builds. Two other codex calls run at the same time against the same contract: `codex/watch-work` (this repo: the `work` block, the `message` tool, codex-runner job rows: it owns `watch-work.ts`, `message-tool.ts`, `codex-runner/`, `onsen-observation.ts`) and fleet-core `codex/onsen-watch-v11` (the server). Do not edit their files; build against the contract and fakes.

**Hard stop: push by 18:00Z today (2026-12-11).** Parts in order, commit after each, suite green at every commit; what is not finished is listed, not left half-wired. Version 1.59.50, CHANGELOG entry above 1.59.49's.

## Part 1: the request, by name, several at once

`watch-tool.ts`: the tool takes the `WatchRequest` of the contract. `member` stays accepted as an alias of `who` (one name).

- `who`: one name or several. Resolve against the names Onsen returns (`names` of `GET /v1/watch`; until that endpoint exists on the server the old per-member calls are the fallback: try `/v1/watch`, on 404 fall back) plus this agent's own id. Match: exact id, then exact display name or nickname, then case-insensitive, then a unique prefix. No match or several: do not guess; the answer lists the close ones under that name and still answers for the names that did resolve.
- `mine`: only what this agent launched (local child reader; plus `job` rows whose `for` is this agent, from the members the server returns for the runner).
- `detail`, `target` + `minutes`, `since`, `only: 'problems'`, `limit` (default 40 lines; the last line says how many were left out and how to narrow).
- `changed`: the daemon keeps, per caller, the last answer's fingerprint per member (verdict kind, state, rows' ids and states, queue count); returns only the members that differ, and one line 「其餘 N 位沒有變化」. The cursor is in memory and in `<TELEGRAM_STATE_DIR>/watch-cursor.json` (survives a daemon restart; a caller is the session id, or `cli`).
- Short handles: each sub-agent / lane row of a member gets `#1`, `#2` … in the order first seen, stable while the row lives (kept in memory per member). `target` accepts `大師#2` / `#2` (with one `who`) / a raw id.
- Text output per the contract: line 1 counts and the age of the oldest report; a report older than 60 s marked 「（N 分鐘沒回報）」; `walled` last and plain, no end time unless `quotaTextAllowed(agent)`.
- `format: 'json'`: `{ v: 1, asked_at, members: [...], mine: [...], unknown: [...], left_out }` with the same content; keys fixed; document them in a comment block at the top of `watch-tool.ts`.

## Part 2: the local endpoint and the command

- Daemon: `GET /watch?…` (the request as query parameters; `who` repeated or comma-separated) on the existing local HTTP server, loopback only, the same local authorisation the hook endpoints use (read how `lanes-hooks/main-hook.py` authenticates to the daemon and reuse it). Answers `text/plain` or, with `format=json`, JSON.
- `GET /watch/wait?who=…&mine=1&until=…&timeout=…`: holds the request until a condition of the contract holds (`done`, `idle[:S]`, `stuck[:S]`, `changed`, `quiet:S`) or the timeout; evaluated every 2 s for local rows (the child reader) and through the server's `GET /v1/watch/wait` long poll for other members (fallback when the server has no such endpoint: poll `/v1/watch` every 10 s). No model call anywhere.
- The command: `bin/watch` (a single file, Python 3 standard library only, executable; the hooks are Python already). It reads `TELEGRAM_HTTP_PORT` (or `--port`), calls the local endpoint, prints the text. Usage:
  - `watch [name …] [--mine] [--detail] [--minutes N] [--target T] [--since 2h] [--only problems] [--changed] [--limit N] [--json]`
  - `watch wait <name …|--mine> --until done,stuck:120 [--timeout 20m]`
  - Exit codes: 0 answered / a wait condition held; 2 wait timed out (prints each one's current line); 3 a name did not resolve (prints the close ones); 4 the daemon could not be reached (one plain sentence saying so and which port it tried).
  - `watch --help` fits on one screen and shows three examples an agent would really type.
- The tool's description (Traditional Chinese) names the command for waiting: 「交辦之後要等結果：在背景跑 `watch wait <名字> --until done,stuck`，條件成立它才結束並叫醒你，不用自己寫 sleep 迴圈。」 The MCP tool itself never blocks.
- Installing `bin/watch` onto PATH is a release step, not part of this branch: say in the hand-back where the file is and what the one-line install is.

## Part 3: the wait-loop hint

In the same PostToolUse path as the crawl hint (1.59.49 part 4): a Bash command that loops on `sleep` (`until … sleep`, `while … sleep`, `for … sleep`, or a known script name with `wait`) and names another agent (an agent id, `cc-workspaces/claude-<other>`, another agent's transcript path, `ls-remote` on a `codex/…` branch, `onsen-codex`) → one `crawl-log.jsonl` row with class `wait_loop`, and at most once per 10 minutes per agent the line: 「你在用 sleep 迴圈等 <誰>。這種等法 `watch wait <誰> --until done,stuck` 會在條件成立時叫醒你，等的時候不花額度。」 The command text is never logged.

## Tests

- Part 1: one name, three names, a nickname, a unique prefix, an ambiguous prefix (lists the close ones and still answers the rest), `mine`, `only`, `limit` with the left-out line, `changed` (second call returns only the changed member; survives a restart of the reader), short handles stable across calls and reusable as `target`, the stale mark, `walled` without and with `QUOTA_TEXT_AGENTS`, JSON keys.
- Part 2: the endpoint rejects a non-loopback or unauthorised call; each wait condition (clock injected), the timeout, the fallback when the server lacks `/v1/watch/wait`; the command's four exit codes against a fake daemon (run the real file with `python3`).
- Part 3: hit and non-hit patterns, the rate limit, no command text in the log.
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `sonn/rel-1549`.

## Hand-back

The branch pushed; per part done / not done; the suite's numbers; real outputs as text of `watch a b`, `watch a --detail`, `watch --changed`, and one `watch wait` that ended on `done`; where `bin/watch` is and its install line; anything that did not match the code. Last commit: `git rm briefs/watch-agent.md briefs/watch-contract.md`.
