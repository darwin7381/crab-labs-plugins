// The inbox can admit a result while its paired TG process (the sole result-ledger writer) is down.
// Each handoff is an immutable input to that ledger. Only the ledger schedules or retries delivery.
import { mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeJsonAtomic } from './atomic-json.ts'
import type { SendFacts } from './onsen-inbox.ts'

export const peerResultKey = (item: string, claim: string) => `call:item:${item}:${claim}:result`
export type PeerResult = {
  to: string; ref: string; at: string; dedupe: string
  payload: Record<string, unknown>; facts: SendFacts
  // Saved before /send. Once Core may have received it, even a later turn must retry exactly this write.
  decision?: { call?: string; reply_to: string; idem: string }
}
export class PeerResultHandoff {
  constructor(readonly dir: string) {}
  put(result: PeerResult): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeJsonAtomic(join(this.dir, randomUUID() + '.json'), result)
  }
  import(accept: (key: string, result: PeerResult) => void): void {
    let names: string[]
    try { names = readdirSync(this.dir) }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
    for (const name of names) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
      const path = join(this.dir, name)
      accept('peer:' + name, JSON.parse(readFileSync(path, 'utf8')))
      unlinkSync(path)
    }
  }
}
