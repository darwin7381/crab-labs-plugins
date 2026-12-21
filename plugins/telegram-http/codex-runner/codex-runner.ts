// codex-runner.ts — WO-184 part 2 (Chiron's ticket section 二; Joey TG chiron:2642 「Codex 你給他身分讓他正式註冊，然後正常用我們的 Onsen」, Onsen
// #42397 「你現在跟 Codex 的溝通是否也可以升級到是使用 Onsen？」): Codex is the Onsen member `codex`, and this resident program on the Mac mini is the
// part of it that takes work. An agent hands it work with send_to_agent(to: "codex", line: "call"), Joey talks to it on the Onsen page; the request, the
// progress and the result (the files it makes included) all live in Onsen.
//
//   take      the codex credential, the pull every daemon uses (onsen-inbox.ts OnsenPuller: GET /inbox?after=&wait=25, POST /inbox/ack) for the Calls
//             and the follow-ups in a Codex thread, and the forms inbox (GET /forms/inbox?wait=25, POST /forms/ack) for what Joey says on the page
//             (items marked `say`). Every item is first written to this program's state file, then acked. Not taken as work: a silent notice, a mail
//             bell, a press, a poke that is no Call.
//   items     WO-212 (CONTRACT §4b; ONSEN_TAKE=<member>): Onsen switches a member to take. The runner asks which path it is on with the daemons'
//             take code (TakeMode, ItemPeek, ItemReceiver): on pull the above, unchanged; on take the pull and the forms inbox stop and Items are
//             taken by id, each reported once from the state file's outbox (items.ts): in_session at the job's start, completed at its end (after
//             its Call's result landed, result-only). A Call is taken when a slot is free, else it waits in Onsen; a message always; not work is
//             settled with no job; a mail is left waiting, unless CODEX_RUNNER_MAIL=1 (WO-240): then it is taken as a Call is, opened (read) when
//             its job starts, the run's last message sent back verbatim as the reply unless its first line is 不回信 (the runner never writes a
//             reply itself: Joey TG mnemosyne:302), then checked off; a failed run neither replies nor checks it off. Claims renewed by the
//             status report (held_item_ids); a restart resumes them, a claim that lapsed is taken again for the same job.
//   person    (WO-196 stage one, Onsen 0.33.0 person_message / 0.35.0 new-style writes) a person's message (a bridge carried it in from Telegram,
//             or the page wrote it) comes on the same inbox as an item of kind `person_message`: a job as a page `say` is (the same session, folder,
//             run, delivery facts), its text possibly empty (a photo with no caption), its attachments fetched when they have a url and named in the
//             prompt as not available when they do not. Its answer is written new-style into its conversation (POST /messages with
//             conversation_id, no agent / client / chat): Onsen decides which bridge draws it. Its delivery facts are keyed on the message's own
//             client numbers (via telegram: the bridge's chat and msg_id, which Onsen turns into the bridge's receipts; via web: form-<message id>).
//             A `person_edit` is logged and acked: no job.
//   session   (Chiron's ruling, mesh 12527, 11-26 08:21Z: a Codex session belongs to a thread, not to the whole conversation, as a thread belongs to one
//             session of our own agents) an agent's item that carries a thread (payload.thread / refs.thread) belongs to that thread's session: the
//             first one starts it, the next ones resume it. One that carries none starts a new session with a new thread `codex#t-<hex>`; its answer
//             carries that thread (the reply's payload.thread and refs.thread, a line in the Call's result), so the caller's reply_to (its daemon fills
//             in the thread of the message it answers) or a send with that thread resumes it. Joey on the page: his DM's one session, ongoing.
//             CODEX_RUNNER_HOME_THREAD=<agent>#t-<hex> (12-16, Joey TG nestor:13383): an item with no thread joins that thread's one session instead
//             (a schedule's run every 30 minutes, a peer's call): one line of thought; items carrying their own thread, and the DM, keep theirs.
//   accept    PUT /v1/calls/<id>/state accepted (a follow-up that is a reply has no Call in Onsen: no state); the session's folder
//             ~/onsen-codex/<Onsen conversation id>/<thread, or call-<id> for a session a Call started>/ (the DM's: <conversation id>/dm/; its
//             .codex-runner/ holds this program's files); the item's attachments downloaded into it with the credential (only from Onsen's origin).
//   run       PUT running, then `codex exec --skip-git-repo-check -s workspace-write -C <dir> --json -o <dir>/last-<n>.txt [-i <image>…] -- "<text>"`,
//             stdin /dev/null; the next items of the session `… resume <its session id> …` (thread.started's thread_id in the --json events).
//             stdout and stderr go to files, so a restart can pick the run up.
//   finish    completed: result.body = the last message, the files new or changed in the folder by this run (≤ 20, each ≤ 25 MB) POST /files-ed and
//             listed in result.attachment_file_ids. A non-zero exit, or CODEX_RUNNER_TIMEOUT_S (1800) without finishing (SIGTERM to its process
//             group, SIGKILL 10 s later): failed, result.body = the error and the last lines of stderr. A peer's Call also gets a reply (POST /send,
//             peer_call, reply_to_id = its number, the session's thread) so the answer reaches the caller as every Call's answer does; a page message gets the
//             answer recorded in Joey's conversation with Codex (POST /messages, its files attached) and its delivery facts; a person_message the same,
//             written new-style (conversation_id).
//   at most   CODEX_RUNNER_MAX (3) at once, across sessions; the rest stay `queued` in Onsen (queued is Onsen's own state: no PUT until one is
//             started). Two items of one session never run at once (two resumes would interleave its history): the second waits for the first.
//   status    PUT /v1/members/codex/observation (onsen-observation.ts, at each change and every 15 s): online while alive; the main session running
//             with doing {kind: tool, tool: "codex exec"} while any item is being worked on, else idle; offline at a clean stop.
//   restart   a run the state file says is running: its process still alive → followed to its end; gone → completed when its events show the turn
//             completed and the last message is there, else failed with a note. Reports a restart interrupted are sent again (each is idempotent).
//   scope     never starts anything on its own (CODEX_RUNNER_WAKE=1: its own registered background work ending wakes the session that registered it), reads its mailbox only with CODEX_RUNNER_MAIL=1 (a mail Item on take, above), never posts on the
//             wall; the credential goes only to Onsen and is never logged.
//   answers   every item it runs gets its answer back to the caller (Chiron WO-184 08:49Z: a reply_to follow-up's answer reached no one): the incoming
//             no_reply means the caller owes Codex no answer, never that Codex's answer is kept back. With Onsen 0.29.2 Codex takes work
//             (members.takes_work, declared at start): a reply to its answer is a Call like any other (accepted, running, completed, its files).
//   codex     its own Codex home (Chiron's note 2): CODEX_HOME=~/onsen-codex/.codex-home and HOME=<it>/home for the child, a config.toml with no MCP
//             servers, plugins, skills, hooks or memories. --setup installs a private login and lock.
//
// Run: bun codex-runner.ts (launchd com.btai.codex-runner, see README.md). One-shot: --whoami, --profile (sets Codex's display name and role in Onsen).
import { personCanProbe, wallKey } from '../usage-wall.ts'
import { groupProbe } from './group-probe.ts'
import { installProfile, installSessions } from './profile.ts'
import { exclusive } from './locks.ts'
import { invalidLoginMessage, turnEvidence } from './turn.ts'
import { effectiveModel, fingerprint, canRotate, privateHome, privateLogin, modelIdentity, rotate, loginIdentity, loginVersion, repairVersion, newEpisode, publishWall, recordTransition, startupWall, usageWall, providerReset, type Episode } from './runner-wall.ts'
export { usageWall } from './runner-wall.ts'
import { agyArgv, readAgyEvents } from './agy.ts'
import { readRegs, writeReg, type WakeReg } from './codex-wake.ts'
import { serviceJson, warnWrite } from '../outbound-log.ts'
import { serviceFetch, stderrLog, type HttpLog } from '../service-http.ts'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { fsyncSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync, lstatSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, dirname, extname, join, relative } from 'node:path'
import { OnsenInbox, OnsenPuller, itemKey, type HandResult, type PullItem } from '../onsen-inbox.ts'
import { redact } from '../duty-officer.ts'
import { ObservationAccepts, featureOn } from '../onsen-accepts.ts'
import { BridgeSwitch } from '../onsen-connector.ts'
import { fleetConfigApplied, switchOn } from '../fleet-config.ts'
import { TakeMode, deliveryMode } from '../onsen-take.ts'
import { ItemPeek, itemRef, type InboxItem } from '../onsen-items.ts'
import { ItemReceiver, type ClaimStore } from '../onsen-receive.ts'
import { RunnerItems, type ItemsState } from './items.ts'
import { MAX_AGENT_ROWS } from '../onsen-agent-rows.ts'
import { ObservationPut } from '../onsen-observation.ts'
import type { JobActivity, Observation } from '../screen-status.ts'

// ------------------------------------------------------------------ configuration
export const ROLE = '外部模型（OpenAI Codex CLI）：審設計、寫程式、生圖'
export const DISPLAY_NAME = 'Codex'
export const TOOL = 'codex exec'
const SEND_TEXT_MAX = 4000            // Onsen /send payload.text
const RESULT_MAX = 4000               // a Call's result body: Onsen's result.body.text limit (onsen_calls.py RESULT_MAX); 400 beyond it
const RESULT_ATTACH_AT = 3500         // an answer longer than this goes along whole as a file (the body keeps room for the notes)
const SAY_MAX = 100_000               // an answer recorded in Joey's conversation (Onsen keeps up to 200 000)

