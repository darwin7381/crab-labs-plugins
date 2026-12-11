# children-view: every child of an agent, with its title, state and current step

Branch `codex/children-view` (from main 999554d). All paths below are under `plugins/telegram-http/`.

## Why

Joey TG 9321 (2026-12-11 14:49Z), verbatim:

> 能否讓我能觀測到我的子agent狀態和他們正在幹嘛？他們正常都有標題嗎？

Today the daemon reports only `background.agents` (a count) and `background.agent_details` (the first 2: description + the time its transcript was last written), and only for background dispatches made by the main (`background-agents.ts`, 1.59.19 / 1.59.20). Missing:

- all of them, not the first 2;
- what each one is doing right now;
- sub-agents launched by a sub-agent;
- sub-agents launched by a lane;
- the lanes themselves, with a title;
- what a finished one handed back.

## Scope of this branch

Daemon side only: read, compose, show on `/healthz`. Nothing new is sent to Onsen (its endpoint and its page are Epeius's and are decided later).

Must stay byte-identical: `background.agents`, `background.agent_details` (at most 2), the status record, the observation, the pin text. Do not change the outputs of `background-agents.ts`, `formatStatusLine` in `onsen-visible.ts`, the `Observation` type in `screen-status.ts`, or `test-fixtures/status-v1-check.ts`.

Keep the work in new files. `server.ts` gets wiring only (an import, one instance, one key on `/healthz`): the unreleased branch `codex/wo227` also touches `server.ts` and `lanes*.ts`, and the two must merge cleanly.

No version bump. Add a CHANGELOG section headed `Unreleased — children view`.

## Facts checked on a real machine (Mac mini, 2026-12-11)

Verify them against the code and fixtures you have; say so in the hand-back if one is wrong.

- A sub-agent is two files in `<TRANSCRIPT_DIR>/<owner session id>/subagents/`:
  - `agent-<id>.jsonl`: its own transcript. Rows carry `isSidechain: true`, `agentId`, `timestamp`. Row types seen: `user`, `assistant`, `attachment`, `api-request`, `api-request-blob`, `api-request-shape`, `data-flow-records`. An assistant row has `message.model`, `message.stop_reason`, `message.content[]` with `tool_use` / `text` / `thinking` blocks.
  - `agent-<id>.meta.json`.
- meta.json keys over 328 files: `agentType` (328), `description` (328: always present, this is the title), `toolUseId` (328), `spawnDepth` (316), `parentAgentId` (97), `model` (176), `isFork` (27), `finished` (174).
- `parentAgentId` = the sub-agent that launched this one. Both live in the same `subagents/` directory.
- `finished: true` is written when the child ends. It exists since 2026-11 (Nov: 156 of 174 files; Dec: 18 of 19). Before that the key is absent. No file has `finished: false`.
- Example: `{"agentType":"general-purpose","isBuiltIn":true,"launchedWithDefaults":true,"description":"Extract board backlog from build-log","toolUseId":"toolu_01Lw…","parentAgentId":"a2efeec07d75cdd2c","spawnDepth":2,"requestShape":"background","requestNonInteractive":true,"model":"claude-opus-5-5","modelNotNamed":true,"pickedEffortModel":"claude-fable-5-2","finished":true}`
- A lane (`.lanes/state.json` → `lanes`): `id` (`sonn.worker.3`), `kind` (`reflex` | `mail` | `worker` | …), `session_id`, `transcript` (absolute path of its own session jsonl), `status`, `created`, `last`, `runs`. `title` is on 25 of 165 (worker: the `open_worker` title; mail: 「信箱」), `topic_name` on workers. The 140 reflex lanes have no title.
- The item a lane run was started for is in `.lanes/routing.jsonl`: `from`, `source`, `text`, `rule`, `lane`, `thread`.
- The observation already lists lane runs in progress (`screen-status.ts` about lines 727–742: `kind: 'lane'`, `thread_id`, `turn.trigger`).
- A lane's own sub-agents are in `<dirname(lane.transcript)>/<lane.session_id>/subagents/`.

## What to build

New file `children-view.ts`.

```ts
export type ChildDoing =
  | { kind: 'tool'; tool: string; what: string | null; since: string }
  | { kind: 'thinking' | 'writing'; since: string }
export type Child = {
  id: string                 // sub-agent: its agent id; lane: the lane id
  kind: 'subagent' | 'lane'
  parent: string             // 'main' | a lane id | the parent sub-agent's id
  depth: number              // 1 = launched by the main or by a lane; 2+ = launched by a sub-agent
  title: string
  title_source: 'description' | 'lane_title' | 'topic' | 'trigger' | 'none'
  agent_type: string | null  // sub-agent: meta.agentType; lane: its kind
  model: string | null       // the model of its last genuine assistant row
  state: 'running' | 'finished' | 'ended'
  started_at: string | null
  last_activity_at: string | null   // when its transcript was last written
  ended_at: string | null
  doing: ChildDoing | null   // null unless running
  last_text: string | null   // finished / ended only: what it handed back
}
export type ChildrenView = { running: number; children: Child[]; truncated: boolean; read_at: string }
```

### Which children

Owners scanned on each read:

- the main's current session;
- every lane with a run in progress, or whose last run ended within `CHILDREN_RECENT_MS` (30 min).

For each owner: every `agent-*.meta.json` in its `subagents/` directory, at every depth (`parentAgentId`).

Lanes are children too: each lane with a run in progress, and each lane whose last run ended within `CHILDREN_RECENT_MS`. `parent: 'main'`, `depth: 1`.

Listed: every running one; finished / ended ones only when their transcript was last written within `CHILDREN_RECENT_MS`. Order: running first, then newest `last_activity_at`. Cap 60; beyond that `truncated: true`. `running` counts all running ones, including any cut by the cap.

### State of a sub-agent

- `finished`: `meta.finished === true`. `ended_at` = its transcript's mtime.
- `running`: no `finished` mark and its owner is alive. Owner alive = the main's current session with its Claude Code process alive; a lane whose run is in progress; a parent sub-agent that is itself `running`.
- `ended`: no `finished` mark and its owner is not alive (killed, the process restarted, or a file from before November).

### Title

- sub-agent: `meta.description` → `description`.
- lane: `lane.title` → `lane_title`; else `topic_name` → `topic`; else the item its current (or last) run was started for, as `<from>：<first line of its text, at most 60 chars>` → `trigger`; else `''` → `none`. Prefer what `lanes.ts` already holds in memory for the run; `routing.jsonl` is the fallback.

### doing (running only)

From the tail of the child's own transcript (a lane: its session transcript), looking only at `assistant` rows and `user` rows that carry a `tool_result`:

- the last assistant row ends with a `tool_use` block whose id has no `tool_result` after it → `{ kind: 'tool', tool: <name>, what, since: <that row's timestamp> }`;
- the last such row is a `tool_result`, or an assistant row ending with a `thinking` block → `{ kind: 'thinking', since }`;
- an assistant row ending with a `text` block → `{ kind: 'writing', since }`;
- nothing readable → `null`.

`what` is built from a whitelist, whitespace collapsed, at most 120 chars. Nothing else from the input may be copied:

| tool | what |
|---|---|
| Read, Edit, Write, NotebookEdit | `file_path` (the path, never content) |
| Bash | `description` only. Never `command`. No description → `null` |
| Grep, Glob | `pattern`, at most 80 chars |
| WebFetch | the URL's host only |
| WebSearch | `query`, at most 80 chars |
| Agent, Task | `description` |
| Skill | `skill` |
| `mcp__*` and any other tool | `null` (the tool name alone) |

Reason: commands and tool inputs carry credentials. The view will later be shown on a page.

### last_text (finished / ended only)

The last `text` block of its last genuine assistant row, whitespace collapsed, first 300 chars. `null` when there is none. Genuine = `isGenuineAssistant` in `liveness.ts`.

### started_at

The `timestamp` of the first row. If the first line is larger than 256 KB, the file's birthtime; if the platform gives none, `null`.

### Reading cost

- One directory listing per owner per read.
- A meta.json with `finished: true` is read once and cached; an unfinished one is re-read when its inode / size / mtime changes (the `Sidecars` class in `background-agents.ts` does this for two fields: reuse or mirror it, do not change its behaviour).
- A transcript's tail is read only when its size or mtime changed: the last 64 KB, widened to 512 KB once when no complete relevant row is in it. Never the whole file (they reach 28 MB).
- A last line still being written (no closing `}` + newline) is skipped, not an error.
- The view is composed at most once every 2 s; `/healthz` between two compositions returns the cached one.
- Any unreadable file or directory: that child is skipped, or the view is `null`. Never throw into `/healthz`.

### /healthz

Top-level key `children`: the `ChildrenView`, or `null` when the main's session is unknown. Not inside `onsen.status` (it must work with the Onsen switches off).

## Tests

New `children-view.test.ts`, fixtures built in a temp dir:

1. A main with 3 children, one `finished: true`: 2 running + 1 finished with `last_text`; `running: 2`.
2. A child with `parentAgentId`: `parent` = that id, `depth` 2; its parent finished and owner alive → state by its own mark.
3. A child owned by a lane with a run in progress: `parent` = the lane id.
4. A meta without `finished`, owner not alive → `ended`.
5. `doing` for each row of the whitelist; a Bash call whose `command` holds `TOKEN=abc123secret` and no description → `what: null`, and the string `abc123secret` appears nowhere in the serialized view; an `mcp__x__y` call → `what: null`.
6. A half-written last line is skipped and the row before it is used.
7. A 5 MB transcript: at most 512 KB + 64 KB are read (count the bytes through the reader you write).
8. 70 running children → 60 listed, `truncated: true`, `running: 70`.
9. Lane titles: a worker (`lane_title`), a reflex lane with a routed item (`trigger`, cut to 60 chars), a reflex lane with nothing (`none`).
10. A finished child last written 31 min ago is not listed; 29 min ago is.
11. `background-agents.test.ts` and the status fixtures pass unchanged.

Full suite, from `plugins/telegram-http`: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`. Report pass / fail counts and name any failure that also fails on main.

## Hand-back

- The branch `codex/children-view` pushed, small commits.
- What you built, which facts above turned out different, the suite's numbers.
- One sample `children` JSON as `/healthz` would return it (from a fixture is fine).
- Your last commit removes this file (`git rm briefs/children-view.md`).
