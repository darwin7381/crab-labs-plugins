/**
 * liveness.ts — the ONE consumption/liveness predicate, side-effect-free.
 *
 * "When did this agent last produce a GENUINE assistant turn?" — anchored on
 * assistant records (enqueue writes user/queue-operation records: that is the
 * delivery, not consumption of it), discriminated by the first-class
 * `isApiErrorMessage` boolean (NEVER stop_reason: error records carry
 * stop_sequence, which genuine turns also use; never message text: rewording-
 * fragile and quota-only). Tail-reads 64KB — live transcripts reach 23MB+.
 *
 * Extracted from server.ts 2026-08-23 so supervisor / wrapper / watchdogs can
 * share ONE predicate instead of drifting copies (Chiron Task #11: the 7h
 * channel-bot blackout was invisible to every detector because the in-daemon
 * caller is DELIVERY-triggered; an active poller needs this same predicate).
 * Consumers: `import { newestGenuineAssistantAtIn } from './liveness.ts'` —
 * importing this module starts nothing and reads nothing until called.
 */
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { appendedLines, linesBack } from './transcript-lines.ts'
import { selectRecord } from './watch-json.ts'

export const TRANSCRIPT_TAIL_BYTES = 64 * 1024

/** Newest genuine-assistant-record timestamp (ms) in the newest jsonl of
 *  `transcriptDir`; 0 if none/unreadable. */
export function newestGenuineAssistantAtIn(transcriptDir: string): number {
  try {
    let newestFile = ''
    let newestMtime = 0
    for (const f of readdirSync(transcriptDir)) {
      if (!f.endsWith('.jsonl')) continue
      try {
        const m = statSync(join(transcriptDir, f)).mtimeMs
        if (m > newestMtime) { newestMtime = m; newestFile = f }
      } catch {}
    }
    if (!newestFile) return 0
    return genuineAssistantAtFile(join(transcriptDir, newestFile))
  } catch { return 0 }
}

/** Same predicate for ONE known transcript file. */
export function genuineAssistantAtFile(path: string): number {
  try {
    const size = statSync(path).size
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES)
    const len = size - start
    if (len <= 0) return 0
    const buf = Buffer.allocUnsafe(len)
    const fd = openSync(path, 'r')
    try { readSync(fd, buf, 0, len, start) } finally { closeSync(fd) }
    let text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')          // drop the partial first line
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    let newestTs = 0
    for (const line of text.split('\n')) {
      if (!line) continue
      let r: GenuineCandidate
      try { r = JSON.parse(line) } catch { continue }
      if (!isGenuineAssistant(r)) continue
      const t = Date.parse(r?.timestamp ?? '')
      if (Number.isFinite(t) && t > newestTs) newestTs = t
    }
    return newestTs
  } catch { return 0 }
}

type GenuineCandidate = {
  type?: string; isApiErrorMessage?: boolean; timestamp?: string; sessionId?: string; isSidechain?: boolean; agentId?: string; querySource?: string
  message?: { model?: string; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } }
}
/** THE predicate: an assistant record a model really produced */
export function isGenuineAssistant(r: GenuineCandidate | null | undefined): boolean {
  if (r?.type !== 'assistant') return false
  if (r?.isApiErrorMessage) return false
  // 2026-09-19 (chiron 3779, verified on 3 transcripts): after a supervisor/
  // wrapper restart the CLI answers the isMeta "Continue from where you left
  // off." prompt with an assistant record that is model=<synthetic>, has no
  // requestId, shares the user record's millisecond and reads "No response
  // requested." — ZERO model calls. It is not an API error, so the check
  // above let it through and a delivery landing just before the restart was
  // marked consumed by a turn no model ever saw (same lie-family as the
  // 2026-08-22 prometheus loss). Anything the CLI stamps <synthetic> is by
  // definition not the agent reading anything.
  if (r?.message?.model === '<synthetic>') return false
  return true
}

/** WO-201 (Chiron resend audit 2026-11-27, rule 3; Joey TG chiron:2864): did the session produce GENUINE model output after `sinceMs` (an item was
 *  bound into its turn then)? The answer M1 uses for 「that item was received」 when its gen ends or its session changes before the turn's Stop.
 *  Returns the ms of the first such record, 0 = none, null = cannot tell (no file, unreadable, or the post-`sinceMs` span is larger than the read cap).
 *  Same predicate as above (isGenuineAssistant: not an API error, not <synthetic>), with one refinement measured on the fleet: Claude Code runs a tool
 *  while the response that called it is still streaming, so blocks of ONE response (one message.id) are written after a tool_result (38 times in one
 *  7 MB main transcript of 2026-11-27). A block of a response that had begun by `sinceMs` was produced before the model saw what was bound then (a
 *  message pulled at that tool's PostToolUse): it does not count. The read widens from the tail until it reaches 15 minutes before `sinceMs` (the
 *  start of any response still streaming then), or the file's start. */
