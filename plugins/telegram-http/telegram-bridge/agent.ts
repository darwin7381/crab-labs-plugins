// agent.ts: one carried agent inside telegram-bridge (WO-196 part B): its bot (the token from its own .telegram-state/.env, in memory only), its
// access.json (read in place), and the pieces of the daemon's Telegram face it shares with the daemon's code: the ✍ reactor (onsen-visible.ts
// SeenReactor), the pinned status (onsen-visible.ts StatusPin, PendingTracker, SinceTracker, statusLine / pendingLine). The pinned status's own
// file lives in the bridge's state dir (pins/<member>/); the first time, the daemon's record (<state dir>/onsen/status-pin.json and its
// status-pin-off-<chat>.json markers) is copied there, so the message already pinned in Joey's chat is the one edited and a chat he turned off
// stays off.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PendingTracker, SEEN_EMOJI, SeenReactor, SinceTracker, StatusPin, formatStatusLine, pendingLine, statusLine, tpe } from '../onsen-visible.ts'
import { countdownStatus, isCountdownJob } from '../lanes-countdown.ts'
import type { Found } from './agents.ts'
import { readAccess, type Access } from './tg-access.ts'
import { Tg, type TgOptions } from './tg.ts'

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void
export type EndpointState = 'ok' | 'conflict' | 'error'

export class Agent {
  tg: Tg
  tokenMtime: number
  botId: string
  username = ''
  displayName: string | null = null
  daemon: Found['daemon'] = null
  /** Onsen's endpoint list: 'ok' it took this member from us; 'conflict' another bridge carries it (`holder`); 'error' see lastError */
  state: EndpointState = 'error'
  holder: string | null = null
  accepted = false
  lastError: string | null = 'not registered with Onsen yet'
  telegramConflict = false
  /** off the list and being handed back to its daemon (Chiron mesh 12892): still carried until Telegram's 409 (the daemon polls the bot) or the
   *  hand-over time; null = on the list */
  leaving: { since: number } | null = null
  lastUpdateAt: number | null = null
  stats = { written: 0, duplicates: 0, refused: 0, sorry: 0, drawn: 0, draw_failed: 0, pairing: 0 }
  readonly seen: SeenReactor
  readonly pending = new PendingTracker()
  private pinObj: StatusPin | null = null
  private since: SinceTracker | null = null
  /** the newest observation per chat: the pin's line 1 (line 2 is redrawn from it when the counts change) */
  readonly status = new Map<string, { status: any; at: number; itemAt: number | null; afterClear?: boolean }>()
  constructor(readonly member: string, readonly stateDir: string, readonly source: string, token: { token: string; mtime: number }, readonly o: {
    bridgeDir: string; tgOptions: TgOptions; log: Log; now?: () => number
    /** StatusPin's pin check and edit spacing (its defaults: 60 s, 5 s); tests shorten them */
    pinCheckMs?: number; pinMinEditMs?: number
  }) {
    this.tg = new Tg(token.token, o.tgOptions)
    this.tokenMtime = token.mtime
    this.botId = this.tg.botId
    this.seen = new SeenReactor({ log: o.log, react: (chat, id) => this.tg.call('setMessageReaction', { chat_id: chat, message_id: id, reaction: [{ type: 'emoji', emoji: SEEN_EMOJI }] }) })
  }
  now(): number { return (this.o.now ?? Date.now)() }
  /** the token changed in .env: a new client (the poller picks it up at its next call) */
  setToken(token: { token: string; mtime: number }): void { this.tg = new Tg(token.token, this.o.tgOptions); this.tokenMtime = token.mtime; this.botId = this.tg.botId }
  access(): Access | null { return readAccess(this.stateDir) }
  /** the name to write in a sentence to the person: Onsen's display name, else the member */
  name(): string { return this.displayName || this.member }