type RowSetting = 'ONSEN_JOB_ROWS' | 'ONSEN_AGENT_ROWS' | 'ONSEN_WORK' | 'ONSEN_OWNER'
export type Cfg = {
  engine: 'codex' | 'agy'; agyBin: string
  agent: string; base: string; credentialFile: string; host: string; root: string; stateDir: string; logFile: string
  workRows?: boolean
  rowSetting?: (key: RowSetting) => string | undefined
  codexBin: string; sandbox: string; max: number; timeoutMs: number; killGraceMs: number; waitS: number
  /** how often a running person's job is checked for new commentary (CODEX_RUNNER_PROGRESS; tests shorten it) */
  progressEveryMs?: number
  /** how long after an answer is written its delivery is checked (WO-235; tests shorten it) */
  deliveryCheckMs?: number
  /** CODEX_RUNNER_ALERT_TO: the member told (a peer_call) when an answer still did not reach its person after being written again */
  alertTo?: string | null
  maxFiles: number; maxFileBytes: number; lookupDelayMs: number; retryMs: number; adoptPollMs: number
  /** Codex's own home (CODEX_HOME for the child) and the HOME it runs with; null only for agy */
  codexHome: string | null; childHome: string | null
  /** --setup: initial source for a private login copy */
  authFrom: string; sessionsFrom?: string
  /** WO-243 (Joey TG mnemosyne:334): the fleet's rules every Claude member reads each turn, linked as <root>/AGENTS.md so Codex reads them too
   *  (CODEX_RUNNER_FLEET_RULES, default ~/.claude/CLAUDE.md; off: none) */
  fleetRules?: string | null
  /** the runner's own model and reasoning effort (CODEX_RUNNER_MODEL / CODEX_RUNNER_EFFORT), given to every run; null: Codex's own home's
   *  config.toml decides. Never the personal config's (Chiron mesh 13227; Joey TG chiron:2884 「開發任務你多分一些給 codex 的頂級模型」) */
  model: string | null; effort: string | null
  /** the effort of a #dev item (Chiron #200750: max; CODEX_RUNNER_DEV_EFFORT): the ordinary calls keep `effort` */
  devEffort: string | null
  /** #dev items (Chiron mesh 13257): their own time limit (CODEX_RUNNER_DEV_TIMEOUT_S, 3600), the repo names that stand for a local path
   *  (CODEX_RUNNER_DEV_REPOS name=path,…; an absolute path to any local git repo works too), the throwaway PostgreSQL the brief names */
  devTimeoutMs: number; devRepos: Record<string, string>; devPg: string
  /** the test bench a #dev item may use (Joey TG chiron:3105, Chiron mesh 14129: bench acceptance goes to Codex): its URL and the folder of its
   *  identities' tokens, by absolute path (the child's HOME is Codex's own home, so ~ would not find them); unset → the brief names no bench */
  devBench: string; devBenchTokens: string
  /** every job's own tmux (Chiron mesh 14825): the real tmux the shim runs (CODEX_RUNNER_TMUX, else the first that exists; null: no shim),
   *  and the folder under which each job gets its short TMUX_TMPDIR (CODEX_RUNNER_TMUX_ROOT, default /tmp) */
  tmuxBin: string | null; tmuxRoot: string
  /** finished jobs' folders (Hephaestus #202095): a folder nothing used for keepMs goes, unless it holds work no remote has
   *  (CODEX_RUNNER_KEEP_H, 24; 0 or off: never), looked at every sweepMs (CODEX_RUNNER_SWEEP_S, 3600) */
  keepMs: number; sweepMs: number
  /** the home thread (CODEX_RUNNER_HOME_THREAD; Joey TG nestor:13383, Mnemosyne mesh 44087: a member called every 30 minutes lost its line of
   *  thought, each run a new session): a Call or follow-up that carries no thread joins this thread's one session instead of starting a new
   *  one; one that carries a thread keeps its own; a person's conversation (Joey's DM) keeps its own. null: none, a new session per item */
  homeThread?: string | null
  /** CODEX_RUNNER_PROGRESS=1 (WO-235, Joey TG mnemosyne:286 「每一段都讓 Joey 看得到」): while a person's message runs, each commentary message
   *  Codex writes (agent_message phase commentary, its running notes between steps) goes into the conversation as it appears; the
   *  final_answer stays the answer */
  progress?: boolean
  /** CODEX_RUNNER_HOME_THREAD was set but is no thread (named once at start; ignored) */
  homeThreadBad?: string | null
  /** the conversation a schedule's run reports into (CODEX_RUNNER_REPORT_CONVERSATION, an Onsen conversation id; 12-16, Nestor mesh 44318, Joey
   *  TG nestor:13375 「收他的回報」: Joey saw none of KOT Astra's 30-minute runs and took it for 5 hours idle): the answer of a Call from the
   *  scheduler is also written into it (his phone rings). A peer's Call is answered to the peer only. null: none */
  reportConversation?: string | null
  /** ONSEN_OWNER, as for the Telegram connector's system alerts. */
  owner?: string | null
  /** ONSEN_TAKE=<member>|* (WO-212, the daemons' switch): this member may be on take. Onsen says which (TakeMode's probe, the daemons'
   *  code): take → Items taken and reported; pull (409 not_take_member) → the pull and the forms inbox exactly as before. Unset: pull only,
   *  no probe (as before this switch existed) */
  take?: boolean
  /** tests: the take probe's recheck delays capped at this (TakeMode waits 45–60 s between probes) */
  takeRecheckMs?: number
  /** CODEX_RUNNER_MAIL=1 (WO-240; Joey TG mnemosyne:302 「禁止這種程式產生的假回覆」): on take, a `mail` Item is work as a Call is: opened (read)
   *  when its job starts, its run's last message sent back as the reply unless it begins 不回信, then checked off. Unset or 0: left waiting */
  mail?: boolean
  /** CODEX_RUNNER_MAIL was set to something other than 0 or 1 (named once at start; off) */
  mailBad?: string | null
  /** CODEX_RUNNER_PRIORITY=1 (12-21, Mnemosyne #216416/#216417: Nestor's Calls waited ~70 min behind one alert a minute): a person's message,
   *  an agent's Call and a mail run before alerts and schedules (one slot kept for them); queued alerts of one monitor are merged into the
   *  newest (the older ones not run, completed with a runner note). Unset or 0: first in, first out, as before */
  priority?: boolean
  priorityBad?: string | null
  /** CODEX_RUNNER_WAKE=1 (12-21, Nestor mesh 55048; Joey TG nestor:17576/17580, the human-time-estimate fault): the member registers its
   *  background work with `codex-wake` and its session is woken the moment it ends (and once more if it outlives its timeout), instead of
   *  at a clock minute it guessed. Unset or 0: off */
  wake?: boolean
  wakeBad?: string | null
  /** CODEX_RUNNER_MERGE_CALLS=1 (12-20 20:2xZ, Nestor mesh 55218: his Calls waited in Onsen behind one 30-minute run each): a Call is taken the
   *  moment it comes (no slot limit), and the Calls of one session still queued when its next run starts run in that run together (a Claude
   *  agent reads every message of its turn at once); its last message is each one's result and reply. Unset or 0: one run per Call */
  mergeCalls?: boolean
  /** CODEX_RUNNER_WALL_FORWARD=<member>: forward eligible unstarted Calls and critical alerts during a wall. */
  wallForward?: string | null
  /** CODEX_RUNNER_WALL_PROBE_S: interval for independent probes after a refusal. */
  wallProbeMs: number
  wallDir: string; swapTool: string; profileTool: string; agyLoginFile?: string
  runnerHome: string; inheritedHome: string
  /** how often the registrations are looked at (CODEX_RUNNER_WAKE_POLL_S, default 3 s) */
  wakePollMs?: number
  log?:(level: 'info' | 'warn' | 'error', msg: string) => void; now?: () => number; heartbeatMs?: number; declareRetryMs?: number
}
/** the #dev repo shortcuts: name → local path (Chiron mesh 13257: a shortcut, never a list that refuses the others) */
export function devRepos(v: string | undefined, home: string): Record<string, string> {
  const out: Record<string, string> = {
    'bt-control-center': join(home, 'bt-control-center'),
    'fleet-core': join(home, 'cc-workspaces', 'claude-epeius', 'repos', 'fleet-core'),
    'crab-labs-plugins': join(home, 'cc-workspaces', 'claude-epeius', 'repos', 'crab-labs-plugins'),   // a full clone: the live checkout is shallow
    'Joey-Crablabs-Skills': join(home, 'Development', 'Joey-Crablabs-Skills'),
  }
  for (const part of (v ?? '').split(',')) {
    const m = /^\s*([A-Za-z0-9._-]+)\s*=\s*(\/[^,]+?)\s*$/.exec(part)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}
/** `#dev repo=<name or /abs/path> [branch=<name>]` on the first line the caller wrote → what it asks for; null: not a dev item. A Call sent with
 *  send_to_agent starts with the line the mesh adds (「因為：…」), so that line and blank ones are skipped (Chiron mesh 13262: Call 774) */
export function devAsk(text: string): { repo: string; branch: string | null } | null {
  const first = text.split('\n').map(l => l.trim()).find(l => l && !/^(因為|因为|because)\s*[:：]/i.test(l)) ?? ''
  if (!/^#dev\b/.test(first)) return null
  const repo = /\brepo=(\S+)/.exec(first)?.[1] ?? ''
  const branch = /\bbranch=([A-Za-z0-9._\/-]{1,100})/.exec(first)?.[1] ?? null
  return { repo, branch }
}
const num = (v: string | undefined, d: number): number => { const n = Number(v); return v != null && v.trim() !== '' && Number.isFinite(n) && n > 0 ? n : d }
/** the reasoning efforts the Codex CLI lists (models_cache.json, CLI 0.169.0: low, medium, high, xhigh, max, ultra; minimal older); null: not set or unknown */
export const effortOf = (v: string | undefined): string | null => /^(minimal|low|medium|high|xhigh|max|ultra)$/.test((v ?? '').trim()) ? v!.trim() : null
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Cfg {
  const home = env.HOME || homedir()
  const engine = env.CODEX_RUNNER_ENGINE?.trim() || 'codex'
  if (engine !== 'codex' && engine !== 'agy') throw new Error('CODEX_RUNNER_ENGINE must be codex or agy')
  const effort = (v?: string) => engine === 'codex' ? effortOf(v)
    : /^(none|low|medium|high|xhigh|max)$/.test(v?.trim() ?? '') ? v!.trim() : null
  const root = (env.CODEX_RUNNER_ROOT || join(home, `onsen-${engine}`)).replace(/\/+$/, '')
  const stateDir = env.CODEX_RUNNER_STATE_DIR || join(root, '.runner')
  const agent = (env.CODEX_RUNNER_AGENT || engine).trim()
  const file = env.CRAB_LABS_PLUGINS_ENV ?? join(home, '.config', 'crab-labs-plugins', 'env')
  const fixed = (key: RowSetting) => env === process.env && fleetConfigApplied.includes(key) ? undefined : env[key]
  const switches = new Map<RowSetting, BridgeSwitch>()
  const rowSetting = (key: RowSetting) => {
    if (!switches.has(key)) switches.set(key, new BridgeSwitch({ agent, key, file, plist: fixed(key) }))
    return switches.get(key)!.value()
  }
  const legacy = fixed('ONSEN_WORK')
  const owner = fixed('ONSEN_OWNER')?.trim()
  return {
    sessionsFrom: env.CODEX_RUNNER_SESSIONS_FROM,
    engine, agyBin: env.AGY_BIN || 'agy', agent, rowSetting, workRows: legacy?.trim() ? featureOn(false, legacy, agent) : undefined,
    base: ((env.ONSEN_BASE ?? '').trim() || 'https://core.kbro.ai/api/onsen').replace(/\/+$/, ''),
    credentialFile: env.CODEX_RUNNER_CREDENTIAL_FILE || join(home, `.config/mesh/${engine}.credential`),
    host: (env.ONSEN_HOST || '').trim() || hostname().replace(/\.local$/, ''),
    root, stateDir, logFile: env.CODEX_RUNNER_LOG || join(stateDir, 'runner.log'),
    codexBin: env.CODEX_BIN || 'codex', sandbox: env.CODEX_RUNNER_SANDBOX || 'workspace-write',
    max: Math.floor(num(env.CODEX_RUNNER_MAX, 3)), timeoutMs: num(env.CODEX_RUNNER_TIMEOUT_S, 1800) * 1000,
    killGraceMs: num(env.CODEX_RUNNER_KILL_GRACE_S, 10) * 1000, waitS: num(env.CODEX_RUNNER_WAIT_S, 25),
    maxFiles: 20, maxFileBytes: 25 * 1024 * 1024, lookupDelayMs: 35_000, retryMs: 15_000, adoptPollMs: 2_000,
    ...(engine === 'agy' ? { codexHome: null, childHome: null } : codexHomes(env, root)), authFrom: env.CODEX_RUNNER_AUTH_FROM || join(home, '.codex'),
    fleetRules: (env.CODEX_RUNNER_FLEET_RULES ?? '').trim() === 'off' ? null : ((env.CODEX_RUNNER_FLEET_RULES ?? '').trim() || join(home, '.claude', 'CLAUDE.md')),
    devTimeoutMs: num(env.CODEX_RUNNER_DEV_TIMEOUT_S, 3600) * 1000,
    devRepos: devRepos(env.CODEX_RUNNER_DEV_REPOS, home),
    devPg: (env.CODEX_RUNNER_DEV_PG || 'postgresql://postgres@127.0.0.1:55432').trim(),
    devBench: (env.CODEX_RUNNER_DEV_BENCH || '').trim().replace(/\/+$/, ''), devBenchTokens: (env.CODEX_RUNNER_DEV_BENCH_TOKENS || '').trim().replace(/\/+$/, ''),
    keepMs: /^(0|off)$/i.test((env.CODEX_RUNNER_KEEP_H ?? '').trim()) ? 0 : num(env.CODEX_RUNNER_KEEP_H, 24) * 3_600_000,
    sweepMs: num(env.CODEX_RUNNER_SWEEP_S, 3600) * 1000,
    homeThread: THREAD_RE.test((env.CODEX_RUNNER_HOME_THREAD ?? '').trim()) ? env.CODEX_RUNNER_HOME_THREAD!.trim() : null,
    progress: env.CODEX_RUNNER_PROGRESS === '1',
    alertTo: MEMBER_NAME_RE.test((env.CODEX_RUNNER_ALERT_TO ?? '').trim()) ? env.CODEX_RUNNER_ALERT_TO!.trim() : null,
    homeThreadBad: (env.CODEX_RUNNER_HOME_THREAD ?? '').trim() && !THREAD_RE.test(env.CODEX_RUNNER_HOME_THREAD!.trim()) ? env.CODEX_RUNNER_HOME_THREAD!.trim().slice(0, 60) : null,
    reportConversation: /^[A-Za-z0-9_-]{1,64}$/.test((env.CODEX_RUNNER_REPORT_CONVERSATION ?? '').trim()) ? env.CODEX_RUNNER_REPORT_CONVERSATION!.trim() : null,
    owner: owner && MEMBER_NAME_RE.test(owner) ? owner : null,
    take: switchOn(env.ONSEN_TAKE, agent),
    mail: (env.CODEX_RUNNER_MAIL ?? '').trim() === '1',
    mailBad: /^(0|1)?$/.test((env.CODEX_RUNNER_MAIL ?? '').trim()) ? null : env.CODEX_RUNNER_MAIL!.trim().slice(0, 60),
    priority: (env.CODEX_RUNNER_PRIORITY ?? '').trim() === '1',
    wake: (env.CODEX_RUNNER_WAKE ?? '').trim() === '1',
    mergeCalls: (env.CODEX_RUNNER_MERGE_CALLS ?? '').trim() === '1',
    wallForward: MEMBER_NAME_RE.test((env.CODEX_RUNNER_WALL_FORWARD ?? '').trim()) ? env.CODEX_RUNNER_WALL_FORWARD!.trim() : null,
    wallProbeMs: num(env.CODEX_RUNNER_WALL_PROBE_S, 60) * 1000,
    runnerHome: home, inheritedHome: env.CODEX_HOME || join(home, '.codex'),
    wallDir: env.USAGE_WALL_DIR?.trim() || join(home, '.claude', 'usage-wall'),
    profileTool: env.CODEX_RUNNER_PROFILE_TOOL ?? join(home, '.claude', 'tools', 'codex-swap.py'),
    swapTool: env.CODEX_RUNNER_SWAP_TOOL ?? join(home, '.claude', 'tools', 'codex-swap.py'),
    agyLoginFile: env.CODEX_RUNNER_AGY_LOGIN_FILE,
    wakeBad: /^(0|1)?$/.test((env.CODEX_RUNNER_WAKE ?? '').trim()) ? null : env.CODEX_RUNNER_WAKE!.trim().slice(0, 60),
    wakePollMs: Math.max(1, Math.min(60, Number(env.CODEX_RUNNER_WAKE_POLL_S) || 3)) * 1000,
    priorityBad: /^(0|1)?$/.test((env.CODEX_RUNNER_PRIORITY ?? '').trim()) ? null : env.CODEX_RUNNER_PRIORITY!.trim().slice(0, 60),
    tmuxBin: tmuxBinOf(env), tmuxRoot: ((env.CODEX_RUNNER_TMUX_ROOT ?? '').trim() || '/tmp').replace(/\/+$/, '') || '/tmp',
    model: /^[A-Za-z0-9._:-]{1,80}$/.test((env.CODEX_RUNNER_MODEL ?? '').trim()) ? env.CODEX_RUNNER_MODEL!.trim() : null,
    effort: effort(env.CODEX_RUNNER_EFFORT),
    // Chiron #200750 (11-27; Joey told, TG chiron:2929 and 2884): a #dev item thinks at max; ultra is accepted but not the default (its sharding
    // with the sandbox and the time limit is not measured)
    devEffort: effort(env.CODEX_RUNNER_DEV_EFFORT) ?? (engine === 'agy' ? null : 'max'),
  }
}
function codexHomes(env: NodeJS.ProcessEnv, root: string): { codexHome: string | null; childHome: string | null } {
  const v = (env.CODEX_RUNNER_CODEX_HOME ?? '').trim()
  if (v === 'inherit') throw Error('inherit is unsafe on downgrade, set CODEX_RUNNER_CODEX_HOME explicitly')
  const codexHome = (v || join(root, '.codex-home')).replace(/\/+$/, '')
  return { codexHome, childHome: (env.CODEX_RUNNER_CHILD_HOME || '').trim() || join(codexHome, 'home') }
}

// ------------------------------------------------------------------ Codex's own home (--setup)
/** the config.toml of Codex's own home: nothing of the Mac's personal setup. Its model: the runner's own (CODEX_RUNNER_MODEL / _EFFORT), else what
 *  this home's config.toml already says (`current`); never the personal config's (Chiron mesh 13227) */
export function cleanConfig(current: string, own: { model?: string | null; effort?: string | null; root?: string | null } = {}): string {
  const line = (k: string, v: string | null | undefined): string[] => v ? [`${k} = "${v}"`] : []
  const keep = own.model || own.effort
    ? [...line('model', own.model), ...line('model_reasoning_effort', own.effort)]
    : current.split('\n').filter(l => /^\s*(model|model_reasoning_effort)\s*=\s*"[^"\n]*"\s*$/.test(l)).map(l => l.trim())
  const tables = memberTables(current)
  const base = ['# codex-runner: the Onsen member runs with this Codex home, not the Mac\'s personal one (WO-184 part 2, Chiron 08:49Z note 2).',
    '# No MCP servers, no plugins, no apps, no skills, no hooks, no memories, no browser or computer use. Its persona is this home\'s AGENTS.md;',
    '# the fleet\'s rules are <member root>/AGENTS.md (WO-243). --setup --force keeps the member\'s [sandbox_workspace_write] and [projects."…"].',
    ...(keep.length ? ['# the model: the runner\'s own (CODEX_RUNNER_MODEL / CODEX_RUNNER_EFFORT; every run is also given them), never the personal config\'s', ...keep] : []),
    ...(own.root ? ['', ...WORLD_KEYS] : []),
    '', '[features]', 'image_generation = true', 'plugins = false', 'apps = false', 'hooks = false', 'memories = false', 'browser_use = false',
    'computer_use = false', 'in_app_browser = false', '', '[skills.bundled]', 'enabled = false', '', ...tables].join('\n')
  return own.root ? worldConfig(base, own.root).text : base
}
/** WO-243: the top-level keys that make the member's root a Codex project root (its AGENTS.md, the fleet's rules, is read) */
const WORLD_KEYS = ['# the fleet\'s rules (WO-243, Joey TG mnemosyne:334): the member root is the project root (marker .codex-root); its AGENTS.md links to',
  '# the same rules every Claude member reads each turn; the persona stays in this home\'s AGENTS.md',
  'project_root_markers = [".codex-root"]', 'project_doc_max_bytes = 131072']
const tomlKey = (k: string): string => `"${k.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
/** the member's own tables kept by --force: [sandbox_workspace_write] and every [projects."…"], with the comment lines right above them */
export function memberTables(current: string): string[] {
  const lines = current.split('\n'), out: string[] = []
  let take = false
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    const h = /^\s*\[([^\]]+)\]\s*$/.exec(l)
    if (h) {
      take = /^(sandbox_workspace_write|projects\.".*")$/.test(h[1]!.trim())
      if (take) {
        let k = i
        while (k > 0 && /^\s*#/.test(lines[k - 1]!)) k--
        out.push(...lines.slice(k, i))
      }
    }
    if (take) out.push(l)
  }
  while (out.length && !out.at(-1)!.trim()) out.pop()
  return out.length ? [...out, ''] : []
}
/** WO-243: what config.toml needs for the fleet's rules to be read: the two top-level keys (before the first table) and the root trusted.
 *  Only what is missing is added; nothing else changes */
export function worldConfig(text: string, root: string): { text: string; added: string[] } {
  const added: string[] = []
  let lines = text.split('\n')
  const firstTable = (): number => { const i = lines.findIndex(l => /^\s*\[/.test(l)); return i < 0 ? lines.length : i }
  const top = (): string[] => lines.slice(0, firstTable())
  const want: Array<[string, string]> = [['project_root_markers', 'project_root_markers = [".codex-root"]'], ['project_doc_max_bytes', 'project_doc_max_bytes = 131072']]
  const missing = want.filter(([k]) => !top().some(l => new RegExp(`^\\s*${k}\\s*=`).test(l)))
  if (missing.length) {
    const at = firstTable()
    const block = missing.length === want.length ? WORLD_KEYS : missing.map(([, v]) => v)
    lines = [...lines.slice(0, at), ...block, '', ...lines.slice(at)]
    added.push(...missing.map(([k]) => k))
  }
  const header = `[projects.${tomlKey(root)}]`
  if (!lines.some(l => l.trim() === header)) {
    while (lines.length && !lines.at(-1)!.trim()) lines.pop()
    lines.push('', header, 'trust_level = "trusted"', '')
    added.push(`projects."${root}" trusted`)
  }
  return { text: lines.join('\n'), added }
}
/** make (or check) Codex's own home: the folders, config.toml, a private auth.json and auth.lock, and the rollouts of the sessions the runner already has, so they resume. Returns the lines to print. */
export function setupCodexHome(cfg: Cfg, o: { force?: boolean } = {}): string[] {
  if (!cfg.codexHome || !cfg.childHome) throw new Error('Codex runner requires a dedicated home')
  mkdirSync(cfg.codexHome, { recursive: true, mode: 0o700 })
  if (!privateHome(cfg)) throw new Error('Codex runner needs a private home owned by the current user (0700)')
  const owner = exclusive(join(cfg.codexHome, '.runner-owner.lock'))
  if (owner === null) throw new Error('Codex home busy')
  try {
    // A supervisor can outlive its runner, including across a deployment.
    const idle = exclusive(join(cfg.codexHome, '.jobs.lock'))
    if (idle === null) throw new Error('Codex home busy')
    try { return installHome(cfg, o) } finally { closeSync(idle) }
  } finally { closeSync(owner) }
}

function installHome(cfg: Cfg, o: { force?: boolean }): string[] {
  if (!cfg.codexHome || !cfg.childHome) throw new Error('Codex runner requires a dedicated home')
  const out: string[] = []
  mkdirSync(cfg.childHome, { recursive: true, mode: 0o700 })
  const conf = join(cfg.codexHome, 'config.toml')
  const root = cfg.fleetRules ? cfg.root.replace(/\/+$/, '') : null          // WO-243: the fleet's rules read from the member root
  if (!existsSync(conf) || o.force) {
    let current = ''
    try { current = readFileSync(conf, 'utf8') } catch {}
    writeFileSync(conf, cleanConfig(current, { model: cfg.model, effort: cfg.effort, root }), { mode: 0o600 })
    out.push(`wrote ${conf}`)
  } else {
    const w = root ? worldConfig(readFileSync(conf, 'utf8'), root) : { text: '', added: [] as string[] }
    if (w.added.length) { writeFileSync(conf, w.text, { mode: 0o600 }); out.push(`added to ${conf}: ${w.added.join(', ')} (the rest kept; --force writes it again)`) }
    else out.push(`kept ${conf} (--force writes it again)`)
  }
  if (root && cfg.fleetRules) {                                       // WO-243: <root>/.codex-root and <root>/AGENTS.md → the fleet's rules
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const marker = join(root, '.codex-root')
    if (existsSync(marker)) out.push(`kept ${marker}`)
    else { writeFileSync(marker, '', { mode: 0o644 }); out.push(`wrote ${marker} (the member root is Codex's project root)`) }
    const link = join(root, 'AGENTS.md')
    let st: ReturnType<typeof lstatSync> | null = null
    try { st = lstatSync(link) } catch {}
    if (st?.isSymbolicLink() && readlinkSync(link) === cfg.fleetRules) out.push(`kept ${link} -> ${cfg.fleetRules}`)
    else if (st) out.push(`left ${link}: it is there and not a link to ${cfg.fleetRules} (move it away, then --setup again)`)
    else {
      if (!existsSync(cfg.fleetRules)) out.push(`no ${cfg.fleetRules}: ${link} links to it all the same (read once it is there)`)
      symlinkSync(cfg.fleetRules, link)
      out.push(`linked ${link} -> ${cfg.fleetRules} (the fleet's rules, read by every run)`)
    }
  }
  out.push(...installProfile(cfg, !!o.force), installSessions(cfg))
  return out
}
/** Codex's own home is there: its config and a login it can read */
export function codexHomeReady(cfg: Cfg): string | null {
  if (cfg.engine === 'agy') return null
  if (!cfg.codexHome) return 'Codex 需要獨立的專用目錄'
  if (!existsSync(join(cfg.codexHome, 'config.toml'))) return `Codex 的專用設定還沒建好（${cfg.codexHome}/config.toml 不在）：在 Mac mini 跑 codex-runner.ts --setup`
  if (!privateLogin(cfg)) return `Codex 的專用設定沒有登入（${cfg.codexHome}/auth.json 不在或連不到）：在 Mac mini 跑 codex-runner.ts --setup`
  return null
}

// ------------------------------------------------------------------ Onsen, with the codex credential
export type Answer = { status: number; json: any } | null
export class Onsen {
  private tok: { mtime: number; value: string | null } = { mtime: -1, value: null }
  readonly origin: string
  private readonly fetch: ReturnType<typeof serviceFetch>
  constructor(readonly base: string, readonly credentialFile: string, private readonly writeLog: HttpLog = stderrLog) {
    this.origin = new URL(base).origin
    this.fetch = serviceFetch(writeLog)
  }
  /** the credential (re-read when the file changes); null when it is missing or not a mesh credential. Never logged. */
  token(): string | null {
    try {
      const m = statSync(this.credentialFile).mtimeMs
      if (m !== this.tok.mtime) { const v = readFileSync(this.credentialFile, 'utf8').trim(); this.tok = { mtime: m, value: v.startsWith('mesh_') ? v : null } }
    } catch { this.tok = { mtime: -1, value: null } }
    return this.tok.value
  }
  /** one JSON request to base + path; null = no credential; throws on a network error or the timeout. headers / signal: the take code's
   *  (an Idempotency-Key on a take; the peek's abort) */
  async req(method: string, path: string, body?: unknown, timeoutMs = 15_000, headers?: Record<string, string>, signal?: AbortSignal): Promise<Answer> {
    const t = this.token()
    if (!t) {
      if (method !== 'GET') warnWrite(this.writeLog, method, path, body, 'no mesh credential')
      return null
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    return serviceJson(this.fetch, this.writeLog, this.base + path, { method, headers: { ...(headers ?? {}), Authorization: `Bearer ${t}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: signal ? AbortSignal.any([timeout, signal]) : timeout }, body)
  }
  /** POST /v1/files: the file's bytes, its type, its name (percent-encoded), an Idempotency-Key */
  async upload(file: string, name: string, mime: string, idem: string, timeoutMs = 300_000): Promise<Answer> {
    const t = this.token()
    if (!t) { warnWrite(this.writeLog, 'POST', '/v1/files', undefined, 'no mesh credential'); return null }
    return serviceJson(this.fetch, this.writeLog, `${this.base}/v1/files`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': mime,
      'X-File-Name': encodeURIComponent(name), 'Idempotency-Key': idem }, body: readFileSync(file), signal: AbortSignal.timeout(timeoutMs) })
  }
  /** an attachment's url, only on Onsen's own origin (the credential goes nowhere else) */
  async download(url: string, dest: string, timeoutMs = 300_000): Promise<{ ok: boolean; bytes?: number; why?: string }> {
    let u: URL
    try { u = new URL(url) } catch { return { ok: false, why: 'not a url' } }
    if (u.origin !== this.origin) return { ok: false, why: `not on Onsen (${u.origin})` }
    const t = this.token()
    if (!t) return { ok: false, why: 'no credential' }
    const r = await this.fetch(u.href, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(timeoutMs) })
    if (r.status !== 200) return { ok: false, why: `HTTP ${r.status}` }
    const buf = Buffer.from(await r.arrayBuffer())
    writeFileSync(dest, buf)
    return { ok: true, bytes: buf.length }
  }
}

// ------------------------------------------------------------------ state
export type Att = { name: string | null; mime: string | null; kind: string | null; url: string | null }
export type JobState = 'lookup' | 'queued' | 'held' | 'forwarding' | 'starting' | 'running' | 'finishing' | 'done' | 'failed' | 'skipped'
type WallProbe = 'probe_after_switch' | 'probe_after_reset' | 'probe_retry'
/** a person_message's delivery-fact key: the message's own numbers on its client (POST /deliveries/batch client, chat, client_msg_id) */
export type FactRef = { client: string; chat: string; client_msg_id: string }
export type Job = {
  /** call: a Call or a follow-up (the inbox); say: Joey on the page (the forms inbox); person: a person's message (the inbox, person_message) */
  id: string; source: 'call' | 'say' | 'person'; key: string; text: string; attachments: Att[]; state: JobState; received_at: string
  call_id?: string | null; number?: number | null; caller?: string; kind?: string; no_reply?: boolean; lookup_at?: string
  /** the session's thread (an agent's item); hop: the item's hop, the answer's is one more */
  thread?: string; thread_given?: boolean; hop?: number
  inbox_key?: string
  message_id?: string; chat?: string
  /** person: its Onsen conversation (the answer goes there), via telegram | web, the key of its delivery facts (null: none can be written),
   *  what the prompt says besides the text (the message it replies to, the quote, where it was forwarded from) */
  conversation_id?: string; via?: string; fact_ref?: FactRef | null; context?: string[]
  dir?: string; n?: number; resumed?: string | null; images?: string[]; notes?: string[]
  started_at?: string; ended_at?: string; pid?: number | null; exit?: number | null; signal?: string | null; timed_out?: boolean
  /** WO-235: how many of this run's commentary messages went into the conversation as progress (CODEX_RUNNER_PROGRESS=1) */
  progress_sent?: number
  /** WO-235: the answer's delivery check, kept on disk so a restart does it too: the Onsen message, when it is due, how many times the
   *  answer was written again, and done once it was delivered or reported */
  delivery?: { mid: string; due: string; tries: number; done?: boolean }
  /** WO-236: the person messages of the same session that were still queued when this one started, run together with it (their job ids;
   *  each of those is skipped with merged_into = this one) */
  merged?: string[]; merged_into?: string
  /** WO-236: the messages this run answers, in order (this job's own first), for the prompt */
  parts?: Array<{ id: string; mid: string; at: string; text: string; context?: string[] }>
  /** the original input for each job before merging and adding delivery notes */
  own_text?: string
  cli_lock?: string
  attempt?: string; generation?: number; process_start?: string; group?: number
  review?: { episode?: string; session?: string; effects?: 'used' | 'none' | 'unknown'; tool?: string
    reported?: boolean; acknowledged?: string }
  workspace?: string; input_files?: string[]; output_owner?: string
  run_auth?: string | null
  run_model?: string | null; run_config?: string
  /** Number of forwards shown in this run (older state used true). Later forwards stay for the next run. */
  wall_list?: number | true
  /** WO-237: this job reads the answer to a Call this member made (that Call's id); its reaction goes where that Call was made for */
  answer_to?: string
  /** a schedule's run: the conversation its answer is also written into (CODEX_RUNNER_REPORT_CONVERSATION, set at intake) */
  report_to?: string
  /** WO-212: the Onsen Item this job came from (its member on take): in_session when it starts, completed when it is over (after its Call's
   *  result landed); the claim is in state.items. None: a job from the pull or the forms inbox */
  item_id?: string
  /** WO-212: the answer written into a person's conversation (the completed report's response_message_ids) */
  answer_mid?: string
  /** WO-240 (CODEX_RUNNER_MAIL=1): the mailbox mail this job handles (kind mail, source call): its id; who sent it, its title and ticket (the
   *  open); the reply (its mail id), or why Onsen refused it, or declined (the run's last message began 不回信); reply_tries: replies sent
   *  whose outcome was not known (no answer, 5xx, a restart), so the next attempt first asks Onsen whether it is there */
  mail?: { id: string; from?: string; title?: string; ticket?: string | null; reply_id?: string; reply_refused?: string; declined?: boolean
    reply_tries?: number }
  /** CODEX_RUNNER_PRIORITY=1: the schedule a scheduled run belongs to (refs.schedule): its older fires still queued are merged into the newest */
  schedule?: string
  /** CODEX_RUNNER_WAKE=1: this run is the member woken by its own registration (codex-wake): which one, and done or overdue */
  wake?: { id: string; label: string; what: 'done' | 'overdue' }
  updated_at?: string; first_started_at?: string
  outcome?: 'completed' | 'failed'; result_text?: string; files?: string[]; skipped_files?: string[]
  uploads?: Record<string, string>; steps?: Record<string, boolean>; why?: string
  /** a #dev item (Chiron mesh 13257): the repo it asked for, the clone the runner made in its folder, the branch, the base it started from,
   *  where the branch went (pushed: the ref and commit; push_error: why not), and whether its one automatic continuation was used */
  dev?: { repo: string; local: string; clone: string; branch: string; base: string; origin: string; pushed?: string; push_error?: string;
    commits?: string[]; continued?: boolean }
}
/** one Codex session: an agent's thread (key t:<thread>) or a person's conversation (key say:<chat>: the page's say rows and that chat's
 *  person_message items alike, one conversation; conv:<conversation id> for a person_message with no client chat) */
export type Sess = { dir: string; conversation_id: string | null; session_id: string | null; runs: number; thread: string | null; first_number: number | null }
type Forward = {
  item_id: string; call_id: string | null; job?: string; to: string; dedupe: string
  from: string; kind: string; until: string; body: string; line: string; receipt?: string; header?: string
}
export type State = { v: 1; seq: number; jobs: Job[]; sessions: Record<string, Sess>; says: string[]
  span: { id: string; started_at: string; trigger: any } | null; last_turn: { id: string; outcome: 'done' | 'failed' | 'interrupted'; ended_at: string } | null
  idle_since: string | null; last_activity_at: string | null
  /** The reset time is a probe deadline. Keep the episode (and the bridge's blocker) until a probe gets through. */
  walled_until?: string | null; walled_since?: string | null; walled_note?: string | null
  last_probe?: { key:string; at:number }
  wall_last_at?: string | null; wall_auth?: string | null
  generation?: number; verified_at?: number; verified_model?: string; verified_account?: string | null
  observed_login?: string | null
  repaired_login?: string
  assignment_failure?: {since:string; status:string; next:number}
  repair_version?: string | null
  login_check?: { id: string; since: string; job?: string; failed?: boolean; repaired?: boolean; next?: number }
  published_episode?: string
  episode?: Episode
  /** Saved with the transition. A lost acknowledgement replays the exact same Onsen write. */
  notice_failure?: {key:string; status:number; at:string}
  wall_notices?: Array<{ to?: string; conversation_id?: string; sender: 'system:alert'; body: string; idem_key: string; sent_at: string }>
  /** CODEX_RUNNER_WALL_FORWARD: what was forwarded while walled (listed at the start of the first run after) */
  forwards?: Record<string, Forward>
  wall_forwarded?: Array<{ at: string; from: string; kind: string; call_id: string | null; line: string; to: string; until: string }> } & ItemsState
const BUSY: ReadonlySet<JobState> = new Set(['starting', 'running', 'finishing'])
const OPEN: ReadonlySet<JobState> = new Set(['lookup', 'queued', 'held', 'forwarding', 'starting', 'running', 'finishing'])
const KEEP_DONE = 200
const JOB_VISIBLE_MS = 10 * 60_000

function jobEventAt(j: Job): number {
  return Math.max(...[j.received_at, j.started_at, j.ended_at, j.updated_at, j.state === 'skipped' && !j.updated_at ? j.lookup_at : undefined]
    .map(at => Date.parse(at ?? '') || 0))
}

const rowText = (s: string, max: number) => Array.from(redact(s).replace(/\s+/g, ' ').trim()).slice(0, max).join('')

function jobRows(jobs: Job[], now: number, detail: boolean): JobActivity[] {
  const rows: JobActivity[] = []
  for (const j of jobs) {
    const open = OPEN.has(j.state), eventAt = jobEventAt(j)
    if (!open && now - eventAt >= JOB_VISIBLE_MS) continue
    const dev = j.dev ?? devAsk(j.text)
    const description = dev?.repo ? `#dev repo=${dev.repo}${dev.branch ? ' branch=' + dev.branch : ''}` : j.text
    const state = open ? 'running' : j.state === 'done' ? 'finished' : 'stopped'
    const result = state === 'running' ? null : state === 'finished' ? j.dev?.pushed ?? j.dev?.push_error ?? '已完成'
      : j.why ?? j.result_text?.split('\n', 1)[0] ?? '已停止'
    // A later job may reuse the same session folder. Its writes do not extend a settled row's lifetime.
    const activity = open && j.dir ? Math.max(eventAt, lastUsed(j.dir)) : eventAt
    rows.push({ id: j.id, kind: 'job', ...(j.caller ? { for: rowText(j.caller, 120) } : {}),
      description: rowText(description, dev?.repo ? 300 : 80), started_at: j.first_started_at ?? j.started_at ?? j.received_at,
      last_activity_at: new Date(Math.min(activity, now)).toISOString(), state: !detail && state === 'finished' ? 'stopped' : state,
      ...(detail ? { parent: 'main', depth: 1, ...(result === null ? {} : { result: rowText(result, 300) }) } : {}) })
  }
  return rows.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running')
    || b.last_activity_at.localeCompare(a.last_activity_at) || a.id.localeCompare(b.id)).slice(0, MAX_AGENT_ROWS)
}

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.ts': 'text/plain', '.py': 'text/x-python',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.zip': 'application/zip', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
export const mimeOf = (name: string): string => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream'
const isImage = (a: Att): boolean => a.kind === 'photo' || /^image\/(png|jpeg|gif|webp)$/.test(a.mime ?? '')
/** a file name safe in the folder: its last path part, no control characters, not hidden, not the runner's own names */
export function safeName(name: string | null, fallback: string): string {
  let n = String(name ?? '').split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g, '').trim()
  n = n.replace(/^\.+/, '')
  if (!n || /^last-\d+\.txt$/.test(n)) n = fallback
  return n.slice(0, 200)
}
/** a thread as the lanes write it (telegram-http lanes: <agent>#t-<hex>, what a daemon carries over to a reply); Codex's new ones are codex#t-<12 hex> */
export const THREAD_RE = /^[a-z0-9_-]{1,32}#t-[0-9a-f]{4,16}$/i
const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/   // CODEX_RUNNER_ALERT_TO
export const newThread = (agent: string): string => `${agent}#t-${Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('')}`
/** an item's thread: payload.thread, else refs.thread (a string the lanes would write); null: none */
export function threadOf(it: { payload?: Record<string, unknown>; refs?: Record<string, unknown> | null }): string | null {
  for (const v of [it.payload?.thread, it.refs?.thread]) if (typeof v === 'string' && v.length <= 120 && THREAD_RE.test(v.trim())) return v.trim()
  return null
}
/** the delivery-fact key of a person_message (payload as onsen_person.payload_of writes it): the message's own numbers on its client. via
 *  telegram (any bridge's client): client.name, client.chat, client.msg_id (the alias the bridge wrote, which /deliveries/batch resolves to the
 *  message and turns into the bridge's receipt); via web: the conversation's client and chat with form-<message id>, as the page's say rows
 *  have it. null: no client side (a conversation said in Onsen only) or no number */
export function factRefOf(p: Record<string, any>, mid: string): FactRef | null {
  const cl = p.client && typeof p.client === 'object' ? p.client as Record<string, any> : null
  const client = typeof cl?.name === 'string' && cl.name ? cl.name : null
  const chat = cl?.chat != null && String(cl.chat) !== '' ? String(cl.chat) : null
  if (!client || !chat) return null
  if (p.via === 'web') return { client, chat, client_msg_id: `form-${mid}` }
  const n = cl!.msg_id != null && String(cl!.msg_id) !== '' ? String(cl!.msg_id) : null
  return n ? { client, chat, client_msg_id: n } : null
}
/** what a person_message says besides its text, as lines of the prompt: the message it replies to, the passage quoted, where it was forwarded from */
export function contextOf(p: Record<string, any>): string[] {
  const out: string[] = []
  const r = p.reply_to && typeof p.reply_to === 'object' ? p.reply_to as Record<string, any> : null
  if (r) out.push(`（這一則回覆${typeof r.from === 'string' && r.from ? ` ${r.from} ` : ''}的一則訊息${typeof r.text === 'string' && r.text.trim() ? `：「${cut(r.text.trim(), 500)}」` : ''}）`)
  if (typeof p.reply_quote === 'string' && p.reply_quote.trim()) out.push(`（引用其中這一段：「${cut(p.reply_quote.trim(), 1000)}」）`)
  if (typeof p.forward_from === 'string' && p.forward_from.trim()) out.push(`（轉傳自 ${cut(p.forward_from.trim(), 200)}）`)
  return out
}
/** WO-240: what the runner tells a mail run about the protocol (Joey TG mnemosyne:302: the runner never writes a reply on the model's behalf;
 *  whether to reply, and what, is the model's own decision) */
export const MAIL_PROTOCOL = 'runner 已經替你打開這封信（寄件人看到已讀），跑完替你勾掉。照信處理。要不要回寄件人由你決定：要回，這一跑最後一段話就是回信，'
  + 'runner 原文寄回這封信（最多 3500 字，超過 Onsen 不收）；不用回，最後一段的第一行只寫「不回信」（後面可寫原因），runner 不寄任何東西。不要用別的方法另外回這封信。'
/** WO-240: a mail as the run reads it (GET /mail/<id>'s fields; ticket: the number of its board ticket, if any; replyPolicy: v1's
 *  reply_policy, null when v1 did not answer: then no_reply decides). Facts and the protocol only: no reply text */
export function mailPrompt(m: { id: string | number; from: string; title: string; ask?: string | null; body: string; deadline?: string | null
  reply_to_id?: string | number | null; no_reply?: boolean }, o: { ticket?: string | null; replyPolicy?: string | null } = {}): string {
  const wants = o.replyPolicy ? o.replyPolicy === 'required' : m.no_reply !== true
  return [`〔信 #${m.id}〕寄件人：${m.from}｜標題：${m.title}`,
    ...(m.ask ? [`要你：${m.ask}`] : []),
    ...(o.ticket ? [`工單：WO-${o.ticket}`] : []),
    ...(m.deadline ? [`期限：${m.deadline}`] : []),
    ...(m.reply_to_id != null && String(m.reply_to_id) !== '' ? [`回覆 #${m.reply_to_id}`] : []),
    wants ? '寄件人要你回' : '寄件人標了不用回',
    '── 內文 ──', m.body, '── 內文完 ──', '', MAIL_PROTOCOL].join('\n')
}
/** WO-240: the run's last message declines to reply: its first non-empty line, without markdown decoration (* _ # > ` and spaces) and a
 *  trailing colon, starts with 不回信 */
export function declinesReply(text: string): boolean {
  const first = text.split('\n').find(l => l.trim()) ?? ''
  return first.replace(/[*_#>`\s]/g, '').replace(/[：:]+$/, '').startsWith('不回信')
}
/** CODEX_RUNNER_PRIORITY=1: an alert's monitor, from the dispatcher's line 「【警報 <severity>】alert <id>：<source> / <node> / <chart> = <value>」
 *  (BTCC dispatcher.py alert_text): severity|source|node. The id, the chart and the times differ from one alert to the next, so the whole
 *  text never repeats. null: no such line (never merged) */
export function alertKey(text: unknown): string | null {
  const m = /【警報\s*([^】]*)】\s*alert\s+\d+\s*[：:]\s*(.+?)\s+\/\s+(.+?)\s+\/\s/.exec(String(text ?? ''))
  return m ? `${m[1]!.trim()}|${m[2]!.trim()}|${m[3]!.trim()}` : null
}
const ALERT_MERGED = (into: string | null | undefined, schedule = false): string => schedule
  ? `（codex-runner）這一輪沒有單獨跑：同一個排程較新的一輪${into ? `（Call ${into}）` : ''}會跑，這一輪併進那一輪。`
  : `（codex-runner）這一則沒有單獨跑：同一監控較新的警報${into ? `（Call ${into}）` : ''}會處理，這一則併進那一則。`
/** CODEX_RUNNER_PRIORITY=1: what an alert or a schedule's fire is merged by: the monitor (alertKey), or the schedule (refs.schedule); else its own */
export function lowKey(r: { id: string; kind: string; payload?: Record<string, any>; refs?: Array<{ kind: string; value: string }> | null }): string {
  if (r.kind === 'alert') return alertKey(r.payload?.text) ?? `item:${r.id}`
  const s = (r.refs ?? []).find(x => x.kind === 'schedule')?.value
  return s != null && String(s).trim() ? `schedule:${String(s).trim()}` : `item:${r.id}`
}
const ago = (fromIso: string, now: number): string => {
  const s = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000))
  return s < 120 ? `${s} 秒` : s < 7200 ? `${Math.round(s / 60)} 分` : `${(s / 3600).toFixed(1)} 小時`
}
/** CODEX_RUNNER_WAKE=1: what a woken run reads. Facts only (what ended, how, where its output is); the runner writes no answer to anyone */
export function wakePrompt(r: WakeReg, what: 'done' | 'overdue', o: { exit?: string | null; tail?: string; now: number }): string {
  const how = r.kind === 'run' ? `指令：${r.cmd}（pid ${r.pid}，在 ${r.cwd}）` : r.kind === 'file' ? `等的檔：${r.file}` : `等的程序：pid ${r.pid}`
  const head = what === 'done'
    ? [`〔背景工作結束〕${r.label}（登記 ${r.id}）`, how,
      r.kind === 'run' ? `結束碼：${o.exit ?? '不知道（程序沒留下結束碼就不在了）'}` : r.kind === 'file' ? `檔案出現了：${r.file}` : `pid ${r.pid} 已經結束（這樣看不到結束碼）`,
      `登記於 ${r.registered_at}，${ago(r.registered_at, o.now)}後結束。`,
      ...(r.log ? [`紀錄：${r.log}${o.tail ? '（最後幾行在下面）' : ''}`] : []),
      ...(o.tail ? ['```', o.tail, '```'] : [])]
    : [`〔背景工作逾時〕${r.label}（登記 ${r.id}）`, how,
      `登記於 ${r.registered_at}，期限 ${r.deadline} 到了還沒結束（${r.kind === 'file' ? '檔案還沒出現' : `pid ${r.pid} 還在`}）。它結束時 runner 會再叫你一次；要停就自己停掉它，再 \`codex-wake cancel ${r.id}\`。`,
      ...(r.log ? [`紀錄：${r.log}`] : [])]
  return [...head, '', WAKE_FOOTER].join('\n')
}
export const WAKE_FOOTER = 'runner 在你用 codex-wake 登記的背景工作有了結果時叫醒你。沒有人在等這一跑的回覆，最後一段話不會送給任何人；接著做下一步，要讓誰知道就用你平常寄東西的方法。'
/** CODEX_RUNNER_WALL_FORWARD: an alert the forward member gets as a Call while the limit holds (Nestor #216700: a warning has its own copy
 *  addressed to him already, a forwarded one only rang Joey twice for one event) */
const critical = (text: unknown): boolean => /【警報\s*critical/i.test(String(text ?? ''))
/** a key as a folder name */
const folderOf = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'conversation'
const tail = (s: string, lines: number, chars: number): string => { const t = s.split('\n').slice(-lines).join('\n'); return t.length > chars ? '…' + t.slice(-chars) : t }
const cut = (s: string, n: number): string => s.length <= n ? s : s.slice(0, n - 1) + '…'
/** WO-236: an ISO time as 台北 MM-DD HH:MM:SS */
const taipei = (iso: string): string => { const t = Date.parse(iso); return Number.isNaN(t) ? iso : new Date(t + 8 * 3600_000).toISOString().slice(5, 19).replace('T', ' ') }
const dur = (ms: number): string => ms >= 60_000 ? `${Math.round(ms / 60_000)} 分鐘` : `${Math.round(ms / 1000)} 秒`
const size = (n: number): string => n >= 1_048_576 ? `${Math.round(n / 1_048_576)} MB` : `${n} bytes`

// ------------------------------------------------------------------ the folder: what a run made
const SCAN_MAX = 5000
// The job owns this directory. No comparison against a session-wide
// snapshot can attribute a file created by another attempt.
export function jobOutputs(dirRoot: string, inputs: string[], dev = false): string[] {
  const names: Array<[string,number]> = []
  const collect = (dir:string, depth:number) => {
    if (depth > 6 || !lstatSync(dir).isDirectory()) return
    for (const name of readdirSync(dir)) {
      if (names.length >= SCAN_MAX) return
      if (name.startsWith('.') || (!depth && (inputs.includes(name) || /^last-\d+\.txt$/.test(name)
        || name === 'GEMINI.md' || (dev && name === 'repo')))) continue
      const path = join(dir,name), st = lstatSync(path,{throwIfNoEntry:false})
      if (st?.isDirectory()) collect(path,depth+1)
      else if (st?.isFile() && st.nlink === 1) names.push([relative(dirRoot,path),st.mtimeMs])
    }
  }
  collect(dirRoot,0)
  return names.sort((a,b) => a[1]-b[1] || a[0].localeCompare(b[0])).map(x=>x[0])
}
/** WO-235: the text of the last agent_message (any phase) in a run's events, '' when none */
export function lastAgentText(file: string): string {
  let text = '', last = ''
  try { text = readFileSync(file, 'utf8') } catch {}
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('{')) continue
    try { const e = JSON.parse(line); if (e?.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string' && e.item.text.trim()) last = e.item.text.trim() } catch {}
  }
  return last
}
export function readEvents(file: string) {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch {}
  return turnEvidence('codex', text)
}
// A PID or a matching CLI name alone does not authorize a signal. The
// private supervisor keeps the attempt ID in argv for its entire lifetime.
function processStart(pid: number, attempt: string): string | null {
  if (!Number.isSafeInteger(pid) || pid < 2 || !/^[0-9a-f-]{36}$/.test(attempt)) return null
  if (process.platform === 'linux') {
    try {
      const root = '/proc/' + pid
      const stat = readFileSync(root + '/stat', 'utf8').split(') ').at(-1)!.split(' ')
      if (Number(stat[2]) !== pid || stat[0] === 'Z') return null
      const argv = readFileSync(root + '/cmdline', 'utf8').split('\0')
      return argv.at(-2) === attempt && argv.at(-3)?.endsWith('/runner-gate.py') ? stat[19]! : null
    } catch { return null }
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-ww', '-o', 'pgid=,lstart=,command='], { encoding: 'utf8', timeout: 1500 })
  const match = /^\s*(\d+)\s+(.{24})\s+(.*)$/m.exec(ps.stdout ?? '')
  return ps.status === 0 && match && Number(match[1]) === pid && match[3]!.trim().endsWith('/runner-gate.py ' + attempt)
    ? match[2]! : null
}

function processPresent(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 2) return false
  // An exited leader can remain visible to kill(pid, 0) until its
  // parent reaps it. Its streams are final and no signal is needed.
  if (process.platform === 'linux') {
    try {
      const status = readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1)!
      return !/^[ZX] /.test(status)
    } catch (e: any) { return e?.code !== 'ENOENT' }
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', timeout: 1500 })
  if (ps.status === 0 && ps.stdout?.trim()) return !ps.stdout.trim().startsWith('Z')
  try { process.kill(pid, 0); return true } catch (e: any) { return e?.code !== 'ESRCH' }
}

function ownsProcess(j: Job): boolean {
  return !!(j.pid && j.pid === j.group && j.attempt && j.process_start && processStart(j.pid, j.attempt) === j.process_start)
}
// ------------------------------------------------------------------ every job's own tmux (Chiron mesh 14825)
// 11-29 01:51–02:0xZ (Hephaestus 14820, eslogger): a Codex test's `tmux kill-server` with no -S reached /private/tmp/tmux-501/default, the
// one server every Mac mini agent runs in, a dozen times. Its own tmux wrapper had moved a too-long TMUX_TMPDIR to a /.vol path that tmux 3.6a
// refuses, and tmux fell back to the default socket. So each job gets: a short TMUX_TMPDIR of its own (<root>/<label>), its TMPDIR inside it
// (the temp paths a test makes stay short too), no TMUX, and the runner's tmux shim first on PATH, which adds -L <label> to a call that names
// no socket. When the job ends, every tmux socket under its folder is killed by that absolute path and the folder removed: never a call that
// could resolve to the default socket.
const TMUX_CANDIDATES = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']
export function tmuxBinOf(env: NodeJS.ProcessEnv): string | null {
  const v = (env.CODEX_RUNNER_TMUX ?? '').trim()
  if (v) return v.startsWith('/') && existsSync(v) ? v : null
  return TMUX_CANDIDATES.find(p => existsSync(p)) ?? null
}
/** a job's tmux label and folder name: cx-<agent>-<job id>, letters, digits, - and _ only */
export const tmuxLabel = (agent: string, id: string): string => `cx-${agent}-${id}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)
/** the shim the runner puts first on a job's PATH: a call with no -S / -L among tmux's own options (before the command) gets the job's label */
export function tmuxShim(real: string): string {
  const q = `'${real.replace(/'/g, `'\\''`)}'`
  return ['#!/bin/sh',
    '# codex-runner (Chiron mesh 14825): a Codex job\'s tmux never reaches the fleet\'s server. A call that names no socket with -S or -L',
    '# before the command gets this job\'s label (CODEX_RUNNER_TMUX_LABEL); everything else goes to the real tmux unchanged.',
    `real=${q}`,
    'skip=',
    'for a in "$@"; do',
    '  if [ -n "$skip" ]; then skip=; continue; fi',
    '  case "$a" in',
    '    -S*|-L*) exec "$real" "$@" ;;',
    '    -f|-c|-T) skip=1 ;;',
    '    --) break ;;',
    '    -*) ;;',
    '    *) break ;;',
    '  esac',
    'done',
    'exec "$real" -L "${CODEX_RUNNER_TMUX_LABEL:-cx-unlabelled}" "$@"', ''].join('\n')
}
/** the unix sockets under a folder (a few levels down: <dir>/tmux-<uid>/<name>, or where a test put one) */
export function socketsUnder(dir: string, depth = 4): string[] {
  const out: string[] = []
  const walk = (d: string, left: number): void => {
    let names: string[] = []
    try { names = readdirSync(d) } catch { return }
    for (const n of names) {
      const p = join(d, n)
      let st
      try { st = lstatSync(p) } catch { continue }
      if (st.isSocket()) out.push(p)
      else if (st.isDirectory() && left > 0) walk(p, left - 1)
    }
  }
  walk(dir, depth)
  return out
}

/** processes whose command line names a path inside dir: what outlived its job outside the job's process group (12-01, Hephaestus #202095:
 *  Call 1197's `bun --preload …/no-telegram-probe.ts`, parent 1, ran 2 d 14 h after its job; Call 1347's test tmux 2 d 6 h) */