export const GENUINE_AFTER_MARGIN_MS = 15 * 60_000
const GENUINE_AFTER_WINDOWS = [TRANSCRIPT_TAIL_BYTES, 1024 * 1024, 8 * 1024 * 1024, 64 * 1024 * 1024]
const evidenceFields = { type: true, timestamp: true, isApiErrorMessage: true, requestId: true, message: { id: true, model: true } } as const

// Preserve the old window boundaries, including the partial first and possibly unterminated last row.
// Only the first timestamp decides coverage. After that only assistant records can affect the answer.
function* evidenceRows(fd: number, start: number, size: number) {
  const cursor = { start, scanned: start }
  let first = true
  for (const line of appendedLines(fd, size, cursor, size - start)) {
    if (start && line.start === start) continue
    const { text } = line
    if (!first && text && !text.includes('"assistant"') && !text.includes('\\u')) continue
    let row
    try {
      row = text ? JSON.parse(text) : selectRecord(fd, line.start, line.next - line.start - 1, evidenceFields)
    } catch { continue }
    const t = Date.parse(row?.timestamp ?? '')
    if (!Number.isFinite(t)) continue
    yield { row, t }
    first = false
  }
  if (cursor.start < size && (!start || cursor.start !== start)) {
    const row = selectRecord(fd, cursor.start, size - cursor.start, evidenceFields)
    const t = Date.parse(row?.timestamp ?? '')
    if (row && Number.isFinite(t)) yield { row, t }
  }
}

export function genuineAssistantAfterFile(path: string, sinceMs: number): number | null {
  if (!path || !Number.isFinite(sinceMs)) return null
  let fd: number | undefined
  try {
    const size = statSync(path).size
    if (!size) return 0
    fd = openSync(path, 'r')
    for (const want of GENUINE_AFTER_WINDOWS) {
      const start = Math.max(0, size - want)
      let covered = start === 0
      const begun = new Set<string>()
      // File order matters, and a block with an earlier timestamp may be appended later.
      // Keep only the first candidate per response, never the parsed bodies.
      const candidates = new Map<string, number>()
      for (const { row, t } of evidenceRows(fd, start, size)) {
        if (!covered && t > sinceMs - GENUINE_AFTER_MARGIN_MS) break
        covered = true
        if (row.type !== 'assistant') continue
        const key = String(row.message?.id ?? row.requestId ?? '')
        if (t <= sinceMs) {
          if (key) { begun.add(key); candidates.delete(key) }
        } else if (!begun.has(key) && !candidates.has(key) && isGenuineAssistant(row)) candidates.set(key, t)
      }
      if (covered) return candidates.values().next().value ?? 0
    }
    return null
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

/** lanes-topics (item 3): the model of the LAST genuine assistant record of one transcript (the session's model as it really ran), or null. Reads the
 *  tail, widening (64KB, 1MB, 8MB) until it finds one: a turn of big tool results can push the last assistant record far from the end. */
export function genuineAssistantModelFile(path: string): string | null {
  const row = lastGenuineAssistantFile(path, r => typeof r.message?.model === 'string' && !!r.message.model.trim())
  return row?.message?.model?.trim() ?? null
}

export function lastGenuineAssistantFile(path: string, accept: (r: GenuineCandidate) => boolean): GenuineCandidate | null {
  try {
    const size = statSync(path).size
    for (const want of [TRANSCRIPT_TAIL_BYTES, 1024 * 1024, 8 * 1024 * 1024]) {
      const start = Math.max(0, size - want), len = size - start
      if (len <= 0) return null
      const buf = Buffer.allocUnsafe(len)
      const fd = openSync(path, 'r')
      try { readSync(fd, buf, 0, len, start) } finally { closeSync(fd) }
      const lines = buf.toString('utf8').split('\n')
      if (start > 0) lines.shift()                                  // the partial first line
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i] || !lines[i].includes('"assistant"')) continue
        let r: GenuineCandidate
        try { r = JSON.parse(lines[i]) } catch { continue }
        if (isGenuineAssistant(r) && accept(r)) return r
      }
      if (start === 0) return null
    }
    return null
  } catch { return null }
}

// Blocks of the same response can straddle a sibling's PostToolUse. Its
// first block is the latest safe cutoff for a tool that response issued.
// No transcript or an incomplete window gives no usable delivery history.
export function assistantStart(path: string | null): number {
  if (!path) return 0
  try {
    const size = statSync(path).size
    const fd = openSync(path, 'r')
    try {
      let id: string | undefined, start = 0
      const floor = Math.max(0, size - 8 * 1024 * 1024)
      for (const line of linesBack(fd, size, floor, 8 * 1024 * 1024)) {
        if (!line.text.includes('"assistant"')) continue
        const row = JSON.parse(line.text)
        if (row?.isSidechain || !isGenuineAssistant(row)) continue
        const key = row.message?.id ?? row.requestId
        if (start && key !== id) return start
        id = key
        const at = Date.parse(row.timestamp)
        if (!Number.isFinite(at)) return 0
        start = start ? Math.min(start, at) : at
      }
      return floor ? 0 : start
    } finally { closeSync(fd) }
  } catch { return 0 }
}
