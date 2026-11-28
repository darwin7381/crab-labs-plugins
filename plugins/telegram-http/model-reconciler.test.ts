import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelReconciler, modelPane } from './model-reconciler'
import { pickContinueOption } from './switch-picker'
import { detectStartupPicker } from './startup-picker'

const fable = 'claude-fable-5-2', opus = 'claude-opus-5-5'
const rule = '─'.repeat(78)
const prompt = (model: string, before = '', draft = '') =>
  [before, rule, '❯ ' + draft, rule, '  ' + model + ' · 5h 64% · 7d 68%', '  ⏵⏵ auto mode on'].join('\n')
const limit = [
  "  ⎿  You've hit your Fable limit · resets Dec 4 at 5pm (Asia/Taipei)",
  '     /usage-credits to finish what you’re working on.', '  What do you want to do?',
  '    1. Stop and wait for limit to reset', '  ❯ 2. Wait here, then continue automatically at Dec 4 at 5pm',
  '    3. Switch to usage credits', '  Enter to confirm · Esc to cancel',
].join('\n')
const confirm = (name: string) => [
  '  This conversation is cached for the current model. Switching to ' + name, '  means the full history gets re-read.',
  '  ❯ 1. Yes, switch to ' + name, '    2. No, go back', '  Enter to confirm · Esc to cancel',
].join('\n')

function rig() {
  const root = mkdtempSync(join(tmpdir(), 'model-'))
  const manifest = join(root, '.cc-agent.json'), transcript = join(root, 'main.jsonl')
  const fact = join(root, 'usage-wall', 'test-pane.model.json')
  writeFileSync(manifest, JSON.stringify({ tmux_session: 'test-pane', model: fable, other: { keep: 9 } }), { mode: 0o640 })
  writeFileSync(transcript, '')
  const r = { screen: prompt('Fable 5.2'), busy: false, opens: 'Opus 5.5', now: Date.now() + 5000,
    keys: [] as string[], replies: [] as string[], restarts: 0, root, manifest, fact }
  const notify = async (s: string) => { r.replies.push(s) }
  const d: ConstructorParameters<typeof ModelReconciler>[0] = {
    workspace: root, stateDir: root, wallDir: join(root, 'usage-wall'), tmux: 'test-pane', agent: 'test',
    now: () => r.now, transcript: () => transcript, occupied: () => false, log: m => { throw Error(m) },
    pane: async () => modelPane(r.screen, { idle: !r.busy, turn: r.busy ? 'turn-17' : undefined }),
    type: async (target, current) => {
      expect(current()).toBe(true)
      expect(JSON.parse(readFileSync(manifest, 'utf8')).model).toBe(target)
      r.keys.push('/model ' + target)
      if (r.opens) r.screen = confirm(r.opens)
      return true
    },
    key: async key => { r.keys.push(key); r.screen = key === 'Escape' ? prompt('Fable 5.2') : prompt(r.opens) },
    limit: async pane => {
      const pk = detectStartupPicker(pane)!
      r.keys.push(pk.options[pickContinueOption(pk.options)!])
      r.screen = prompt('Fable 5.2', '', 'draft')
    },
    restart: async () => { r.restarts++; r.screen = '' }, notify,
  }
  let c = new ModelReconciler(d)
  return Object.assign(r, {
    request: (target = opus) => c.request(target, notify),
    ticks: async (n = 1) => { for (let i = 0; i < n; i++) { r.now += 1000; await c.tick() } },
    reopen: () => { c = new ModelReconciler(d) },
    record: (rec: object) => appendFileSync(transcript, JSON.stringify({ timestamp: new Date(r.now).toISOString(), ...rec }) + '\n'),
    registration: () => JSON.parse(readFileSync(manifest, 'utf8')),
  })
}

test('limit → draft prompt → /model → 2.1.332 confirmation → verified status and one result', async () => {
  const r = rig(); r.screen = limit
  await r.request()
  expect(r.registration()).toEqual({ tmux_session: 'test-pane', model: opus, other: { keep: 9 } })
  expect(statSync(r.manifest).mode & 0o777).toBe(0o640)
  await r.ticks(8)
  expect(r.keys).toEqual(['Stop and wait for limit to reset', '/model ' + opus, 'Enter'])
  expect(r.replies).toHaveLength(1)
  expect(r.replies[0]).toContain('✅ test 現在是 ' + opus)
  expect(r.replies[0]).toContain('登記從 ' + fable + ' 改成 ' + opus)
  expect(JSON.parse(readFileSync(r.fact, 'utf8'))).toMatchObject({ model: opus, source: 'tmux-statusline' })
})

test('register immediately, await the named turn beyond ten minutes, then deliver one result', async () => {
  const r = rig(); r.busy = true
  await r.request()
  expect(r.registration().model).toBe(opus)
  expect(r.replies[0]).toContain('這個回合結束就換（turn-17）')
  r.now += 35 * 60_000
  await r.ticks(4)
  expect(r.keys).toEqual([]); expect(r.restarts).toBe(0)
  r.busy = false
  await r.ticks(6)
  expect(r.keys).toEqual(['/model ' + opus, 'Enter'])
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})

