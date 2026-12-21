// Antigravity CLI 1.5.31, one print turn per process. Keep the original NDJSON on disk:
// an adopted run and a live progress poll must interpret exactly the same bytes.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

/** full: CODEX_RUNNER_SANDBOX=danger-full-access, the fleet's way (Claude members run with skipped permissions; Joey TG mnemosyne:303 on
 *  KOT Astra's sandbox): no --sandbox, every tool permission granted. Otherwise --sandbox --mode auto */
export function agyArgv(dir: string, session: string | null, model: string | null, effort: string | null, text: string, images: string[], full = false): string[] {
  const prompt = [text, ...images.map(p => '圖片附件，請讀取 @' + JSON.stringify(basename(p)))].join('\n')
  return ['--output-format', 'stream-json', ...(full ? ['--dangerously-skip-permissions'] : ['--sandbox', '--mode', 'auto']), '--disable-slash-commands', '--add-dir', dir,
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
    ...(session ? ['--conversation', session] : []), '-p=' + prompt]
}

export function readAgyEvents(file: string) {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch {}
  let session: string | null = null, status = '', response = '', error: string | null = null
  const steps = new Map<number, { text: string; done: boolean }>()
  let latest = -1
  for (const line of text.split('\n')) {
    let e: any
    try { e = JSON.parse(line) } catch { continue } // a poll can see a partial line
    if (e?.event === 'init' && typeof e.conversation_id === 'string') session = e.conversation_id
    if (e?.event === 'result' && e.result) {
      const r = e.result
      status = r.status
      if (typeof r.response === 'string') response = r.response.trim()
      if (status !== 'SUCCESS') {
        const e = r.error
        error = typeof e === 'string' && e ? e : [e?.code, e?.status, e?.message, r.finished_reason, status]
          .filter(Boolean).join(' ') || 'agy failed'
      }
      else if (!session && typeof r.conversation_id === 'string') session = r.conversation_id
    }
    const s = e?.step_update
    if (e?.event !== 'step_update' || !Number.isInteger(s?.step_index)) continue
    if (s.step_type !== 'agent_response' && s.step_type !== 'tool') continue
    latest = Math.max(latest, s.step_index)
    if (s.step_type !== 'agent_response') continue
    const step = steps.get(s.step_index) ?? { text: '', done: false }
    if (typeof s.text_delta === 'string') step.text += s.text_delta // even DONE can carry a delta
    if (s.state === 'DONE') step.done = true
    steps.set(s.step_index, step)
  }
  // No phase flag. Only a subsequent tool or response proves a completed message
  // was commentary. result.response includes *all* those messages in 1.5.31.
  const notes: string[] = []
  let last = ''
  for (const [index, step] of steps) {
    if (!step.text.trim()) continue
    last = step.text.trim()
    if (step.done && index < latest) notes.push(last)
  }
  const answer = steps.get(latest)?.text.trim() || (!last ? response : '')
  if (status === 'SUCCESS' && !answer) error = 'agy returned no final answer'
  const completed = status === 'SUCCESS' && !error
  return { session, completed, failed: !!error, error: error ?? (completed ? null : 'missing agy result'),
    notes, answer, last: last || response }
}
