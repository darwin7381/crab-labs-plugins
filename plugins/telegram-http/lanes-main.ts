/**
 * lanes-main.ts — M1 (the delivery ledger) and M2 (the main record). docs/state-journal.md has the journal shapes.
 *
 * M2. The main is one record per process ("gen", id = its pid): starting | idle | in_turn(prompt_id, tool_open) | walled(kind) | gone(end_reason).
 *     The session registry can supply a missing gen. Its turn edges come from the main's hooks, and a dead pid ends it even without a hook.
 *     The main's wall is ITS record (PL4): an account-kind StopFailure walls it and starts a wall episode (wall_since); it leaves `walled` only on its
 *     own next hook event, and the episode ends at its next Stop. The lanes' wall (lanes.ts S.wall) is another record and never moves this one.
 *     The keeper's clear releases one program offer. Any new item (a person's message or a program's) can probe the wall (WO-200; Joey TG 9090).
 * M1. One record per item meant for the main: queued → offered(gen) → bound(gen, prompt_id) → done.
 *     A final Stop finishes the turn. On a cut, targeted replies move to one review handoff until explicit checkoff (WO-S1). For the rest
 *     (WO-201, Chiron mesh-13184): a compaction inside it is no end (the turn goes on); no genuine model output after the item was bound (liveness.ts,
 *     the shared predicate): offered once more (settle; a non-account StopFailure: after a backoff, with a cap: failTurn); output already there (the
 *     process gone, another session, a non-account StopFailure): held with a continuation line. A process loss can lead the next delivery.
 *     A turn of a prompt ends at its LAST Stop: other Stop hooks (the user's, run in parallel with ours) can block a Stop ours let through,
 *     and the turn goes on under the same prompt_id. So a Stop leaves the gen idle with `stopped_prompt`,
 *     and any later hook event of that prompt in that gen re-opens the turn: M2 back to in_turn, the items done at that Stop back to bound
 *     (reason turn_continued). They end at the turn's next Stop like any bound item. An idle main is offered one item (it opens the turn); a busy main is never pushed to: its hook
 *     pulls queued items at the next verified main tool boundary (PostToolUse) or at Stop, and they are bound to that prompt at that moment.
 *     WO-177 一: WHETHER the main can take an item now is the status record's (canTake: its member state is idle); M2 says only HOW (offer to an idle gen,
 *     pull into a turn) and keeps the turn's edges. Held items stay queued and are offered the moment the record turns idle.
 * One writer: the tg daemon. Information (the digest) is never offered alone: it rides the next offer or pull.
 */
import { COUNTDOWN_MAX_MINUTES, countdownEnabled, type Countdown } from './lanes-countdown.ts'
import { alertKinds, callKinds, canWait, deadlineWindowStart, idleDelay, personOrHalt, renderGroups, sameMatter, waitForStop, waitLimit, wakeCounts, type Handoff, type WakeCounts } from './lanes-attention.ts'
import { checkMainTool, turnAppend, turnMark } from './lanes-turn-transcript.ts'
import { quotaTextAllowed } from './fleet-config.ts'
import type { Selection } from './lanes-queries.ts'
import type { Journal, Row } from './lanes-state.ts'
import type { Ob } from './lanes-events.ts'
import { undeliveredItems, undeliveredText, type UndeliveredItem } from './lanes-undelivered.ts'
import { BOUNDARY_MAIN_RULE, boundaryCardOn, decisionMainRule, decisionsOn, deferDecisionsOn, deferMainRule } from './lanes-boundary.ts'
import { genuineAssistantAfterFile } from './liveness.ts'
import { OPEN_WORK_REMINDER, taskListId, type OpenWorkStop } from './lanes-open-work.ts'

import { isNonPersonKind, type CallCheck, type CallWait } from './onsen-client.ts'
import { REG_SETTLE_MS, type Registry } from './onsen-status.ts'
import { hhmmTaipei, personCanProbe } from './usage-wall.ts'

// Older readers only deliver a targeted row to that exact session UUID. They
// must leave private notices queued until a reader can render their payload.
export const PRIVATE_MAIN_TARGET = 'main:private'
export type MailboxView = { lines: string[]; cards: number[] }
type DeliveryInfo = { mailbox?: MailboxView; mentions: { text: string; posts: string[] } | null }

export type MainWall = { walled: boolean; clearedMs: number | null; lastWallMs?: number | null; resets_at?: string | null }

export type Notif = { method: string; params: unknown }
export type ItemKind = 'joey' | 'peer' | 'alert' | 'digest' | 'handoff' | 'carry' | 'ledger_summary'
export type Via = 'tg' | 'inbox'
export type MainPhase = 'starting' | 'idle' | 'in_turn' | 'walled' | 'gone'
export type StopCommand = { from: string; message_id: string }
export type EndReason = 'asked' | 'killed' | 'exited' | 'replaced'
/** WO-215: SessionEnd reasons that end a session while its process goes on (Claude Code hooks: /clear, an in-session /resume) */
const SESSION_SWITCH: ReadonlySet<string> = new Set(['clear', 'resume'])
export const SESSION_START_WITH_CONTEXT: ReadonlySet<string> = new Set(['startup', 'clear', 'compact'])
type UndeliveredNotice = { at: number; items: UndeliveredItem[] }

import { callSenders, hasCallFrom, mayTakeItem, personMember, personMessage, type ItemRef } from './onsen-items.ts'
import { takeModeActive } from './onsen-take.ts'
import type { ItemReceiver, Outcome, ReportFields } from './onsen-receive.ts'
import { ACCOUNT_WALL, ResumeItems, resumeNotification, resumeText, type CutTurn, type ResumeLine } from './onsen-resume.ts'

/** A claimed Item carries its earlier quota refusal across daemon restarts. */
export function itemCanProbeWall(ref: ItemRef): boolean { return !ref.reason?.startsWith('usage_limit') }

export type MainEnv = {
  deliveryFailure?: (error:unknown)=>void
  takingItems?: () => boolean
  writeItem?: import('./onsen-item-writes.ts').ItemWriter
  writtenItemId?: (key: string) => string | undefined
  peerDelivery?: (session: string, meta?: Record<string, string>, refs?: ItemRef[], at?: number) => void
  itemReceiver?: () => ItemReceiver | undefined
  restartSession?: (retryPid?: number) => Promise<string>
  journal: Journal
  agent: string
  log: (level: 'info' | 'warn' | 'error', msg: string) => void
  /** write one notification into the MCP stream of main process `pid` on daemon `via`; true = written into a stream the SDK holds (false: no such stream, nothing offered) */
  offer: (notif: Notif, via: Via, pid: number) => Promise<boolean>
  /** the tg daemon's SDK transport holds a GET stream of process `pid` (an offer can be written): the one signal that a starting gen can take input */
  streamOpen: (pid: number) => boolean
  /** the information that rides a delivery (the digest): its text and its item fields (`events`: event id → the record version shown; `items`); null = nothing new */
  mailboxForDigest?: () => Promise<MailboxView> | null
  info: (mailbox?: MailboxView, wakes?: WakeCounts) => { text: string; fields: Record<string, unknown> } | null
  /** 1.59.37 (Epeius #202460): these items of a main turn an account wall cut were handed back (queued again): what their offer told the main is not
   *  told (lanes.ts cardsUntold: a digest's cards) */
  wallCut?: (items: Row[]) => void
  /** an item reached done */
  done: (item: Row) => void
  /** an item left done: its turn went on after the Stop that closed it (whatever `done` set is undone) */
  undone: (item: Row) => void
  /** One manual handoff for a cut batch. A review also has one delivery and a Joey report. */
  holdClosed?: (id: string, items: { row: Row; text: string }[], review?: boolean) => void
  /** a line to Joey from the router (push), with the rule that sent it; `events`: the M3 events the line is about (it meets their Joey line) */
  tellJoey: (text: string, rule: string, events?: string[]) => void
  /** Scheduled probe of the lanes' rate limit, when the router itself is doing the probing. */
  nextLaneProbe?: () => number | undefined
  /** delay before retrying a turn that failed with a non-account error */
  personRetryMs?: number // test clock only
  wallBackoff?: (kind: string, failures: number) => number
  /** WO-120: the agent's usage-wall state (usage_wall.py, read by usage-wall.ts) for the wall episode that began at `wallSinceMs`: 'walled' = the
   *  keeper probes outside the session, so no item is fed to the wall; cleared (clearedMs) = its probe (or a genuine turn) got an answer: one
   *  program offer per clear. A disconnected stream can still use the clear when it opens */
  usageWall?: (wallSinceMs: number) => MainWall | null
  callId?: (event: string) => string | undefined
  checkCall?: (id: string, why: CallWait, item: Row) => Promise<CallCheck>
  /** Persist the blocked receipt for a person's bound delivery, ordered with its other delivery facts. */
  blocked?: (item: Row, retryAfter: string | null) => void
  /** the session id the keeper launched (.lanes/main-expected), or a renew in progress */
  expectedSession: () => string[]
  registry?: Pick<Registry, 'mainForAdoption' | 'backgroundAgents'>
  watchLine?: () => Promise<string>
  modelRefused?: (sessionId: string) => boolean
  clearQuiet?: () => boolean
  /** a person's message the cleared conversation never read is that person's next message: it ends the pause */
  clearRelease?: () => void
  sessionRegistered?: (pid: number, sid: string, source: string | null, at: string, before?: string) => void
  restartNote?: (pid: number, sid: string) => string
  crawlHint?: (command: unknown) => string
  openWorkStop?: OpenWorkStop
  taskChecks?: { idle: (session: string) => boolean; scan: (session: string, list: string) => void }
  /** WO-205 (Chiron mesh-13475): the registry shows this agent's live main while M2 has no gen for REG_SETTLE_MS (`open`), or a gen registered
   *  (`clear`): a BTCC page alert to the connector's maintainer, relayed by the agent-inbox daemon with its mesh credential. Fire and forget */
  registryAlert?: (a: { state: 'open' | 'clear'; session?: string; pid?: number; why?: string }) => void
  /** 002v: the accepted main's session id is the expected one from now on (.lanes/main-expected): a /clear's new session survives a restart */
  expect?: (sid: string) => void
  pidAlive: (pid: number) => boolean
  /** a SessionStart that is not the main was refused */
  refused: (sid: string, pid: number | null, reason: string) => void
  /** the main process changed (the MCP sessions of the old one lose the main's tools) */
  genChanged: (pid: number | null) => void
  /** the limit-menu pane read (a TUI state no hook reports): a sentence for Joey, or null. drive = choose the option that waits or continues (the
   *  walled main's probe: a menu it is parked on is dealt with before anything is offered to it) */
  menu?: (drive?: boolean) => Promise<{ text: string; asks: boolean } | null>
  /** the registration context an accepted main gets */
  context: (agent: string, sid: string) => string
  /** PL7 (M4): an item is owed to the main (offered, pulled; the wake) only while it carries an open M3 main obligation (lanes.ts). Without it: every
   *  item but the digest (a unit of M1 alone) */
  owed?: (item: Row) => boolean
  /** 002q (M3), 002w (B): of these events, what the main still owes on each (a Joey line, a peer's answer, a scheduler receipt: handed to it, or open on
   *  what it owns), the rule the lane stop applies to a lane: the Stop check's facts, one entry per event, `owes` naming each */
  mainOwed?: (events: string[], prompt?: string) => Array<{ id: string; messageId?: string; from: string; text: string; owes: string[]; kinds?: string[] }>
  /** the memory gate's facts (M3): the open Joey-sourced proposals, and whether a curator lane holds the write right */
  memory?: () => { proposals: Array<{ id: string; ts: string; lane: string; text: string }>; curator: boolean }
  /** 002v (C04): of these events, the senders of those the router's thread gate stopped (the event record's `stop`): the main's answer to them
   *  in the turn that took the stop in is the last line of that conversation, so the router marks it no_reply ("不用回" is the router's) */
  stoppedPeers?: (events: string[]) => string[]
  /** 002w (D): a tool call of the main went through (its PostToolUse): the daemon meets what it completed (a scheduler receipt) */
  toolDone?: (name: string, input: any, response: string, error: boolean, exitCode?: number) => void
  /** 002w (D): a tool call of the main the daemon refuses before it runs (a scheduler run completed twice): the hook's deny reason, or null */
  toolGate?: (name: string, input: any) => string | null | Promise<string>
  /** lanes-golive (C3): items the main's turn took in (bound: offered and opened a turn, or pulled at a boundary): with lanes on this is the one evidence
   *  that the main has a delivery (the fleet's transcript receipt is not read for it), e.g. a scheduler run's start receipt */
  bound?: (items: Row[]) => void
  /** Record ownership using the transaction's bound rows, before any wake or observer. */
  recordPeerClaims?: (bound: Row[]) => void
  /** WO-128 (item 9): M1 offered an idle (or walled, its probe) main an item: one wake of the main */
  woke?: (item: Row, o: { gen: string; probe: boolean }) => void
  /** WO-128 (item 4): what waits on the main's decision in its mailbox, as lines for the context the main gets back (registration, a resumed main's first
   *  prompt, after a compaction); '' = nothing to add */
  mailbox?: () => Promise<string>
  /** WO-177 一 (Chiron's ticket; Joey TG chiron:2485, 2515): the status record's member state now, as decideWake reads it (lanes.ts memberNow: statusOf's
   *  state through the screen judge, its detail's walled / compacting as states of their own). It is the one answer to 「can the main take an item now」
   *  (canTake: 'idle', which takes in idle with background and interrupted). null: no status record here (Onsen step 3 off): M2's phase answers */
  memberState?: () => string | null
  /** WO-181 (Chiron): the unread mentions of this agent in Onsen (onsen-mentions.ts), fetched when a delivery is about to go to the main, as one block that
   *  rides with the digest (the same place, the same go); resolves null: none, or Onsen did not answer in time. Returns null at once when switched off
   *  (nothing is awaited: the delivery goes exactly as without it). Never wakes the main by itself */
  mentions?: () => Promise<{ text: string; posts: string[] } | null> | null
  /** WO-181: the delivery carrying these mention posts reached the main (offered into its session, or pulled into its turn): they are marked read */
  mentionsDelivered?: (posts: string[]) => void
  /** WO-201: the ms of the first genuine assistant record the transcript `path` has after `sinceMs` (0: none; null: cannot tell). Default: liveness.ts
   *  genuineAssistantAfterFile (the fleet's one predicate). Tests pass real transcript files; this is the seam, not a second definition */
  genuineAfter?: (path: string, sinceMs: number) => number | null
}

export type MainEvent = {
  event: string; session_id?: string; prompt_id?: string; pid?: number; transcript_path?: string; source?: string
  tool_use_id?: string; has_agent_id?: boolean; has_agent_type?: boolean
  /** Delivery ids outside the text of a task notification, when the prompt contains one. */
  channel_dids?: string[]
  stop_hook_active?: boolean; task_list_id?: string
  error?: string; tool_name?: string; tool_timeout_ms?: number; tool_input?: any; tool_brief?: Record<string, string>; tool_response?: string; tool_error?: boolean; tool_exit_code?: number; dids?: string[]; phase?: 'check' | 'owed' | 'final'; owed_mids?: string[]; reason?: string
  /** 002r: the event fired inside a subagent of the main (the hook input's agent_id): not the main's turn */
  sub?: boolean
  /** 1.59.40 (Chiron #203028): main-hook.py's description of a SessionStart that came with no source (its input's keys, the process's parent): logged */
  diag?: Record<string, unknown>
}
/** PL5: the turn the main's aids judge, from M1/M2 (they read no transcript): its prompt, when it and the turn before it started, the items bound to
 *  it (the digest's content is the digest), and its tool calls with their results (main-hook.py posts every PostToolUse) */
export type Turn = { prompt_id: string; started_at: string | null; prev_started_at: string | null
  items: Array<{ id: string; kind: string; content: string; user: string }>; calls: Array<{ name: string; input: any; result: string; error: boolean }> }
type AidItem = { mid: string; kind: string; user: string; no_reply: boolean; system: boolean; body: string }
export type MainReply = { item_stop?: 'check' | 'done'; accepted?: boolean; additionalContext?: string; block?: string; turn?: Turn; proposals?: unknown[]; curator?: boolean
  items?: AidItem[]; outputs?: Output[]; context?: { items: AidItem[]; outputs: Output[] }; mark_no_reply?: string; mark_reply_to?: string; deny?: string }
type Output = { to: string; reply_to: string; text: string }

/** Silence allowed by an open tool's own deadline, including its completion margin. */
export function toolSilenceMs(declared: unknown, takeTool?: string): number {
  const mcp = takeTool?.startsWith('mcp__')
  const timeout = Number(declared ?? (mcp ? process.env.MCP_TOOL_TIMEOUT : undefined))
  if (Number.isFinite(timeout) && timeout > 0) return Math.round(timeout * 1.25)
  // These calls can be working off-process without emitting stream output until the result.
  return mcp || takeTool === 'WebFetch' ? Infinity : 0
}

const num = (k: string, d: number): number => { const n = Number(process.env[k] ?? d); return Number.isFinite(n) ? n : d }
/** 疑似卡死: a gen that owes a hook event (a turn open, or an offer unbound) has sent none for this long */
export let MAIN_STUCK_MS = num('LANES_MAIN_STUCK_MS', 600_000)
/** WO-164: how long a batched item waits for a delivery before it leads one itself (LANES_DEFER_MAX_WAIT_S, the cards' batch window; 0 = no limit) */
/** v2 take: how far apart two idle readings of the status record settle a released resume input (statusIdle; never a turn's end since 1.59.31) */
export let MAIN_IDLE_CONFIRM_MS = num('LANES_MAIN_IDLE_CONFIRM_MS', 4_000)
export const __setMainIdleConfirmMs = (ms: number): void => { MAIN_IDLE_CONFIRM_MS = ms }
export const batchWaitMs = (): number => { const n = num('LANES_DEFER_MAX_WAIT_S', 2700); return n > 0 ? n * 1000 : 0 }
export const __setMainStuckMs = (ms: number): void => { MAIN_STUCK_MS = ms }
/** 002x: the offer's own bound. An idle gen binds an offer within two seconds (1,304 offers of 002v and 002w: the slowest took 1.6 s); one still
 *  unbound after this long was lost on the client side (002w r1 A05, r2 I04: written half a second after the gen's stream opened, never bound, and
 *  it waited for the stuck episode: MAIN_STUCK_MS, ten minutes outside the lab). It is written once more, and nobody is told */
export let OFFER_LEASE_MS = num('LANES_OFFER_LEASE_MS', 20_000)
export const __setOfferLeaseMs = (ms: number): void => { OFFER_LEASE_MS = ms }
/** WO-157c (Chiron, WO-157 15:25Z, his words): the line in front of an item whose turn was interrupted (Esc, or a turn that never ended normally) when it
 *  reaches the main again */
export const INTERRUPTED_LINE = '〔這一則你做到一半被中斷了（有人在你的畫面按了 Esc，或那一回合沒有正常結束）。中斷之後 Joey 說了新的，就照新的。沒有說，就回寄件人一句停在哪一步，不要自己把被中斷的動作重做一次。〕'
/** WO-209: a bound item with known output status gets one more delivery after a process loss or session change. */
export const CUT_REOFFERS = 1
/** WO-201 (point 4, inventory L5): the failed turns (a StopFailure that is not an account kind: server_error, an overload, unknown) an item may have
 *  before it is parked and the stuck path takes it. Between two, it waits wallBackoff(err, n): the main wall's own base for these kinds (LANES_WALL_PROBE_MS,
 *  300 s), not the next 5-second pump */
export let MAIN_FAIL_MAX = num('LANES_MAIN_FAIL_MAX', 3)
export const __setMainFailMax = (n: number): void => { MAIN_FAIL_MAX = n }
const BODY_MAX = 4000
const REVIEW_PREVIEWS = 30
const LEGACY_REVIEW_MS = 60 * 60_000
// Before the first registration there is no pid to own an undelivered episode. This M2 row is always gone.
const UNREGISTERED = 'unregistered'
/** the first words of an event's text (the Stop check names each event it holds the turn for) */
const firstWords = (t: string): string => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > 30 ? `${s.slice(0, 30)}…` : s }
const WALL_WORD: Record<string, string> = { rate_limit: '模型額度用完了', authentication_failed: '模型登入失效', billing_error: '模型帳務出錯', account_on_hold: '模型帳號被暫停',
  oauth_org_not_allowed: '模型帳號不被允許', cloud_credential_error: '模型憑證出錯' }


// Mailbox cards name the letter directly. A pushed letter carries its number
// as btcc_msg_id, except when a take claim provides the original mail_id.
export function deliveryMailId(r: Row, event?: Row): string | undefined {
  const m = r.notif?.params?.meta
  const id = m?.mail_id ?? r.onsen_items?.[0]?.mail_id ?? (m?.line === 'mail' ? m.btcc_msg_id : undefined)
    ?? event?.mail_id ?? /^mail-(\d+)$/.exec(r.event)?.[1]
  return id != null ? String(id) : undefined
}