  pinDir(): string { return join(this.o.bridgeDir, 'pins', this.member) }
  pin(): StatusPin {
    if (this.pinObj) return this.pinObj
    const dir = this.pinDir()
    if (!existsSync(join(dir, 'status-pin.json'))) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const old = join(this.stateDir, 'onsen')
        if (existsSync(join(old, 'status-pin.json'))) copyFileSync(join(old, 'status-pin.json'), join(dir, 'status-pin.json'))
        for (const f of (existsSync(old) ? readdirSync(old) : []).filter(n => /^status-pin-off-[0-9_-]+\.json$/.test(n))) copyFileSync(join(old, f), join(dir, f))
      } catch (e) { this.o.log('warn', `${this.member}: the daemon's pinned-status record was not copied (${(e as Error).message}); a new status message is pinned`) }
    }
    const kb = { inline_keyboard: [[{ text: '不要顯示這則', callback_data: 'opin:off' }]] }
    this.pinObj = new StatusPin({ dir, log: (level, msg) => this.o.log(level, `${this.member}: ${msg}`), now: this.o.now, pinCheckMs: this.o.pinCheckMs, minEditMs: this.o.pinMinEditMs, api: {
      send: async (chat, text) => {
        try { return Number((await this.tg.call('sendMessage', { chat_id: chat, text, disable_notification: true, reply_markup: kb })).message_id) }
        catch (e) { this.markGone(chat, e); throw e }
      },
      pin: (chat, id) => this.tg.call('pinChatMessage', { chat_id: chat, message_id: id, disable_notification: true }),
      edit: (chat, id, text) => this.tg.call('editMessageText', { chat_id: chat, message_id: id, text, reply_markup: kb }),
      del: (chat, id) => this.tg.call('deleteMessage', { chat_id: chat, message_id: id }),
      getChat: chat => this.tg.call('getChat', { chat_id: chat }),
    } })
    this.since = new SinceTracker({ ...this.pinObj.sinceStore(), now: this.o.now })
    return this.pinObj
  }
  /** chats where Telegram said the bot cannot write (the person never opened it, blocked it, or the account is gone): no pinned status there
   *  until the person writes to the bot (WO-196, Chiron 11-27 05:36Z: a status sent every 10 min to a chat that does not exist). Kept in
   *  pins/<member>/no-pin.json, so a restart does not try again. */
  private gone: Set<string> | null = null
  private goneSet(): Set<string> {
    if (!this.gone) {
      try { this.gone = new Set((JSON.parse(readFileSync(join(this.pinDir(), 'no-pin.json'), 'utf8')) as unknown[]).map(String)) }
      catch { this.gone = new Set() }
    }
    return this.gone
  }
  private saveGone(): void {
    try { mkdirSync(this.pinDir(), { recursive: true }); writeFileSync(join(this.pinDir(), 'no-pin.json'), JSON.stringify([...this.goneSet()])) }
    catch (e) { this.o.log('warn', `${this.member}: no-pin.json not written (${(e as Error).message})`) }
  }
  markGone(chat: string, e: unknown): void {
    if (!/chat not found|bot was blocked|user is deactivated|bot can't initiate conversation/i.test(String((e as Error)?.message ?? e))) return
    if (this.goneSet().has(chat)) return
    this.goneSet().add(chat)
    this.saveGone()
    this.o.log('info', `${this.member}: chat ${chat}: Telegram says the bot cannot write there; no pinned status in it until the person writes to the bot`)
  }
  /** the person wrote to the bot in this chat: a chat marked gone gets its pinned status again */
  chatAlive(chat: string): void {
    if (!this.goneSet().delete(chat)) return
    this.saveGone()
    this.o.log('info', `${this.member}: chat ${chat}: the person wrote to the bot; its pinned status comes back`)
    this.pinObj?.retryNow(chat)
    this.redrawPin(chat)
  }
  /** a chat the pinned status may be drawn in: a DM of a person on this bot's allowFrom (WO-196, Chiron 11-27 05:36Z: a person taken off
   *  the list still had the status in their chat edited), not marked gone */
  pinAllowed(chat: string): boolean {
    if (!/^\d+$/.test(chat) || this.goneSet().has(chat)) return false
    const a = this.access()
    return !!a && a.allowFrom.map(String).includes(chat)
  }
  /** an observation for this chat (a DM: the pinned status lives in DMs only, as today) */
  observe(chat: string, status: any, itemAt?: string): void {
    if (!/^\d+$/.test(chat)) return
    const t = itemAt ? Date.parse(itemAt) : NaN
    this.status.set(chat, { status, at: this.now(), itemAt: Number.isFinite(t) ? t : null, afterClear: this.status.get(chat)?.afterClear })
    this.redrawPin(chat)
  }
  // The Action can precede the new observation. Don't spend the immediate
  // edit on an old running status that happens to be waiting in the pin queue.
  afterClear(chat: string): void {
    const s = this.status.get(chat)
    if (!s) return
    s.afterClear = true
    this.redrawPin(chat)
  }
  redrawPin(chat: string): void {
    const s = this.status.get(chat)
    if (!s || !this.pinAllowed(chat)) return
    const pin = this.pin()
    const l1 = pinLine(s.status, this.since!, this.now(), s.itemAt)
    const l2 = pendingLine(this.pending.counts(chat))
    const immediate = s.afterClear && statusView(s.status, this.now(), s.itemAt)?.view.state === 'idle'
    if (immediate) delete s.afterClear
    pin.update(chat, l2 ? `${l1}\n${l2}` : l1, immediate)
  }
  stop(): void { this.pinObj?.stopTimers() }
}