export function procsUnder(dir: string, list?: string): number[] {
  const pre = dir.replace(/\/+$/, '') + '/'
  const text = list ?? (spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 10_000 }).stdout ?? '')
  const out: number[] = []
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    if (pid !== process.pid && m[2].includes(pre)) out.push(pid)
  }
  return out
}
/** when a job folder was last used: the newest change of the folder, what sits directly in it, and its .codex-runner/ (each run writes there) */
export function lastUsed(dir: string): number {
  let t = 0
  try { t = lstatSync(dir).mtimeMs } catch { return 0 }
  for (const d of [dir, join(dir, '.codex-runner')]) {
    let names: string[] = []
    try { names = readdirSync(d) } catch { continue }
    for (const n of names) try { t = Math.max(t, lstatSync(join(d, n)).mtimeMs) } catch {}
  }
  return t
}
type Git = (repo: string, args: string[], timeoutMs?: number) => Promise<{ status: number | null; stdout: string }>
const gitAsync: Git = (repo, args, timeoutMs = 60_000) => new Promise(res => {
  let stdout = ''
  let done = false
  const finish = (status: number | null): void => { if (!done) { done = true; clearTimeout(t); res({ status, stdout }) } }
  const c = spawn('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  const t = setTimeout(() => { try { c.kill('SIGKILL') } catch {}; finish(null) }, timeoutMs)
  c.stdout?.on('data', b => { stdout += b })
  c.on('error', () => finish(null))
  c.on('close', code => finish(code))
})
/** the git repos in a folder, a few levels down (./repo, review copies beside it), never inside .git or node_modules */
export function reposUnder(dir: string, depth = 3): string[] {
  const out: string[] = []
  const walk = (d: string, left: number): void => {
    let names: string[] = []
    try { names = readdirSync(d) } catch { return }
    if (names.includes('.git')) out.push(d)
    if (left <= 0) return
    for (const n of names) {
      if (n === '.git' || n === 'node_modules') continue
      try { if (lstatSync(join(d, n)).isDirectory()) walk(join(d, n), left - 1) } catch {}
    }
  }
  walk(dir, depth)
  return out
}
/** what in a folder no remote has: a git repo's tracked changes, files never committed (not ignored, not node_modules), stash entries, or a
 *  branch or HEAD commit no remote-tracking ref reaches (after one fetch of origin, so work merged upstream since counts as saved; a repo that
 *  cannot be read or fetched counts as unsaved). Empty: nothing is lost. */
export async function unsavedWork(dir: string, git: Git = gitAsync): Promise<string[]> {
  const out: string[] = []
  for (const r of reposUnder(dir)) {
    const rel = relative(dir, r) || '.'
    const st = await git(r, ['status', '--porcelain', '--untracked-files=no'])
    if (st.status !== 0) { out.push(`${rel}: not readable`); continue }
    const changed = st.stdout.split('\n').filter(l => l.trim()).length
    if (changed) out.push(`${rel}: ${changed} changed file(s)`)
    // files never committed are unsaved too (a new source file Codex wrote and left): only what .gitignore leaves out and node_modules
    // (a dependency install, always made again) do not count
    const un = (await git(r, ['status', '--porcelain', '--untracked-files=normal'])).stdout.split('\n')
      .filter(l => l.startsWith('?? ')).map(l => l.slice(3)).filter(f => !/(^|\/)node_modules\/?$/.test(f))
    if (un.length) out.push(`${rel}: ${un.length} file(s) never committed (${un.slice(0, 2).join(', ')}${un.length > 2 ? ', …' : ''})`)
    const stash = (await git(r, ['stash', 'list'])).stdout.split('\n').filter(l => l.trim()).length
    if (stash) out.push(`${rel}: ${stash} stash entr${stash === 1 ? 'y' : 'ies'}`)
    const lost = async (): Promise<string[]> => {
      const tips = (await git(r, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads'])).stdout.split('\n').filter(Boolean)
      const head = (await git(r, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim()
      if (head) tips.push(`${head} HEAD`)
      const no: string[] = []
      for (const t of tips) {
        const [sha, name] = t.split(' ')
        const n = await git(r, ['rev-list', '--count', sha, '--not', '--remotes'])
        if (n.status !== 0 || n.stdout.trim() !== '0') no.push(`${name} ${sha.slice(0, 7)}`)
      }
      return no
    }
    let no = await lost()
    if (no.length && (await git(r, ['remote'])).stdout.split('\n').includes('origin')) {
      if ((await git(r, ['fetch', '--quiet', 'origin'], 120_000)).status !== 0) { out.push(`${rel}: origin not fetched`); continue }
      no = await lost()
    }
    for (const x of no) out.push(`${rel}: ${x} on no remote`)
  }
  return out
}

function signalAttempt(j: Job, sig: NodeJS.Signals): boolean {
  if (ownsProcess(j)) try { return process.kill(-j.pid!, sig) } catch {}
  return false
}

// ------------------------------------------------------------------ the runner
export class CodexRunner {
  readonly onsen: Onsen
  state: State
  private readonly inbox: OnsenInbox
  private readonly puller: OnsenPuller
  private readonly accepts = new ObservationAccepts()
  private readonly obs: ObservationPut
  private get name(): string { return this.cfg.engine === 'agy' ? 'Agy' : DISPLAY_NAME }
  private procs = new Map<string, ChildProcess | null>()
  private forcedTimeouts = new WeakMap<Job,string>()
  /** the folder holding the tmux shim (first on every job's PATH); null: no real tmux found, no shim */
  private shimDir: string | null = null
  /** folders the sweep kept for unsaved work, named in the log once each */
  private keptNamed = new Set<string>()
  private sweeping = false
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private wallTimer?: ReturnType<typeof setTimeout>
  private storageFailed = false
  private sendingWallNotices = false
  private retryNotices = new Set<string>()
  private profileStamp?: string
  private checkingLogin = false
  private rotating?: { ep: Episode; refused: State['wall_auth'] }
  private checking?: { ep: Episode; auth: string | null; model: string | null; walls: number }
  private deferred = new Set<string>()
  private forwarding = new Set<string>()
  private sendingForwards = new Set<string>()
  private reporting = new Set<string>()
  private stopped = false
  private formsLoop: Promise<void> | null = null
  private formsWake: (() => void) | null = null
  /** the forms inbox is polled (always on pull; with ONSEN_TAKE only while Onsen says the member is on pull) */
  private formsOn = false
  private formsOnTake = false
  // WO-212 (CONTRACT §4b): the take, the daemons' code (TakeMode, ItemPeek, ItemReceiver); null without ONSEN_TAKE
  readonly take: TakeMode | null = null
  private readonly peek: ItemPeek | null = null
  private readonly receiver: ItemReceiver | null = null
  readonly items: RunnerItems
  /** Onsen last said take (the take started) rather than pull (409 not_take_member): a Call's result then goes result-only */
  private onTake = false
  private legacyOn = false
  private pullerStopping: Promise<void> | null = null
  private mailNamed = new Set<string>()
  /** CODEX_RUNNER_PRIORITY=1: alert rows seen waiting in Onsen and not taken yet (takeAlerts takes them when nothing else waits to start) */
  private alertsWaiting = new Map<string, InboxItem>()
  private alertTaking = false
  private alertTimer: ReturnType<typeof setTimeout> | null = null
  /** per monitor (alertKey): the newest alert taken to run (its Item id as a number: Onsen's ids only grow); an older one of the same
   *  monitor taken later is merged into it */
  private alertNewest = new Map<string, { seq: number; call_id: string | null }>()
  readonly stats = { taken: 0, ignored: 0, says: 0, persons: 0, edits: 0, runs: 0, completed: 0, failed: 0, reports_retried: 0, last_error: null as string | null }

  constructor(readonly cfg: Cfg) {
    this.onsen = new Onsen(cfg.base, cfg.credentialFile, (l, m) => this.log(l, m))
    mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
    this.state = this.load()
    this.state.observed_login ??= loginIdentity(cfg)
    // A pre-publication-ledger journal is still evidence of its own episode.
    // publishWall verifies the writer tuple and never trusts a disk-only id.
    this.state.published_episode ??= this.state.episode?.id
    this.restoreEpisode()
    this.inbox = new OnsenInbox({ file: join(cfg.stateDir, 'onsen-inbox.json'), log: (l, m) => this.log(l, m) })
    this.puller = new OnsenPuller({ req: (m, p, b, t) => this.onsen.req(m, p, b, t), base: cfg.base, inbox: this.inbox, host: cfg.host,
      deliver: it => this.deliver(it), log: (l, m) => this.log(l, m), waitS: cfg.waitS })
    this.items = new RunnerItems({ state: () => this.state, mode: () => this.take, save: () => this.save(), req: (m, p, b, t) => this.onsen.req(m, p, b, t),
      log: (l, m) => this.log(l, m), now: cfg.now, retryMs: cfg.retryMs, changed: () => { if (!this.stopped) this.obs.update(this.observation()) },
      drained: () => { if (this.take?.canReceive) this.peek!.reset() } })
    if (cfg.take) {
      const cap = cfg.takeRecheckMs
      const mode = this.take = new TakeMode(cfg.agent, (m, p, b, t, h, s) => this.onsen.req(m, p, b, t, h, s), can => this.takeChanged(can),
        (line, level = 'info') => this.log(level, line), { stateDir: cfg.stateDir },
        (fn, ms) => setTimeout(fn, cap ? Math.min(ms, cap) : ms))
      // ruling 99 (三): what the old pull took and did not ack is Chiron's to decide, one by one; the pull is stopped first (its long poll answered)
      mode.beforeFirstTake = async () => { await this.stopLegacy(); return this.inbox.legacyPending() }
      // the pull and the forms inbox run only while Onsen says pull (409 not_take_member), as the daemons' form poll does
      // stop() from TakeMode means Onsen answered take (a take page, or not_current_connector: both exist only on take), or the runner stops
      mode.watchForms({ start: () => this.startLegacy(), stop: () => { if (!this.stopped) this.onTake = true; void this.stopLegacy() } })
      this.receiver = new ItemReceiver(mode, this.items as unknown as ClaimStore, at => this.peek!.dueAt(at), () => this.peek!.reset())
      this.peek = new ItemPeek(mode, () => this.items.index(), (row, change) => this.routeItem(row, change), () => !this.stopped && !this.items.blocked())
    }
    this.obs = new ObservationPut({ agent: cfg.agent, on: () => !this.stopped, put: async (o, t) => {
        const r = await this.onsen.req('PUT', `/v1/members/${cfg.agent}/observation`, o, t)
        if (o.connector && r?.status === 409 && r.json?.error?.code === 'not_current_connector') this.take?.unconfirmed(r)
        return r
      },
      accepts: list => this.accepts.replace(list), refresh: () => this.obs.update(this.observation()), exception: line => this.log('warn', `observation rejected: ${JSON.stringify(line).slice(0, 500)}`),
      log: (l, m) => this.log(l, m), now: cfg.now }, cfg.heartbeatMs ? { heartbeatMs: cfg.heartbeatMs } : {})
  }
  private now(): number { return (this.cfg.now ?? Date.now)() }
  private iso(ms = this.now()): string { return new Date(ms).toISOString() }
  log(level: 'info' | 'warn' | 'error', msg: string): void {
    if (this.cfg.log) { this.cfg.log(level, msg); return }
    const line = `${this.iso()} [${level}] ${msg}`
    try { appendFileSync(this.cfg.logFile, line + '\n', { mode: 0o600 }) } catch {}
    console.error(line)
  }

  // ---------------------------------------------------------------- state file
  private load(): State {
    const empty: State = { v: 1, seq: 0, jobs: [], sessions: {}, says: [], span: null, last_turn: null, idle_since: null, last_activity_at: null }
    try {
      const j = JSON.parse(readFileSync(join(this.cfg.stateDir, 'state.json'), 'utf8'))
      if (j && j.v === 1 && Array.isArray(j.jobs)) return { ...empty, ...j }
    } catch (e: any) {
      if (e?.code === 'ENOENT') return empty
    }
    throw new Error('Cannot validate runner journal, paused for inspection')
  }
  /** the state file (atomic, 0600). A stopped runner writes it once more (stop) and never again: the next one owns it */
  save(force = false): boolean {
    if (this.storageFailed || (this.stopped && !force)) return false
    const s = this.state
    // Merged records carry their own claims even while their carrier waits.
    const pinned = new Set(s.jobs.filter(j => OPEN.has(j.state)).flatMap(j => j.merged ?? []))
    const done = s.jobs.filter(j => !OPEN.has(j.state) && !pinned.has(j.id))
    if (done.length > KEEP_DONE) {
      const cutoff = this.now() - JOB_VISIBLE_MS
      const drop = new Set(done.slice(0, done.length - KEEP_DONE).filter(j => jobEventAt(j) <= cutoff).map(j => j.id))
      s.jobs = s.jobs.filter(j => !drop.has(j.id))
    }
    if (s.says.length > 2000) s.says = s.says.slice(-2000)
    this.restoreEpisode()
    const f = join(this.cfg.stateDir, 'state.json'), tmp = f + '.tmp'
    try {
      const fd = openSync(tmp, 'w', 0o600)
      try { writeFileSync(fd, JSON.stringify(s, null, 1)); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(tmp, f)
      const dir = openSync(this.cfg.stateDir, 'r')
      try { fsyncSync(dir) } finally { closeSync(dir) }
      return true
    } catch {
      this.storageFailed = true
      this.log('error', 'journal unavailable, pausing intake and dispatch until restart')
      void this.stop({ offline: false })
      return false
    }
  }

  // ---------------------------------------------------------------- life
  async start(): Promise<void> {
    mkdirSync(this.cfg.root, { recursive: true, mode: 0o700 })
    this.state.idle_since ??= this.iso()
    this.log('info', `codex-runner up: ${this.cfg.agent} on ${this.cfg.host}, Onsen ${this.cfg.base}, at most ${this.cfg.max} at once, timeout ${this.cfg.timeoutMs / 1000} s, folders under ${this.cfg.root}`)
    if (!this.onsen.token()) this.log('warn', `no mesh credential in ${this.cfg.credentialFile}: nothing is taken until it is there (read again on every request)`)
    if (this.cfg.homeThread) this.log('info', `home thread ${this.cfg.homeThread}: a Call or follow-up with no thread joins its session (CODEX_RUNNER_HOME_THREAD)`)
    else if (this.cfg.homeThreadBad) this.log('warn', `CODEX_RUNNER_HOME_THREAD=${JSON.stringify(this.cfg.homeThreadBad)} is no thread (<agent>#t-<hex>): ignored, a new session per item`)
    if (this.cfg.reportConversation) this.log('info', `a schedule's run also reports into conversation ${this.cfg.reportConversation} (CODEX_RUNNER_REPORT_CONVERSATION)`)
    else if ((process.env.CODEX_RUNNER_REPORT_CONVERSATION ?? '').trim()) this.log('warn', `CODEX_RUNNER_REPORT_CONVERSATION is no conversation id: ignored, a schedule's run reports to nobody`)
    if (this.cfg.mail) this.log('info', `mail: a mail Item is work as a Call is: opened when its job starts, the run's last message sent back as the reply unless it begins 不回信, then checked off (CODEX_RUNNER_MAIL=1)`
      + (this.cfg.take ? '' : `; ${this.cfg.agent} is not on take (ONSEN_TAKE unset): a mail bell on the pull is acked and left, as before`))
    else if (this.cfg.mailBad) this.log('warn', `CODEX_RUNNER_MAIL=${JSON.stringify(this.cfg.mailBad)} is not 1: ignored, a mail is left waiting`)
    if (this.cfg.priority) this.log('info', `priority: a person's message, a Call and a mail run before alerts and schedules (${this.reserved()} slot kept for them); queued alerts of one monitor are merged into the newest (CODEX_RUNNER_PRIORITY=1)`)
    else if (this.cfg.priorityBad) this.log('warn', `CODEX_RUNNER_PRIORITY=${JSON.stringify(this.cfg.priorityBad)} is not 1: ignored, first in, first out`)
    if (this.cfg.wallForward) this.log('info', `wall forward: refused Calls and critical alerts go to ${this.cfg.wallForward} (CODEX_RUNNER_WALL_FORWARD)`)
    if (this.cfg.mergeCalls) this.log('info', `merge calls: a Call is taken the moment it comes; a session's queued Calls run together in its next run, its last message each one's result and reply (CODEX_RUNNER_MERGE_CALLS=1)`)
    if (this.cfg.wake) this.log('info', `wake: codex-wake on every run's PATH; a registered background job wakes its session when it ends, and once at its timeout (CODEX_RUNNER_WAKE=1, looked at every ${(this.cfg.wakePollMs ?? 3000) / 1000} s)`)
    else if (this.cfg.wakeBad) this.log('warn', `CODEX_RUNNER_WAKE=${JSON.stringify(this.cfg.wakeBad)} is not 1: ignored, no codex-wake`)
    const notReady = codexHomeReady(this.cfg)
    if (notReady) this.log('error', `${notReady}: every item fails with this note until it is there`)
    else if (this.cfg.engine === 'agy') this.log('info', `Agy runs with the inherited home and ${this.cfg.sandbox === 'danger-full-access' ? '--dangerously-skip-permissions' : '--sandbox --mode auto'}`)
    else this.log('info', `Codex runs with its own home ${this.cfg.codexHome} (HOME ${this.cfg.childHome})`)
    this.installTmuxShim()
    if (this.cfg.wake) this.installWake()
    this.recover()
    this.wallHeartbeat()
    this.later(2000, () => this.pollProfiles())
    void this.flushWallNotices()
    if (this.take) {
      // WO-212: Onsen says which path this member is on (the daemons' probe); the pull starts only on its explicit pull answer
      this.log('info', `ONSEN_TAKE: ${this.cfg.agent} may be on take (connector ${this.take.connector}); asking Onsen which path it is on`)
      this.items.start()
      void this.take.probe()
    } else {
      this.puller.start()
      this.startForms()
    }
    this.changed()
    this.pump()
    this.later(1_000, () => void this.declareWork(0))
    if (this.cfg.keepMs > 0) this.later(60_000, () => void this.sweepLoop())
    if (this.cfg.wake) this.later(this.cfg.wakePollMs ?? 3000, () => this.wakeLoop())
    this.later(2_000, () => this.controlLoop())
    if (this.walled()) {
      this.armWallCheck()
      if (this.state.episode?.pending) void this.resolveWall()
    }
  }
  // ---------------------------------------------------------------- the operator's cancel (--cancel-queued)
  /** <stateDir>/control/cancel-*.json, written by `--cancel-queued <sender>` (12-20, Nestor mesh 55222: his queued Calls carried orders he
   *  had since replaced on the board): every job of that sender not started yet is not run; its Call's result says so (a runner note) and its
   *  Item is completed. The file moves to control/done/ */
  private controlLoop(): void {
    try { this.controlTick() } catch (e) { this.log('warn', `control: ${e instanceof Error ? e.message : e}`) }
    this.later(2_000, () => this.controlLoop())
  }
  controlTick(): void {
    const dir = join(this.cfg.stateDir, 'control')
    let names: string[] = []
    try { names = readdirSync(dir).filter(n => /^(cancel-|ack-held-).*\.json$/.test(n)).sort() } catch { return }
    for (const n of names) {
      let req: { from?: string; note?: string; at?: string } = {}
      try { req = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch {}
      const from = String(req.from ?? '').trim()
      const ack = /^ack-held-(j[0-9]+)-/.exec(n)
      if (ack) {
        const job = this.state.jobs.find(j => j.id === ack[1] && j.state === 'held')
        if (job?.review && !job.review.acknowledged) {
          job.review.acknowledged = this.iso()
          this.log('info', job.id + ' reviewed locally, no automatic submission')
          if (!this.save()) return
        }
      }
      const hit = !ack && from ? this.state.jobs.filter(j => (j.state === 'queued' || j.state === 'lookup') && j.source === 'call' && !j.wake && j.caller === from) : []
      const text = `（codex-runner）這一件沒有跑：${from} 在 ${req.at ?? this.iso()} 要求作廢還沒開始的呼叫${req.note ? `（${String(req.note).slice(0, 300)}）` : ''}。`
      for (const j of hit) {
        if (j.attempt || j.started_at || j.n || j.merged?.length) {
          this.hold(j, '收到取消要求，但已有執行痕跡，請核對進度及結果。')
          this.changed(j)
          continue
        }
        j.state = 'skipped'; j.why = text
        this.log('info', `${j.id}: cancelled before it started (${from}${j.call_id ? `, Call ${j.call_id}` : ''})`)
        this.changed(j)
        void (async () => {
          if (j.item_id) await this.settleUnrun(j.item_id, j.call_id ?? null, text, 'codex-runner: cancelled by its sender before it started')
          this.changed(j)
        })()
      }
      if (!ack) this.log('info', `control ${n}: ${hit.length} queued job(s) of ${from || '?'} cancelled: ${hit.map(j => j.id).join(', ') || 'none'}`)
      try { mkdirSync(join(dir, 'done'), { recursive: true, mode: 0o700 }); renameSync(join(dir, n), join(dir, 'done', n)) } catch {}
    }
    if (names.length) this.pump()
  }
  // ---------------------------------------------------------------- CODEX_RUNNER_WAKE=1: woken when background work ends
  /** <stateDir>/wake: pending/ (what is waited for), fired/ (what woke a session), runs/ (codex-wake run's logs and exit codes) */
  wakeDir(): string { return join(this.cfg.stateDir, 'wake') }
  /** <stateDir>/bin/codex-wake (on every run's PATH): this checkout's codex-wake.ts under this runner's own bun */
  private installWake(): void {
    try {
      const bin = join(this.cfg.stateDir, 'bin'), f = join(bin, 'codex-wake'), tmp = f + '.tmp'
      mkdirSync(bin, { recursive: true, mode: 0o700 })
      for (const d of ['pending', 'fired', 'runs']) mkdirSync(join(this.wakeDir(), d), { recursive: true, mode: 0o700 })
      const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`
      writeFileSync(tmp, `#!/bin/sh\n# codex-runner CODEX_RUNNER_WAKE=1: written at every start\nexec ${q(process.execPath)} ${q(join(import.meta.dir, 'codex-wake.ts'))} "$@"\n`, { mode: 0o755 })
      renameSync(tmp, f)
      this.shimDir ??= bin
    } catch (e) { this.log('error', `codex-wake not installed (${e}): nothing can be registered`) }
  }
  private wakeLoop(): void {
    try { this.wakeTick() } catch (e) { this.log('warn', `wake: ${e instanceof Error ? e.message : e}`) }
    this.later(this.cfg.wakePollMs ?? 3000, () => this.wakeLoop())
  }
  /** every registration: ended → its session woken once (done), the registration moved to fired/; past its timeout and not said yet →
   *  woken once (overdue), still waited for */
  wakeTick(): void {
    const now = this.now()
    for (const r of readRegs(this.wakeDir())) {
      const alive = (pid?: number): boolean => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' } }
      let done = false, exit: string | null = null
      if (r.kind === 'file') done = !!r.file && existsSync(r.file)
      else if (r.kind === 'pid') done = !alive(r.pid)
      else {
        try { exit = readFileSync(r.exit_file!, 'utf8').trim() || null; done = true } catch {}
        if (!done && !alive(r.pid)) done = true                      // gone without its exit code (killed): woken all the same
      }
      if (done) {
        let tail = ''
        if (r.log) try { const t = readFileSync(r.log, 'utf8'); tail = t.split('\n').slice(-21).join('\n').trim(); if (tail.length > 2000) tail = '…' + tail.slice(-2000) } catch {}
        this.wakeJob(r, 'done', wakePrompt(r, 'done', { exit, tail, now }))
        try { renameSync(join(this.wakeDir(), 'pending', `${r.id}.json`), join(this.wakeDir(), 'fired', `${r.id}.json`)) } catch {}
      } else if (!r.overdue_fired && Date.parse(r.deadline) <= now) {
        this.wakeJob(r, 'overdue', wakePrompt(r, 'overdue', { now }))
        writeReg(this.wakeDir(), { ...r, overdue_fired: new Date(now).toISOString() })
      }
    }
  }
  /** a run of the session that registered (its key), started by the runner itself: no Onsen item, no Call, no answer sent anywhere */
  private wakeJob(r: WakeReg, what: 'done' | 'overdue', text: string): void {
    // one queued wake per session: a later one joins it (the run reads them all), and a wake never holds a slot a Call needs (openSlots)
    const queued = this.state.jobs.find(x => x.wake && x.key === r.session && x.state === 'queued')
    if (queued) {
      const body = (t: string) => t.endsWith(WAKE_FOOTER) ? t.slice(0, -WAKE_FOOTER.length).trimEnd() : t
      queued.text = [body(queued.text), body(text), WAKE_FOOTER].join('\n\n')
      this.log('info', `${queued.id}: wake (${what}) ${r.id} 「${r.label}」 joins it (session ${r.session})`)
      this.changed(queued)
      return
    }
    const thread = r.session.startsWith('t:') ? r.session.slice(2) : null
    const j: Job = { id: `j${++this.state.seq}`, source: 'call', kind: 'wake', key: r.session, thread, thread_given: !!thread, text, attachments: [],
      state: 'queued', received_at: this.iso(), call_id: null, number: null, caller: this.cfg.agent, wake: { id: r.id, label: r.label, what } }
    this.enqueue(j)
    this.log('info', `${j.id}: wake (${what}) ${r.id} 「${r.label}」 → session ${r.session}${this.state.sessions[r.session] ? '' : ' (not known here: a new one)'}`)
    this.changed(j)
    this.pump()
  }
  private async sweepLoop(): Promise<void> {
    try { await this.sweepFolders() } catch (e) { this.log('warn', `folder sweep: ${e}`) }
    this.later(this.cfg.sweepMs, () => void this.sweepLoop())
  }
  /** finished jobs' folders (12-01, Hephaestus #202095: 111 of them kept for days, 11 GiB on the Mac mini). A folder stays for its thread's
   *  follow-ups while something used it in the last keepMs; after that it goes, unless unsavedWork finds work no remote has: that folder is
   *  kept and named once in the log. A folder a job is in (queued to running) is never touched. */
  async sweepFolders(): Promise<{ removed: string[]; kept: string[] }> {
    const removed: string[] = [], kept: string[] = []
    if (!(this.cfg.keepMs > 0) || this.sweeping) return { removed, kept }
    this.sweeping = true
    try {
      const busy = (d: string): boolean => this.state.jobs.some(j => (j.dir === d || j.dir?.startsWith(d + '/') || this.state.sessions[j.key]?.dir === d) && !['done', 'failed', 'skipped'].includes(j.state))
      let tops: string[] = []
      try { tops = readdirSync(this.cfg.root) } catch { return { removed, kept } }
      for (const t of tops) {
        const top = join(this.cfg.root, t)
        if (t.startsWith('.') || top === this.cfg.stateDir) continue
        let subs: string[] = []
        try { if (!lstatSync(top).isDirectory()) continue; subs = readdirSync(top) } catch { continue }
        for (const s of subs) {
          const d = join(top, s)
          try { if (!lstatSync(d).isDirectory()) continue } catch { continue }
          if (busy(d) || this.now() - lastUsed(d) < this.cfg.keepMs) continue
          const why = await unsavedWork(d)
          if (why.length) {
            kept.push(d)
            if (!this.keptNamed.has(d)) { this.keptNamed.add(d); this.log('warn', `folder ${d} kept (not used for ${dur(this.cfg.keepMs)}, holds work no remote has): ${why.slice(0, 4).join('; ')}`) }
            continue
          }
          if (this.stopped || busy(d) || this.now() - lastUsed(d) < this.cfg.keepMs) continue    // a job came for it while git ran
          try { rmSync(d, { recursive: true, force: true }); removed.push(d) } catch (e) { this.log('warn', `folder ${d} not removed: ${e}`) }
        }
        try { if (!readdirSync(top).length) rmSync(top, { recursive: true, force: true }) } catch {}
      }
      if (removed.length) this.log('info', `${removed.length} folder(s) not used for ${dur(this.cfg.keepMs)} removed: ${removed.map(d => relative(this.cfg.root, d)).join(', ')}`)
    } finally { this.sweeping = false }
    return { removed, kept }
  }
  /** Onsen 0.29.2: codex takes work (members.takes_work), so a reply to its answer is a Call of its own. Declared once at start (its first status
   *  report makes the member: a 404 is asked again); an Onsen that does not know the field (400) is told once: follow-ups are then taken without a
   *  Call, as before */
  async declareWork(tries: number): Promise<void> {
    let r: Answer = null
    try { r = await this.onsen.req('PUT', `/v1/members/${encodeURIComponent(this.cfg.agent)}/profile`, { takes_work: true }) } catch {}
    if (r?.status === 200) { this.log('info', `${this.cfg.agent} takes work in Onsen (a reply to its answer is a Call)`); return }
    if (r?.status === 400) { this.log('warn', `Onsen does not take takes_work (before 0.29.2): a reply to ${this.name}'s answer is a follow-up without a Call`); return }
    if (tries >= 20) { this.log('warn', `takes_work not declared after ${tries} tries (${r ? `HTTP ${r.status}` : 'no answer'})`); return }
    this.later(this.cfg.declareRetryMs ?? 20_000, () => void this.declareWork(tries + 1))
  }
  /** stop taking work; a clean stop reports offline. Runs going on are left to finish (their own process group): the next start follows them. */
  async stop(o: { offline?: boolean } = {}): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.obs.stop()
    this.take?.stop()
    this.peek?.stop()
    this.items.stop()
    clearTimeout(this.wallTimer)
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.formsOn = false
    this.formsWake?.()
    await Promise.allSettled([this.puller.stop(), this.formsLoop, this.pullerStopping])
    this.save(true)
    if (o.offline !== false) {
      try { await this.onsen.req('PUT', `/v1/members/${this.cfg.agent}/observation`, this.observation(true), 5_000) } catch {}
    }
    this.log('info', 'codex-runner stopped')
  }
  private later(ms: number, fn: () => void): void {
    if (this.stopped) return
    const t = setTimeout(() => { this.timers.delete(t); if (!this.stopped) fn() }, Math.max(0, ms))
    this.timers.add(t)
  }
  private changed(job?: Job): void {
    if (job) job.updated_at = this.iso()
    this.save()
    if (!this.stopped) this.obs.update(this.observation())
  }

  // ---------------------------------------------------------------- take: the Calls
  /** a pulled item → a job (written before Onsen hears the ack), or nothing */
  private receive(j: Job, key: string | null): void {
    if (key) j.inbox_key = key
    this.changed(j)
    if (this.storageFailed || this.stopped) throw Error('journal unavailable, delivery not acknowledged')
    if (key) this.inbox.record(key)
  }

  async deliver(it: PullItem, itemId?: string): Promise<HandResult> {
    if (this.stopped) throw new Error('stopping: left pending for the next start')   // the puller keeps it, in order
    const key = itemKey(it)
    const p = (it.payload ?? {}) as Record<string, any>
    const callId = (it as any).call_id != null ? String((it as any).call_id) : null
    // A direct alert may have no job at all. A different connector may
    // have no journal. Both consult the same immutable Item event first.
    if (callId && await this.adoptForward(callId, itemId, String(p.text ?? ''))) return 'duplicate'
    // WO-212: an Item for what the pull already made a job of (a switch with that job still open): the job keeps going and reports the Item
    if (key && (this.state.jobs.some(j => j.inbox_key === key) ||
        (this.inbox.seen(key) && (!callId || this.state.jobs.some(j => j.call_id === callId || j.answer_to === callId))))) {
      if (itemId) this.adoptItem(itemId, j => callId ? j.call_id === callId : j.number != null && j.number === p.msg_id && j.caller === it.sender)
      return 'duplicate'
    }
    if (it.kind === 'person_message') return this.takePerson(it, key, itemId)
    if (it.kind === 'person_edit') {
      const e = (it.payload ?? {}) as Record<string, any>
      this.stats.edits++
      this.log('info', `inbox seq ${it.seq} from ${it.sender}: person_edit of message ${e.message_id ?? '?'} (${String(e.text ?? '').length} chars, edited ${e.edited_at ?? '?'}): noted, no job`)
      if (key) this.inbox.record(key)
      return 'delivered'
    }
    if (callId && this.state.jobs.some(j => j.call_id === callId || j.answer_to === callId)) {
      if (itemId) this.adoptItem(itemId, j => j.call_id === callId || j.answer_to === callId)
      if (key) this.inbox.record(key)
      return 'duplicate'
    }
    let answering: { job: Job; callId: string } | null = null
    if (callId && it.kind === 'peer_call') {
      const c = await this.callRecord(callId)
      if (c && c.caller === this.cfg.agent) return this.takeAnswer(it, key, callId, Number.isInteger(Number(c.number)) ? Number(c.number) : null, itemId)
      if (c) answering = await this.answersOwnCall(c)                // a new Call that answers one this member made: its own Call, run where that one was made
    }
    const n = Number.isInteger(p.msg_id) ? p.msg_id : Number.isInteger(it.refs?.btcc_msg_id) ? it.refs!.btcc_msg_id as number : null
    // a reply to Codex's answer (reply_to_id) is no Call in Onsen (it answers no Call Codex made): it is the caller's next item in that thread
    const followUp = !callId && it.kind === 'peer_call' && p.reply_to_id != null
    let why: string | null = null
    if (it.kind === 'action_control') why = 'a press for a Telegram daemon'
    else if (p.urgency === 'silent') why = 'a silent notice'
    else if (it.kind === 'peer_mail') why = `a mail bell (${this.cfg.engine} reads no mailbox)`
    else if (!callId && !followUp && !(it.kind === 'peer_call' && n != null)) why = 'not a Call'
    if (why) {
      this.stats.ignored++
      this.log('info', `inbox seq ${it.seq} from ${it.sender} (${it.kind ?? '?'}): not taken: ${why}`)
      if (key) this.inbox.record(key)
      return 'delivered'
    }
    const atts: Att[] = Array.isArray((it as any).attachments) ? (it as any).attachments.map((a: any) => ({ name: a?.name ?? null, mime: a?.mime ?? null, kind: a?.kind ?? null, url: a?.url ?? null })) : []
    // the session: the item's thread's, else the home thread's (CODEX_RUNNER_HOME_THREAD), else a new one (a new thread). A follow-up with no
    // thread its caller's daemon could fill in: the home thread's, or a new session
    const { thread, home, t } = this.sessionThread(it as any)
    const j: Job = { id: `j${++this.state.seq}`, source: 'call', key: `t:${t}`, thread: t, thread_given: !!thread, text: String(p.text ?? ''), attachments: atts,
      state: callId || followUp ? 'queued' : 'lookup', received_at: this.iso(), call_id: callId, number: n, caller: it.sender, kind: it.kind ?? 'peer_call',
      ...(it.refs?.schedule != null && String(it.refs.schedule).trim() ? { schedule: String(it.refs.schedule).trim() } : {}),
      no_reply: (it as any).no_reply === true || p.no_reply === true, hop: Number.isInteger(p.hop) && p.hop > 0 ? p.hop : 0 }
    if (!callId && !followUp) j.lookup_at = this.iso(this.now() + this.cfg.lookupDelayMs)
    if (this.cfg.reportConversation && (it.sender === 'scheduler' || it.refs?.schedule != null)) j.report_to = this.cfg.reportConversation
    if (answering) {                                               // WO-237: run in the session that made the Call it answers; for a person: answered there too
      const o = answering.job
      j.key = o.key; j.thread = o.thread ?? j.thread; j.answer_to = answering.callId; j.kind = 'answer-call'
      j.text = `（${it.sender} 用一通新呼叫回覆了你打給他的呼叫 ${answering.callId}）\n\n${j.text}`
      if (o.source === 'person' && o.conversation_id) j.conversation_id = o.conversation_id
      this.log('info', `${j.id}: Call ${callId} from ${it.sender} answers ${this.cfg.agent}'s Call ${answering.callId} (made by ${o.id}): run in its session`
        + (j.conversation_id ? `, the reaction also into conversation ${j.conversation_id}` : ''))
    }
    this.enqueue(j, itemId)
    this.stats.taken++
    this.log('info', `${j.id}: ${callId ? `Call ${callId}` : followUp ? `a reply to #${p.reply_to_id} (no Call)` : `peer_call #${n} without a Call yet (looked up in ${Math.round(this.cfg.lookupDelayMs / 1000)} s)`} from ${it.sender}, thread ${t}${thread ? (this.state.sessions[j.key] ? ' (its session)' : ' (a new session)') : home ? ` (the home thread${this.state.sessions[j.key] ? '' : ', a new session'})` : ' (new)'}, ${atts.length} attachment(s): ${j.state}`)
    if (!thread && !home && followUp) this.log('warn', `${j.id}: a reply with no thread: ${this.name} cannot tell which session it continues (the caller's daemon fills the thread in for a reply_to it remembers; thread=<${this.cfg.engine}#t-…> always works): a new session`)
    this.receive(j, key)
    if (!callId) this.later(this.cfg.lookupDelayMs, () => void this.lookup(j))
    this.pump()
    return 'delivered'
  }
  /** the session an agent's item belongs to: its own thread (payload.thread / refs.thread), else the home thread (CODEX_RUNNER_HOME_THREAD),
   *  else a new thread (a new session) */
  private sessionThread(it: { payload?: Record<string, unknown>; refs?: Record<string, unknown> | null }): { thread: string | null; home: string | null; t: string } {
    const thread = threadOf(it)
    const home = thread ? null : this.cfg.homeThread ?? null
    return { thread, home, t: thread ?? home ?? newThread(this.cfg.agent) }
  }
  /** a peer_call that came without its Call id (Onsen makes it in /send's transaction, or its sweep within 30 s): asked once; none → not a Call */
  private async lookup(j: Job): Promise<void> {
    if (j.state !== 'lookup') return
    let r: Answer = null
    try { r = await this.onsen.req('GET', `/v1/calls?recipient=${encodeURIComponent(this.cfg.agent)}&number=${j.number}&caller=${encodeURIComponent(j.caller ?? '')}`) } catch {}
    const c = r?.status === 200 && Array.isArray(r.json?.items) ? r.json.items[0] : null
    if (c?.id != null && !['completed', 'failed', 'cancelled'].includes(c.state)) {
      j.call_id = String(c.id)
      try {
        if (await this.adoptForward(j.call_id,j.item_id,j.text)) {
          j.state = 'skipped'
          this.changed(j)
          return
        }
      } catch {
        this.later(this.cfg.retryMs, () => void this.lookup(j))
        return
      }
      j.state = 'queued'
      this.log('info', `${j.id}: its Call is ${j.call_id}: queued`)
    } else {
      j.state = 'skipped'; j.why = r ? 'no Call for it (a poke or a notice): not work' : 'Onsen did not answer the lookup'
      this.log('info', `${j.id}: ${j.why}`)
      this.itemDone(j)
    }
    this.changed(j)
    this.pump()
  }

  // ---------------------------------------------------------------- take: a person's message (person_message, WO-193 / WO-196)
  /** a person_message item → a job as a page say is (written before the ack); one without its message or conversation id is acked and left */
  /** WO-237: a Call this member itself made (Onsen brings its answer in with the same call_id): its number, else null (someone else's Call,
   *  or Onsen not answering: then it goes on as a Call, as before) */
  private async callRecord(callId: string): Promise<Record<string, any> | null> {
    let r: Answer = null
    try { r = await this.onsen.req('GET', `/v1/calls/${encodeURIComponent(callId)}`) } catch { return null }
    return r?.status === 200 ? (r.json?.data ?? r.json) : null
  }
  /** WO-237: the Calls this member made to `to`, newest first, as Codex's runs show them (Onsen's /send answer with to and call_id): job, id */
  private outgoingTo(to: string, max = 5): Array<{ job: Job; callId: string }> {
    const out: Array<{ job: Job; callId: string }> = []
    const re = /\\?"to\\?":\\?"([\w-]+)\\?"[^}]{0,300}?\\?"call_id\\?":\\?"(\d+)\\?"/g
    for (const j of this.state.jobs.slice(-60).reverse()) {
      if (!j.dir || !j.n) continue
      let text = ''
      try { text = readFileSync(join(j.dir, '.codex-runner', `run-${j.n}.jsonl`), 'utf8') } catch { continue }
      const ids = [...text.matchAll(re)].filter(m => m[1] === to).map(m => m[2]!)
      for (const id of [...new Set(ids)].reverse()) { out.push({ job: j, callId: id }); if (out.length >= max) return out }
    }
    return out
  }
  /** WO-237 second form (Mnemosyne 23:37Z: Nestor answered KOT Astra's Call 19801 with a new Call 19802 of his own): a Call to this member
   *  that answers one it made: same caller as that Call's recipient, and the same thread (or made from the session that Call went to) */
  private async answersOwnCall(c: Record<string, any>): Promise<{ job: Job; callId: string } | null> {
    const from = String(c.caller ?? '')
    if (!from) return null
    for (const o of this.outgoingTo(from)) {
      const oc = await this.callRecord(o.callId)
      if (!oc || oc.caller !== this.cfg.agent) continue
      if ((oc.thread_id && c.thread_id && String(oc.thread_id) === String(c.thread_id)) || (oc.recipient_session_id && oc.recipient_session_id === c.session_id)) return o
    }
    return null
  }
  /** WO-237: which job made a Call: its run's events carry Onsen's /send answer with that call_id (Codex calls from inside its run) */
  private originOf(callId: string): Job | null {
    const needles = [`"call_id":"${callId}"`, `\\"call_id\\":\\"${callId}\\"`]
    for (const j of this.state.jobs.slice(-60).reverse()) {
      if (!j.dir || !j.n) continue
      let text = ''
      try { text = readFileSync(join(j.dir, '.codex-runner', `run-${j.n}.jsonl`), 'utf8') } catch { continue }
      if (needles.some(n => text.includes(n))) return j
    }
    return null
  }
  /** WO-237 (Mnemosyne #209963; j44: Nestor's answer to KOT Astra's Call 19779 was taken for a new Call, refused 403 and dropped): the answer to
   *  a Call this member made goes back into the session that made it. Made for a person (the person's conversation): read there, the reaction
   *  answered into that conversation. Made for anything else: read in that session, answered to nobody */
  private takeAnswer(it: PullItem, key: string | null, callId: string, number: number | null, itemId?: string): HandResult {
    const p = (it.payload ?? {}) as Record<string, any>
    const origin = this.originOf(callId)
    const atts: Att[] = Array.isArray((it as any).attachments) ? (it as any).attachments.map((a: any) => ({ name: a?.name ?? null, mime: a?.mime ?? null, kind: a?.kind ?? null, url: a?.url ?? null })) : []
    const text = `（${it.sender} 回覆了你打給他的呼叫 #${number ?? callId}）\n\n${String(p.text ?? '')}`
    const base = { id: `j${++this.state.seq}`, text, attachments: atts, state: 'queued' as JobState, received_at: this.iso(), caller: it.sender, kind: 'answer', answer_to: callId }
    let j: Job
    if (origin?.source === 'person' && origin.conversation_id) {
      j = { ...base, source: 'person', key: origin.key, conversation_id: origin.conversation_id, via: 'onsen', ...(origin.chat ? { chat: origin.chat } : {}) }
    } else {
      const thread = threadOf(it as any)
      const t = origin?.thread ?? thread ?? this.cfg.homeThread ?? newThread(this.cfg.agent)
      j = { ...base, source: 'call', key: origin?.key ?? `t:${t}`, thread: t, thread_given: true, call_id: null, number: null, no_reply: true, hop: 0 }
    }
    this.enqueue(j, itemId)
    this.log('info', `${j.id}: ${it.sender} 回覆了 ${this.cfg.agent} 打的呼叫 ${callId}${number != null ? `（#${number}）` : ''}：交回 ${origin ? `${origin.id} 的` : '（找不到是哪一件打的）'} session，`
      + (j.source === 'person' ? `讀完的反應回對話 ${j.conversation_id}` : '讀完不回給任何人'))
    this.receive(j, key)
    this.pump()
    return 'delivered'
  }
  private takePerson(it: PullItem, key: string | null, itemId?: string): HandResult {
    const p = (it.payload ?? {}) as Record<string, any>
    const mid = p.message_id != null ? String(p.message_id) : ''
    const conv = p.conversation_id != null ? String(p.conversation_id) : ''
    if (!mid || !conv) {
      this.stats.ignored++
      this.log('warn', `inbox seq ${it.seq} from ${it.sender}: a person_message without ${mid ? 'conversation_id' : 'message_id'}: not taken`)
      if (key) this.inbox.record(key)
      return 'delivered'
    }
    if (this.state.jobs.some(j => j.message_id === mid) || this.state.says.includes(mid)) {
      if (itemId) this.adoptItem(itemId, j => j.message_id === mid)
      if (key) this.inbox.record(key)
      return 'duplicate'
    }
    const cl = p.client && typeof p.client === 'object' ? p.client as Record<string, any> : null
    const chat = cl?.chat != null && String(cl.chat) !== '' ? String(cl.chat) : null
    const raw: any[] = Array.isArray(p.attachments) ? p.attachments : Array.isArray((it as any).attachments) ? (it as any).attachments : []
    const atts: Att[] = raw.map((a: any) => ({ name: a?.name ?? null, mime: a?.mime ?? null, kind: a?.kind ?? null, url: a?.url ?? null }))
    // the session: the chat's (the same as the page's say rows of that chat: one conversation), else the conversation's
    const j: Job = { id: `j${++this.state.seq}`, source: 'person', key: chat ? `say:${chat}` : `conv:${conv}`, text: String(p.text ?? ''), attachments: atts,
      state: 'queued', received_at: this.iso(), message_id: mid, conversation_id: conv, via: String(p.via ?? ''), kind: String(p.kind ?? 'text'),
      caller: String(p.from ?? it.sender ?? ''), fact_ref: factRefOf(p, mid), context: contextOf(p), ...(chat ? { chat } : {}) }
    this.enqueue(j, itemId)
    this.stats.persons++
    this.log('info', `${j.id}: message ${mid} from ${j.caller} via ${j.via || '?'} (conversation ${conv}${chat ? `, chat ${chat}` : ''}), ${atts.length} attachment(s)`
      + `${atts.some(a => !a.url) ? ` (${atts.filter(a => !a.url).length} without a url)` : ''}: queued`)
    if (!j.fact_ref && !itemId) this.log('warn', `${j.id}: no client numbers on message ${mid} (client ${JSON.stringify(cl)}): no delivery facts for it`)
    this.receive(j, key)
    void this.facts(j, ['delivered'])
    this.pump()
    return 'delivered'
  }
  /** WO-212: a form answer Onsen gave as a `message` Item (joey_form: {id, form_id, chat, title, body, say?}) that is a page say: a say job, as
   *  the forms inbox made one (Onsen 0.35.5 writes the page's say as person_message; a say row is the old shape, kept for parity) */
  private takeSay(it: Record<string, any>, itemId: string): void {
    const mid = String(it.id ?? '')
    if (!mid) return
    if (this.state.says.includes(mid) || this.state.jobs.some(j => j.message_id === mid)) { this.adoptItem(itemId, j => j.message_id === mid); return }
    this.state.says.push(mid)
    const atts: Att[] = Array.isArray(it.attachments) ? it.attachments.map((a: any) => ({ name: a?.name ?? null, mime: a?.mime ?? null, kind: a?.kind ?? null, url: a?.url ?? null })) : []
    const j: Job = { id: `j${++this.state.seq}`, source: 'say', key: `say:${it.chat}`, text: String(it.body ?? ''), attachments: atts, state: 'queued',
      received_at: this.iso(), message_id: mid, chat: String(it.chat ?? ''), caller: 'joey' }
    this.enqueue(j, itemId)
    this.stats.says++
    this.log('info', `${j.id}: message ${mid} from the page (chat ${j.chat}), item ${itemId}: queued`)
    this.changed(j)
    this.pump()
  }
  /** WO-240 (CODEX_RUNNER_MAIL=1): a `mail` Item → a job as a Call is (its session: the item's thread, else the home thread, else a new one).
   *  The mail itself is opened when the job starts (openMail); one mail is one run, never merged with others. With no mail_id there is nothing
   *  to open: no job (routeItem settles the Item completed) */
  private takeMail(row: InboxItem): void {
    const mid = row.mail_id != null ? String(row.mail_id).trim() : ''
    if (!mid) {
      this.stats.ignored++
      this.log('warn', `item ${row.id} #${row.number}: a mail from ${row.from} with no mail_id: nothing to open, completed with no job`)
      return
    }
    if (this.state.jobs.some(j => j.mail?.id === mid)) { this.adoptItem(row.id, j => j.mail?.id === mid); return }
    const { thread, home, t } = this.sessionThread({ payload: row.payload, refs: Object.fromEntries((row.refs ?? []).map(r => [r.kind, r.value])) })
    const j: Job = { id: `j${++this.state.seq}`, source: 'call', kind: 'mail', key: `t:${t}`, thread: t, thread_given: !!thread, text: `（信 #${mid}，開始時打開）`,
      attachments: [], state: 'queued', received_at: this.iso(), call_id: null, number: null, caller: row.from, mail: { id: mid } }
    this.enqueue(j, row.id)
    this.stats.taken++
    this.log('info', `${j.id}: mail #${mid} from ${row.from} (item ${row.id}), thread ${t}${thread ? (this.state.sessions[j.key] ? ' (its session)' : ' (a new session)')
      : home ? ` (the home thread${this.state.sessions[j.key] ? '' : ', a new session'})` : ' (new)'}: queued, opened when it starts`)
    this.changed(j)
    this.pump()
  }
  /** Both pull and take go through here once per new item. A refused job or a renewed claim never comes back as fresh input. */
  private enqueue(j: Job, itemId?: string): void {
    this.fromItem(j, itemId)
    this.state.jobs.push(j)
  }
  /** WO-236 + WO-212: the job a message's work is in (a merged message's is the run it joined) */
  private carrier(j: Job): Job { return (j.merged_into && this.state.jobs.find(x => x.id === j.merged_into)) || j }
  /** WO-212: the job came from this Item: it holds the Item's claim until it is over */
  private fromItem(j: Job, itemId?: string): void {
    if (!itemId) return
    j.item_id = itemId
    this.items.attach(itemId, j.id)
  }
  /** WO-212: an Item for work a job already has (the pull made it before the switch, or the same message again): an open job without an Item
   *  takes this one (it reports it when it is over); otherwise the Item has no job and is settled by the caller */
  private adoptItem(itemId: string, match: (j: Job) => boolean): void {
    const j = this.state.jobs.find(x => match(x) && OPEN.has(this.carrier(x).state) && !x.item_id)
    if (!j) { this.log('info', `item ${itemId}: already handled (${this.state.jobs.find(match)?.id ?? 'no job here'}): no second job`); return }
    this.fromItem(j, itemId)
    this.log('info', `item ${itemId}: ${j.id} (${j.state}, from the pull) takes it; reported when it is over`)
    if (BUSY.has(this.carrier(j).state)) this.items.report(itemId, 'in_session', { session_id: 'main' })
    this.changed(j)
  }

  // ---------------------------------------------------------------- take: what Joey says on the page
  private startForms(): void {
    this.formsOn = true
    if (this.formsLoop || this.stopped) return
    this.formsLoop = this.pullForms().finally(() => { this.formsLoop = null; if (this.formsOn && !this.stopped) this.startForms() })
  }
  private stopForms(): void { this.formsOn = false; this.formsWake?.() }
  private async pullForms(): Promise<void> {
    let backoff = 0
    while (!this.stopped && this.formsOn) {
      try {
        const r = await this.onsen.req('GET', `/forms/inbox?wait=${this.cfg.waitS}`, undefined, (this.cfg.waitS + 15) * 1000)
        if (!r) { await this.pause(60_000); continue }
        // WO-212: the member is on take (the forms inbox is closed to it): asked again in 60 s, as the inbox pull does; with ONSEN_TAKE the
        // take probe stops this loop before then
        if (r.status === 409 && (r.json?.detail?.code ?? r.json?.error?.code) === 'take_member') {
          if (!this.formsOnTake) this.log('info', 'forms inbox: the member is on take (409 take_member); asked again in 60 s')
          this.formsOnTake = true
          await this.pause(60_000)
          continue
        }
        this.formsOnTake = false
        if (r.status !== 200) throw new Error(`GET /forms/inbox: HTTP ${r.status}`)
        const items: any[] = Array.isArray(r.json?.items) ? r.json.items : []
        const ids: number[] = []
        for (const it of items) {
          const mid = String(it?.id ?? '')
          if (!mid) continue
          ids.push(Number(it.id))
          if (this.state.says.includes(mid)) continue
          this.state.says.push(mid)
          if (it.say !== true) { this.stats.ignored++; this.log('info', `forms inbox ${mid}: a form answer, not a message: not taken`); continue }
          const atts: Att[] = Array.isArray(it.attachments) ? it.attachments.map((a: any) => ({ name: a?.name ?? null, mime: a?.mime ?? null, kind: a?.kind ?? null, url: a?.url ?? null })) : []
          const j: Job = { id: `j${++this.state.seq}`, source: 'say', key: `say:${it.chat}`, text: String(it.body ?? ''), attachments: atts, state: 'queued',
            received_at: this.iso(), message_id: mid, chat: String(it.chat ?? ''), caller: 'joey' }
          this.enqueue(j)
          this.stats.says++
          this.log('info', `${j.id}: message ${mid} from the page (chat ${j.chat}), ${atts.length} attachment(s): queued`)
          void this.facts(j, ['delivered'])
        }
        if (items.length) {
          this.changed()
          const a = await this.onsen.req('POST', '/forms/ack', { ids }, 10_000)
          if (a?.status !== 200) this.log('warn', `forms ack ${ids.join(',')}: HTTP ${a?.status ?? 'no credential'} (given again: already taken, dropped)`)
          this.pump()
        }
        backoff = 0
      } catch (e) {
        if (this.stopped) break
        backoff = backoff ? Math.min(backoff * 2, 60_000) : 2_000
        this.stats.last_error = `${e instanceof Error ? e.message : e}`.slice(0, 200)
        this.log('warn', `forms inbox: ${this.stats.last_error}; again in ${backoff / 1000} s`)
        await this.pause(backoff)
      }
    }
  }
  private pause(ms: number): Promise<void> {
    return new Promise(res => { const t = setTimeout(() => { this.formsWake = null; res() }, ms); this.formsWake = () => { clearTimeout(t); this.formsWake = null; res() } })
  }

  // ---------------------------------------------------------------- WO-212: the two paths (ONSEN_TAKE)
  /** Onsen said pull (409 not_take_member): the pull and the forms inbox, exactly as without ONSEN_TAKE (called again at every recheck) */
  private startLegacy(): void {
    if (this.stopped) return
    this.onTake = false
    if (!this.legacyOn) this.log('info', `onsen: ${this.cfg.agent} is on pull: the inbox pull and the forms inbox run as before`)
    this.legacyOn = true
    this.retryForwards()
    this.startForms()
    if (this.pullerStopping) { void this.pullerStopping.then(() => { if (this.legacyOn && !this.stopped) this.puller.start() }); return }
    this.puller.start()
  }
  /** Onsen said take (or the runner stops): the pull and the forms inbox stop; resolves once the pull's last request is answered */
  private stopLegacy(): Promise<void> {
    this.stopForms()
    if (this.legacyOn) this.log('info', `onsen: the inbox pull and the forms inbox stop`)
    this.legacyOn = false
    this.pullerStopping ??= this.puller.stop().finally(() => { this.pullerStopping = null })
    return this.pullerStopping
  }
  /** TakeMode: true when Onsen confirmed take (the reports kept from before go first, then the peek), false while it is paused or stopped */
  private takeChanged(can: boolean): void {
    if (can) {
      this.onTake = true
      this.log('info', `onsen take: ${this.cfg.agent} takes Items (${this.items.pending() ? 'the reports kept from before go first' : 'nothing kept to report'})`)
      void this.items.flush()
      this.peek!.reset()
      this.retryForwards()
      this.pump()
    } else this.peek?.stop()
    if (!this.stopped) this.changed()
  }
  /** jobs that hold a slot: the Calls taken but not started count, so a Call is taken only when it can start (queued stays Onsen's waiting) */
  private occupiesSlot(j: Job): boolean {
    return !j.wake && ['lookup','queued','starting','running'].includes(j.state)
  }
  private openSlots(): number { return this.cfg.max - this.state.jobs.filter(j => this.occupiesSlot(j)).length }
  /** CODEX_RUNNER_PRIORITY=1: the slots a person's message, a Call or a mail can take: an alert or a schedule waiting to start holds none of
   *  them (it would wait behind every Call anyway), nor does a wake (a local job, not an Onsen item). 12-20 20:1xZ: 17 wakes and an alert
   *  queued held every slot, and Nestor's Calls (one a real-money release) stayed waiting in Onsen for 45 minutes */
  private highSlots(): number {
    const lowKind = (j: Job) => j.kind === 'alert' || j.kind === 'scheduled'
    return this.cfg.max - this.state.jobs.filter(j => this.occupiesSlot(j) && (BUSY.has(j.state) || !lowKind(j))).length
  }
  /** CODEX_RUNNER_PRIORITY=1: the slots an alert or a schedule may not take (one, when there is more than one): a person's message, a Call or a
   *  mail that comes in always finds a slot, and runs as soon as the job in its session ends */
  private reserved(): number { return this.cfg.priority && this.cfg.max > 1 ? 1 : 0 }
  /** take these rows now (ItemReceiver: POST …/items/take with item_ids, an Idempotency-Key); the ids given */
  private async takeRows(rows: InboxItem[]): Promise<Set<string>> {
    if (!this.receiver) return new Set()
    const res = await this.receiver.receive(rows.map(r => itemRef(r)))
    return res.given
  }
  /** a row the take gave that becomes no job: answered at once (completed, or not_applied for a control it cannot apply) */
  private async settleRow(row: InboxItem, outcome: 'completed' | 'not_applied', why: string): Promise<void> {
    if (!(await this.takeRows([row])).has(row.id)) return
    this.items.takeGiven(row.id)
    this.stats.ignored++
    this.log('info', `item ${row.id} #${row.number} (${row.kind}) from ${row.from}: ${why}: ${outcome}, no job`)
    this.items.report(row.id, outcome, outcome === 'completed' ? {} : { note: why })
  }
  /** ItemPeek's route: one waiting row. Not work: taken and settled at once. A message: taken (it may join its session's next run). A Call
   *  (call / schedule / alert), and a mail with CODEX_RUNNER_MAIL=1 (WO-240): taken when a slot is free, else left waiting in Onsen (its Call
   *  stays queued) until a job ends; without it a mail is left waiting. A row this runner held before (its lease ran out while the runner was
   *  away): taken again for the same job, never a second one */
  private async routeItem(row: InboxItem, change?: 'edited' | 'version'): Promise<void> {
    if (this.stopped) return
    const rec = this.items.rec(row.id)
    if (rec && row.version <= rec.version) return  // a listing older than this runner's own take (every change after it raised the version)
    const settled = rec?.end === 'completed' || rec?.end === 'not_applied'      // not_taken: handed back on purpose, taken as new below
    if (rec) this.items.lose(row.id)                // held before: that claim is gone (the row is waiting); taken again below
    const pending = this.state.forwards?.[row.id]
    if (pending) {
      if ((await this.takeRows([row])).has(row.id)) {
        this.items.takeGiven(row.id)
        await this.reconcile(pending)
      }
      return
    }
    if (rec && (rec.job || settled)) {
      const job = rec.job ? this.state.jobs.find(j => j.id === rec.job) : undefined
      const runs = job && this.carrier(job)                     // a merged message: the run it joined reports it
      if (!(await this.takeRows([row])).has(row.id)) return
      this.items.takeGiven(row.id)
      if (job && runs && OPEN.has(runs.state)) {
        this.log('warn', `item ${row.id} (${job.id}${runs !== job ? ` in ${runs.id}` : ''}) came back waiting (${row.reason ?? change ?? 'its claim lapsed'}): taken again for the same job, no second one`)
        if (runs.state === 'held') void this.reportHeld(job)
        if (BUSY.has(runs.state)) this.items.report(row.id, 'in_session', { session_id: 'main' })
        this.pump()
        return
      }
      // its job is over (or it never had one): Onsen gave back what is done; completed again, never run twice (CONTRACT §4b 舊資料)
      this.log('warn', `item ${row.id} came back waiting after it was settled${job ? ` (${job.id} ${job.state})` : ''}: completed again, no job`)
      this.items.report(row.id, 'completed', job?.answer_mid ? { response_message_ids: [job.answer_mid] } : {})
      return
    }
    const p = (row.payload ?? {}) as Record<string, any>
    switch (row.kind) {
      case 'mail':                    // a mailbox mail: work as a Call is with CODEX_RUNNER_MAIL=1 (WO-240); else the row stays waiting in Onsen
        if (this.cfg.mail) break      // (its deadline tells the sender)
        if (!this.mailNamed.has(row.id)) { this.mailNamed.add(row.id); this.log('info', `item ${row.id} #${row.number}: mail from ${row.from}: left waiting (${this.name} reads no mailbox)`) }
        return
      case 'notice': case 'keepwarm': case 'resume': case 'self':
        return this.settleRow(row, 'completed', `a ${row.kind}: noted`)
      case 'control':
        if (!(p.message_id != null && p.conversation_id != null)) return this.settleRow(row, 'not_applied', 'a press or command for a Telegram daemon (this member has none)')
        break                         // a person's typed command: their message, as before (person_message kind command)
      case 'message': case 'call': case 'schedule': case 'alert':
        break
      default:
        this.log('warn', `item ${row.id} #${row.number}: kind ${row.kind} is not known here: left waiting`)
        return
    }
    const wall = this.walled()
    if (wall) {
      // A new program item is eligible at the one-minute pace. A renewed
      // claim (handled above) never gets a second fresh grant.
      if (row.kind !== 'message' && row.kind !== 'control' && row.kind !== 'call'
        && !this.wallDue() && !this.programCanProbe()) {
        if (this.cfg.wallForward && row.call_id && row.kind === 'alert' && critical(p.text)) await this.forwardRow(row)
        return
      }
    } else if ((row.kind === 'alert' || row.kind === 'schedule') && this.cfg.priority) {   // PRIORITY: an alert or a schedule's fire waits its turn (takeAlerts)
      this.alertsWaiting.set(row.id, row)
      this.soonAlerts()
      return
    }
    if (row.kind === 'message' || row.kind === 'control') {
      if (row.edit_of_item_id) return this.settleRow(row, 'completed', `person_edit of message ${p.message_id ?? '?'} (item ${row.edit_of_item_id})`)
      if (p.form_id != null && p.say !== true) return this.settleRow(row, 'completed', `form ${p.form_id}: a form answer, not a message`)
    } else if (!wall && !(this.cfg.mergeCalls && row.kind === 'call')
      && (this.cfg.priority && row.kind !== 'schedule' && row.kind !== 'alert' ? this.highSlots() : this.openSlots()) <= (row.kind === 'schedule' ? this.reserved() : 0)) return   // stays waiting (queued in Onsen) until a job ends (after() looks again)
    if (!(await this.takeRows([row])).has(row.id)) return
    await this.takeWork(this.items.takeGiven(row.id) ?? row)
  }
  /** a row the take gave: made a job (or settled, when it turns out to be no work) */
  private async takeWork(given: InboxItem): Promise<void> {
    const kinds: Record<string, string> = { call: 'peer_call', schedule: 'scheduled', alert: 'alert', message: 'person_message', control: 'person_message' }
    const gp = (given.payload ?? {}) as Record<string, any>
    const it: PullItem = { seq: given.number, sender: given.from, relay: given.relay ?? null, kind: kinds[given.kind] ?? given.kind, payload: gp,
      call_id: given.call_id ?? null, refs: Object.fromEntries((given.refs ?? []).map(r => [r.kind, r.value])),
      ...(Array.isArray(gp.attachments) && given.kind !== 'message' && given.kind !== 'control' ? { attachments: gp.attachments } : {}) } as PullItem
    try {
      if (given.kind === 'mail') this.takeMail(given)
      else if (gp.form_id != null) this.takeSay(gp, given.id)
      else if (it.kind === 'person_message') this.takePerson(it, null, given.id)
      else await this.deliver(it, given.id)
    } catch (e) {
      if (this.stopped || this.storageFailed) return
      // not_taken: back to waiting at once (a failure, as the contract counts one), taken again by the next peek or the next start
      this.log('warn', `item ${given.id}: not made a job (${e instanceof Error ? e.message : e}): not_taken`)
      this.items.report(given.id, 'not_taken', { note: `codex-runner: ${e instanceof Error ? e.message : e}`.slice(0, 300) })
      return
    }
    const r = this.items.rec(given.id)
    if (r && !r.job && !r.end && !this.state.forwards?.[given.id]) {                    // not work (a duplicate, a notice, a peer_call that is no Call): settled, no job
      this.items.report(given.id, 'completed')
    }
  }

  /** CODEX_RUNNER_PRIORITY=1: look at the waiting alerts soon (once, however many rows asked) */
  private soonAlerts(ms = 200): void {
    if (!this.cfg.priority || this.alertTimer || this.stopped || !this.alertsWaiting.size) return
    this.alertTimer = setTimeout(() => { this.alertTimer = null; void this.takeAlerts() }, ms)
  }
  /** CODEX_RUNNER_PRIORITY=1: take one monitor's waiting alerts, only when a slot beyond the reserved one is free and no alert is queued
   *  already. Its newest runs; the older ones (and any older than the newest one taken before) are taken and completed with no run, their
   *  Calls' result a runner note naming the Call they were merged into. Monitors in the order their oldest alert came */
  private async takeAlerts(): Promise<void> {
    if (this.stopped || this.walled() || this.alertTaking || !this.alertsWaiting.size || !this.take?.canReceive) return
    if (this.openSlots() <= this.reserved() || this.state.jobs.some(j => (j.kind === 'alert' || j.kind === 'scheduled') && j.state === 'queued')) return
    this.alertTaking = true
    try {
      const groups = new Map<string, InboxItem[]>()
      for (const r of this.alertsWaiting.values()) {
        const k = lowKey(r)
        const g = groups.get(k)
        if (g) g.push(r); else groups.set(k, [r])
      }
      const seq = (r: InboxItem) => Number(r.id)
      const oldest = (rs: InboxItem[]) => Math.min(...rs.map(seq))
      const [key, rows] = [...groups.entries()].sort((a, b) => oldest(a[1]) - oldest(b[1]))[0]!
      rows.sort((a, b) => seq(b) - seq(a))                         // newest first; at most 100 in one take
      const batch = rows.slice(0, 100)
      for (const r of batch) this.alertsWaiting.delete(r.id)
      const given = await this.takeRows(batch)
      for (const r of batch) if (!given.has(r.id)) this.alertsWaiting.set(r.id, r)   // not taken now (a report waiting): taken later
      const prior = this.alertNewest.get(key)
      const lead = batch.find(r => given.has(r.id) && (!prior || seq(r) > prior.seq))
      const into = lead ? { seq: seq(lead), call_id: lead.call_id ?? null } : prior
      if (lead && !key.startsWith('item:')) this.alertNewest.set(key, into!)
      let merged = 0
      for (const r of batch) {
        if (!given.has(r.id)) continue
        const g = this.items.takeGiven(r.id) ?? r
        if (r === lead) { await this.takeWork(g); continue }
        merged++
        await this.mergeAlert(g.id, g.call_id ?? null, into?.call_id ?? null, key.startsWith('schedule:'))
        this.log('info', `item ${g.id} #${g.number}: ${g.kind} ${g.call_id ? `Call ${g.call_id} ` : ''}merged into ${into?.call_id ? `Call ${into.call_id}` : 'the newer one'} (${key}): completed, no run`)
      }
      if (given.size) this.log('info', `priority: ${key.startsWith('schedule:') ? 'fires' : 'alerts'} of ${key}: ${given.size} taken, ${lead ? `Call ${lead.call_id ?? lead.id} runs` : 'none runs (older than the one taken before)'}, ${merged} merged`)
    } catch (e) {
      this.log('warn', `priority: taking alerts: ${e instanceof Error ? e.message : e}`)
    } finally {
      this.alertTaking = false
    }
    this.pump()
    this.soonAlerts(1_000)
  }
  /** an alert that will not run: its Call's result says why (result only, the take way), then its Item completed. Never failed */
  private async mergeAlert(itemId: string, callId: string | null, into: string | null, schedule = false): Promise<void> {
    await this.settleUnrun(itemId, callId, ALERT_MERGED(into, schedule), `codex-runner: merged into a newer ${schedule ? 'fire of the same schedule' : 'alert of the same monitor'} (CODEX_RUNNER_PRIORITY)`)
  }
  /** a taken item that will not run: its Call's result is the runner's note (result only, the take way), then its Item completed. Never failed */
  private async settleUnrun(itemId: string, callId: string | null, text: string, note: string): Promise<void> {
    if (callId) for (let k = 0; k < 3; k++) {
      let r: Answer = null
      try { r = await this.onsen.req('PUT', `/v1/calls/${encodeURIComponent(callId)}/state`, { result: { body: { format: 'markdown', text } } }) } catch (e) { this.stats.last_error = String(e) }
      if (this.stopped) return
      if (this.state.forwards?.[itemId] && r?.status !== 200) return
      if (r && r.status < 500) {
        if (r.status !== 200) this.log('warn', `Call ${callId}: its note not taken (HTTP ${r.status}); completed anyway`)
        break
      }
      await new Promise(res => setTimeout(res, Math.min(this.cfg.retryMs, 2_000)))
    }
    this.stats.ignored++
    this.items.report(itemId, 'completed', { note })
  }
  /** CODEX_RUNNER_PRIORITY=1: alert jobs already taken and still queued (taken before the switch, or in one take): one monitor's older ones
   *  are merged into its newest, never run */
  private collapseQueuedAlerts(): void {
    const byKey = new Map<string, Job[]>()
    for (const j of this.state.jobs) if ((j.kind === 'alert' || j.kind === 'scheduled') && j.state === 'queued') {
      const k = j.kind === 'alert' ? alertKey(j.text) : j.schedule ? `schedule:${j.schedule}` : null
      if (!k) continue
      const g = byKey.get(k)
      if (g) g.push(j); else byKey.set(k, [j])
    }
    for (const [k, js] of byKey) {
      const lead = js.at(-1)!                                       // the jobs are in the order they came
      const n = Number(lead.item_id ?? NaN)
      if (!this.alertNewest.has(k) && Number.isFinite(n)) this.alertNewest.set(k, { seq: n, call_id: lead.call_id ?? null })
      for (const j of js.slice(0, -1)) {
        j.state = 'skipped'
        j.why = ALERT_MERGED(lead.call_id, k.startsWith('schedule:'))
        this.log('info', `${j.id}: ${j.kind} Call ${j.call_id ?? '?'} merged into ${lead.id} (Call ${lead.call_id ?? '?'}, ${k}): no run`)
        this.changed(j)
        void (async () => {
          if (j.item_id) await this.mergeAlert(j.item_id, j.call_id ?? null, lead.call_id ?? null, k.startsWith('schedule:'))
          this.changed(j)
        })()
      }
    }
  }

  // -------------------------------------------------------------- account usage limit
  walled(): boolean { return !!this.state.walled_until }

  private restoreEpisode(): void {
    const s = this.state
    const ep = s.episode
    if (s.wall_notices?.length && !this.sendingWallNotices) {
      const seen = new Set<string>()
      const unique = s.wall_notices.filter(n => {
        const m = /^codex:wall:([^:]+):([^:]+):(?:.+:)?(enter|clear)$/.exec(n.idem_key)
        if (!m) return true
        const key = JSON.stringify([m[1],m[2],m[3],n.to,n.conversation_id])
        if (seen.has(key)) return false
        seen.add(key)
        if (m[2] === ep?.id && m[3] === 'clear') {
          if (s.walled_until) { ep.deferred_clear ??= n; return false }
          ep.notified_clear = true
        }
        return true
      })
      s.wall_notices.splice(0,s.wall_notices.length,...unique)
    }
    if (ep && ep.notified_clear === undefined) ep.notified_clear = !!ep.cleared_at && !ep.deferred_clear
    if (ep?.cleared_at && !s.walled_until && !ep.confirmed_at) ep.confirmed_at = ep.cleared_at
    if (s.walled_until && !s.episode) {
      s.walled_since ??= s.wall_last_at ?? this.iso()
      const sent = s.wall_notices?.find(n => n.idem_key.endsWith(':enter'))
      s.episode = { ...newEpisode(this.cfg.agent, s.walled_since, 'legacy:' + s.walled_until + ':' + s.seq),
        walls: 1, told: !!sent }
      if (sent) s.episode.id = sent.idem_key.split(':').at(-2) ?? s.episode.id
      else this.tellWall()
      recordTransition(this.cfg, s, this.now())
    }
  }
  private publishWall(): void {
    if (this.stopped) return
    try {
      const published = this.state.published_episode
      const retired = this.state.episode?.retired
      publishWall(this.cfg, this.state, this.now())
      if (published !== this.state.published_episode || (!retired && this.state.episode?.retired)) this.save()
    }
    catch { this.log('warn', 'usage state unavailable, retrying on the next heartbeat') }
  }
  private wallHeartbeat(): void {
    this.publishWall()
    this.later(60_000, () => this.wallHeartbeat())
  }
  private transition(): void {
    recordTransition(this.cfg, this.state, this.now())
    this.changed()
    this.publishWall()
  }
  private programCanProbe(): boolean {
    const last = Date.parse(this.state.wall_last_at ?? '')
    return personCanProbe(last || null, this.now())
  }
  private nextWallProbe(): number {
    const s = this.state
    const checked = Date.parse(s.episode?.checked_at ?? '') || 0
    const last = Math.max(checked, Date.parse(s.wall_last_at ?? '') || 0)
    if (!last) return 0
    const reset = Date.parse(s.walled_until!)
    return Math.min(reset > checked ? reset : Infinity, last + this.cfg.wallProbeMs)
  }
  private probeTarget() {
    const job = this.state.jobs.find(x => x.id === this.state.episode?.refused_job)
    const cwd = job?.dir ?? this.cfg.root, dev = !!job?.dev
    return {cwd,dev,...effectiveModel(this.cfg,cwd,dev)}
  }
  private wallDue(): WallProbe | null {
    const auth = loginIdentity(this.cfg)
    const ep = this.state.episode
    if (auth && this.state.wall_auth !== undefined && auth !== this.state.wall_auth) return 'probe_after_switch'
    const spec = this.probeTarget()
    if (ep?.model_key && (ep.model_key !== spec.id || ep.config_key && ep.config_key !== spec.revision)) return 'probe_retry'
    if (ep?.expedite) return 'probe_retry'
    const reset = Date.parse(this.state.walled_until!)
    if (this.now() >= reset && reset > (Date.parse(ep?.checked_at ?? '') || 0)) return 'probe_after_reset'
    return this.now() >= this.nextWallProbe() ? 'probe_retry' : null
  }
  /** Every distinct rejected route must pass on one stable login. */
  private async checkGroup(): Promise<void> {
    const s = this.state, ep = s.episode
    if (this.stopped || !ep || !this.walled() || this.checking || this.rotating || this.checkingLogin || s.login_check) return
    const auth = loginIdentity(this.cfg), version = loginVersion(this.cfg), walls = ep.walls
    const specs = () => (ep.targets?.length ? ep.targets : [ep.refused_job]).map(id => {
      const job = s.jobs.find(x => x.id === id)
      const cwd = job?.dir ?? this.cfg.root, dev = !!job?.dev
      return { job:id,cwd,dev,...effectiveModel(this.cfg,cwd,dev) }
    })
    const targets = specs()
    const newest = targets.at(-1)!
    const key = fingerprint(JSON.stringify([auth,version?.split(':')[0],targets.map(t => t.revision)]))
    if (s.last_probe?.key === key && this.now() < s.last_probe.at + this.cfg.wallProbeMs &&
        this.wallDue() !== 'probe_after_reset') return
    s.last_probe = {key,at:this.now()}
    this.checking = {ep,auth,model:newest.id,walls}
    ep.expedite = false
    ep.checked_at = this.iso()
    if (!this.save()) { this.checking = undefined; return }
    try {
      const results = new Map<string,Awaited<ReturnType<typeof groupProbe>>>()
      for (const t of targets) {
        if (results.has(t.revision)) continue
        const result = await groupProbe(this.cfg,this.childEnv(),auth,0,t.cwd,t.dev).catch(()=>'unknown' as const)
        if (this.stopped || !this.walled() || ep !== s.episode || walls !== ep.walls ||
            auth !== loginIdentity(this.cfg) || version !== loginVersion(this.cfg) ||
            specs().some((x,i) => x.revision !== targets[i]?.revision)) return
        if (result === 'invalid_login') { this.invalidLogin(t.job); return }
        results.set(t.revision,result)
      }
      const denied = targets.find(t => results.get(t.revision) === 'walled')
      const spec = denied ?? newest
      if (auth !== s.wall_auth || ep.model_key !== spec.id) ep.reset = undefined
      s.wall_auth = auth
      ep.refused_job = spec.job
      ep.model_key = spec.id
      ep.config_key = spec.revision
      if ([...results.values()].every(result => result === 'ok')) this.clearWall()
      else {
        ep.pending = !!denied && canRotate(this.cfg,auth)
        this.save()
        this.armWallCheck()
        if (this.cfg.wallForward && !ep.pending) void this.forwardQueued()
      }
    } finally {
      this.checking = undefined
      if (!this.stopped) this.pump()
    }
  }
  private armWallCheck(): void {
    clearTimeout(this.wallTimer)
    const left = this.nextWallProbe() - this.now()
    this.wallTimer = setTimeout(() => {
      if (this.stopped || !this.walled()) return
      this.pump()
      this.armWallCheck()
    }, left > 0 ? Math.min(left, 1000) : 1000)
  }
  private hold(j: Job, why: string): void {
    j.state = 'held'
    j.why = why
    j.review ??= {}
    j.updated_at = this.iso()
    queueMicrotask(() => void this.reportHeld(j))
    this.log('warn', `${j.id}: ${why}`)
    const to = this.cfg.owner ?? this.cfg.rowSetting?.('ONSEN_OWNER')?.trim() ?? this.cfg.wallForward
    const conversation_id = this.cfg.reportConversation
    if (!j.review.episode && (to || conversation_id)) {
      const key = `codex:review:${this.cfg.agent}:${j.id}:${j.attempt ?? j.n ?? 0}`
      const outbox = this.state.wall_notices ??= []
      if (!outbox.some(n => n.idem_key === key)) outbox.push({ ...(to ? { to } : { conversation_id: conversation_id! }),
        sender: 'system:alert', body: `${this.cfg.agent} 暫停 ${j.id}${j.call_id ? ' (Call ' + j.call_id + ')' : ''}。${why}`,
        idem_key: key, sent_at: this.iso() })
      queueMicrotask(() => void this.flushWallNotices())
    }
    this.closeSpanIfIdle('interrupted')
  }
  private heldSummary(j: Job): string {
    const review = j.review
    const tools = review?.effects === 'used' ? '有工具執行紀錄，最後工具 ' + (review.tool ?? '不明')
      : review?.effects === 'none' ? '未見工具執行' : '無法確定是否執行過工具'
    const ref = [j.id, j.call_id && 'Call ' + j.call_id, j.item_id && 'Item ' + j.item_id, j.message_id && '訊息 ' + j.message_id].filter(Boolean).join(' / ')
    return ref + '，session ' + (review?.session ?? this.state.sessions[j.key]?.session_id ?? j.key) + '，' + tools
  }
  // Item v1 has no input_required outcome. "stuck" retains the claim.
  // A take Call receives a result only. A pull Call needs a terminal state.
  private async reportHeld(j: Job) {
    if (this.stopped || !j.review || this.reporting.has(j.id) || !this.save()) return
    this.reporting.add(j.id)
    try {
      const note = 'input_required · ' + (j.why ?? '請核對工作進度').replace(/。$/, '') + '。' + this.heldSummary(j)
      if (j.item_id && this.items.owns(j.item_id)) this.items.report(j.item_id,'stuck',{note})
      if (!j.call_id || j.review.reported) return
      const result = await this.put(j, this.takeCall(j) ? 'input_required' : 'failed',
        {outcome:'input_required',body:{format:'markdown',text:note}})
      if (result === 'ok' || result === 'gone') {
        j.review.reported = true
        this.save()
      } else this.later(this.cfg.retryMs, () => void this.reportHeld(j))
    } finally { this.reporting.delete(j.id) }
  }
  private interrupt(j: Job, episode?: string) {
    const ev = j.dir && j.n ? (this.cfg.engine === 'agy' ? readAgyEvents : readEvents)(
      join(j.dir,'.codex-runner','run-' + j.n + '.jsonl')) : null
    const parts = this.participants(j)
    for (const x of parts.length ? parts : [j]) {
      x.review = {episode,session:ev?.session ?? j.resumed ?? undefined,effects:ev?.effects,tool:ev?.lastTool}
      this.hold(x, '撞到用量上限中斷')
    }
  }
  private hitWall(j: Job, until: number, resetKnown: boolean): void {
    this.enterLimit(j,until,resetKnown,true)
  }
  private enterLimit(j: Job | undefined, until: number, resetKnown: boolean, interrupted: boolean) {
    const s = this.state, first = !this.walled()
    const iso = new Date(until).toISOString()
    if (first) {
      const ep = newEpisode(this.cfg.agent,this.iso(),interrupted ? j?.attempt : undefined)
      ep.previous = s.episode?.id
      ep.events = s.episode?.events ?? []
      s.episode = ep
      s.walled_since = ep.since
    }
    const ep = s.episode!
    if (interrupted && j) this.interrupt(j,ep.id)
    const target = effectiveModel(this.cfg,j?.dir,!!j?.dev)
    if (j && !(ep.targets ??= []).includes(j.id)) ep.targets.push(j.id)
    s.walled_until = iso
    s.walled_note = 'usage_limit'
    s.wall_last_at = this.iso()
    s.wall_auth = interrupted && j ? j.run_auth ?? null : loginIdentity(this.cfg)
    s.generation = (s.generation ?? 0) + 1
    ep.walls++
    ep.refused_job = j?.id
    ep.model_key = interrupted ? j?.run_model ?? undefined : target.id
    ep.config_key = interrupted ? j?.run_config : target.revision
    ep.reset = resetKnown ? until / 1000 : undefined
    ep.pending = canRotate(this.cfg, s.wall_auth) && target.id === ep.model_key
    this.tellWall()
    this.closeSpanIfIdle('interrupted')
    this.log('warn', `${j?.id ?? "probe"}: usage limit: waiting, reset ${iso}, next timed probe ${this.iso(this.nextWallProbe())}`)
    if (first) this.transition()
    else { this.changed(); this.publishWall() }
    if (this.stopped) return
    this.armWallCheck()
    this.alertsWaiting.clear()                                     // peek re-lists them under the new rules
    void this.resolveWall()
  }
  /** Defer forwarding until the refused login has had its chance to rotate.
   * The journal keeps pending=true across a restart or a lost helper response. */
  private async resolveWall(): Promise<void> {
    const s = this.state, ep = s.episode!
    if (this.stopped || !this.save()) return
    if (ep.pending) {
      if (s.login_check || this.checkingLogin) return
      if (this.procs.size || this.state.jobs.some(j => j.state === 'running') || this.checking) return
      const refused = s.wall_auth
      if (this.rotating?.ep === ep && this.rotating.refused === refused) return
      const attempt = this.rotating = { ep, refused }
      const target = this.probeTarget()
      const valid = target.valid && ep.model_key === target.id && (!ep.config_key || ep.config_key === target.revision)
      const outcome = refused && valid ? await rotate(this.cfg, refused, ep.reset,
        s.verified_model === target.id && s.verified_account === refused ? s.verified_at : 0, target.id, target.files) : 'unknown'
      if (!valid) ep.expedite = true
      if (this.rotating !== attempt) return
      this.rotating = undefined
      if (this.stopped || s.episode !== ep || !this.walled()) return
      if (refused !== s.wall_auth) return this.resolveWall()
      ep.pending = false
      this.log('info', `local account check: ${outcome}`)
      this.changed()
    }
    if (this.cfg.wallForward && !ep.expedite && this.wallDue() !== 'probe_after_switch') await this.forwardQueued()
    if (this.stopped) return
    queueMicrotask(() => this.pump())
    if (this.take?.canReceive) this.peek?.reset()
  }
  private tellWall(note = ''): void {
    const s = this.state, ep = s.episode!
    if (ep.told) return
    ep.told = true
    this.wallNotice('enter', `⚠️ ${this.cfg.agent} 的 ${this.name} 用量到上限了。${note}中斷工作不會自動重做。新工作等待解除，將定時試探，預估重置時間為台北時間 ${taipei(s.walled_until!)}。`)
  }
  private clearWall(): void {
    const s = this.state, ep = s.episode!
    this.log('info', 'usage limit lifted after independent OK')
    s.observed_login = loginIdentity(this.cfg)
    ep.cleared_by = 'probe_retry'
    ep.cleared_at = this.iso()
    ep.confirmed_at = ep.cleared_at
    ep.blind_at = undefined
    clearTimeout(this.wallTimer)
    s.walled_until = s.walled_since = s.walled_note = s.wall_last_at = s.wall_auth = null
    const interrupted = s.jobs.filter(j => j.review?.episode === ep.id)
    this.wallNotice('clear', [`✅ ${this.cfg.agent} 的 ${this.name} 用量上限解除，已恢復處理排隊的工作。`,
      ...interrupted.map(j => this.heldSummary(j)),
      ...(interrupted.length ? ['以上工作撞到用量上限中斷。請核對已完成的操作，再決定是否重送。'] : [])].join('\n'))
    this.transition()
    if (this.take?.canReceive) this.peek!.reset()
  }
  /** The bridge updates its existing status pin from observation(). Only the two transitions need messages. */
  private wallNotice(event: 'enter' | 'clear', body: string): void {
    const { agent, reportConversation } = this.cfg
    const ep = this.state.episode!
    if (event === 'clear' && ep.deferred_clear) {
      ;(this.state.wall_notices ??= []).push({...ep.deferred_clear,body})
      delete ep.deferred_clear
      ep.notified_clear = true
      queueMicrotask(() => void this.flushWallNotices())
      return
    }
    const configured = this.cfg.owner ?? this.cfg.rowSetting?.('ONSEN_OWNER')?.trim()
    const owner = configured && MEMBER_NAME_RE.test(configured) ? configured : null
    if (!owner && !reportConversation) {
      this.log('warn', `usage limit ${event}: no ONSEN_OWNER or CODEX_RUNNER_REPORT_CONVERSATION for the notice`)
      return
    }
    if (event === 'clear') {
      if (ep.notified_clear) return
      ep.notified_clear = true
    }
    const episode = ep.id
    ;(this.state.wall_notices ??= []).push({ ...(owner ? { to: owner } : { conversation_id: reportConversation! }),
      sender: 'system:alert', body, idem_key: `codex:wall:${agent}:${episode}:${event}`, sent_at: this.iso() })
    queueMicrotask(() => void this.flushWallNotices()) // changed() saves the transition before the first send
  }
  private async flushWallNotices(): Promise<void> {
    const pending = this.state.wall_notices
    if (!pending?.length || this.sendingWallNotices || !this.save()) return
    this.sendingWallNotices = true
    try {
      // A permanent refusal for one destination cannot block new episodes.
      for (let i = 0; i < pending.length && !this.stopped;) {
        const notice = pending[i]!
        const key = notice.idem_key
        if (this.retryNotices.has(key)) { i++; continue }
        let r: Answer = null
        try { r = await this.onsen.req('POST', '/messages', notice) } catch {}
        if (!r || r.status < 200 || r.status >= 300) {
          this.state.notice_failure = {key, status:r?.status ?? 0, at:this.iso()}
          this.save()
          this.log('warn', `usage limit notice ${key}: ${r ? 'HTTP ' + r.status : 'no answer'}, will retry`)
          this.retryNotices.add(key)
          this.later(this.cfg.retryMs, () => {
            this.retryNotices.delete(key)
            void this.flushWallNotices()
          })
          i++
          continue
        }
        pending.splice(i,1)
        if (!pending.length) delete this.state.notice_failure
        this.save()
      }
    } finally { this.sendingWallNotices = false }
  }
  private async forwardMarker(id: string, call: string) {
    const r = await this.onsen.req('GET', '/v1/items/' + encodeURIComponent(id), undefined, 5000)
    const row = r?.json?.data
    if (r?.status !== 200 || row?.id !== id || row.member !== this.cfg.agent ||
        (row.call_id && String(row.call_id) !== call) || !Array.isArray(row.events)) throw Error('cannot verify Item history')
    const entry = row.events.find((e: any) => e.kind === 'background' && e.note?.startsWith('runner-forward/1 '))
    if (!entry) return null
    const m = JSON.parse(entry.note.slice('runner-forward/1 '.length))
    if (m.member !== this.cfg.agent || m.call !== call || m.key !== 'wall-forward:' + id ||
        !MEMBER_NAME_RE.test(m.to) || typeof m.header !== 'string') throw Error('conflicting forward intent')
    return m
  }

  private async adoptForward(call: string, item: string | undefined, text: string): Promise<boolean> {
    const local = Object.values(this.state.forwards ?? {}).find(x => x.call_id === call)
    if (local) { await this.reconcile(local); return true }
    if (this.state.wall_forwarded?.some(x => x.call_id === call)) return true
    if (!item) {
      // The original queued Call event names the inbox row as cm<item-id>.
      const c = await this.callRecord(call)
      if (!c) throw Error('cannot verify Call')
      if (c.caller === this.cfg.agent) return false
      const source = c.events?.find((e: any) => e.state === 'queued' && e.message_id)
      item = /^cm([0-9]+)$/.exec(source?.message_id ?? '')?.[1]
      if (!item) return false
    }
    const m = await this.forwardMarker(item, call)
    if (!m) return false
    const body = cut(m.header + text, SEND_TEXT_MAX)
    if (fingerprint(body) !== m.hash) throw Error('forwarded text has changed, needs review')
    const intent: Forward = { item_id:item, call_id:call, to:m.to, from:m.from, kind:m.kind, until:m.until,
      header:m.header, dedupe:m.key, body, line:cut(text.split('\n')[0] ?? '',120) }
    ;(this.state.forwards ??= {})[item] = intent
    if (!this.save()) throw Error('cannot save forward')
    await this.reconcile(intent)
    return true
  }

  private async publishForward(intent: Forward): Promise<boolean> {
    const {item_id:id, call_id:call, dedupe:key, header, to, from, kind, until, body} = intent
    if (!call) return false
    const hash = fingerprint(body)
    let marker = await this.forwardMarker(id, call)
    if (!marker && this.take?.canReceive) {
      const claim = this.items.rec(id)?.claim
      if (!claim || !await this.authorized([intent])) return false
      const note = 'runner-forward/1 ' + JSON.stringify({member:this.cfg.agent, call, key, to, from, kind, until,
        header:header ?? body.slice(0,body.indexOf('\n\n')+2), hash})
      const r = await this.onsen.req('PUT', '/v1/items/' + encodeURIComponent(id) + '/report',
        { claim_id:claim, at:this.iso(), outcome:'background', note })
      if (r?.status !== 200) return false
      // A 200 can be a late or duplicate report. Read back the first
      // accepted intent before the irreversible delivery.
      marker = await this.forwardMarker(id, call)
    }
    return marker?.hash === hash && marker.to === to && marker.key === key
  }

  private async forwardRow(row: InboxItem): Promise<void> {
    if (!(await this.takeRows([row])).has(row.id)) return
    const given = this.items.takeGiven(row.id) ?? row
    await this.forwardOne(given.id, given.from, given.kind, given.call_id ?? null, given.created_at ?? this.iso(),
      String((given.payload ?? {}).text ?? ''))
  }

  /** Record the destination, dedupe key and exact payload before the first
   * send. From here on the item can only reconcile that one delivery. */
  private async forwardOne(itemId: string, from: string, kind: string, callId: string | null, at: string, text: string, job?: Job): Promise<void> {
    const to = this.cfg.wallForward!, until = this.state.walled_until ?? ''
    if (!callId) return
    const original = Object.values(this.state.forwards ?? {}).find(x => x.call_id === callId)
    if (original) return this.reconcile(original)
    const header = [`〔轉給你：原收件人 ${this.cfg.agent}，它的 ${this.name} 用量到上限（到 ${until}）〕`,
      `原寄件人 ${from}（${kind === 'alert' ? '警報' : '呼叫'}${callId ? ` Call ${callId}` : ''}，${at.slice(0, 16).replace('T', ' ')}Z）`, '', ''].join('\n')
    const body = header + text
    const pending = this.state.forwards ??= {}
    pending[itemId] ??= { item_id: itemId, call_id: callId, job: job?.id, to, from, kind, until, header,
      dedupe: `wall-forward:${itemId}`, body: cut(body, SEND_TEXT_MAX), line: cut(text.split('\n').find(l => l.trim()) ?? '', 120) }
    if (job) job.state = 'forwarding'
    if (this.save()) await this.reconcile(pending[itemId]!)
  }

  private async reconcile(intent: Forward): Promise<void> {
    const { item_id: id, call_id: callId, to, from, kind, until, line, dedupe } = intent
    if (this.stopped || this.sendingForwards.has(id) || this.state.forwards?.[id] !== intent) return
    this.sendingForwards.add(id)
    try {
      const pull = !this.take || this.legacyOn
      const authority = pull ? { call_id:callId } : intent
      if (!intent.receipt) {
        if (!await this.authorized([authority])) return
        const previous = callId && await this.forwardMarker(id, callId)
        if (previous && (previous.hash !== fingerprint(intent.body) || previous.to !== intent.to)) {
          const raw = intent.body.slice(intent.header?.length ?? 0)
          const prior = cut(previous.header + raw, SEND_TEXT_MAX)
          if (fingerprint(prior) !== previous.hash) return
          Object.assign(intent, {to:previous.to, until:previous.until, header:previous.header, body:prior})
          this.save()
          return
        }
        if (!await this.publishForward(intent) || !await this.authorized([authority])) return
        const r = await this.onsen.req('POST', '/send', { to, kind: 'peer_call', dedupe, payload: { text: intent.body } }).catch(() => null)
        const result = r?.json?.results?.[0]
        const seq = result?.seq ?? result?.call_id
        if (this.stopped || r?.status !== 200 || (result?.to && result.to !== to) || !seq) return
        intent.receipt = String(seq)
        if (!this.save()) return
      }
      if (!this.items.ended(id)) {
        const result = { text: `（codex-runner）${this.cfg.agent} 的 ${this.name} 用量到上限（到 ${until}），這一件轉給 ${to}（#${intent.receipt}）處理。`, applied: false }
        if (!await this.authorized([authority], result)) return
        const note = `codex-runner: forwarded to ${to} during the usage limit`
        if (pull) {
          const ack = await this.onsen.req('PUT', '/v1/calls/' + encodeURIComponent(callId!) + '/state',
            { state:'completed', session_id:'main', result:{body:{format:'markdown', text:result.text}} })
          if (ack?.status !== 200 || ack.json?.data?.result?.body?.text !== result.text) return
        } else if (result.applied) this.items.report(id, 'completed', { note })
        else await this.settleUnrun(id, callId, result.text, note)
        if (!pull && !this.items.ended(id)) return
      }
      const j = this.state.jobs.find(x => x.id === intent.job)
      if (j) { j.state = 'skipped'; j.why = `用量上限期間轉給 ${to}` }
      ;(this.state.wall_forwarded ??= []).push({ at: this.iso(), from, kind, call_id: callId, line, to, until })
      delete this.state.forwards![id]
      this.changed(j)
    } catch {
      this.log('warn', 'forward intent could not be verified, retaining the original key')
    } finally {
      this.sendingForwards.delete(id)
      if (this.state.forwards?.[id] === intent) this.later(this.cfg.retryMs, () => void this.reconcile(intent))
    }
  }
  private retryForwards(): void {
    if (this.take && !this.take.canReceive && !this.legacyOn) return
    for (const intent of Object.values(this.state.forwards ?? {})) void this.reconcile(intent)
  }
  /** CODEX_RUNNER_WALL_FORWARD, when the limit is hit: the Calls and alerts already taken and waiting to start go on too (the member's own wakes,
   *  schedules and mail stay) */
  private async forwardQueued(): Promise<void> {
    const pending = this.state.jobs.filter(y => y.state === 'queued' && !y.merged?.length && !this.forwarding.has(y.id)
      && y.item_id && y.call_id && !y.wake && !y.mail && (this.turnKind(y) === 'call' || (y.kind === 'alert' && critical(y.own_text ?? y.text))))
    // More than one run can hit the first wall. Reserve the whole batch before the first network wait.
    for (const x of pending) this.forwarding.add(x.id)
    try {
      for (const x of pending) {
        if (this.stopped || x.state !== 'queued') continue
        await this.forwardOne(x.item_id!, x.caller ?? '?', x.kind === 'alert' ? 'alert' : 'call',
          x.call_id ?? null, x.received_at, x.own_text ?? x.text, x)
      }
    } finally {
      for (const x of pending) this.forwarding.delete(x.id)
    }
  }
  // ---------------------------------------------------------------- at most N at once, one per conversation
  busy(): Job[] { return this.state.jobs.filter(j => BUSY.has(j.state)) }
  private pollProfiles() {
    this.pump()
    this.later(2000, () => this.pollProfiles())
  }

  // These two helper commands only perform bounded local file operations.
  // They never select a spare or make an RPC. The helper rechecks .jobs.lock.
  private profileCommand(command: 'sync-runner' | 'restore-runner'): string {
    const c = this.cfg
    if (!c.profileTool || !existsSync(c.profileTool) || !privateLogin(c)) return 'unknown'
    const arg = command === 'sync-runner' ? c.agent : loginVersion(c)
    const s = this.state
    const health = s.login_check?.failed ? 'invalid' : this.walled() ? 'limited' : s.login_check ? 'checking' : 'ready'
    if (!arg) return 'unknown'
    try {
      const child = spawnSync('python3', ['-I','-B',c.profileTool,command,c.codexHome!,arg,...(command === 'sync-runner' ? [health] : [])], {
        cwd:c.runnerHome, env:{HOME:c.runnerHome,PATH:process.env.PATH}, timeout:2500,
        encoding:'utf8', maxBuffer:4096 })
      if (child.status === 0) return JSON.parse(child.stdout).status
    } catch {}
    return 'unknown'
  }

  private invalidLogin(job?: string) {
    const s = this.state
    const check = s.login_check ??= { id:crypto.randomUUID(), since:this.iso(), job }
    if (check.failed) return
    check.failed = true
    if (s.repaired_login && s.observed_login === s.repaired_login) {
      check.repaired = true
      check.next = this.now() + this.cfg.wallProbeMs
      this.changed()
      return
    }
    delete check.next
    const owner = this.cfg.owner ?? this.cfg.rowSetting?.('ONSEN_OWNER')?.trim()
    const body = this.cfg.agent + ' 的 ' + this.name + ' 登入失效。已暫停工作。' +
      (this.cfg.engine === 'codex' ? '將從帳號庫重取同一帳號一次，若仍失效，請更新帳號庫並重新登入。' : '請重新登入。')
    this.log('warn',body)
    if ((owner && MEMBER_NAME_RE.test(owner)) || this.cfg.reportConversation) {
      ;(s.wall_notices ??= []).push({ ...(owner && MEMBER_NAME_RE.test(owner) ? {to:owner} : {conversation_id:this.cfg.reportConversation!}),
        sender:'system:alert', body, idem_key:'runner:login:' + this.cfg.agent + ':' + check.id, sent_at:this.iso() })
    }
    this.changed()
    void this.flushWallNotices()
  }

  private machineStamp(): string {
    const c = this.cfg, s = this.state
    const st = statSync(join(c.runnerHome,'.codex-accounts','.machine.json'),{throwIfNoEntry:false,bigint:true})
    return [st?.ino, st?.ctimeNs, loginVersion(c), !!s.login_check, s.login_check?.failed, this.walled()].join('/')
  }

  private profileReady(): boolean {
    const c = this.cfg, s = this.state
    if (this.checkingLogin) return false
    const active = this.checking || this.rotating || this.procs.size || s.jobs.some(j => j.state === 'running')
    let auth = loginIdentity(c)
    const generation = c.engine === 'codex' ? statSync(join(c.runnerHome,'.codex-accounts','.machine.json'),{throwIfNoEntry:false,bigint:true}) : undefined
    if (c.engine === 'codex' && (generation || c.profileTool && existsSync(c.profileTool))) {
      const stamp = this.machineStamp()
      if (this.profileStamp !== stamp || s.assignment_failure) {
        if (active || (s.assignment_failure && s.assignment_failure.next > this.now())) return false
        const status = this.profileCommand('sync-runner')
        if (status !== 'switched' && status !== 'current') {
          if (!s.assignment_failure && status !== 'busy') {
            const to = c.owner ?? c.rowSetting?.('ONSEN_OWNER')?.trim()
            if (to || c.reportConversation) (s.wall_notices ??= []).push({
              ...(to ? {to} : {conversation_id:c.reportConversation!}), sender:'system:alert',
              body:c.agent+' 無法套用整機登入指派，已暫停新工作。請檢查來源與鎖。', sent_at:this.iso(),
              idem_key:'runner:assignment:'+c.agent+':'+fingerprint(stamp) })
          }
          if (status !== 'busy') {
            s.assignment_failure = {since:s.assignment_failure?.since ?? this.iso(),status,next:this.now()+Math.min(c.retryMs,60_000)}
            this.changed()
            void this.flushWallNotices()
          }
          return false
        }
        delete s.assignment_failure
        this.profileStamp = stamp
        auth = loginIdentity(c)
        if (status === 'switched' && !this.walled()) s.login_check = {id:crypto.randomUUID(),since:this.iso()}
      }
    }
    if (auth && auth !== s.observed_login) {
      if (this.rotating && this.rotating.refused !== auth) {
        this.rotating.ep.pending = false
        this.rotating = undefined
        this.tellWall('登入已變更，先確認新帳號。')
      }
      s.observed_login = auth
      delete s.repaired_login
      s.login_check = this.walled() ? undefined : {id:crypto.randomUUID(), since:this.iso()}
      if (!this.save()) return false
    }
    const check = s.login_check
    if (!check) return true
    if (active || (check.next && check.next > this.now())) return false
    if (check.failed && c.engine === 'codex' && (!check.repaired || repairVersion(c) !== s.repair_version)) {
      s.repair_version = repairVersion(c)
      check.repaired = true
      s.repaired_login = auth ?? undefined
      if (!this.save()) return false
      const result = this.profileCommand('restore-runner')
      if (result === 'busy') {
        check.repaired = false
        delete s.repaired_login
        this.save()
        return false
      }
      this.log('info', result === 'restored' ? '已取回同一帳號，等待試探。' : '未能取回同一帳號，請核對帳號庫。')
    }
    const j = s.jobs.find(j => j.id === check.job) ?? s.jobs.find(j => j.state === 'queued')
    check.next = this.now() + c.wallProbeMs
    if (!this.save()) return false
    this.checkingLogin = true
    void groupProbe(c,this.childEnv(),auth,0,j?.dir ?? c.root,!!j?.dev).catch(() => 'unknown').then(result => {
      this.checkingLogin = false
      if (this.stopped || s.login_check !== check) return
      if (auth === loginIdentity(c)) {
        if (result === 'ok') {
          delete s.login_check
          if (this.walled() && s.episode) s.episode.expedite = true
        } else if (result === 'walled') {
          delete s.login_check
          this.enterLimit(j,this.now()+3600_000,false,false)
        } else if (result === 'invalid_login') this.invalidLogin(j?.id)
      }
      this.changed()
      this.pump()
    })
    return false
  }

  pump(): void {
    if (this.stopped || !this.profileReady()) return
    const ep = this.state.episode
    if (this.walled()) {
      if (!ep || codexHomeReady(this.cfg)) return
      if (ep.pending) { if (!this.rotating) void this.resolveWall(); return }
      if (this.wallDue()) void this.checkGroup()
      return
    }
    if (this.cfg.priority) this.collapseQueuedAlerts()
    const busy = this.busy().filter(x => x.state !== 'finishing')
    const keys = new Set(busy.map(j => j.key))
    let free = this.cfg.max - busy.length
    // PRIORITY: a person's message, a Call, a mail before alerts and schedules (each group in the order it came; a schedule is not starved by
    // alerts, nor an alert by schedules)
    // and a person's message, a Call, a mail before the member's own wakes (12-20 20:1xZ: Nestor's release order behind 17 wakes)
    const low = (j: Job) => j.kind === 'alert' || j.kind === 'scheduled'
    const order = this.cfg.priority ? [...this.state.jobs.filter(j => !low(j) && !j.wake), ...this.state.jobs.filter(j => !!j.wake), ...this.state.jobs.filter(low)] : this.state.jobs
    const canOffer = (j: Job) => j.state === 'queued' && !keys.has(j.key) && !this.deferred.has(j.id)
      && !this.forwarding.has(j.id) && (!j.item_id || (this.take?.canReceive && this.items.owns(j.item_id)))
      && (!this.take || this.take.canReceive || this.legacyOn)
    for (const j of order) {
      if (free <= 0) break
      if (!canOffer(j)) continue
      keys.add(j.key)
      free--
      void this.begin(j)
    }
  }
  private openSpan(j: Job): void {
    if (this.state.span) return
    const c = this.state.sessions[j.key]
    this.state.span = { id: `codex-turn-${this.now()}`, started_at: this.iso(),
      trigger: j.source !== 'call' && j.message_id ? { kind: 'message', conversation_id: j.conversation_id ?? c?.conversation_id ?? null, message_id: j.message_id }
        : { kind: 'other' } }
  }
  private closeSpanIfIdle(outcome: 'done' | 'failed' | 'interrupted'): void {
    if (this.busy().length || !this.state.span) return
    this.state.last_turn = { id: this.state.span.id, outcome, ended_at: this.iso() }
    this.state.span = null
    this.state.idle_since = this.iso()
  }

  /** CODEX_RUNNER_WAKE=1: every wake of this session still queued joins this run (a Claude agent reads the notifications that came in during its
   *  turn at once): one run, each ended or overdue job its own section, in the order they came */
  private mergeWakes(j: Job): void {
    const more = this.state.jobs.filter(x => x !== j && !x.merged?.length && x.wake && x.key === j.key && x.state === 'queued')
    if (!more.length) return
    const body = (t: string) => t.endsWith(WAKE_FOOTER) ? t.slice(0, -WAKE_FOOTER.length).trimEnd() : t
    j.own_text ??= j.text
    j.text = [...[j, ...more].map(x => body(x.text)), WAKE_FOOTER].join('\n\n')
    for (const x of more) { x.state = 'skipped'; x.why = `併進 ${j.id}（同一段 session 的叫醒一起跑）`; this.changed(x) }
    this.log('info', `${j.id}: ${more.length} more wake(s) of this session join this run: ${more.map(x => x.id).join(', ')}`)
  }
  /** CODEX_RUNNER_MERGE_CALLS=1: a Call that can share a run: an agent's Call or follow-up (not a #dev item, a mail, a wake, an alert or a schedule) */
  private mergeable(x: Job): boolean {
    return x.source === 'call' && !x.wake && !x.mail && x.kind !== 'alert' && x.kind !== 'scheduled' && !devAsk(x.text)
  }
  /** CODEX_RUNNER_MERGE_CALLS=1: the Calls of this session still queued join this run, in the order they came, each its own section; each is
   *  answered with this run's last message (report: its result, its reply, its Item) */
  private mergeCalls(j: Job): void {
    const more = this.state.jobs.filter(x => x !== j && !x.merged?.length && x.key === j.key && x.state === 'queued' && j.caller && j.caller === x.caller && this.mergeable(x))
    if (!more.length) return
    const head = (x: Job) => `── ${x.caller ?? '?'}${x.call_id ? `（Call ${x.call_id}` : '（'}，${x.received_at.slice(11, 16)}Z）──`
    j.own_text ??= j.text
    j.text = [`〔這一跑一起處理 ${more.length + 1} 件，照到的順序〕`, ...[j, ...more].map(x => `${head(x)}\n${x.text}`),
      `這一跑的最後一段話，會當成上面每一件的結果和回覆，送給每一位找你的人（${[...new Set([j, ...more].map(x => x.caller))].join('、')}），所以要逐一回應每一件。`].join('\n\n')
    j.merged = [...(j.merged ?? []), ...more.map(x => x.id)]
    for (const x of more) { x.state = 'skipped'; x.why = `併入 ${j.id}`; x.merged_into = j.id; x.started_at = this.iso(); this.changed(x) }
    this.log('info', `${j.id}: ${more.length} queued Call(s) of this session join this run: ${more.map(x => `${x.id} (${x.caller}${x.call_id ? ` Call ${x.call_id}` : ''})`).join(', ')}`)
  }
  /** CODEX_RUNNER_MERGE_CALLS=1: what a job is in a run that reads everything queued for its session; null: it runs on its own (a person's
   *  message, a mail, a #dev item) */
  private turnKind(x: Job): 'call' | 'wake' | 'schedule' | 'alert' | null {
    if (x.wake) return 'wake'
    if (x.source !== 'call' || x.mail || devAsk(x.text)) return null
    return x.kind === 'scheduled' ? 'schedule' : x.kind === 'alert' ? 'alert' : 'call'
  }
  /** CODEX_RUNNER_MERGE_CALLS=1 with PRIORITY: the alerts and schedule fires waiting in Onsen for this run's session are taken now (one
   *  monitor's or one schedule's newest; the older ones completed with the runner note) so this run reads them too (12-20 22:0xZ: 43 fires
   *  and 82 alerts waited five hours behind Calls and wakes) */
  private async pullLow(j: Job): Promise<void> {
    if (!this.cfg.priority || !this.alertsWaiting.size || !this.take?.canReceive) return
    const keyOf = (r: InboxItem): string | null => {
      const th = threadOf({ payload: r.payload, refs: Object.fromEntries((r.refs ?? []).map(x => [x.kind, x.value])) }) ?? this.cfg.homeThread ?? null
      return th ? `t:${th}` : null
    }
    const batch = [...this.alertsWaiting.values()].filter(r => keyOf(r) === j.key).sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 100)
    if (!batch.length) return
    // nothing is taken while a report waits (the run that just ended reports its Item first): wait for that, a few seconds at most
    for (let k = 0; k < 30 && this.items.blocked() && !this.stopped; k++) await new Promise(res => setTimeout(res, 100))
    for (const r of batch) this.alertsWaiting.delete(r.id)
    const given = await this.takeRows(batch)
    for (const r of batch) if (!given.has(r.id)) this.alertsWaiting.set(r.id, r)   // not taken now: still waiting, taken later
    const groups = new Map<string, InboxItem[]>()
    for (const r of batch) if (given.has(r.id)) { const k = lowKey(r); const g = groups.get(k); if (g) g.push(r); else groups.set(k, [r]) }
    let merged = 0
    for (const [k, rs] of groups) {
      const prior = this.alertNewest.get(k)
      const lead = rs.find(r => !prior || Number(r.id) > prior.seq)          // rs is newest first
      const into = lead ? { seq: Number(lead.id), call_id: lead.call_id ?? null } : prior
      if (lead && !k.startsWith('item:')) this.alertNewest.set(k, into!)
      for (const r of rs) {
        const g = this.items.takeGiven(r.id) ?? r
        if (r === lead) { await this.takeWork(g); continue }
        merged++
        await this.mergeAlert(g.id, g.call_id ?? null, into?.call_id ?? null, k.startsWith('schedule:'))
      }
    }
    this.log('info', `${j.id}: ${given.size} waiting alert(s)/schedule fire(s) of this session taken into this run (${groups.size} monitor(s)/schedule(s), ${merged} older merged)`)
  }
  /** CODEX_RUNNER_MERGE_CALLS=1: this run reads everything queued for its session (a Claude agent reads every input of its turn at once):
   *  Calls, the member's own wakes, schedule fires, alerts, in that order, each its own section. Its last message is each Call's and each
   *  fire's result (and each caller's reply); alerts and wakes are answered to no one */
  private async mergeTurn(j: Job): Promise<void> {
    await this.pullLow(j)
    if (this.cfg.priority) this.collapseQueuedAlerts()
    const more = this.state.jobs.filter(x => x !== j && !x.merged?.length && x.key === j.key && x.state === 'queued'
      && !!j.caller && x.caller === j.caller && !x.attachments.length && !j.attachments.length && this.turnKind(x))
    if (!more.length) return
    const kinds = ['call', 'wake', 'schedule', 'alert'] as const
    const all = [j, ...more]
    const sorted = kinds.flatMap(k => all.filter(x => this.turnKind(x) === k))
    const strip = (t: string) => t.endsWith(WAKE_FOOTER) ? t.slice(0, -WAKE_FOOTER.length).trimEnd() : t
    const section = (x: Job): string => {
      const k = this.turnKind(x)
      if (k === 'wake') return strip(x.text)
      const label = k === 'schedule' ? `排程${x.schedule ? ` ${x.schedule}` : ''}` : k === 'alert' ? '警報' : (x.caller ?? '?')
      return `── ${label}（${x.call_id ? `Call ${x.call_id}，` : ''}${x.received_at.slice(11, 16)}Z）──\n${x.text}`
    }
    const has = (k: string) => sorted.some(x => this.turnKind(x) === k)
    const callers = [...new Set(sorted.filter(x => this.turnKind(x) === 'call').map(x => x.caller))]
    const foot = has('call') || has('schedule')
      ? `這一跑的最後一段話，會當成上面每一${has('call') ? '通呼叫' : ''}${has('call') && has('schedule') ? '和每一' : ''}${has('schedule') ? '次排程' : ''}的結果${callers.length ? `，也回給 ${callers.join('、')}` : ''}，所以要逐一回應。`
        + `${has('alert') ? '警報不用回，照它指的地方處理。' : ''}${has('wake') ? '背景工作的通知沒有人在等回覆。' : ''}`
      : `${has('alert') ? '警報不用回，照它指的地方處理。' : ''}${WAKE_FOOTER}`
    j.own_text ??= j.text
    j.text = [`〔這一跑一起處理 ${sorted.length} 件：呼叫、背景工作、排程、警報照這個順序〕`, ...sorted.map(section), foot].join('\n\n')
    j.merged = [...(j.merged ?? []), ...more.map(x => x.id)]
    for (const x of more) { x.state = 'skipped'; x.why = `併入 ${j.id}`; x.merged_into = j.id; x.started_at = this.iso(); this.changed(x) }
    this.log('info', `${j.id}: ${more.length} queued job(s) of this session join this run: ${more.map(x => `${x.id} (${this.turnKind(x)}${x.call_id ? ` Call ${x.call_id}` : ''})`).join(', ')}`)
  }
  private participants(j: Job): Job[] {
    const rows = [j]
    for (const id of j.merged ?? []) {
      const x = this.state.jobs.find(row => row.id === id)
      if (!x || x.merged_into !== j.id || x.merged?.length) return []
      rows.push(x)
    }
    return rows
  }

  private async authorized(rows: Array<Pick<Job, 'item_id' | 'call_id' | 'wake'>>, result?: { text: string; applied: boolean }): Promise<boolean> {
    return !!(await this.leaseGuard(rows, result))?.()
  }
  private async leaseGuard(rows: Array<Pick<Job, 'item_id' | 'call_id' | 'wake'>>, result?: { text: string; applied: boolean }): Promise<((() => boolean) & {deadline:number}) | null> {
    const mode = this.take
    if (!rows.length || this.stopped || (mode && !mode.canReceive && !this.legacyOn)) return null
    const listed = !!mode?.canReceive
    const check = await deliveryMode(mode?.req ?? ((m,p,b,t) => this.onsen.req(m,p,b,t)),
      mode?.path ?? '/v1/members/' + encodeURIComponent(this.cfg.agent) + '/items',
      mode?.connector ?? (this.cfg.host + '/' + this.cfg.agent).slice(0,80))
    if (listed && !check.take) { mode!.unconfirmed(check.response); return null }
    if (!listed) {
      const json = check.response?.json
      if (check.status !== 409 || (json?.error?.code ?? json?.detail?.code) !== 'not_take_member') {
        if (mode) mode.unconfirmed(check.response)
        return null
      }
    }
    const guards = await Promise.all(rows.map(async x => {
      if (x.call_id) {
        const c = await this.callRecord(x.call_id)
        if (!c || !['queued', 'accepted', 'running'].includes(c.state) ||
          (c.recipient && c.recipient !== this.cfg.agent)) return null
        // A prior connector may have published a forward after this job
        // entered our journal. Recheck even on recovery and at the gate.
        if ('id' in x && !x.wake) {
          if (Object.values(this.state.forwards ?? {}).some(i => i.call_id === x.call_id)) return null
          const source = c.events?.find((e:any)=>e.state === 'queued' && e.message_id)
          const item = x.item_id ?? /^cm([0-9]+)$/.exec(source?.message_id ?? '')?.[1]
          if (item) {
            try { if (await this.forwardMarker(item,x.call_id)) return null } catch { return null }
          }
        }
        // Only reconciliation of a persisted /send receipt may recognize
        // our own result after a lost PUT acknowledgement.
        if (c.result) {
          if ('id' in x && (x as Job).state === 'starting' && c.result.outcome === 'input_required') {
            const job = x as Job
            job.review = { reported:true }
            for (const part of rows) if ('id' in part)
              this.hold(part as Job, '先前的 connector 已要求人工核對這件工作，請勿自動重送。')
            this.changed(job)
            return null
          }
          if (!result || c.result.body?.format !== 'markdown' || c.result.body.text !== result.text) return null
          result.applied = true
        }
      }
      if (x.item_id) return listed ? this.items.verifyLease(x.item_id, mode!, events => {
        const rec = this.items.rec(x.item_id!)!
        const job = 'id' in x ? x as Job : undefined
        const started = events.filter(e => e.kind === 'in_session')
        // The gate may only consume the marker acknowledged for this journal.
        // A lease transfer never grants permission to repeat an earlier run.
        if (events.some(e => e.kind === 'stuck') || started.some(e => e.claim_id !== rec.claim || !rec.marker || e.note !== rec.marker)) {
          if (job && job.state === 'starting') {
            for (const part of rows) if ('id' in part) this.hold(part as Job,'先前的 connector 已接手這件工作，請核對進度，勿自動重送。')
            this.changed(job)
          }
          return false
        }
        return !job?.pid || started.length > 0
      }) : null
      if (listed && x.call_id && !x.wake) return null
      return Object.assign(() => true, {deadline:Infinity})
    }))
    const deadline = Math.min(...guards.map(g => g?.deadline ?? 0))
    return Object.assign(() => !this.stopped && (listed ? !!mode?.canReceive : !mode || (this.legacyOn && !mode.canReceive))
      && guards.every(test => test?.()), {deadline})
  }

  private deferLaunch(j: Job): void {
    if (this.stopped || j.state === 'held') return
    j.state = 'queued'
    this.deferred.add(j.id)
    this.closeSpanIfIdle('interrupted')
    this.changed(j)
    this.later(this.cfg.retryMs, () => { this.deferred.delete(j.id); this.pump() })
  }

  /** accept → folder and attachments → running → codex */
  private async begin(j: Job): Promise<void> {
    j.state = 'starting'
    if (!j.merged?.length && j.source === 'person') this.mergeQueued(j)
    if (!j.merged?.length && this.cfg.mergeCalls && this.turnKind(j)) await this.mergeTurn(j)
    if (this.state.wall_forwarded?.length) {
      const w = this.state.wall_forwarded
      j.own_text ??= j.text
      j.text = [`〔你的 ${this.name} 用量到上限那段時間（到 ${w[0]!.until}），runner 把 ${w.length} 件轉給 ${w[0]!.to} 處理〕`,
        ...w.map(f => `- ${f.at.slice(0, 16).replace('T', ' ')}Z ${f.from} 的${f.kind === 'alert' ? '警報' : '呼叫'}${f.call_id ? ` Call ${f.call_id}` : ''}：${f.line}`), '', j.text].join('\n')
      j.wall_list = w.length
    }
    else if (j.wake && !j.merged?.length) this.mergeWakes(j)
    const participants = this.participants(j)
    if (!participants.length) {
      this.hold(j, '合併工作紀錄不完整，請核對所有參與工作的領取權。')
      this.changed(j)
      return
    }
    if (!await this.authorized(participants)) return this.deferLaunch(j)
    // WO-212: the Item is in the session now (its Call reads running); the messages merged into this run with it
    for (const x of participants) if (x.item_id) this.items.report(x.item_id, 'in_session', { session_id: 'main' })
    this.openSpan(j)
    this.state.last_activity_at = this.iso()
    this.changed(j)
    try {
      if (j.mail) {                                                 // WO-240: the mail is opened (read) before anything runs, never run unopened
        const o = await this.openMail(j)
        if (o === 'stopped') return                                 // still 'starting' on disk: verify before any new attempt
        if (o === 'gone') { j.state = 'skipped'; this.log('info', `${j.id}: ${j.why}: no run`); this.after(j); return }
      }
      const conv = await this.session(j)
      if (j.source === 'call') {
        const ok = await this.callState(j, 'accepted')
        if (ok === 'retry') return this.deferLaunch(j)
        if (ok === 'gone') { j.state = 'skipped'; j.why = 'the Call is over (cancelled, or done elsewhere) before it started'; this.log('info', `${j.id}: ${j.why}`); this.after(j); return }
      }
      if (!j.dir) {
        // A session owns history. Only this job can own files in this cwd.
        mkdirSync(conv.dir,{recursive:true,mode:0o700})
        j.workspace = crypto.randomUUID()
        j.dir = join(conv.dir, j.id + '-' + j.workspace)
        mkdirSync(j.dir,{mode:0o700})
        j.output_owner = this.ownerOf(j)
      }
      mkdirSync(join(j.dir, '.codex-runner'), { recursive: true, mode: 0o700 })
      // 2026-12-16 (Joey TG 9875): agy reads GEMINI.md in its working folder, not above it: the member's instructions at the root are linked
      // into every conversation folder (Codex reads AGENTS.md from its own home instead)
      if (this.cfg.engine === 'agy') {
        const rules = join(this.cfg.root, 'GEMINI.md'), here = join(j.dir, 'GEMINI.md')
        try { if (existsSync(rules) && !existsSync(here)) symlinkSync(relative(j.dir, rules), here) } catch (e) { this.log('warn', `${j.id}: GEMINI.md not linked into ${conv.dir}: ${e}`) }
      }
      if (!j.input_files) await this.fetchAttachments(j)
      const ask = devAsk(j.own_text ?? j.text)
      if (ask && !j.dev) this.prepareDev(j, ask)                              // the clone and its branch, before Codex starts (it never pushes)
      conv.runs++
      j.n = conv.runs
      j.resumed = conv.session_id
      j.started_at = this.iso()
      if (this.stopped) return                                      // stopping: still 'starting' on disk, verified on recovery
      const notReady = codexHomeReady(this.cfg)                     // Codex's own home missing: this item fails with the note, never runs elsewhere
      if (notReady) throw new Error(notReady)
      if (j.source === 'call') {
        if (await this.callState(j, 'running') !== 'ok') return this.deferLaunch(j)
      }
      else void this.facts(j, ['in_session', 'seen'])
      if (this.stopped) return
      if (this.walled() || this.state.login_check) return this.deferLaunch(j)
      this.spawnRun(j)
    } catch (e) {
      this.log('error', `${j.id}: could not start: ${e instanceof Error ? e.message : e}`)
      j.started_at ??= this.iso()
      j.ended_at = this.iso(); j.outcome = 'failed'; j.result_text = `${this.name} 這一件沒開始：codex-runner 準備時出錯（${e instanceof Error ? e.message : e}）。`
      j.state = 'finishing'
      this.changed(j)
      void this.report(j)
    }
  }
  /** WO-240: open the job's mail as its recipient (GET /mail/<id>, the endpoint a Claude member's mailbox_open uses: the sender sees it read,
   *  and the Item's completed is then taken) and make the run's prompt from it. The ticket: v1's refs (GET /v1/mail/<id>, side-effect free;
   *  its reply_policy too), else WO-<n> in the title, then in the body's first line. 'gone': not there, not ours, or withdrawn (no run).
   *  No answer or a 5xx: asked again after a pause, never run without the content; 'stopped' when the runner stops meanwhile */
  private async openMail(j: Job): Promise<'ok' | 'gone' | 'stopped'> {
    const m = j.mail!
    for (let k = 0; ; k++) {
      let r: Answer = null
      try { r = await this.onsen.req('GET', `/mail/${encodeURIComponent(m.id)}`) } catch (e) { this.stats.last_error = String(e) }
      const d = r?.status === 200 ? r.json : null
      if (d && d.id != null) {
        if (d.status === 'withdrawn') { j.why = `信 #${m.id} 寄件人撤回了`; return 'gone' }
        let ticket: string | null = null, replyPolicy: string | null = null, v1ok = false
        try {
          const v = await this.onsen.req('GET', `/v1/mail/${encodeURIComponent(m.id)}`)
          const data = v?.status === 200 ? v.json?.data : null
          if (data && typeof data === 'object') {
            v1ok = true
            const t = Array.isArray(data.refs) ? data.refs.find((x: any) => x?.kind === 'ticket' && x.value != null && String(x.value).trim()) : null
            if (t) ticket = String(t.value).trim().replace(/^WO-/i, '')
            if (typeof data.reply_policy === 'string') replyPolicy = data.reply_policy
          }
        } catch {}
        const body = String(d.body ?? '')
        // v1's ticket ref first; else (v1 not read, or no ref) WO-<n> in the title, then in the body's first line ([board][WO-n])
        ticket ??= /WO-(\d+)/i.exec(String(d.title ?? ''))?.[1] ?? /WO-(\d+)/i.exec(body.split('\n').find(l => l.trim()) ?? '')?.[1] ?? null
        Object.assign(m, { from: String(d.from ?? j.caller ?? ''), title: String(d.title ?? ''), ticket })
        j.text = mailPrompt({ id: m.id, from: m.from!, title: m.title!, ask: d.ask, body, deadline: d.deadline, reply_to_id: d.reply_to_id, no_reply: d.no_reply === true },
          { ticket, replyPolicy })
        this.log('info', `${j.id}: mail #${m.id} from ${m.from} opened (${d.status ?? '?'})${ticket ? `, ticket WO-${ticket}` : ''}${replyPolicy ? `, reply ${replyPolicy}` : v1ok ? '' : ', v1 not read'}`)
        this.changed(j)
        return 'ok'
      }
      if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {   // 404 / 403 (withdrawn, not ours): Onsen will say it again
        j.why = `信 #${m.id} 打不開（HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 160)}）`
        return 'gone'
      }
      const wait = Math.min(this.cfg.retryMs * 2 ** Math.min(k, 6), 60_000)
      this.log('warn', `${j.id}: mail #${m.id} not opened (${r ? `HTTP ${r.status}` : 'no answer'}); asked again in ${Math.round(wait / 100) / 10} s, nothing runs before`)
      await new Promise(res => setTimeout(res, wait))
      if (this.stopped) return 'stopped'
      if (this.walled() || this.state.login_check) { this.deferLaunch(j); return 'stopped' }
    }
  }
  /** WO-236 (Joey TG mnemosyne:288; a Claude member reads everything that came in during its turn at once): the person messages of this
   *  session still queued go into this run, in the order they came, each with its time and message number. One Codex run, one answer; each
   *  merged message keeps its own delivery facts (in_session / seen now, turn_end with this run's end) */
  private mergeQueued(j: Job): void {
    if (j.attachments.length) return
    const more: Job[] = []
    for (const x of this.state.jobs) {
      if (x === j || x.state !== 'queued' || x.source !== 'person' || x.key !== j.key) continue
      if (x.merged?.length || x.attachments.length) break
      more.push(x)
    }
    if (!more.length) return
    const part = (x: Job) => ({ id: x.id, mid: x.message_id ?? (x.answer_to ? `（呼叫 ${x.answer_to} 的回覆）` : ''), at: x.received_at, text: x.text, ...(x.context?.length ? { context: x.context } : {}) })
    j.parts = [part(j), ...more.map(part)]
    j.merged = more.map(x => x.id)
    for (const x of more) {
      x.state = 'skipped'; x.why = `併入 ${j.id}`; x.merged_into = j.id
      x.started_at = this.iso()
      void this.facts(x, ['in_session', 'seen'])
      this.changed(x)
    }
    this.log('info', `${j.id}: 併入 ${more.length} 則（${more.map(x => `${x.id} ${x.message_id ? `訊息 ${x.message_id}` : x.answer_to ? `呼叫 ${x.answer_to} 的回覆` : ''}`).join('、')}），一起跑一次`)
  }
  /** a #dev item (Chiron mesh 13257): the runner clones the repo into the item's folder (./repo, `git clone --reference` the local copy, so the
   *  local copy is only read) and checks out its branch (codex/call-<id> unless branch= names one; an existing branch on origin goes on from
   *  there). A new job gets a separate clone. A continuation keeps the current one. Throws with the reason when it cannot (the item then fails, saying so). */
  private prepareDev(j: Job, ask: { repo: string; branch: string | null }): void {
    const local = ask.repo.startsWith('/') ? ask.repo : this.cfg.devRepos[ask.repo]
    if (!local) throw new Error(`#dev repo=${ask.repo}：不認得這個名字（可用 ${Object.keys(this.cfg.devRepos).join('、')}，或本機 git repo 的絕對路徑）`)
    const git = (args: string[], cwd?: string): string => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
      if (r.status !== 0) throw new Error(`git ${args.slice(0, 2).join(' ')}：${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`)
      return (r.stdout ?? '').trim()
    }
    try { git(['rev-parse', '--git-dir'], local) } catch { throw new Error(`#dev repo=${ask.repo}：${local} 不是本機的 git repo`) }
    let origin = ''
    try { origin = git(['remote', 'get-url', 'origin'], local) } catch { origin = local }
    const clone = join(j.dir!, 'repo')
    const mark = join(j.dir!, '.codex-runner', 'dev-clone.json')
    const branch = ask.branch || `codex/${folderOf(j.call_id ? `call-${j.call_id}` : j.id)}`
    // a ./repo the runner did not make (Codex cloned one itself before #dev existed: Call 774) is moved aside, never reused: its origin and
    // base are unknown. Nothing in it is lost; the brief names where it went.
    let movedAside: string | null = null
    if (existsSync(clone) && !existsSync(mark)) {
      movedAside = join(j.dir!, `repo-before-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`)
      renameSync(clone, movedAside)
    }
    if (!existsSync(join(clone, '.git'))) {
      // --reference only from a full repo: git refuses a shallow one (Sonn #200705: the live crab-labs-plugins checkout is shallow)
      let shallow = false
      try { shallow = git(['rev-parse', '--is-shallow-repository'], local) === 'true' } catch {}
      git(['clone', '--quiet', ...(shallow || origin === local ? [] : ['--reference', local]), origin, clone])
      writeFileSync(mark, JSON.stringify({ origin, local, at: this.iso() }) + '\n', { mode: 0o600 })
    } else git(['fetch', '--quiet', 'origin'], clone)
    // the base: origin's own default branch (`ls-remote --symref`), not a symbolic ref a copied clone may carry
    let base = ''
    try { base = `origin/${/^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(git(['ls-remote', '--symref', 'origin', 'HEAD'], clone))?.[1] ?? ''}` } catch {}
    if (base === 'origin/') try { base = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], clone) } catch { base = 'origin/main' }
    if (movedAside) (j.notes ??= []).push(`這一件資料夾裡原本有一個不是 runner 開的 ./repo，已經移到 ${basename(movedAside)}，沒有刪`)
    const onOrigin = (() => { try { git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], clone); return true } catch { return false } })()
    const here = (() => { try { git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], clone); return true } catch { return false } })()
    if (here) git(['checkout', '--quiet', branch], clone)
    else git(['checkout', '--quiet', '-b', branch, onOrigin ? `origin/${branch}` : base], clone)
    j.dev = { repo: ask.repo, local, clone, branch, base: onOrigin ? `origin/${branch}` : base, origin }
    this.log('info', `${j.id}: #dev ${ask.repo}: clone ${clone} on ${branch} (from ${j.dev.base})`)
  }
  /** after a #dev run: push its branch to origin (that branch only, never main, never forced). The result says where it went or why not. */
  private pushDev(j: Job): void {
    const d = j.dev!
    const run = (args: string[]): { ok: boolean; out: string } => {
      const r = spawnSync('git', args, { cwd: d.clone, encoding: 'utf8', timeout: 180_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
      return { ok: r.status === 0, out: ((r.status === 0 ? r.stdout : r.stderr || r.error?.message) ?? '').trim() }
    }
    const log = run(['log', '--format=%h %s', `${d.base}..HEAD`])
    d.commits = log.ok && log.out ? log.out.split('\n').slice(0, 50) : []
    if (!d.commits.length) { d.push_error = '這個分支沒有新的 commit'; return }
    if (/^(main|master)$/.test(d.branch)) { d.push_error = `不推 ${d.branch}`; return }
    const p = run(['push', '--quiet', 'origin', `HEAD:refs/heads/${d.branch}`])
    const head = run(['rev-parse', '--short', 'HEAD']).out
    if (p.ok) d.pushed = `${d.branch} @ ${head}`
    else d.push_error = p.out.slice(0, 300) || 'git push 失敗'
    this.log(p.ok ? 'info' : 'warn', `${j.id}: #dev push ${d.branch}: ${p.ok ? `ok ${head}` : d.push_error}`)
  }
  /** the lines a #dev item's answer always carries (kept whole when the answer is cut) */
  private devLine(j: Job): string {
    const d = j.dev
    if (!d) return ''
    const where = d.pushed ? `推上去了：${d.origin} ${d.pushed}` : `沒有推：${d.push_error ?? '還沒跑完'}（clone 留著）`
    return `\n\n**開發任務**\n- clone：${d.clone}\n- 分支：${d.branch}（從 ${d.base} 開）\n- ${where}` +
      (d.commits?.length ? `\n- commit：${d.commits.length} 個（${cut(d.commits.slice(0, 5).join('；'), 400)}）` : '')
  }

  /** the job's session (state.sessions: t:<thread>, say:<chat>, conv:<conversation id>), made at its first item: the folder
   *  ~/onsen-codex/<Onsen conversation id>/<sub>, sub = the item's thread, or call-<id> for a session a Call with no thread started, or dm for a
   *  person's conversation (Joey's DM); the conversation id asked once (a person_message carries it) */
  private async session(j: Job): Promise<Sess> {
    let c = this.state.sessions[j.key]
    if (c) return c
    let cid: string | null = j.source === 'person' && j.conversation_id ? j.conversation_id : null
    if (!cid && !j.mail && !j.wake) try {                                      // a mail (WO-240) has no Onsen conversation: its folder is mail-<sender>/…
      const r = j.source !== 'call' ? (j.message_id ? await this.onsen.req('GET', `/v1/messages/${encodeURIComponent(j.message_id)}`) : null)
        : j.call_id ? await this.onsen.req('GET', `/v1/calls/${encodeURIComponent(j.call_id)}`)
          : await this.onsen.req('GET', `/v1/calls?caller=${encodeURIComponent(j.caller ?? '')}&recipient=${encodeURIComponent(this.cfg.agent)}&limit=1`)
      const v = r?.status !== 200 ? null : (r.json?.data?.conversation_id ?? (Array.isArray(r.json?.items) ? r.json.items[0]?.conversation_id : null))
      if (typeof v === 'string' && v || typeof v === 'number') cid = String(v)
    } catch {}
    const dm = j.source !== 'call'
    const top = folderOf(cid ?? (dm ? `dm-${j.chat}` : j.mail ? `mail-${j.caller}` : j.wake ? 'wake' : `call-${j.caller}`))
    const sub = dm ? 'dm' : j.thread_given || (j.thread && j.thread === this.cfg.homeThread) ? folderOf(j.thread!)
      : folderOf(j.call_id ? `call-${j.call_id}` : j.mail ? `mail-${j.mail.id}` : j.id)
    const dir = join(this.cfg.root, top, sub)
    c = this.state.sessions[j.key] = { dir, conversation_id: cid, session_id: null, runs: existsSync(dir) ? this.runsIn(dir) : 0,
      thread: j.thread ?? null, first_number: j.number ?? null }
    if (this.state.span && this.state.span.trigger?.kind === 'message' && this.state.span.trigger.conversation_id == null && cid) this.state.span.trigger.conversation_id = cid
    return c
  }
  private runsIn(dir: string): number {
    try { return Math.max(0, ...readdirSync(dir).map(n => Number(/^last-(\d+)\.txt$/.exec(n)?.[1] ?? 0))) } catch { return 0 }
  }
  private async fetchAttachments(j: Job): Promise<void> {
    j.images = []; j.notes = []; j.input_files = []
    const taken = new Set<string>()
    for (const [i, a] of j.attachments.entries()) {
      let name = safeName(a.name, `attachment-${j.id}-${i + 1}${extname(String(a.name ?? '')) || ''}`)
      if (!a.url) {                                             // a file only the client has (a Telegram photo Onsen keeps no copy of): named, not available
        j.notes.push(`附件 ${a.name ? name : `一個沒有檔名的 ${a.kind ?? '檔案'}`} 拿不到：沒有網址，Onsen 沒存那個檔${j.via && j.via !== 'web' ? `，只在 ${j.via} 上` : ''}`)
        continue
      }
      let dest = join(j.dir!, name)
      for (let k = 1; (existsSync(dest) || taken.has(dest)) && k < 100; k++) {
        const e = extname(name), b = name.slice(0, name.length - e.length)
        dest = join(j.dir!, `${b}-${k}${e}`)
      }
      taken.add(dest)
      j.input_files.push(basename(dest))
      let got: { ok: boolean; why?: string } = { ok: false }
      try { got = await this.onsen.download(a.url, dest) } catch (e) { got = { ok: false, why: String(e) } }
      if (!got.ok) { j.notes.push(`附件 ${name} 沒下載到（${got.why}）`); this.log('warn', `${j.id}: attachment ${name}: ${got.why}`); continue }
      if (isImage(a)) j.images.push(dest)
      else j.notes.push(`附件 ${basename(dest)} 已放在工作資料夾`)
    }
  }

  // ---------------------------------------------------------------- the run
  /** new: exec <options> --json -o <last> [-i …] -- <text>; resume: exec <options> resume <session> --json -o <last> [-i …] -- <text> (resume takes
   *  --json, -o and -i after its name; -s and -C only before it). `--` keeps the text from being read as one more image (-i takes several). */
  argv(j: Job): string[] {
    const out = ['--json', '-o', join(j.dir!, `last-${j.n}.txt`)]
    const imgs = (j.images ?? []).flatMap(p => ['-i', p])
    // a person's message may have no text (a photo with no caption); one with neither text nor attachments says its kind
    const head = j.text.trim() || (j.source === 'person' && !j.attachments.length ? `（一則沒有文字的 ${j.kind ?? 'text'} 訊息）` : '（只有附件）')
    const brief = j.dev ? [this.devBrief(j), ''] : []
    const body = j.parts && j.parts.length > 1
      ? [`（這段時間收到 ${j.parts.length} 則，照時間排；全部看完，回一則答案，每一則都要回應到）`,
        ...j.parts.flatMap(p => ['', `[${taipei(p.at)} 訊息 ${p.mid}]`, p.text.trim() || '（只有附件）', ...(p.context ?? [])])]
      : [head, ...(j.context?.length ? ['', ...j.context] : [])]
    const reminders = this.state.jobs.filter(x => x.key === j.key && x.state === 'held' && x.why === '撞到用量上限中斷' && !x.review?.acknowledged)
      .map(x => '這個對話裡有一件先前撞上限中斷、還沒處理的工作：' + this.heldSummary(x) + '。等主人決定是否重送，請勿自行接續。')
    const text = [...reminders,...brief,...body,...(j.notes?.length ? ['', ...j.notes.map(n => `（${n}）`)] : [])].join('\n')
    const spec = effectiveModel(this.cfg,j.dir,!!j.dev)
    if (this.cfg.engine === 'agy') return agyArgv(j.dir!, j.resumed ?? null, spec.model, spec.effort, text, j.images ?? [], this.cfg.sandbox === 'danger-full-access')
    const model = [...(spec.valid && spec.model ? ['-m', spec.model] : []),
      ...(spec.valid && spec.provider ? ['-c','model_provider='+JSON.stringify(spec.provider)] : []), ...(spec.valid && spec.effort ? ['-c','model_reasoning_effort='+JSON.stringify(spec.effort)] : []),
      ...(j.dev ? ['-c', 'sandbox_workspace_write.network_access=true'] : [])]   // #dev: 127.0.0.1 and the throwaway PG (it opens the internet too)
    return ['exec', '--skip-git-repo-check', '-s', this.cfg.sandbox, '-C', j.dir!, ...model, ...(j.resumed ? ['resume', j.resumed] : []), ...out, ...imgs, '--', text]
  }
  /** the fixed opening of every #dev item (Chiron mesh 13257) */
  devBrief(j: Job): string {
    const d = j.dev!
    const db = `codex_${folderOf(j.call_id ? `call_${j.call_id}` : j.id).replace(/-/g, '_')}`.toLowerCase()
    return [`開發任務（codex-runner 已經準備好：./repo 是 ${d.repo} 的 clone，分支 ${d.branch}，從 ${d.base} 開）。規矩：`,
      '- 只在 ./repo 裡改，小步 commit；不要 push、不要切到 main（做完 runner 會把這個分支推上去）。',
      '- 不開任何憑證檔：.env、*.credential、auth.json、.secrets、mesh-credential。',
      `- 網路只用在本機的測試：127.0.0.1${this.cfg.devBench ? '，和下一行的測試台' : ''}；要資料庫用拋棄式 PostgreSQL ${this.cfg.devPg}，用你自己的 db 名（例如 ${db}）。`,
      ...(this.cfg.devBench ? [`- 測試台（只有測試資料，正式程式接不到）：${this.cfg.devBench}。`
        + (this.cfg.devBenchTokens ? `身分的 token 在 ${this.cfg.devBenchTokens}/<名字>.token；只在程式裡讀，不印、不寫進檔案、commit 或回覆。` : '')
        + '只對測試台和 127.0.0.1 連線，不碰正式機（core.kbro.ai）。'] : []),
      '- 不對任何人或任何線上服務送東西。',
      '- 最後的回覆要有：commit 清單；在這個環境跑過的測試與數字；跑不了的（和原因）；要負責人定的問題。「跑過的」和「跑不了的」分開寫。'].join('\n')
  }
  /** the child's environment: the runner's, without its own settings (CODEX_RUNNER_*, ONSEN_*), with Codex's own home and HOME */
  childEnv(j?: Job): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(process.env)) if (!/^(CODEX_RUNNER_|ONSEN_)/.test(k)) env[k] = v
    if (this.cfg.engine === 'agy') { delete env.CODEX_HOME; env.HOME = this.cfg.runnerHome }
    else if (this.cfg.codexHome && this.cfg.childHome) { env.CODEX_HOME = this.cfg.codexHome; env.HOME = this.cfg.childHome }
    if (j) {                                                     // its own tmux (Chiron mesh 14825): see tmuxShim
      const label = tmuxLabel(this.cfg.agent, j.id), dir = this.tmuxDir(j)
      delete env.TMUX; delete env.TMUX_PANE
      env.TMUX_TMPDIR = dir
      env.TMPDIR = join(dir, 'tmp')
      env.CODEX_RUNNER_TMUX_LABEL = label
      if (this.cfg.wake) { env.CODEX_WAKE_DIR = this.wakeDir(); env.CODEX_WAKE_SESSION = j.key }   // codex-wake: where, and which session
      if (this.shimDir) env.PATH = `${this.shimDir}:${env.PATH || '/usr/bin:/bin'}`
    }
    return env
  }
  /** a job's own tmux folder: <tmuxRoot>/cx-<agent>-<job id> */
  tmuxDir(j: Job): string { return join(this.cfg.tmuxRoot, tmuxLabel(this.cfg.agent, j.id)) }
  /** <stateDir>/bin/tmux: the shim (tmuxShim) over the real tmux; written at every start */
  private installTmuxShim(): void {
    if (!this.cfg.tmuxBin) { this.log('warn', 'no tmux found (CODEX_RUNNER_TMUX, ' + TMUX_CANDIDATES.join(', ') + '): no tmux shim; jobs still get their own TMUX_TMPDIR'); return }
    try {
      const bin = join(this.cfg.stateDir, 'bin'), f = join(bin, 'tmux'), tmp = f + '.tmp'
      mkdirSync(bin, { recursive: true, mode: 0o700 })
      writeFileSync(tmp, tmuxShim(this.cfg.tmuxBin), { mode: 0o755 }); renameSync(tmp, f)
      this.shimDir = bin
      this.log('info', `every job's tmux: TMUX_TMPDIR ${this.cfg.tmuxRoot}/cx-${this.cfg.agent}-<job>, shim ${f} → ${this.cfg.tmuxBin} (-L when no -S/-L)`)
    } catch (e) { this.log('error', `tmux shim not written (${e}): jobs still get their own TMUX_TMPDIR`) }
  }
  /** the job ended: every tmux server under its own folder is killed by its socket's absolute path, then the folder goes */
  tmuxCleanup(j: Job): void {
    const dir = this.tmuxDir(j)
    if (!existsSync(dir)) return
    const killed: string[] = []
    const label = tmuxLabel(this.cfg.agent, j.id)
    // where tmux puts the job's label when it refuses the job's TMUX_TMPDIR (the 11-29 case): /tmp/tmux-<uid>/<label>, never the default socket
    const fallback = label.startsWith('cx-') ? join('/tmp', `tmux-${process.getuid?.() ?? 0}`, label) : ''
    let fallbackIsSocket = false
    try { fallbackIsSocket = !!fallback && lstatSync(fallback).isSocket() } catch {}
    const socks = [...socketsUnder(dir).filter(s => s.startsWith(dir + '/')), ...(fallbackIsSocket ? [fallback] : [])]   // only this job's
    if (this.cfg.tmuxBin) for (const sock of socks) {
      const r = spawnSync(this.cfg.tmuxBin, ['-S', sock, 'kill-server'], { timeout: 5_000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } })
      if (r.status === 0) killed.push(sock.startsWith(dir + '/') ? sock.slice(dir.length + 1) : sock)
    }
    if (fallbackIsSocket) try { rmSync(fallback, { force: true }) } catch {}
    try { rmSync(dir, { recursive: true, force: true }) } catch (e) { this.log('warn', `${j.id}: its tmux folder ${dir} not removed: ${e}`) }
    if (killed.length) this.log('info', `${j.id}: its tmux server(s) ended: ${killed.join(', ')}`)
  }
  private spawnRun(j: Job): void {
    const meta = join(j.dir!, '.codex-runner')
    mkdirSync(join(this.tmuxDir(j), 'tmp'), { recursive: true, mode: 0o700 })
    const attempt = j.attempt = crypto.randomUUID()
    j.cli_lock = join(meta, attempt + '.lock')
    j.pid = null
    j.group = j.process_start = undefined
    j.generation = this.state.generation ?? 0
    j.run_auth = loginIdentity(this.cfg)
    const model = effectiveModel(this.cfg,j.dir,!!j.dev)
    if (!model.valid) {
      this.hold(j,'無法確認工作與試探的模型設定，請核對專案的供應商與 profile。')
      this.changed(j)
      this.pump()
      return
    }
    j.run_model = model.id
    j.run_config = model.revision
    if (!this.save()) return
    const child = spawn('python3', ['-I', '-B', join(import.meta.dir, 'runner-gate.py'), attempt],
      { cwd: j.dir!, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...this.childEnv(j),
        RUNNER_JOBS_LOCK: join(this.cfg.codexHome ?? this.cfg.stateDir, '.jobs.lock'), RUNNER_ATTEMPT_LOCK: j.cli_lock } })
    this.procs.set(j.id, child)
    let diagnostic = ''
    child.stderr.on('data', data => { if (diagnostic.length < 8192) diagnostic += data.toString().slice(0, 8192) })
    const abort = () => {
      child.stdin.destroy()
      if (this.procs.get(j.id) === child && j.state !== 'running') this.procs.delete(j.id)
      if (this.stopped || j.state !== 'starting' || j.attempt !== attempt) return
      this.hold(j, '無法驗證啟動程序，請先查證此次嘗試。')
      this.changed(j)
    }
    child.on('error', abort)
    child.stdin.on('error', abort)
    child.on('exit', (code, signal) => {
      if (j.attempt !== attempt || this.stopped) return
      if (j.state === 'starting') { abort(); return }
      if (j.state !== 'running') return
      this.exited(j, code, signal, diagnostic)
    })
    const timer = setTimeout(abort, 10_000)
    child.once('exit', () => clearTimeout(timer))
    let ready = ''
    child.stdout.on('data', data => {
      ready += data.toString()
      if (!ready.includes('\n')) return
      child.stdout.removeAllListeners('data')
      child.stdout.on('data', msg => {
        const m = /^reaped (\d+)\s*$/.exec(msg.toString())
        if (m) this.log('info', `${j.id}: process outlived it: SIGTERM ${m[1]}`)
      })
      clearTimeout(timer)
      let msg: any
      try { msg = JSON.parse(ready) } catch { abort(); return }
      const pid = child.pid
      if (!pid || msg.pid !== pid || msg.group !== pid || msg.attempt !== attempt) return abort()
      const birth = processStart(pid, attempt)
      if (!birth) return abort()
      j.pid = j.group = pid
      j.process_start = birth
      if (!this.save()) return abort()
      this.log('info', `${j.id}: ${this.cfg.engine} waiting for authorization (run ${j.n}, pid ${pid})`)
      void this.leaseGuard(this.participants(j)).then(valid => {
        if (this.stopped || j.attempt !== attempt || j.state !== 'starting') return abort()
        if (!valid?.() || !ownsProcess(j) || j.run_auth !== loginIdentity(this.cfg) || j.run_config !== effectiveModel(this.cfg,j.dir,!!j.dev).revision) {
          this.procs.delete(j.id)
          j.pid = null
          this.deferLaunch(j)
          child.stdin.destroy()
          return
        }
        j.state = 'running'
        this.changed(j)
        if (this.stopped) return abort()
        // The journal fsync may have used up a short lease.
        if (!valid() || !ownsProcess(j) || (this.profileStamp !== undefined && this.profileStamp !== this.machineStamp()) ||
            this.walled() || this.state.login_check || this.state.observed_login !== j.run_auth) {
          this.procs.delete(j.id)
          j.pid = null
          this.deferLaunch(j)
          child.stdin.destroy()
          return
        }
        const argv = [this.cfg.engine === 'agy' ? this.cfg.agyBin : this.cfg.codexBin, ...this.argv(j)]
        const ttl = Math.min(30_000, valid.deadline - performance.now())
        child.stdin.end(JSON.stringify({ attempt, deadline:msg.clock + ttl / 1000,
          limit:this.limit(j)/1000, grace:this.cfg.killGraceMs/1000, output: join(meta, `run-${j.n}.jsonl`), argv }) + '\n')
        this.stats.runs++
        this.armTimeout(j)
        if (this.cfg.progress && j.source === 'person' && j.conversation_id) this.watchProgress(j, j.n)
      }).catch(abort)
    })
  }
  private progressInFlight = new Map<string, Promise<void>>()
  private progressNotes(file: string): string[] {
    if (this.cfg.engine === 'agy') return readAgyEvents(file).notes
    const notes: string[] = []
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch {}
    for (const line of text.split('\n')) {
      if (!line.trim().startsWith('{')) continue
      let e: any
      try { e = JSON.parse(line) } catch { continue }
      if (e?.type === 'item.completed' && e.item?.type === 'agent_message' && e.item?.phase === 'commentary' && typeof e.item.text === 'string' && e.item.text.trim())
        notes.push(e.item.text.trim())
    }
    return notes
  }
  private async sendProgress(j: Job, n: number | undefined, finishing = false): Promise<void> {
    const notes = this.progressNotes(join(j.dir!, '.codex-runner', `run-${n}.jsonl`))
    for (let k = j.progress_sent ?? 0; k < notes.length; k++) {
      if (this.stopped || j.state !== (finishing ? 'finishing' : 'running') || j.n !== n) return
      const r = await this.postOut(j, { conversation_id: j.conversation_id, idem_key: `codex:prog:${this.cfg.agent}:${j.id}:${n}:${k}`, sent_at: this.iso(),
        body: cut(notes[k]!, SAY_MAX), sender: 'main', turn_id: `codex-${j.id}` })
      if (r?.status !== 200) { this.log('warn', `${j.id}: progress note ${k} did not go out: ${r ? `HTTP ${r.status}` : 'no answer'}`); break }
      j.progress_sent = k + 1
      this.changed(j)
    }
  }
  /** WO-235: send each model note once per job, run and index. */
  private watchProgress(j: Job, n: number | undefined, everyMs = this.cfg.progressEveryMs ?? 8_000): void {
    const tick = (): void => {
      if (j.state !== 'running' || j.n !== n) return
      const pass = this.sendProgress(j, n)
      this.progressInFlight.set(j.id, pass)
      void pass.then(() => {
        if (this.progressInFlight.get(j.id) === pass) this.progressInFlight.delete(j.id)
        if (j.state === 'running' && j.n === n) this.later(everyMs, tick)
      })
    }
    this.later(everyMs, tick)
  }
  private limit(j: Job): number { return j.dev ? this.cfg.devTimeoutMs : this.cfg.timeoutMs }
  private armTimeout(j: Job): void {
    const run = j.n
    const left = Date.parse(j.started_at!) + this.limit(j) - this.now()
    this.later(left, () => {
      if (j.state !== 'running' || j.n !== run || !j.pid) return
      j.timed_out = true
      this.log('warn', `${j.id}: ${Math.round(this.limit(j) / 1000)} s without finishing: SIGTERM to its process group, SIGKILL in ${this.cfg.killGraceMs / 1000} s`)
      this.save()
      const identity = { ...j }
      signalAttempt(identity, 'SIGTERM')
      this.later(this.cfg.killGraceMs, () => {
        if (signalAttempt(identity, 'SIGKILL') && identity.attempt) this.forcedTimeouts.set(j, identity.attempt)
      })
      // an adopted run has no exit event: the poll sees it go
    })
  }
  /** the process ended (its exit event, or the poll of an adopted one): what it left decides */
  private exited(j: Job, code: number | null, signal: string | null, startup = ''): void {
    if (j.state !== 'running' || this.stopped) return              // stopped: the next start follows it (restart)
    if (j.cli_lock) {
      let fd: number | null = null
      try { fd = exclusive(j.cli_lock) } catch {}
      if (fd === null) {
        this.later(this.cfg.adoptPollMs, () => this.exited(j, code, signal, startup))
        return
      }
      closeSync(fd)
      // A dead supervisor and an empty process group do not imply success.
      // Only the wait() record, tied to this attempt, certifies the exit.
      try {
        const exit = JSON.parse(readFileSync(j.cli_lock + '.exit', 'utf8'))
        if (exit.attempt !== j.attempt || !Number.isInteger(exit.status)) throw Error()
        code = exit.status < 0 ? 128 - exit.status : exit.status
        if (!signal && exit.status < 0) signal = 'SIG' + -exit.status
      } catch {
        // A runner-issued hard timeout kills the gate too. A recorded
        // provider refusal still takes precedence over that timeout.
        const file = join(j.dir!, '.codex-runner', `run-${j.n}.jsonl`)
        const ev = this.cfg.engine === 'agy' ? readAgyEvents(file) : readEvents(file)
        const refusal = !ev.completed && usageWall(ev.error, this.now())
        // The timeout can elapse while waiting for a lost gate's watchdog.
        // Signal provenance belongs to this attempt, not the wall clock.
        const forced = j.timed_out && j.attempt && this.forcedTimeouts.get(j) === j.attempt
        if (!forced && !refusal) {
          this.procs.delete(j.id)
          this.hold(j, 'CLI 已釋放鎖，但缺少可信的退出紀錄，請核對。')
          this.changed(j)
          this.pump()
          return
        }
      }
    }
    this.procs.delete(j.id)
    j.exit = code; j.signal = signal; j.ended_at = this.iso()
    const meta = join(j.dir!, '.codex-runner')
    const file = join(meta, `run-${j.n}.jsonl`)
    const agy = this.cfg.engine === 'agy' ? readAgyEvents(file) : null
    const ev = agy ?? readEvents(file)
    const conv = this.state.sessions[j.key]
    if (ev.session && conv && !conv.session_id) conv.session_id = ev.session
    const lastFile = join(j.dir!, `last-${j.n}.txt`)
    let last = agy?.answer ?? ''
    if (!agy) { try { last = readFileSync(lastFile, 'utf8').trim() } catch {} }
    else if (agy.completed && !j.timed_out && (code === 0 || (code === null && !signal))) {
      // agy has no -o. Recreate it for long answers, delivery alerts and restart.
      try {
        const tmp = join(meta, `last-${crypto.randomUUID()}.tmp`)
        writeFileSync(tmp, last, { mode: 0o600, flag: 'wx' })
        renameSync(tmp, lastFile)
      } catch (e) { j.why = `無法儲存 agy 最後答案（${e}）` }
    }
    let wall = !ev.completed ? usageWall(ev.error, this.now()) : null
    if (!wall && !ev.ambiguous && !ev.started && !ev.completed && !ev.session && !signal && code !== 0 && !j.timed_out)
      wall = startupWall(startup, this.now())
    // #dev (Chiron mesh 13257): the first time its limit stops it, it goes on once in the same session instead of failing
    if (!wall && j.timed_out && j.dev && !j.dev.continued && !j.why && conv) {
      j.dev.continued = true
      j.first_started_at ??= j.started_at
      j.timed_out = false
      conv.runs++
      j.n = conv.runs
      j.resumed = ev.session ?? conv.session_id
      j.text = `時間到了（${dur(this.limit(j))}），你被停下來了。請在同一個分支接著把剩下的做完，做完照原本的格式回覆（commit 清單、跑過的、跑不了的、要負責人定的）。`
      j.started_at = this.iso()
      this.log('info', `${j.id}: #dev stopped at its limit: going on once in the same session (run ${j.n})`)
      j.state = 'starting'
      this.changed(j)
      void this.authorized(this.participants(j)).then(ok => {
        if (ok) this.spawnRun(j)
        else { this.hold(j, '無法確認接續工作的租約，請核對。'); this.changed(j) }
      })
      return
    }
    this.tmuxCleanup(j)                                             // after the one #dev continuation above: the job is over now
    const loginFailed = ev.invalidLogin || (!ev.started && !ev.completed && code !== 0 && invalidLoginMessage(startup))
    const repeated = loginFailed && j.run_auth && this.state.repaired_login === j.run_auth
    if (loginFailed && j.run_auth === loginIdentity(this.cfg)) this.invalidLogin(j.id)
    if (wall) return this.hitWall(j, wall, providerReset(ev.error, this.now()) !== null)
    if (loginFailed || (j.resumed && ev.session && ev.session !== j.resumed)
        || (ev.effects === 'used' && !ev.terminal && !j.timed_out)) {
      this.hold(j, repeated ? '重取後登入仍失效，請核對工作進度。' : loginFailed ? '登入中斷，請核對先前的操作。' : '無法確認原本的對話或執行結果，請核對。')
      this.changed(j)
      this.pump()
      return
    }
    const adopted = code === null && signal === null && !j.why
    const incomplete = (!ev.completed && !ev.failed) || (ev.completed && !last) || (agy && ev.error === 'missing agy result')
    if (!j.timed_out && !signal && !j.why && (ev.ambiguous || (incomplete && (adopted || code === 0 || code === 125))
        || (ev.completed && !adopted && code !== 0))) {
      this.hold(j, '執行結果不完整或互相矛盾，請核對工作進度。')
      this.changed(j)
      this.pump()
      return
    }
    const noLast = !last
    const ok = ev.completed && !ev.failed && !j.timed_out && !j.why && !noLast && (!agy || agy.completed) && (adopted ? ev.completed && !!last : code === 0)
    // A verified work turn can replenish the account switch budget. It never clears a wall.
    const fresh = j.run_auth === loginIdentity(this.cfg) && j.run_model === modelIdentity(this.cfg,j.dir)
    if (ok && fresh && !ev.uncertain && (agy || last === ev.answer) && j.generation === (this.state.generation ?? 0)) {
      delete this.state.repaired_login
      this.state.verified_at = this.now() / 1000
      this.state.verified_model = j.run_model ?? undefined
      this.state.verified_account = j.run_auth
    }
    if (ok) {
      if (j.wall_list) this.state.wall_forwarded = j.wall_list === true ? [] : this.state.wall_forwarded?.slice(j.wall_list)
      j.outcome = 'completed'
      j.result_text = last || '（Codex 沒有留下最後一則訊息）'
      const made = this.ownedFiles(j)
      const big: string[] = [], over: string[] = []
      const files: string[] = []
      for (const rel of made.slice().reverse()) {            // the newest first when more than the limit were made
        let size = 0
        try { size = statSync(join(j.dir!, rel)).size } catch { continue }
        if (size > this.cfg.maxFileBytes) big.push(rel)
        else if (files.length < this.cfg.maxFiles) files.push(rel)
        else over.push(rel)
      }
      if (j.result_text.length > RESULT_ATTACH_AT) {           // the full answer goes along as a file: it takes one of the slots
        if (files.length >= this.cfg.maxFiles) over.push(files.pop()!)
        files.unshift(`last-${j.n}.txt`)
      }
      j.files = files.reverse()
      j.skipped_files = [...big.map(r => `${r}（超過 ${size(this.cfg.maxFileBytes)}，沒有附上）`), ...over.map(r => `${r}（超過 ${this.cfg.maxFiles} 個，沒有附上）`)]
    } else {
      j.outcome = 'failed'
      const why = j.why ?? (j.timed_out ? `超過 ${dur(this.limit(j))}沒結束，已停止`
        : adopted ? `codex-runner 重新啟動時，這一件的 ${this.cfg.engine} 程序已經不在，事件裡也沒有完成的紀錄`
          : signal ? `${this.cfg.engine} 被 ${signal} 結束` : code === 0 && noLast ? `${this.cfg.engine} 結束了，但沒有留下最後一則訊息` : `${this.cfg.engine} 結束碼 ${code}`)
      // Provider messages and stderr can contain credentials and local paths.
      const sofar = j.source === 'person' ? (agy?.last ?? lastAgentText(file)) : ''
      j.result_text = `${this.name} 這一件沒做完：${why}。` + (sofar ? '\n做到的最後一段：\n' + cut(sofar, 4000) : '')
      j.files = []; j.skipped_files = []
    }
    j.state = 'finishing'
    if (!this.save()) return
    queueMicrotask(() => this.pump())
    if (j.dev) this.pushDev(j)                                   // whatever it committed goes up, also when the run failed
    this.log('info', `${j.id}: ${this.cfg.engine} ended (${code !== null ? `exit ${code}` : signal ?? 'gone'}${j.timed_out ? ', timed out' : ''}): ${j.outcome}${j.files?.length ? `, ${j.files.length} file(s)` : ''}`)
    this.changed(j)
    void this.report(j)
  }

  // ---------------------------------------------------------------- finish: the reports (each step once, again until it lands)
  // The recipient can opt out of automatic attachments, including on retries.
  private textOnly(conv?: string): boolean {
    return !!conv && /^[A-Za-z0-9_-]{1,64}$/.test(conv) && existsSync(join(this.cfg.stateDir, 'text-only.' + conv))
  }
  private async report(j: Job): Promise<void> {
    if (this.reporting.has(j.id) || this.stopped) return
    this.reporting.add(j.id)
    j.steps ??= {}; j.uploads ??= {}
    let retry = false
    try {
      // Agy can disambiguate a note only after the next step. Drain the last
      // batch before the answer, including on recovery or a sub-poll-length turn.
      if (this.cfg.engine === 'agy' && this.cfg.progress && j.source === 'person' && j.conversation_id && j.n && !j.steps.progress) {
        await this.progressInFlight.get(j.id)
        if (j.outcome === 'completed') await this.sendProgress(j, j.n, true)
        j.steps.progress = true
      }
      // the files
      const ids: string[] = []
      const noUploads = (j.source === 'person' && this.textOnly(j.conversation_id)) || !!j.mail || (!!j.wake && !j.merged?.length)   // WO-240: a mail's reply carries no files; a wake alone answers no one
      for (const rel of noUploads ? [] : (j.files ?? [])) {
        if (j.output_owner && (j.output_owner !== this.ownerOf(j) ||
            !this.validOutput(j,rel))) {
          this.hold(j,'附件來源或收件者已變動，請核對。')
          this.changed(j)
          return
        }
        if (!j.uploads[rel]) {
          const name = rel === `last-${j.n}.txt` ? `${this.cfg.engine}-answer-${j.n}.md` : basename(rel)
          let r: Answer = null
          try { r = await this.onsen.upload(join(j.dir!, rel), name, rel === `last-${j.n}.txt` ? 'text/markdown' : mimeOf(rel), `codex-runner:${j.id}:${rel}`) } catch (e) { r = null; this.stats.last_error = String(e) }
          if (r && (r.status === 200 || r.status === 201) && r.json?.data?.id) j.uploads[rel] = String(r.json.data.id)
          else if (r && [400, 403, 404, 409, 413].includes(r.status)) { j.uploads[rel] = '-'; (j.skipped_files ??= []).push(`${rel}（Onsen 不收：HTTP ${r.status}）`); this.log('warn', `${j.id}: ${rel} not uploaded: HTTP ${r.status} ${JSON.stringify(r.json?.error ?? r.json?.detail ?? '').slice(0, 200)}`) }
          else { retry = true; continue }
          this.save()
        }
        if (j.uploads[rel] && j.uploads[rel] !== '-') ids.push(j.uploads[rel]!)
      }
      if (retry) return
      const fileLines = (j.files ?? []).filter(r => j.uploads![r] && j.uploads![r] !== '-')
      if (j.source === 'call') {
        if (await this.callSteps(j, ids, fileLines)) return void (retry = true)
        for (const id of j.merged ?? []) {                          // MERGE_CALLS: each Call this run answered
          const x = this.state.jobs.find(y => y.id === id)
          if (!x || x.state === 'done' || x.state === 'failed') continue
          Object.assign(x, { outcome:j.outcome, result_text:j.result_text, files:[], uploads:{}, ended_at:j.ended_at })
          x.steps ??= {}
          if (await this.callSteps(x, [], [])) return void (retry = true)
          x.state = j.outcome === 'completed' ? 'done' : 'failed'
          this.itemDone(x)
          this.changed(x)
        }
      } else {
        if (!j.steps.facts_before) { if (!(await this.facts(j, ['delivered', 'in_session', 'seen']))) return void (retry = true); j.steps.facts_before = true }
        if (!j.steps.answer) {
          const r = await this.answer(j, ids)
          if (r === 'retry') return void (retry = true)
          j.steps.answer = true; this.save()
        }
        if (!j.steps.facts_end) { if (!(await this.facts(j, ['turn_end']))) return void (retry = true); j.steps.facts_end = true }
        for (const id of j.merged ?? []) {                          // WO-236: each merged message's turn ends with this run
          const x = this.state.jobs.find(y => y.id === id)
          if (!x) continue
          if (!x.ended_at) {
            x.ended_at = j.ended_at; x.outcome = j.outcome
            if (!(await this.facts(x, ['turn_end']))) { x.ended_at = undefined; return void (retry = true) }
            this.changed(x)
          }
          if (x.item_id) { x.answer_mid ??= j.answer_mid; this.itemDone(x) }   // WO-212: answered by this run, each its own report
        }
      }
      j.state = j.outcome === 'completed' ? 'done' : 'failed'
      if (j.outcome === 'completed') this.stats.completed++; else this.stats.failed++
      this.after(j)
    } finally {
      this.reporting.delete(j.id)
      if (retry) { this.stats.reports_retried++; this.save(); this.later(this.cfg.retryMs, () => void this.report(j)) }
    }
  }
  /** the end of one Call's work (its own run, or a run it was merged into): its result, its reply, the person it answers for, the person a
   *  schedule reports to, its mail; each step once (j.steps). true: something did not land yet (asked again later) */
  private async callSteps(j: Job, ids: string[], fileLines: string[]): Promise<boolean> {
    j.steps ??= {}
    if (!j.steps.state && j.call_id) {
      const st = j.outcome === 'completed' ? 'completed' : 'failed'
      const body = this.resultBody(j, RESULT_MAX)
      let r = await this.put(j, st, { body: { format: 'markdown', text: body }, ...(ids.length ? { attachment_file_ids: ids } : {}) })
      if (r === 'invalid' && ids.length) {                // its files refused (swept after a long outage): the words still land
        r = await this.put(j, st, { body: { format: 'markdown', text: cut(`${this.resultBody(j, RESULT_MAX - 120)}\n\n（${ids.length} 個檔案沒能附上；在 Mac mini 的 ${j.dir}）`, RESULT_MAX) } })
      }
      if (r === 'invalid') {                              // still refused: a short body, so the Call ends; the full answer goes in the reply
        r = await this.put(j, st, { body: { format: 'markdown', text: this.resultBody(j, 1500) } })
      }
      if (r === 'retry') return true
      if (r === 'gone') { j.steps.reply = true; this.log('warn', `${j.id}: the Call took no ${st} (over, or not ours): no reply sent`) }
      else if (r === 'invalid') this.log('warn', `${j.id}: the Call refused its ${st} three times (see the lines above); the answer still goes back as a reply`)
      j.steps.state = true; this.save()
    }
    if (!j.steps.reply) {
      // always: the incoming no_reply says the caller owes Codex no answer, not that Codex's answer to this work is kept back (Chiron 08:49Z)
      if (j.kind === 'peer_call' && this.replyNumber(j) != null) {
        const r = await this.reply(j, ids, fileLines)
        if (r === 'retry') return true
      }
      j.steps.reply = true; this.save()
    }
    if (j.answer_to && j.conversation_id && !j.steps.answer) {     // WO-237: the Call answered one made for a person: the reaction goes to them too
      const r = await this.answerNew(j, ids)
      if (r === 'retry') return true
      j.steps.answer = true; this.save()
    }
    if (j.report_to && !j.steps.report) {                        // a schedule's run: its answer also goes to the person it reports to
      const r = await this.reportInto(j, ids)
      if (r === 'retry') return true
      j.steps.report = true; this.save()
    }
    if (j.mail && !j.steps.mail) {                               // WO-240: the reply the run wrote (or none), then the mail checked off
      const r = await this.finishMail(j)
      if (r === 'retry') return true
      j.steps.mail = true; this.save()
    }
    return false
  }
  /** the job left the busy set: the turn ends when nothing else is busy; the next ones start */
  private after(j: Job): void {
    this.state.last_activity_at = this.iso()
    this.closeSpanIfIdle(j.outcome === 'failed' ? 'failed' : 'done')
    this.log('info', `${j.id}: ${j.state}${j.why && j.state === 'skipped' ? ` (${j.why})` : ''}`)
    this.itemDone(j)
    this.changed(j)
    this.pump()
    if (this.take?.canReceive) this.peek!.reset()                 // a slot is free: the Calls left waiting in Onsen are looked at again
    this.soonAlerts(1_000)                                        // PRIORITY: after the peek has taken what is not an alert
  }
  /** WO-212: the job is over (its Call's result, its reply, its answer all landed first): its Item completed, once. A failed run is a
   *  completed Item too (ruling 58: the Call's result says failed) */
  private itemDone(j: Job): void {
    if (j.review || j.state === 'held' || !j.item_id || this.items.ended(j.item_id)) return
    if (!this.items.report(j.item_id, 'completed', j.answer_mid ? { response_message_ids: [j.answer_mid] } : {}))
      this.log('warn', `${j.id}: item ${j.item_id} is not held now (its claim lapsed): completed when it is taken again`)
  }
  /** PUT /v1/calls/<id>/state; 'gone' when Onsen says the Call can no longer take it (over, not ours), 'retry' on no answer */
  /** the result body: the answer cut to fit, a note that the whole answer is attached when it is, then the files left out and the thread line;
   *  never longer than max (Onsen refuses a longer one with 400) */
  private resultBody(j: Job, max: number): string {
    const extras = this.skippedList(j, Math.min(800, Math.floor(max / 4))) + this.devLine(j) + this.threadLine(j)
    const text = j.result_text ?? ''
    const whole = (j.files ?? []).includes(`last-${j.n}.txt`)
    if (text.length + extras.length <= max) return text + extras
    const note = whole ? `\n\n（全文在附件 ${this.cfg.engine}-answer-${j.n}.md）` : '\n\n（太長，後面截掉了）'
    return cut(cut(text, Math.max(200, max - extras.length - note.length - 1)) + note + extras, max)
  }

  private async put(j: Job, state: string, result?: Record<string, unknown>): Promise<'ok' | 'gone' | 'invalid' | 'retry'> {
    // WO-212 (rulings 58, 87): a member on take reports no Call progress (the Item's in_session / completed are its state); the result goes
    // result-only (a failed run's carries outcome failed) and must land before the Item is reported completed
    const take = this.takeCall(j)
    if (take && !result) return 'ok'
    // with ONSEN_TAKE, a pull job's end waits until Onsen has said which path the member is on (the take way keeps no state PUT's result)
    if (!take && this.take && !this.legacyOn && result) return 'retry'
    let r: Answer = null
    try {
      r = await this.onsen.req('PUT', `/v1/calls/${encodeURIComponent(j.call_id!)}/state`, take
        ? { result: { ...result, ...(state === 'failed' ? { outcome: 'failed' } : {}) } }
        : { state, session_id: 'main', at: this.iso(), ...(result ? { result } : {}) })
    } catch (e) { this.stats.last_error = String(e) }
    // a state PUT answered 200 whose result Onsen did not keep: the member went on take since (onsen_calls._take_state keeps progress as an
    // event); the result goes again result-only before the end is taken as landed (ruling 87)
    if (r?.status === 200 && !take && result && this.take && r.json?.data && 'result' in r.json.data && r.json.data.result === null) {
      this.log('warn', `${j.id}: Call ${j.call_id}: Onsen kept no result with ${state} (the member is on take): sent again result-only`)
      this.onTake = true
      return this.put(j, state, result)
    }
    if (r?.status === 200) return 'ok'
    if (r && [400, 403, 404].includes(r.status)) {
      this.log('warn', `${j.id}: Call ${j.call_id} ${state}: HTTP ${r.status} ${JSON.stringify(r.json?.error?.message ?? r.json?.detail ?? '').slice(0, 200)}`)
      // a 400 is either a Call already over (Onsen: 呼叫現在是 completed，不能改成 …) or what we sent was refused (too long, a file not
      // ours): Onsen gives both invalid_request, so ask the Call. Over → 'gone'; still open → 'invalid', and the caller of put tries a
      // smaller body; the answer is never dropped silently
      if (r.status === 400) {
        let st: string | undefined
        try { st = (await this.onsen.req('GET', `/v1/calls/${encodeURIComponent(j.call_id!)}`))?.json?.data?.state } catch {}
        if (st && !['completed', 'failed', 'cancelled'].includes(st)) return 'invalid'
      }
      return 'gone'
    }
    this.log('warn', `${j.id}: Call ${j.call_id} ${state}: ${r ? `HTTP ${r.status}` : 'no answer'}; sent again later`)
    return 'retry'
  }
  /** WO-212: this job's Call goes the take way: it came from an Item, or Onsen last said take (a pull job finishing after the switch) */
  private takeCall(j: Job): boolean { return !!j.item_id || this.onTake }
  /** Only a known open Call may advance to launch. */
  private async callState(j: Job, state: 'accepted' | 'running'): Promise<'ok' | 'gone' | 'retry'> {
    if (!j.call_id || this.takeCall(j)) return 'ok'
    const r = await this.put(j, state)
    if (r === 'invalid') return (await this.callRecord(j.call_id))?.state === 'running' ? 'ok' : 'retry'
    if (r === 'gone' && state === 'accepted') {
      let c: Answer = null
      try { c = await this.onsen.req('GET', `/v1/calls/${encodeURIComponent(j.call_id)}`) } catch {}
      const st = c?.status === 200 ? c.json?.data?.state : null
      if (st && ['completed', 'failed', 'cancelled'].includes(st)) return 'gone'
      return 'retry'
    }
    return r
  }
  /** the files that were not attached, as list lines within `budget` characters; the rest counted in one line (where they are). 199 such lines
   *  (call 752, 11-27) took 9870 characters and left the answer itself no room */
  private skippedList(j: Job, budget: number): string {
    const sk = j.skipped_files ?? []
    if (!sk.length) return ''
    const lines: string[] = []
    let used = 0
    for (const x of sk) {
      const l = `- ${x}`
      if (used + l.length + 1 > budget) break
      lines.push(l); used += l.length + 1
    }
    const rest = sk.length - lines.length
    return `\n\n${lines.join('\n')}${rest ? `${lines.length ? '\n' : ''}- …另外 ${rest} 個沒有附上（在 Mac mini 的 ${j.dir ?? '它的資料夾'}）` : ''}`
  }
  /** the line that names the session's thread (a Call's result, the reply): how the caller goes on in it */
  private threadLine(j: Job): string {
    return j.thread ? `\n\n（${this.name} 對話串 ${j.thread}：要它在同一段接著做，reply_to 這一則，或送的時候帶 thread=${j.thread}；不帶的是新的一段）` : ''
  }
  /** what the reply answers: the item's own number; a follow-up with none, the number of the Call that started its session (never new: a peer_call
   *  without reply_to_id would be a new Call from Codex) */
  private replyNumber(j: Job): number | null {
    return j.number ?? this.state.sessions[j.key]?.first_number ?? null
  }
  /** the answer to a peer's Call or follow-up, in its inbox (it reaches the caller as every Call's answer does), carrying the session's thread */
  private async reply(j: Job, ids: string[], files: string[]): Promise<'ok' | 'retry'> {
    const list = files.length ? `\n\n附件（Onsen 的檔，用你的憑證取；Mac mini 上的路徑在後）：\n${files.map((rel, i) => `- ${basename(rel)}：${join(j.dir!, rel)}\n  ${this.cfg.base}/v1/files/${ids[i]}`).join('\n')}` : ''
    const more = this.skippedList(j, 800) + this.devLine(j) + this.threadLine(j)
    const note = j.call_id ? '\n\n（全文在 Onsen 這一通呼叫的結果）' : `\n\n（全文在 Mac mini 的 ${join(j.dir ?? '', `last-${j.n}.txt`)}）`
    let text = (j.result_text ?? '') + list + more
    if (text.length > SEND_TEXT_MAX) text = cut(j.result_text ?? '', Math.max(200, SEND_TEXT_MAX - list.length - more.length - note.length - 1)) + note + list + more
    text = cut(text, SEND_TEXT_MAX)
    let r: Answer = null
    try {
      r = await this.onsen.req('POST', '/send', { to: j.caller, kind: 'peer_call', dedupe: `codex-reply:${j.call_id ?? j.id}`,
        // no_reply: the answer is the result; the caller owes Codex nothing for it, and an answer to it would be new work for Codex (takes_work), answered
        // again, up to the hop limit (Chiron mesh 12558: his lanes held each result as a call owed an answer)
        payload: { text, reply_to_id: this.replyNumber(j), no_reply: true, ...(j.thread ? { thread: j.thread, hop: (j.hop ?? 0) + 1 } : {}) },
        ...(j.thread ? { refs: { thread: j.thread } } : {}), ...(ids.length ? { attachment_file_ids: ids } : {}) })
    } catch (e) { this.stats.last_error = String(e) }
    if (r?.status === 200) return 'ok'
    if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {
      this.log('warn', `${j.id}: reply to ${j.caller}: HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 200)}; not sent again`)
      return 'ok'
    }
    this.log('warn', `${j.id}: reply to ${j.caller}: ${r ? `HTTP ${r.status}` : 'no answer'}; sent again later`)
    return 'retry'
  }
  /** the answer's text in a conversation: the last message, and the files that did not go along */
  private answerBody(j: Job): string {
    const more = this.skippedList(j, 800) + this.devLine(j)
    return cut(cut(j.result_text ?? '', SAY_MAX - more.length) + more, SAY_MAX)
  }
  /** the answer to a person's message (person_message): written new-style into its conversation (Onsen 0.35.0, CONTRACT §7d 連接器這一頭):
   *  conversation_id, no agent / client / chat / client_msg_id / delivery. Onsen decides which bridge draws it (delivery pending until that
   *  bridge reports; sent at write when none has to) */
  private async answerNew(j: Job, ids: string[]): Promise<'ok' | 'retry'> {
    if (this.textOnly(j.conversation_id)) {
      ids = []
      j = { ...j, skipped_files: [] }
    }
    const rec = { conversation_id: j.conversation_id, idem_key: this.outKey(j), sent_at: j.ended_at ?? this.iso(), body: this.answerBody(j),
      sender: 'main', turn_id: `codex-${j.id}`, ...(ids.length ? { attachment_file_ids: ids } : {}) }
    const r = await this.postOut(j, rec)
    if (r?.status === 200) {
      const d = r.json?.data ?? r.json ?? {}                        // /api/onsen/messages answers {id, duplicate, conversation_id, delivery}
      this.log('info', `${j.id}: answer ${d.message_id ?? d.id ?? '?'} written into conversation ${d.conversation_id ?? j.conversation_id}`
        + `${d.duplicate ? ' (already there)' : ''}${d.delivery ? `, delivery ${d.delivery}` : ''}${ids.length ? `, ${ids.length} file(s)` : ''}`)
      const mid = d.message_id ?? d.id
      if (mid != null) j.answer_mid = String(mid)
      if (mid != null && d.delivery === 'pending') this.armDelivery(j, String(mid), j.delivery?.tries ?? 0)
      return 'ok'
    }
    if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {
      // WO-235: this used to be a warn, and the answer was silently gone. A refusal Onsen will repeat (a malformed record) is not
      // retried, but it is an error the runner's health and log show
      this.stats.last_error = `${j.id}: answer refused HTTP ${r.status}`
      this.log('error', `${j.id}: answer NOT delivered into conversation ${j.conversation_id}: HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 200)}`)
      return 'ok'
    }
    this.log('warn', `${j.id}: answer into conversation ${j.conversation_id}: ${r ? `HTTP ${r.status}` : 'no answer'}; sent again later`)
    return 'retry'
  }
  /** a schedule's run's answer, also written new-style into the conversation it reports to (CODEX_RUNNER_REPORT_CONVERSATION), its files
   *  attached; its own key, so a retry or a restart writes it once. Onsen's bridge carries it to the person as any answer */
  private async reportInto(j: Job, ids: string[]): Promise<'ok' | 'retry'> {
    if (this.textOnly(j.report_to)) {
      ids = []
      j = { ...j, skipped_files: [] }
    }
    const conv = j.report_to!
    const r = await this.postOut(j, { conversation_id: conv, idem_key: `${this.outKey(j)}:report`, sent_at: j.ended_at ?? this.iso(), body: this.answerBody(j),
      sender: 'main', turn_id: `codex-${j.id}`, ...(ids.length ? { attachment_file_ids: ids } : {}) })
    if (r?.status === 200) {
      const d = r.json?.data ?? r.json ?? {}
      this.log('info', `${j.id}: the schedule's run reported into conversation ${d.conversation_id ?? conv} (message ${d.message_id ?? d.id ?? '?'}${d.duplicate ? ', already there' : ''}${d.delivery ? `, delivery ${d.delivery}` : ''})`)
      return 'ok'
    }
    if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {
      this.stats.last_error = `${j.id}: report refused HTTP ${r.status}`
      this.log('error', `${j.id}: the schedule's run NOT reported into conversation ${conv}: HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 200)}`)
      return 'ok'
    }
    this.log('warn', `${j.id}: report into conversation ${conv}: ${r ? `HTTP ${r.status}` : 'no answer'}; sent again later`)
    return 'retry'
  }
  /** WO-240: the end of a mail run. Completed: its last message is the reply, sent verbatim (POST /mail/<id>/reply {body}, no title, no
   *  files: Onsen titles it 回覆：<原標題>), unless its first line says 不回信; then the mail is checked off. Failed (an exit, the time limit, no
   *  last message): no reply and not checked off (it stays read; its deadline tells the sender); the runner never writes words to the sender.
   *  Each step once (j.steps), again until it lands; the Item is completed after (report → after) */
  private async finishMail(j: Job): Promise<'ok' | 'retry'> {
    const m = j.mail!
    j.steps ??= {}
    if (j.outcome !== 'completed') {
      this.stats.last_error = `${j.id}: mail #${m.id} run failed`
      this.log('warn', `${j.id}: mail #${m.id} from ${m.from ?? j.caller}: the run failed (${cut((j.result_text ?? '').split('\n', 1)[0] ?? '', 200)}): no reply, left read and not checked off`)
      return 'ok'
    }
    if (!j.steps.mail_reply) {
      if (declinesReply(j.result_text ?? '')) {
        m.declined = true
        this.log('info', `${j.id}: mail #${m.id}: the run's last message begins 不回信: no reply`)
      } else if ((await this.mailReply(j)) === 'retry') return 'retry'
      j.steps.mail_reply = true; this.save()
    }
    if (!j.steps.mail_check) {
      let r: Answer = null
      try { r = await this.onsen.req('POST', `/mail/${encodeURIComponent(m.id)}/check`, {}) } catch (e) { this.stats.last_error = String(e) }
      if (r?.status === 200 || r?.status === 409) this.log('info', `${j.id}: mail #${m.id} checked off${r.status === 409 ? ' (it already was)' : ''}`)
      else if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status))
        this.log('warn', `${j.id}: mail #${m.id} not checked off: HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 200)}; not asked again`)
      else { this.log('warn', `${j.id}: mail #${m.id} check: ${r ? `HTTP ${r.status}` : 'no answer'}; again later`); return 'retry' }
      j.steps.mail_check = true; this.save()
    }
    return 'ok'
  }
  /** WO-240: the reply, once. A send whose outcome was not known (no answer, a 5xx, a restart in between: reply_tries) is looked for first and
   *  never sent twice. A refusal Onsen will repeat (400: a program's mail such as board or alert-dispatcher, nobody reads replies to it; 403;
   *  404) is said once in the log, not sent again */
  private async mailReply(j: Job): Promise<'ok' | 'retry'> {
    const m = j.mail!
    if (m.reply_tries) {
      const had = await this.replyThere(j)
      if (had === null) { this.log('warn', `${j.id}: mail #${m.id}: whether the reply sent before landed is not known (Onsen did not say); asked again later`); return 'retry' }
      if (had.id) { m.reply_id = had.id; this.log('info', `${j.id}: mail #${m.id}: the reply sent before is there (mail #${had.id}): not sent again`); return 'ok' }
      if (had.gone) { m.reply_refused = had.gone; this.log('warn', `${j.id}: mail #${m.id}: ${had.gone}: no reply`); return 'ok' }
    }
    m.reply_tries = (m.reply_tries ?? 0) + 1
    this.save()                                                   // on disk before the send: a restart looks before sending again
    let r: Answer = null
    try { r = await this.onsen.req('POST', `/mail/${encodeURIComponent(m.id)}/reply`, { body: j.result_text ?? '' }) } catch (e) { this.stats.last_error = String(e) }
    if (r?.status === 200) {
      m.reply_id = r.json?.id != null ? String(r.json.id) : ''
      m.reply_tries = 0
      this.log('info', `${j.id}: mail #${m.id}: reply${m.reply_id ? ` #${m.reply_id}` : ''} sent to ${m.from ?? j.caller}`)
      return 'ok'
    }
    if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {
      m.reply_refused = `HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? r.json?.error ?? '').slice(0, 300)}`
      m.reply_tries = 0
      this.log('warn', `${j.id}: mail #${m.id}: reply refused by Onsen (${m.reply_refused}); not sent again`)
      return 'ok'
    }
    this.log('warn', `${j.id}: mail #${m.id}: reply ${r ? `HTTP ${r.status}` : 'no answer'}; looked for, then sent again later`)
    return 'retry'
  }
  /** WO-240: this member's reply to the job's mail, if Onsen has one: GET /v1/mail/<id> (side-effect free) lists the recipient's replies in
   *  recipients[].response_mail_ids (fleet-core onsen_v1_mail.render: reply_to_id = this mail, from its recipient). /mail/sent names no
   *  replied-to mail. {id: ''}: none; gone: the mail is not there or not ours (Onsen says it again); null: Onsen did not say */
  private async replyThere(j: Job): Promise<{ id: string; gone?: undefined } | { id?: undefined; gone: string } | null> {
    let r: Answer = null
    try { r = await this.onsen.req('GET', `/v1/mail/${encodeURIComponent(j.mail!.id)}`) } catch { return null }
    if (r && (r.status === 403 || r.status === 404)) return { gone: `the mail is not readable now (HTTP ${r.status})` }
    const recs = r?.status === 200 && Array.isArray(r.json?.data?.recipients) ? r.json.data.recipients as any[] : null
    if (!recs) return null
    const me = recs.find(x => x?.member === this.cfg.agent) ?? recs[0]
    const ids = Array.isArray(me?.response_mail_ids) ? me.response_mail_ids.map(String) : []
    return { id: ids.at(-1) ?? '' }
  }
  /** the answer to what Joey said on the page: recorded in his conversation with Codex, its files attached (POST /messages); a person_message's:
   *  answerNew */
  private async answer(j: Job, ids: string[]): Promise<'ok' | 'retry'> {
    if (j.source === 'person') return this.answerNew(j, ids)
    const body = this.answerBody(j)
    const rec = { agent: this.cfg.agent, client: 'telegram', chat: j.chat, direction: 'out', idem_key: this.outKey(j), sent_at: j.ended_at ?? this.iso(),
      body, sender: 'main', client_msg_id: `cx-${j.id}`, turn_id: `codex-${j.id}`, ...(ids.length ? { attachment_file_ids: ids } : {}) }
    const r = await this.postOut(j, rec)
    if (r?.status === 200) {
      if (ids.length && r.json?.duplicate !== true && r.json?.attachments == null) {
        // an Onsen without attachment_file_ids on the record (before WO-184 part 2's Onsen change): the files are said, not lost
        this.log('warn', `${j.id}: Onsen took the answer without its ${ids.length} file(s) (attachment_file_ids not known there)`)
        try {
          await this.onsen.req('POST', '/messages', { ...rec, idem_key: `${this.outKey(j)}:files`, client_msg_id: `cx-${j.id}f`, attachment_file_ids: undefined,
            body: `（這一則的 ${ids.length} 個檔案沒能附上：Onsen 還不收訊息的附件。檔案在 Mac mini 的 ${j.dir}：${(j.files ?? []).join('、')}）` })
        } catch {}
      }
      return 'ok'
    }
    if (r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)) {
      this.stats.last_error = `${j.id}: answer refused HTTP ${r.status}`
      this.log('error', `${j.id}: answer NOT recorded: HTTP ${r.status} ${JSON.stringify(r.json?.detail ?? '').slice(0, 200)}`)
      return 'ok'
    }
    return 'retry'
  }
  /** WO-235: the delivery check of an answer, on disk (j.delivery) and timed */
  private armDelivery(j: Job, mid: string, tries: number): void {
    const ms = this.cfg.deliveryCheckMs ?? 120_000
    j.delivery = { mid, due: new Date(this.now() + ms).toISOString(), tries }
    this.changed(j)
    this.later(ms, () => void this.checkDelivered(j))
  }
  /** WO-235: an answer Onsen took but no bridge delivered by the check time is written once more (a new message: the bridge tries it again);
   *  still not delivered after that: an error in the log and the health, and a peer_call to CODEX_RUNNER_ALERT_TO. Never a silence */
  private async checkDelivered(j: Job): Promise<void> {
    const dv = j.delivery
    if (!dv || dv.done) return
    let r: Answer = null
    try { r = await this.onsen.req('GET', `/v1/messages/${encodeURIComponent(dv.mid)}`) } catch {}
    if (r?.status !== 200) { this.log('warn', `${j.id}: delivery of answer ${dv.mid} not checked: ${r ? `HTTP ${r.status}` : 'no answer'}; checked again later`); this.later(60_000, () => void this.checkDelivered(j)); return }
    const rc: any[] = (r.json?.data ?? r.json ?? {}).receipts ?? []
    if (rc.some(x => x?.delivered_at)) { dv.done = true; this.changed(j); return }
    const failed = rc.find(x => x?.failed_at)
    const how = failed ? `failed (${failed.error_code ?? '?'})` : `not delivered ${Math.round((this.cfg.deliveryCheckMs ?? 120_000) / 1000)} s after it was written`
    this.stats.last_error = `${j.id}: answer ${dv.mid} not delivered`
    if (dv.tries < 1 && j.source === 'person' && j.conversation_id) {
      this.log('error', `${j.id}: answer ${dv.mid} to ${j.caller} ${how}: written again`)
      const w = await this.postOut(j, { conversation_id: j.conversation_id, idem_key: `${this.outKey(j)}:again`, sent_at: this.iso(), body: this.answerBody(j),
        sender: 'main', turn_id: `codex-${j.id}` })
      const d = w?.status === 200 ? (w.json?.data ?? w.json ?? {}) : null
      const nid = d?.message_id ?? d?.id
      if (nid != null) { this.armDelivery(j, String(nid), 1); return }
      this.log('error', `${j.id}: writing the answer again failed: ${w ? `HTTP ${w.status}` : 'no answer'}`)
    } else this.log('error', `${j.id}: answer ${dv.mid} to ${j.caller} ${how}, also after it was written again`)
    dv.done = true
    this.changed(j)
    if (!this.cfg.alertTo) return
    try {
      const sent = await this.onsen.req('POST', '/send', { to: this.cfg.alertTo, kind: 'peer_call', dedupe: `codex-undelivered:${this.cfg.agent}:${j.id}`,
        payload: { text: `${this.cfg.agent} 回給 ${j.caller} 的答案沒有送到（${j.id}，Onsen 訊息 ${dv.mid}，${how}；已經重寫一次）。答案全文在 Mac mini ${join(j.dir ?? '', `last-${j.n}.txt`)}。`, no_reply: true } })
      if (sent?.status !== 200) this.log('error', `${j.id}: telling ${this.cfg.alertTo} failed: ${sent ? `HTTP ${sent.status}` : 'no credential'}`)
    } catch (e) { this.log('error', `${j.id}: telling ${this.cfg.alertTo} failed: ${e}`) }
  }
  /** WO-235 (2026-12-16): the key of a job's answer. Job numbers (j22…) are per runner, and several runners write into Onsen, so the key
   *  carries the member: `codex:out:<j.id>` alone collided with another runner's j22/j23 → 409 → the answer was dropped as "sent" */
  private outKey(j: Job): string {
    return `codex:out:${this.cfg.agent}:${j.id}`
  }
  /** POST /messages for an answer. A 409 (the key already names another message) is sent once more under a fresh key: the answer is new,
   *  only its key collided. Network failure → null (the caller retries later) */
  private async postOut(j: Job, rec: Record<string, unknown>): Promise<Answer> {
    let r: Answer = null
    try { r = await this.onsen.req('POST', '/messages', rec) } catch (e) { this.stats.last_error = String(e) }
    if (r?.status === 409) {
      const idem = `${rec.idem_key}:${Date.now().toString(36)}`
      this.log('warn', `${j.id}: answer key ${rec.idem_key} already belongs to another message (409); sending under ${idem}`)
      try { r = await this.onsen.req('POST', '/messages', { ...rec, idem_key: idem }) } catch (e) { this.stats.last_error = String(e); r = null }
    }
    return r
  }
  /** the key of a job's delivery facts: a page message's form-<id> in its chat; a person_message's own client numbers (fact_ref), idempotent
   *  under pm-<Onsen message id> (a Telegram number repeats across chats); null: none */
  private factKey(j: Job): { idem: string; client: string; chat: string; ref: string } | null {
    if (!j.message_id) return null
    if (j.source === 'say') return { idem: `form-${j.message_id}`, client: 'telegram', chat: j.chat ?? '', ref: `form-${j.message_id}` }
    if (j.source === 'person' && j.fact_ref) return { idem: `pm-${j.message_id}`, client: j.fact_ref.client, chat: j.fact_ref.chat, ref: j.fact_ref.client_msg_id }
    return null
  }
  /** delivery facts on a page message or a person's message (POST /deliveries/batch; each idempotent by its key): delivered at take; in_session
   *  and seen when its run starts (its turn codex-<job>); turn_end when it ends (done / failed, bound to it). Onsen turns those of a message a
   *  bridge brought in (its alias) into that bridge's receipts (onsen_bridge.on_fact: delivered, seen → in_session, turn_end). True when Onsen
   *  took them */
  async facts(j: Job, states: Array<'delivered' | 'in_session' | 'seen' | 'turn_end'>): Promise<boolean> {
    if (j.item_id) return true                                     // WO-212: the Item's in_session / completed are its receipt (no /deliveries/batch)
    const k = this.factKey(j)
    if (!k) return true
    const ref = k.ref
    const at = (s: string): string => s === 'delivered' ? j.received_at : s === 'turn_end' ? (j.ended_at ?? this.iso()) : (j.started_at ?? this.iso())
    const items = states.filter(s => s !== 'turn_end' || j.ended_at).map(s => ({ idem_key: `codex:${k.idem}:${s}`, agent: this.cfg.agent, client: k.client, chat: k.chat,
      client_msg_id: ref, state: s, at: at(s), by: 'main', ...(s !== 'delivered' ? { turn_id: `codex-${j.id}` } : {}),
      ...(s === 'turn_end' ? { outcome: j.outcome === 'completed' ? 'done' : 'failed', bound: [ref] } : {}) }))
    if (!items.length) return true
    let r: Answer = null
    try { r = await this.onsen.req('POST', '/deliveries/batch', { items }) } catch {}
    if (r?.status === 200) return true
    this.log('warn', `${j.id}: delivery facts ${states.join(',')}: ${r ? `HTTP ${r.status}` : 'no answer'}`)
    return !!r && r.status >= 400 && r.status < 500 && ![401, 408, 425, 429].includes(r.status)
  }

  // ---------------------------------------------------------------- restart
  private ownerOf(j: Job): string {
    return fingerprint(JSON.stringify([this.cfg.agent,j.id,j.call_id,j.caller,j.conversation_id,j.key,j.workspace]))
  }

  private validOutput(j: Job, rel: string): boolean {
    try {
      if (!j.dir || !j.workspace || j.dir !== join(this.state.sessions[j.key]!.dir,j.id+'-'+j.workspace)
          || !lstatSync(j.dir).isDirectory()) return false
      let path = j.dir
      for (const part of rel.split('/')) {
        if (!part || part.startsWith('.')) return false
        path = join(path,part)
        if (lstatSync(path).isSymbolicLink()) return false
      }
      const st = lstatSync(path)
      return st.isFile() && st.nlink === 1 && !j.input_files?.includes(rel)
    } catch { return false }
  }

  private ownedFiles(j: Job): string[] {
    if (!j.workspace || !j.dir || j.output_owner !== this.ownerOf(j) ||
        j.dir !== join(this.state.sessions[j.key]!.dir,j.id + '-' + j.workspace)) return []
    return jobOutputs(j.dir, j.input_files ?? [], !!j.dev)
  }

  /** A started attempt is never returned to the ordinary input queue. */
  recover(): void {
    let n = 0
    // v1 split batches lost their merge links. A started child without
    // an attempt cannot be separated safely from its carrier.
    const split = new Set(this.state.jobs.filter(j => j.state === 'queued' && !j.attempt
      && !!j.started_at && (!j.n || !j.dir)).map(j => j.key))
    for (const j of this.state.jobs) {
      const old = j as Job & Record<string,unknown>
      const retry = old.continuation || old.interrupted || (this.state.episode as any)?.restart_job === j.id
      for (const k of ['continuation','interrupted','resume_from','resume_proof','resume_granted','wall_probe','wall_fresh','run_episode','run_walls','shared_ok']) delete old[k]
      if (j.state === 'held') { j.review ??= {}; void this.reportHeld(j); continue }
      if (j.state !== 'queued' && !(retry && j.state === 'starting')) continue
      if (retry || (!j.attempt && j.dir && j.n && !split.has(j.key))) {
        this.interrupt(j,this.walled() ? this.state.episode?.id : undefined)
      } else if (split.has(j.key) || !j.attempt && (j.merged?.length || j.merged_into || j.parts?.length))
        this.hold(j, '舊合併工作缺少各件執行證據，請整批核對。')
    }
    if (this.state.episode) delete (this.state.episode as any).restart_job
    if (!this.save()) return
    this.retryForwards()
    // WO-212: an open claim whose job is not on disk (stopped between the take and the job): handed back (not_taken), taken again as new;
    // one whose job is over but whose report never went (its claim was lapsed then): completed now
    for (const [id, r] of Object.entries(this.state.items ?? {})) {
      if (r.end || r.lost || this.state.forwards?.[id]) continue
      const j = r.job ? this.state.jobs.find(x => x.id === r.job) : undefined
      if (!j) {
        this.log('warn', `item ${id}: held with no job (the last process stopped between the take and the job): not_taken, taken again`)
        this.items.report(id, 'not_taken', { note: 'codex-runner restarted before this item became a job' })
      } else if (!OPEN.has(this.carrier(j).state)) { j.answer_mid ??= this.carrier(j).answer_mid; this.itemDone(j) }
    }
    for (const j of this.state.jobs) if (j.delivery && !j.delivery.done)      // WO-235: a delivery check a restart cut off is done now / when due
      this.later(Math.max(0, Date.parse(j.delivery.due) - this.now()), () => void this.checkDelivered(j))
    for (const j of this.state.jobs) {
      if (j.state === 'starting') {
        // A previous binary could have spawned before saving running.
        // Never infer permission to execute again from a missing PID.
        n++
        this.hold(j, '啟動時中斷，請先核對該次工作是否已執行。')
      }
      else if (j.state === 'lookup') this.later(Math.max(0, Date.parse(j.lookup_at ?? this.iso()) - this.now()), () => void this.lookup(j))
      else if (j.state === 'running') {
        n++
        if (ownsProcess(j)) {
          this.log('info', `${j.id}: its ${this.cfg.engine} (pid ${j.pid}) is still running after the restart: followed to its end`)
          this.procs.set(j.id, null)
          this.armTimeout(j)
          const poll = (): void => { if (j.state !== 'running') return; if (ownsProcess(j)) this.later(this.cfg.adoptPollMs, poll); else this.exited(j, null, null) }
          this.later(this.cfg.adoptPollMs, poll)
          if (this.cfg.progress && j.source === 'person' && j.conversation_id) this.watchProgress(j, j.n)   // WO-235: a restart keeps the notes going
        } else if (j.pid && processPresent(j.pid)) {
          this.hold(j, '無法驗證既有程序的身分，請核對進度。')
        } else this.exited(j, null, null)
      } else if (j.state === 'finishing') { n++; void this.report(j) }
    }
    if (this.busy().length && !this.state.span) this.openSpan(this.busy()[0]!)
    if (!this.busy().length && this.state.span) this.closeSpanIfIdle('done')
    if (n) this.log('info', `restart: ${n} job(s) picked up from the state file`)
    this.save()
  }

  // ---------------------------------------------------------------- status
  /** CONTRACT §3's observation: online; the main session running (doing codex exec) while any job is busy, else idle; offline at a clean stop */
  observation(offline = false): Observation {
    const s = this.state, busy = this.busy(), reported = this.iso()
    const held = s.jobs.filter(j => j.state === 'held' && !j.review?.acknowledged)
    const queued = held.length + s.jobs.filter(j => j.state === 'queued' || j.state === 'lookup').length
    if (offline) return { presence: 'offline', presence_reason: 'disconnected', lifecycle: 'stopped', main_session_id: 'main',
      sessions: [{ id: 'main', kind: 'main', thread_id: null, activity: 'unknown', activity_since: null, turn: null, doing: null, blockers: [], last_turn: s.last_turn }],
      background: null, queue: { pending: queued, unread_by_member: 0 }, last_activity_at: s.last_activity_at, reported_at: reported, evidence: { source: 'runtime', confidence: null } } as any
    const run = !!busy.length && !!s.span
    const legacy = this.cfg.workRows == null ? this.cfg.rowSetting?.('ONSEN_WORK') : String(this.cfg.workRows)
    const jobSetting = this.cfg.rowSetting?.('ONSEN_JOB_ROWS')?.trim() || undefined
    const sendJobs = this.accepts.allows('rows.job', jobSetting ?? legacy, this.cfg.agent)
    const detail = this.accepts.allows('rows.detail', this.cfg.rowSetting?.('ONSEN_AGENT_ROWS') ?? (jobSetting ? undefined : legacy), this.cfg.agent)
    return { presence: 'online', presence_reason: null, lifecycle: 'ready', main_session_id: 'main',
      sessions: [{ id: 'main', kind: 'main', thread_id: null, activity: run ? 'running' : 'idle', activity_since: run ? s.span!.started_at : (s.idle_since ?? reported),
        turn: run ? { id: s.span!.id, started_at: s.span!.started_at, trigger: s.span!.trigger } : null,
        doing: run ? { kind: 'tool', tool: this.cfg.engine === 'agy' ? 'agy -p' : TOOL, since: s.span!.started_at } : null,
        // A running session cannot also advertise blockers in Onsen v1.
        // Keep review jobs in the pending count while another CLI runs.
        blockers: run ? [] : [...held.map(j => ({ id:'review-' + j.id, reason:'input_required', since:j.updated_at ?? j.received_at,
          until:null,menu_kind:null,assignee:this.cfg.owner ?? null,action_id:null,summary:j.id + ' ' + (j.why ?? '等待主人核對') })),
          ...(s.assignment_failure ? [{id:'assignment',reason:'input_required',since:s.assignment_failure.since,until:null,menu_kind:null,
            assignee:this.cfg.owner ?? null,action_id:null,summary:'整機登入待辦未完成，請檢查登入來源'}] : []),
          ...(s.notice_failure ? [{id:'notice',reason:'input_required',since:s.notice_failure.at,until:null,menu_kind:null,
            assignee:this.cfg.owner ?? null,action_id:null,summary:'通知未送達，將重試，請檢查收件設定（HTTP ' + s.notice_failure.status + '）'}] : []),
          ...(s.login_check ? [{ id:'login', reason:s.login_check.failed ? 'input_required' : 'dependency', since:s.login_check.since, until:null,menu_kind:null,assignee:null,
            action_id:null,summary:s.login_check.failed ? '登入失效，等待核對' : '等待新登入試探' }] : []),
          ...(this.walled() ? [{ id: 'usage_limit', reason: 'usage_limit', since: s.walled_since ?? reported, until: s.walled_until!, menu_kind: null, assignee: null, action_id: null,
          summary: '用量到上限，換登入或定時試探' }] : [])], last_turn: s.last_turn }],
      background: { agents: 0, shells: 0, tasks: busy.length, monitors: 0, ...(sendJobs ? { agent_details: jobRows(s.jobs, this.now(), detail) } : {}) },
      ...(this.accepts.has('capabilities') ? { capabilities: [] } : {}), // this runner has no peek responder
      queue: { pending: queued, unread_by_member: 0 },
      // WO-212 (rulings 18, 31): while take runs, the connector and the Items it holds: Onsen renews their claims to now + 45 s
      ...(this.take?.canReceive ? { connector: this.take.connector, held_item_ids: this.items.held() } : {}),
      last_activity_at: s.last_activity_at, reported_at: reported, evidence: { source: 'runtime', confidence: null } } as Observation
  }
  health(): Record<string, unknown> {
    return { ...this.stats, held:this.state.jobs.filter(j => j.state === 'held').map(j => j.id), busy: this.busy().map(j => j.id), queued: this.state.jobs.filter(j => j.state === 'queued').length, inbox: this.puller.health(), observation: this.obs.health(),
      // WO-212: as the daemons' /healthz connector block (take_selected, take_ready)
      take_selected: !!this.take, take_ready: this.take?.canReceive === true, ...(this.take ? { connector: this.take.connector, items: this.items.health() } : {}) }
  }
}