test('two unsuccessful submissions request the existing restart once; the next daemon verifies the restored footer', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(35)
  expect(r.keys).toEqual(['/model ' + opus, '/model ' + opus])
  expect(r.restarts).toBe(1); expect(r.replies).toEqual([])
  r.reopen(); await r.ticks(5); expect(r.restarts).toBe(1)
  r.screen = prompt('Opus 5.5'); await r.ticks(5); r.reopen(); await r.ticks(2)
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('監控已重開')
})

test('a manual local command waits for a real turn in its main transcript', async () => {
  const r = rig(); await r.ticks()
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name>\n<command-args>' + opus + '</command-args>' } })
  r.record({ type: 'user', message: { content: '<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>' } })
  r.screen = prompt('Opus 5.5')
  r.record({ type: 'assistant', isSidechain: true, message: { model: opus } })
  await r.ticks(6)
  expect(r.keys).toEqual([]); expect(r.registration().model).toBe(fable)
  r.record({ type: 'api-request', querySource: 'repl_main_thread', params: { model: opus } })
  await r.ticks(5)
  expect(r.registration().model).toBe(opus); expect(r.keys).toEqual([])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('tmux 手動切換')
})

test('an uncommanded change is reconciled to the manifest; chat text or draft cannot prove a model', async () => {
  const r = rig(); r.opens = 'Fable 5.2'
  r.screen = prompt('Fable 5.2', '  Opus 5.5 · 7d 42%', 'Opus 5.5'); await r.ticks(4)
  expect(r.replies).toEqual([]); expect(r.keys).toEqual([])
  r.screen = prompt('Opus 5.5', '  Fable 5.2 · 7d 42%'); await r.ticks(8)
  expect(r.registration().model).toBe(fable); expect(r.keys).toEqual(['/model ' + fable, 'Enter'])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('偏離登記')
  expect(modelPane(prompt('', '  Fable 5.2')).model).toBeNull()
})

test('with lanes off a limit menu alone takes the passive option on the next tick', async () => {
  const r = rig(); r.screen = limit; await r.ticks(3)
  expect(r.keys).toEqual(['Stop and wait for limit to reset']); expect(r.replies).toEqual([])
  expect(pickContinueOption(['Wait here', 'Switch to usage credits'])).toBeNull()
})

test('Esc a confirmation naming a different model, then verify a matching retry', async () => {
  const r = rig(); r.opens = 'Opus 5'
  await r.request(); await r.ticks(3)
  expect(r.keys).toEqual(['/model ' + opus, 'Escape']); expect(r.replies).toEqual([])
  r.opens = 'Opus 5.5'; await r.ticks(20)
  expect(r.keys).toEqual(['/model ' + opus, 'Escape', '/model ' + opus, 'Enter'])
  expect(r.replies).toHaveLength(1)
})

test('the default selection is resolved by the CLI label and verified against the footer', async () => {
  const r = rig(); r.opens = 'Opus 5.5 (default)'
  await r.request('default'); await r.ticks(3)
  expect(r.keys).toEqual(['/model default', 'Enter'])
  r.screen = prompt('Opus 5.5'); await r.ticks(3)
  expect(r.registration().model).toBe('default')
  expect(JSON.parse(readFileSync(r.fact, 'utf8'))).toMatchObject({ selection: 'default', model: opus })
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})

test('the last Telegram decision wins while a previous submission is being transcribed', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  expect(r.keys).toEqual(['/model ' + opus])
  r.screen = prompt('Opus 5.5')
  await r.request(fable); await r.ticks()
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name>\n<command-args>' + opus + '</command-args>' } })
  r.record({ type: 'api-request', params: { model: opus } })
  await r.ticks(2)
  expect(r.registration().model).toBe(fable)
})

test('a missing footer after restart reports the blocker once and never cycles the supervisor', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(125)
  expect(r.restarts).toBe(1)
  expect(r.replies).toHaveLength(1)
  expect(r.replies[0]).toContain('已請監控重開')
  expect(r.replies[0]).not.toContain('✅')
})

test('invalid or mismatched registration never sends keys or replaces a manifest', async () => {
  const r = rig()
  await expect(r.request('x; echo no')).rejects.toThrow()
  writeFileSync(r.manifest, '{"tmux_session":"another-pane","model":"old"}')
  await expect(r.request()).rejects.toThrow()
  expect(r.keys).toEqual([]); expect(r.registration().model).toBe('old')
})

test('a matching confirmation arriving after another long turn still receives Enter', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  r.busy = true; r.now += 20 * 60_000
  await r.ticks(2)
  expect(r.keys).toEqual(['/model ' + opus])
  r.busy = false; r.opens = 'Opus 5.5'; r.screen = confirm(r.opens)
  await r.ticks(4)
  expect(r.keys).toEqual(['/model ' + opus, 'Enter'])
  expect(r.restarts).toBe(0); expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})
