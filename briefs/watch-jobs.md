# watch-jobs: Codex jobs and background commands are rows too (connector side)

Branch `codex/watch-jobs` from `sonn/rel-1549` @ 30bb9bc (1.59.49). Paths under `plugins/telegram-http/`. Read `briefs/watch-contract.md` first. Three other codex calls run at the same time: `codex/watch-agent` (owns `watch-tool.ts`, `watch-verdict.ts`, `watch-steps.ts`, `bin/`), `codex/watch-work` (owns `watch-work.ts`, `message-tool.ts`, `codex-runner/`, `onsen-observation.ts`), fleet-core `codex/onsen-watch-v11`. Do not edit their files. This branch owns new files `children-jobs.ts`, `children-shells.ts`, and may extend `children-view.ts`, `children-daemon.ts`, `onsen-agent-rows.ts`, `background-agent-history.ts`.

**Hard stop: push by 18:20Z today (2026-12-11).** Parts in order, commit after each, suite green at every commit; what is not finished is listed. No version bump (merged into 1.59.50); a CHANGELOG section headed `Unreleased — watch-jobs`.

## Why

Joey TG nestor:10604 (12-12 01:23 台北) had the trading desk's supervisor report this to me at once: Onsen shows nothing of a member's Codex work nor of its background commands: how many are open, since when, running or stopped, seconds since the last sign of life, done or not, what was handed in. His desk launches both all night (two Codex jobs were running under one member while this was written); today he reads the files by hand.

## Part 1: Codex jobs (the Claude Code codex plugin)

State on disk (read on the Mac mini, 12-11 17:26Z): `~/.claude/plugins/data/codex-openai-codex/state/<workspace basename>-<16 hex>/state.json`: `{version, config, jobs: [...]}`; each job: `id`, `kind`, `kindLabel` (e.g. `rescue`), `title` (e.g. `Codex Task`), `workspaceRoot` (absolute), `jobClass`, `summary` (the first words of the request), `write`, `createdAt`, `startedAt`, `updatedAt`, `sessionId` (the Claude session that launched it), `status` (`running`, …), `phase` (e.g. `verifying`), `pid`, `logFile`, `threadId`, `turnId`. Beside it `jobs/<id>.json` and `jobs/<id>.log` (the log's mtime is the last sign of life). Read the plugin's own script for the other `status` values and where a finished job keeps its result: `~/.claude/plugins/marketplaces/openai-codex/plugins/codex/scripts/codex-companion.mjs` (`status --all --json`, `result <id> --json`); do not run it from the daemon: read the files.

New file `children-jobs.ts`: for this agent's workspace (the state directory whose jobs' `workspaceRoot` equals the agent's workspace; never another agent's), every job that is running, and every other job whose `updatedAt` is within the display window, as a `Child`:

- `kind: 'job'`, `agent_type: 'codex'`, `id` = the job id, `parent` = `main` or the lane whose session id equals `sessionId` (else `main`), `depth: 1`;
- `title`: `Codex ${kindLabel}` + `：` + the first 60 chars of `summary` through `redact` (a request can hold anything); `title_source: 'description'`;
- `state`: running → `running` only while its `pid` is alive (a dead pid with status running → `ended`); a completed status → `finished`; failed / cancelled → `ended`;
- `started_at` = `startedAt`; `last_activity_at` = the log file's mtime (else `updatedAt`); `doing` = `{kind: 'tool', tool: 'codex', what: phase, since: updatedAt}` while running;
- `last_text` for a finished one: the result summary the plugin stored, through `redact`, ≤ 300 chars; null when none.
- Bounded: `state.json` is small (read whole, at most 256 KB, else skip); never read a log's content, only its stat.

## Part 2: background commands (Claude Code background Bash)

Today the daemon reports only the count (`background.shells`, read off the screen). New file `children-shells.ts`: from the owner's transcript (the main's, a lane's), each Bash call launched in the background that has not ended, and those ended within the display window, as a `Child`:

- Launch: a `tool_use` named `Bash` with `run_in_background: true`; its `tool_result` text names the id and the output file (「Command running in background with ID: X. Output is being written to: <path>」). End: the task-notification for that id (`background-agent-history.ts` already parses these envelopes for agents: extend it rather than write a second parser), or the owner's process being gone.
- `kind: 'shell'`, `id` = the background id, `title` = the call's `description` (never the command; no description → `背景指令`), `started_at` = the launch row's time, `last_activity_at` = the output file's mtime when the file exists, else the launch time; `state` running / finished (exit 0) / ended (killed, failed, owner gone); `doing: null`; `last_text: null` (never the output: it can hold anything).
- Bounded as the other readers: no whole-transcript read; a launch older than the tail window that is still open is found through the history object the daemon already keeps while it runs, not by rereading.

## Part 3: into the view and the rows

- `ChildrenView.children` includes both kinds (the type gains `'job' | 'shell'`); `/healthz` shows them; `running` counts sub-agents and lanes only, as today; add `running_jobs`, `running_shells`.
- `agentRows` (the rows sent to Onsen): `job` and `shell` rows are added after the sub-agent rows, with `kind`, and `for` = this agent on a job row, only when the switch `ONSEN_JOB_ROWS` is on (machine config, default **off**: production Onsen rejects unknown kinds until its next version). They never count against `background.agents`. With the switch off the rows sent are byte-identical to `sonn/rel-1549`.

## Tests

- Part 1: a running job with a live pid, a running status with a dead pid (ended), a completed job with a result, a job of another workspace in the same parent directory (not listed), a 300 KB state file (skipped, no throw), redaction of the summary, the lane parent.
- Part 2: launch + end notification; launch with no end and a live owner (running); owner gone (ended); a description-less call; the command text appears nowhere in the serialized view (a command holding `TOKEN=abc123secret`); the output file's mtime as last activity.
- Part 3: counts; the switch off is byte-identical; rows validated by the fixture copy of the server rules extended with the two kinds.
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `sonn/rel-1549`.

## Hand-back

The branch pushed; per part done / not done; the suite's numbers; one real-shaped `/healthz` `children` with a job and a shell row; the other `status` values you found in the plugin's script and how you mapped them. Last commit: `git rm briefs/watch-jobs.md briefs/watch-contract.md`.
