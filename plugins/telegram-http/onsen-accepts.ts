import { withoutModelRefusal, type Observation } from './screen-status.ts'
import { switchOn } from './fleet-config.ts'

// verdict: accepted since Onsen 0.44.1, listed from 0.44.5; its own switch (ONSEN_VERDICT) had been default off like the others
const previousFeatures = ['verdict', 'work', 'rows.detail', 'rows.job', 'rows.shell', 'capabilities', 'queue.priority'] as const
const names = [...previousFeatures, 'work.context', 'blockers.model_refused', 'handoff_wakes', 'background.reasons'] as const
type Feature = typeof names[number]

/** A blank machine setting follows the server. Keep the existing member lists as explicit overrides. */
export function featureOn(accepted: boolean, setting: string | undefined, agent: string): boolean {
  const v = setting?.trim()
  if (!v) return accepted
  if (/^(?:1|true|on)$/i.test(v)) return true
  if (/^(?:0|false|off)$/i.test(v)) return false
  return switchOn(v, agent)
}

export class ObservationAccepts {
  private accepted = new Set<Feature>()
  has(feature: Feature): boolean { return this.accepted.has(feature) }
  allows(feature: Feature, setting: string | undefined, agent: string): boolean {
    return featureOn(this.has(feature), setting, agent)
  }
  forWire(o: Observation, hadMainRegistration = true): Observation {
    // 1.59.46 sent exactly these two queue fields. Keep richer queue data in the
    // local watch record; a server advertising watch extensions understands it.
    if (!this.has('blockers.model_refused') && o.sessions?.some(s => s.blockers.some(b => b.reason === 'model_refused'))) {
      o = { ...o, sessions: o.sessions.map(withoutModelRefusal) }
    }
    if (!this.has('background.reasons') && (o.background?.agents_reason || o.background?.screen_reason)) {
      const { agents_reason, screen_reason, ...counts } = o.background
      o = { ...o, background: counts }
    }
    if (!this.has('handoff_wakes') && o.sessions?.some(s => s.handoff_wakes))
      o = { ...o, sessions: o.sessions.map(({ handoff_wakes, ...s }) => s) }
    if (!this.has('work.context')) {
      if (o.work) {
        const { context_limit, context_pct, context_at, compactions, session_start_by, ...work } = o.work
        // Before work.context only the lanes journal supplied a SessionStart.
        if (!hadMainRegistration) { work.session_start = null; work.session_started_at = null }
        o = { ...o, work }
      }
      if (o.sessions?.some(s => s.work)) o = { ...o, sessions: o.sessions.map(({ work, ...s }) => s) }
    }
    if (!previousFeatures.some(f => this.has(f))) return { ...o, queue: { pending: o.queue.pending, unread_by_member: o.queue.unread_by_member } }
    if (!this.has('queue.priority') && ('from_owner' in o.queue || 'from_supervisor' in o.queue)) {
      const { from_owner, from_supervisor, ...queue } = o.queue
      return { ...o, queue }
    }
    return o
  }
  replace(list: unknown): boolean {
    const next = new Set(names.filter(f => Array.isArray(list) && list.includes(f)))
    if (next.size === this.accepted.size && [...next].every(f => this.accepted.has(f))) return false
    this.accepted = next
    return true
  }
}