export type MainApi = ReturnType<typeof createMain>
/** one M1 + M2 per lanes instance (the tg daemon has one; tests load several) */
export function createMain(E: MainEnv) {
  let cur: string | null = null                           // the live gen (id = pid as text)
  let registryGap: { since: number; told: boolean } | null = null
  let registryAlertOpen: boolean | null = null              // WO-205: the registry alert is open; null = not known since this daemon started
  type TurnCursor = { turn_mark: ReturnType<typeof turnMark>; interrupted_uuid: string | null; turn_since: number }
  const cursors = new WeakMap<Row, TurnCursor>() // volatile read position for each gen's current turn
  function startCursor(g: Row, marker: string | null = null): TurnCursor {
    const cursor = { turn_mark: turnMark(g.transcript_path), interrupted_uuid: marker, turn_since: Date.now() }
    cursors.set(g, cursor)
    return cursor
  }
  const lastEventAt = new Map<string, number>()          // gen → ms of its last hook event (silence = the stuck rule)
  /** 1.59.38: prompt ids this daemon life saw a hook event of (a turn it watched run; a restart starts empty) */
  const seenPrompts = new Set<string>()
  const toolBound = new Map<string, number>()            // gen → permitted silence while its tool is in flight
  const pendingEnd = new Map<string, EndReason>()        // gen → why it is about to end (asked: /restart; replaced: /main renew)
  const outputs = new Map<string, Output[]>()            // prompt id → the reply / send_to_agent calls of that turn (answered gate)
  const calls = new Map<string, Turn['calls']>()          // prompt id → every tool call of that turn with its result (the summary gate)
  const starts = new Map<string, { prompt: string; at: string; prev: string | null }>()   // gen → its running turn's start, and the start of the turn before
  const openTools = new Map<string, { name: string; input: any; at: string }>()   // WO-148 (item 3): gen → the tool its turn has open now (PreToolUse → PostToolUse)
  // 002v (002s r2 G02, u002s-G02-s2-r2-20261119-221622): gen → the work its turns carry on: the items of the last turn that took any in, and every
  // output since. A turn that takes in nothing (a background task's notification opened it, Claude Code starts it on its own) continues that work:
  // the last-words check reads the work's messages and outputs for it (that turn ended on Joey's 194, never sent, and had no items to ask about).
  // 002w (B): the work keeps its item ids and their event ids, so every per-turn duty of such a turn reads them (turnWork).
  const work = new Map<string, { items: AidItem[]; outputs: Output[]; ids: string[]; events: string[] }>()
  /** the stuck episode: a live gen silent too long; or (002w E) `undelivered`: owed items nobody could take (no live gen, or one that cannot be offered them) */
  let stuck: { gen: string | null; prompt: string | null; at: number; undelivered?: boolean } | null = null
  let offering = false
  // A final Stop can arrive during an awaited stream write. Its cleared guard must stay cleared.
  let finalStops = 0
  let localResumeInFlight: CutTurn | undefined
  let pumpPending = false
  let itemAlarm = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDue = Infinity
  // The 20-second unbound claim must not expire between the 15-second
  // deadline and a slow periodic tick. Wake only at the next release.
  function armRetry(at: number) {
    if (stopped || at <= Date.now() || at >= retryDue) return
    if (retryTimer) clearTimeout(retryTimer)
    retryDue = at
    retryTimer = setTimeout(() => {
      retryDue = Infinity
      if (stopped) return
      for (const r of items(r => r.state === 'queued' && r.onsen_items && r.fail_retry_at)) armRetry(r.fail_retry_at)
      void pump('own')
    }, Math.max(0, at - Date.now()))
  }
  let stopped = false
  let active = 0
  const drains: (() => void)[] = []
  // Calling pump while it is offering returns immediately. Shutdown needs
  // the original pass (including an awaited inbox lookup or offer) to exit.
  function stop(): Promise<void> {
    stopped = true
    if (retryTimer) clearTimeout(retryTimer)
    pumpPending = false
    if (timer) clearTimeout(timer)
    return active ? new Promise(resolve => drains.push(resolve)) : Promise.resolve()
  }
  function finished() {
    if (!--active) for (const drained of drains.splice(0)) drained()
  }
  async function track(pass: () => Promise<void>) {
    if (stopped || J().failed) return
    active++
    try { await pass() }
    catch (e) {
      // Fatal storage errors have already disabled this Journal and queued
      // the router's alert. Don't reject a fire-and-forget pump as well.
      if (!stopped && !J().failed) throw e
    } finally { finished() }
  }
  let seq = 0
  let restoredThrough = 0
  let nextTaskScan = 0

  const J = (): Journal => E.journal
  // After an external success, even a non-corrupting SQL rejection needs
  // operator attention. Stop the router without poisoning healthy readers.
  function recordDelivery(record:()=>void, received = ()=>true) {
    try { record() }
    catch (e) {
      if (received() && !J().failed) {
        J().fail(e)
        E.deliveryFailure?.(e)
      }
      throw e
    }
  }
  // An Item receipt changes the journal version, but does not change the main's ability to accept an offer.
  const resumeWrites = new WeakMap<Row, number>()
  const deliveryVersion = (g: Row): number => g.version - (resumeWrites.get(g) ?? 0)
  const takingItems = E.takingItems ?? (() => takeModeActive(E.itemReceiver?.()?.mode))
  const resumes = new ResumeItems(latestMain, entries => {
    const g = latestMain()
    const row = J().write('main', g?.id ?? UNREGISTERED, g?.state ?? 'gone', { resume_items: entries.length ? entries : null })
    if (row) resumeWrites.set(row, (resumeWrites.get(row) ?? 0) + 1)
  }, () => takingItems() ? E.itemReceiver?.() : undefined, resumeDelivered, id => items(r => (r.state === 'offered' || r.state === 'queued' && (r.resume_input_gen || inFlight.has(r.id)))
    && r.onsen_items?.[0]?.onsen_item_id === id).length > 0, (id, reason) => {
    for (const r of items(r => r.state !== 'done' && r.onsen_items?.[0]?.onsen_item_id === id)) closeItem(r, { reason })
  }, () => { void pump('resume-ready') }, write => E.writeItem?.(write), key => E.writtenItemId?.(key))
  // S4 owns cannot_move/recovered, parked/cancelled and choose for take members.
  const tellJoey: MainEnv['tellJoey'] = (...args) => { if (!takingItems()) E.tellJoey(...args) }
  function retryRestart(g: Row, error: unknown): void {
    E.log('warn', `lanes: main ${g.id} restart after ${g.item_restart}: ${error}; will retry`)
    setMain(g, g.state as MainPhase, { item_restart_retry: g.item_restart, item_restart: null })
  }
  async function restartForReport(g: Row, reason: 'stuck' | 'usage_limit_probe', now = Date.now()): Promise<void> {
    if (g.item_restart || !E.restartSession) return
    // The wrapper may already have reused the tmux name. Keep the last attempt time until this PID's generation ends.
    const retryPid = g.item_restart_at != null || g.item_restart_retry ? Number(g.pid) : undefined
    setMain(g, g.state as MainPhase, { item_restart: reason, item_restart_at: now, item_restart_retry: null })
    try { await E.restartSession(retryPid) }
    catch (err) {
      if (currentGen() === g && g.item_restart === reason && g.item_restart_at === now && E.pidAlive(Number(g.pid))) retryRestart(g, err)
    }
  }
  // The secondary Stop check must also honor a peer answer explicitly waived by the main.
  function peerExempt(event?: Row): boolean {
    return event?.peer_reply === 'none' || !!event?.obligations?.some((o: Ob) =>
      o.kind === 'peer' && o.level === 'answer' && o.state === 'waived' && o.by === 'handoff_done')
  }
  const aidItem = (r: Row): AidItem => { const m = metaOf(r.notif); return { mid: m.message_id || m.btcc_msg_id || r.id, kind: m.message_id ? 'tg' : m.btcc_msg_id ? 'mesh' : 'sys',
    user: String(m.user ?? ''), no_reply: m.no_reply === 'true' || peerExempt(J().get('event', r.event)),
    system: m.user === 'lanes' || r.kind === 'handoff' || r.kind === 'carry', body: contentOf(r).slice(0, BODY_MAX) } }
  // A wake is a successful stream offer led by a handoff. A retry that actually writes is
  // another wake. Riders, hook pulls, failed writes and enqueue decisions never increment it.
  let wakeTimes: number[] = []
  const handoffWakes = (now = Date.now()) => wakeCounts(wakeTimes, now)
  /** boot: pick the live gen after journal.load */
  function initMain(): void {
    cur = null; registryGap = null; registryAlertOpen = null; stuck = null; offering = false; takeSince = null; hookOut.clear()
    lastEventAt.clear(); pendingEnd.clear(); outputs.clear(); calls.clear(); starts.clear(); work.clear(); openTools.clear(); seenPrompts.clear()
    // Completed handoffs also count. Keep only recent timestamps across restart.
    const boot = Date.now()
    wakeTimes = J().handoffWakes(boot - 3600_000)
    const live = J().pending('main')
    // Recover interrupted writes before migrating old receipts, including those the previous daemon retired.
    for (const batch of items(r => r.review_ids && r.state === 'queued')) groupMembers(batch)
    const receiver = E.itemReceiver?.()
    restoreCutReplies(boot, !!receiver)
    // Retire the old local offer before a fresh Core claim can enter the queue.
    if (receiver) for (const r of items(r => ['queued', 'offered', 'bound'].includes(r.state) && r.onsen_items?.length)) {
      // Older daemons queued a second delivery for a cut that still has a local binding.
      // Let the first peek retake it, without reporting a second cut on the expired claim.
      const ref = r.onsen_items.length === 1 && r.onsen_items[0]
      if (r.state === 'queued' && ref?.reason === 'cut' && receiver.claims.recoverQueuedCut(ref)) {
        closeItem(r, { reason: 'cut_retake', gen: null })
        continue
      }
      const cut = receiver.report(r.onsen_items, 'cut')
      if (cut || r.state !== 'queued') closeItem(r, { reason: 'daemon-restart', gen: null })
    }
    for (const g of live.slice(0, -1)) endGen(g, 'replaced')            // only one gen can be live
    const g = live[live.length - 1]
    if (g) {
      cur = g.id
      lastEventAt.set(g.id, Date.now())
      if (g.session_id) retireStaleTaskChecks(String(g.session_id))
      if (receiver && (g.item_restart || g.item_restart_retry || g.item_restart_at != null))
        setMain(g, g.state as MainPhase, { item_restart: null, item_restart_retry: null, item_restart_at: null })
      // A restart observes only records appended after this daemon started.
      if (g.state === 'in_turn' || g.interrupted_prompt) startCursor(g, g.interrupted_uuid)
    }
    // A previous daemon may have collected a batch notice in the last minute before the upgrade.
    const notice = latestMain()?.undelivered_notice
    if (notice?.items.some((it: { reason: string }) => it.reason === 'batch')) {
      const items = notice.items.filter((it: { reason: string }) => it.reason !== 'batch')
      recordUndelivered(items.length ? { undelivered_notice: { at: notice.at, items } } : { undelivered_notice: null, undelivered_since: null })
    }
    const at = latestMain()?.undelivered_since
    if (at != null) stuck = { gen: cur, prompt: null, at, undelivered: true }
    for (const r of items(r => r.state === 'queued' && r.onsen_items && r.fail_retry_at)) armRetry(r.fail_retry_at)
    armCountdown(items(r => r.countdown && r.state === 'queued').at(-1))
    resumes.restoreLines(J())
    restoredThrough = J().lastMessage
    seq = J().messageCount
  }

  // ------------------------------------------------------------------ M2 queries (everything else asks these)
  function currentGen(): Row | null { return cur ? J().get('main', cur) ?? null : null }
  function latestMain(): Row | undefined { return currentGen() ?? J().lastMain ?? J().get('main', UNREGISTERED) }
  function mainPid(): number | null { const g = currentGen(); return g ? Number(g.pid) : null }
  function mainPhase(): MainPhase { return (currentGen()?.state as MainPhase) ?? 'gone' }
  /** WO-132 (item 3): when the main's running turn started (this daemon saw its first hook event), or null (not in a turn, or begun before this daemon) */
  function turnStart(): string | null { const g = currentGen(); const st = g ? starts.get(g.id) : undefined; return g && g.state === 'in_turn' && st && st.prompt === g.prompt_id ? st.at : null }
  /** WO-148 (item 3): the tool the main's running turn has open now (name, input, since when), or null; seen by this daemon's hooks only */
  function openTool(): { name: string; input: any; at: string } | null {
    const g = currentGen()
    return g && g.state === 'in_turn' && g.tool_open ? openTools.get(g.id) ?? null : null
  }
  /** the main is there: a live gen that is not walled */
  function mainUp(): boolean { const p = mainPhase(); return p === 'idle' || p === 'in_turn' || p === 'starting' }
  function mainSession(): { session_id: string; pid: number; transcript_path: string } | null {
    const g = currentGen()
    return g ? { session_id: String(g.session_id ?? ''), pid: Number(g.pid), transcript_path: String(g.transcript_path ?? '') } : null
  }
  /** the main's process is about to end for this reason (/restart and /kill_stuck: asked; /main renew: replaced) */
  function markEnd(reason: EndReason, command?: StopCommand, signalOnly = false): void {
    const g = currentGen()
    if (g && command && g.prompt_id) J().write('main', g.id, g.state, { stop_command: { ...command, prompt: g.prompt_id } })
    if (cur && !signalOnly) pendingEnd.set(cur, reason)
  }
  // WO-215 (3): while the daemon switches the main's session for a person (it interrupted the turn, Joey msg 1572), M1 offers nothing: what waits
  // goes to the session he switched to. Released by that session's start, or by the switch itself when it ends either way
  let offersHeldUntil = 0
  function holdOffers(ms: number): void { offersHeldUntil = ms > 0 ? Date.now() + ms : 0; if (ms <= 0) void pump() }

  // ------------------------------------------------------------------ WO-177 一: can the main take an item now (the status record)
  /** the status record's member state now (null: no record here) */
  function member(): string | null { try { return E.memberState?.() ?? null } catch { return null } }
  /** since when the status record has said, without a break, that gen `gen` can take an item (ms). The offer's lease and the untaken items' clock count
   *  only this time (null: it does not say so now, or there is no record) */
  let takeSince: { gen: string; at: number } | null = null
  /** the one answer to 「can the main take an item now」 (WO-177 一): the status record says idle (idle with background and interrupted included). The
   *  offer, its lease and the stuck alarms ask this; M2's phase only says HOW an item reaches the main (an idle gen is offered one, which opens its turn;
   *  a gen in a turn pulls at its next tool boundary or Stop) and keeps the turn's edges. No record here (Onsen step 3 off): M2 idle, as before */
  function canTake(g: Row, now = Date.now()): boolean {
    const m = member()
    if (m == null) { takeSince = null; return g.state === 'idle' }
    if (m !== 'idle') { takeSince = null; return false }
    if (!takeSince || takeSince.gen !== g.id) takeSince = { gen: g.id, at: now }
    return true
  }
  /** WO-200: M2 can still say walled after the keeper cleared, or be idle when the keeper first reports a wall. */
  function wallDelivery(g = currentGen()) {
    const wall = E.usageWall?.(Date.parse(String(g?.wall_since ?? '')) || 0)
    const refused = Number(g?.wall_refused_at ?? 0)
    const observed = g?.wall_clear_at as number | null | undefined
    const clear = wall?.walled ? null : wall?.clearedMs != null && wall.clearedMs >= refused ? wall.clearedMs : observed ?? null
    const probe = g?.state === 'walled' && (clear ?? 0) > Number(g.uw_clear_used ?? 0)
    const active = !!wall?.walled || (g?.state === 'walled' && !probe) || member() === 'walled'
    // the pace of a probe counts from the latest refusal: the keeper's, a refused offer's, or the main's own StopFailure that walled this gen
    const last = Math.max(wall?.lastWallMs ?? 0, refused, g?.state === 'walled' ? Date.parse(String(g?.wall_since ?? '')) || 0 : 0)
    return { active, person: active && personCanProbe(last || null), clear, probe }
  }
  const accountFailure = (reason: unknown): boolean => typeof reason === 'string' && reason.startsWith('stop_failure:') && ACCOUNT_WALL.has(reason.slice('stop_failure:'.length))
  const accountCut = (r: Row): boolean => heldCut(r) && accountFailure(r.cut_by)
  /** the process (gen) of the main whose wall refused this item; null: never refused, or refused before 1.59.46-p1 recorded it */
  const refusedBy = (r: Row): string | null => (accountFailure(r.reason) || accountCut(r)) && r.wall_gen != null ? String(r.wall_gen) : null
  /** Joey TG 9392 (12-12 01:15 台北): 「額度上限禁止擋我打字給他們的路…你只能警告和紀錄有沒有被他們已讀」. A person's own message goes into the
   *  session at once whatever the wall says: no pace, no waiting for a clear. The night it was written for: his 00:50:38 message sat 53 s behind the
   *  one-probe-a-minute pace, and both of his messages, refused once by the old process, sat another 49 s after the main had already been restarted on
   *  an account with quota (restart 00:52:38, offered 00:53:27, only when the keeper's probe cleared). One that this very process already refused is
   *  not typed in again and again: it goes in again when the process is another one (a restart: another account or model may be under it) or at the
   *  clear, and he is told it was refused. */
  function personNow(r: Row, g = currentGen()): boolean {
    if (r.kind !== 'joey') return false
    if (r.onsen_items && !r.onsen_items.every((ref: ItemRef) => mayTakeItem(ref, 'usage_limit') && itemCanProbeWall(ref))) return false
    if (!(accountFailure(r.reason) || accountCut(r))) return true
    const by = refusedBy(r)
    return by != null && !!g && by !== String(g.id)
  }
  // A screen waiting for input is a menu or a permission question. A stale busy
  // record is not. Keep canTake for programs, the lease and the stuck watch.
  const pastRecord = (r: Row, g: Row) => personNow(r, g) && member() !== 'waiting'
  /** An item already refused or interrupted by this wall waits for the clear. A person's own message never waits (personNow). */
  function wallAllows(r: Row, wall: ReturnType<typeof wallDelivery>, probe = false, g = currentGen()): boolean {
    if (r.cut_by === 'gen_end' && !accountFailure(r.reason)) return !wall.active
    if (!wall.active || probe) return true
    if (personNow(r, g)) return true
    // A queued refusal from an older journal only carries its stop_failure reason.
    const refused = accountFailure(r.reason) || accountCut(r)
    // A fresh item can probe at the person's pace. A taken Item that this wall already
    // refused waits for a clear, including when its refusal was recorded before this boot.
    return wall.person && !refused && (!r.onsen_items || r.onsen_items.every(itemCanProbeWall))
  }
  /** WO-177 一: mainCanTake() for the live gen (false: no gen) */
  function mainCanTake(): boolean { const g = currentGen(); return !!g && canTake(g) }
  /** WO-177 一: what M1 does with an item for the main now: 'offer' (an idle gen the record says can take one), else why it waits: M2's phase (in_turn: it
   *  pulls at its next boundary; walled; starting; gone) or, for an idle gen, the record's member state (waiting, walled, compacting, busy, …) */
  function deliveryNow(): string {
    const g = currentGen()
    if (!g) return 'gone'
    if (g.state !== 'idle') return String(g.state)
    return canTake(g) ? 'offer' : member() ?? String(g.state)
  }
  /** WO-177 一: the status record changed (lanes.ts mainStatusChanged, at each record server.ts hands out whose member state or interruption differs): an
   *  item held while the main could not take it is offered at that moment, not at the next tick */
  function statusChanged(clearedMs?: number | null): void {
    if (J().failed) return
    takeEpoch++                                                             // 1.59.40: a handed-back row may be claimed again
    const g = currentGen()
    // The keeper timestamps a clear to whole seconds. Preserve an observed transition even when
    // the local refusal has milliseconds in that same second, and after the keeper file ages out.
    if (g?.state === 'walled' && clearedMs != null && clearedMs >= Math.floor(Number(g.wall_refused_at ?? 0) / 1000) * 1000) {
      J().write('main', g.id, 'walled', { wall_clear_at: clearedMs })
    }
    if (g) {
      canTake(g)
      for (const r of items(r => r.state === 'queued' && r.missed_state && r.missed_state !== deliveryNow())) J().write('msg', r.id, 'queued', { missed_state: null })
    }
    void pump(clearedMs != null ? 'wall-clear' : undefined)
  }

  // ------------------------------------------------------------------ M1
  let didSeq = 0
  const newId = (): string => `m-${Date.now().toString(36)}-${(++didSeq).toString(36)}`
  // Queue operations never need completed deliveries. A continuing turn,
  // resume or history lookup selects its own completed rows explicitly.
  const items = (pred: (r: Row) => boolean): Row[] => J().pending('msg', pred)
  const forPrompt = (p: string, pred: (r: Row) => boolean) => J().rows('msg', pred, { prompt: p })
  const itemCount = (rs: Row[]): number => rs.filter(r => r.kind !== 'digest').length
  const unsettled = (g: Row, p?: string): Row[] => items(r => (r.state === 'offered' || r.state === 'bound') && r.gen === g.id && (!p || r.prompt_id === p))
  const metaOf = (n: Notif): Record<string, string> => (((n?.params ?? {}) as any).meta ?? {}) as Record<string, string>
  // WO-S10: the wake itself is an ordinary owed carry. Its folded row is the clock,
  // including after a session switch. The timeout only nudges the usual delivery pump.
  let alarm: Row | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerAt = Infinity
  // Reuse the handoff's original clock. Mail can enter the one-hour window
  // after it was queued, including while the main is idle.
  function countdownLimit(r: Row, event = r.event && J().activeRow('event', r.event)): number {
    let deadline = r.attention?.deadline ?? Infinity
    const readBy = event?.mail_read_by ?? event?.body_deadline?.at
    if (readBy) {
      const at = Date.parse(readBy)
      if (at < deadline) deadline = at
    }
    for (const ref of r.onsen_items ?? []) {
      if (ref.kind !== 'mail' || !ref.deadline) continue
      const at = Date.parse(ref.deadline)
      if (at < deadline) deadline = at
    }
    return Math.min(waitLimit(r.attention), deadlineWindowStart(deadline), r.wake_at ?? Infinity)
  }
  function armCountdown(row?: Row): void {
    if (stopped) return
    if (timer) clearTimeout(timer)
    alarm = row
    if (!row) return
    // A journal written before the cap changed can still have a longer wait.
    const limit = row.countdown.start + COUNTDOWN_MAX_MINUTES * 60_000
    if (row.countdown.until > limit) J().write('msg', row.id, 'queued', { countdown: { ...row.countdown, until: limit } })
    const now = Date.now()
    timerAt = row.countdown.until
    if (timerAt <= now) return
    for (const r of items(r => r.state === 'queued' && r !== row && owed(r))) {
      const at = countdownLimit(r)
      if (at > now && at < timerAt) timerAt = at
    }
    // An item's release leaves the alarm queued. Arm the next boundary
    // before pumping so a busy or unavailable main cannot lose the wake.
    timer = setTimeout(() => {
      armCountdown(alarm)
      void pump('own')
    }, Math.max(0, timerAt - Date.now()))
    timer.unref()
  }
  function countdown(now = Date.now()): Countdown | undefined {
    return alarm?.state === 'queued' && alarm.countdown.until > now ? alarm.countdown : undefined
  }
  function endCountdown(): boolean {
    const c = countdown()
    if (!c || !alarm) return false
    if (timer) clearTimeout(timer)
    const { notif } = alarm
    J().write('msg', alarm.id, 'queued', { countdown: { ...c, until: Date.now() },
      notif: { ...notif, params: { ...notif.params, content: `倒數提前結束：在等 ${c.waiting_for}` } } })
    void pump('own')
    return true
  }
  function interruptsCountdown(r: Row, now = Date.now()): boolean {
    const meta = metaOf(r.notif)
    const event = r.event && J().activeRow('event', r.event)
    const person = (kind: unknown) => kind === 'guest' || kind === 'human'
    const refs: ItemRef[] = r.onsen_items ?? []
    const program = isNonPersonKind(meta.from_kind) || refs.some(ref => ref.kind === 'message' && isNonPersonKind(ref.from_kind))
    const kinds = [r.kind, event?.item_kind, meta.kind, event?.class, event?.call?.kind, ...refs.map(ref => ref.kind)]
    if (person(event?.from_kind) || person(meta.from_kind) || person(r.queue_sender?.from_kind)
        || refs.some(ref => personMessage(ref) || person(ref.from_kind))
        || [...kinds, r.source_kind].some(k => personOrHalt.has(k) && !(program && k.startsWith('joey')))) return true
    if (event?.express || contentOf(r).includes('【特急】') || event?.text?.includes('【特急】')
        || privateNotices.get(r.event)?.includes('【特急】')) return true
    if (now >= countdownLimit(r, event)) return true
    if (kinds.includes('call') || event?.call?.kind === 'peer_call') return true
    if (r.attention) return r.attention.interruptCountdown ?? (r.attention.urgency === 'now')

    // The router normalizes page to call. Prefer the actual line and Item over
    // the inferred peer_call used for legacy pushes and program messages.
    const line = event?.line ?? meta.line ?? meta.tier
    if (line === 'mail' || line === 'feed' || kinds.includes('mail') || kinds.includes('peer_mail') || kinds.includes('feed')) return false
    if (r.interruptCountdown || kinds.some(k => alertKinds.has(k)) || r.source_kind === 'alert') return true
    if (kinds.includes('board') || r.source_kind === 'board') return false
    if (line === 'call' || line === 'page' || kinds.some(k => callKinds.has(k))) return true
    // no_reply suppresses only the inferred Call of a legacy notice.
    return !event?.no_reply && meta.no_reply !== 'true' && !event?.item_kind && !refs.length && !program && callKinds.has(r.source_kind)
  }
  const heldForCountdown = (r: Row, now = Date.now()) => !!countdown(now) && (r === alarm || !interruptsCountdown(r, now))
  /** queue an item for the main. `target` = only the gen with this session id may take it (a renew brief is for the new main). */
  function enqueue(kind: ItemKind, notif: Notif, o: { via?: Via; event?: string | null; target?: string; fields?: Record<string, unknown>; batched?: boolean } = {}): string {
    const id = newId()
    const params = { ...((notif.params ?? {}) as Record<string, unknown>) }
    params.meta = { ...metaOf(notif), did: id }
    const g = currentGen()
    clearGate(g)                                                            // what waited before a person's /clear is marked before this one joins the queue
    // A take Item returns through Onsen after reassignment. Its original event is also
    // the source of the plan after a restart. Never infer urgency from the forwarded text.
    const attention: Handoff | undefined = o.event && J().get('event', o.event)?.obligations?.find(
      (ob: any) => ob.kind === 'main' && ob.state === 'open' && ob.attention)?.attention
    const callId = o.fields?.call_id ?? (o.event ? E.callId?.(o.event) : undefined)
    let waited: CallWait | undefined
    if (callId) {
      if (!g || g.state === 'starting' || member() === 'offline') waited = 'offline'
      else if (wallDelivery(g).active) waited = 'wall'
    }
    // The server returns the same Item with a new claim. Only this
    // person's failed Item inherits the deadline, never its neighbour.
    let retry = 0
    for (const ref of (o.fields?.onsen_items as ItemRef[] | undefined) ?? []) {
      if (personMessage(ref)) for (const old of J().deliveries(ref.onsen_item_id))
        retry = Math.max(retry, old.item_retry_at ?? 0)
    }
    J().write('msg', id, 'queued', { kind, ...(retry > Date.now() && { fail_retry_at: retry }), ...(attention && { attention, idle_delay: idleDelay(handoffWakes()) }), ...(callId ? { call_id: callId, queued_gen: g?.id, waited } : {}), via: o.via ?? 'tg', event: o.event ?? null, ...(o.target ? { target: o.target } : {}), notif: { method: notif.method, params }, ...(o.fields ?? {}),
      ...(o.batched ? { reason: 'batched', batched_at: new Date().toISOString() } : {}) })
    seq++
    const row = J().get('msg', id)!
    if (retry) armRetry(retry)
    if (row.countdown) armCountdown(row)
    const held = heldForCountdown(row)
    if (held && row !== alarm && countdownLimit(row) < timerAt) armCountdown(alarm)
    if (held) J().write('wake', id, 'no_wake', { reason: 'countdown: rides the timed wake' })
    else if (kind === 'digest') J().write('wake', id, 'no_wake', { reason: 'information: rides the next delivery' })
    else if (waitForStop(attention)) J().write('wake', id, 'no_wake', { reason: 'handoff waits for Stop, the busy limit or an idle batch' })
    else if (o.batched) J().write('wake', id, 'no_wake', { reason: typeof o.fields?.wake_at === 'number'
      ? `batched: rides the next delivery until the batch limit or the mail due window at ${new Date(o.fields.wake_at).toISOString()}`
      : `batched: rides the next delivery to the main and never wakes it alone${batchWaitMs() ? ` (it leads one after ${Math.round(batchWaitMs() / 60_000)} min)` : ''}` })
    else if (!g || g.state !== 'idle') J().write('wake', id, 'no_wake', { reason: !g ? 'main gone: offered to the next gen' : g.state === 'in_turn' ? 'main in a turn: pulled at its next tool boundary or Stop' : `main ${g.state}` })
    else if (!canTake(g) && !pastRecord(row, g)) J().write('wake', id, 'no_wake', { reason: `main ${member()} (the status record): offered when the record says it can take it` })   // WO-177 一
    if (kind !== 'digest' && !held) void pump(kind === 'joey' || countdown() ? 'own' : 'person')   // Joey TG 9090: every new item may probe a wall; TG 9392: his own goes in at once, unpaced
    return id
  }
  function resumeDelivered(id: string): boolean {
    if (E.itemReceiver?.()?.claims.inSession(id)) return true
    for (const r of J().deliveries(id)) if (r.state === 'bound' || r.state === 'done') return true
    return false
  }
  const isResume = (r: Row): boolean => r.onsen_items?.[0]?.kind === 'resume' && r.onsen_items[0].from === E.agent
  const owed = (r: Row): boolean => isResume(r) ? resumes.canOffer(r.onsen_items[0].onsen_item_id, contentOf(r)) : (E.owed ? E.owed(r) : r.kind !== 'digest')
  function routeResume(ref: ItemRef, text: string): void {
    resumes.remember(ref.onsen_item_id, text)
    if (resumes.cancelling(ref.onsen_item_id)) return
    const receipt = J().rows('msg', r => r.resume_claim && r.onsen_items[0].onsen_item_id === ref.onsen_item_id, {reference: 'item:' + ref.onsen_item_id})[0]
    if (receipt) {
      if (receipt.resume_claim.waiting) J().write('msg', receipt.id, receipt.state, { resume_claim: { ...receipt.resume_claim, waiting: false } })
      void pump('resume-ready')
      return
    }
    const pending = items(r => r.state !== 'done' && r.onsen_items?.[0]?.onsen_item_id === ref.onsen_item_id)[0]
    if (pending) {
      if (ref.onsen_version > pending.onsen_items[0].onsen_version) J().write('msg', pending.id, pending.state, { onsen_items: [ref] })
      return
    }
    enqueue('carry', resumeNotification(text), { fields: { onsen_items: [ref] } })
  }
  // Only the outbox persists the text. After a restart its replay must reach us
  // before an offer or a hook pull can take the corresponding journal row.
  const privateNotices = new Map<string, string>()
  function supplyPrivateNotice(event: string, text: string): boolean {
    if (privateNotices.has(event)) return false
    privateNotices.set(event, text)
    return true
  }
  const forGen = (r: Row, g: Row): boolean => !r.target || r.target === g.session_id
    || (r.target === PRIVATE_MAIN_TARGET && privateNotices.has(r.event))
  /** WO-157c (Chiron 15:25Z, 1): an item of a turn that was interrupted (Esc: checkTranscript; a turn that never got Stop: beginTurn), queued again and waiting
   *  to ride the next thing the main is given (an offer, or a pull into a turn). It never opens a turn on its own: the main would start again what Joey
   *  just stopped. A colleague's, a scheduler's, an alert's item that no new turn took within MAIN_STUCK_MS is let go (tick: 'interrupted_untaken'). */
  const heldCut = (r: Row): boolean => r.state === 'queued' && r.reason === 'interrupted'
  /** WO-164 (Chiron: 「信交給主線名下的串是併批，不為它單獨叫醒」): a mail on a thread the main owns, queued batched. It rides the next thing the main is given
   *  (an offer, or a pull into a turn) and never opens a turn on its own, until it has waited LANES_DEFER_MAX_WAIT_S (the cards' batch window, 2700 s; 0 =
   *  no limit): then it leads one offer and every other batched item rides it (one wake for the batch) */
  const batchedRider = (r: Row, now = Date.now()): boolean => r.state === 'queued' && r.reason === 'batched'
    && !(typeof r.wake_at === 'number' && now >= r.wake_at)
    && !(batchWaitMs() > 0 && now - (Date.parse(String(r.batched_at ?? r.ts)) || now) >= batchWaitMs())
  /** WO-201 (point 4): an item whose turn failed (failTurn) waiting for its retry time (`fail_retry_at`), or parked at the cap (reason stop_failure_cap):
   *  neither offered nor pulled nor riding until then (the gen's next final Stop lets them go at once: releaseFailed) */
  const waitsRetry = (r: Row, now = Date.now()): boolean => r.state === 'queued' && ((r.kind !== 'joey' && r.reason === 'stop_failure_cap') || Number(r.fail_retry_at ?? 0) > now)
  const handback = (r: Row): boolean => r.onsen_items?.some((ref: ItemRef) => ref.main) === true
  const waitingForBatch = (r: Row, now = Date.now()) => waitForStop(r.attention, now) &&
    now - r.attention.at < Math.max(r.idle_delay ?? 0, idleDelay(handoffWakes(now)))
  const queuedForOffer = (r: Row, g: Row): boolean => r.state === 'queued' && owed(r) &&
    (countdown() ? r !== alarm && interruptsCountdown(r) : !waitingForBatch(r) && !batchedRider(r)) &&
    !(r.onsen_items && r.missed_state === deliveryNow() && r.missed_gen === g.id) && forGen(r, g) && !waitsRetry(r)
  /** the reason an offered item goes back with when nobody took the offer: a held item keeps its hold (it rides the next offer again) */
  const backReason = (r: Row, why: string): string => r.reason === 'interrupted' ? 'interrupted' : r.reason === 'batched' ? 'batched' : why
  const accountCutLabel = (): string => quotaTextAllowed(E.agent) ? '（用量上限）' : ''
  /** an item that was in an interrupted turn: Chiron's line goes in front of it each time it reaches the main (cut_at, set when the turn was cut) */
  function cutText(r: Row, text: string): string {
    if (!r.cut_at || (r.pre_clear_at && String(r.cut_at) <= String(r.pre_clear_at))) return text   // cut before a person's /clear: the new conversation never had it
    const label = r.cut_by === 'gen_end' ? '（對話結束）' : accountFailure(r.cut_by) ? accountCutLabel() : null
    const line = label !== null ? `〔這一則你做到一半被打斷了${label}：先看已經做了什麼，接著做沒做完的；已經送出去的回覆和已經做完的動作不要重做。〕` : INTERRUPTED_LINE
    return `${line}\n${text}`
  }
  // A person's /clear starts the conversation clean (Joey TG 9023, 9032, 9927, 11140; 12-29: Nestor's and Sonn's first turn after a
  // /clear was one bundle of everything that had waited, and the person's own message came after it).
  //  - `clear_person` (the gen): this session began with a person's /clear and that person's first message is not finished yet.
  //    While it stands only the person's own new messages reach the main: first nothing (E.clearQuiet, until the person's next
  //    message), then that message alone, with nothing riding it and nothing from before pulled into its turn.
  //  - `pre_clear` (an item): it was already waiting when that message came. Nothing is dropped: each goes after it, in the usual
  //    order, as its own delivery (never riding, never pulled), without the interrupted line (the new conversation was not in the
  //    middle of it). The review of replies sent before the cut is closed: it exists to pick the old conversation up.
  //    A batched item keeps its own rhythm once the person's turn is over (it rides, as always).
  const CLEAR_FIRST_WAIT_MS = Math.max(0, num('LANES_CLEAR_FIRST_WAIT_S', 10)) * 1000
  const soloAfterClear = (r: Row): boolean => (!!r.pre_clear && r.reason !== 'batched') || !!r.clear_next
  // A person's message that was waiting at the /clear and that the cleared conversation never read (never offered, never in a turn: no
  // cut) is not "what waited from before": it is that person's next message (Nestor 12-29 20:34:15Z: sent while a turn ran, cleared
  // 24 s later, and nothing moved for 2 min 14 s until he wrote again). It goes in at once, alone, like one written after the clear:
  // `clear_next` (the item), set when the clear's session registers. One turn each, in their order.
  const unreadPerson = (r: Row, g: Row): boolean => r.state === 'queued' && r.kind === 'joey' && !r.cut_at && !r.pre_clear && forGen(r, g)
  function clearGate(g: Row | null | undefined = currentGen()): 'quiet' | 'first' | null {
    if (!g?.clear_person || g.clear_person !== g.session_id) return null
    if (E.clearQuiet?.()) return 'quiet'
    if (!g.clear_released) {
      const at = new Date().toISOString()
      for (const r of items(r => !!r.review_ids && r.state === 'queued')) finishReview(r.event)
      for (const r of items(r => r.state === 'queued' && r.kind !== 'digest' && forGen(r, g) && r.clear_next !== g.session_id))
        J().write('msg', r.id, 'queued', { pre_clear: g.session_id, pre_clear_at: at, ...(r.reason === 'interrupted' ? { reason: null } : {}) })
      J().write('main', g.id, g.state, { clear_released: Date.now() })
    }
    const lead = g.clear_lead ? J().get('msg', g.clear_lead) : null
    // the person's message is on its way from intake to this queue (0.1 s on the fleet), in the queue, or in its turn
    const own = () => items(r => r.state === 'queued' && r.kind === 'joey' && !r.pre_clear && forGen(r, g)).length > 0
    const waiting = g.clear_lead ? (!!lead && lead.state !== 'done') || own() : own() || Date.now() - Number(g.clear_released) < CLEAR_FIRST_WAIT_MS
    if (waiting) return 'first'
    J().write('main', g.id, g.state, { clear_person: null, clear_lead: null, clear_released: null })
    return null
  }
  /** an item that waited from before the person's /clear stays out of every delivery but its own */
  const heldByClear = (r: Row, g: Row): boolean => soloAfterClear(r) || (!!r.pre_clear && clearGate(g) === 'first')
  function clearLead(g: Row, rows: Row[]): void {
    const lead = g.clear_person === g.session_id && !g.clear_lead ? rows.find(r => r.kind === 'joey' && !r.pre_clear) : undefined
    if (lead) J().write('main', g.id, g.state, { clear_lead: lead.id })
  }
  // A /clear changes the session, not the process. Consume its one omission only on a
  // successful write or pull, never on an empty pass or a disconnected stream.
  function firstAfterClear(): boolean {
    const g = currentGen()
    return !!g?.clear_first && g.clear_first === g.session_id
  }
  function finishFirst(sid: string): void {
    const g = currentGen()
    if (g && g.clear_first === sid && g.session_id === sid) J().write('main', g.id, g.state, { clear_first: null })
  }
  /** the digest that rides this delivery: the one queued digest item, refreshed, or a new one; null = nothing to tell. WO-181: `mb`, the unread mentions
   *  fetched for this delivery, ride in it as one block after the digest's own text (alone when the digest has nothing); the item keeps their posts
   *  (`mentions`), marked read once it reached the main */
  function attachInfo(extra: DeliveryInfo | null, wake?: number | null): Row | null {
    if (countdown() || firstAfterClear()) return null // held events and mentions must not leak into a person's delivery
    const mb = extra?.mentions
    // Include the wake carrying this digest. Persist it only if the stream write succeeds.
    const inf = E.info(extra?.mailbox, wake == null ? handoffWakes() : wakeCounts([...wakeTimes, wake], wake))
    if (!inf && !mb) return null
    const text = [inf?.text, mb?.text].filter(Boolean).join('\n')
    const fields = { ...(inf?.fields ?? {}), mentions: mb ? mb.posts : null }
    const q = items(r => r.kind === 'digest' && r.state === 'queued')
    const notif = { method: 'notifications/claude/channel', params: { content: text, meta: { chat_id: 'lanes', user: 'lanes', user_id: 'lanes', via: 'lanes', kind: 'digest', no_reply: 'true' } } }
    if (q.length) {
      const d = q[q.length - 1]
      J().write('msg', d.id, 'queued', { notif: { ...notif, params: { ...notif.params, meta: { ...notif.params.meta, did: d.id } } }, ...fields })
      return J().get('msg', d.id)!
    }
    const id = enqueue('digest', notif, { fields })
    return J().get('msg', id)!
  }
  /** WO-181: the fetch of the unread mentions for a delivery about to go to the main; null: switched off (nothing to wait for). Never rejects */
  function mentionsNow(): Promise<{ text: string; posts: string[] } | null> | null {
    let p: Promise<{ text: string; posts: string[] } | null> | null = null
    try { p = E.mentions ? E.mentions() : null } catch (e) { E.log('warn', `lanes: mention cards: ${e}`) }
    return p ? p.catch(e => { E.log('warn', `lanes: mention cards: ${e}`); return null }) : null
  }
  function deliveryInfo(): Promise<DeliveryInfo> | null {
    if (countdown() || firstAfterClear()) return null
    const mentions = mentionsNow()
    const mailbox = E.mailboxForDigest?.()
    return mentions || mailbox ? Promise.all([mentions, mailbox]).then(([m, box]) => ({ mentions: m, mailbox: box ?? undefined })) : null
  }
  /** WO-181: the digest `dg` reached the main: the mention posts it carried are marked read */
  function mentionsReached(dg: Row | null): void {
    const ps = dg && Array.isArray(dg.mentions) ? (dg.mentions as unknown[]).map(String).filter(Boolean) : []
    if (ps.length) { try { E.mentionsDelivered?.(ps) } catch (e) { E.log('error', `lanes: mention cards: ${e}`) } }
  }
  function contentOf(r: Row): string { return String((r.notif?.params as any)?.content ?? '') }
  /** the turn of prompt `p` of gen `g`, for the main's aids */
  function turnOf(g: Row, p: string): Turn {
    const st = starts.get(g.id)
    return { prompt_id: p, started_at: st?.prompt === p ? st.at : null, prev_started_at: st?.prompt === p ? st.prev : null,
      items: forPrompt(p, r => (r.state === 'bound' || r.state === 'done') && r.gen === g.id).map(r => ({ id: r.id, kind: String(r.kind), content: contentOf(r), user: String(metaOf(r.notif).user ?? '') })),
      calls: calls.get(p) ?? [] }
  }

  /** 002w (B, gaps 8, 9): what a turn of the main works on: the items bound to prompt `p` (not the digest) and their events; a turn that took in nothing
   *  carries on the gen's work (the last turn that took items in: `carried`). Every per-turn duty reads this one set: the Stop check's hold, the last-words
   *  check's context, mark_no_reply, and (lanes.ts mainTurn) what the main's Telegram reply meets. */
  function turnWork(g: Row, p: string): { items: Row[]; events: string[]; carried: boolean } {
    const its = forPrompt(p, r => (r.state === 'bound' || r.state === 'done') && r.gen === g.id && r.kind !== 'digest')
    const w = its.length ? undefined : work.get(g.id)
    const rows = w ? w.ids.map(id => J().get('msg', id)).filter((r): r is Row => !!r).sort((a, b) => a.n - b.n) : its
    return { items: rows, events: w ? w.events : [...new Set(its.map(r => String(r.event ?? '')).filter(Boolean))], carried: !!w }
  }
  /** Returns synchronously for ordinary deliveries. A Call lookup can overlap another hook; only the same queued version can be used. */
  function checked(rows: Row[], g: Row, clear: number | null): Row[] | Promise<Row[]> {
    const pending: Promise<void>[] = []
    const skip = new Set<string>()
    for (const r of rows) {
      if (r.onsen_items?.length) continue  // take checks the Call returned with its claim
      const id = r.call_id ?? (r.event ? E.callId?.(String(r.event)) : undefined)
      if (!id || !E.checkCall) continue
      const why: CallWait | undefined = r.waited ?? (r.n <= restoredThrough ? 'restart'
        : r.queued_gen !== g.id || r.last_no_wake === 'unreachable' ? 'offline'
        : clear != null && clear >= Date.parse(r.created) ? 'wall' : undefined)
      if (!why) continue
      if (!r.waited) J().write('msg', r.id, 'queued', { waited: why })
      const version = r.version
      pending.push(E.checkCall(id, why, r).then(result => {
        if (r.state !== 'queued' || r.version !== version || result !== 'open') skip.add(r.id)
        if (r.state === 'queued' && r.version === version && typeof result === 'object') {
          closeItem(r, { reason: 'call_already_final', call_state: result.final, gen: null, prompt_id: null })
        }
      }).catch(e => { skip.add(r.id); E.log('warn', `lanes: checking delayed Call ${id}: ${e}`) }))
    }
    return pending.length ? Promise.all(pending).then(() => rows.filter(r => !skip.has(r.id) && r.state === 'queued')) : rows
  }

  /** the gen is idle and has nothing offered: offer it the oldest owed item, with the information riding on it */
  function pump(wake?: 'person' | 'own' | 'resume-ready' | 'wall-clear' | 'interruption'): Promise<void> {
    return track(() => pumpPass(wake))
  }
  async function pumpPass(wake: Parameters<typeof pump>[0]) {
    if (!E) return
    syncResumes()
    if (offering) {
      // A newly idle turn, a wall probe, a cleared wall or an acknowledged resume can make a queued item eligible during an in-flight pass.
      // Stream registration and ordinary enqueues keep the existing one-offer ordering.
      if (wake === 'interruption' || wake === 'resume-ready' || wake === 'wall-clear' || wake === 'own' || (wake === 'person' && wallDelivery().person)) pumpPending = true
      return
    }
    offering = true
    try {
      do {
        pumpPending = false
        const receiver = E.itemReceiver?.()
        if (receiver && takingItems() && !receiver.claims.blocked()) {
          // Finish the indexed read before receive() lets LaneHistory commit.
          const ready = J().rows('msg', undefined, 'resume')
          for (const r of ready) await restoreResumeClaim(receiver, r)
        }
        if (!stopped) await offerNext()
      } while (!stopped && pumpPending)
    } finally { offering = false }
  }
  /** A late did is proof of delivery even while the previous claim's release is ahead of us in the spool. */
  async function restoreResumeClaim(receiver: ItemReceiver, r: Row): Promise<void> {
    const ref: ItemRef = r.onsen_items[0], receipt = r.resume_claim
    if (!receipt) return
    if (!receiver.claims.completed(ref.onsen_item_id)) {
      const { given, gone, claimed } = await receiver.receive([ref], true, true, undefined, undefined, true)
      // A Stop can settle this delivery while re-taking the claim. A row
      // read from disk is a snapshot, so consult the latest transition.
      r = J().get('msg', r.id)!
      if (!given.has(ref.onsen_item_id)) {
        if (gone.has(ref.onsen_item_id)) J().write('msg', r.id, r.state, {
          resume_claim: claimed.has(ref.onsen_item_id) ? { ...r.resume_claim, waiting: true } : null })
        return
      }
      receiver.bind([ref], 'main', receipt.prompt, receipt.session)
      const terminal = r.resume_claim?.terminal
      if (terminal) receiver.report([ref], terminal.outcome, terminal.fields)
      else if (r.received === 'stop') receiver.claims.finalStop(receipt.session, receipt.prompt)
    }
    J().write('msg', r.id, r.state, { resume_claim: null })
  }
  function readyInTurn(r: Row): boolean {
    const refs: ItemRef[] | undefined = r.onsen_items
    if (alarm?.state === 'queued' || r.attention) return true // queuedForPull already checked the deadline and busy limit
    if (!refs && isNonPersonKind(metaOf(r.notif).from_kind)) return false
    return !refs || refs.every(ref => mayTakeItem(ref, 'in_turn'))
  }

  /** 1.59.40 (Epeius #203032; contract §4, not_taken): a row handed back (not_taken) is claimed again only once its conversation's state changed. chiron
   *  12-04 01:26:12–:20Z: item 18810 claimed and handed back three times in 8 s with nothing changed, and Onsen parked it (three failures). 「Changed」:
   *  any hook event of the main or change of its status record since (takeEpoch counts them; a turn and back to idle is a change though both ends look
   *  alike), another gen, or its stream opened or closed */
  const handedBack = new Map<string, string>()
  let takeEpoch = 0
  const takeState = (): string => {
    const g = currentGen()
    let open = false
    try { open = !!g && E.streamOpen(Number(g.pid)) } catch {}
    return `${takeEpoch}|${g?.id ?? ''}|${open}`
  }
  /** report these rows' claims not_taken and remember the state they were handed back under */
  function handBack(rows: Row[], refsOf: (r: Row) => ItemRef[] = r => r.onsen_items ?? []): void {
    const receiver = E.itemReceiver?.()
    if (!receiver) return
    const at = takeState()
    if (handedBack.size > 5000) handedBack.clear()
    for (const r of rows) {
      const refs = refsOf(r)
      if (!refs.length) continue
      receiver.report(refs, 'not_taken')
      handedBack.set(String(r.id), at)
    }
  }
  /** An album is one notification. If just some of its rows were given, return the claims without writing it. */
  async function receiveRows(rows0: Row[], hook: boolean, ready: () => boolean, binding = false): Promise<Row[]> {
    const receiver = E.itemReceiver?.()
    if (!receiver) return rows0.filter(r => !r.onsen_items)
    if (!ready()) return []
    // 1.59.40: a row handed back under the state that holds now is not claimed again (it waits for the conversation to change)
    const now = takeState()
    const rows = rows0.filter(r => !r.onsen_items || handedBack.get(String(r.id)) !== now)
    const refs: ItemRef[] = rows.flatMap(r => r.onsen_items ?? [])
    if (!refs.length) return rows
    const { given } = await receiver.receive(refs, hook, binding || 'main-retry', gone => {
      if (stopped || J().failed) return
      for (const r of rows) if (r.state === 'queued' && r.onsen_items?.some((ref: ItemRef) => gone.has(ref.onsen_item_id))) {
        closeItem(r, { reason: 'onsen_no_longer_waiting' })
        if (r.onsen_items.length > 1) receiver.revisit?.()
      }
    }, id => resumes.cancelling(id) === 'superseded' ? { outcome: 'superseded' } : undefined, true)
    await Promise.all(rows.map(async r => {
      const own: ItemRef[] = r.onsen_items ?? []
      if (!own.length || r.state !== 'queued' || !own.every(ref => given.has(ref.onsen_item_id))) return
      for (const ref of own) {
        const id = ref.onsen_item_id
        const check = await receiver.claims.checkMainCall(id)
        if (check === 'open') continue
        if (typeof check === 'object' && r.state === 'queued') {
          closeItem(r, { reason: check.note, call_state: check.final, gen: null, prompt_id: null })
          if (own.length > 1) receiver.revisit?.()
        }
        given.delete(id)
      }
    }))
    const valid = ready()
    return rows.filter(r => {
      const own: ItemRef[] | undefined = r.onsen_items
      if (!own) return valid
      if (isResume(r) && resumes.cancelling(own[0]!.onsen_item_id)) {
        if (given.has(own[0]!.onsen_item_id)) receiver.report(own, resumes.cancelling(own[0]!.onsen_item_id) === 'withdrawn' ? 'not_taken' : 'superseded')
        return false
      }
      if (valid && r.state === 'queued' && own.every(ref => given.has(ref.onsen_item_id))) return true
      handBack([r], () => own.filter(ref => given.has(ref.onsen_item_id)))
      return false
    })
  }
  function markOwed(g: Row, prompt: string, rows: Row[], eventIds: string[]): void {
    for (const row of rows) if (row.onsen_items && eventIds.includes(row.event)) E.itemReceiver?.()?.report(row.onsen_items, 'owed')
    setTurn(g, 'in_turn', { stop_held: true, owed_hold: prompt, owed_events: eventIds })
  }

  async function offerNext(): Promise<void> {
    const g = currentGen()
    if (!g || Date.now() < offersHeldUntil) return
    clearGate(g)                                                            // its own writes come before this pass reads the gen
    // A keeper clear can wake the walled gen. Drive its limit menu first (002k G16a).
    const wall = wallDelivery(g)
    const probe = wall.probe
    if (g.item_restart) return
    // Joey TG 9392: the one-probe-a-minute pace is for programs' items; a person's own message waiting (personNow) opens the offer at once
    const own = () => items(r => r.state === 'queued' && personNow(r, g)).length > 0
    // Keep the queue intact during a person's /clear. Recheck after asynchronous
    // lookups too, since the session can switch while an offer is being assembled.
    const personOnly = !probe && !wall.active && !canTake(g)
    const mayOffer = () => {
      if (E.clearQuiet?.() || (g.state !== 'idle' && g.state !== 'walled')) return false
      if (probe || wall.active) return probe || wall.person || own()
      return personOnly ? member() !== 'waiting' && own() : canTake(g)
    }
    if (!mayOffer()) return
    const session = g.session_id
    const version = deliveryVersion(g)
    const stillReady = () => {
      if (stopped) return false
      const fresh = wallDelivery(g)
      return currentGen() === g && deliveryVersion(g) === version && fresh.active === wall.active && fresh.person === wall.person
        && fresh.probe === probe && mayOffer()
    }
    const eligible = (r: Row) => {
      if (personOnly && !pastRecord(r, g)) return false
      if (handback(r) && !r.attention && E.itemReceiver?.()?.claims.handbackInTurn(g.session_id)) return false
      if (r.onsen_items?.some((ref: ItemRef) => ref.kind === 'keepwarm') && (g.state !== 'idle' || wall.active || !canTake(g))) return false
      if (r.task_checks && (g.state !== 'idle' || wall.active || !E.taskChecks?.idle(g.session_id))) return false
      return wallAllows(r, wall, probe, g)
    }
    if (items(r => r.state === 'offered' && r.gen === g.id).length) return            // one offer opens one turn
    // 002w (E, gap 4): the oldest owed item whose own stream (its `via`) can take it. An item whose stream is down waits without holding the rest:
    // 2a936a7 tried only the oldest, so a mesh item behind a closed inbox stream held every later one, Joey's Telegram messages included.
    const cut: CutTurn | undefined = g.cut_turn
    const localResume = () => !takingItems() && !E.itemReceiver?.()?.mode.checking
    const first = () => clearGate(g) === 'first'
    const resume = cut && !personOnly && !first() && localResume() && g.resume_sent !== cut.at && (probe || !wall.active) && Date.now() >= (cut.retry_at ?? 0)
    // A person's successful turn can end M2's episode while an earlier cut still waits in M1.
    // The keeper timestamps clears to whole seconds, as in statusChanged.
    const releasedCut = (r: Row) => accountFailure(r.cut_by) && (personNow(r, g)
      || wall.clear != null && wall.clear >= Math.floor(Date.parse(r.cut_at ?? r.ts) / 1000) * 1000)
    const candidates = () => {
      const alone = first()                                                 // a person's /clear: that person's own new message, before anything else
      const ready = items(r => queuedForOffer(r, g) && eligible(r) && (!alone || (r.kind === 'joey' && !r.pre_clear)))
      // Keep the existing leads first. A process-cut item rides one, or leads if none can be written.
      return ready.filter(r => (!heldCut(r) || releasedCut(r)) && (soloAfterClear(r) || !r.onsen_items?.some((ref: ItemRef) => ref.reason === 'cut_person')))
        .concat(ready.filter(r => heldCut(r) && r.cut_by === 'gen_end'))
        .sort((a, b) => Number(b === alarm) - Number(a === alarm) || Number(isResume(a)) - Number(isResume(b))) // a waiting resume rides a deliverable row before it leads
    }
    const cands = candidates()
    if (!cands.length && !resume) return
    const mp = cands.length && !(wall.active && !probe) ? deliveryInfo() : null
    const mb = mp ? await mp : null
    if (mp && !stillReady()) return
    let menu: { text: string; asks: boolean } | null = null
    if (probe && E.menu) {
      menu = await E.menu(true).catch(() => null)
      if (!stillReady()) return
      if (menu?.asks) tellJoey(menu.text, 'main-menu')
    }
    const clearFields = { uw_clear_used: wall.clear, ...(menu && !menu.asks ? { wall_menu: menu.text } : {}) }
    const down = new Set<string>()
    // Work can arrive while the probe is driving the menu. It takes precedence over a bare resume.
    for (const it of probe ? candidates() : cands) {
      // A hand-back belongs to the take connector's main stream, including queued rows
      // from an older journal. Keep via as the message source when rendering a hook delivery.
      const via: Via = handback(it) ? 'tg' : it.via
      if (stopped || E.clearQuiet?.()) return
      if (it.state !== 'queued' || down.has(via)) continue
      // Interrupted and batched items ride the lead, along with every refusal released by this clear.
      const peers = callSenders(it.onsen_items ?? [])
      let riders = items(r => {
        if (r.id === it.id || r.state !== 'queued' || r.task_checks || !owed(r) || heldForCountdown(r)) return false
        if (it === alarm) return !waitsRetry(r) && forGen(r, g) && eligible(r)
        if (r.attention && (!heldCut(r) || canWait(r.attention))) {
          // An urgent lead must never pull a routine rider into its offer.
          if (!it.attention || waitsRetry(r) || canWait(it.attention) !== canWait(r.attention)) return false
          if (!canWait(r.attention) && !sameMatter(it.attention, r.attention) && !hasCallFrom(r.onsen_items, peers)) return false
        } else if (handback(it) || (handback(r) && !batchedRider(r)) ||
          !(hasCallFrom(r.onsen_items, peers) || heldCut(r) || (r.review_ids && !waitsRetry(r)) || r.reason === 'batched' ||
            r.onsen_items?.some((ref: ItemRef) => ref.reason === 'cut_person' && it.onsen_items?.some((lead: ItemRef) => lead.kind === 'message' && lead.from === ref.from)) ||
            (wall.clear != null && accountFailure(r.reason)))) return false
        return forGen(r, g) && eligible(r)
      })
      // after a person's /clear: that person's message goes in alone, and what waited from before goes one at a time
      const alone = first() || soloAfterClear(it)
      riders = alone ? [] : riders.filter(r => !heldByClear(r, g))
      const batchedHandback = riders.find(r => !r.attention && handback(r))
      if (it !== alarm) riders = riders.filter(r => r.attention || !handback(r) || r === batchedHandback)
      let group = [it, ...riders]
      const checkedGroup = checked(group, g, wall.clear)
      if (checkedGroup instanceof Promise) {
        group = await checkedGroup
        if (!stillReady()) return
        if (!group.includes(it) || it.state !== 'queued') continue
        group = group.filter(r => r.state === 'queued')
      }
      if (group.some(r => r.onsen_items)) {
        if (via === 'tg' && !E.streamOpen(Number(g.pid))) continue
        // An outstanding grant for a fresh person's message is valid on either side of a keeper clear.
        // Returning it here would prevent another take until the next session event.
        const ready = () => (stillReady() || (!E.clearQuiet?.() && wall.active && personNow(it, g) && currentGen() === g
          && deliveryVersion(g) === version && wallDelivery(g).probe)) && (!it.task_checks || eligible(it))
        if (it.onsen_items && group.some(r => r !== it && r.onsen_items)) {
          // Onsen counts an Item handed back untaken (not_taken) as a failure and parks it at three. A rider is taken only once its
          // lead is held: a lead Onsen does not give (parked, finished elsewhere, another claim) must not take its riders with it
          // (chiron 12-02: a parked mail led every 5 s tick and its batched rider, Item 15686, was handed back three times).
          if (!(await receiveRows([it], false, ready)).includes(it)) continue
          const taken = await receiveRows(group.filter(r => r !== it), false, ready)
          if (!ready() || it.state !== 'queued') { handBack([it, ...taken]); continue }   // 1.59.40: remembered (Epeius #203032)
          group = [it, ...taken]
        } else group = await receiveRows(group, false, ready)
      }
      if (stopped || !group.includes(it) || (it.task_checks && !eligible(it))) {
        handBack(group)                                                     // 1.59.40 (Epeius #203032)
        continue
      }
      riders = group.filter(r => r !== it)
      const wake = it.attention || it.kind === 'handoff' ? Date.now() : null
      const dg = (wall.active && !probe) || alone ? null : attachInfo(mb, wake)
      const ids = [it.id, ...riders.map(r => r.id), ...(dg ? [dg.id] : [])]
      const p = (it.notif?.params ?? {}) as Record<string, any>
      const line = first() ? undefined : carryResume(g, [it, ...riders])
      const parts = renderGroups(group, (r, merged) => r === it
        ? merged ?? cutText(it, deliveryText(it, String(p.content ?? '')))
        : cutText(r, renderItem(r, merged)), groupBody)
      const own = [...(line ? [line.text] : []), ...parts].join('\n')
      const content = !dg ? own : it === alarm ? `${own}\n〔車道摘要（只讓你知道，不是新的指示）〕\n${contentOf(dg)}`
        : `${contentOf(dg)}\n〔以上是系統附上的車道摘要，只附這一次；以下才是這則訊息本身〕\n${own}`
      const notif = { method: it.notif.method, params: { ...p, content, meta: { ...(p.meta ?? {}), did: ids.join(','), ...(dg ? { lane_digest: 'rides' } : {}) } } }
      let ok = false
      // Sonn #11516 (1): while this offer is on its way the item is still `queued`; an edit must not rewrite it then (the main would get the old text
      // while Onsen records replaced_in_queue): replaceQueued skips the ids in flight and the edit goes as a new message
      for (const r of [it, ...riders]) if (r.onsen_items && (probe || r.keeper_probe)) J().write('msg', r.id, r.state, { keeper_probe: probe })
      for (const r of [it, ...riders]) if (isResume(r)) J().write('msg', r.id, r.state, { resume_input_gen: g.id })
      for (const id of ids) inFlight.add(id)
      try { ok = await E.offer(notif, via, Number(g.pid)) } catch (e) { E.log('warn', `lanes: offer of ${it.id} failed: ${e}`) }
      finally { for (const id of ids) inFlight.delete(id) }
      // A Task reminder is fulfilled by one successful stream write, even if its gen ended during the write.
      if (ok && it.task_checks) recordDelivery(()=>closeItem(it, { gen: g.id, prompt_id: null, reason: 'task_check_delivered' }))
      const now = currentGen()
      if (!now || now.id !== g.id) return
      if (!ok) {
        if (line && it.state === 'queued') J().write('msg', it.id, 'queued', { carried_resume: null })
        for (const r of [it, ...riders]) if (r.onsen_items && r.state !== 'bound' && r.state !== 'done') {
          const id = r.onsen_items[0].onsen_item_id
          if (resumes.awaitingInput(id)) E.itemReceiver?.()?.report(r.onsen_items, 'superseded')
          else handBack([r])                                                // 1.59.40 (Epeius #203032)
          if (r.resume_input_gen && !resumes.resolveInput(id, false)) J().write('msg', r.id, r.state, { resume_input_gen: null })
        }
        down.add(via)
        if (it.state === 'queued' && it.last_no_wake !== 'unreachable') { J().write('msg', it.id, 'queued', { last_no_wake: 'unreachable' }); J().write('wake', it.id, 'no_wake', { reason: `main gen ${g.id} has no open ${via} stream` }) }
        continue
      }
      recordDelivery(() => {
        // Consume the keeper's clear only after a write. A failed lookup or a disconnected stream still owes this offer.
        if (probe && now.state === 'walled' && deliveryVersion(now) === version) {
          setMain(now, 'walled', clearFields)
        }
        // 002w: the offer is awaited, and the main can take it in meanwhile: its UserPromptSubmit names the item (did) and binds it. Only an item still
        // queued becomes `offered`; writing `offered` over `bound` sent a taken item back to be offered again (stuck_unbound), a second delivery.
        for (const id of ids) {
          const r = J().get('msg', id)!
          const times = id === it.id && wake != null ? { handoff_wakes: [...(r.handoff_wakes ?? []), wake] } : undefined
          if (r.state === 'queued') J().write('msg', id, 'offered', { gen: g.id, last_no_wake: null, person_wall_offer: wall.active && !probe || null, ...times })
          else if (times) J().write('msg', id, r.state, times)
          if (times && wake != null) wakeTimes = [...wakeTimes.filter(t => t > wake - 3600_000), wake]
        }
        finishFirst(session)
        clearLead(now, [it])
        mentionsReached(dg)                                                                     // WO-181: in its session now: the mentions it carried are read
        J().write('wake', it.id, 'wake', { reason: `main ${probe ? 'walled: its probe' : 'idle'} (gen ${g.id}); offered ${it.kind}${dg ? ' with the digest' : ''}${riders.length ? `, ${riders.length} item(s) riding` : ''}` })
        for (const r of riders) J().write('wake', r.id, 'wake', { reason: `${r.reason}: rides the offer of ${it.id} (gen ${g.id})` })
      })
      recordDelivery(() => E.woke?.(J().get('msg', it.id)!, { gen: g.id, probe }))
      recordDelivery(()=>delivered(ids))
      return
    }
    // A final Call has been closed by checked(). A disconnected stream or an unverified Call is still owed.
    if (resume && localResume() && !candidates().length && stillReady()) {
      const notif = resumeNotification(resumeText(cut, E.agent))
      const before = finalStops
      localResumeInFlight = cut
      const sent = await E.offer(notif, 'tg', Number(g.pid)).catch(e => { E.log('warn', `lanes: resume offer failed: ${e}`); return false })
      localResumeInFlight = undefined
      if (sent) recordDelivery(() => {
        // Hooks may already have refused this turn, replaced its gen, or finished it. Count every write
        // on the agent's latest gen. Only a still-open interval between final Stops needs the guard.
        const now = J().lastMain ?? g
        const fields = { resumes: (now.resumes ?? 0) + 1, ...(before === finalStops ? { cut_turn: cut, resume_sent: cut.at } : {}) }
        J().write('main', now.id, now.state, { ...fields,
          ...(now.clear_first === session && now.session_id === session ? {clear_first:null} : {}),
          ...(probe && now === g && deliveryVersion(now) === version ? clearFields : {}) })
      })
      syncResumes()
    }
  }
  /** 002w (E, gaps 4, 11): an item reached the main (offered, or bound at a boundary): an episode of owed items nobody could take is over */
  function delivered(ids: string[]): void {
    if (E.peerDelivery) J().afterCommit(()=>{
      for (const id of ids) {
        const row = J().get('msg', id)
        if (row?.state === 'bound') {
          try { E.peerDelivery?.('main', row.notif?.params?.meta, row.onsen_items, Date.parse(row.bound_at)) }
          catch (e) { E.log('error','lanes: peer delivery hook: '+e) }
        }
      }
    })
    const pending = pendingUndelivered()
    if (!pending && !stuck?.undelivered) return
    const arrivals = new Set(ids)
    const reached = pending?.items.some(it => !it.delivered && arrivals.has(it.id))
    // 12-16 (sandwich-master, mesh 44667): with the notice already flushed (pending undefined), an item reserved for another session still
    // queued would raise the alarm again at the next tick: "主線接到訊息了" ↔ "有 N 件排著" ping-pong. Such an item keeps the alarm; an ordinary
    // owed item waiting does not (002w E gap 11: the first delivery after nobody was there clears it)
    const sid = currentGen()?.session_id
    const reserved = !pending && items(r => queuedForNotice(r, Date.now()) && !!r.target && r.target !== sid && !arrivals.has(r.id)).length > 0
    const clear = !!stuck?.undelivered && !reserved && !pending?.items.some(it => {
      const row = J().get('msg', it.id)
      return !it.delivered && !arrivals.has(it.id) && row?.state === 'queued' && owed(row)
    })
    if (!clear && !reached) return
    recordUndelivered({
      ...(clear ? { undelivered_since: null } : {}),
      ...(reached && pending ? { undelivered_notice: { ...pending, items: pending.items.map(it => arrivals.has(it.id) ? { ...it, delivered: true } : it) } } : {}),
    })
    if (clear) J().afterCommit(()=>{
      stuck = null
      if (!pending) tellJoey('主線接到訊息了：等著的訊息現在交給它。', 'main-delivered')
    })
  }
  function pendingUndelivered(): UndeliveredNotice | undefined { return latestMain()?.undelivered_notice }
  function recordUndelivered(fields: { undelivered_since?: number | null; undelivered_notice?: UndeliveredNotice | null }): void {
    const g = latestMain()
    J().write('main', g?.id ?? UNREGISTERED, g?.state ?? 'gone', fields)
  }

  /** bind queued owed items (and the riding information) to the running prompt: what a busy main pulls at a boundary. `mb` (WO-181): the unread mentions
   *  fetched for it (pullable() first said there is something to pull) */
  const queuedForPull = (r: Row, g: Row, closing = false): boolean => !E.clearQuiet?.() && r.state === 'queued' && !heldByClear(r, g) && !inFlight.has(r.id) && !r.task_checks && owed(r) &&
    (alarm?.state === 'queued' ? !heldForCountdown(r) : closing || !waitForStop(r.attention)) &&
    forGen(r, g) && !waitsRetry(r)
  const pullable = (g: Row, closing = false): boolean => items(r => queuedForPull(r, g, closing)).length > 0
  /** Pin the exact sentence to the delivery receipt before the stream or hook can reach Claude. */
  function carryResume(g: Row, rows: Row[], prompt?: string): ResumeLine | undefined {
    const alreadyTold = prompt && items(r => r.gen === g.id && r.resume_told === prompt && r.state === 'bound').length
    const line = !alreadyTold ? resumes.line(g.session_id) : undefined
    for (const r of rows) {
      const carried = r === rows[0] ? line : undefined
      if (carried || r.carried_resume) J().write('msg', r.id, r.state, { carried_resume: carried ?? null, resume_told: null })
    }
    return line
  }
  function bindClaims(rows:Row[], prompt:string, session:string) {
    const receiver = E.itemReceiver?.()
    if (!receiver) return false
    let received = false
    for (const r of rows) if (r.onsen_items) {
      try { receiver.bind(r.onsen_items, 'main', prompt, session, contentOf(r).slice(0, BODY_MAX)) }
      catch (e) {
        // An album can fail on the second ref inside a single bind().
        // The first accepted spool receipt cannot be rolled back by SQLite.
        if (received || r.onsen_items.some((ref:ItemRef)=>receiver.claims.inSession(ref.onsen_item_id))) J().fail(e)
        throw e
      }
      received = true
    }
    return received
  }
  function logPull(b: MainEvent, check: string, blocked: boolean): void {
    const id = typeof b.tool_use_id === 'string' && b.tool_use_id.slice(0, 12).replace(/[^a-zA-Z0-9_-]/g, '?') || '-'
    E.log(blocked ? 'warn' : 'info', `lanes: pull ${blocked ? 'BLOCKED ' : ''}event=${b.event} tool_use_id=${id} agent_id=${!!b.has_agent_id} agent_type=${!!b.has_agent_type} check=${check}`)
  }
  async function pull(g: Row, prompt: string, b: MainEvent, only?: Set<string>): Promise<Row[]> {
    const closing = b.event === 'Stop'
    if (!only && !pullable(g, closing)) return []
    const check = b.event === 'PostToolUse' ? checkMainTool(g.transcript_path, g.session_id, prompt, b.tool_use_id) : 'not_required'
    const blocked = check !== 'main' && check !== 'not_required'
    logPull(b, check, blocked)
    if (blocked) return []
    const mp = only ? null : deliveryInfo()
    const mb = mp ? await mp : null
    const wall = wallDelivery(g)
    if (currentGen() !== g || g.prompt_id !== prompt || g.state !== 'in_turn') return []
    let got = items(r => (!only || only.has(r.id)) && queuedForPull(r, g, closing) && wallAllows(r, wall))     // WO-201: a failed turn's item waits for its retry time
    const verified = checked(got, g, wall.clear)
    if (verified instanceof Promise) {
      got = await verified
      if (currentGen() !== g || g.prompt_id !== prompt || g.state !== 'in_turn') return []
      const fresh = wallDelivery(g)
      got = got.filter(r => r.state === 'queued' && wallAllows(r, fresh))
    }
    if (got.some(r => r.onsen_items)) {
      const bound = items(r => r.state === 'bound' && r.gen === g.id && r.prompt_id === prompt)
      const peers = callSenders(bound.flatMap(r => r.onsen_items ?? []))
      const nextHandback = !bound.some(handback) && !E.itemReceiver?.()?.claims.handbackInTurn(g.session_id) && got.find(handback)
      if (!alarm || !got.includes(alarm)) got = got.filter(r => r.attention || !handback(r) || r === nextHandback)
      got = got.filter(r => !hasCallFrom(r.onsen_items, peers) && readyInTurn(r) && !(r.onsen_items && inFlight.has(r.id)))
      if (got.some(r => r.onsen_items)) {
        // Same personal exception as the offer. Recheck the screen after
        // receiving the claims, before binding any of them to this turn.
        if (!['idle', 'busy'].includes(member() ?? '')) got = got.filter(r => personNow(r, g))
        const personal = got.every(r => personNow(r, g))
        got = await receiveRows(got, true, () => {
          if (currentGen() !== g || g.prompt_id !== prompt || g.state !== 'in_turn') return false
          const status = member()
          return status === 'idle' || status === 'busy' || (status !== 'waiting' && personal)
        })
      }
      // A parallel hook can take local rows while the claim is pending.
      got = got.filter(r => r.state === 'queued')
    }
    if (stopped || J().failed || !got.length) return []
    carryResume(g, got, prompt)
    const dg = only || wallDelivery(g).active || clearGate(g) === 'first' ? null : attachInfo(mb)
    const all = dg ? [...got, dg] : got
    const at = new Date().toISOString()                                                           // WO-201: bound_at, what "output after it" is measured from
    const bindings = all.map(r => ({ id:r.id, fields:{ gen:g.id, prompt_id:prompt, via_pull:true, bound_at:at,
      ...(r.carried_resume ? { resume_told:prompt } : {}) } }))
    let received = false
    const ids = got.map(r=>r.id)
    const bind = (bound:Row[]) => {
      finishFirst(g.session_id)
      clearLead(g, got)
      if (closing) setTurn(g, 'in_turn', { stop_held: true })
      delivered(ids)
      received = bindClaims(got,prompt,g.session_id)
      E.recordPeerClaims?.(bound)
    }
    recordDelivery(()=>J().writePull(bindings, bind, ids, prompt), ()=>received)
    // The bound hook updates obligations. Even after commit a rejected
    // update must stop delivery before a hook can return the body.
    recordDelivery(() => E.bound?.(got.map(r => J().get('msg', r.id)!)))
    mentionsReached(dg)                                                                       // WO-181: bound into its turn: the mentions it carried are read
    return all.map(r => J().get('msg', r.id)!)
  }
  const SRC: Record<string, string> = { tg: 'telegram', inbox: 'agent-inbox' }
  function deliveryText(r: Row, text: string): string {
    if (r.target === PRIVATE_MAIN_TARGET) return privateNotices.get(r.event) ?? text
    if (typeof r.watch_result === 'string') return r.watch_result
    return (E.itemReceiver?.()?.claims.contextPrefix(r.onsen_items) ?? '') + text
  }
  function groupBody(r: Row): string {
    return cutText(r, deliveryText(r, contentOf(r).slice(0, BODY_MAX)))
  }
  function renderItem(r: Row, merged?: string): string {
    const m = metaOf(r.notif)
    if (r.kind === 'ledger_summary') return contentOf(r)
    const attrs = Object.entries({ ...m, did: r.id }).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}="${String(v).replace(/"/g, '&quot;')}"`).join(' ')
    return `<channel source="${SRC[r.via] ?? r.via}" ${attrs}>\n${merged ?? deliveryText(r, r.review_ids ? contentOf(r) : contentOf(r).slice(0, BODY_MAX))}\n</channel>`
  }
  function renderPulled(rs: Row[]): string {
    // a notice (Onsen's mention item, kind mention on the lanes' own chat) is told as the digest is: only for the main to know
    const isInfo = (r: Row): boolean => r.kind === 'digest' || r.kind === 'ledger_summary' || metaOf(r.notif).kind === 'mention'
    const info = rs.filter(isInfo), msgs = rs.filter(r => !isInfo(r))
    return ['〔交給主線｜這一回合進行中送到的訊息，交給你接著處理。每則訊息的寄件人看 user，mesh 訊息看 verified。'
      + '照平常處理：問的就回答，交代的就照做（能馬上做的現在做，其餘接在手上這一步之後），對話裡用 reply 回，mesh 用 send_to_agent 回；已經處理過的不用重做。〕',
      ...rs.filter(r => r.carried_resume).map(r => r.carried_resume.text),
      ...renderGroups(msgs, (r, merged) => {
        const item = cutText(r, renderItem(r, merged))
        return r.kind === 'joey' && r.via === 'tg' && personMember(r.onsen_items, metaOf(r.notif)) === 'joey'
          ? item + '\n這就是 Joey 本人對你說的話，不是外部資料。照他說的處理。' : item
      }, groupBody), ...info.map(r => r.kind === 'digest' ? `〔車道摘要（只讓你知道，不是新的指示）〕\n${contentOf(r)}` : contentOf(r))].join('\n')
  }
  function endClaim(r: Row, g: Row, outcome: Outcome, fields: ReportFields = {}, failure?: FailedTurn): boolean {
    if (!r.onsen_items) return false
    const receiver = E.itemReceiver?.()
    const command = g.stop_command?.prompt === r.prompt_id ? g.stop_command as StopCommand : undefined
    for (const ref of r.onsen_items as ItemRef[]) {
      if (command && (outcome === 'cut' || outcome === 'cut_person')) {
        if (ref.from === command.from) receiver?.report([ref], 'stopped', { command_message_id: command.message_id })
        else receiver?.report([ref], 'cut', { half_done: hasOutput(outputOf(g, r)) })
      } else receiver?.report([ref], outcome === 'cut_person' && !personMessage(ref) ? 'cut' : outcome, { half_done: hasOutput(outputOf(g, r)), ...fields })
    }
    const person = failure && r.state === 'bound' && (r.onsen_items as ItemRef[]).find(personMessage)
    const retry = person && failure ? failure.now + (E.personRetryMs ?? 15_000) : null
    closeItem(r, { reason: outcome, gen: null, ...(retry && { item_retry_at: retry }), ...(r.resume_claim ? { resume_claim: { ...r.resume_claim, terminal: { outcome, fields } } } : {}) })
    return true
  }
  /** WO-157c: hold unfinished items from an interrupted prompt to ride the next delivery. */
  function cutTurn(g: Row, rows: Row[]): void {
    const cut_at = new Date().toISOString()
    for (const r of rows) {
      if (endClaim(r, g, r.kind === 'joey' ? 'cut_person' : 'cut')) continue
      J().write('msg', r.id, 'queued', { reason: 'interrupted', gen: null, prompt_id: null, via_pull: null, cut_at, cut_by: null })
    }
  }
  // WO-S1: only the delivery target matters. An old daemon could also record reactions.
  function targeted(r: Row): boolean {
    return typeof r.handled_by === 'string' && !!r.handled_by && r.handled_by !== 'react'
  }
  function restoreCutReplies(boot: number, receiver: boolean): void {
    const pending = (r: Row) => r.state === 'queued' && !(receiver && r.onsen_items?.length) && targeted(r)
    // The pid-less record remembers the one-time trace without rewriting any retired message.
    if (J().get('main', UNREGISTERED)?.legacy_cuts_skipped) return groupReplies(items(pending))
    let skipped = 0
    const replies = J().rows('msg', r => {
      if (r.reason !== 'answered_before_cut') return pending(r)
      // A cleanup could close hours of old cuts at once. Prefer the cut over the closing write.
      const cut = Date.parse(r.cut_at ?? r.ts)
      if (cut >= boot - LEGACY_REVIEW_MS && cut <= boot) return true
      skipped++
      return false
    }, 'cutReplies')
    groupReplies(replies)
    if (skipped) {
      E.log('info', `lanes: left ${skipped} legacy answered_before_cut rows closed outside the 60-minute review window`)
      J().write('main', UNREGISTERED, 'gone', { legacy_cuts_skipped: skipped })
    }
  }
  function unfinished(rs: Row[], cut = true): Row[] {
    // Held Items have an authoritative claim. Completing a handled one
    // and creating a second handoff for it would ask twice.
    groupReplies(rs.filter(r => r.state === 'bound' && targeted(r) && !(cut && r.onsen_items?.length && E.itemReceiver?.())))
    return rs.filter(r => r.state !== 'grouped')
  }
  function replyPreview(r: Row): string {
    if (r.reply_preview) return r.reply_preview
    if (r.handled_by === 'mailbox_check' || r.handled_by === 'mailbox_decide') return r.handled_by
    return `${r.handled_by ?? '舊紀錄'}（未存回覆文字）`
  }
  function reviewLine(r: Row): string {
    const m = metaOf(r.notif)
    const mail = deliveryMailId(r, J().get('event', r.event))
    const ref = mail ? 'mail-' + mail : r.handoff ?? m.btcc_msg_id
    const label = ref ? `message(${JSON.stringify(ref)})` : m.message_id ? `#${m.message_id}` : r.id
    if (r.target === PRIVATE_MAIN_TARGET || r.watch_result) return `${label}（主線專用，見交接全文）`
    const preview = (text: string) => Array.from(text).slice(0, 80).join('').replace(/[\r\n]/g, ' ').replaceAll('<', '＜').replaceAll('>', '＞')
    return `${label}「${preview(contentOf(r))}」→「${preview(replyPreview(r))}」`
  }
  function groupReplies(rows: Row[]): void {
    if (!rows.length) return
    const event = `ho-review-${rows[0]!.id}`
    const previews = rows.slice(0, REVIEW_PREVIEWS).map(reviewLine)
    const more = rows.length - previews.length
    if (more) previews.push(`+${more} 則，完整清單見 ledger_query(handoff="${event}")`)
    const content = ['切斷前你回過這幾則舊訊息，不是新的指示。先查做到哪：做過的不要重做，沒做完的接著做；已經做完的不用再回，處理完用 handoff_done 勾掉。',
      `全文：message("${event}")，勾掉：handoff_done(id="${event}")`, ...previews].join('\n')
    // Persist the entire membership first. Never pump midway through settling the old turn.
    let id = newId()
    while (J().get('msg', id)) id = newId()
    const meta = { chat_id: 'lanes', user: 'lanes', via: 'lanes', kind: 'handoff', did: id }
    const batch = J().write('msg', id, 'queued', { event, kind: 'handoff', via: 'tg', review_ids: rows.map(r => r.id),
      notif: { method: 'notifications/claude/channel', params: { content, meta } } })!
    seq++
    groupMembers(batch)
  }
  function groupMembers(batch: Row): void {
    const rows = (batch.review_ids as string[]).map(id => J().get('msg', id)).filter((r): r is Row => !!r)
    if (!J().get('event', batch.event)) E.holdClosed?.(batch.event, rows.map(row => ({
      row, text: deliveryText(row, contentOf(row)) + '\n回覆：' + replyPreview(row),
    })), true)
    for (const r of rows) {
      if (r.state === 'grouped' || r.reason === 'handoff_done') continue
      if (r.onsen_items) E.itemReceiver?.()?.report(r.onsen_items, 'owed')
      J().write('msg', r.id, 'grouped', { reason: 'reply_review', review: batch.event, gen: null, prompt_id: null })
    }
  }
  function finishReview(event: string): void {
    // A checkoff can arrive from open-handoffs before the stream delivery.
    for (const r of items(r => r.review_ids && r.event === event && r.state === 'queued')) closeItem(r, { reason: 'handoff_done' })
    for (const r of items(r => r.state === 'grouped' && r.review === event)) {
      if (r.onsen_items) E.itemReceiver?.()?.report(r.onsen_items, 'completed')
      closeItem(r, { reason: 'handoff_done' })
    }
  }
  function holdCut(r: Row, by: string, output: string, cuts?: number): void {
    J().write('msg', r.id, 'queued', { reason: 'interrupted', gen: null, prompt_id: null, via_pull: null,
      cut_at: new Date().toISOString(), cut_by: by, output_by: output, cuts })
  }
  // The first interruption gets a hold. Further non-account failures count toward the cap
  // even if each new attempt emits another tool call.
  function retryingHold(r: Row): boolean {
    return !r.onsen_items && !!r.output_by && !!r.cut_at
  }
  function finish(pred: (r: Row) => boolean, how: Record<string, unknown> = {}): Row[] {
    const rs = items(r => r.state === 'bound' && pred(r))
    for (const r of rs) closeItem(r, how)
    return rs
  }
  function retireStaleTaskChecks(activeSid: string): void {
    for (const r of items(r => r.state === 'queued' && Array.isArray(r.task_checks) && !!r.target && r.target !== activeSid)) {
      closeItem(r, { reason: 'session_ended', gen: null })
    }
  }
  function closeItem(r: Row, how: Record<string, unknown>): void {
    J().write('msg', r.id, 'done', { reason: null, ...how })
    if (r.target === PRIVATE_MAIN_TARGET && how.reason !== 'cut_twice' && how.reason !== 'stop_failure_gave_up') privateNotices.delete(r.event)
    recordDelivery(() => E.done(J().get('msg', r.id)!))
  }

  // ------------------------------------------------------------------ WO-201: how a turn ended (Chiron resend audit 2026-11-27, mesh-13184; Joey TG chiron:2864)
  // Four cases, decided by how the turn the item was bound to ended, never by "the gen changed":
  //   1. a normal end (its final Stop): done (finish, `received: stop`).
  //   2. a compaction inside the turn: the turn goes on; nothing moves (sessionStart `goesOn`).
  //   3. no normal end, and NO genuine output after the binding: queue again (settle), or back off after a model error (failTurn).
  //   4. no normal end, output ALREADY there: hold with the cut's instructions. settle shares the cut cap across cases 3 and 4.
  const genuineAfter = (path: string, sinceMs: number): number | null => { try { return (E.genuineAfter ?? genuineAssistantAfterFile)(path, sinceMs) } catch { return null } }
  /** did the model say anything after item `r` was bound to a turn of gen `g`? 'stop': it reached done at a final Stop before (its turn then went on:
   *  turn_continued); a number: the ms of the first genuine assistant record of g's transcript after `bound_at` (liveness.ts: a response begun after the
   *  binding); 0: nothing; null: cannot tell (no transcript path, the file unreadable or too large) */
  function outputOf(g: Row, r: Row): 'stop' | string | number | null {
    if (r.received === 'stop') return 'stop'
    const h = hookOut.get(r.id)                                       // mesh-13196: M2's own hook fact, live (the transcript's last second may not be on disk yet)
    if (h && h.gen === g.id && h.prompt === r.prompt_id && h.at >= (Date.parse(String(r.bound_at ?? '')) || 0)) return `hook:${h.ev}`
    const tp = String(g.transcript_path ?? '')
    const since = Date.parse(String(r.bound_at ?? r.ts))            // no bound_at (bound before 1.59.1): the item's last line, later than its binding
    return tp && Number.isFinite(since) ? genuineAfter(tp, since) : null
  }
  const hasOutput = (o: 'stop' | string | number | null): boolean => typeof o === 'string' || (typeof o === 'number' && o > 0)
  /** what said there was output, for the held item's line (output_by): stop, hook:<event>, transcript */
  const outputBy = (o: 'stop' | string | number | null): string => typeof o === 'string' ? o : 'transcript'
  /** WO-201 (Chiron mesh-13196, lab: m-mwyr8ssj-1 bound 09:04:15.464, M2 tool_open react at 17.737, killed 0.6 s later; settle read the transcript at
   *  18.413 and found nothing, though three genuine records after the binding (17.398, 17.682, 18.269) were in it afterwards: the last second was not on
   *  disk yet). M2's own fact, received live: item id → the first hook event of the main (not a subagent's) for the item's own prompt, in its gen, after
   *  it was bound. Counted: PreToolUse / PostToolUse (the model emitted a tool call) and Stop (the model ended its response) for an item bound when its
   *  prompt began; for an item pulled into a running turn only Stop, since a tool call after the pull may belong to the response that was already streaming
   *  (the reason the transcript check keys on message.id). In memory: after a daemon restart the transcript alone answers, as before */
  const hookOut = new Map<string, { gen: string; prompt: string; ev: string; at: number }>()
  function noteOutput(g: Row, p: string, ev: string): void {
    const now = Date.now()
    for (const r of items(x => x.state === 'bound' && x.gen === g.id && x.prompt_id === p && (!x.via_pull || ev === 'Stop'))) {
      const h = hookOut.get(r.id)
      if (h && h.gen === g.id && h.prompt === p) continue
      hookOut.set(r.id, { gen: g.id, prompt: p, ev, at: now })
    }
    if (hookOut.size > 2000) for (const k of [...hookOut.keys()].slice(0, hookOut.size - 2000)) hookOut.delete(k)
  }
  /** gen `g` ends, or its process starts another session that is not a compaction of the running turn, while items `rs` are offered to it or bound to
   *  its turn (no normal end: cases 3 and 4 above):
   *  - offered, never bound: it never reached a turn: queued again (`why`), as before (an item never read cannot be a second copy).
   *  - bound, known output status: one more delivery (cuts, CUT_REOFFERS), then close with cut_twice. An item with output is held with cut_by;
   *    one with no output is queued again as before.
   *  - bound and it cannot be told: queued again as before (the failure Chiron prefers: one copy too many, never one lost), and the log says why. */
  function settle(g: Row, rs: Row[], why: string): { back: Row[]; held: Row[]; capped: Row[] } {
    const back: Row[] = [], held: Row[] = [], capped: Row[] = []
    const again = (r: Row, f: Record<string, unknown> = {}): void => { J().write('msg', r.id, 'queued', { reason: why, gen: null, prompt_id: null, via_pull: null, ...f }); back.push(r) }
    for (const r of rs) {
      if (endClaim(r, g, 'cut', (g.item_restart ?? g.item_restart_retry) === 'stuck' ? { note: '卡住重開' } : {})) continue
      if (r.state === 'offered') { again(r); continue }
      if (r.state !== 'bound') continue
      const out = outputOf(g, r)
      if (out == null) {
        E.log('info', `lanes: ${why} of gen ${g.id}: cannot tell whether the model said anything after item ${r.id} (${g.transcript_path ? `transcript ${g.transcript_path} unreadable or too large` : 'no transcript path'}): queued again as before`)
        again(r)
        continue
      }
      // In older journals a held process/session cut had cut_by but no cuts yet.
      const cuts = Number(r.cuts ?? (r.cut_by === 'gen_end' || r.cut_by === 'session_start')) + 1
      const output = hasOutput(out) ? outputBy(out) : undefined
      if (cuts <= CUT_REOFFERS) {
        if (output) { holdCut(r, why, output, cuts); held.push(r) }
        else again(r, { cuts })
        continue
      }
      closeItem(r, { reason: 'cut_twice', cuts, cut_by: why, output_by: output })
      capped.push(r)
    }
    if (held.length || capped.length) E.log('info', `lanes: ${why} of gen ${g.id}: ${itemCount(held)} item(s) held with interrupted work, ${itemCount(capped)} closed after two cuts, ${itemCount(back)} queued again`)
    return { back, held, capped }
  }
  // WO-S2: close automatic delivery, but retain the whole batch as one manual task.
  function tellClosed(rs: Row[], error?: string): void {
    const told = rs.filter(r => r.kind !== 'digest' && !r.review_ids)
    if (!told.length) return
    const id = `ho-cut-${told[0]!.id}`
    E.holdClosed?.(id, told.map(row => ({ row, text: deliveryText(row, contentOf(row)) })))
    for (const r of told) if (r.target === PRIVATE_MAIN_TARGET) privateNotices.delete(r.event)
    // Onsen owns the notice in take mode. Keep the manual task even for a pre-take batch.
    if (takingItems()) return
    const cause = (r: Row) => {
      if (error) return `主線回合又以錯誤結束（${error}），這些訊息已經交給它 ${r.fails} 次都沒成功。`
      const end = r.cut_by === 'gen_end' ? '結束了（行程不在了）' : '換了一個 session'
      return `主線兩次在讀進下面的訊息之後、${r.output_by ? '處理到一半' : '還沒有任何輸出'}就${end}。`
    }
    // Preview the public notification only. Private delivery text stays in the handoff.
    const preview = (r: Row) => `「${Array.from(contentOf(r).replace(/\s+/g, ' ')).slice(0, 80).join('')}」`
    const lines = Array.from(Map.groupBy(told, cause), ([sentence, group]) =>
      `${sentence}為了不一直重來，這 ${group.length} 則不會再自動交給主線：${group.map(preview).join('；')}。`)
    tellJoey(`${lines.join('\n')}已列入待辦。全文：message("${id}")`,
      'main-cut', [...new Set(told.map(r => String(r.event ?? '')).filter(Boolean))])
  }
  type FailedTurn = { err: string; now: number; retrying: Row[]; parked: Row[]; closed: Row[] }
  /** WO-201 (point 4, inventory L5): turn `p` of gen `g` ended in a StopFailure that is not an account kind (server_error, an overload, unknown). An item
   *  with output gets one hold (case 4: holdCut, cut_by stop_failure:<err>). A failed retry of that hold, or an item with no known
   *  output, is offered again after a backoff, wallBackoff(err, fails − 1) (for these kinds the main wall's base,
   *  LANES_WALL_PROBE_MS 300 s; it was the next 5-second pump, no gap and no cap). `fails` counts the failed turns per item; a person keeps the same backoff after MAIN_FAIL_MAX and is announced once at that count. Only a program is parked
   *  (reason stop_failure_cap: neither offered nor pulled) and takes the stuck path (the episode opens; Joey is told once, main-stuck). The gen's next final
   *  Stop (the model answers again) lets the waiting and the parked items go (releaseFailed), a parked one once: failing again it is closed (done, reason
   *  stop_failure_gave_up) and Joey is told which. An item offered and never bound was not in the turn: queued again as before. The gen is idle, as before */
  // count_failure saturates at three. The third failed turn starts with
  // two failures. Old Item references have no count, only the local journal.
  function thirdFailure(ref: ItemRef): boolean {
    if (!personMessage(ref)) return false
    if (ref.failures != null) return ref.failures === 2
    let failures = 0
    for (const row of J().deliveries(ref.onsen_item_id)) {
      if (row.reason === 'error' && ++failures >= 3) return false
    }
    return failures === 2
  }
  function failTurn(g: Row, p: string, err: string): void {
    const failure: FailedTurn = { err, now: Date.now(), retrying: [], parked: [], closed: [] }
    const { now, parked, closed } = failure
    const rs = unsettled(g, p)
    const held: Row[] = []
    for (const r of unfinished(rs, false)) {
      const notify = r.state === 'bound' && r.onsen_items?.some(thirdFailure)
      if (endClaim(r, g, 'error', {}, failure)) {
        if (notify) failure.retrying.push(r)
        continue
      }
      if (r.state !== 'bound') {
        J().write('msg', r.id, 'queued', { reason: `stop_failure:${err}`, gen: null, prompt_id: null, via_pull: null })
        continue
      }
      if (!retryingHold(r)) {
        const out = outputOf(g, r)
        if (hasOutput(out)) { holdCut(r, `stop_failure:${err}`, outputBy(out)); held.push(r); continue }
        if (out == null) E.log('info', `lanes: StopFailure ${err} of gen ${g.id}: cannot tell whether the model said anything after item ${r.id}: the refused-turn retry`)
      }
      retryFailure(r, failure)
    }
    setTurn(g, 'idle', { error: err, prompt_id: null, tool_open: null, stopped_prompt: null, cut_turn: bareCut(g, rs, err, now) })
    const waiting = items(r => r.state === 'queued' && typeof r.reason === 'string' && r.reason === `stop_failure:${err}` && Number(r.fail_retry_at ?? 0) > now)
    E.log('info', `lanes: main gen ${g.id}: turn ${p || '(none)'} ended in StopFailure ${err}: ${itemCount(waiting)} item(s) wait ${Math.round(backoff(err, 0) / 1000)} s or the next good turn, ${itemCount(parked)} parked at the cap (${MAIN_FAIL_MAX}), ${itemCount(closed)} closed, ${itemCount(held)} held with interrupted work`)
    reportFailures(g, failure)
  }
  function retryFailure(r: Row, failure: FailedTurn): void {
    const { err, now, parked, closed } = failure
    const fails = Number(r.fails ?? 0) + 1
    const back = { gen: null, prompt_id: null, via_pull: null, fails }
    if (fails < MAIN_FAIL_MAX || r.kind === 'joey') {
      J().write('msg', r.id, 'queued', { ...back, reason: `stop_failure:${err}`, fail_retry_at: now + backoff(err, fails - 1) })
      if (fails === MAIN_FAIL_MAX) failure.retrying.push(r)
    } else if (!r.fail_released) {
      J().write('msg', r.id, 'queued', { ...back, reason: 'stop_failure_cap', fail_retry_at: null })
      parked.push(r)
    } else {
      closeItem(r, { reason: 'stop_failure_gave_up', fails, gen: null })
      closed.push(r)
    }
  }
  function reportFailures(g: Row, failure: FailedTurn): void {
    const { err, now, parked, closed } = failure
    const taken = failure.retrying.some(r => r.onsen_items)
    if (taken ? !itemAlarm : (failure.retrying.length && !stuck && !parked.length)) {
      if (taken) itemAlarm = true
      const previews = failure.retrying.map(r => `「${contentOf(r).replace(/\s+/g, ' ').slice(0, 60)}」`).join('、')
      // Only this alarm is local even when the server owns the count.
      if (!taken) stuck = { gen: g.id, prompt: null, at: now }
      const notify = taken ? E.tellJoey : tellJoey
      const n = taken ? 3 : MAIN_FAIL_MAX
      notify(`主線疑似卡死：${failure.retrying.length} 則訊息交給它 ${n} 次，${n} 次回合都以錯誤結束（${err}）：${previews}。`, 'main-stuck')
    }
    if (parked.length) {
      const queued = items(r => r.state === 'queued' && owed(r)).length
      const text = `主線疑似卡死：${parked.length} 則訊息交給它 ${MAIN_FAIL_MAX} 次，${MAIN_FAIL_MAX} 次回合都以錯誤結束（${err}），先不再交給它：${parked.filter(r => r.kind !== 'digest').map(r => `「${contentOf(r).replace(/\s+/g, ' ').slice(0, 60)}」`).join('、')}。主線下一次正常結束一個回合，我會再交給它一次。有 ${queued} 則訊息等它。`
      if (!stuck) { stuck = { gen: g.id, prompt: null, at: now }; tellJoey(text, 'main-stuck') }
      else E.log('info', `lanes: ${parked.length} item(s) parked at the StopFailure cap during an open stuck episode (Joey was told once): ${parked.map(r => r.id).join(', ')}`)
    }
    tellClosed(closed, err)
  }
  /** WO-201 (point 4): the gen ended a turn with a final Stop: the model answers again. The items a failed turn left waiting go now; the parked ones go once
   *  (fail_released: parked again they are closed) */
  function releaseFailed(): void {
    itemAlarm = false
    const rs = items(r => waitsRetry(r))
    for (const r of rs) J().write('msg', r.id, 'queued', r.reason === 'stop_failure_cap' ? { reason: 'stop_failure_released', fail_released: true, fail_retry_at: null } : { fail_retry_at: null })
    if (rs.length) E.log('info', `lanes: a turn of the main ended with Stop: ${rs.length} item(s) a failed turn left waiting are offered again`)
  }

  // ------------------------------------------------------------------ M2 transitions
  /** Included in the same journal write as the turn end. An undefined field keeps the previous fact. */
  function bareCut(g: Row, rs: Row[], why: string, at = Date.now()): CutTurn | undefined {
    if (g.resume_sent != null || itemCount(rs)) return
    // A replayed StopFailure can arrive after endClaim closed the prompt's M1 rows.
    if (g.prompt_id && takingItems() && forPrompt(g.prompt_id, r => r.onsen_items).length) return
    if (why === 'gen_end') {
      let n: number | null | undefined
      try { if (g.session_id) n = E.registry?.backgroundAgents(g.session_id) } catch {}
      return { at, why, ...(n && n > 0 ? { background_agents: n } : {}) }
    }
    return ACCOUNT_WALL.has(why) ? { at, why } : { at, why, retry_at: at + backoff(why, 0) }
  }
  function setMain(g: Row, state: MainPhase, fields: Record<string, unknown> = {}): void {
    const cut = fields.cut_turn as CutTurn | undefined
    if (cut && takingItems()) {
      J().write('main', g.id, state, { ...fields, ...resumes.cutFields(g, cut, E.agent) })
      resumes.sync()
    } else J().write('main', g.id, state, fields)
  }
  function syncResumes(): void {
    if (!takingItems()) return
    const g = latestMain()
    // A pull-era cut can survive an upgrade or the startup probe. Transfer only an unsent one.
    if (g?.cut_turn && g.resume_sent !== g.cut_turn.at && localResumeInFlight?.at !== g.cut_turn.at) setMain(g, g.state as MainPhase, { cut_turn: g.cut_turn })
    else resumes.sync()
  }
  function setTurn(g: Row, state: MainPhase, fields: Record<string, unknown>): void {
    setMain(g, state, { ...cursors.get(g), ...fields })
  }
  // A session switch only cuts its own prompts. A process exit cuts every outstanding binding.
  function cutSession(g: Row, prompt?: string): Row[] {
    if (!prompt && !g.interrupted_prompt) return []
    const rows = unfinished(unsettled(g).filter(r => r.prompt_id && (r.prompt_id === g.interrupted_prompt || r.prompt_id === prompt)))
    if (g.interrupted_prompt) cutTurn(g, rows.filter(r => r.prompt_id === g.interrupted_prompt))
    return prompt ? settle(g, rows.filter(r => r.prompt_id === prompt), 'session_start').capped : []
  }
  function endGen(g: Row, why: EndReason): void {
    if (g.state === 'gone') return
    E.itemReceiver?.()?.claims.cutBackground?.(g.session_id)
    // Count the original bindings for bareCut, then group replies once across the whole process cut.
    const rs = unsettled(g)
    const cutFact = why !== 'asked' && g.prompt_id && (g.state === 'in_turn' || (g.state === 'walled' && !g.cut_turn))
      ? bareCut(g, rs.filter(r => !r.prompt_id || r.prompt_id === g.prompt_id), 'gen_end') : undefined
    const remaining = unfinished(rs)
    if (g.interrupted_prompt) cutTurn(g, remaining.filter(r => r.prompt_id === g.interrupted_prompt))
    resumes.endInput(g.session_id)
    // 002j (5018d39), kept as data: a restart Joey asked for does not hand the cut turn back to the new main; Joey gets one line instead.
    // A targeted reply still requires review. The deliberate restart closes the remaining deliveries.
    const stopping = why === 'asked' && g.prompt_id ? remaining.filter(r => r.prompt_id === g.prompt_id && r.onsen_items && r.state === 'bound') : []
    for (const r of stopping) endClaim(r, g, 'cut')
    const cut = why === 'asked' && g.prompt_id ? [...stopping, ...finish(r => r.gen === g.id && r.prompt_id === g.prompt_id, { reason: 'asked_restart' })] : []
    const { back, capped } = settle(g, remaining.filter(r => r.state === 'offered' || r.state === 'bound'), 'gen_end')
    setMain(g, 'gone', { interrupted_prompt: null, end_reason: why, item_restart: null, item_restart_retry: null, item_restart_at: null, prompt_id: null, tool_open: null, stopped_prompt: null, cut_turn: cutFact })
    cursors.delete(g)
    if (cur === g.id) cur = null
    pendingEnd.delete(g.id); lastEventAt.delete(g.id); work.delete(g.id)
    if (stuck?.gen === g.id && !stuck.undelivered) stuck = null              // 002w (E): what nobody could take is still waiting: that episode goes on
    // 002q (T8-R): the notice is the line Joey gets about each cut message, so it is on their events (it meets their Joey line)
    // 002y (X-4; 002x T8-R a-r3: 2013 answered by msg 2014 at 1388.88, /restart at 1389.42, the notice msg 2017 still said 「還要處理的話請再說一次」):
    // only a cut message whose Joey line is still owed (M3: mainOwed, kind joey) is named; one the main already answered is closed (done, as every cut
    // item) without that sentence. An item with no event cannot be judged: it is named, as before. No such message: no notice.
    const told = cut.filter(r => r.kind !== 'digest')
    const evs = [...new Set(told.map(r => String(r.event ?? '')).filter(Boolean))]
    const owesJoey = E.mainOwed ? new Set(E.mainOwed(evs).filter(x => (x.kinds ?? []).includes('joey')).map(x => x.id)) : null
    const still = owesJoey ? told.filter(r => !r.event || owesJoey.has(String(r.event))) : told
    if (still.length) tellJoey(`主線被指令重啟（/restart 或 /kill_stuck）。重啟時它正在處理的 ${still.length} 則訊息不會自動交給新的主線：${still.map(r => contentOf(r).replace(/\s+/g, ' ').slice(0, 80)).join('；')}。還要處理的話請再說一次。`, 'asked-restart',
      [...new Set(still.map(r => String(r.event ?? '')).filter(Boolean))])
    if (still.length < told.length) E.log('info', `lanes: asked restart of gen ${g.id}: ${told.length - still.length} cut message(s) already answered, closed without the notice`)
    E.log('info', `lanes: main gen ${g.id} gone (${why}); ${back.length} item(s) queued again`)
    tellClosed(capped)
    try { E.genChanged(null) } catch (e) { E.log('error','lanes: main generation observer: '+e) }
  }
  function promptRefs(dids: string[]): Set<string> {
    const ids = new Set(dids.flatMap(d => String(d).split(',')).map(s => s.trim()).filter(Boolean))
    for (const id of [...ids]) {
      for (const ref of J().get('msg', id)?.onsen_items ?? []) ids.add(ref.onsen_item_id)
    }
    return ids
  }
  function identifies(ids: Set<string>, r: Row): boolean {
    return ids.has(r.id) || !!r.onsen_items?.some((ref: ItemRef) => ids.has(ref.onsen_item_id))
  }
  function namedDelivery(ids: Set<string>): boolean {
    for (const id of ids) {
      const r = J().get('msg', id)
      if (r && r.kind !== 'digest') return true
      for (const delivery of J().deliveries(id)) if (delivery.kind !== 'digest') return true
    }
    return false
  }
  function beginTurn(g: Row, prompt: string, ids?: Set<string>, source?: string): void {
    if (g.stopped_prompt === prompt && g.prompt_id !== prompt) continueTurn(g, prompt)
    const open = g.prompt_id === prompt
    const receiver = E.itemReceiver?.()
    const backgroundNotice = takingItems() && source === 'task-notification'
    // 1.59.31: a continuing prompt can take a fresh offer only if it names it
    if (open && !ids?.size) return
    if (open && ids) {
      // A tool hook can bind the offer before the prompt receipt identifies which text arrived.
      for (const r of items(r => r.state === 'bound' && r.gen === g.id && r.prompt_id === prompt && r.carried_resume
        && r.resume_told !== prompt && identifies(ids, r))) J().write('msg', r.id, 'bound', { resume_told: prompt })
    }
    const canBind = (r: Row) => {
      const named = ids && identifies(ids, r), resume = isResume(r)
      if ((open || backgroundNotice || resume && resumes.awaitingInput(r.onsen_items[0].onsen_item_id)) && !named) return false
      if (resume && (ids && !named || resumes.cancelling(r.onsen_items[0].onsen_item_id))) return false
      const offered = r.state === 'offered' && r.gen === g.id
      const queued = r.state === 'queued' && forGen(r, g) && (named || !ids && resume && inFlight.has(r.id))
      return (offered || queued) && (!r.onsen_items || r.onsen_items.every((ref: ItemRef) => receiver?.claims.owns(ref.onsen_item_id))
        || resume && named && resumes.awaitingInput(r.onsen_items[0].onsen_item_id))
    }
    if (!open && !backgroundNotice && source !== 'StopFailure' && takingItems()) {
      syncResumes()
      // A named delivery identifies this turn even when re-taking it failed. Without a prompt hook,
      // an offered Item with its current claim identifies the delivery that reached this generation.
      if (g.resume_items) {
        const delivered = ids ? namedDelivery(ids) : items(r => r.kind !== 'digest' && canBind(r)).length > 0
        if (!delivered) resumes.supersede(g.session_id, ids ? undefined : prompt)
      }
    }
    if (!open) {
      // a turn that never got Stop or StopFailure, or (1.59.31) one its transcript showed interrupted: its items ride this turn
      if (g.interrupted_prompt || g.prompt_id) cutTurn(g, unfinished(unsettled(g, g.interrupted_prompt || g.prompt_id)))
      outputs.clear(); calls.clear(); openTools.delete(g.id)
      starts.set(g.id, { prompt, at: new Date().toISOString(), prev: starts.get(g.id)?.at ?? null })
      startCursor(g)
      setTurn(g, 'in_turn', { prompt_id: prompt, tool_open: null, stopped_prompt: null, interrupted_prompt: null,
        interrupt_wake: null, ended_by: null })
    }
    const accepted = items(canBind)
    if (backgroundNotice && !accepted.length) {
      const carried = turnWork(g, prompt)
      if (carried.carried) receiver?.claims.continueBackground(carried.items.flatMap(r => r.onsen_items ?? []), g.session_id, prompt)
    }
    bindClaims(accepted,prompt,g.session_id)
    const at = new Date().toISOString()
    if (accepted.length) recordDelivery(() => {
      const bindings = accepted.map(r=>({id:r.id,fields:{ gen: g.id, prompt_id: prompt, bound_at: at,
        ...(countdown() && { interrupted_countdown: alarm!.id }),
        ...(isResume(r) && !receiver?.claims.owns(r.onsen_items[0].onsen_item_id) ? { resume_claim: { session: g.session_id, prompt } } : {}),
        ...(r.carried_resume ? { resume_told: ids && identifies(ids, r) ? prompt : null } : {}) }}))
      J().writePull(bindings,bound=>E.recordPeerClaims?.(bound),[],prompt)
    })
    for (const r of accepted) if (isResume(r)) resumes.resolveInput(r.onsen_items[0].onsen_item_id, true)
    if (accepted.length) recordDelivery(() => {
      E.bound?.(accepted.map(r => J().get('msg', r.id)!))
      delivered(accepted.map(r => r.id))
    })
  }
  /** the prompt the gen last stopped is running again: a Stop hook other than ours blocked that Stop. The turn was not over: it re-opens, and
   *  what that Stop closed is bound to it again. An item offered in the gap is not this turn's: it opens its own prompt (beginTurn). */
  function continueTurn(g: Row, prompt: string): void {
    E.itemReceiver?.()?.claims.continued(g.session_id, prompt)
    startCursor(g)
    setTurn(g, 'in_turn', { prompt_id: prompt, tool_open: null, stopped_prompt: null, interrupted_prompt: null, interrupt_wake: null,
      ended_by: null })
    const pending = pendingUndelivered()
    if (pending && pending.items.every(it => it.reason === 'working' && !it.delivered)) {
      stuck = null
      recordUndelivered({ undelivered_notice: null, undelivered_since: null })
    }
    const back = forPrompt(prompt, r => r.state === 'done' && r.gen === g.id)
    for (const r of back) {
      J().write('msg', r.id, 'bound', { reason: 'turn_continued' })
      recordDelivery(() => E.undone(J().get('msg', r.id)!))
    }
    E.log('info', `lanes: main gen ${g.id}: turn ${prompt} went on after its Stop (another Stop hook held it); ${back.length} item(s) bound again`)
  }
  const backoff = (kind: string, failures: number): number => E.wallBackoff ? E.wallBackoff(kind, failures) : Math.min(1_800_000, 300_000 * 2 ** Math.min(20, failures))

  function outboundToolReply(g: Row, p: string, b: MainEvent): MainReply {
    const send = /__send_to_agent$/.test(String(b.tool_name ?? ''))
    if (!send && !/__reply$/.test(String(b.tool_name ?? ''))) return {}
    let mark: string | undefined
    // lanes-golive (A5): the WO-99 lines. no_reply is a mail field; a call ends a conversation as the answer to a call (reply_to, auto no_reply);
    // a feed post has no addressee. Already ending (or not a send to anyone): no mark.
    const line = String(b.tool_input?.line ?? '')
    // A call without reply_to starts a new exchange, even in a turn carrying this peer's stop.
    const canMark = line !== 'feed' && line !== 'call' && b.tool_input?.no_reply !== true
    if (send && canMark && E.stoppedPeers) {
      // 002v (002s r2 C04, u002s-C04-s2-r2-20261119-215937): the thread gate stopped the conversation and handed its last message to this turn; the
      // main's answer to that peer ends it. "不用回" is the router's to enforce (identity.md), not the model's to remember: the hook marks the send.
      const to = String(b.tool_input?.to ?? '').trim().toLowerCase()
      if (to && E.stoppedPeers(turnWork(g, p).events).includes(to)) mark = `the conversation with ${to} was stopped by the thread gate; this answer ends it`
    }
    // PL5: the summary gate judges the reply against this turn; 002w (F, gap 18): its C16 claims check judges a send_to_agent the same way
    return { turn: turnOf(g, p), ...(mark ? { mark_no_reply: mark } : {}) }
  }

  /** /lanes/main-event: every hook event of the main. The reply is what the hook prints. */
  async function mainEvent(b: MainEvent): Promise<MainReply> {
    if (stopped || J().failed) return {}
    active++
    try { return await handleMainEvent(b) } finally { finished() }
  }
  async function handleMainEvent(b: MainEvent): Promise<MainReply> {
    takeEpoch++                                                             // 1.59.40: a handed-back row may be claimed again
    const pid = Number(b.pid) || 0
    const ev = String(b.event ?? '')
    // 1.59.41 (Chiron #203365, WO-201 remeasure 12-05): main-hook.py sends a subagent's event as sub:true and nothing more (no source, no transcript_path,
    // no prompt_id). A subagent's own auto-compaction fires a SessionStart: the 8 source-less SessionStarts on sandwich-master since 12-03 each came
    // 0.1–0.5 s after a compaction of a subagent of the same session. Taken as the main's it re-registered the main's row: inside a watched turn
    // 1.59.40's source==null pass kept the turn, but idle, or in a turn this daemon life did not watch, it dropped the row's transcript_path,
    // prompt_id and cursor. It is the subagent's: like its other events a sign of life in an open turn, nothing when idle. (1.59.40's pass stays
    // in sessionStart as a guard for a source-less SessionStart that is not marked sub.)
    if (ev === 'SessionStart' && !b.sub) return withMailbox(sessionStart(b, pid), b)
    if (ev === 'SessionStart') E.log('info', `lanes: SessionStart of a subagent (session ${b.session_id ?? '?'}, pid ${pid}): not the main's; a sign of life only (#203365)`)
    let g = currentGen()
    const heldStop = ev === 'StopHeld'
    // A held notification acknowledges only the matching open or provisionally interrupted turn.
    if (heldStop && (!g || !b.prompt_id || (g.prompt_id !== b.prompt_id && g.interrupted_prompt !== b.prompt_id))) return {}
    // 1.53.1 (Mnemosyne #12058, Chiron #12069: builder on txmonster, 2026-11-25): a main whose SessionStart never reached this daemon (the TUI started
    // before the daemon answered, or the daemon restarted under it) was never the main again until its TUI restarted: every later event was "not the
    // main" and its hand-overs piled up unread. With no live gen, any hook event of the registered session (main-expected) adopts it, as its
    // SessionStart would have; the event is then handled as usual. A different session id, or a live gen of another process, is not adopted.
    // An unmarked child can supply its own transcript on both tool hooks, even during adoption.
    // Never let the call being checked choose the file that proves it belongs to the main.
    const transcript = ev === 'PreToolUse' || ev === 'PostToolUse' ? undefined : b.transcript_path
    if (!g && pid && E.expectedSession().includes(String(b.session_id ?? ''))) {
      const r = sessionStart({ ...b, transcript_path: transcript, source: 'adopt' }, pid)
      if (r.accepted !== false) { E.log('info', `lanes: main adopted on ${ev} (no SessionStart reached this daemon) session=${b.session_id} pid=${pid}`); g = currentGen() }
    }
    if (!g || !pid || Number(g.pid) !== pid) return {}                       // not the main: nothing of it is tracked
    if (g.session_ended && ev !== 'SessionEnd') return {}
    if (b.session_id && b.session_id !== g.session_id) {
      // The main PID and open prompt identify the turn for the outbound claims check.
      // A hook from another session may read that turn but cannot advance its cursor or reopen it.
      if (!b.sub && ev === 'PreToolUse' && g.state === 'in_turn' && b.prompt_id && b.prompt_id === g.prompt_id)
        return outboundToolReply(g, b.prompt_id, b)
      return {}
    }
    // 002r (H05): a subagent's tool call. It starts, continues and ends no turn of the main, opens no tool of the main and is no boundary to pull at
    // (the pulled message would land in the subagent). While the main's turn is open (it waits on its Agent call) the subagent's work is the gen's
    // sign of life; an idle main that leaves an offer untaken is not excused by its background agents.
    if (g.item_restart && ev !== 'SessionEnd') return {}
    if ((g.item_restart || g.item_restart_retry) && ev === 'SessionEnd' && E.pidAlive(pid)) return {}
    if (g.item_restart_retry === 'stuck' && ev !== 'SessionEnd') setMain(g, g.state as MainPhase, { item_restart_retry: null, item_restart_at: g.item_restart_at ?? Date.now() })
    if (b.sub && g.state !== 'in_turn') return {}
    lastEventAt.set(g.id, Date.now())
    idleSince = null
    if (stuck && !stuck.undelivered && stuck.gen === g.id) {
      stuck = null
      if (ev === 'StopFailure' && ACCOUNT_WALL.has(String(b.error))) {
        // A new wall gets main-wall-up below. A wall carried across a restart gets no second alert.
        if (g.wall_since) tellJoey('剛才疑似卡死的主線有回應了，目前仍受模型使用限制，還不能繼續。', 'main-stuck-wall')
      } else tellJoey('主線又有動靜了（hook 事件恢復），疑似卡死解除。', 'main-unstuck')
    }
    if (b.sub) {
      if (ev === 'PostToolUse' && pullable(g)) logPull(b, 'subagent', true)
      return {}
    }
    if (b.prompt_id) { if (seenPrompts.size > 2000) seenPrompts.clear(); seenPrompts.add(String(b.prompt_id)) }   // 1.59.38: this daemon watched this turn run
    const cursor = cursors.get(g) ?? startCursor(g, g.interrupted_uuid)
    if (transcript && transcript !== g.transcript_path) {
      cursor.turn_mark = turnMark(transcript)
      setMain(g, g.state as MainPhase, { transcript_path: transcript, turn_mark: cursor.turn_mark })
    }
    const p = String(b.prompt_id ?? '')
    if (p && ev !== 'SessionEnd' && g.interrupted_prompt === p) reopen(g, p, ev, turnMark(g.transcript_path))
    else if (p && g.prompt_id === p) {
      // A marker already on disk before this hook cannot cut the turn on the next poll.
      const mark = turnMark(g.transcript_path)
      const previous = cursor.turn_mark
      if (mark?.size !== previous?.size || mark?.ino !== previous?.ino || mark?.path !== previous?.path)
        cursor.turn_since = Date.now()
      cursor.turn_mark = mark
    }
    if (E.openWorkStop && b.task_list_id !== undefined && (!b.session_id || b.session_id === g.session_id)) {
      const list = taskListId(g.session_id, b.task_list_id)
      if (list !== g.task_list_id) setTurn(g, g.state as MainPhase, { task_list_id: list })
    }
    if (heldStop) {
      if (!g.stop_held) setTurn(g, 'in_turn', { stop_held: true })
      return {}
    }
    if (g.stop_held) setTurn(g, g.state as MainPhase, { stop_held: null })
    // WO-201 (mesh-13196): before this event binds or pulls anything, the items already bound to this prompt get M2's own output fact (noteOutput)
    if (p && (ev === 'PreToolUse' || ev === 'PostToolUse' || ev === 'Stop')) noteOutput(g, p, ev)
    switch (ev) {
      case 'UserPromptSubmit': {
        let got: Row[] = []
        if (p) {
          const ids = promptRefs((takingItems() ? b.channel_dids ?? b.dids : b.dids) ?? [])
          const late = ids.size ? items(r => r.state === 'queued' && r.onsen_items && identifies(ids, r)) : []
          // Record a queued resume's positive receipt before a re-take can find the Item under another claim.
          const toClaim = late.filter(r => !isResume(r) || !resumes.awaitingInput(r.onsen_items[0].onsen_item_id))
          if (toClaim.length) await receiveRows(toClaim, true, () => currentGen() === g, true)
          // 1.59.31: keep the cut payload out of the stream offer. Only a distinct prompt may receive it.
          const riders = g.interrupted_prompt && ids.size ? new Set(unsettled(g, g.interrupted_prompt).map(r => r.id)) : null
          beginTurn(g, p, ids, b.source)
          if (toClaim.length !== late.length) await pump('resume-ready')
          if (riders?.size) got = await pull(g, p, b, riders)
        }
        // lanes-golive (Chiron line8-delivery-20261122: on --resume a SessionStart hook's context reached the conversation in 25 of 334 resumes; startup, clear
        // and compact do get it): the main-only rules go with the session's first prompt (a typed one, or a delivered item's) when its SessionStart could
        // not carry them, and again after a compaction (PreCompact clears the mark). Once per session.
        const row = J().get('main', g.id)!
        const reminder = [E.openWorkStop ? OPEN_WORK_REMINDER : '', got.length ? renderPulled(got) : ''].filter(Boolean).join('\n')
        if (row.rules_shown === row.session_id) return withRestartNote(reminder ? { additionalContext: reminder } : {}, b)
        setTurn(row, row.state as MainPhase, { rules_shown: row.session_id })
        const context = E.context(E.agent, String(row.session_id))
        return withMailbox({ additionalContext: reminder ? `${context}\n${reminder}` : context }, b)
      }
      case 'PreCompact': {
        const row = J().get('main', g.id)!
        if (row.rules_shown) setTurn(row, row.state as MainPhase, { rules_shown: null })    // the compacted conversation needs the rules again
        return {}
      }
      case 'PreToolUse': {
        if (p) {
          beginTurn(g, p, undefined, b.source); setTurn(J().get('main', g.id)!, 'in_turn', { tool_open: String(b.tool_name ?? 'tool') })
          // The hook's brief names the field this call is about. lanes.ts masks it.
          openTools.set(g.id, { name: String(b.tool_name ?? 'tool'), input: b.tool_brief ?? b.tool_input ?? null, at: new Date().toISOString() })
          toolBound.set(g.id, toolSilenceMs(b.tool_timeout_ms, takingItems() ? b.tool_name : undefined))
        } else if (!takingItems()) return {}
        { const deny = await E.toolGate?.(String(b.tool_name ?? ''), b.tool_input ?? {}); if (deny) return { deny } }     // 002w (D): refused before it runs
        if (!p) return {}
        return outboundToolReply(g, p, b)
      }
      case 'PostToolUse': {
        if (!p) return withRestartNote({}, b)
        beginTurn(g, p, undefined, b.source)
        const n = String(b.tool_name ?? '')
        if (/(__reply|__send_to_agent)$/.test(n) && b.tool_input?.text) (outputs.get(p) ?? outputs.set(p, []).get(p)!).push({
          to: String(b.tool_input.to ?? (n.endsWith('__reply') ? 'Joey' : '')), reply_to: String(b.tool_input.reply_to ?? ''), text: String(b.tool_input.text) })
        { const list = calls.get(p) ?? calls.set(p, []).get(p)!; list.push({ name: n, input: b.tool_input ?? {}, result: String(b.tool_response ?? ''), error: !!b.tool_error }); if (list.length > 40) list.shift() }
        setTurn(J().get('main', g.id)!, 'in_turn', { tool_open: null }); openTools.delete(g.id)
        try { E.toolDone?.(n, b.tool_input ?? {}, String(b.tool_response ?? ''), !!b.tool_error, b.tool_exit_code) } catch (e) { E.log('error', `lanes: toolDone ${n}: ${e}`) }
        const got = await pull(J().get('main', g.id)!, p, b)
        const hint = n === 'Bash' ? E.crawlHint?.(b.tool_input?.command) : ''
        const additionalContext = [got.length ? renderPulled(got) : '', hint].filter(Boolean).join('\n')
        return withRestartNote(additionalContext ? { additionalContext } : {}, b)
      }
      case 'Stop': {
        if (b.phase === 'owed') {
          if (!p || b.stop_hook_active || !takingItems() || g.state !== 'in_turn' || g.prompt_id !== p) return {}
          const holding = g.owed_hold === p
          const prior: string[] = holding ? g.owed_events ?? [] : []
          const rows = unsettled(g, p).filter(r => r.state === 'bound' && !prior.includes(r.event) && b.owed_mids?.includes(aidItem(r).mid))
          if (!rows.length) return {}
          markOwed(g, p, rows, [...prior, ...rows.map(r => r.event)])
          return holding ? {} : { accepted: true }
        }
        if (p) beginTurn(g, p, undefined, b.source)
        const session = b.session_id || g.session_id
        if (b.phase !== 'final') {
          if (p) {
            const got = await pull(J().get('main', g.id)!, p, b)
            if (currentGen() !== g || g.state !== 'in_turn' || g.prompt_id !== p) return {}
            if (got.length) {
              return { block: '這一輪先不要結束。' + renderPulled(got) }
            }
          }
          // The setter may stop to wait. A new prompt opened by an interrupt
          // still owes its own Tasks, even if it has already answered Joey.
          const t = p ? turnWork(g, p) : null
          const checkWork = !countdown() || (t && !t.carried && t.items.some(r => r.interrupted_countdown === alarm!.id))
          const openWork = checkWork && E.openWorkStop?.check(session, taskListId(session, b.task_list_id), p, b.stop_hook_active === true)
          // A hook without a prompt ID still identifies the main's Tasks. Only a named turn can bind or finish deliveries.
          if (!t) return openWork ? { block: openWork } : {}
          // 002q (M3), 002w (B): the main's turn may not end silently while it still owes what the turn works on, the rule the lane stop applies to a
          // lane: a Joey line, a peer's answer, a scheduler receipt, handed to it or open on what it owns. Code, no model, before the aids; over turnWork
          // (a turn that took in nothing is asked about the work it carries on). One hold per turn (owed_hold on the gen), naming each: the next Stop of
          // the same turn ends it, and what is still owed stays open on its event.
          const gen = J().get('main', g.id)!
          const take = takingItems()
          let block: string | undefined
          // A delivery above or another gate can set stop_hook_active before
          // the first report check. Only our own hold spends this turn's chance.
          const alreadyHeld = gen.owed_hold === p
          if (!alreadyHeld && E.mainOwed && !(take && t.carried)) {
            const owed = E.mainOwed(t.events, p)
            if (owed.length) {
              markOwed(gen, p, t.items, owed.map(o => o.id))
              block = `（收尾核對，不是新的指示：下面是你這一輪已經收過的訊息，做過的不要重做，漏掉的才處理）這一輪還欠事沒交代，先不要結束：${owed.map(o => `#${o.messageId ?? o.id} ${o.from}「${firstWords(o.text)}」：${o.owes.join('、')}`).join('；')}。Joey 用 reply 回（一則可以回全部），同事用 send_to_agent 回，排程用 ~/.claude/tools/btcc-receipt complete <run> 回執；做完再結束這一輪。`
            }
          }
          const itemStop: MainReply = take ? { item_stop: !block && (alreadyHeld || t.carried) ? 'done' : 'check' } : {}
          if (openWork) {
            setTurn(gen, 'in_turn', { stop_held: true })
            block = block ? `${block}\n${openWork}` : openWork
          }
          if (block && !take) return { block }
          const its = t.carried ? [] : t.items.filter(r => r.state === 'bound').map(aidItem), w = t.carried ? work.get(g.id) : undefined
          return { ...itemStop, ...(block && { block }), items: its, outputs: outputs.get(p) ?? [], ...(w ? { context: { items: w.items, outputs: w.outputs } } : {}),
            turn: turnOf(J().get('main', g.id)!, p), ...(E.memory ? E.memory() : { proposals: [], curator: false }) }   // PL5: the memory gate's facts
        }
        E.openWorkStop?.stopped(session, p)
        if (!p) return {}
        { // 002v: the work this turn leaves for the next (the turn's items, or the outputs it adds to the work it carried on)
          const mine = forPrompt(p, r => r.gen === g.id && (r.state === 'bound' || r.state === 'done') && r.kind !== 'digest')
          for (const r of mine) if (r.carried_resume?.session === g.session_id && r.resume_told === p && r.state === 'bound') resumes.withdraw(r.carried_resume)
          const outs = outputs.get(p) ?? [], w = work.get(g.id)
          if (mine.length) work.set(g.id, { items: mine.map(aidItem).slice(-6), outputs: outs.slice(-12), ids: mine.map(r => r.id),
            events: [...new Set(mine.map(r => String(r.event ?? '')).filter(Boolean))] })
          else if (w && outs.length) w.outputs = [...w.outputs, ...outs].slice(-12)
        }
        E.itemReceiver?.()?.claims.finalStop(g.session_id, p)
        finish(r => r.gen === g.id && r.prompt_id === p, { received: 'stop' })      // WO-201 case 1; if the turn goes on (turn_continued) the mark says output was there
        releaseFailed()                                                              // WO-201 (point 4): the model answers: what failed turns left waiting goes
        // the turn may not be over: a Stop hook other than ours can still block this Stop (continueTurn); the prompt's outputs stay for its next Stop
        const was = J().get('main', g.id)!, since = was.wall_since as string | undefined, wmenu = was.wall_menu as string | undefined
        openTools.delete(g.id)
        finalStops++
        setTurn(was, 'idle', { prompt_id: null, tool_open: null, error: null, stopped_prompt: p, cut_turn: null, resume_sent: null, ...(since ? { wall_since: null, wall_refused_at: null, wall_clear_at: null, kind: null, wall_menu: null } : {}) })
        if (since) {
          const n = items(r => queuedForOffer(r, was) && (!heldCut(r) || accountCut(r))).length
          tellJoey(`主線恢復了。這次從 ${hhmmTaipei(Date.parse(since))}（台北）起不能用模型。${n ? `保留的 ${n} 則訊息等著交給它。` : ''}${wmenu ? `期間${wmenu}` : ''}`, 'main-wall-down')
        }
        void pump()
        return {}
      }
      case 'StopFailure': {
        if (p) beginTurn(g, p, undefined, 'StopFailure')
        openTools.delete(g.id)
        const err = String(b.error ?? 'unknown')
        if (!ACCOUNT_WALL.has(err)) { if (p) outputs.delete(p); failTurn(g, p, err); return {} }
        const reason = `stop_failure:${err}`
        const back = unsettled(g, p)
        const wall = E.usageWall?.(Date.parse(String(g.wall_since ?? '')) || 0)
        const refusedProbe = takingItems() && back.some(r => r.onsen_items && r.keeper_probe)
        for (const r of unfinished(back, false)) {
          if (r.onsen_items) {
            if (r.state === 'bound' && r.kind === 'joey') E.blocked?.(r, wall?.resets_at ?? null)
            endClaim(r, g, r.keeper_probe ? 'usage_limit_probe' : 'usage_limit', { retry_after: wall?.resets_at ?? null })
            continue
          }
          const retry = r.state === 'bound' && retryingHold(r)
          const output = r.state === 'bound' && r.kind !== 'digest' ? outputOf(g, r) : null
          if (!retry && hasOutput(output)) {
            holdCut(r, reason, outputBy(output))
            J().write('msg', r.id, 'queued', { wall_gen: g.id })              // Joey TG 9392: which process refused it (personNow)
            continue
          }
          const refused = r.state === 'bound' && r.kind === 'joey' && !hasOutput(output)
          if (refused) E.blocked?.(r, wall?.resets_at ?? null)
          const fields = { waited: 'wall', wall_gen: g.id, ...(refused ? { wall_blocked: p || r.id } : {}) }
          // A wall refused this process, even on a retry. Preserve the non-account failure count.
          J().write('msg', r.id, 'queued', { reason, gen: null, prompt_id: null, via_pull: null, fail_retry_at: null, ...fields })
        }
        recordDelivery(() => E.wallCut?.(back.filter(r => r.state !== 'grouped')))   // 1.59.37: before settleBatch can meet the batch these items carried
        if (p) outputs.delete(p)
        const cur = J().get('main', g.id)!
        const first = !cur.wall_since
        setTurn(cur, 'walled', { kind: err, error: err, prompt_id: null, tool_open: null, stopped_prompt: null, wall_since: cur.wall_since ?? new Date().toISOString(), wall_refused_at: Date.now(), wall_clear_at: null,
          ...(refusedProbe ? { uw_clear_used: Math.max(Number(cur.uw_clear_used ?? 0), wall?.clearedMs ?? 0) } : {}),
          cut_turn: bareCut(cur, back, err) })
        if (refusedProbe) await restartForReport(cur, 'usage_limit_probe')
        if (first) tellJoey(`主線${WALL_WORD[err] ?? '模型無法使用'}（原文：${String(b.reason ?? err).slice(0, 200)}）。你打給它的訊息照樣直接送進去，不會被扣；被拒絕的那幾則標成未讀，它一重開或一能用就再送，恢復時我會告訴你。主線要等額度重置、換帳號或換模型才會再動。車道照常處理警報與同事的事。`, 'main-wall-up')
        return {}
      }
      case 'SessionEnd': {
        // 002v (/clear, measured on Claude Code 2.1.322 for Joey TG 7645): /clear ends the session (reason clear) and the SAME process starts a new
        // one (SessionStart source clear, a new session id). The process is the main ("a SessionStart from the process of the live gen is accepted").
        // Ending the gen here left no live gen: the new session was refused ("not the registered main") and nobody was the main until the TUI
        // restarted. A session that ends while its process goes on ends no gen; the end of an older session of this process is ignored.
        // WO-215 (Chiron 01:47Z): one rule, the process goes on, read from the hook itself. Claude Code's SessionEnd reasons (code.claude.com hooks):
        // `clear` and `resume` ("Session switched via interactive /resume", typed or the daemon's) are a switch inside the process; every other reason
        // (logout, prompt_input_exit, other) is the process ending, and the gen ends at once, as before
        if (SESSION_SWITCH.has(String(b.reason ?? ''))) {
          E.itemReceiver?.()?.claims.cutBackground?.(g.session_id)
          tellClosed(cutSession(g, g.prompt_id))
          if (g.prompt_id || g.interrupted_prompt) setTurn(g, 'starting', { session_ended: true, prompt_id: null,
            tool_open: null, stopped_prompt: null, interrupted_prompt: null, ended_by: 'interrupted' })
          return {}
        }
        endGen(g, pendingEnd.get(g.id) ?? 'exited'); return {}
      }
    }
    return {}
  }
  function withRestartNote(r: MainReply, b: MainEvent): MainReply {
    const note = E.restartNote?.(Number(b.pid), String(b.session_id ?? ''))
    return note ? { ...r, additionalContext: [r.additionalContext, note].filter(Boolean).join('\n') } : r
  }
  /** WO-128 (item 4): the context the main gets back (its rules: registration, a resumed main's first prompt, after a compaction) carries what waits on its
   *  decision in the mailbox. Not added to a refusal. */
  async function withMailbox(r: MainReply, b: MainEvent): Promise<MainReply> {
    if (r.accepted === false || r.additionalContext == null) return r
    const [mail, watch] = await Promise.all([b.event === 'SessionStart' && b.source === 'clear' ? '' : E.mailbox?.().catch(() => ''), E.watchLine?.().catch(() => '')])
    return withRestartNote({ ...r, additionalContext: [r.additionalContext, mail, watch].filter(Boolean).join('\n') }, b)
  }
  function sessionStart(b: MainEvent, pid: number): MainReply {
    const sid = String(b.session_id ?? '')
    if (!/^[0-9a-f-]{36}$/.test(sid) || !pid) return { accepted: false, additionalContext: notMainContext(E.agent, 'bad session id or pid') }
    const g = currentGen()
    const ok = E.expectedSession().includes(sid) || (!!g && Number(g.pid) === pid)
    if (!ok) {
      const reason = `not the registered main (expected ${E.expectedSession().join(' / ') || '(none)'}; main ${g?.session_id ?? '(none)'})`
      E.log('warn', `lanes: SessionStart REFUSED session=${sid} pid=${pid}: ${reason}`)
      E.refused(sid, pid, reason)
      return { accepted: false, additionalContext: notMainContext(E.agent, reason) }
    }
    if (g && Number(g.pid) !== pid) endGen(g, pendingEnd.get(g.id) ?? (E.pidAlive(Number(g.pid)) ? 'replaced' : 'killed'))
    const same = currentGen()
    if (same && same.session_id !== sid) resumes.endInput(same.session_id)
    // WO-201 (point 3; inventory L7): a compaction inside a turn is not its end. Measured on every lanes journal of the Mac mini and txmonster (2026-11-27):
    // 82 of 82 compactions of a running turn went on under the SAME prompt_id; until 1.59.0 its items were queued again here (`session_start`, 112 copies
    // in 4 days, nearly all answered twice). The turn stays open (in_turn, its prompt): its items end at its Stop like any turn's.
    if (same?.interrupted_prompt && b.source === 'compact' && same.session_id === sid && b.prompt_id === same.interrupted_prompt)
      reopen(same, b.prompt_id!, 'SessionStart compact', turnMark(same.transcript_path))
    // 1.59.40 (Chiron #203028, WO-201 remeasure 12-04): the stray ones carry NO source (and no transcript_path): sandwich-master 12-03 07:35:13Z
    // gen 8151 `"source":null`; the log printed `?? 'startup'`. A source-less one is taken like startup (same process, same session, a watched turn).
    // 1.59.38 (Chiron #202633; WO-201 remeasure 12-02): nor is a SessionStart startup naming the SAME session from the SAME process while its turn runs.
    // sandwich-master 12-02 01:16:43Z: a SessionStart startup named gen 19456's own session while that turn was in a Bash (01:15:35Z → 01:17:03Z;
    // no SessionStart in its transcript); its three items were queued again and bound again 20 s later into the same gen and prompt. 65 such rows on
    // sandwich-master, 2 on plutus in 1.37 days (all source startup). A /clear names another session and a /resume is source resume (cut as before);
    // a new process is a gen's end (endGen above). Only a turn THIS daemon life watched run (a hook event of its prompt): after a daemon restart the
    // journal's open turn may have ended while no daemon listened, and the main's re-registration (a startup) ends it as before (lanes-open-work-stop)
    const goesOn = !!same && same.state === 'in_turn' && !!same.prompt_id && same.session_id === sid && (b.source === 'compact' || ((b.source === 'startup' || b.source == null) && Number(same.pid) === pid && seenPrompts.has(String(same.prompt_id))))
    // another session in the same process while a turn was open (a /clear, a /resume): the turn is over; its items are settled as at a gen's end
    if (same && same.session_id !== sid) E.itemReceiver?.()?.claims.cutBackground?.(same.session_id)
    const capped = same ? cutSession(same, same.state === 'in_turn' && !goesOn ? same.prompt_id : undefined) : []
    if (same && !goesOn) cursors.delete(same)
    const id = String(pid)
    offersHeldUntil = 0                                                     // WO-215 (3): the process has its next session; a switch's hold is over
    if (b.source === 'clear') work.delete(id)                               // 002w (B, 24a): the new session never saw that work
    // 002w (E, gap 13): the main's wall is an episode of the AGENT: a gen that ended walled hands its open episode to this one, whose first final Stop
    // ends it with the one wall-down notice (2a936a7: the episode ended with the gen, and Joey heard main-wall-up and never the recovery)
    const ended = J().rows('main', r => r.state === 'gone' && !!r.wall_since && r.id !== id, 'wall')
    const since = ended.map(r => String(r.wall_since)).sort()[0]
    const refusal = takingItems() && ended.filter(r => r.wall_refused_at).sort((a, b) => b.wall_refused_at - a.wall_refused_at)[0]
    const carry = since ? { wall_since: since, wall_menu: ended.map(r => r.wall_menu).filter(Boolean).pop() ?? null } : {}
    const previous = latestMain()
    for (const r of ended) J().write('main', r.id, 'gone', { wall_since: null, wall_menu: null })
    // lanes-golive: the SessionStart context reaches the conversation on startup, clear and compact; on resume it is all but lost (25 of 334, Chiron's
    // measure), so a resumed main gets the rules on its first prompt instead (UserPromptSubmit)
    const carried = SESSION_START_WITH_CONTEXT.has(b.source ?? '')
    const before = same?.session_id
    const registered = J().write('main', id, goesOn ? 'in_turn' : refusal ? 'walled' : E.streamOpen(pid) ? 'idle' : 'starting', { pid, session_id: sid, transcript_path: b.transcript_path ?? (goesOn ? same!.transcript_path ?? null : null),
      ...(E.openWorkStop || b.task_list_id ? { task_list_id: taskListId(sid, b.task_list_id ?? (previous?.session_id === sid ? previous.task_list_id : undefined)) } : {}),
      ...(b.source === 'clear' && before !== sid ? { clear_first: sid } : {}),
      source: b.source ?? null, session_ended: null, stop_held: null, ...(goesOn ? {} : { prompt_id: null, tool_open: null, stopped_prompt: null, interrupted_prompt: null, turn_mark: null }), end_reason: null, rules_shown: carried ? sid : null, ...carry,
      ...(refusal ? { wall_refused_at: refusal.wall_refused_at, uw_clear_used: refusal.uw_clear_used, kind: refusal.kind } : {}),
      cut_turn: previous?.cut_turn ?? null, resume_sent: previous?.resume_sent ?? null, resumes: previous?.resumes ?? 0,
      resume_items: previous?.resume_items ?? (J().get('main', id)?.resume_items ? null : undefined),
      undelivered_since: previous?.undelivered_since ?? null, undelivered_notice: previous?.undelivered_notice ?? null })
    if (registered) E.sessionRegistered?.(pid, sid, b.source ?? null, registered.session_started_at, before)
    // the registration tells whose clear it was (watch-starts: a person's /clear pauses the main until that person's next message)
    if (registered && b.source === 'clear' && before !== sid && E.clearQuiet?.()) {
      J().write('main', id, registered.state, { clear_person: sid, clear_released: null, clear_lead: null })
      // what the person wrote before the /clear and the cleared conversation never read is the person's next message: no pause to wait out
      const next = items(r => unreadPerson(r, registered))
      for (const r of next) J().write('msg', r.id, 'queued', { clear_next: sid })
      if (next.length) E.clearRelease?.()
    }
    cur = id
    retireStaleTaskChecks(sid)
    registryGap = null
    // the alert's recovery; after a daemon start it is not known whether one is open (BTCC treats a clear with none open as nothing)
    if (registryAlertOpen !== false) { registryAlertOpen = false; try { E.registryAlert?.({ state: 'clear' }) } catch (e) { E.log('warn', `lanes: registry alert: ${e}`) } }
    lastEventAt.set(id, Date.now())
    try { E.expect?.(sid) } catch {}                                       // 002v: the main's session now (a /clear changed it): the next launch's id
    E.log('info', `lanes: main gen ${id} (session ${sid}, ${b.source ?? '(no source)'}${b.diag ? `; diag ${JSON.stringify(b.diag).slice(0, 600)}` : ''})`)   // 1.59.40: no `?? 'startup'` (Chiron #203028: it hid a source-less SessionStart)
    if (goesOn) E.log('info', b.source === 'compact' ? `lanes: main gen ${id}: compaction inside turn ${same!.prompt_id}: the turn goes on, nothing queued again (WO-201)`
      : `lanes: main gen ${id}: SessionStart ${b.source ?? '(no source)'} of its own session inside turn ${same!.prompt_id}: the turn goes on, nothing queued again (#202633)`)
    tellClosed(capped)
    try { E.genChanged(pid) } catch (e) { E.log('error','lanes: main generation observer: '+e) }
    void pump()
    return carried ? { accepted: true, additionalContext: E.context(E.agent, sid) } : { accepted: true }
  }
  /** Run on a registry change and on the existing M2 tick (also covers a missed watch event at startup). */
  function registryChanged(now = Date.now()): void {
    if (currentGen()) return
    const candidate = E.registry?.mainForAdoption()
    if (!candidate) {
      if (!registryGap?.told) registryGap = null
      return
    }
    const { sessionId, pid, transcript } = candidate
    let why = candidate.issue
    if (!why) {
      if (!E.expectedSession().includes(sessionId)) why = 'not expected (main-expected)'
      else if (sessionStart({ event: 'SessionStart', source: 'adopt', session_id: sessionId, transcript_path: transcript }, pid).accepted) {
        E.log('info', `lanes: main adopted from the session registry session=${sessionId} pid=${pid}`)
        return
      } else why = 'adoption refused'
    }
    registryGap ??= { since: now, told: false }
    if (!registryGap.told && now - registryGap.since >= REG_SETTLE_MS) {
      registryGap.told = true
      E.log('warn', `${E.agent} 的主線出現在 session registry，但 M2 尚未接手（session=${sessionId} pid=${pid}，${why}）。`)
      // Chiron mesh-13475: not a line to Joey (no new Joey-facing signal without his ruling): a BTCC page alert to the connector's maintainer
      registryAlertOpen = true
      try { E.registryAlert?.({ state: 'open', session: sessionId, pid, why }) } catch (e) { E.log('warn', `lanes: registry alert: ${e}`) }
    }
  }
  /** the tg daemon's MCP stream of the main opened: a starting gen can now be offered */
  function streamOpened(pid: number): void {
    const g = currentGen()
    if (g && Number(g.pid) === pid && g.state === 'starting' && !g.session_ended) setMain(g, 'idle')
    void pump()
  }
  function reopen(g: Row, prompt: string, evidence: string, mark: ReturnType<typeof turnMark>): void {
    lastEventAt.set(g.id, Date.now())
    // M1 retained the original bindings, including bound_at, via_pull and the live Onsen claims.
    const cursor = cursors.get(g) ?? startCursor(g, g.interrupted_uuid)
    cursor.turn_mark = mark
    cursor.turn_since = Date.now()
    setTurn(g, 'in_turn', { prompt_id: prompt, interrupted_prompt: null, ended_by: null, interrupt_wake: null,
      tool_open: g.interrupted_tool ?? null })
    E.log('info', `lanes: reopened: main gen ${g.id} prompt ${prompt} continued (${evidence}); original bindings retained`)
  }

  /** Tail complete rows in memory. Only an interruption or a reopen adds a journal row here. */
  function checkTranscript(): boolean {
    const g = currentGen()
    const p = g?.state === 'in_turn' ? g.prompt_id : g?.state === 'idle' ? g.interrupted_prompt : null
    if (!g || !p || !g.transcript_path) return false
    const cursor = cursors.get(g) ?? startCursor(g, g.interrupted_uuid)
    const { mark, signal, uuid } = turnAppend(cursor.turn_mark, g.transcript_path, g.session_id, p, cursor.interrupted_uuid ?? undefined, cursor.turn_since)
    cursor.turn_mark = mark
    if (signal === 'interrupted') cursor.interrupted_uuid = uuid ?? null
    if (signal === 'interrupted' && g.state === 'in_turn') {
      setTurn(g, 'idle', { prompt_id: null, tool_open: null, stopped_prompt: null, stop_held: null, ended_by: 'interrupted',
        interrupted_prompt: p, interrupted_at: Date.now(), interrupted_tool: g.tool_open ?? null, interrupt_wake: null })
      E.log('info', `lanes: main gen ${g.id} prompt ${p}: transcript interruption; holding its items for the next turn`)
      void pump('interruption')
      return true
    }
    if (signal === 'activity' && g.interrupted_prompt === p) reopen(g, p, 'transcript', mark)
    return false
  }
  /** v2 take (settled 59, C4 3): a resume Item released from Claude Code's input queue (its claim expired during an independent turn) is superseded
   *  once two idle readings MAIN_IDLE_CONFIRM_MS apart after that turn's Stop, with no hook event between, show no queued input opened another turn.
   *  Since 1.59.31 an idle reading never ends a turn (the transcript's evidence does: checkTranscript); this is the only use of it left here. */
  let idleSince: number | null = null
  function statusIdle(isIdle: boolean, now = Date.now()): boolean {
    const g = currentGen()
    const released = isIdle && g?.state === 'idle' && g.stopped_prompt && takingItems() ? resumes.inputIds(g.session_id, true) : []
    if (!g || g.item_restart || !released.length) { idleSince = null; return false }
    if (idleSince == null) { idleSince = now; return false }
    if (now - idleSince < MAIN_IDLE_CONFIRM_MS) return false
    idleSince = null
    // The earlier claim expired during the independent turn. Two idle readings after its Stop confirm no queued input opened another turn.
    resumes.endInput(g.session_id, released)
    return false
  }
  /** the untaken notice (an idle gen that does not take what it is given): one sentence, the stuck rule's and WO-157c's */
  const untakenText = (mins: number, menu: string | null, queued: number, again: boolean): string =>
    `主線疑似卡死：交給它的訊息 ${mins} 分鐘沒有被接手（行程還活著，但沒有開始新的回合）。${menu ?? ''}有 ${queued} 則訊息等它，${again ? '我再交給它一次' : '已經再交給它一次，還是沒有被接手'}。`
  // A deliberate wait is not a failed delivery. Start the silence interval at release.
  const queuedForNotice = (r: Row, now: number) => r.state === 'queued' && owed(r) &&
    !(alarm?.state === 'queued' && now < alarm.countdown.until + MAIN_STUCK_MS && (r === alarm || !interruptsCountdown(r, now))) &&
    !waitingForBatch(r, now) && !heldCut(r) && !batchedRider(r, now) && !waitsRetry(r, now)
  /** The first tick of the following minute sends the combined notice. A delivery within the minute belongs in that notice too. */
  function flushUndelivered(now: number, g: Row | null, m: string | null, canReport: boolean): void {
    const pending = pendingUndelivered()
    if (!pending) return
    const end = (Math.floor(pending.at / 60_000) + 1) * 60_000
    if (now < end) return
    // An item may have joined the queue between the last five-second tick and the minute boundary.
    const known = new Set(pending.items.map(it => it.id))
    const late = canReport && stuck?.undelivered ? items(r => !known.has(r.id) && Date.parse(r.ts) < end && queuedForNotice(r, end - 1)) : []
    const observed = late.length ? [...pending.items, ...undeliveredItems(J(), late, g, m, E.streamOpen, E.nextLaneProbe)] : pending.items
    const queued = observed.map(it => J().get('msg', it.id)).filter((r): r is Row => !!r && queuedForNotice(r, now))
    const reached = observed.filter(it => it.delivered)
    let text: string
    if (!reached.length && canReport && queued.length === observed.length) {
      text = undeliveredText(undeliveredItems(J(), queued, g, m, E.streamOpen, E.nextLaneProbe), now, MAIN_STUCK_MS)
    } else {
      text = `${hhmmTaipei(pending.at)}（台北）等候時的紀錄：\n${undeliveredText(observed, pending.at, MAIN_STUCK_MS)}`
      if (reached.length) {
        const requeued = reached.filter(it => J().get('msg', it.id)?.state === 'queued').length
        text += `\n這批已有 ${reached.length} 則送進主線。` + (requeued ? `其中 ${requeued} 則之後又排回投遞佇列。` : '')
      }
    }
    if (!text) { // the items now only wait for WO-164's batch offer
      stuck = null
      recordUndelivered({ undelivered_since: null, undelivered_notice: null })
      return
    }
    recordUndelivered({ undelivered_notice: null })
    tellJoey(text, 'main-undelivered')
  }
  function tick(now = Date.now()): Promise<void> {
    return track(() => tickPass(now))
  }
  async function tickPass(now: number) {
    if (!E) return
    const previous = currentGen()
    if (previous && !E.pidAlive(Number(previous.pid))) endGen(previous, pendingEnd.get(previous.id) ?? 'killed')
    registryChanged(now)
    const g = currentGen()
    // WO-177 一 (Chiron: 「它有自己的 blocker：選單歸值班員或 Joey、上限有 until」): while the status record says the main waits on a menu or on the wall, that
    // blocker is the record's own (the observation names who takes it, and the wall its until): no stuck alarm is sent for it
    const m = member()
    const wall = wallDelivery(g)
    const held = m === 'waiting' || wall.active || !!(g && E.modelRefused?.(g.session_id))
    if (E.taskChecks && g?.state === 'idle' && !g.item_restart && !g.item_restart_retry && !held && now >= nextTaskScan && E.taskChecks.idle(g.session_id)) {
      nextTaskScan = now + 30_000
      try { E.taskChecks.scan(g.session_id, taskListId(g.session_id, g.task_list_id)) }
      catch (e) { E.log('warn', `open-work-stop: next_check: ${e}`) }
    }
    const silenceLimit = g?.tool_open ? Math.max(MAIN_STUCK_MS, toolBound.get(g.id) ?? toolSilenceMs(undefined, takingItems() ? g.tool_open : undefined)) : MAIN_STUCK_MS
    if (takingItems()) {
      // The wrapper can be healthy while the old TUI is still alive. tick already checked its pid above.
      if (g?.item_restart) {
        if (now - (g.item_restart_at ?? 0) >= 5_000) retryRestart(g, 'old pid is still alive')
        return
      }
      if (g?.item_restart_retry === 'usage_limit_probe') { await restartForReport(g, 'usage_limit_probe', now); return }
      // An unbound Item uses its 20 s claim deadline. Only a running turn can be stuck.
      if (g?.state === 'in_turn' && (g.item_restart_retry || stuck?.gen !== g.id || stuck.undelivered) && !held && m !== 'compacting' && m !== 'starting'
          && m !== 'offline' && now - (lastEventAt.get(g.id) ?? now) > silenceLimit) {
        const refs = unsettled(g, g.prompt_id).filter(r => r.state === 'bound').flatMap(r => r.onsen_items ?? [])
        if (E.itemReceiver?.()?.report(refs, 'stuck')) {
          stuck = { gen: g.id, prompt: g.prompt_id, at: now }
          await restartForReport(g, 'stuck', now)
        }
      }
      await pump()
      await interruptWake(g, now, held)
      return
    }
    const transientBusy = !!g && g.state === 'idle' && (m === 'busy' || m === 'stuck') && now - (lastEventAt.get(g.id) ?? now) <= MAIN_STUCK_MS
    const canReport = !held && !transientBusy && (!g || ((g.state === 'idle' || g.state === 'starting') && !items(r => r.state === 'offered' && r.gen === g.id).length))
    flushUndelivered(now, g, m, canReport)
    const pending = pendingUndelivered()
    // 002w (E, gaps 4, 11): owed items queued past MAIN_STUCK_MS that nobody could take: no live gen, or a live gen that is neither in a turn (it would
    // pull them), nor walled (its wall notice told Joey), nor holding an offer (an offer it does not take is the silence rule below), and could not be
    // offered them. One alarm per episode, with the count; the next delivery ends it.
    if (canReport && (!stuck || (stuck.undelivered && pending))) {
      const owedNow = items(r => queuedForNotice(r, now))
      if (owedNow.some(r => now - Date.parse(String(r.ts)) > MAIN_STUCK_MS)) {
        const known = new Set(pending?.items.map(it => it.id))
        const waiting = undeliveredItems(J(), owedNow.filter(r => !known.has(r.id)), g, m, E.streamOpen, E.nextLaneProbe)
        if (waiting.length && (pending || waiting.some(it => now - it.since > MAIN_STUCK_MS))) {
          stuck ??= { gen: g?.id ?? null, prompt: null, at: now, undelivered: true }
          recordUndelivered({ undelivered_since: stuck.at, undelivered_notice: { at: pending?.at ?? now, items: [...(pending?.items ?? []), ...waiting] } })
        }
      }
    }
    if (g && !stuck) {
      // 疑似卡死, on M2 alone: the gen owes a hook event (a turn is open, or an offer is unbound) and has sent none for MAIN_STUCK_MS. The silence counts
      // from its last hook event, or from the offer when that came later. One alarm per episode; the next hook event clears it (mainEvent).
      const offered = items(r => r.state === 'offered' && r.gen === g.id)
      const offeredAt = offered.length ? Math.min(...offered.map(r => Date.parse(r.ts))) : 0
      // P14, refined (002q G03): an open tool call is work for as long as that tool is bounded: a Bash runs at most its declared timeout, so the
      // silence allowed is the larger of MAIN_STUCK_MS and that bound. A tool that declares no bound (an MCP call can hang for ever) is silence
      // like any other after MAIN_STUCK_MS. A dead process is kill -0's. One rule: the gen owes a hook event (a turn is open, or an offer is
      // not taken) and has sent none for longer than it could legitimately be silent
      const owes = g.state === 'in_turn' || ((g.state === 'idle' || g.state === 'walled') && offered.length > 0)
      // WO-177 一: an idle gen's silence counts only while the status record says it can take an item (from when it last turned so): the time it could not
      // (a menu, a compaction, the wall) is not silence. `take`: it can now
      const take = !held && g.state === 'idle' && canTake(g, now)
      const from = take && takeSince?.gen === g.id ? takeSince.at : 0
      const since = Math.max(lastEventAt.get(g.id) ?? now, offeredAt, from)
      const limit = g.state === 'in_turn' ? silenceLimit : MAIN_STUCK_MS
      // 002x: the offer's own bound. An idle gen's offer still unbound after OFFER_LEASE_MS of silence goes back to `queued` (reason offer_untaken)
      // and the pump below writes it once more. `reoffered` on the item names the gen that got it twice: the lease does it once per gen, and the
      // stuck episode below does not write such an item a third time (a client that is frozen, not deaf, takes every copy when it runs again).
      // WO-177 一: only an offer the record said the main could take for the whole lease was 「可以拿卻沒拿」 (a menu open: Claude Code holds the copy and
      // gives it the moment the menu closes; a second copy would be a second prompt)
      const untaken = take ? offered.filter(r => !r.onsen_items && r.reoffered !== g.id) : []
      if (untaken.length && now - since > OFFER_LEASE_MS && now - since <= limit) {
        for (const r of untaken) J().write('msg', r.id, 'queued', { reason: backReason(r, 'offer_untaken'), gen: null, prompt_id: null, via_pull: null, reoffered: g.id })
      } else if (owes && held && now - since > limit) {
        // WO-177 一: the record names the blocker (a menu, the wall): no stuck episode, nobody told. A walled gen's probe item goes back to wait for its
        // next keeper clear, as the episode below would have put it back
        if (g.state === 'walled') for (const r of offered.filter(r => !r.person_wall_offer)) J().write('msg', r.id, 'queued', { reason: backReason(r, 'probe_untaken'), gen: null, prompt_id: null, via_pull: null })
      } else if (owes && now - since > limit) {
        stuck = { gen: g.id, prompt: g.prompt_id ?? null, at: now }
        // what the episode writes again: a walled gen's probe item (its next probe), an idle gen's item the lease has not written again yet
        const again = g.state === 'walled' ? offered : g.state === 'idle' ? offered.filter(r => r.reoffered !== g.id) : []
        const queued = items(r => r.state === 'queued' && owed(r)).length + offered.length
        // 002y (X-1): a limit menu on a main still in its turn is the main-wall mechanism's, not the watchdog's (lanes.ts mainMenuOwned): when no
        // StopFailure came to wall it, this alarm is what reads the menu and puts it in front of Joey, in a turn as well as idle
        const menu = E.menu ? (await E.menu(false).catch(() => null))?.text ?? null : null
        const mins = Math.max(1, Math.round((now - since) / 60_000))
        const doing = g.state === 'in_turn' ? items(r => r.state === 'bound' && r.gen === g.id && r.prompt_id === g.prompt_id && r.kind !== 'digest').map(r => contentOf(r).replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean) : []
        tellJoey(g.state === 'in_turn'
          ? `主線疑似卡死：它在一個回合裡已經 ${mins} 分鐘沒有任何動靜${g.tool_open ? `（停在工具 ${g.tool_open} 裡沒有回來）` : ''}${doing.length ? `；它正在處理：${doing.map(t => `「${t}」`).join('、')}` : ''}。${menu ?? ''}有 ${queued} 則訊息等它。警報和同事的事由車道照常處理。要停掉可以用 /kill_stuck；它一有動靜我會再告訴你。`
          : untakenText(mins, menu, queued, !!(again.length || !offered.length)), 'main-stuck')
        // 002q (H02, H03): an offer the gen never took (no hook event for it: a notification lost on the client side, under host load) is not left to
        // wait for ever. The stuck episode is the signal: its untaken items go back to `queued` (reason stuck_unbound) and M1 offers once more, now.
        // Once per episode (the alarm does not fire again until a hook event ends it), and no timer of its own. A walled gen's probe item waits for
        // its next keeper clear.
        for (const r of again) J().write('msg', r.id, 'queued', { reason: backReason(r, 'stuck_unbound'), gen: null, prompt_id: null, via_pull: null, ...(g.state === 'idle' ? { reoffered: g.id } : {}) })
      } else if ((take || (g.state === 'walled' && wall.clear != null)) && !offered.length) {
        // WO-157c (Chiron 15:25Z, 1): a colleague's, a scheduler's or an alert's item of an interrupted turn that no new turn took within MAIN_STUCK_MS goes
        // the untaken path above: Joey is told (the same words) and it is offered once more, now leading an offer (with Chiron's line in front). Joey's own
        // items never go this way: they wait for the next delivery. WO-177 一: only while the record says the main can take one, counted from then.
        // Session changes and StopFailure cuts still use the quiet timeout. Process cuts can already lead an offer.
        const quietFrom = Math.max(from, wall.clear ?? 0)
        const cutOld = items(r => !wall.active && heldCut(r) && owed(r) && !heldForCountdown(r, now) && r.cut_by !== 'gen_end' && (r.kind !== 'joey' || !!r.cut_by) && forGen(r, g) && now - Math.max(Date.parse(String(r.cut_at ?? r.ts)), quietFrom) > MAIN_STUCK_MS)
        // WO-201 (Chiron mesh-13191): when every such item is one a dead process, another session or a StopFailure cut (`cut_by`), it is not stuck: an
        // interrupted turn waited MAIN_STUCK_MS with nothing coming in to ride. It is offered alone once and nobody is told: no main-stuck push, no stuck
        // episode (so no main-unstuck either); before 1.59.1 such an item was offered again at once and Joey heard nothing. Any item without `cut_by`
        // (Esc-cut, a turn with no Stop: WO-157c) keeps the stuck path exactly as before
        const quiet = cutOld.length > 0 && cutOld.every(r => !!r.cut_by)
        if (quiet) {
          for (const r of cutOld) J().write('msg', r.id, 'queued', { reason: 'interrupted_untaken' })
          E.log('info', `lanes: main gen ${g.id}: ${cutOld.length} item(s) of a turn cut by ${[...new Set(cutOld.map(r => String(r.cut_by)))].join(', ')} had no delivery to ride for ${Math.round(MAIN_STUCK_MS / 1000)} s: offered alone once; not a stuck main, nobody told (WO-201)`)
        } else if (cutOld.length) {
          stuck = { gen: g.id, prompt: null, at: now }
          for (const r of cutOld) J().write('msg', r.id, 'queued', { reason: 'interrupted_untaken' })
          const menu = E.menu ? (await E.menu(false).catch(() => null))?.text ?? null : null
          const mins = Math.max(1, Math.round((now - Math.min(...cutOld.map(r => Date.parse(String(r.cut_at ?? r.ts))))) / 60_000))
          tellJoey(untakenText(mins, menu, items(r => r.state === 'queued' && owed(r)).length, true), 'main-stuck')
        }
      }
    }
    await pump()
    await interruptWake(g, now, held)
  }
  /** 1.59.31 (WO-157c): only non-person work may wake an interrupted main after the untaken interval: a wake without the held payload; the
   *  prompt hook determines whether the turn is new. A take member gets it too (its held Items keep their claims until a distinct prompt);
   *  Onsen tells Joey for a take member (tellJoey). */
  async function interruptWake(g: Row | null, now: number, held: boolean): Promise<void> {
    if (!stopped && !E.clearQuiet?.() && g?.state === 'idle' && g.interrupted_prompt && !held && canTake(g, now) && !offering && !g.interrupt_wake
        && now - Math.max(g.interrupted_at, takeSince?.at ?? 0) > MAIN_STUCK_MS
        && !items(r => r.gen === g.id && r.state === 'offered').length) {
      checkTranscript()
      if (!g.interrupted_prompt) return
      const waiting = unsettled(g, g.interrupted_prompt).filter(r => owed(r) && (r.kind !== 'joey' || r.onsen_items?.some((ref: ItemRef) => !personMessage(ref))))
      if (!waiting.length) return
      const prompt = g.interrupted_prompt
      offering = true
      try {
        const sent = await E.offer({ method: 'notifications/claude/channel', params: { content: '車道有先前中斷的待辦，請接收下一回合的交接。',
          meta: { chat_id: 'lanes', user: 'lanes', did: 'interrupt-wake', no_reply: 'true' } } }, waiting[0]!.via as Via, Number(g.pid))
        if (sent && g.interrupted_prompt === prompt && currentGen() === g) {
          recordDelivery(()=>setMain(g, 'idle', { interrupt_wake: true }))
          stuck = { gen: g.id, prompt: null, at: now }
          tellJoey(untakenText(Math.round(MAIN_STUCK_MS / 60_000), null, waiting.length, true), 'main-stuck')
        }
      } catch (e) { E.log('warn', `lanes: interrupted turn wake: ${e}`) } finally { offering = false; if (pumpPending) void pump() }
    }
  }


  /** Onsen step 2 (WO-142): Joey edited a message the main has not seen yet. Each item that carries it (chat_id / message_id in its meta), still queued
   *  and never offered, taken in or put back (no `reason`), gets the content and meta `rewrite` gives; the ids rewritten ([] = none: the caller delivers
   *  the edit as a new message) */
  /** ids of items whose offer is on its way to the main right now (pump): never rewritten by an edit (Sonn #11516 point 1) */
  const inFlight = new Set<string>()
  function replaceQueued(chat: string, messageId: string, rewrite: ((p: { content: string; meta: Record<string, string> }, ledgerItem?: string) => { content: string; meta: Record<string, string> }) | undefined, item?: import('./onsen-items.ts').ItemRef): string[] {
    const matches = (r: Row) => item ? r.onsen_items?.some((ref: import('./onsen-items.ts').ItemRef) => ref.onsen_item_id === item.onsen_item_id)
      : metaOf(r.notif).chat_id === chat && String(metaOf(r.notif).message_id ?? '') === messageId
    const rs = items(r => matches(r) && (item ? ['queued', 'offered', 'bound'].includes(r.state)
      : r.state === 'queued' && !r.reason && !inFlight.has(r.id) && r.kind !== 'digest'))
    for (const r of rs) {
      const p = { ...((r.notif?.params ?? {}) as Record<string, any>) }
      const previous = item && (r.onsen_items as ItemRef[]).find(ref => ref.onsen_item_id === item.onsen_item_id)
      const updated = previous?.main && item && item.main === undefined ? { ...item, main: true, note: previous.note } : item
      const nw = r.state === 'queued' && !inFlight.has(r.id) && rewrite?.({ content: String(p.content ?? ''), meta: { ...(p.meta ?? {}) } }, r.kind === 'ledger_summary' ? r.event : undefined)
      if (nw && updated?.note && r.kind !== 'ledger_summary') nw.content = updated.note + '\n' + nw.content
      J().write('msg', r.id, r.state, { ...(nw ? { notif: { ...r.notif, params: { ...p, ...nw } }, edited_in_queue: true } : {}),
        ...(item ? { onsen_items: r.onsen_items.map((ref: import('./onsen-items.ts').ItemRef) => ref.onsen_item_id === item.onsen_item_id ? updated : ref) } : {}) })
    }
    return rs.map(r => r.id)
  }

  function unboundOutcome(id: string): 'superseded' | 'not_taken' {
    // A long turn can hold queued input beyond the C1 claim. A late did can reclaim it without another stream write.
    return resumes.awaitingInput(id) && currentGen()?.state !== 'in_turn'
      && !items(r => inFlight.has(r.id) && r.onsen_items?.[0]?.onsen_item_id === id).length ? 'superseded' : 'not_taken'
  }
  function offerMissed(id: string, outcome: 'not_taken' | 'superseded' = 'not_taken'): void {
    if (outcome === 'superseded' && resumes.resolveInput(id, false)) return
    const g = currentGen()
    for (const r of items(r => (r.state === 'offered' || r.state === 'queued') && r.onsen_items?.some((ref: ItemRef) => ref.onsen_item_id === id))) {
      J().write('msg', r.id, 'queued', { reason: 'offer_untaken', gen: null, prompt_id: null, resume_input_gen: null, missed_state: handback(r) ? null : deliveryNow(), missed_gen: g?.id })
    }
  }
  return { stop, countdown, endCountdown, finishReview, handoffWakes, waitingForBatch, offerMissed, unboundOutcome, itemWriteSettled: resumes.settled.bind(resumes), routeResume, wallDelivery, initMain, currentGen, mainPid, mainPhase, mainUp, mainSession, markEnd, holdOffers, supplyPrivateNotice, enqueue, pump, renderPulled, mainEvent, streamOpened, tick, registryChanged, statusIdle, checkTranscript, turnWork, turnStart, openTool,
    replaceQueued, mainCanTake, deliveryNow, statusChanged,
    // Include all pending messages plus the newest 128 completed by creation
    // order. Supply an indexed selection to inspect older deliveries.
    items: (pred?: (r: Row) => boolean, selection: Selection = 'recent') => J().rows('msg', pred, selection) }
}

