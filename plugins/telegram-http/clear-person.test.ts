import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { busy, clear, connectedMain, seen, waitFor } from './person-fixture.ts'

// 12-29, Nestor 20:34Z/20:37Z and Sonn 20:49Z (Joey TG 11140): after his /clear the first thing the new conversation got was one bundle of
// everything that had waited, and his own first message came after it. A person's /clear: nothing until a person writes, then that
// message alone, then what waited, one delivery each. (Right after the fixture's clear the status record says offline for about 6 s, on
// the original too: an offer made in that time waits for it, hence the 15 s.)
async function clearedMain() {
  const c = await connectedMain(root => {
    writeFileSync(join(root, 'tg/watch-session-start.json'), JSON.stringify({ quiet: { by: 'joey', message: 'clear-id' } }))
    return {}
  })
  c.d.f.add('waited-before', 'message', { from: 'lab-b' })                 // a colleague's call that came before the clear
  await waitFor(() => c.d.log().includes('handed to the router'))
  const { next, file } = await clear(c)
  const hook = (event: string, more = {}) => c.hook(event, { session_id: next, transcript_path: file, ...more })
  return { ...c, next, hook }
}
const rows = (c: any, rec: string) => { const last = new Map<string, any>(); for (const r of c.d.journal()) if (r.rec === rec) last.set(r.id, { ...last.get(r.id), ...r }); return [...last.values()] }

test('person /clear: nothing reaches the new conversation until a person writes, then that message goes in alone', async () => {
  const c = await clearedMain()
  expect(rows(c, 'main').at(-1).clear_person).toBe(c.next)
  await Bun.sleep(7000)                                                      // past the status record's settling: nothing is offered all the same
  expect(c.offers).toHaveLength(0)
  expect(rows(c, 'msg').filter((r: any) => r.state === 'queued')).toHaveLength(1)   // what waited before the clear is kept
  c.d.f.add('person-first')
  await waitFor(() => seen(c.offers, 'person-first').length === 1, 15000)
  await Bun.sleep(1500)
  expect(c.offers).toHaveLength(1)
  expect(c.offers[0].content).not.toContain('waited-before')
  expect(String(c.offers[0].meta.did).split(',')).toHaveLength(1)
  expect(rows(c, 'msg').filter((r: any) => r.pre_clear === c.next && r.state === 'queued')).toHaveLength(1)   // still there, marked, not dropped
}, 40000)

test('person /clear: what waited follows the person\'s turn as its own delivery, without the interrupted line', async () => {
  const c = await clearedMain()
  c.d.f.add('person-first')
  await waitFor(() => seen(c.offers, 'person-first').length === 1, 15000)
  expect(c.offers).toHaveLength(1)
  expect(c.offers[0].content).not.toContain('waited-before')
  const did = String(c.offers[0].meta.did)
  await c.hook('UserPromptSubmit', { dids: [did] })
  expect(String((await c.hook('PostToolUse', { tool_name: 'Read' })).additionalContext ?? '')).not.toContain('waited-before')
  await c.hook('Stop', { phase: 'final' })
  await waitFor(() => c.offers.length >= 2, 20000)
  expect(c.offers[1].content).toContain('waited-before')
  expect(c.offers[1].content).not.toContain('person-first')
  expect(c.offers[1].content).not.toContain('做到一半')
  expect(String(c.offers[1].meta.did).split(',')).toHaveLength(1)
}, 60000)

// Nestor 12-29: 20:34:15Z Joey wrote while a turn ran (never read), 20:34:39Z /clear, then nothing reached the new conversation for
// 2 min 14 s, until he wrote again. What he wrote before the clear and nobody read is his next message: it goes in by itself.
test('person /clear: what he wrote while the turn ran, unread, goes into the new conversation alone, with nothing more from him', async () => {
  // The fixture cannot type a /clear: the pause of a person's clear is in the state file from the start. A message whose id is the
  // pause's own (as the existing replay test does) does not end it at intake, so it is still waiting, unread, when the clear registers.
  const c = await connectedMain(root => {
    writeFileSync(join(root, 'tg/watch-session-start.json'), JSON.stringify({ quiet: { by: 'joey', message: 'm1' } }))
    return {}
  })
  const quiet = () => JSON.parse(readFileSync(join(c.d.state, 'watch-session-start.json'), 'utf8')).quiet
  busy(c, true)                                                              // the main is in a turn
  await Bun.sleep(1500)
  const row = c.d.f.add('unread-in-turn')
  row.payload.message_id = row.message_id = 'm1'
  await waitFor(() => c.d.log().includes('handed to the router'))
  await Bun.sleep(2000)
  expect(c.offers).toHaveLength(0)                                           // not read: the turn is running
  expect(quiet()).toBeTruthy()
  const t0 = Date.now()
  const { next } = await clear(c)
  expect(rows(c, 'main').at(-1).clear_person).toBe(next)
  expect(quiet()).toBeUndefined()                                            // his unread message is his next message: no pause to wait out
  await waitFor(() => seen(c.offers, 'unread-in-turn').length === 1, 15000)
  console.error('unread message offered', Date.now() - t0, 'ms after the clear')
  await Bun.sleep(1500)
  expect(c.offers).toHaveLength(1)
  expect(c.offers[0].content).not.toContain('做到一半')
  expect(String(c.offers[0].meta.did).split(',')).toHaveLength(1)
  expect(rows(c, 'msg').filter((r: any) => r.clear_next === next)).toHaveLength(1)
}, 60000)