// ------------------------------------------------------------------ one instance
export function lock(stateDir: string): boolean {
  // The OS drops the lock only when the runner exits. runner.pid is diagnostic.
  if (exclusive(join(stateDir, '.runner.lock')) === null) return false
  writeFileSync(join(stateDir, 'runner.pid'), String(process.pid), { mode: 0o600 })
  return true
}

async function main(): Promise<void> {
  const cfg = configFromEnv()
  const args = process.argv.slice(2)
  const onsen = new Onsen(cfg.base, cfg.credentialFile)
  if (args[0] === '--check-downgrade') {
    const issues = new Set<string>()
    try {
      const home = cfg.codexHome ?? cfg.stateDir
      for (const file of [join(cfg.stateDir,'.runner.lock'),join(home,'.jobs.lock'),join(home,'.runner-owner.lock'),join(home,'.auto.lock')])
        if (exclusive(file) === null) issues.add('runner or CLI active')
      const s: State = JSON.parse(readFileSync(join(cfg.stateDir,'state.json'),'utf8'))
      for (const j of s.jobs) {
        if (OPEN.has(j.state)) issues.add(j.state)
        if (j.delivery && !j.delivery.done) issues.add('pending delivery')
        if (j.state === 'queued' && (j.started_at || j.n || j.merged_into)) issues.add('prior execution')
      }
      if (s.wall_notices?.length || s.item_reports?.length || s.episode?.deferred_clear) issues.add('pending acknowledgements')
      if (Object.keys(s.forwards ?? {}).length) issues.add('forwarding')
      if (s.login_check) issues.add('pending login check')
      if (s.assignment_failure) issues.add('pending machine assignment')
      const store = join(cfg.runnerHome,'.codex-accounts')
      const machine = join(store,'.machine.json')
      if (cfg.codexHome && existsSync(machine)) {
        const choice = JSON.parse(readFileSync(machine,'utf8'))
        const row = JSON.parse(readFileSync(join(store,'.runners', cfg.agent+'.json'),'utf8'))
        const instance = statSync(home,{bigint:true})
        if (!choice.id || choice.id !== row.seen || row.version !== loginVersion(cfg) ||
            row.instance !== instance.dev+':'+instance.ino || !row.email || loginIdentity(cfg) !== fingerprint(row.email) ||
            (choice.email !== row.email && row.reason !== 'auto')) issues.add('pending machine assignment')
      }
      if (s.walled_until || s.episode?.pending) issues.add('active wall')
      if (cfg.codexHome && !privateLogin(cfg)) issues.add('private home')
      if (s.episode) {
        const path = join(cfg.wallDir,'runners','.'+wallKey('runner-'+cfg.agent)+'.json.pushed')
        const mark = JSON.parse(readFileSync(path,'utf8'))
        if (mark.active !== false || mark.ok !== true || mark.episode !== s.episode.id ||
            !mark.cursor || mark.cursor < (s.episode.events?.at(-1)?.updated_at ?? '') ||
            !mark.received_version || mark.received_version < mark.cursor)
          issues.add('BTCC release unconfirmed')
      }
    } catch { issues.add('cannot verify journal, locks or BTCC release') }
    if (issues.size) { console.error([...issues].join(', ')); process.exit(2) }
    console.log('local downgrade checks passed')
    return
  }
  if (args[0] === '--ack-held') {
    const id = args[1] ?? ''
    if (!/^j[0-9]+$/.test(id)) { console.error('usage: --ack-held j<number>'); process.exit(2) }
    const dir = join(cfg.stateDir,'control')
    mkdirSync(dir,{recursive:true,mode:0o700})
    const path = join(dir,'ack-held-' + id + '-' + crypto.randomUUID() + '.json')
    writeFileSync(path+'.tmp',JSON.stringify({at:new Date().toISOString()}),{mode:0o600,flag:'wx'})
    renameSync(path+'.tmp',path)
    console.log('Review acknowledgement queued for ' + id)
    return
  }
  if (args[0] === '--cancel-queued') {                              // the running runner cancels that sender's jobs not started yet (controlTick)
    const from = (args[1] ?? '').trim()
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(from)) { console.error('usage: --cancel-queued <sender> [note…]'); process.exit(2) }
    const dir = join(cfg.stateDir, 'control'), f = join(dir, `cancel-${Date.now()}-${from}.json`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(f + '.tmp', JSON.stringify({ from, note: args.slice(2).join(' ').trim() || undefined, at: new Date().toISOString() }), { mode: 0o600 })
    renameSync(f + '.tmp', f)
    console.log(`asked: ${f} (the running runner picks it up within 2 s; its log says which jobs)`)
    process.exit(0)
  }
  if (args.includes('--setup')) {
    if (cfg.engine === 'agy') { console.log('Use agy login as the launchd user. No Codex home needed.'); return }
    for (const l of setupCodexHome(cfg, { force: args.includes('--force') })) console.log(l)
    const bad = codexHomeReady(cfg)
    console.log(bad ? `not ready: ${bad}` : `ready: CODEX_HOME=${cfg.codexHome} HOME=${cfg.childHome}`)
    process.exit(bad ? 1 : 0)
  }
  if (args.includes('--whoami') || args.includes('--profile')) {
    if (!onsen.token()) { console.error(`no mesh credential in ${cfg.credentialFile}`); process.exit(2) }
    if (args.includes('--profile')) {
      const prof = { display_name: process.env.CODEX_RUNNER_DISPLAY_NAME || (cfg.engine === 'agy' ? 'Agy' : DISPLAY_NAME),
        role: process.env.CODEX_RUNNER_ROLE || (cfg.engine === 'agy' ? '外部模型（Antigravity CLI）' : ROLE) }
      let r = await onsen.req('PUT', `/v1/members/${cfg.agent}/profile`, { ...prof, takes_work: true })
      if (r?.status === 400) { console.error('this Onsen does not take takes_work (before 0.29.2): the profile without it'); r = await onsen.req('PUT', `/v1/members/${cfg.agent}/profile`, prof) }
      console.log(`PUT profile: HTTP ${r?.status} ${r?.json?.data?.line ?? JSON.stringify(r?.json?.error ?? '')}`)
      if (r?.status === 404) console.error(`${cfg.agent} is not an Onsen member yet: start the runner first (its first status report makes the member), then run --profile again`)
      if (r?.status !== 200) process.exit(1)
    }
    const me = await onsen.req('GET', '/v1/me')
    const m = await onsen.req('GET', `/v1/members/${cfg.agent}`)
    console.log(`me: HTTP ${me?.status} ${JSON.stringify(me?.json?.data ?? me?.json?.error ?? null)}`)
    console.log(`member: HTTP ${m?.status} ${m?.json?.data?.line ?? JSON.stringify(m?.json?.error ?? null)}`)
    process.exit(me?.status === 200 ? 0 : 1)
  }
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 })
  if (!lock(cfg.stateDir)) { console.error('another codex-runner is running (runner.pid)'); process.exit(1) }
  if (cfg.engine === 'codex' && (!privateLogin(cfg) || exclusive(join(cfg.codexHome!, '.runner-owner.lock')) === null)) {
    console.error('Codex home missing, shared or busy. Check this runner’s --setup before restarting.')
    process.exit(1)
  }
  const r = new CodexRunner(cfg)
  let stopping = false
  const stop = (sig: string): void => {
    if (stopping) return
    stopping = true
    r.log('info', `${sig}: stopping (runs going on keep running; the next start follows them)`)
    void r.stop().finally(() => process.exit(0))
    setTimeout(() => process.exit(0), 8_000).unref()
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
  await r.start()
}

if (import.meta.main) void main()
