// inbound.ts: one bot's long poll inside telegram-bridge (WO-196 part B, ticket item 2): Telegram → Onsen's bridge interface (CONTRACT §7d 「進」).
//
//   poll      getUpdates with allowed_updates message, edited_message, callback_query, my_chat_member, message_reaction (Telegram sends a person's reactions only
//             when asked). An update is confirmed to Telegram (the next call's offset passes it) only once it is done: written into Onsen, or
//             one that needs no write (a button, /start, a pairing reply, a dropped message). The first update not done holds the offset, so
//             nothing unwritten is ever confirmed: a restart gets it again.
//   gate      that agent's own access.json (tg-access.ts): DM allowlist and pairing, group and sender allowlists.
//   write     a person's message: its file fetched from Telegram (≤ 20 MB, onsen-files.ts telegramFile) and stored with POST /v1/files,
//             then POST /v1/bridge/messages (§4c group key, bot-local DM key). A fresh DM write adds the configured 👀. Group acknowledgments arrive on the feed. An edit:
//             POST /v1/bridge/messages/edit; a reaction: POST /v1/bridge/reactions. Writes go strictly in order, one at a time per bot.
//   Onsen down a write Onsen does not take (no answer, 5xx, 429, 401, 404 no_endpoint) is tried again (2 s, 4 s, then every 5 s) and holds every
//             later write of this bot. A person's message not written 15 s after it came gets one reply: 「Onsen 現在連不上，這一則還沒交給 <agent>；
//             連上會自動補交，不用重傳。」 (once per message, remembered across restarts). Nothing is dropped and nothing written twice (the idem_key).
//   refused   403 not_allowed (unknown_identity before Onsen 0.35.1): not tried again, nothing answered, done. 400: not tried again; in a DM one reply
//             saying it was not handed over.
//   local     /start and /help in a DM: the bridge answers for this member and sender. Group commands need a bot target.
//             A button: an Action's option → POST /v1/bridge/actions/<id>/resolve; 「不要顯示這則」 under the pinned status → dismissed here.
import { inChat } from '../outbound-log.ts'
import { expandHiddenEntities, telegramCommand } from '../entities.ts'
import { forwardFrom, inboundShape } from '../onsen-client.ts'
import { mimeOf, telegramFile, TG_BOT_FILE_MAX } from '../onsen-files.ts'
import { richToMarkdown } from '../rich-inbound.ts'
import type { Agent } from './agent.ts'
import { chatWrite, isGroup, membership, membershipWrite, messageKey, telegramMentions, type ChatWrite } from './groups.ts'
import { errCode, errSaid, retryable, type Answer, type OnsenClient } from './onsen.ts'
import { SEND_NOW } from '../control-wait.ts'
import type { KeyRec, StateStore } from './state.ts'
import { approvals, dmCommandGate, doneApproval, gate, mayAct, pairingText, PAIRED_TEXT, type DmCommandAccess } from './tg-access.ts'
import { displayName, mediaKindLabel, metaExcerpt, safeName } from './tg-format.ts'
import { errText, TgError } from './tg.ts'

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'message_reaction', 'my_chat_member']
export const SORRY_MS = 15_000
export const sorryText = (name: string): string => `Onsen 現在連不上，這一則還沒交給 ${name}；連上會自動補交，不用重傳。`

/** WO-236: speak as the system. Only a matching daemon gives us evidence for Claude Code commands. */
function dmCommandText(a: Agent, cmd: 'start' | 'help', access: DmCommandAccess): string {
  const name = a.name()
  if (access !== 'allowed') {
    if (!a.daemon) return `（系統）請先聯絡管理員開通權限，訊息才會送給 Onsen 成員 ${name}。`
    const intro = `（系統）配對後，訊息才會送給 Onsen 成員 ${name}。`
    if (access === 'full') return intro + '目前配對名額已滿，請稍後再試。'
    const first = access === 'pending' ? '' : '先傳一句話取得配對碼，再'
    return intro + first + '請管理員在 Claude Code 執行 /telegram:access pair <配對碼>。'
  }
  if (a.daemon === 'roamer') return cmd === 'start'
    ? `（系統）Onsen 成員 ${name} 會把訊息轉交給你用 /roam 選的對話。`
    : `（系統）訊息由 Onsen 成員 ${name} 轉送。用 /roam 切換對話，用 /roam_status 查看目前的對話。`
  if (cmd === 'start') return `（系統）這個 bot 會把你的訊息交給 Onsen 成員 ${name}。`
  const help = `（系統）你可以傳文字、照片和檔案給 Onsen 成員 ${name}，回覆也會顯示在這裡。`
  return a.daemon ? help + '用 /status 查看狀態。' : help
}

type Entry = { u: any; id: number; done: boolean; kind: 'write' | 'local'; arrivedAt: number; cache: Record<string, any>; tries: number; nextAt: number }

