// outbound.ts: Onsen → Telegram (WO-196 part B, ticket item 3; CONTRACT §7d 「出」). Each BridgeItem of GET /v1/bridge/feed is drawn on the bot of
// its member, the way that agent's daemon draws it today:
//
//   message         the text in parts (access.json textChunkLimit ≤ 4096; a Rich Message, plain sendMessage on a format rejection), author_label as
//                   the first line, then each file as its own message (sendPhoto for a picture, else sendDocument; the file taken from Onsen with
//                   the bridge's credential, Onsen's own address only), reply_to on the first part (access.json replyToMode), silent when Onsen
//                   says so, when it is older than 15 min, and for an echo. An echo: the person's own message said in another client
//                   (origin_client is not telegram), drawn 「〔你在 Onsen 傳的〕」 + the text. Then POST /v1/messages/<id>/delivery
//                   {client:"telegram", state:"sent", client_msg_ids, at, error:null}. A transient refusal is tried again 10 s, 30 s and 2 min
//                   later (a 429: its retry_after), only the parts not yet out; then `failed` with the ids that did go. An unknown delivery is final.
//                   Timeouts keep the `timeout` prefix (Onsen: bridge_unknown).
//                   A report Onsen does not take is sent again every 10 s.
//   message_edit    the parts edited in place (rich, then plain); fewer parts: the extra ones deleted; more: the rest sent silently
//   reaction        the member's reaction on the person's message (one emoji: a bot's limit); the ✍ never lands on top of it
//   intake_ack      the group intake reaction, on the bot and Telegram message number chosen by Onsen
//   receipt         delivered: typing; in_session: ✍ (the daemon's SeenReactor) and typing; turn_end: nothing. Older than 15 min: dropped;
//                   typing only within 10 s. The pinned status's line 2 counts from these.
//   action          its summary and body, a button per option (oa:<key>), or a link button for a form, in the assignee's DM; then
//                   POST /v1/bridge/actions/<id>/delivery {client_user_id, client_msg_ids}; action_resolved: the buttons give way to the line
//                   「→ <option label>（<who>）」 (已取消 / 已過期)
//   observation     the pinned status message of that DM (onsen-visible.ts StatusPin: sent and pinned silently once, then edited at most every
//                   5 s); only the newest of a batch; one older than 15 min dropped
//   restart_line, thread, commands: stage-two.ts (DrawDeps.extra)
import { inChat } from '../outbound-log.ts'
import { RequestNotSentError } from '../service-http.ts'
import { SEND_NOW } from '../control-wait.ts'
import type { Agent } from './agent.ts'
import { retryable, errSaid, type OnsenClient } from './onsen.ts'
import { chatScope, type InboundRec, type Progress, type ReportRec, type RetryRec, type StateStore } from './state.ts'
import { editText, labelParts, MAX_CHUNK_LIMIT, sendTextParts, type Button } from './tg-format.ts'
import { errText, TgError, TgTimeout } from './tg.ts'

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void
export const OLD_MS = 15 * 60_000
export const RETRY_DELAYS_MS = [10_000, 30_000, 120_000]
const PHOTO_MIME = /^image\/(jpe?g|png|gif|webp)$/i
const PHOTO_EXT = /\.(jpe?g|png|gif|webp)$/i
const ONSEN_FILE_MAX = 25 * 1024 * 1024

export type DrawDeps = {
  onsen: OnsenClient
  state: StateStore
  log: Log
  agentOf: (member: string) => Agent | null
  useRich: boolean
  now?: () => number
  /** a member's display name (the outcome line's "by") */
  nameOf?: (member: string) => string
  /** stage two: the item types this file does not draw */
  extra?: (a: Agent, item: any) => Promise<boolean>
  /** a thread's topic in a chat, or the label its messages are drawn under when it has none (stage-two.ts threadOf) */
  threadOf?: (member: string, chat: string, thread: string) => { client_thread: string | null; label: string | null }
  /** the countdown's tick (1 s; tests may shorten it) */
  tickMs?: number
  /** the waits before the 2nd, 3rd, 4th try of a send (default RETRY_DELAYS_MS) */
  retryDelaysMs?: number[]
}

/** a client's name as the echo says it */
const clientName = (c: string): string => c === 'onsen' ? 'Onsen' : c

class RetryDownload extends Error {}

export class Drawer {
  private lanes = new Map<string, Promise<void>>()
  private retrying = new Set<RetryRec>()
  private reporting = new Set<ReportRec>()
  readonly stats = { items: 0, drawn: 0, failed: 0, retried: 0, reports: 0, reports_failed: 0, skipped: 0 }
  constructor(readonly d: DrawDeps) {}
  private now(): number { return (this.d.now ?? Date.now)() }
  private get st() { return this.d.state.data }

