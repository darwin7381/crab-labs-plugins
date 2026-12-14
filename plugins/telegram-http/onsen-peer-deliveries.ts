// The Telegram and agent-inbox daemons share the agent's lanes directory. Keep
// only Onsen inbox ids here. Mail and call numbers come from different sequences.
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { ItemRef } from './onsen-items.ts'
import type { PeerGuard } from './onsen-inbox.ts'

export class PeerDeliveries {
  private db?: Database
  private file: string
  private failed = false
  private pending = new Map<string, string>()
  // The stream can run ahead of the model. Match only an actual daemon
  // notification when TurnWatch sees a prompt or an absorbed queued_command.
  streamed(meta?: Record<string, string>) {
    if (!meta?.onsen_peer_id || !meta.user) return
    this.pending.set(meta.onsen_peer_id, meta.user + '/' + meta.ts)
    if (this.pending.size > 1000) this.pending.delete(this.pending.keys().next().value!)
  }
  awaitingIntake() { return this.pending.size > 0 }
  taken = (meta: Record<string, string>, at: number) => {
    const id = meta.onsen_peer_id
    if (!id || this.pending.get(id) !== meta.user + '/' + meta.ts) return
    this.pending.delete(id)
    this.record('main', meta.user, id, at)
  }

  // Delivery and tool execution can live in different daemons. Leave a signal
  // beside the database when possible, even if SQLite itself cannot be opened.
  warning = () => this.failed || existsSync(this.file + '.warning')
    ? '\n⚠ Onsen could not save peer deliveries. The seen history may be incomplete. Use an explicit message id.' : ''
  constructor(private agent: string, dir: string, private warn: (message: string) => void) {
    this.file = join(dir, 'peer-deliveries.sqlite')
  }
  private open() {
    if (this.db) return this.db
    const db = new Database(this.file, { create: true })
    db.exec(`PRAGMA busy_timeout=1000;
      -- Leave the old stream-only cache untouched for rollback. Those IDs
      -- have no proof of binding and cannot safely be used as guards.
      CREATE TABLE IF NOT EXISTS bound (
        agent TEXT, session TEXT, peer TEXT, id INTEGER, bound_at INTEGER NOT NULL, PRIMARY KEY(agent,session,peer,id)
      ) WITHOUT ROWID`)
    return this.db = db
  }

  // Only call at the handoff into a session. Pull metadata is stamped by
  // Onsen. In take mode a delivery (including a batch) has its own Item refs.
  delivered = (session: string, meta?: Record<string, string>, refs?: ItemRef[], at = Date.now()) => {
    if (meta?.onsen_peer_id) this.record(session, meta.user, meta.onsen_peer_id, at)
    for (const ref of refs ?? []) {
      if (ref.kind === 'call' || ref.kind === 'mail' || (ref.kind === 'message' && ref.from_kind === 'agent'))
        this.record(session, ref.from, 'cm' + ref.onsen_item_id, at)
    }
  }
  record(session: string, peer: string, id?: string, at = Date.now()) {
    if (!peer || !id || !/^cm[1-9]\d{0,18}$/.test(id)) return
    try {
      if (!this.db) mkdirSync(dirname(this.file), { recursive: true })
      const db = this.open(), key = [this.agent, session, peer.toLowerCase()]
      db.transaction(() => {
        db.query('INSERT OR IGNORE INTO bound VALUES (?,?,?,?,?)').run(...key, id.slice(2), at)
        db.query(`DELETE FROM bound WHERE agent=? AND session=? AND peer=? AND id <
          (SELECT id FROM bound WHERE agent=? AND session=? AND peer=? ORDER BY id DESC LIMIT 1 OFFSET 99)`).run(...key, ...key)
      })()
      this.failed = false
      if (existsSync(this.file + '.warning')) try { unlinkSync(this.file + '.warning') } catch {}
    } catch (e) {
      this.failed = true
      try { writeFileSync(this.file + '.warning', '') } catch {}
      this.warn('onsen: recording peer delivery failed: ' + e)
    }
  }

  options(session: string, peer: string, guard?: PeerGuard, before = Number.MAX_SAFE_INTEGER) {
    if (guard == null) return {}
    let ids: string[] = []
    try {
      if (this.db || existsSync(this.file)) {
        const lane = session === this.agent + '.main' ? 'main' : session
        ids = this.open().query<{ id: string }, [string, string, string, number]>(
          "SELECT 'cm'||id AS id FROM bound WHERE agent=? AND session=? AND peer=? AND bound_at<? ORDER BY bound.id DESC LIMIT 100"
        ).all(this.agent, lane, peer.trim().toLowerCase(), before).map(r => r.id)
      }
    } catch (e) { this.warn('onsen: reading peer deliveries failed: ' + e) }
    if (guard === 'seen' && !ids.length)
      return { error: `I cannot tell what you have seen from ${peer}. Pass the message id you are answering (e.g. cm<id>).` }
    return { if_no_newer_from: guard === 'seen' ? ids[0]! : guard,
      ...(ids.length ? { seen_ids: ids } : {}) }
  }
}
