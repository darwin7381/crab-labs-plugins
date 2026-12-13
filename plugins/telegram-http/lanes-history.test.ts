import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { journalFiles, journalTail, rotateJournal } from './journal-files.ts'
import { LaneHistory } from './lanes-history.ts'
import { queryLedger } from './lanes-digest.ts'

const roots: string[] = []
function dir() {
  const root = mkdtempSync(join(tmpdir(), 'lanes-history-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('two rolls on one UTC day, a second day and a restart preserve every row in order', () => {
  const root = dir(), path = join(root, 'ledger.jsonl')
  const dates = ['2026-12-01','2026-12-02','2026-12-02','2026-12-03']
  const rows = dates.map((day, i) => JSON.stringify({ ts: day + 'T00:00:00Z', kind: 'action', lane: 'one', event: 'e', text: '第' + i + '筆' }))
  let history = new LaneHistory(root)
  try {
    for (const [i, text] of rows.entries()) {
      rotateJournal(path, Buffer.byteLength(text) + 1, 60, new Date(dates[i]!))
      appendFileSync(path, text + '\n')
      history.sync('ledger')
    }
    const files = journalFiles(path)
    expect(files.map(f => f.slice(root.length + 1))).toEqual(['ledger.20261202.jsonl','ledger.1.20261202.jsonl','ledger.20261203.jsonl','ledger.jsonl'])
    expect(files.map(f => readFileSync(f,'utf8').trim())).toEqual(rows)
    expect([...journalTail(files, 4096)].map(l => l.text)).toEqual(rows.slice().reverse())
    history.close()
    history = new LaneHistory(root)
    const source = history.sync('ledger').lookup(), day = Date.parse('2026-12-03T00:00:00Z')
    for (const q of [{ since: '-1d',kind:'action' },{ text:'第[01]筆' },{ kind:'unknown' }])
      expect(queryLedger(source,q,day)).toBe(queryLedger(rows.join('\n'),q,day))
    expect(history.actions('e','one').map(r => r.text)).toEqual(['第0筆','第1筆','第2筆','第3筆'])
  } finally { history.close() }
})

test('an unfinished append waits for its newline and a replacement retracts obsolete index rows', () => {
  const root = dir(), path = join(root,'lanes.jsonl'), h = new LaneHistory(root)
  try {
    const row = (n: number) => JSON.stringify({ kind:'exit', lane:'old', tokens_fresh:n, ts:'2026-12-01' })
    writeFileSync(path, row(99) + '\n' + row(111))
    expect(h.sync('lanes').lastFresh('old')).toBe(99)
    appendFileSync(path,'\n')
    expect(h.sync('lanes').lastFresh('old')).toBe(111)
    writeFileSync(path,row(777) + '\n')
    expect(h.sync('lanes').lastFresh('old')).toBe(777)
  } finally { h.close() }
})

test('an edited batch item in a rotated segment wins over more than a page of newer mentions', () => {
  const root = dir(), path = join(root, 'ledger.jsonl'), h = new LaneHistory(root)
  const id = 'item-82-v1', text = '完整內容'.repeat(400) + '末尾'
  const row = (text: string, refs = {}) => JSON.stringify({ ts: '2026-12-10T00:00:00Z', kind: 'fyi', lane: 'router', text, refs }) + '\n'
  try {
    const original = row('old', { record: id, summary_item: id })
    writeFileSync(path, original)
    rotateJournal(path, 0, 1)
    const newer = row(text, { settles: id, summary_item: id }) + row('mention ' + id).repeat(41)
    writeFileSync(path, newer)
    const q = { text: id }
    const answer = queryLedger(h.sync('ledger').lookup(), q, Date.now())
    expect(answer).toBe(queryLedger(original + newer, q, Date.now()))
    expect(answer).toContain('符合 1 筆')
    expect(answer).toContain(text)
    expect(answer).not.toContain('mention')
  } finally { h.close() }
})