  /** Run after everything queued for the same Telegram chat, including other bots in the group. */
  lane(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.lanes.get(key) ?? Promise.resolve()
    const p = prev.then(fn).catch(e => this.d.log('error', `drawing in ${key}: ${errText(e)}`))
    this.lanes.set(key, p)
    void p.finally(() => { if (this.lanes.get(key) === p) this.lanes.delete(key) })
    return p
  }
  /** After the last round and feed batch, wait for dispatched retries too. */
  async drain(): Promise<void> { await Promise.all(this.lanes.values()) }
  /** one feed item, in its chat's order; resolves when its first try is over (sent, failed, or waiting for a retry) */
  enqueue(item: any): Promise<void> {
    this.stats.items++
    return this.lane(chatScope(String(item?.member), String(item?.chat)), () => inChat(item?.chat, () => this.draw(item)))
  }
  /** the items of one feed batch to draw: every observation but the newest of its member and chat goes */
  static coalesce(items: any[]): any[] {
    const last = new Map<string, number>()
    items.forEach((it, i) => { if (it?.type === 'observation') last.set(`${it.member}:${it.chat}`, i) })
    return items.filter((it, i) => it?.type !== 'observation' || last.get(`${it.member}:${it.chat}`) === i)
  }

  async draw(item: any): Promise<void> {
    const a = item?.member ? this.d.agentOf(String(item.member)) : null
    if (!a) { this.stats.skipped++; this.d.log('warn', `feed item ${item?.seq} (${item?.type}) is for ${item?.member}, which this bridge does not carry now: not drawn`); return }
    try {
      switch (item.type) {
        case 'message': return await this.drawMessage(a, item)
        case 'message_edit': return await this.drawEdit(a, item)
        case 'reaction': return await this.drawReaction(a, item)
        case 'intake_ack': return await this.drawIntakeAck(a, item)
        case 'receipt': return await this.drawReceipt(a, item)
        case 'action': return await this.drawAction(a, item)
        case 'action_resolved': return await this.drawResolved(a, item)
        case 'observation':
          if (this.now() - Date.parse(item.at) > OLD_MS) return
          a.observe(String(item.chat), item.status, item.at)
          return
        default:
          if (this.d.extra && await this.d.extra(a, item)) return
          this.stats.skipped++
          this.d.log('warn', `feed item ${item.seq}: type ${item.type} is not drawn by this version`)
      }
    } catch (e) { this.d.log('warn', `${a.member}: drawing feed item ${item.seq} (${item.type}) in chat ${item.chat} failed: ${errText(e)}`) }
  }

  private conf(a: Agent): { limit: number; mode: 'length' | 'newline'; replyMode: 'off' | 'first' | 'all' } {
    const acc = a.access()
    return {
      limit: Math.max(1, Math.min(acc?.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT)),
      mode: this.d.useRich ? 'newline' : (acc?.chunkMode ?? 'length'),
      replyMode: acc?.replyToMode ?? 'first',
    }
  }

