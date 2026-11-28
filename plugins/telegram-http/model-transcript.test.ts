import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelTranscript, markTranscript } from './model-transcript'

const opus = 'claude-opus-5-5', fable = 'claude-fable-5-2'
function log() {
  const file = join(mkdtempSync(join(tmpdir(), 'main-model-')), 'main.jsonl'), t = new ModelTranscript()
  writeFileSync(file, '')
  const add = (row: object, ms = 1000) => appendFileSync(file, JSON.stringify({sessionId:'main',timestamp:new Date(ms).toISOString(),...row})+'\n')
  const user = (content: string, ms?: number) => add({type:'user',message:{content}}, ms)
  return { file, t, add, user, read: () => t.read(file) }
}
test('only main-thread model calls count, and the latest wins even without any /model command', () => {
  const l = log()
  l.add({type:'api-request',params:{model:fable}})
  for (const extra of [{querySource:'compact'}, {isSidechain:true}, {isApiErrorMessage:true}, {sessionId:'other'}])
    l.add({type:'assistant',message:{model:opus},...extra}, 1100)
  expect(l.read()?.current?.model).toBe(fable)
  l.add({type:'assistant',message:{model:opus}}, 1200)
  l.add({type:'api-request',params:{model:fable}}, 1150)
  expect(l.read()?.current).toMatchObject({model:opus,at:1200})
  expect(l.t.read(null)).toBeNull()
})
test('a command needs its own successful output or a subsequent concrete call', () => {
  const l = log()
  l.user('<command-name>/model</command-name><command-args>'+opus+'</command-args>')
  l.user('<command-name>/effort</command-name><command-args>high</command-args>')
  l.user('<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>')
  expect(l.read()?.current).toBeNull()
  l.user('<command-name>/model</command-name><command-args>'+opus+'</command-args>')
  l.user('<local-command-stdout>Kept model as Fable 5.2</local-command-stdout>')
  expect(l.read()?.command).toBeNull()
  l.user('<command-name>/model</command-name><command-args>'+opus+'</command-args>')
  l.user('<local-command-stdout>Set model to `Fable 5.2`</local-command-stdout>')
  expect(l.read()?.current).toBeNull()
  l.user('<command-name>/model</command-name><command-args>'+opus+'</command-args>')
  l.add({type:'assistant',message:{model:opus}}, 1500)
  expect(l.read()?.command?.proof).toMatchObject({model:opus,kind:'run',at:1500})
})
test('a byte boundary distinguishes old and new evidence in the same millisecond across split writes', () => {
  const l = log()
  l.add({type:'assistant',message:{model:opus}})
  const mark = markTranscript(l.file)
  expect(l.t.after(mark,l.read()!.current!.pos)).toBe(false)
  appendFileSync(l.file,'{"type":"api-request","timestamp":"1970-01-01T00:00:01.000Z","params":')
  expect(l.t.after(mark,l.read()!.current!.pos)).toBe(false)
  appendFileSync(l.file,'{"model":"'+fable+'"}}\n')
  const e = l.read()!.current!
  expect(e.model).toBe(fable); expect(l.t.after(mark,e.pos)).toBe(true)
})

test('a later unrelated switch cannot retroactively prove a cancelled command', () => {
  const l = log()
  l.user('<command-name>/model</command-name><command-args>'+opus+'</command-args>')
  l.add({type:'api-request',params:{model:fable}}, 1100)
  l.add({type:'assistant',message:{model:opus}}, 1200)
  expect(l.read()?.current?.model).toBe(opus)
  expect(l.read()?.command).toBeNull()
})

test('a family-only CLI output cannot manufacture the date of a requested snapshot', () => {
  const l = log(), pinned = opus+'-20261101'
  l.user('<command-name>/model</command-name><command-args>'+pinned+'</command-args>')
  l.user('<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>')
  expect(l.read()?.command?.proof).toBeNull()
  expect(l.read()?.current).toBeNull()
  l.add({type:'assistant',message:{model:pinned}}, 1200)
  expect(l.read()?.command?.proof).toMatchObject({model:pinned,kind:'run'})
})

test('only an explicit context window proves the requested runtime selection', () => {
  for (const label of ['Opus 5.5 (1m context)', opus+'[1m]']) {
    const l = log()
    l.user('<command-name>/model</command-name><command-args>'+opus+'[1m]</command-args>')
    l.user('<local-command-stdout>Set model to `'+label+'`</local-command-stdout>')
    expect(l.read()?.command?.proof).toMatchObject({model:opus,window:'1m',kind:'set'})
  }
  const l = log()
  l.user('<command-name>/model</command-name><command-args>'+opus+'[1m]</command-args>')
  l.add({type:'api-request',params:{model:opus}},1200)
  expect(l.read()?.command?.proof).toBeNull()
  l.add({type:'api-request',params:{model:opus+'[1m]'}},1300)
  expect(l.read()?.command?.proof).toMatchObject({model:opus,window:'1m',kind:'run'})
})