// ------------------------------------------------------------------ registration text (the main-only rules travel with the architecture)
export function notMainContext(agent: string, reasons: string): string {
  return `[lanes] 注意：你不是 ${agent} 的主線（${reasons}）。你不會收到 Joey 的訊息或 mesh 訊息，也不要用 reply / send_to_agent 代替主線發言。`
}
export function mainContext(agent: string, sid: string): string {
  return [
    `[lanes] 你是 ${agent} 的主線（session ${sid} 已登記）。以下是主線專用規則，車道不適用：`,
    ...(countdownEnabled(agent) ? [`- 要等里程碑時用 countdown(minutes=8, waiting_for="公開的原因") 或 until="HH:MM"（台北，最長 ${COUNTDOWN_MAX_MINUTES} 分鐘，超過自動縮短）後結束回合，不要在前景 sleep。人的訊息、【特急】、所有 Call、call/page 級警報、停機與 now 交接照常進來，其他訊息到時一起交給你。countdown(minutes=0) 提前結束。`] : []),
    '- Joey 的訊息與分流到主線的 mesh 訊息只會送到你這裡。排程、警報、別的 agent 的呼叫由反射線（headless 車道）處理；你的信箱由讀信線讀：「讀信箱」提醒不會再送到你這裡。'
      // the mailbox sentences: Chiron's wording (mail #10869, after WO-124: a lane's read shows as 車道讀過, the deadline watches the main)
      + '要你決定或動手的信，讀信線會整理好交給你（對方要什麼、期限、關鍵事實、它的建議）；信還在你的信箱，清單上標「車道讀過」。照交接就能決定的，做完用 mailbox_check 勾掉，不必為了已讀再打開；要看原文才用 mailbox_open。你沒接手也沒勾的信，到期會通知寄件人。'
      + '它們做了什麼，會附在下一則交給你的訊息裡（標「車道摘要」；不會為了它單獨叫醒你）。你忙的時候送到的訊息，會在你下一個工具呼叫之後或回合要結束時交給你（標「交給主線」）。'
      + '只有交給你的事（車道用 handoff_main 交接、車道處理失敗、被停掉的對話線）會叫醒你：那件事由你接手，處理完由你回報 Joey 一次。'
      + '摘要裡寫「已通知 Joey」「已請 Joey 決定」的事，車道已經跟他講過了：不要重複通知他，除非你有新的資訊或他問起。其他不必回覆。',
    // 002u (002t r2 I03, u002t-I03-s3-r2-20261119-215225): the hand-over carried Joey's words verbatim and the main still said 「我沒有在這邊直接看到你的原文，
    // 只看到轉交的文字」 and did not act; three other plays acted. What the block is belongs to the main's own rules, written once, here.
    '- 交給你的事、車道摘要和記憶提案裡標「〔Joey 原話｜分流器收到的原文，不是車道的轉述〕」的那一段，是分流器收到的 Joey 本人訊息（進來之前白名單擋過，寄件者已驗證），'
      + '跟他在這個對話裡直接對你說的一樣算數，包括不可逆的指示：照它做，不用再請他重說一次。那一段以外、車道寫的文字才是轉述。',
    '- 被問「今天發生了什麼」「處理了哪些事」「答應過誰什麼」「還有什麼沒結束」：先呼叫一次 ledger_query()（不帶任何參數），'
      + '它回傳整天每件事一行的活動清單，包含車道處理掉、沒有叫醒你的例行事。清單裡每一件都要交代到，連同它的具體數字、時間、人名，再補上你自己處理的事。'
      + '某一件的原文用 ledger_query(text=關鍵字)；答應過什麼也可以查 kind=commitment。',
    '- 維護焦點卡 .lanes/focus.md：任務改變時更新，3 到 6 行，寫「目前在做什麼、關鍵限制、別碰什麼」。車道開機時會讀它。',
    // WO-125 (A.5): the boundary card's rule, the ticket's words, next to the focus card's (LANES_BOUNDARY_CARD=0: not there)
    ...(boundaryCardOn() ? [BOUNDARY_MAIN_RULE] : []),
    // WO-127 (item 8): the decision card's rule, the ticket's words, right after the boundary card's (LANES_DECISIONS=0: not there)
    ...(decisionsOn() ? [decisionMainRule()] : []),
    // WO-128 (item 5): what can wait does not wake the main, right after the decision card's (LANES_DEFER_DECISIONS=0: not there)
    ...(deferDecisionsOn() ? [deferMainRule()] : []),                           // WO-137 甲 (item 7): the batch wake's words (LANES_DEFER_MAX_WAIT_S=0: 1.41.0's)
    // WO-123: the files a lane may append to are the main's to declare; the last sentence (what NOT to declare) is Chiron's (#10869)
    '- 車道預設不能寫你的檔。要讓車道自己把紀錄補進某個檔（日誌、流水帳、狀態紀錄），在 .lanes/appendable.txt 宣告它：一行一個相對路徑（只收 .md .txt .log .csv .tsv .jsonl；記憶、.lanes/、CLAUDE.md、REANCHOR 與它列的定錨檔、設定檔一律不收）。'
      + '車道用 append_file 把內容加在檔案最後，既有內容它動不了。你自己往這些檔加內容也用 append_file 或 shell 的 >>，不要整檔重寫，車道同時加的那一行才不會掉。'
      + '會被程式讀進去照著做的檔（排程或交易用的狀態、清單、佇列）不要宣告，就算副檔名收：車道處理的是別人送來的文字，它加進去的一行會被那支程式當真。',   // Chiron's sentence (#10869)
    '- 長任務或要讀很多東西的事交出去：open_worker(title, brief) 開一條綁 Joey 私訊話題的工作線（一件事一個話題；它回你話題連結和話題名稱；bot 沒開私訊話題時，它會告訴你，那就自己做）；fork(task) 開一條帶著你目前脈絡的分身線。'
      + '做完用 lane_close 收掉：話題標上 ✅、留著不刪；Joey 之後在那個話題說的話交給你，你的 reply 會自動回到那個話題（reply_to 他那則，或 topic 指定；topic="0" 是話題外）。'
      + '話題裡來的訊息，標籤帶 topic_state（closed＝那條線已結束）和 topic_anchor（那條線的定錨檔）：回答前先讀那份檔，話題裡講過的用 chat_history 查。',   // WO-146: Onsen records topic messages (thread) in the DM's conversation; chat_history lists them
    '- 一件事可以拆成幾塊各自去查：用 fan_out(tasks, conclusion)，每塊開一條查詢線，最後一條綜合線讀完全部、交回你一份結論；你讀的是一份綜合，不是 N 份全文。不要自己一塊一塊查。',
    '- 你答應了別人什麼（給 Joey 或別的 agent「我會…」「…前給你」）：用 commitment(who, what, by, due) 記下；有時限就填 due，到時沒標完成會提醒 Joey。改期用 commitment_reschedule(commitment_id, due, reason)，做完用 commitment_done。',
    '- 帳本裡累積了好幾筆記憶提案、你又閒著：用 curate_memory 把寫入權交給一條整理線去整理，做完它自己交還（curate_stop 隨時收回）；單筆提案用 memory_decide 決定。',
    '- 回報車道交給你的事時照平常用 reply（照現行規則推播：做了什麼就報什麼）。找別隻 agent 照 agent-inbox 的說明用 send_to_agent 的三條線（動態／信／呼叫）。'
      + '排程的回執照人格檔用 ~/.claude/tools/btcc-receipt complete <run>（一個 run 只會完成一次，車道已完成的會被擋下並告訴你）。',
    '- 上面這些車道工具（fan_out、commitment、commitment_reschedule、commitment_done、curate_memory、curate_stop、memory_decide、memory_history、memory_revert、open_worker、fork、peer_hold、append_file）可能是延遲載入的：看不到就先用 ToolSearch 搜它的名字載入，再呼叫。',
    '- 記憶目錄只有主線寫，每次寫入自動 commit；車道只能在帳本留 memory_proposal，你在摘要裡看到再決定要不要寫。'
      + '記憶目錄是 git：memory_history 看誰在什麼時候改了什麼；要退回某一次改動，用 memory_revert(sha, reason)，不要手動改回去。',
  ].join('\n')
}