  // ---- message -------------------------------------------------------------------------------------------------------------------
  async drawMessage(a: Agent, item: any, rec?: RetryRec): Promise<void> {
    const msg = item.message ?? {}, id = String(msg.id ?? '')
    if (!id) { this.d.log('warn', `${a.member}: feed item ${item.seq} is a message without an id: not drawn`); return }
    if (this.st.sent[id]) { this.d.log('info', `${a.member}: message ${id} was attempted already (ids ${[...this.st.sent[id]!.text, ...this.st.sent[id]!.files].join(', ')}): not again`); return }
    if (!rec && this.st.retries.some(r => String(r.item.message.id) === id)) return
    const chat = String(item.chat)
    const echo = !!item.origin_client && item.origin_client !== 'telegram'
    const isDm = /^\d+$/.test(chat)
    let label: string | null = echo ? (isDm ? `〔你在 ${clientName(item.origin_client)} 傳的〕` : `〔${this.d.nameOf?.(String(msg.from)) ?? msg.from} 在 ${clientName(item.origin_client)} 傳的〕`) : (item.author_label ?? null)
    const old = this.now() - Date.parse(item.at) > OLD_MS
    const silent = !!item.silent || echo || old
    const c = this.conf(a)
    const replyTo = c.replyMode !== 'off' && /^\d+$/.test(String(item.reply_to_client_msg_id ?? '')) ? Number(item.reply_to_client_msg_id) : null
    let threadId = /^\d+$/.test(String(item.client_thread ?? '')) ? Number(item.client_thread) : null
    // a message of a thread (item.thread, Onsen's thread id) with no topic given: the bridge's own topic for it, else the main chat under the
    // thread's name (CONTRACT §7d: a thread a client cannot draw stays in Onsen; its messages are drawn in the main chat with the thread's name)
    if (threadId == null && item.thread != null && this.d.threadOf) {
      const t = this.d.threadOf(a.member, chat, String(item.thread))
      if (t.client_thread && /^\d+$/.test(t.client_thread)) threadId = Number(t.client_thread)
      else if (t.label) label = label ? `${t.label} ${label}` : t.label
    }
    const text = String(msg.body?.text ?? '')
    if (text === '✅ 主對話已清除。它還查得到之前的對話。') a.afterClear(chat)
    const files: any[] = Array.isArray(msg.attachments) ? msg.attachments : []
    const parts = text || label || !files.length ? labelParts(label, text, c.limit, this.d.useRich, c.mode) : { rich: [], plain: [] }
    const progress: Progress = rec?.progress ?? { text: [], files: [] }
    let fileError: string | null = null
    try {
      if (progress.text.length < parts.plain.length) {
        await sendTextParts(a.tg, chat, parts, { useRich: this.d.useRich, silent, threadId, replyTo, replyAll: c.replyMode === 'all', sent: progress.text, startAt: progress.text.length })
      }
      for (let i = progress.files.length; i < files.length; i++) {
        const f = files[i]
        const got = f?.url ? await this.d.onsen.getFile(String(f.url), ONSEN_FILE_MAX) : { error: 'Onsen keeps no copy of it (url null)', retry: false }
        if ('error' in got) {
          if (got.retry) throw new RetryDownload(`file ${f?.name ?? i + 1}: ${got.error}`)
          fileError = `file ${f?.name ?? i + 1} not sent: ${got.error}`
          this.d.log('warn', `${a.member}: message ${id}: ${fileError}`)
          progress.files.push(-1)
          continue
        }
        const name = String(f.name || `file-${i + 1}`)
        const photo = PHOTO_MIME.test(String(f.mime ?? got.mime ?? '')) || (!f.mime && PHOTO_EXT.test(name))
        const r = await a.tg.upload(photo ? 'sendPhoto' : 'sendDocument', {
          chat_id: chat, ...(replyTo != null && (c.replyMode === 'all' || (progress.text.length === 0 && i === 0)) ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
          ...(silent ? { disable_notification: true } : {}), ...(threadId != null ? { message_thread_id: threadId } : {}),
        }, got.bytes, name, f.mime ?? got.mime)
        progress.files.push(Number(r.message_id))
      }
    } catch (e) {
      return this.sendFailed(a, item, progress, rec, e, label, progress.text.length === parts.plain.length)
    }
    // done: every part went (a file Onsen could not give us is the one exception: reported failed with the rest)
    const fileIds = progress.files.filter(n => n > 0)
    const answer = !echo && msg.type !== 'system' && (msg.from === a.member || msg.from === 'agent:' + a.member)
    this.st.sent[id] = { member: a.member, chat, text: progress.text, files: fileIds, label, at: this.now(),
      ...(answer ? { answerAt: Date.parse(msg.sent_at ?? item.at) } : {}),
      ...(answer && item.reply_to_client_msg_id != null ? { replyTo: String(item.reply_to_client_msg_id) } : {}) }
    if (rec) this.st.retries = this.st.retries.filter(r => r !== rec)
    this.d.state.dirty()
    this.stats.drawn++; a.stats.drawn++
    if (!echo) a.pending.out(chat, msg.type === 'system' ? 'system' : String(msg.from ?? a.member), this.now())
    a.redrawPin(chat)
    const ids = [...progress.text, ...fileIds].map(String)
    await this.report(id, fileError ? { client: 'telegram', state: 'failed', client_msg_ids: ids, at: new Date(this.now()).toISOString(), error: fileError }
      : { client: 'telegram', state: 'sent', client_msg_ids: ids, at: new Date(this.now()).toISOString(), error: null })
  }

  private async sendFailed(a: Agent, item: any, progress: Progress, rec: RetryRec | undefined, e: unknown,
    label: string | null, textComplete: boolean): Promise<void> {
    const id = String(item.message.id)
    // A generic network error can also occur after Telegram took the write.
    const unsent = e instanceof RetryDownload || e instanceof RequestNotSentError
    const unknown = !unsent && !(e instanceof TgError)
    const why = (e instanceof TgTimeout ? 'timeout: ' : unknown ? 'delivery unknown: ' : '') + errText(e)
    const attempt = (rec?.attempt ?? 0) + 1
    const retry = unsent || (e instanceof TgError && (e.code === 429 || e.code >= 500))
    const r429 = e instanceof TgError && e.code === 429 ? Math.max(1, e.retryAfter ?? 5) * 1000 : null
    const delays = this.d.retryDelaysMs ?? RETRY_DELAYS_MS
    if (!retry || attempt > delays.length) {
      if (rec) this.st.retries = this.st.retries.filter(r => r !== rec)
      if (unknown) {
        // report() commits this marker, the known IDs and the pending
        // failure in one snapshot before it contacts Onsen.
        this.st.sent[id] = { member: a.member, chat: String(item.chat), text: progress.text, files: progress.files.filter(n => n > 0),
          label, at: this.now(), uncertain: true, textComplete }
      } else this.d.state.dirty()
      this.stats.failed++; a.stats.draw_failed++
      this.d.log('warn', `${a.member}: message ${id} to chat ${item.chat} failed after ${attempt} tr${attempt > 1 ? 'ies' : 'y'} (${why}); ${progress.text.length + progress.files.filter(n => n > 0).length} part(s) went: reported failed`)
      const ids = [...progress.text, ...progress.files.filter(n => n > 0)].map(String)
      await this.report(id, { client: 'telegram', state: 'failed', client_msg_ids: ids, at: new Date(this.now()).toISOString(), error: why })
      return
    }
    const delay = r429 ?? delays[attempt - 1]!
    const next: RetryRec = { item, attempt, due: this.now() + delay, progress, lastError: why }
    if (rec) this.st.retries = this.st.retries.filter(r => r !== rec)
    this.st.retries.push(next)
    this.d.state.dirty()
    this.stats.retried++
    this.d.log('warn', `${a.member}: message ${id} to chat ${item.chat}: ${why}; tried again in ${Math.round(delay / 1000)} s (try ${attempt + 1})`)
  }

  /** POST /api/onsen/v1/messages/<id>/delivery; one Onsen does not take now is kept and sent again */
  private async report(messageId: string, body: Record<string, unknown>, pending?: ReportRec): Promise<boolean> {
    const uncertain = this.st.sent[messageId]?.uncertain
    if (uncertain && !pending) {
      pending = { message_id: messageId, body, tries: 0, due: this.now() }
      this.st.reports.push(pending)
      this.d.state.flush()
    }
    // Keep the entry in every snapshot until the response arrives, including
    // during a retry. Only the live process needs the concurrency guard.
    if (pending) this.reporting.add(pending)
    let ok = false, keep = false, said = ''
    try {
      const r = await this.d.onsen.req('POST', `/messages/${encodeURIComponent(messageId)}/delivery`, body)
      ok = r.status >= 200 && r.status < 300
      keep = !ok && retryable(r)
      said = `HTTP ${r.status || 'no credential'} ${errSaid(r)}`
    } catch (e) { keep = true; said = errText(e) }
    if (pending) {
      this.reporting.delete(pending)
      this.st.reports = this.st.reports.filter(x => x !== pending)
    }
    if (ok) this.stats.reports++
    else if (keep) {
      const tries = pending?.tries ?? 0
      if (tries === 0) this.d.log('warn', `delivery report of message ${messageId} (${body.state}) not taken (${said}); sent again every 10 s`)
      this.st.reports = this.st.reports.filter(x => x.message_id !== messageId || x.body.state !== body.state)
      this.st.reports.push({ message_id: messageId, body, tries: tries + 1, due: this.now() + 10_000 })
      if (this.st.reports.length > 2000) this.st.reports.splice(0, this.st.reports.length - 2000)
    } else {
      this.stats.reports_failed++
      this.d.log('warn', `delivery report of message ${messageId} (${body.state}) refused: ${said}; dropped`)
    }
    if (uncertain) this.d.state.flush()
    else if (pending || !ok) this.d.state.dirty()
    return ok
  }

  /** every second: the retries and reports that are due */
  async tick(): Promise<void> {
    const t = this.now()
    for (const r of [...this.st.retries]) {
      if (r.due > t || this.retrying.has(r)) continue
      const a = this.d.agentOf(String(r.item.member))
      if (!a) { this.st.retries = this.st.retries.filter(x => x !== r); this.d.state.dirty(); continue }
      this.retrying.add(r)
      void this.lane(chatScope(a.member, String(r.item.chat)), () => inChat(r.item.chat, () => this.drawMessage(a, r.item, r)))
        .finally(() => this.retrying.delete(r))
    }
    for (const x of [...this.st.reports]) {
      // A feed lane may have settled x while we awaited an earlier report.
      if (x.due > t || this.reporting.has(x) || !this.st.reports.includes(x)) continue
      await inChat(this.st.sent[x.message_id]?.chat, () => this.report(x.message_id, x.body, x))
    }
  }

  // ---- the other types -------------------------------------------------------------------------------------------------------------
  async drawEdit(a: Agent, item: any): Promise<void> {
    const chat = String(item.chat), rec = this.st.sent[String(item.message_id)]
    // An unconfirmed file doesn't invalidate the confirmed text. Never infer
    // missing IDs from the feed or create more parts for an uncertain send.
    if (rec?.uncertain && (!rec.textComplete || !rec.text.length || rec.member !== a.member || rec.chat !== chat)) return
    const ids: number[] = rec?.text?.length ? rec.text : (Array.isArray(item.client_msg_ids) ? item.client_msg_ids : []).map(Number).filter((n: number) => n > 0)
    if (!ids.length) { this.d.log('warn', `${a.member}: an edit of message ${item.message_id}: no Telegram message of it is known; not drawn`); return }
    const c = this.conf(a)
    const parts = labelParts(rec?.label ?? null, String(item.text ?? ''), c.limit, this.d.useRich, c.mode)
    const n = Math.min(ids.length, parts.plain.length)
    for (let i = 0; i < n; i++) await editText(a.tg, chat, ids[i]!, { rich: parts.rich[i]!, plain: parts.plain[i]! }, this.d.useRich)
    if (rec?.uncertain) return
    const kept = ids.slice(0, n)
    for (const extra of ids.slice(n)) { try { await a.tg.call('deleteMessage', { chat_id: chat, message_id: extra }) } catch (e) { this.d.log('warn', `${a.member}: deleting part ${extra} of an edited message: ${errText(e)}`) } }
    if (parts.plain.length > n) {
      const more = await sendTextParts(a.tg, chat, { rich: parts.rich.slice(n), plain: parts.plain.slice(n) }, { useRich: this.d.useRich, silent: true, replyTo: ids[0] })
      kept.push(...more)
    }
    if (rec) { rec.text = kept; this.d.state.dirty() }
  }

  async drawReaction(a: Agent, item: any): Promise<void> {
    const chat = String(item.chat), id = String(item.client_msg_id ?? '')
    if (!/^\d+$/.test(id)) return
    a.seen.agentReacted(chat, id)
    await a.seen.settle(chat, id)
    const emojis: string[] = Array.isArray(item.emojis) ? item.emojis.map(String) : []
    const last = emojis[emojis.length - 1]
    await a.tg.call('setMessageReaction', { chat_id: chat, message_id: Number(id), reaction: last ? [{ type: 'emoji', emoji: last }] : [] })
  }

  private async drawIntakeAck(a: Agent, item: any): Promise<void> {
    const chat = String(item.chat), id = String(item.client_msg_id ?? ''), now = this.now()
    if (!/^-[1-9]\d*$/.test(chat) || !/^[1-9]\d*$/.test(id) || item.message_id == null || !(now - Date.parse(item.at) <= OLD_MS)) return
    const emoji = a.access()?.ackReaction ?? '👀'
    if (!emoji || a.seen.alreadySeen(chat, id) || !this.d.state.settleIntake(a.member, chat, id, item.message_id, now)) return
    const p = a.tg.call('setMessageReaction', { chat_id: chat, message_id: Number(id), reaction: [{ type: 'emoji', emoji }] })
    a.seen.ack(chat, id, p)
    await p
  }

  async drawReceipt(a: Agent, item: any): Promise<void> {
    const age = this.now() - Date.parse(item.at)
    const chat = String(item.chat), id = String(item.client_msg_id ?? '')
    // Onsen supplies this recipient's Telegram alias only if its bot received the group message.
    if (!(age <= OLD_MS) || !id || (chat.startsWith('-') && !/^[1-9]\d*$/.test(id))) return
    if (['delivered', 'in_session', 'seen', 'turn_end'].includes(item.state)) {
      const person = this.d.state.rememberInbound(`${a.member}:${chat}:${id}`, this.now())
      this.noteMessage(person, item)
      if (item.state === 'in_session' || item.state === 'seen') person.takenAt ??= Date.parse(item.at)
      if (item.state === 'turn_end' && (!item.outcome || item.outcome === 'done')) person.answered = true
    }
    const fresh = age <= 10_000
    const typing = () => a.tg.call('sendChatAction', { chat_id: chat, action: 'typing' }).catch(() => {})
    await this.retryUnblock(a, chat)
    if (item.state === 'delivered') {
      a.pending.fact({ chat, client_msg_id: id, state: 'delivered', at: item.at } as any)
      if (fresh) await typing()
    } else if (item.state === 'in_session') {
      await this.unblock(a, chat, id)
      a.pending.fact({ chat, client_msg_id: id, state: 'seen', at: item.at } as any)
      a.seen.seen(chat, id, 'main')
      if (chat.startsWith('-') && a.seen.alreadySeen(chat, id)) this.d.state.settleIntake(a.member, chat, id, item.message_id, this.now())
      if (fresh) await typing()
    } else if (item.state === 'blocked') {
      await this.block(a, chat, id, item)
    } else if (item.state === 'turn_end') {
      await this.unblock(a, chat, id)
    } else if (item.state != null && item.state !== 'seen') {
      this.d.log('info', `${a.member}: receipt state ${String(item.state).slice(0, 20)} on tg:${id} in chat ${chat} is not drawn by this version`)
    }
    a.redrawPin(chat)
  }

  // A receipt's at dates the state change. Only the original message (including
  // the Telegram update saved by the poller) can establish the age of a warning.
  private noteMessage(person: InboundRec, item: any): void {
    const msg = item.message
    const mid = item.message_id ?? msg?.id
    if (mid != null) person.messageId ??= String(mid)
    const sent = Date.parse(item.message_sent_at ?? item.message_at ?? item.sent_at ?? msg?.sent_at ?? msg?.at ?? msg?.created_at)
    if (Number.isFinite(sent)) person.sentAt = Math.min(sent, person.sentAt ?? sent)
    const handling = item.handling ?? msg?.handling
    if (handling?.state === 'completed' || handling?.response_message_ids?.length ||
        item.response_message_ids?.length || msg?.response_message_ids?.length) person.answered = true
  }

  // Legacy warnings have only the Telegram alias. The history detail route
  // accepts either that alias or the Onsen message number, scoped to this bot.
  private async lookupMessage(member: string, chat: string, id: string, person: InboundRec): Promise<void> {
    person.checked = true
    const mid = person.messageId
    const ref = mid && /^\d+$/.test(mid) ? mid : 'tg:' + encodeURIComponent(id)
    const query = new URLSearchParams({ agent: member, chat })
    try {
      const r = await this.d.onsen.req('GET', `/messages/${ref}?${query}`, undefined, { root: true, timeoutMs: 2000 })
      const data = r.json?.data ?? r.json
      const msg = data?.message ?? data
      if (r.status !== 200 || !msg || msg.deleted || (msg.direction && msg.direction !== 'in') ||
          (msg.agent && msg.agent !== member) || (msg.chat != null && String(msg.chat) !== chat) ||
          (msg.client_msg_id != null && String(msg.client_msg_id) !== id) || (mid && msg.id != null && String(msg.id) !== mid)) return
      this.noteMessage(person, { message: msg })
      this.d.state.dirty()
    } catch { /* No verified message time, no warning. */ }
  }

  // Unknown prevents a new warning but cannot prove that an existing, recent one should be deleted.
  private async needsWarning(a: Agent, chat: string, id: string, item?: any): Promise<boolean | null> {
    const person = this.d.state.rememberInbound(`${a.member}:${chat}:${id}`, this.now())
    if (item) this.noteMessage(person, item)
    if (person.answered) return false
    if (person.sentAt == null && !person.checked) await this.lookupMessage(a.member, chat, id, person)
    if (person.answered) return false
    if (person.sentAt != null && this.now() - person.sentAt > OLD_MS) return false

    // Even a refused first attempt gets in_session/seen. Require a reply too.
    // An explicit reply belongs only to its target. For unquoted answers use
    // Onsen order, falling back to message times for non-numeric ids.
    for (const [mid, sent] of Object.entries(this.st.sent)) {
      if (sent.answerAt == null || sent.member !== a.member || sent.chat !== chat) continue
      if (sent.replyTo != null) {
        if (sent.replyTo !== id) continue
      } else {
        if (person.takenAt == null) continue
        const later = person.messageId && /^\d+$/.test(person.messageId) && /^\d+$/.test(mid)
          ? BigInt(mid) > BigInt(person.messageId) : sent.answerAt > person.takenAt
        if (!later) continue
      }
      person.answered = true
      return false
    }
    return person.sentAt != null && person.sentAt <= this.now() ? true : null
  }

  /** Once this bot owns its endpoint, serialize upgrade cleanup with feed draws and deletion retries. */
  async cleanupBlocked(a: Agent): Promise<void> {
    for (const [key, rec] of Object.entries(this.st.blocked)) {
      if (rec.member !== a.member) continue
      const id = key.slice(`${a.member}:${rec.chat}:`.length)
      await this.lane(chatScope(a.member, rec.chat), async () => {
        if (this.st.blocked[key] !== rec) return
        // A warning older than the window necessarily has an even older original.
        if (rec.gone || this.now() - rec.at > OLD_MS || await this.needsWarning(a, rec.chat, id) === false)
          await this.unblock(a, rec.chat, id)
      })
    }
  }

  /** WO-199 (Chiron 07:10Z; Joey TG chiron:2865 ⚠️, which Telegram refuses as a reaction): a person's message blocked by a usage limit gets one
   *  silent line under it, quoting it — 「⚠️ 送進去了，被額度上限拒絕，還沒被讀；它一重開或一能用就再送」 (and the reset, when Onsen knows it); its reaction is not touched. Once
   *  the message is taken in again (in_session) or its turn ends, that line is deleted. One line per message: a second blocked keeps it. */
  async block(a: Agent, chat: string, id: string, item: any): Promise<void> {
    const key = `${a.member}:${chat}:${id}`
    if (!this.st.blocked) this.st.blocked = {}
    const had = this.st.blocked[key]
    const needed = await this.needsWarning(a, chat, id, item)
    if (!needed) {
      if (had && needed === false) await this.unblock(a, chat, id)
      return
    }
    if (had && !had.gone) return
    if (had?.gone) { had.gone = false; this.d.state.dirty(); return }       // blocked again before its old line went: keep that line
    // Joey TG 9392 (12-12): nothing he types is held for a limit; this line says what happened to the message: it went in, the limit refused it,
    // it is unread, and it is sent again when the agent restarts or can answer
    const why = item.blocked_by === 'usage_limit' ? '送進去了，被額度上限拒絕，還沒被讀；它一重開或一能用就再送' : '被擋下，阻礙解除後自動重送'
    const until = item.retry_after ? Date.parse(String(item.retry_after)) : NaN
    const d = new Date(until + 8 * 3_600_000), p2 = (n: number) => String(n).padStart(2, '0')
    const reset = Number.isFinite(until) ? `（重置 ${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}）` : ''
    try {
      const m = await a.tg.call('sendMessage', { chat_id: chat, text: `⚠️ ${why}${reset}`, disable_notification: true,
        ...(/^\d+$/.test(id) ? { reply_parameters: { message_id: Number(id), allow_sending_without_reply: true } } : {}) })
      this.st.blocked[key] = { member: a.member, chat, msg: Number(m.message_id), at: this.now() }
      this.d.state.dirty()
    } catch (e) { this.d.log('warn', `${a.member}: the ⚠️ line under tg:${id} in chat ${chat} was not sent: ${errText(e)}`) }
  }
  /** the line goes once Telegram deleted it (or says it is already gone); a delete that failed is kept and tried again on the next receipt
   *  in that chat, at most 5 times */
  async unblock(a: Agent, chat: string, id: string): Promise<void> {
    const key = `${a.member}:${chat}:${id}`, rec = this.st.blocked?.[key]
    if (!rec) return
    rec.gone = true
    await this.dropLine(a, key, rec)
  }
  private async dropLine(a: Agent, key: string, rec: { chat: string; msg: number; gone?: boolean; tries?: number }): Promise<void> {
    try {
      await a.tg.call('deleteMessage', { chat_id: rec.chat, message_id: rec.msg })
      delete this.st.blocked![key]
    } catch (e) {
      const why = errText(e)
      rec.tries = (rec.tries ?? 0) + 1
      if (/message to delete not found|message can't be deleted/i.test(why) || rec.tries >= 5) {
        delete this.st.blocked![key]
        this.d.log('warn', `${a.member}: the ⚠️ line ${rec.msg} in chat ${rec.chat} not deleted (${why}); given up after ${rec.tries} tries`)
      } else this.d.log('warn', `${a.member}: the ⚠️ line ${rec.msg} in chat ${rec.chat} not deleted yet (${why}); tried again on the next receipt`)
    }
    this.d.state.dirty()
  }
  private async retryUnblock(a: Agent, chat: string): Promise<void> {
    for (const [key, rec] of Object.entries(this.st.blocked ?? {}))
      if (rec.gone && rec.member === a.member && rec.chat === chat) await this.dropLine(a, key, rec)
  }

  async drawAction(a: Agent, item: any): Promise<void> {
    const act = item.action ?? {}, chat = String(item.chat), aid = String(act.id ?? '')
    if (!aid) return
    const key = `${aid}:${chat}`
    if (this.st.actions[key]) return                                           // drawn already (a restart inside the batch)
    // the person it is drawn for: assignee_client_user_id (Onsen 0.35.1), else the first of assignee_client_user_ids (0.35.0), else the DM's chat
    const who = String(item.assignee_client_user_id ?? (Array.isArray(item.assignee_client_user_ids) ? item.assignee_client_user_ids[0] : null) ?? chat)
    // a connector's menu (source menu: /model and the like) is the one message: its body and the buttons; anything else: the summary above the body
    const bodyText = String(act.body?.text ?? '').trim()
    if (act.source === 'menu' && bodyText === '✅ 主對話已清除。它還查得到之前的對話。') a.afterClear(chat)
    const text = (act.source === 'menu' && bodyText ? bodyText : [String(act.summary ?? '').trim(), bodyText].filter(Boolean).join('\n\n')) || '（要你決定的事）'
    // an open Action that ends in less than 60 s: each button shows the seconds left, counted down once a second (the 1.58.19 /clear countdown)
    const exp = act.expires_at ? Date.parse(String(act.expires_at)) : NaN
    const left0 = Number.isFinite(exp) ? Math.ceil((exp - this.now()) / 1000) : null
    const counting = left0 != null && left0 > 0 && left0 < 60 && act.kind !== 'form'
    let rows: Array<Array<{ text: string; callback_data: string }>> = []
    let keyboard: Button[][] | undefined
    if (act.state === 'open' || act.state == null) {
      if (act.kind === 'form' && act.form?.url) keyboard = [[{ text: '打開表單', url: String(act.form.url) }]]
      else if (Array.isArray(act.options) && act.options.length) {
        const btns = act.options.map((o: any) => {
          const k = (++this.st.keySeq).toString(36)
          this.st.keys[k] = { member: a.member, action: aid, option: String(o.id), label: String(o.label ?? o.id), at: this.now(), ...(o.id === SEND_NOW ? { recipient: who } : {}) }
          return { text: String(o.label ?? o.id).slice(0, 60), callback_data: `oa:${k}` }
        })
        const short = btns.length <= 3 && btns.every((b: Button) => [...b.text].length <= 12)
        rows = short ? [btns] : btns.map((b: Button) => [b])
        keyboard = counting ? withLeft(rows, left0!) : rows
      }
    }
    const c = this.conf(a)
    const parts = labelParts(null, text, c.limit, this.d.useRich, c.mode)
    const ids = await sendTextParts(a.tg, chat, parts, { useRich: this.d.useRich, keyboard, silent: this.now() - Date.parse(item.at) > OLD_MS })
    this.st.actions[key] = { member: a.member, chat, msgs: ids, text, at: this.now() }
    this.d.state.dirty()
    if (counting && rows.length && ids.length) {
      const last = ids[ids.length - 1]!, tick = this.d.tickMs ?? 1000
      for (let n = left0! - 1; n >= 0; n--) {
        const t = setTimeout(() => {
          if (this.st.actions[key]?.done) return                               // answered or ended meanwhile: action_resolved draws it
          void a.tg.call('editMessageReplyMarkup', { chat_id: chat, message_id: last, reply_markup: { inline_keyboard: n > 0 ? withLeft(rows, n) : [] } })
            .catch(e => this.d.log('warn', `${a.member}: Action ${aid} countdown (${n}) in chat ${chat}: ${errText(e)}`))
        }, (left0! - n) * tick)
        ;(t as any).unref?.()
      }
    }
    // CONTRACT §7d: which messages it became, so action_resolved can name them (after a restart too)
    try {
      const r = await this.d.onsen.req('POST', `/bridge/actions/${encodeURIComponent(aid)}/delivery`, { client_user_id: who, client_msg_ids: ids.map(String) })
      if (r.status < 200 || r.status >= 300) this.d.log('warn', `${a.member}: POST /bridge/actions/${aid}/delivery: HTTP ${r.status} ${errSaid(r)}`)
    } catch (e) { this.d.log('warn', `${a.member}: POST /bridge/actions/${aid}/delivery: ${errText(e)}`) }
  }

  async drawResolved(a: Agent, item: any): Promise<void> {
    const aid = String(item.action_id ?? ''), chat = String(item.chat)
    const rec = this.st.actions[`${aid}:${chat}`]
    const ids: number[] = (Array.isArray(item.client_msg_ids) && item.client_msg_ids.length ? item.client_msg_ids : rec?.msgs ?? []).map(Number).filter((n: number) => n > 0)
    const last = ids[ids.length - 1]
    if (last == null) return
    const line = resolvedLine(item, m => this.d.nameOf?.(m) ?? m)
    if (rec) {
      rec.done = true; this.d.state.dirty()                                    // first: a countdown edit still to come leaves it alone
      const c = this.conf(a)
      const parts = labelParts(null, `${rec.text}\n\n${line}`, c.limit, this.d.useRich, c.mode)
      const i = parts.plain.length - 1
      await editText(a.tg, chat, last, { rich: parts.rich[i]!, plain: parts.plain[i]! }, this.d.useRich, null)
    } else {
      // drawn before a restart that lost its text: the buttons go, the outcome follows as a silent reply to it
      await a.tg.call('editMessageReplyMarkup', { chat_id: chat, message_id: last, reply_markup: { inline_keyboard: [] } }).catch(() => {})
      await a.tg.call('sendMessage', { chat_id: chat, text: line, disable_notification: true, reply_parameters: { message_id: last, allow_sending_without_reply: true } })
    }
  }
}

/** the buttons with the seconds left after each label: 「✅ Allow（5）」 */
export function withLeft(rows: Array<Array<{ text: string; callback_data: string }>>, n: number): Button[][] {
  return rows.map(r => r.map(b => ({ ...b, text: `${b.text}（${n}）` })))
}

/** the line under an Action that ended: the option chosen and who chose it; cancelled / expired with the Action's note when it has one (what
 *  happens instead, e.g. 「沒按：新的一段看得到之前的對話」), else as such (outcome is the Action's state) */
export function resolvedLine(item: any, nameOf: (m: string) => string): string {
  const by = item.by ? nameOf(String(item.by)) : ''
  const o = String(item.outcome ?? '')
  const note = String(item.note ?? item.action?.note ?? '').replace(/\s+/g, ' ').trim()
  if ((o === 'cancelled' || o === 'expired') && note) return `→ ${note}`
  const what = o === 'cancelled' ? '已取消' : o === 'expired' ? '已過期' : String(item.option_label ?? item.option_id ?? (o && o !== 'resolved' ? o : '已回答'))
  return `→ ${what}${by && o !== 'expired' ? `（${by}）` : ''}`
}