export type PollerDeps = {
  onsen: OnsenClient
  state: StateStore
  unknownChatEndpoints: Set<string>
  startupMemberships?: Map<string, Promise<void>>
  agents: ReadonlyMap<string, Agent>
  log: Log
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** a button press: the Action and option behind its key (outbound.ts keeps them) */
  buttonKey?: (key: string) => KeyRec | null
  /** the endpoint list must be sent again (a write answered 404 no_endpoint) */
  reRegister?: () => void
  /** the topic names seen (stage two) */
  topicName?: (member: string, chat: string, thread: string) => string | null
  noteTopic?: (member: string, chat: string, thread: string, name: string) => void
  /** a button the outbound side owns (the restart line, stage two); true = handled */
  onButton?: (a: Agent, cq: any) => Promise<boolean>
  pollTimeoutS?: number
  /** the Onsen-down sentence after this long (default SORRY_MS, 15 s) */
  sorryMs?: number
  /** a member leaving the list got Telegram's 409 (its daemon polls the bot now): the bridge lets it go (called once, after this loop ended) */
  onHandover?: (a: Agent) => void
  /** shared by the bridge's pollers: until when client_meta is left out (an Onsen that does not take it yet answered 400 naming it) */
  clientMeta?: { offUntil: number }
}
/** how long an album's items are waited for after its newest one arrived (server.ts ALBUM_WINDOW_MS, 1.5 s), so media_group_count is known */
export const ALBUM_MS = 1_500
const META_UNKNOWN = /(不收的欄位|unknown)[^；;]*client_meta/i
const missingChatEndpoint = (answer: Answer): boolean => answer.status === 404 && errCode(answer) !== 'no_endpoint'

/** the facts of a person's Telegram message that §7d's named fields do not carry, under the attribute names server.ts puts on the <channel> tag
 *  (CONTRACT §7d client_meta; the connector turns each key into that attribute). Values as the daemon writes them (strings). */
/** forward_from as the daemon's <channel> tag writes it (server.ts replyForwardMeta): the person's display name, a hidden sender's name, the
 *  chat's or channel's title; the kind, ids and username stay in client_meta (Chiron 15:40Z: one standard field, no second raw key) */
export function tagForwardFrom(m: any): string | null {
  const fo = m?.forward_origin
  if (!fo) return forwardFrom(m) ?? null                                   // an older update shape: what the record path gave
  if (fo.type === 'user' && fo.sender_user) return displayName(fo.sender_user)
  if (fo.type === 'hidden_user') return safeName(fo.sender_user_name) ?? 'hidden'
  if (fo.type === 'chat' && fo.sender_chat) return safeName(fo.sender_chat.title ?? fo.sender_chat.username) || String(fo.sender_chat.id)
  if (fo.type === 'channel' && fo.chat) return safeName(fo.chat.title ?? fo.chat.username) || String(fo.chat.id)
  return null
}

/** a Telegram 409 (another program still polls the bot, e.g. its daemon handing it over): look again this often (Chiron 18:00Z) */
export const TG_CONFLICT_RETRY_MS = 3_000

export function clientMetaOf(m: any, o: { fromReply?: boolean; imageError?: boolean; albumCount?: number } = {}): Record<string, string> {
  const out: Record<string, string> = {}
  const rt = m?.reply_to_message && !m.reply_to_message.forum_topic_created ? m.reply_to_message : null
  if (rt?.from) out.reply_to_user_id = String(rt.from.id)                          // server.ts replyForwardMeta (1.58.24 :3937)
  // the tag's reply_to_user (the Telegram name); the standard field carries the same, but the person_message's reply_to.from is the member
  // name when Onsen has the replied-to message, so the connector lets this key win (Chiron 12794, WO-197 check 3)
  if (rt) { const ru = rt.from ? displayName(rt.from) : rt.sender_chat ? (safeName(rt.sender_chat.title ?? rt.sender_chat.username) || String(rt.sender_chat.id)) : null; if (ru) out.reply_to_user = ru }
  if (rt && o.fromReply) out.attachment_origin = 'reply'                             // :3947
  const fo = m?.forward_origin
  if (fo) {
    out.forward_origin = String(fo.type)                                             // :3953
    if (fo.type === 'user' && fo.sender_user) {
      out.forward_from_id = String(fo.sender_user.id)                                // :3956
      if (fo.sender_user.username) out.forward_from_username = safeName(fo.sender_user.username)!   // :3957
    } else if (fo.type === 'chat' && fo.sender_chat) {
      out.forward_from_id = String(fo.sender_chat.id)                                // :3962
    } else if (fo.type === 'channel' && fo.chat) {
      out.forward_from_id = String(fo.chat.id)                                       // :3965
      if (fo.chat.username) out.forward_from_username = safeName(fo.chat.username)!  // :3966
      if (fo.message_id != null) out.forward_channel_message_id = String(fo.message_id)   // :3967
    }
  }
  if (o.imageError) out.image_error = 'download failed'                             // :4280 (one photo), :4478 (an album's)
  if (o.albumCount && o.albumCount > 0 && m?.media_group_id) out.media_group_count = String(o.albumCount)   // flushAlbum :4465
  return out
}

export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(r => {
  if (signal.aborted) return r()
  const t = setTimeout(() => { signal.removeEventListener('abort', done); r() }, ms)
  const done = () => { clearTimeout(t); r() }
  signal.addEventListener('abort', done, { once: true })
})

