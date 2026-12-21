import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEvents } from './lanes-events.ts'
import { Journal } from './lanes-state.ts'

test('replay keeps handed local reminders and corrections without a due time eligible until settled', () => {
  const root = mkdtempSync(join(tmpdir(), 'lanes-due-'))
  const path = join(root, 'state.jsonl')
  const initial = new Journal(path), boot = new Journal(path)
  try {
    initial.write('event', 'handoff', 'open', { obligations: [
      { id: 'notice', kind: 'joey', level: 'line', state: 'handed', local_reminder: true, due_at: 10 },
      { id: 'correction', kind: 'main', level: 'handed', state: 'open' },
    ] })
    boot.load()
    const events = createEvents(boot)
    const due = () => events.due(10, o => o.id === 'correction').map(({ o }) => o.id)
    expect(events.due(9)).toEqual([])
    expect(events.due(10).map(({ o }) => o.id)).toEqual(['notice'])
    expect(due()).toEqual(['notice', 'correction'])
    events.set('handoff', 'notice', { told: true })
    expect(due()).toEqual(['correction'])
    events.set('handoff', () => true, { state: 'met' })
    expect(boot.pending('event')).toEqual([])
    expect(due()).toEqual([])
    events.set('handoff', 'correction', { state: 'open' })
    expect(due()).toEqual(['correction'])
  } finally {
    initial.close()
    boot.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('review6 4 optional event observer errors are logged after the write', () => {
  const root = mkdtempSync(join(tmpdir(),'event-observer-')), j = new Journal(join(root,'state.db'))
  const log = console.error, errors:string[] = []
  try {
    console.error = (...args)=>{errors.push(args.join(' '))}
    const events = createEvents(j,()=>{throw Error('observer refused')})
    events.open('e',{class:'peer',owner:'main',obligations:[]})
    expect(errors.join(' ')).toContain('observer refused')
    expect(j.failed).toBe(false)
    expect(j.get('event','e')?.version).toBe(1)
  } finally { console.error=log; j.close(); rmSync(root,{recursive:true,force:true}) }
})