// ---- Onsen's MemberStatus (CONTRACT §3) → the daemon's pinned line 1 --------------------------------------------------------------------
const OFFLINE_OF: Record<string, string> = { process_gone: 'pid_gone', disconnected: 'not_connected', heartbeat_expired: 'not_connected', never_reported: 'no_registration' }

// Same precedence as v1_status.BLOCK_PICK, including mixed blockers on a stuck session.
function pinBlocker(session: any): any {
  if (!Array.isArray(session?.blockers)) return
  for (const reason of ['permission', 'usage_limit', 'model_refused', 'input_required', 'dependency', 'stalled']) {
    const blocker = session.blockers.find((b: any) => b?.reason === reason)
    if (blocker) return blocker
  }
}

/** the daemon's StatusView (onsen-status.ts) for an Onsen v1 status, so statusLine draws it as today; null when there is nothing to say */
export function statusView(st: any, now: number, itemAt: number | null = null): { view: { state: any; detail: Record<string, unknown>; last_activity_at: string | null }; since: number | null } | null {
  if (!st || typeof st !== 'object') return null
  const sessions: any[] = Array.isArray(st.sessions) ? st.sessions : []
  const main = sessions.find(s => s?.id === st.main_session_id) ?? sessions.find(s => s?.kind === 'main') ?? null
  const since = main?.activity_since ? Date.parse(main.activity_since) : NaN
  const sinceMs = Number.isFinite(since) ? since : null
  // Onsen decides offline (Chiron, WO-197 lab round 2): observations are queued only when they change, so the one kept is older than its
  // valid_until (reported_at + 45 s) whenever the member is quiet; presence and presence_reason are drawn as Onsen gave them, never inferred
  void now
  const last = st.last_activity_at ?? null
  if (st.presence === 'offline' || st.presence === 'unknown') {
    const r = OFFLINE_OF[String(st.presence_reason ?? '')] ?? 'no_registration'
    // since when offline: Onsen's presence_since when it gives one, else the observation's own time (the feed item's at); never the session's
    // activity_since, which is when the stretch before it began (WO-197 round 3B: 「⚫ 失連（02:39 起）」 was the idle stretch's start)
    const ps = st.presence_since ? Date.parse(st.presence_since) : NaN
    return { view: { state: 'offline', detail: { reason: r }, last_activity_at: last }, since: Number.isFinite(ps) ? ps : itemAt }
  }
  const detail: Record<string, unknown> = {}
  if (st.background && typeof st.background === 'object') detail.background = st.background
  const blocker = pinBlocker(main)
  if (blocker?.reason === 'usage_limit') detail.walled = { until: blocker.until ?? null }
  if (blocker?.reason === 'model_refused') detail.refusal = blocker.summary
  if (blocker?.reason === 'permission') {
    detail.waitingFor = 'permission'
    return { view: { state: 'waiting', detail, last_activity_at: last }, since: sinceMs }
  }
  if (st.lifecycle === 'starting') return { view: { state: 'starting', detail, last_activity_at: last }, since: sinceMs }
  const act = String(main?.activity ?? 'unknown')
  if (act === 'running') {
    const d = main?.doing ?? null
    if (d?.kind === 'compacting') detail.compacting = true
    if (d?.kind === 'tool' && d.tool) detail.tool = { name: String(d.tool) }
    if (d?.kind === 'waiting_subagents') detail.subagents = Number(st.background?.agents ?? 0) || 1
    return { view: { state: 'busy', detail, last_activity_at: last }, since: sinceMs }
  }
  if (act === 'stuck') {
    if (main?.turn?.started_at) detail.turn_started_at = main.turn.started_at
    return { view: { state: 'stuck', detail, last_activity_at: last }, since: sinceMs }
  }
  const ask = blocker?.reason === 'input_required' ? blocker : null
  if (act === 'paused' || (act === 'idle' && ask)) {
    if (ask) detail.waitingFor = ask.menu_kind ?? 'other'
    return { view: { state: 'waiting', detail, last_activity_at: last }, since: sinceMs }
  }
  if (act === 'idle') {
    if (main?.last_turn?.outcome === 'interrupted') detail.interrupted = true
    return { view: { state: 'idle', detail, last_activity_at: last }, since: sinceMs }
  }
  return null
}