export class Poller {
  private entries = new Map<number, Entry>()
  private ac = new AbortController()
  running = false
  private loopP: Promise<void> | null = null
  /** the first time Onsen did not take a write, while it still does not (null: it takes them) */
  failingSince: number | null = null
  private backoff = 0
  readonly stats = { polls: 0, updates: 0, written: 0, failed_tries: 0, conflicts: 0 }
  private readonly startupMemberships: Map<string, Promise<void>>
  constructor(readonly a: Agent, readonly d: PollerDeps) { this.startupMemberships = d.startupMemberships ?? new Map() }
  private now(): number { return (this.d.now ?? Date.now)() }
  private sleep(ms: number): Promise<void> { return (this.d.sleep ?? abortableSleep)(ms, this.ac.signal) }

  start(): void {
    if (this.running) return
    this.running = true
    this.ac = new AbortController()
    this.reportMemberships()
    this.loopP = this.loop().catch(e => this.d.log('error', `${this.a.member}: poll loop ended: ${errText(e)}`))
  }
  private reportMemberships(): void {
    const a = this.a, access = a.access()
    if (!access || access.dmPolicy === 'disabled') return
    const state = this.d.state.data
    const groups = new Set([...Object.keys(access.groups ?? {}), ...(state.inboundGroups[a.member] ?? [])])
    for (const sent of Object.values(state.sent)) if (sent.member === a.member) groups.add(sent.chat)
    for (const chat of groups) {
      if (!/^-\d+$/.test(chat)) continue
      const pending = this.startupMemberships.get(chat)
      const probe = inChat(chat, () => this.reportMembership(chat, this.ac.signal))
      // Onsen resolves mentions at write time. Wait only for the bots checking this particular group.
      const ready = pending ? Promise.all([pending, probe]).then(() => {}) : probe
      this.startupMemberships.set(chat, ready)
      void ready.then(() => { if (this.startupMemberships.get(chat) === ready) this.startupMemberships.delete(chat) })
    }
  }
  private async reportMembership(chat: string, signal: AbortSignal): Promise<void> {
    const a = this.a
    try {
      let status
      try {
        status = membership(await a.tg.call('getChatMember', { chat_id: chat, user_id: Number(a.botId) }, { signal, timeoutMs: 5000 }))
      } catch (err) {
        if (!(err instanceof TgError && /bot (?:was kicked|is not a member)/i.test(err.description))) throw err
        status = 'left' as const
        this.d.log('info', `${a.member}: startup membership for chat ${chat}: ${err.description}; reporting left`)
      }
      if (signal.aborted) return
      if (!status) throw new Error('unknown Telegram membership status')
      const change = membershipWrite(a.member, chat, status, this.now())
      const ans = await this.putChatChange(change, signal)
      if (ans && (ans.status < 200 || ans.status >= 300)) throw new Error(`Onsen HTTP ${ans.status} ${errSaid(ans)}`)
    } catch (err) {
      if (!signal.aborted) this.d.log('warn', `${a.member}: startup membership for chat ${chat}: ${errText(err)}`)
    }
  }
  /** stop polling (within the call in flight: it is aborted); what is done gets confirmed to Telegram first */
  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    this.ac.abort()
    await this.loopP
    if (this.next != null) { try { await this.a.tg.call('getUpdates', { offset: this.next, timeout: 0, limit: 1, allowed_updates: ALLOWED_UPDATES }, { timeoutMs: 3000 }) } catch {} }
  }
  /** the offset of the next getUpdates: past every update done, up to the first one not done (undefined: none confirmed yet) */
  next: number | undefined
  offset(): number | undefined { return this.next }
  /** done updates at the front leave (the next call's offset confirms them to Telegram) */
  private advance(): void {
    for (const id of [...this.entries.keys()].sort((x, y) => x - y)) {
      if (!this.entries.get(id)!.done) break
      this.next = id + 1
      this.entries.delete(id)
    }
  }
  private blocked(): boolean { for (const e of this.entries.values()) if (!e.done && e.kind === 'write') return true; return false }
  pendingWrites(): number { let n = 0; for (const e of this.entries.values()) if (!e.done && e.kind === 'write') n++; return n }

  handedOver = false
  private async loop(): Promise<void> {
    await this.loopInner()
    if (this.handedOver) queueMicrotask(() => this.d.onHandover?.(this.a))
  }
  private async loopInner(): Promise<void> {
    while (this.running) {
      const blocked = this.blocked()
      let ups: any[] = []
      try {
        this.stats.polls++
        ups = await this.a.tg.getUpdates(this.next, blocked ? 0 : (this.d.pollTimeoutS ?? 50), ALLOWED_UPDATES, this.ac.signal)
        this.backoff = 0
        if (this.a.telegramConflict) { this.a.telegramConflict = false; this.d.log('info', `${this.a.member}: polling @${this.a.username} again (no 409 any more)`) }
      } catch (e) {
        if (!this.running) break
        const conflict = e instanceof TgError && e.code === 409
        // handing over (off the list): a 409 is its daemon polling the bot again, the signal to let go, not a poller to wait out. No more
        // getUpdates from here (another would end the daemon's): what was done was confirmed by the calls before this one
        if (conflict && this.a.leaving) { this.handedOver = true; this.running = false; break }
        if (conflict) { this.stats.conflicts++; if (!this.a.telegramConflict) this.d.log('warn', `${this.a.member}: Telegram 409: another program is polling @${this.a.username}; waiting for it to stop`); this.a.telegramConflict = true }
        else this.d.log('warn', `${this.a.member}: getUpdates failed: ${errText(e)}`)
        // a 409 is another poller still on the bot (a daemon handing it over): look again every 3 s, so the handover gap is seconds, not ~50 s of
        // doubling (Chiron 18:00Z); other failures back off doubling to 30 s
        this.backoff = conflict ? TG_CONFLICT_RETRY_MS : Math.min(30_000, Math.max(1_000, this.backoff * 2))
        await this.sleep(this.backoff)
        continue
      }
      for (const u of ups) {
        const id = Number(u?.update_id)
        if (!Number.isFinite(id) || this.entries.has(id) || (this.next != null && id < this.next)) continue
        this.stats.updates++
        this.a.lastUpdateAt = this.now()
        this.entries.set(id, { u, id, done: false, kind: 'local', arrivedAt: this.now(), cache: {}, tries: 0, nextAt: 0 })
      }
      await this.process()
      this.advance()
      if (this.running && this.blocked()) await this.sleep(this.wakeIn())
    }
  }
  /** blocked: how long until the next write try or the next Onsen-down sentence is due (at most 5 s: new updates are looked at that often) */
  private wakeIn(): number {
    const t = this.now()
    let w = 5_000
    for (const e of this.entries.values()) {
      if (e.done || e.kind !== 'write') continue
      w = Math.min(w, Math.max(200, e.nextAt - t))
      if (e.u.message && !e.cache.chatWrite && !e.cache.sorry) w = Math.min(w, Math.max(200, e.arrivedAt + (this.d.sorryMs ?? SORRY_MS) - t))
    }
    return w
  }

  /** every update not done, in order: the local ones at once, the writes one at a time (the first not written holds the rest) */
  async process(): Promise<void> {
    const ids = [...this.entries.keys()].sort((x, y) => x - y)
    let held = false
    for (const id of ids) {
      const e = this.entries.get(id)!
      if (e.done) continue
      if (!e.cache.classified) {
        e.cache.classified = true
        try { await this.classify(e) } catch (err) { this.d.log('error', `${this.a.member}: update ${e.id} could not be read (${errText(err)}); skipped`); e.done = true }
      }
      if (e.done) continue
      if (e.kind === 'write') {
        if (!held && this.albumReady(e) && this.now() >= e.nextAt) await inChat((e.u.my_chat_member ?? e.u.message ?? e.u.edited_message ?? e.u.message_reaction)?.chat?.id, () => this.write(e))
        if (!e.done) { held = true; await this.maybeSorry(e) }
      }
    }
  }

  /** an album's item is written once its album is complete: ALBUM_MS after the newest item of it arrived; its count kept for every item */
  private albums = new Map<string, number>()
  private albumReady(e: Entry): boolean {
    const m = e.u.message
    if (!m?.media_group_id) return true
    const key = `${m.chat?.id}:${m.media_group_id}`
    if (this.albums.has(key)) return true
    const same = [...this.entries.values()].filter(x => x.u.message?.media_group_id === m.media_group_id && String(x.u.message?.chat?.id) === String(m.chat?.id))
    const newest = Math.max(...same.map(x => x.arrivedAt))
    if (this.now() - newest < ALBUM_MS) { e.nextAt = Math.max(e.nextAt, newest + ALBUM_MS); return false }
    this.albums.set(key, same.length)
    if (this.albums.size > 500) this.albums.delete(this.albums.keys().next().value!)
    return true
  }

  // ---- what an update is -----------------------------------------------------------------------------------------------------------
  private async classify(e: Entry): Promise<void> {
    const u = e.u, a = this.a
    if (process.env.TELEGRAM_BRIDGE_DEBUG) this.d.log('info', `${a.member}: update ${e.id} keys=${Object.keys(u).join(',')} chat=${u.message?.chat?.id ?? ''} from=${u.message?.from?.id ?? ''} text=${typeof u.message?.text === 'string' ? u.message.text.length : '-'}`)
    if (u.callback_query) { await this.button(u.callback_query); e.done = true; return }
    if (u.my_chat_member || u.message?.migrate_to_chat_id != null) {
      e.cache.chatWrite = chatWrite(a, u)
      if (e.cache.chatWrite) e.kind = 'write'
      else e.done = true
      return
    }
    if (u.edited_message) {
      const m = u.edited_message, acc = a.access()
      if (!m.from || m.from.is_bot || !acc || !mayAct(acc, m.chat, String(m.from.id))) { e.done = true; return }
      e.kind = 'write'; return
    }
    if (u.message_reaction) {
      const r = u.message_reaction, acc = a.access()
      if (!r.user || r.user.is_bot || !acc || !mayAct(acc, r.chat, String(r.user.id))) { e.done = true; return }
      e.kind = 'write'; return
    }
    const m = u.message
    if (!m) { e.done = true; return }
    // a topic's name, from its service messages (stage two); nothing to write
    if (m.forum_topic_created || m.forum_topic_edited) {
      const name = m.forum_topic_created?.name ?? m.forum_topic_edited?.name
      if (name && m.message_thread_id != null) this.d.noteTopic?.(a.member, String(m.chat.id), String(m.message_thread_id), String(name))
      e.done = true; return
    }
    const cmd = typeof m.text === 'string' && m.text.startsWith('/') ? m.text.slice(1).split(/[\s@]/)[0]!.toLowerCase() : ''
    // WO-196 (Chiron 11-27): the person wrote to the bot in a DM (/start included), so the chat exists: a chat marked gone for the pinned status
    // has it again (pinAllowed still asks allowFrom)
    if (m.chat?.type === 'private') a.chatAlive(String(m.chat.id))
    if (m.chat?.type === 'private' && (cmd === 'start' || cmd === 'help')) {
      const access = dmCommandGate(a.stateDir, m, this.now())
      if (access) await this.send(String(m.chat.id), dmCommandText(a, cmd, access))
      e.done = true; return
    }
    const g = gate(a.stateDir, m)
    if (g.action === 'drop') { if (process.env.TELEGRAM_BRIDGE_DEBUG) this.d.log('info', `${a.member}: update ${e.id} dropped by the gate`); e.done = true; return }
    if (g.action === 'pair') {
      a.stats.pairing++
      await this.send(String(m.chat.id), pairingText(g, this.now(), !!a.daemon))
      e.done = true; return
    }
    if (m.voice == null && m.audio == null && m.text == null && m.caption == null && !m.rich_message && !m.photo && !m.document && !m.video && !m.animation
      && !m.video_note && !m.sticker && !m.location && !m.contact) { e.done = true; return }        // a service message: nothing a person said
    e.kind = 'write'
  }

  private async send(chat: string, text: string, extra: Record<string, unknown> = {}): Promise<number | null> {
    try { return Number((await this.a.tg.call('sendMessage', { chat_id: chat, text, ...extra })).message_id) } catch (err) {
      this.d.log('warn', `${this.a.member}: a reply in chat ${chat} failed: ${errText(err)}`); return null
    }
  }

  // ---- writing into Onsen ----------------------------------------------------------------------------------------------------------
  /** A missing WO-217 route is reported once per kind across the bridge, including startup probes. */
  private async putChatChange(change: ChatWrite, signal?: AbortSignal): Promise<Answer | null> {
    const ans = await this.d.onsen.req('PUT', change.path, change.body, {
      handledHttpError: missingChatEndpoint, ...(signal && { signal, timeoutMs: 5000 }),
    })
    if (!missingChatEndpoint(ans)) return ans
    if (!this.d.unknownChatEndpoints.has(change.kind)) {
      this.d.unknownChatEndpoints.add(change.kind)
      this.d.log('warn', `Onsen answered 404 for the chat ${change.kind} endpoint; skipping this update`)
    }
    return null
  }

  private async write(e: Entry): Promise<void> {
    e.tries++
    let ans: Answer | null = null, what = ''
    try {
      const chat = (e.u.my_chat_member ?? e.u.message ?? e.u.edited_message ?? e.u.message_reaction)?.chat
      const membershipReady = chat && this.startupMemberships.get(String(chat.id))
      if (membershipReady) await membershipReady
      if (!this.running && this.ac.signal.aborted) return
      if (e.cache.chatWrite) {
        const change = e.cache.chatWrite
        what = change.kind
        ans = await this.putChatChange(change)
        if (!ans) { e.done = true; this.ok(); return }
      } else if (e.u.message) { what = 'message'; ans = await this.writeMessage(e) }
      else if (e.u.edited_message) { what = 'edit'; ans = await this.writeEdit(e) }
      else if (e.u.message_reaction) { what = 'reaction'; ans = await this.writeReaction(e) }
      else { e.done = true; return }
    } catch (err) {
      ans = { status: -1, json: { error: { code: 'network', message: errText(err) } } }
    }
    if (ans.status >= 200 && ans.status < 300) return this.written(e, what, ans)
    const code = errCode(ans)
    if (ans.status === 409 && what === 'message') {                 // the same idem_key with other content: it is in Onsen already
      if (!(ans.json?.data?.duplicate && ans.json.data.message_id != null))
        this.d.log('warn', `${this.a.member}: ${this.ref(e)} answered 409 (${errSaid(ans)}); it is in Onsen already, taken as written`)
      return this.written(e, what, ans)
    }
    if (ans.status === -1 || retryable(ans)) {
      if (ans.status === 404) this.d.reRegister?.()
      this.stats.failed_tries++
      if (this.failingSince == null) {
        this.failingSince = this.now()
        this.d.log('warn', `${this.a.member}: Onsen did not take ${this.ref(e)} (${ans.status === -1 ? errSaid(ans) : `HTTP ${ans.status || 'no credential'} ${code}`}); trying again, later updates wait behind it`)
      }
      e.nextAt = this.now() + (e.tries <= 1 ? 2_000 : e.tries === 2 ? 4_000 : 5_000)
      return
    }
    // refused for good: never tried again. 403 (not_allowed: the account is an agent or a system member; unknown_identity before Onsen 0.35.1):
    // nothing is answered, the update is done. 400 (the bridge sent something Onsen does not take): the person is told it was not handed over (a DM).
    this.a.stats.refused++
    this.d.log(ans.status === 403 ? 'warn' : 'error', `${this.a.member}: Onsen refused ${this.ref(e)}: HTTP ${ans.status} ${code} ${errSaid(ans)}; not handed over, not tried again`)
    if (what === 'message' && ans.status !== 403 && e.u.message.chat?.type === 'private') {
      const m = e.u.message
      await this.send(String(m.chat.id), `Onsen 收不下這一則（${code || ans.status}），沒有交給 ${this.a.name()}。`, { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } })
    }
    e.done = true
    this.ok()
  }
  private ok(): void {
    if (this.failingSince != null) { this.d.log('info', `${this.a.member}: Onsen takes writes again (after ${Math.round((this.now() - this.failingSince) / 1000)} s)`); this.failingSince = null }
  }
  private ref(e: Entry): string {
    if (e.cache.chatWrite) return `PUT ${e.cache.chatWrite.path}`
    const m = e.u.message ?? e.u.edited_message ?? e.u.message_reaction
    return `${e.u.message ? 'message' : e.u.edited_message ? 'the edit of' : 'a reaction on'} tg:${m?.message_id} in chat ${m?.chat?.id}`
  }
  private async written(e: Entry, what: string, ans: Answer): Promise<void> {
    e.done = true
    this.ok()
    this.stats.written++
    if (what !== 'message') return
    const m = e.u.message, chat = String(m.chat.id)
    const data = ans.json?.data
    const duplicate = data?.duplicate
    const recordedGroup = isGroup(m.chat) && (ans.status < 300 || (duplicate && data.message_id != null))
    if (recordedGroup) this.d.state.rememberGroup(this.a.member, chat)
    if (duplicate) this.a.stats.duplicates++; else this.a.stats.written++
    const person = this.d.state.rememberInbound(`${this.a.member}:${chat}:${m.message_id}`, this.now())
    if (m.date > 0) person.sentAt = m.date * 1000
    if (data?.message_id != null) person.messageId = String(data.message_id)
    this.a.pending.inbound({ chat, client_msg_id: String(m.message_id), sent_at: new Date((m.date ?? 0) * 1000).toISOString(), kind: e.cache.body?.kind ?? 'text' } as any)
    if (e.cache.sorry) this.d.log('info', `${this.a.member}: tg:${m.message_id} in chat ${chat} handed over after the Onsen-down sentence`)
    if (isGroup(m.chat)) {
      if (Array.isArray(data?.to)) this.d.log('info', `${this.a.member}: group message ${data.message_id} in chat ${chat}, to=${JSON.stringify(data.to)}`)
      return
    }
    if (ans.status === 409 || duplicate) return
    const ack = this.a.access()?.ackReaction ?? '👀'
    if (ack) {
      const p = this.a.tg.call('setMessageReaction', { chat_id: chat, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: ack }] })
      this.a.seen.ack(chat, m.message_id, p)
      void p.catch(err => this.d.log('warn', `${this.a.member}: ${ack} on tg:${m.message_id} failed: ${errText(err)}`))
    }
  }
  private async maybeSorry(e: Entry): Promise<void> {
    const m = e.u.message
    if (!m || e.cache.chatWrite || e.cache.sorry || this.failingSince == null || this.now() - e.arrivedAt < (this.d.sorryMs ?? SORRY_MS)) return
    const key = messageKey(this.a.member, m)
    e.cache.sorry = true
    if (this.d.state.data.sorry[key]) return
    this.d.state.data.sorry[key] = this.now(); this.d.state.dirty()
    this.a.stats.sorry++
    await this.send(String(m.chat.id), sorryText(this.a.name()), { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } })
  }

  /** POST /v1/bridge/messages (CONTRACT §7d): every field present, null where there is nothing */
  async writeMessage(e: Entry): Promise<Answer> {
    const a = this.a, m = e.u.message, chat = String(m.chat.id)
    if (!e.cache.body) {
      const shape = inboundShape(m)
      let text: string
      if (m.text != null) text = expandHiddenEntities(String(m.text), m.entities)
      else if (m.caption != null) text = expandHiddenEntities(String(m.caption), m.caption_entities)
      else if (m.rich_message) text = richToMarkdown(m.rich_message) || '(rich message: nothing readable in it)'
      else if (m.location) {
        const v = m.venue
        text = `(location: ${m.location.latitude}, ${m.location.longitude}${v?.title ? ` — ${safeName(v.title)}${v.address ? `, ${safeName(v.address)}` : ''}` : ''})`
      } else if (m.contact) text = `(contact: ${safeName([m.contact.first_name, m.contact.last_name].filter(Boolean).join(' ')) || 'contact'}, ${safeName(m.contact.phone_number)})`
      else text = ''
      const rt = m.reply_to_message && !m.reply_to_message.forum_topic_created ? m.reply_to_message : null
      const thread = m.message_thread_id != null && m.is_topic_message !== false ? String(m.message_thread_id) : null
      const createdName = m.reply_to_message?.forum_topic_created?.name
      const storedName = thread ? this.d.topicName?.(a.member, chat, thread) : null
      const group = isGroup(m.chat)
      const topicName = group ? storedName ?? createdName : createdName ?? storedName
      let att = shape.attachments?.[0] ?? null, attK = attKind(shape.kind)
      // a text (or rich) message with no file of its own that replies to one with a file: that file comes with it (server.ts replyAttachment; the
      // tag then says attachment_origin="reply")
      if (!att && rt && (m.text != null || m.rich_message)) {
        const rs = inboundShape(rt)
        if (rs.attachments?.[0]?.file_id && rs.kind !== 'sticker') { att = rs.attachments[0]; attK = attKind(rs.kind); e.cache.fromReply = true; e.cache.photo = rs.kind === 'photo' }
      } else e.cache.photo = shape.kind === 'photo'
      const fo = m.forward_origin
      e.cache.body = {
        member: a.member, client_user_id: String(m.from.id), mentions: telegramMentions(m, this.d.agents.values()),
        client_user: { username: m.from.username ?? null, display_name: [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || null },
        chat, client_msg_id: String(m.message_id), sent_at: new Date((m.date ?? 0) * 1000).toISOString(), text,
        // WO-179 (Onsen 0.39.5): a group's own name, for display (the conversation's title); null in a DM
        chat_title: group && typeof m.chat.title === 'string' && m.chat.title.trim() ? m.chat.title : null,
        kind: shape.kind === 'command' && group && !telegramCommand(m.text)?.target ? 'text' : shape.kind, attachment_file_ids: [] as string[],
        attachments: att ? [{ kind: attK, name: att.name ?? null, mime: att.mime ?? mimeOf(att.name) ?? null, bytes: att.size ?? null, client_ref: att.file_id ?? null }] : [],
        reply_to_client_msg_id: rt ? String(rt.message_id) : null,
        reply_quote: m.quote?.text ? metaExcerpt(m.quote.text) : null,
        reply_to_text: rt ? ((t => t ? metaExcerpt(t) : null)(rt.text ?? rt.caption ?? (rt.rich_message ? richToMarkdown(rt.rich_message) || undefined : undefined) ?? mediaKindLabel(rt))) : null,
        reply_to_user: rt ? (rt.from ? displayName(rt.from) : rt.sender_chat ? (safeName(rt.sender_chat.title ?? rt.sender_chat.username) || String(rt.sender_chat.id)) : null) : null,
        client_thread: thread,
        topic_name: thread ? topicName ?? null : null,
        forward_from: tagForwardFrom(m),                                   // the daemon tag's value (Chiron 15:40Z ruling, §7d)
        forward_date: fo?.date || m.forward_date ? new Date(Number(fo?.date ?? m.forward_date) * 1000).toISOString() : null,
        media_group_id: m.media_group_id ? String(m.media_group_id) : null,
        idem_key: `tg:${messageKey(a.member, m)}`,
      }
      if (thread && e.cache.body.topic_name) this.d.noteTopic?.(a.member, chat, thread, e.cache.body.topic_name)
    }
    const body = e.cache.body
    // The file is fetched from Telegram once and kept across upload retries.
    const att = body.attachments[0]
    if (att?.client_ref && !e.cache.fileDone) {
      if (!e.cache.got) {
        const got = await telegramFile({ fileId: att.client_ref, size: att.bytes ?? undefined, getFile: id => a.tg.getFile(id), fileUrl: p => a.tg.fileUrl(p), fetch: a.tg.fetch })
        if ('why' in got) {
          this.d.log('warn', `${a.member}: the file of tg:${m.message_id} is not stored in Onsen: ${got.why}; written with its name and Telegram id only`)
          e.cache.fileDone = true; e.cache.notStored = true
        } else e.cache.got = got
      }
      if (e.cache.got && !e.cache.fileDone) {
        const r = await this.d.onsen.upload(e.cache.got.bytes, { key: body.idem_key, name: att.name ?? e.cache.got.name ?? null, mime: att.mime })
        if ('id' in r) { body.attachment_file_ids = [r.id]; e.cache.fileDone = true; e.cache.got = null }
        else if (r.retry) return { status: 503, json: { error: { code: 'service_unavailable', message: r.error } } }
        else { this.d.log('warn', `${a.member}: the file of tg:${m.message_id} is not stored in Onsen: ${r.error}`); e.cache.fileDone = true; e.cache.got = null; e.cache.notStored = true }
      }
    }
    const meta = clientMetaOf(m, { fromReply: e.cache.fromReply, imageError: !!(e.cache.photo && e.cache.notStored),
      albumCount: m.media_group_id ? this.albums.get(`${chat}:${m.media_group_id}`) : undefined })
    const cm = this.d.clientMeta
    const withMeta = Object.keys(meta).length > 0 && !(cm && this.now() < cm.offUntil)
    const ans = await this.d.onsen.req('POST', '/bridge/messages', withMeta ? { ...body, client_meta: meta } : body, { idem: body.idem_key })
    // an Onsen that does not take client_meta yet (before 0.35.4) answers 400 naming it: the message goes again without it, and for 5 min none is sent
    if (withMeta && ans.status === 400 && META_UNKNOWN.test(errSaid(ans))) {
      if (cm) cm.offUntil = this.now() + 300_000
      this.d.log('warn', `${a.member}: Onsen does not take client_meta yet (${errSaid(ans).slice(0, 80)}): tg:${m.message_id} sent again without it; none sent for 5 min`)
      return this.d.onsen.req('POST', '/bridge/messages', body, { idem: body.idem_key })
    }
    return ans
  }
  async writeEdit(e: Entry): Promise<Answer> {
    const m = e.u.edited_message
    // Edits address the receiving bot's alias, even when supergroup numbers coincide.
    const key = `${this.a.member}:${m.chat.id}:${m.message_id}`
    const text = m.text != null ? expandHiddenEntities(String(m.text), m.entities) : m.caption != null ? expandHiddenEntities(String(m.caption), m.caption_entities)
      : m.rich_message ? (richToMarkdown(m.rich_message) || '') : ''
    const ans = await this.d.onsen.req('POST', '/bridge/messages/edit', { member: this.a.member, chat: String(m.chat.id), client_msg_id: String(m.message_id), text,
      edited_at: new Date((Number(m.edit_date) || Math.floor(this.now() / 1000)) * 1000).toISOString() }, { idem: `tg:${key}:edit:${m.edit_date ?? ''}` })
    if (ans.status === 404 && errCode(ans) !== 'no_endpoint') return { status: 200, json: { data: { changed: false, unknown: true } } }   // a message Onsen never had
    return ans
  }
  async writeReaction(e: Entry): Promise<Answer> {
    const r = e.u.message_reaction
    const emojis = (Array.isArray(r.new_reaction) ? r.new_reaction : []).map((x: any) => x?.type === 'emoji' ? x.emoji : x?.type === 'custom_emoji' ? `custom:${x.custom_emoji_id}` : null).filter(Boolean)
    const ans = await this.d.onsen.req('POST', '/bridge/reactions', { member: this.a.member, chat: String(r.chat.id), client_msg_id: String(r.message_id), client_user_id: String(r.user.id),
      emojis, at: new Date((Number(r.date) || Math.floor(this.now() / 1000)) * 1000).toISOString() })
    if (ans.status === 404 && errCode(ans) !== 'no_endpoint') return { status: 200, json: { data: { unknown: true } } }
    return ans
  }

  // ---- buttons ---------------------------------------------------------------------------------------------------------------------
  private async button(cq: any): Promise<void> {
    const a = this.a, data = String(cq.data ?? ''), uid = String(cq.from?.id ?? ''), chat = cq.message?.chat
    const answer = (text?: string) => a.tg.call('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text: text.slice(0, 190) } : {}) }).catch(() => {})
    const acc = a.access()
    if (!acc || !mayAct(acc, chat ?? { id: uid, type: 'private' }, uid)) { await answer('Not authorized.'); return }
    if (data === 'opin:off') {
      const id = await a.pin().dismiss(String(chat?.id ?? uid))
      this.d.log('info', `${a.member}: status message dismissed by tg:${uid} in chat ${chat?.id} (message ${id})`)
      await answer('不再顯示這則'); return
    }
    if (this.d.onButton && await this.d.onButton(a, cq)) return
    const mk = /^oa:([0-9a-z]+)$/.exec(data)
    const k = mk ? this.d.buttonKey?.(mk[1]!) : null
    if (!k || k.member !== a.member) { await answer(mk ? '這個按鈕已經不能用了' : undefined); return }
    if (k.option === SEND_NOW) {
      if (!k.recipient || uid !== k.recipient) { await answer('只有送這條指令的人可以按'); return }
      if (k.used) { await answer('已經處理'); return }
    }
    let ans: Answer
    try {
      ans = await this.d.onsen.req('POST', `/bridge/actions/${encodeURIComponent(k.action)}/resolve`, { client_user_id: uid, option: k.option, at: new Date(this.now()).toISOString() })
    } catch (err) { this.d.log('warn', `${a.member}: resolving Action ${k.action}: ${errText(err)}`); await answer('Onsen 連不上，沒有送出；稍後再按一次'); return }
    if (ans.status >= 200 && ans.status < 300) {
      this.d.log('info', `${a.member}: Action ${k.action} answered ${k.option} by tg:${uid}`)
      if (k.option === SEND_NOW) { k.used = true; this.d.state.dirty() }
      await answer(`已送出：${k.label}`); return
    }
    const code = errCode(ans)
    this.d.log('warn', `${a.member}: resolving Action ${k.action} with ${k.option}: HTTP ${ans.status} ${code} ${errSaid(ans)}`)
    await answer(ans.status === 409 ? (k.option === SEND_NOW ? '已經處理' : '已經有人回答了，或它已經不在了') : ans.status === 403 ? '你不能回答這一件' : retryable(ans) ? 'Onsen 連不上，沒有送出；稍後再按一次' : `沒有送出（${code || ans.status}）`)
  }

  /** Confirm a pairing in this bot's DM (server.ts checkApprovals). */
  async approvals(): Promise<void> {
    for (const id of approvals(this.a.stateDir)) {
      await this.send(id, this.a.daemon ? PAIRED_TEXT : `（系統）現在可以傳訊息給 Onsen 成員 ${this.a.name()} 了。`)
      doneApproval(this.a.stateDir, id)
    }
  }
}

/** Onsen's attachment kind (CONTRACT §4) of a Telegram record kind (onsen-client.ts inboundShape) */
export function attKind(k: string): string {
  return k === 'photo' ? 'photo' : k === 'document' ? 'document' : k === 'voice' ? 'voice' : k === 'video' ? 'video' : 'other'
}

export { TG_BOT_FILE_MAX }
