// Exercise the connector's actual dispatch without booting its bot or HTTP listener.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { commandBySyntax, telegramCommand } from './entities.ts'
import { personMessage } from './onsen-items.ts'

const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8')
const start = src.indexOf('async function connectorCommand(')
const end = src.indexOf('async function connectorThreadOf(', start)
const js = new Bun.Transpiler({ loader: 'ts', treeShaking: false }).transformSync(src.slice(start, end))

function fixture() {
  const seen = new Set<string>(), actions: string[] = [], reports: string[] = [], failures: string[] = []
  const receiver = {
    receive: async () => ({ given: new Set<string>(), gone: new Set<string>() }),
    report: (_: unknown, outcome: string) => { reports.push(outcome); return 1 },
  }
  const hooks = {
    telegramCommand, commandBySyntax, personMessage,
    authorizedCommandChat: async () => 'direct', isControlEnabled: () => true, isRoamerEnabled: () => false,
    sharedTuiCommands: () => ['/clear', '/stop', '/sigint', '/cancel', '/compact'],
    controlCommandsForBotApi: () => [{command:'restart'}, {command:'kill_stuck'}],
    ROAMER: false, CONNECTOR: true, HTTP_PORT: 0, Lanes: { LANES_ON: false }, roamerItems: undefined,
    itemReceiver: receiver, log: () => {}, itemPeek: { routeFailed: (id: string) => failures.push(id) },
    inboundStore: { isDone: (key: string) => seen.has(key), finish: (keys: string[]) => keys.forEach(k => seen.add(k)) },
    watchItemSwitch: () => ({ pending: false }), connectorClearHooks: () => ({}),
    Onsen: { withSender: (_: string, run: Function) => run() },
    handledHere: (_: unknown, how: string, run: Function) => run(),
    handleControlSlash: async (text: string) => { actions.push(text); return true },
  }
  const load = () => new Function(...Object.keys(hooks), js + '\nreturn connectorCommand')(...Object.values(hooks))
  // Reload dispatch for each delivery. Only the inbound ledger survives.
  const send = (cmd: string) => load()(cmd, '25', '11', 'owner', 'tester', undefined, undefined, undefined,
    { kind: 'message', from: 'owner', from_kind: 'person', onsen_item_id: 'a', onsen_version: 1 }, '11', 'owner')
  return { actions, reports, failures, receiver, send, hooks }
}

for (const cmd of ['/clear', '/stop', '/sigint', '/cancel', '/restart', '/kill_stuck', '/kill-stuck']) {
  test('an unavailable take cannot hold or repeat ' + cmd, async () => {
    const f = fixture()
    expect(await f.send(cmd)).toBe(true)
    expect(f.actions).toEqual([cmd])
    expect(f.reports).toEqual([])
    await Bun.sleep(0)
    expect(f.failures).toEqual(['a'])
    f.receiver.receive = async () => ({ given: new Set(['a']), gone: new Set() })
    expect(await f.send(cmd)).toBe(true)
    await Bun.sleep(0)
    expect(f.actions).toEqual([cmd])
    expect(f.reports).toEqual(['completed'])
  })
}

test('a stalled take does not hold clear or the next inbound row', async () => {
  const f = fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.receiver.receive>>>()
  f.receiver.receive = () => pending.promise
  const dispatch = f.send('/clear')
  await Bun.sleep(0)
  expect(f.actions).toEqual(['/clear'])
  expect(f.reports).toEqual([])
  expect(await dispatch).toBe(true)
  pending.resolve({ given: new Set(['a']), gone: new Set() })
  await Bun.sleep(0)
  expect(f.reports).toEqual(['completed'])
})

test('ordinary control still needs its grant and an unauthorized clear never runs', async () => {
  const f = fixture()
  await expect(f.send('/compact')).rejects.toThrow('command item not available')
  f.hooks.authorizedCommandChat = async () => ''
  expect(await f.send('/clear')).toBe(false)
  expect(f.actions).toEqual([])
})