/** an idle main (not walled, no menu) whose background sub-agents or lanes are running: what to call it, or null */
export function childrenWorking(st: any, state: string, d: Record<string, any>): string | null {
  if (state !== 'idle' || d.walled) return null
  const agents = Number(d.background?.agents)
  const lanes = (Array.isArray(st?.sessions) ? st.sessions : []).filter((s: any) => s?.kind === 'lane' && s.activity === 'running').length
  const parts = [Number.isSafeInteger(agents) && agents > 0 ? `子 agent ${agents} 支在跑` : '', lanes > 0 ? `分身 ${lanes} 條在處理` : ''].filter(Boolean)
  return parts.length ? parts.join('、') : null
}

export function pinLine(st: any, since: SinceTracker, now: number, itemAt: number | null = null): string {
  const rows = st?.background?.agent_details
  const countdown = countdownStatus(rows, now)
  if (Array.isArray(rows) && rows.some(isCountdownJob))
    st = { ...st, background: { ...st.background, agent_details: rows.filter(r => !isCountdownJob(r)) } }
  const primary = [mainPinLine(st, since, now, itemAt), countdown].filter(Boolean).join('\n')
  if (st?.presence === 'online' && Array.isArray(st.sessions)) {
    for (const session of st.sessions) {
      if (session?.kind !== 'lane') continue
      const blocker = pinBlocker(session)
      if (blocker?.reason === 'model_refused' && blocker.summary) return primary + `\n⛔ 分身 ${session.id} ${blocker.summary}`
    }
  }
  return primary
}

/** Keep Onsen's phrase and the daemon's fallback when no refusal is selected. */
function mainPinLine(st: any, since: SinceTracker, now: number, itemAt: number | null): string {
  const v = statusView(st, now, itemAt)
  const phrase = typeof st?.phrase === 'string' ? st.phrase.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  if (!v) {
    const at = since.track('unknown')
    return formatStatusLine('⚪', `${phrase || '狀態不明'}（${tpe(at)} 起）`, st?.background, now)
  }
  const d = (v.view.detail ?? {}) as Record<string, any>
  if (d.refusal && st.presence === 'online') return formatStatusLine('⛔', d.refusal, d.background, now)
  // Joey TG 9386 (12-12): 「很多agent又變成在跑顯示閒置了」. Read against the transcripts that minute: every pin that said 閒置 had an idle main,
  // but sandwich-master's main had ended its turn with 7 sub-agents writing and kot's with 2 (drawn 「🟢6️⃣ 閒置」), and others had a lane handling
  // mail or a peer's call (drawn 「🟢 閒置」 with no sign of it). An agent whose sub-agents or lanes are working is working: say what is running.
  const working = childrenWorking(st, v.view.state, d)
  if (working) {
    const at = since.track('children')
    return formatStatusLine('🟡', `${working}（${tpe(at)} 起）`, d.background, now)
  }
  const at = since.track(v.view.state)
  if (!phrase) return statusLine(v.view, v.since ?? at, now)
  const mark = v.view.state === 'offline' ? '⚫' : d.walled ? '🔴' : v.view.state === 'starting' ? '⚪' : v.view.state === 'idle' ? '🟢'
    : v.view.state === 'waiting' ? '🟠' : '🟡'
  return formatStatusLine(mark, d.walled ? phrase : `${phrase}（${tpe(v.since ?? at)} 起）`, d.background, now)
}
