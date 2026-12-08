import { WaitButtonUnavailable, type ControlWait } from './control-wait.ts'
import { expect, setSystemTime, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { tmpdir } from 'node:os'
import { buildLaunch } from './fleet-launch.ts'
import { MainModelControl, modelScreen } from './model-control.ts'
import { Registry } from './onsen-status.ts'
import { MainModelTranscript } from './model-transcript.ts'
import { MainPaneBinding, stripAnsi, type Snap } from './pane-look.ts'

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'test-fixtures/wo168', name), 'utf8')
const snap = (ansi: string): Snap => ({ cmd: '2.1.332', path: '.', inMode: false, paneId: '%7', visible: stripAnsi(ansi), visibleAnsi: ansi, text: stripAnsi(ansi) })
const idle = snap(fixture('cc-02-idle.ansi')), draft = snap(fixture('cc-03-typed.ansi')), limit = snap(fixture('lab-limit-options-menu.txt'))
const confirm = (label: string) => snap(fixture('yes-no-confirm-2.txt').replaceAll('Opus 5', label))

function setup(capture?: (mainSession: string) => Snap | null, scope?: () => () => string, idleMs = 2000, tries = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-model-')), manifest = join(dir, '.cc-agent.json'), path = join(dir, 'main.jsonl')
  writeFileSync(path, '')
  writeFileSync(manifest, JSON.stringify({ model: 'sonnet', model_override: 'previous' }))
  const transcript = new MainModelTranscript(manifest, 'bot', path, e => { throw e })
  const keys: string[] = [], messages: string[] = [], restarts: Array<string | undefined> = []
  const ctx = { pid: 101, sessionId: 'main', pane: idle, bound: true, unidentified: false, busy: false, send: (_s: string) => {}, press: (_s: string) => {} }
  const record = (label: string, at = new Date(Date.now() + 1)) => {
    const texts = ['<command-name>/model</command-name>', '<local-command-stdout>Set model to `' + label + '`</local-command-stdout>']
    for (const content of texts) appendFileSync(join(dir, ctx.sessionId + '.jsonl'), JSON.stringify({ sessionId: ctx.sessionId, type: 'user', timestamp: at.toISOString(), message: { content } }) + '\n')
  }
  const ctl = new MainModelControl({ main: () => ctx.unidentified ? 'unidentified' : ctx.bound ? { pid: ctx.pid, sessionId: ctx.sessionId, transcript: join(dir, ctx.sessionId + '.jsonl'), busy: ctx.busy } : null, look: async main => capture ? capture(main.sessionId) : ctx.pane,
    type: async (p, s) => { expect(p).toBe('%7'); keys.push(s, 'Enter'); ctx.send(s) },
    restart: async () => { restarts.push(override()) },
    scope, key: async (p, ...k) => { expect(p).toBe('%7'); keys.push(...k); k.forEach(ctx.press) }, idleMs, verifyMs: 600, pollMs: 10, tries, retryDelayMs: 10 }, transcript)
  const request = async (target = 'opus') => messages.push(await ctl.request(target))
  const override = () => JSON.parse(readFileSync(manifest, 'utf8')).model_override
  return { ctx, ctl, keys, messages, restarts, record, request, override, path }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const away = (value: string) => '主對話現在不在（正在重開），起來後自動換成 ' + value + '，做完回報'
const remembered = (value: string) => expect.stringMatching(new RegExp('^主對話等了 .+都沒起來，已記下：開起來就用 ' + esc(value) + '$'))

const saved = (value: string) => expect.stringMatching(new RegExp('^已記下：' + esc(value) + '（之後重開也會用）。直接換沒成功（.+）；它還在跑這個回合，沒替它重開。$'))
const resultText = (result: Awaited<ReturnType<MainModelControl['command']>>) => typeof result === 'string' ? result : result.text

const kept = (value: string) => expect.stringMatching(new RegExp('^已記下：' + esc(value) + '（開起來就用）。直接換沒成功（.+），沒替它重開。$'))
const restarted = (value: string) => expect.stringMatching(new RegExp('^直接換沒成功（.+），已強制重開：開起來就用 ' + esc(value) + '$'))

for (const state of ['unregistered', 'dead registration', 'shell'] as const) {
  test(`an offline model selection sets or clears the override with one receipt (${state})`, async () => {
    const registry = new Registry({ dir: '', workspace: '/workspace', transcripts: () => null, connected: () => false, alive: () => false })
    registry.files = () => ({ entries: [{ sessionId: 'main', pid: 101, kind: 'interactive', cwd: '/workspace', status: 'idle' }], bad: [], unsettled: new Set() })
    const f = setup(undefined, undefined, 5)
    if (state === 'shell') f.ctx.pane = { ...idle, cmd: 'zsh' }
    else if (state === 'dead registration') {
      const main = registry.lookupModelMain('main', new Set([101]))
      expect(main).toBeNull()
      f.ctx.bound = !!main
    } else f.ctx.bound = false
    for (const [value, override] of [['claude-opus-5-5[1m]', 'claude-opus-5-5[1m]'], ['sonnet', undefined]] as const) {
      const replies: string[] = []
      replies.push(resultText(await f.ctl.command('/model ' + value, async text => { replies.push(text) })))
      expect(replies).toEqual([away(value), remembered(value)])
      expect(f.restarts).toEqual([])
      expect(f.override()).toBe(override)
      expect(f.keys).toEqual([])
    }
  })
}

test('disconnection or a new PID during the first capture can still save the selection', async () => {
  for (const state of ['disconnected', 'restarted']) {
    let first = true
    const f = setup(() => {
      if (first) {
        first = false
        if (state === 'disconnected') f.ctx.bound = false
        else f.ctx.pid++
        return idle
      }
      return { ...idle, cmd: 'zsh' }
    }, undefined, 5)
    f.messages.push(resultText(await f.ctl.command('/model haiku', async text => { f.messages.push(text) })))
    expect(f.messages).toEqual([away('haiku'), remembered('haiku')])
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('haiku')
  }
})

test('a session changing to an unreadable pane during the first capture keeps the saved selection and is not restarted', async () => {
  const f = setup(session => {
    if (session === 'main') { f.ctx.sessionId = 'cleared'; return idle }
    return null
  })
  await f.request()
  expect(f.messages).toEqual([kept('opus')])
  expect(f.restarts).toEqual([])
  expect(f.override()).toBe('opus')
  expect(f.keys).toEqual([])
})

test('an absent main is waited for, told once, and switched when it is back (Joey TG 8725)', async () => {
  const f = setup()
  f.ctx.bound = false
  f.ctx.send = () => f.record('Opus 5.5')
  const notices: string[] = []
  const done = f.ctl.command('/model claude-opus-5-5', async text => { notices.push(text) })
  await Bun.sleep(60)
  expect(f.override()).toBe('claude-opus-5-5') // saved before anything else
  expect(f.keys).toEqual([])
  f.ctx.bound = true
  expect(await done).toBe('✅ 主對話已切換為 claude-opus-5-5')
  expect(notices).toEqual([away('claude-opus-5-5')])
  expect(f.keys).toEqual(['/model claude-opus-5-5', 'Enter'])
  expect(f.restarts).toEqual([])
})

test('an absent main gets /clear run when it is back, not a failure', async () => {
  const f = setup()
  f.ctx.bound = false
  f.ctx.send = () => clearInto(f)
  const notices: string[] = []
  const done = f.ctl.command('/clear', async text => { notices.push(text) })
  await Bun.sleep(60)
  f.ctx.bound = true
  expect(await done).toBe('✅ 主對話已清除')
  expect(notices).toEqual(['主對話現在不在（正在重開），起來後自動執行 /clear，做完回報'])
  expect(f.keys).toEqual(['/clear', 'Enter'])
})

test('two live candidates or an unreadable registered pane keep the saved model without a restart (the supervisor starts it)', async () => {
  const registry = new Registry({ dir: '', workspace: '/workspace', transcripts: () => null, connected: () => true, alive: () => true })
  registry.files = () => ({ entries: [101, 102].map(pid => ({ pid, sessionId: String(pid), kind: 'interactive', cwd: '/workspace', status: 'idle' })), bad: [], unsettled: new Set() })
  for (const peers of [new Set([101, 102]), new Set<number>()]) {
    const main = registry.lookupModelMain(null, peers)
    expect(main).toBe('unidentified')
    for (const unidentified of [main === 'unidentified', false]) {
      const f = setup(() => null, undefined, 50)
      f.ctx.unidentified = unidentified
      const replies: string[] = []
      replies.push(resultText(await f.ctl.command('/model opus', async text => { replies.push(text) })))
      expect(replies).toEqual([away('opus'), kept('opus')])
      expect(f.restarts).toEqual([])
      expect(f.override()).toBe('opus')
      expect(f.keys).toEqual([])
    }
  }
})

test('the connector saves the selection before looking at a live pane', async () => {
  const observed: string[] = []
  const f = setup(() => { observed.push(f.override()); return draft })
  await f.request('haiku')
  expect(observed).toEqual(['haiku', 'haiku'])
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([]) // a draft is a person's; nothing was typed, so no restart
})

test('a mismatched manifest still permits a transcript-confirmed switch and warns about restart', async () => {
  const f = setup()
  writeFileSync(join(f.path, '..', '.cc-agent.json'), JSON.stringify({ tmux_session: 'other', model_override: 'previous' }))
  f.ctx.send = () => f.record('Haiku 5.5')
  await f.request('haiku')
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-haiku-5-5（設定檔沒寫進去：主對話的 .cc-agent.json 不符，重開後會回到原本的模型）'])
  expect(f.keys).toEqual(['/model haiku', 'Enter'])
  expect(f.restarts).toEqual([])
  expect(f.override()).toBe('previous')
})

test('a malformed manifest and a blocked input report both causes', async () => {
  const f = setup()
  f.ctx.pane = draft
  const path = join(f.path, '..', '.cc-agent.json')
  writeFileSync(path, '{')
  await f.request('haiku')
  expect(f.messages).toEqual([expect.stringMatching(/^沒換成：設定檔寫不進去（.+），也沒辦法直接換：輸入框已有文字$/)])
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([])
  expect(readFileSync(path, 'utf8')).toBe('{')
})

test('a model picker tap with a missing manifest and absent main gets one reply and zero restarts', async () => {
  const session = process.env.CHANNEL_BOT_TMUX_SESSION
  process.env.CHANNEL_BOT_TMUX_SESSION = 'picker-test'
  try {
    const control = await import('./channel-bot-control.ts?missing-picker-manifest') as typeof import('./channel-bot-control.ts')
    const f = setup(), path = join(f.path, '..', '.cc-agent.json')
    unlinkSync(path)
    let restarts = 0
    control.configureMainModel(() => null, new MainPaneBinding('picker-test'), path, e => { throw e }, async () => { restarts++; return 'test restart' }, { idleMs: 50, pollMs: 5 })
    const buttons: string[] = []
    await control.handleControlSlash('/model', '', async (_text, options) => {
      for (const row of options?.keyboard ?? []) buttons.push(...row.map(button => button.callback_data))
    })
    expect(buttons.length).toBeGreaterThanOrEqual(2)
    expect(await control.handleCallbackData(buttons[1]!, '', async text => { f.messages.push(text) })).toBe(true)
    for (let i = 0; i < 100 && f.messages.length < 2; i++) await Bun.sleep(10) // the result follows the notice
    expect(f.messages).toEqual([expect.stringMatching(/^主對話現在不在（正在重開），起來後自動換成 .+，做完回報$/),
      expect.stringMatching(/^沒換成：設定檔寫不進去（.*ENOENT.*），也沒辦法直接換：主對話等了 .+都沒起來$/)])
    expect(restarts).toBe(0)
  } finally {
    if (session === undefined) delete process.env.CHANNEL_BOT_TMUX_SESSION
    else process.env.CHANNEL_BOT_TMUX_SESSION = session
  }
})

test('a passive watch and TG arriving on the limit share the one stop, then type once at the empty prompt', async () => {
  const f = setup()
  f.ctx.pane = limit
  f.ctx.press = () => { f.ctx.pane = idle }
  f.ctx.send = () => f.record('Opus 5.5')
  await Promise.all([f.ctl.poll(), f.request()])
  expect(f.keys).toEqual(['Enter', '/model opus', 'Enter'])
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-opus-5-5'])
  expect(f.override()).toBe('claude-opus-5-5')
})

test('only a dialog naming the requested model is confirmed, once even when it stays up', async () => {
  const f = setup()
  f.ctx.send = () => { f.ctx.pane = confirm('Opus 5.5') }
  f.ctx.press = () => f.record('Opus 5.5')
  await f.request()
  expect(f.keys).toEqual(['/model opus', 'Enter', 'Enter'])
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-opus-5-5'])
  for (const pane of [confirm('Sonnet 5.5'), confirm('Opus 5.5 (1m context)'), snap(confirm('Opus 5.5').visible.replace('Yes, switch to Opus 5.5', 'Yes, switch to Sonnet 5.5')),
    snap('Switch model?\n❯ 1. Yes\n  2. No, go back')]) {
    const g = setup()
    g.ctx.send = () => { g.ctx.pane = pane }
    await g.request()
    expect(g.keys).toEqual(['/model opus', 'Enter'])
    expect(g.messages).toEqual([restarted('opus')])
  }
})

test('old matching history and a line in scrollback cannot confirm the switch or replace the saved choice', async () => {
  const f = setup(); f.record('Opus 5.5', new Date(Date.now() - 20)); await f.ctl.poll()
  f.ctx.send = () => { f.ctx.pane = snap('❯ /model opus\n  Set model to Opus 5.5\n' + idle.visibleAnsi); f.record('Haiku 5.5') }
  await f.request()
  expect(f.messages).toEqual([restarted('opus')])
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.restarts).toEqual(['opus'])
  expect(f.override()).toBe('opus')
})

test('a preexisting confirm or tmux copy mode never receives a key', async () => {
  for (const pane of [confirm('Opus 5.5'), { ...idle, inMode: true }]) {
    const f = setup(); f.ctx.pane = pane; await f.ctl.poll(); await f.request()
    expect(f.keys).toEqual([]); expect(f.messages).toHaveLength(1)
  }
  expect(modelScreen(snap(confirm('Opus 5.5').visible + '\n  Enter to confirm · Esc to cancel')).target).toBe('Opus 5.5')
  expect(modelScreen(idle).kind).toBe('idle')
  expect(modelScreen(draft).kind).toBe('blocked')
})

test('restoring an old matching transcript record after submission cannot produce a success reply', async () => {
  const f = setup()
  f.ctx.send = () => f.record('Opus 5.5', new Date('2020-01-01'))
  await f.request()
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.messages).toEqual([restarted('opus')])
  expect(f.override()).toBe('opus')
})

test('fresh success from the same main after inode replacement confirms the submitted command', async () => {
  const f = setup()
  f.ctx.send = () => { renameSync(f.path, f.path + '.old'); f.record('Opus 5.5') }
  await f.request()
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-opus-5-5'])
  expect(f.keys).toEqual(['/model opus', 'Enter'])
})

test('startup never sends keys, including on a real quota menu and old options above Help', async () => {
  const help = snap(limit.visible.replace('Enter to confirm · Esc to cancel', '─────────────────────────────────\n   Help\n   Esc to cancel'))
  for (const screen of [limit, help, idle, draft, confirm('Opus 5.5'), snap(fixture('cc-05-model.ansi'))]) {
    const f = setup(); f.ctx.pane = screen
    await f.ctl.poll()
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('previous')
  }
  const f = setup(); f.ctx.pane = help; await f.request()
  expect(f.keys).toEqual([])
  expect(f.messages.at(-1)).toEqual(kept('opus'))
  f.ctx.bound = false
  expect(await f.ctl.dismissLimit()).toBe('unbound')
})

test('box drawing in a draft, wrapped or visibly truncated model choices never receive Enter', async () => {
  const f = setup(); f.ctx.pane = snap(fixture('cc-03-typed.ansi').replace('hello there', '│'))
  await f.request()
  expect(f.keys).toEqual([])
  for (const s of [confirm('Opus 4.6').visible.replace('Yes, switch to Opus 4.6', 'Yes, switch to Opus 4.6\n        (1M context)'),
    confirm('Opus…').visible, confirm('Opus 4.6').visible.replace('Switching to Opus 4.6', 'Switching to Opus\n   4.6')]) {
    const g = setup(); g.ctx.send = () => { g.ctx.pane = snap(s) }
    await g.request()
    expect(g.keys).toEqual(['/model opus','Enter'])
    expect(g.messages.at(-1)).toEqual(restarted('opus'))
  }
})

test('/model is typed into a running turn at once after its receipt, the turn keeps running', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = () => f.record('Fable 5.2')
  const notices: string[] = []
  const result = await f.ctl.command('/model claude-fable-5-2', async text => { notices.push(text) })
  expect(result).toBe('✅ 主對話已切換為 claude-fable-5-2')
  expect(notices).toEqual(['正在換成 claude-fable-5-2'])
  expect(f.keys).toEqual(['/model claude-fable-5-2', 'Enter'])
  expect(f.restarts).toEqual([])
  expect(f.override()).toBe('claude-fable-5-2')
})

test('/model goes in even when other messages are queued in the running turn', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.pane = queued('look at this')
  f.ctx.send = () => f.record('Fable 5.2')
  expect(await f.ctl.command('/model ' + fable, async () => {})).toBe('✅ 主對話已切換為 ' + fable)
  expect(f.keys).toEqual(['/model ' + fable, 'Enter']) // never Esc: the running turn is not cut
})

test('a failed attempt is reported and tried again, then succeeds', async () => {
  const f = setup(undefined, undefined, 2000, 3)
  let attempts = 0
  f.ctx.send = () => { if (++attempts === 2) f.record('Opus 5.5') }
  const notices: string[] = []
  const result = await f.ctl.command('/model opus', async text => { notices.push(text) })
  expect(result).toBe('✅ 主對話已切換為 claude-opus-5-5')
  expect(attempts).toBe(2)
  expect(notices).toEqual(['正在換成 opus', expect.stringMatching(/^第 1 次沒成功（.+），自己再試一次$/)]) // one receipt per request
  expect(f.restarts).toEqual([])
})

const rateLimit = "API error: 429 This request would exceed your account's rate limit. Please try again later"
function recordModelOutput(path: string, value: string, output: string, extra = {}) {
  const row = { type: 'user', sessionId: 'main', timestamp: new Date().toISOString(), ...extra }
  const command = `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${value}</command-args>`
  for (const content of [command, `<local-command-stdout>${output}</local-command-stdout>`]) {
    appendFileSync(path, JSON.stringify({ ...row, message: { content } }) + '\n')
  }
}
const recordRefusal = (path: string, value: string, reason = rateLimit, extra = {}) =>
  recordModelOutput(path, value, reason + ' · model not changed', extra)

const quotaRefusal = 'Claude Code 因額度拒絕 /model（' + rateLimit + ' · model not changed）'
function refusedSwitch(replyModel?: string | null) {
  const f = setup(undefined, undefined, 400, 3)
  const manifest = join(f.path, '..', '.cc-agent.json')
  const argv: string[][] = []
  writeFileSync(manifest, JSON.stringify({ tmux_session: 'bot', model: 'sonnet', model_override: 'previous' }))
  const io = (f.ctl as any).io
  io.verifyMs = 120
  io.restart = async () => {
    f.restarts.push(f.override())
    const plan = await buildLaunch(manifest, { home: join(f.path, '..'), env: {}, dry: true })
    argv.push(plan.argv)
    const model = plan.argv[plan.argv.indexOf('--model') + 1]!
    f.ctx.pid++
    launch(f, model, Date.now())
    if (replyModel !== null) {
      await Bun.sleep(2)
      answer(f, replyModel ?? model, Date.now())
    }
  }
  f.ctx.send = command => recordRefusal(f.path, command.slice(7))
  return { ...f, manifest, argv }
}

test('CC-REFUSED: Claude Code can append just the refusal stdout after the keys', async () => {
  const f = refusedSwitch()
  f.ctx.send = () => {
    const content = '<local-command-stdout>' + rateLimit + ' · model not changed</local-command-stdout>'
    appendFileSync(f.path, JSON.stringify({ type: 'user', sessionId: 'main', timestamp: new Date().toISOString(), message: { content } }) + '\n')
  }
  await f.request()
  expect(f.messages).toEqual([quotaRefusal + '，已用重開換成 opus。'])
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.restarts).toEqual(['opus'])
  expect(f.override()).toBe('opus')
})

for (const [value, prior] of [['opus', 'previous'], ['haiku', undefined], ['sonnet', 'previous'], ['claude-sonnet-5-5', 'previous']] as const) {
  test(`CC-REFUSED: /model ${value} keeps the selection, restarts once with its --model and reports the confirmed reply`, async () => {
    const f = refusedSwitch()
    const { manifest } = f
    writeFileSync(manifest, JSON.stringify({ tmux_session: 'bot', model: 'sonnet', model_override: prior }))
    f.ctx.send = () => {
      recordRefusal(f.path, value)
      const m = JSON.parse(readFileSync(manifest, 'utf8'))
      writeFileSync(manifest, JSON.stringify({ ...m, other: 'edited during switch' }))
    }
    const notices: string[] = []
    const result = await f.ctl.command('/model ' + value, async text => { notices.push(text) })
    expect({ result, notices, keys: f.keys, restarts: f.restarts, override: f.override() }).toEqual({
      result: quotaRefusal + '，已用重開換成 ' + value + '。',
      notices: ['正在換成 ' + value], keys: ['/model ' + value, 'Enter'], restarts: [value], override: value,
    })
    expect(JSON.parse(readFileSync(manifest, 'utf8')).other).toBe('edited during switch')
    expect(f.argv).toHaveLength(1)
    const args = f.argv[0]!
    expect(args.filter(arg => arg === '--model')).toHaveLength(1)
    expect(args[args.indexOf('--model') + 1]).toBe(value)
    expect(f.ctl.observed()).toMatchObject({ id: value, source: 'reply' })
  })
}

test('CC-REFUSED: another cause and a newer override both survive the refusal', async () => {
  const f = setup()
  f.ctx.send = () => {
    writeFileSync(join(f.path, '..', '.cc-agent.json'), JSON.stringify({ model: 'sonnet', model_override: 'newer' }))
    recordRefusal(f.path, 'opus', 'Error: Model unavailable for this account')
  }
  await f.request()
  expect(f.messages).toEqual(['Claude Code 拒絕 /model（Error: Model unavailable for this account · model not changed），設定檔已改為 newer，未重開。'])
  expect(f.override()).toBe('newer')
  expect(f.restarts).toEqual([])
})

test('CC-REFUSED: a local command with no reason reports only what Claude Code said', async () => {
  const f = refusedSwitch()
  f.ctx.send = () => {
    const timestamp = new Date().toISOString()
    const command = '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'
    const rows = [
      { type: 'user', uuid: 'cmd', message: { content: [{ type: 'text', text: command }] } },
      { type: 'system', subtype: 'local_command', level: 'error', parentUuid: 'cmd', content: '<local-command-stdout>model not changed</local-command-stdout>' },
    ]
    for (const row of rows) appendFileSync(f.path, JSON.stringify({ ...row, timestamp, sessionId: 'main' }) + '\n')
  }
  await f.request()
  expect(f.messages).toEqual(['Claude Code 拒絕 /model（model not changed），已用重開換成 opus。'])
  expect(f.override()).toBe('opus')
  expect(f.restarts).toEqual(['opus'])
})

test('CC-REFUSED: old, unrelated and sidechain refusals do not cancel a successful switch', async () => {
  const f = setup()
  recordRefusal(f.path, 'opus')
  f.ctx.send = () => {
    recordRefusal(f.path, 'haiku')
    recordRefusal(f.path, 'opus', rateLimit, { isSidechain: true })
    recordRefusal(f.path, 'opus', rateLimit, { sessionId: 'sibling' })
    recordRefusal(f.path, 'opus', rateLimit, { agentId: 'lane' })
    f.record('Opus 5.5')
  }
  await f.request()
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-opus-5-5'])
  expect(f.override()).toBe('claude-opus-5-5')
})

test('CC-REFUSED: restart waits for the running turn to finish without typing again', async () => {
  const f = refusedSwitch()
  const typed = Promise.withResolvers<void>()
  f.ctx.busy = true
  f.ctx.send = () => { recordRefusal(f.path, 'opus'); typed.resolve() }
  const done = f.request()
  await typed.promise
  await Bun.sleep(40)
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.override()).toBe('opus')
  expect(f.restarts).toEqual([])
  f.ctx.busy = false
  await done
  expect(f.restarts).toEqual(['opus'])
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.messages).toEqual([quotaRefusal + '，已用重開換成 opus。'])
})

test('CC-REFUSED: an idle fallback menu can be restarted without pressing its choices', async () => {
  const f = refusedSwitch()
  f.ctx.send = () => {
    recordRefusal(f.path, 'opus')
    f.ctx.pane = snap(fixture('refusal-fallback-2.txt'))
  }
  await f.request()
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.restarts).toEqual(['opus'])
  expect(f.messages).toEqual([quotaRefusal + '，已用重開換成 opus。'])
})

test('CC-REFUSED: a replacement launched with opus but answering with Fable reports the mismatch', async () => {
  const f = refusedSwitch('claude-fable-5-2')
  await f.request()
  expect(f.restarts).toEqual(['opus'])
  expect(f.messages).toEqual([quotaRefusal + '，已重開，但主對話實際使用 claude-fable-5-2，與選的 opus 不符。'])
  expect(f.override()).toBe('opus')
})

test('CC-REFUSED: a matching launch argument and an old answer in a resumed transcript do not confirm the model', async () => {
  const f = refusedSwitch(null)
  answer(f, 'opus', Date.now() - 1000)
  await f.request()
  expect(f.restarts).toEqual(['opus'])
  expect(f.messages).toEqual([quotaRefusal + '，已重開，尚無新回話可確認是否使用 opus。'])
})

test('CC-REFUSED: the restart error is reported once and the choice remains saved', async () => {
  const f = refusedSwitch()
  ;(f.ctl as any).io.restart = async () => { f.restarts.push(f.override()); throw Error('wrapper unavailable') }
  await f.request()
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.restarts).toEqual(['opus'])
  expect(f.messages).toEqual([quotaRefusal + '，強制重開失敗：wrapper unavailable'])
  expect(f.override()).toBe('opus')
})

test('CC-REFUSED: if the original PID stays registered its answers cannot verify a restart', async () => {
  const f = refusedSwitch()
  ;(f.ctl as any).io.restart = async () => {
    f.restarts.push(f.override())
    await Bun.sleep(2)
    answer(f, 'opus', Date.now())
  }
  await f.request()
  expect(f.restarts).toEqual(['opus'])
  expect(f.messages).toEqual([quotaRefusal + '，已要求重開，等候逾時仍未看到新的主對話。'])
})

test('a draft in the input box is not retried and gets no restart while busy', async () => {
  const f = setup(undefined, undefined, 2000, 3)
  f.ctx.busy = true
  f.ctx.pane = draft
  const notices: string[] = []
  const result = await f.ctl.command('/model opus', async text => { notices.push(text) })
  expect(result).toEqual(saved('opus'))
  expect(notices).toEqual(['正在換成 opus'])
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([])
})

test('a busy main whose switch never shows proof keeps the saved choice and is not restarted', async () => {
  const f = setup(undefined, undefined, 2000, 2)
  f.ctx.busy = true
  const notices: string[] = []
  const result = await f.ctl.command('/model opus', async text => { notices.push(text) })
  expect(result).toEqual(expect.stringMatching(/^已記下：opus（之後重開也會用）。直接換 2 次都沒成功（.+）；它還在跑這個回合，沒替它重開。$/))
  expect(notices).toEqual(['正在換成 opus', expect.stringMatching(/^第 1 次沒成功/)])
  expect(f.keys).toEqual(['/model opus', 'Enter', '/model opus', 'Enter'])
  expect(f.restarts).toEqual([])
  expect(f.override()).toBe('opus')
})

test('a session change during capture rechecks the new screen before typing', async () => {
  const sessions: string[] = []
  const f = setup(session => {
    sessions.push(session)
    if (session === 'cleared') return draft
    f.ctx.sessionId = 'cleared'
    return idle
  })
  await f.request()
  expect(sessions).toEqual(['main', 'cleared', 'cleared']) // recheck after delivering the receipt
  expect(f.keys).toEqual([])
  expect(f.messages[0]).toEqual(kept('opus'))
})

test('verification after /clear reads only the new session and never sends /model again', async () => {
  for (const newProof of [true, false]) {
    const f = setup()
    f.ctx.send = () => {
      f.record('Opus 5.5')
      f.ctx.sessionId = 'cleared'
      if (newProof) f.record('Opus 5.5')
    }
    await f.request()
    expect(f.messages[0]).toEqual(newProof ? '✅ 主對話已切換為 claude-opus-5-5' : restarted('opus'))
    expect(f.keys).toEqual(['/model opus', 'Enter'])
    expect(f.override()).toBe(newProof ? 'claude-opus-5-5' : 'opus')
  }
})

test('a restarted TUI or a different pane cannot verify even a matching record from the same session', async () => {
  for (const change of ['pid', 'pane']) {
    const f = setup()
    f.ctx.send = () => {
      f.record('Opus 5.5')
      if (change === 'pid') f.ctx.pid++
      else f.ctx.pane = { ...idle, paneId: '%8' }
    }
    await f.request()
    expect(f.messages[0]).toEqual(restarted('opus'))
    expect(f.keys).toEqual(['/model opus', 'Enter'])
    expect(f.override()).toBe('opus')
  }
})

test('synchronized input refuses before the receipt or before a later confirmation', async () => {
  const f = setup()
  f.ctx.pane = { ...idle, synchronized: true }
  await f.request()
  expect(await f.ctl.dismissLimit()).toBe('synchronized')
  expect(f.keys).toEqual([])
  expect(f.messages).toEqual([kept('opus')])
  const g = setup()
  g.ctx.send = () => { g.ctx.pane = { ...confirm('Opus 5.5'), synchronized: true } }
  await g.request()
  expect(g.messages).toEqual([restarted('opus')])
  expect(g.keys).toEqual(['/model opus', 'Enter'])
})

const queued = (cmd: string) => snap([
  '❯ ' + cmd, '  ⎿  Queued · ctrl+x ctrl+s to send now', '✶ Working…',
  '─'.repeat(70), '\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m', '─'.repeat(70), 'esc to interrupt',
].join('\n'))

function enqueue(f: ReturnType<typeof setup>, cmd: string) {
  f.ctx.pane = queued(cmd)
  appendFileSync(f.path, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: 'main', content: cmd }) + '\n')
}

test('2.1.332 can show a mid-turn model toast without a queue or transcript receipt', async () => {
  const f = setup(), target = 'claude-fable-5-2'
  f.ctx.busy = true
  f.ctx.send = () => { f.ctx.pane = confirm('Fable 5.2') }
  const toast = 'Set model to Fable 5.2 and saved as your default for new sessions'
  f.ctx.press = () => {
    f.ctx.pane = snap([toast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n'))
  }
  const result = await f.ctl.command('/model ' + target, async (_text, wait) => { expect(wait).toBeUndefined() })
  expect(result).toBe('✅ 主對話已切換為 ' + target)
  expect(f.restarts).toEqual([])
  expect(readFileSync(f.path, 'utf8')).toBe('')
  expect(f.keys).toEqual(['/model ' + target, 'Enter', 'Enter'])
  expect(f.override()).toBe(fable)
})

const fable = 'claude-fable-5-2'
const modelToast = 'Set model to Fable 5.2 and saved as your default for new sessions'

test('only a new matching toast from the submitted session confirms the model', async () => {
  const toast = (text: string) => snap([text, '─'.repeat(70), '❯ ', '─'.repeat(70)].join('\n'))
  for (const state of ['idle', 'stale', 'wrong session', 'wrong model']) {
    const f = setup()
    if (state === 'stale') f.ctx.pane = toast(modelToast)
    f.ctx.send = () => {
      expect(f.override()).toBe(fable)
      if (state === 'wrong session') f.ctx.sessionId = 'cleared'
      f.ctx.pane = toast(state === 'wrong model' ? 'Set model to Opus 5.5' : modelToast)
    }
    await f.request(fable)
    expect(f.messages).toEqual([state === 'idle' ? '✅ 主對話已切換為 ' + fable : restarted(fable)])
    expect(f.restarts).toEqual(state === 'idle' ? [] : [fable])
  }
})

test('an identical toast is neutral until a second matching line appears after typing', async () => {
  const toast = (output: string) => snap([output, '─'.repeat(70), '❯ ', '─'.repeat(70)].join('\n'))
  let postTypeReads = 0
  const f = setup(() => {
    if (!f.keys.length) return toast(modelToast)
    return toast(++postTypeReads === 1 ? modelToast : [modelToast, '❯ /model ' + fable, modelToast].join('\n'))
  })
  await f.request(fable)
  expect(postTypeReads).toBe(2)
  expect(f.messages).toEqual(['✅ 主對話已切換為 ' + fable])
  expect(f.restarts).toEqual([])
})

test('a new command/receipt pair can replace an identical old toast on a full pane', async () => {
  const toast = (output: string) => snap([output, '─'.repeat(70), '❯ ', '─'.repeat(70)].join('\n'))
  const f = setup()
  f.ctx.pane = toast(modelToast)
  f.ctx.send = command => { f.ctx.pane = toast('❯ ' + command + '\n' + modelToast) }
  await f.request(fable)
  expect(f.messages).toEqual(['✅ 主對話已切換為 ' + fable])
  expect(f.restarts).toEqual([])
})

test('exposing an older toast as the last line after submission still needs fresh proof', async () => {
  const toast = (output: string) => snap([output, '─'.repeat(70), '❯ ', '─'.repeat(70)].join('\n'))
  const f = setup()
  f.ctx.pane = toast(modelToast + '\nold output')
  f.ctx.send = () => { f.ctx.pane = toast(modelToast) }
  await f.request(fable)
  expect(f.messages).toEqual([restarted(fable)])
  expect(f.restarts).toEqual([fable])
})

function modelExchange(path: string, model: string, ref: string, at: number, sid = 'main') {
  const append = (r: object) => appendFileSync(path, JSON.stringify({ sessionId: sid, ...r }) + '\n')
  append({ type: 'api-request', querySource: 'repl_main_thread', id: ref, params: { model }, timestamp: new Date(at).toISOString() })
  return () => append({ type: 'assistant', requestRef: ref, message: { role: 'assistant', model },
    timestamp: new Date(Math.max(at, Date.now())).toISOString() })
}

test('a mid-turn /model is confirmed by its toast and the machine default is restored', async () => {
  const f = setup()
  const dir = mkdtempSync(join(tmpdir(), 'mid-turn-settings-')), settings = join(dir, 'settings.json')
  writeFileSync(settings, JSON.stringify({ model: 'opus', theme: 'dark' }))
  const config = process.env.CLAUDE_CONFIG_DIR, scope = process.env.CHANNEL_BOT_MODEL_SCOPE
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CHANNEL_BOT_MODEL_SCOPE = 'session'
  try {
    const { configureMainModel, forwardSharedTuiSlash } = await import('./channel-bot-control.ts?mid-turn-default') as typeof import('./channel-bot-control.ts')
    const binding = new MainPaneBinding('')
    const keys: string[] = []
    binding.look = async () => f.ctx.pane
    binding.sendKeys = async (_id, ...k) => {
      keys.push(...k)
      if (k[0] === '/model ' + fable) f.ctx.pane = confirm('Fable 5.2')
      else {
        // Claude Code 2.1.332: Enter on the dialog saves the machine default and shows the toast; the turn runs on.
        writeFileSync(settings, JSON.stringify({ model: fable, theme: 'light' }))
        f.ctx.pane = snap([modelToast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n'))
      }
    }
    configureMainModel(() => ({ pid: 101, paneId: '%7', sessionId: 'main', transcript: f.path, busy: true }),
      binding, join(f.path, '..', '.cc-agent.json'), e => { throw e })
    const replies: string[] = []
    await forwardSharedTuiSlash('/model ' + fable, process.env.CHANNEL_BOT_TMUX_SESSION ?? '', async (text, opts) => {
      expect(opts?.wait).toBeUndefined()
      replies.push(text)
    })
    for (let i = 0; i < 100 && replies.length < 2; i++) await Bun.sleep(10)
    expect(replies).toEqual(['正在換成 ' + fable, '✅ 主對話已切換為 ' + fable])
    expect(keys).toEqual(['/model ' + fable, 'Enter', 'Enter'])
    expect(f.override()).toBe(fable)
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ model: 'opus', theme: 'light' })
  } finally {
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = config
    if (scope === undefined) delete process.env.CHANNEL_BOT_MODEL_SCOPE
    else process.env.CHANNEL_BOT_MODEL_SCOPE = scope
  }
})

test('a running turn gets /model with a plain receipt, no button', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = () => f.record('Fable 5.2')
  const notices: Array<string | undefined> = []
  const result = await f.ctl.command('/model ' + fable, async (text, wait) => { notices.push(text); expect(wait).toBeUndefined() })
  expect(result).toBe('✅ 主對話已切換為 ' + fable)
  expect(notices).toEqual(['正在換成 ' + fable])
  expect(f.keys).toEqual(['/model ' + fable, 'Enter'])
})

test('a matching exchange without a press cannot verify an ordinary /model request', async () => {
  const f = setup()
  f.ctx.send = () => modelExchange(f.path, fable, 'without-press', Date.now() + 1)()
  await f.request(fable)
  expect(f.messages[0]).toEqual(restarted(fable))
  expect(f.restarts).toEqual([fable])
  expect(f.override()).toBe(fable)
})

function clearInto(f: ReturnType<typeof setup>) {
  f.ctx.sessionId = 'cleared'
  const at = new Date().toISOString()
  const rows = [
    { type: 'user', uuid: 'cmd', message: { content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' } },
    { type: 'system', subtype: 'local_command', level: 'info', parentUuid: 'cmd', content: '<local-command-stdout></local-command-stdout>' },
  ]
  writeFileSync(join(f.path, '..', 'cleared.jsonl'), rows.map(r => JSON.stringify({ ...r, timestamp: at, sessionId: 'cleared' })).join('\n') + '\n')
  f.ctx.pane = idle
  f.ctx.busy = false
}

test('a /clear queued behind a running turn is released with Esc at once and needs the new session’s output', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  f.ctx.press = k => { if (k === 'Escape') clearInto(f) }
  const notices: string[] = []
  const result = await f.ctl.command('/clear', async text => { notices.push(text) })
  expect(result).toBe('✅ 主對話已清除')
  expect(notices).toEqual([])
  expect(f.keys).toEqual(['/clear', 'Enter', 'Escape'])
})

test('a /clear already waiting in the queue is released, not typed a second time', async () => {
  const f = setup()
  f.ctx.busy = true
  enqueue(f, '/clear')
  f.ctx.press = k => { if (k === 'Escape') clearInto(f) }
  expect(await f.ctl.command('/clear', async () => {})).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['Escape'])
})

test('a /clear queued with other messages (no readable label) still gets Esc after 1.5 s', async () => {
  const f = setup(undefined, undefined, 4000)
  f.ctx.busy = true
  const label = '  ⎿  Queued · ctrl+x ctrl+s to send now'
  f.ctx.send = () => {
    f.ctx.pane = snap(['❯ /compact', label, '❯ /clear', label, '✶ Working…', '─'.repeat(70),
      '\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m', '─'.repeat(70), 'esc to interrupt'].join('\n'))
  }
  f.ctx.press = k => { if (k === 'Escape') clearInto(f) }
  expect(await f.ctl.command('/clear', async () => {})).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', 'Escape'])
})

test('Joey TG 9023: a /clear overtaken after Esc by a queued background notification gets Esc again at once', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  let n = 0
  f.ctx.press = k => {
    if (k !== 'Escape') return
    if (++n === 1) {
      // Nestor 12-06 07:09: the turn ended, but the task notification queued ahead of /clear started a new one.
      const at = new Date(Date.now() + 20).toISOString()
      appendFileSync(f.path, JSON.stringify({ type: 'user', sessionId: 'main', timestamp: at, message: { content: '<task-notification>done</task-notification>' } }) + '\n')
      appendFileSync(f.path, JSON.stringify({ type: 'api-request', sessionId: 'main', timestamp: at }) + '\n')
    } else clearInto(f)
  }
  const started = Date.now()
  expect(await f.ctl.command('/clear', async () => {})).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', 'Escape', 'Escape'])
  expect(Date.now() - started).toBeLessThan(600) // well inside one verify window, not after it
})

test('after Esc, no second Esc unless the old conversation really took another request', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  const result = await f.ctl.command('/clear', async () => {})
  expect(result).not.toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', 'Escape'])
})

test('/effort runs in a running turn at once; /codex:setup still waits for the turn with its button', async () => {
  for (const [command, output] of [['/effort high', 'Set effort level to high'], ['/codex:setup --enable-review-gate', 'Review gate enabled']]) {
    const f = setup(); f.ctx.busy = true
    let button: ControlWait | undefined
    f.ctx.send = cmd => {
      const [name, args] = cmd.split(' ')
      const timestamp = new Date().toISOString()
      for (const content of [
        '<command-name>' + name + '</command-name><command-message>' + name.slice(1) + '</command-message><command-args>' + args + '</command-args>',
        '<local-command-stdout>' + output + '</local-command-stdout>',
      ]) appendFileSync(f.path, JSON.stringify({ type: 'user', timestamp, sessionId: 'main', message: { content } }) + '\n')
    }
    const result = await f.ctl.command(command, async (_text, wait) => { button = wait; f.ctx.busy = false })
    expect(result).toContain('✅')
    if (command.startsWith('/effort')) expect(button).toBeUndefined()
    else expect(button!.press()).toBe(false)
    expect(f.keys).toEqual([command, 'Enter'])
  }
})

test('an effort confirmation only accepts the level named by that command', async () => {
  for (const target of ['high', 'low']) {
    const f = setup()
    f.ctx.send = () => { f.ctx.pane = snap(['─'.repeat(70), 'Change effort level?',
      '❯ 1. Yes, switch to ' + target, '  2. No, go back', 'Enter to confirm · Esc to cancel'].join('\n')) }
    const result = await f.ctl.command('/effort high', async () => {})
    expect(f.keys).toEqual(target === 'high' ? ['/effort high', 'Enter', 'Enter'] : ['/effort high', 'Enter'])
    expect(result).toContain('沒執行')
  }
})

test('restart preserves a scope warning; an invalid argument is refused without a restart', async () => {
  const f = setup(undefined, () => () => '。無法還原整機的模型預設。', 50)
  // typed into an idle main and never confirmed: the one case that is restarted
  await f.request('claude-fable-5-2')
  expect(f.messages[0]).toEqual(expect.stringMatching(/^直接換沒成功（.+），已強制重開：開起來就用 claude-fable-5-2。無法還原整機的模型預設。$/))
  f.ctx.send = () => { throw Error('tmux failed') }
  await f.request('haiku') // the keys never went in: kept, not restarted
  expect(f.messages[1]).toEqual(expect.stringMatching(/^已記下：haiku（開起來就用）。直接換沒成功（.+），沒替它重開。無法還原整機的模型預設。$/))
  f.ctx.unidentified = true // an unresolved target is waited for, then kept
  await f.request('opus')
  expect(f.messages[2]).toEqual(kept('opus'))
  await f.request('bad value')
  expect(f.restarts).toEqual([fable])
  expect(f.override()).toBe('opus')
  expect(f.messages[3]).toBe('沒送：模型代號無效（bad value）')
})

test('a second connector request while one runs is acknowledged and runs right after it', async () => {
  const control = await import('./channel-bot-control.ts?model-clear') as typeof import('./channel-bot-control.ts')
  const f = setup()
  const binding = new MainPaneBinding('')
  binding.look = async () => idle
  let second: Promise<boolean> | undefined
  const replies: string[] = []
  // Both receipts are appended after their respective commands, but Claude can timestamp them alike.
  const receiptAt = new Date()
  binding.sendKeys = async (_pane, cmd) => {
    if (cmd === '/model opus' && !second) second = control.handleControlSlash('/model haiku', '', async reply => { replies.push(reply) })
    f.record(cmd === '/model opus' ? 'Opus 5.5' : 'Haiku 5.5', receiptAt)
  }
  control.configureMainModel(() => ({ sessionId: 'main', pid: 101, transcript: f.path }), binding, join(f.path, '..', '.cc-agent.json'), e => { throw e })
  const first: string[] = []
  setSystemTime(receiptAt)
  try {
    await control.handleControlSlash('/model opus', '', async reply => { first.push(reply) })
    await second
    for (let i = 0; i < 100 && replies.length < 3; i++) await Bun.sleep(20)
    expect(first).toEqual(['正在換成 opus', '✅ 主對話已切換為 claude-opus-5-5'])
    expect(replies).toEqual(['前一個指令還在做，做完接著做 /model haiku', '正在換成 haiku', '✅ 主對話已切換為 claude-haiku-5-5'])
  } finally { setSystemTime() }
})

test('a mid-turn /effort is proven by its toast (2.1.332 writes no transcript record mid-turn)', async () => {
  const f = setup()
  f.ctx.busy = true
  const toast = 'Set effort level to low (saved as your default for new sessions): Quick, straightforward implementation with minimal overhead'
  f.ctx.send = () => { f.ctx.pane = snap([toast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n')) }
  const notices: string[] = []
  expect(await f.ctl.command('/effort low', async text => { notices.push(text) })).toBe('✅ 已執行 /effort low：' + toast)
  expect(notices).toEqual(['正在執行 /effort low'])
  expect(f.keys).toEqual(['/effort low', 'Enter'])
})

test('a /clear that Esc put back into the input box is submitted once', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  f.ctx.press = k => {
    if (k === 'Escape') { f.ctx.busy = false; f.ctx.pane = snap(fixture('cc-03-typed.ansi').replace('hello there', '/clear')) }
    if (k === 'Enter') clearInto(f)
  }
  expect(await f.ctl.command('/clear', async () => {})).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', 'Escape', 'Enter'])
})

test('a main that comes back on the requested model (supervisor launched it with the saved choice) is confirmed without keys', async () => {
  const f = setup()
  f.ctx.bound = false
  const launchedWith = new Map<number, string>()
  ;(f.ctl as any).io.launched = (pid: number) => launchedWith.get(pid) ?? null
  const notices: string[] = []
  const done = f.ctl.command('/model claude-fable-5-2', async text => { notices.push(text) })
  await Bun.sleep(60)
  expect(f.override()).toBe('claude-fable-5-2')
  f.ctx.pid = 202; launchedWith.set(202, 'claude-fable-5-2') // the supervisor's restart used the override
  f.ctx.bound = true
  expect(await done).toBe('✅ 主對話已用 claude-fable-5-2 開起來')
  expect(notices).toEqual([away('claude-fable-5-2')])
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([])
})

test('a main that comes back booting (pane not tied yet, startup screen) is waited for, never restarted (12-01 21:25 三明治)', async () => {
  const f = setup(undefined, undefined, 3000, 3)
  f.ctx.bound = false
  f.ctx.send = () => f.record('Fable 5.2')
  const done = f.ctl.command('/model claude-fable-5-2', async () => {})
  await Bun.sleep(50)
  f.ctx.bound = true; f.ctx.pane = { ...idle, cmd: 'zsh' }      // registered, pane still a shell
  await Bun.sleep(150)
  f.ctx.pane = snap(fixture('cc-05-model.ansi'))                // a startup menu on screen
  await Bun.sleep(150)
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([])
  f.ctx.pane = idle                                             // booted
  expect(await done).toBe('✅ 主對話已切換為 claude-fable-5-2')
  expect(f.keys).toEqual(['/model claude-fable-5-2', 'Enter'])
  expect(f.restarts).toEqual([])
})

// ---- the model the main is on (Joey TG 8800, 12-01) ----
import { modelStatusLines, whenTaipei, type ObservedModel } from './model-control.ts'

const answer = (f: ReturnType<typeof setup>, model: string, at: number, more: Record<string, unknown> = {}) =>
  appendFileSync(join(f.path, '..', f.ctx.sessionId + '.jsonl'), JSON.stringify({ sessionId: f.ctx.sessionId, type: 'assistant', timestamp: new Date(at).toISOString(), message: { model, content: [] }, ...more }) + '\n')
function launch(f: ReturnType<typeof setup>, model: string, at: number) {
  ;(f.ctl as any).io.launched = () => model
  ;(f.ctl as any).io.startedAt = () => at
}

test('a main restarted on another model is named by its launch, then by its answers, never by the old /model record (12-01 三明治)', () => {
  const f = setup(), now = Math.floor(performance.timeOrigin) - 1000 // all of it happened before this daemon started
  answer(f, 'claude-opus-5-5', now - 9000)
  f.record('Opus 5.5', new Date(now - 8000))          // 15:29 the picker's Opus
  answer(f, 'claude-opus-5-5', now - 7000)
  f.ctx.pid = 202; launch(f, 'claude-fable-5-2', now - 5000) // 21:29 restarted with --model claude-fable-5-2
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'launch', at: now - 5000 })
  answer(f, 'claude-fable-5-2', now - 3000)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'reply', answered: now - 3000 })
  expect(f.override()).toBe('previous')                // an old record is display only: the manifest is not touched
})

test('an answer on another model than the one typed or launched is what the main is on (a fallback)', () => {
  const f = setup(), now = Date.now()
  launch(f, 'claude-fable-5-2', now - 5000)
  answer(f, 'claude-opus-4-8', now - 1000)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-opus-4-8', source: 'reply' })
})

test('a mid-turn switch is named at once; an answer already on its way does not undo it, the next one confirms it', async () => {
  const f = setup(), target = 'claude-fable-5-2'
  launch(f, 'claude-opus-5-5', Date.now() - 60_000)
  answer(f, 'claude-opus-5-5', Date.now() - 2000)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'reply' })
  f.ctx.busy = true
  f.ctx.send = () => { f.ctx.pane = confirm('Fable 5.2') }
  f.ctx.press = () => { f.ctx.pane = snap([modelToast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n')) }
  const asked = Date.now() - 500                        // the request of the answer that is still streaming
  expect(await f.ctl.command('/model ' + target, async () => {})).toBe('✅ 主對話已切換為 ' + target)
  expect(f.ctl.observed()).toMatchObject({ id: target, source: 'command' })
  appendFileSync(f.path, JSON.stringify({ sessionId: 'main', type: 'api-request', id: 'old', querySource: 'repl_main_thread', timestamp: new Date(asked).toISOString() }) + '\n')
  answer(f, 'claude-opus-5-5', Date.now() + 50, { requestRef: 'old' })
  expect(f.ctl.observed()).toMatchObject({ id: target, source: 'command' })
  appendFileSync(f.path, JSON.stringify({ sessionId: 'main', type: 'api-request', id: 'new', querySource: 'repl_main_thread', timestamp: new Date(Date.now() + 100).toISOString() }) + '\n')
  answer(f, target, Date.now() + 200, { requestRef: 'new' })
  expect(f.ctl.observed()).toMatchObject({ id: target, source: 'reply' })
})

test('after /clear the new conversation has no answer yet: the main is still on what this TUI last answered with', async () => {
  const f = setup(), now = Date.now()
  launch(f, 'claude-opus-5-5', now - 60_000)
  f.record('Fable 5.2', new Date(now - 4000))          // switched after the start
  answer(f, 'claude-fable-5-2', now - 3000)
  await f.ctl.poll()                                    // the daemon's 1 s watch reads it
  clearInto(f)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'reply' })
  f.ctx.pid = 303                                       // a restart is another TUI: its launch argument
  launch(f, 'claude-opus-5-5', now)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'launch' })
})

test('no registered main: nothing is named', () => {
  const f = setup()
  f.ctx.bound = false
  expect(f.ctl.observed()).toBeNull()
  expect(modelStatusLines(null, 'claude-fable-5-2', [])).toBe('目前模型：讀不到（主對話沒有登記，或它還沒有回過話）\n')
})

test('the picker lines say how the model is known, the manifest when it differs, and the open sub-agents', () => {
  const now = Date.UTC(2026, 11, 1, 15, 9, 9)           // 23:09 Taipei
  const at = Date.UTC(2026, 11, 1, 15, 8, 0), o = (source: ObservedModel['source'], id = 'claude-fable-5-2'): ObservedModel => ({ id, default: false, at, answered: at, source })
  expect(modelStatusLines(o('reply'), 'claude-fable-5-2', [], now)).toBe('目前模型：`claude-fable-5-2`（最近一則回話用的，23:08）\n')
  expect(modelStatusLines(o('command'), 'fable', [], now)).toBe('目前模型：`claude-fable-5-2`（23:08 換的，之後還沒有新的回話）\n')
  expect(modelStatusLines(o('launch'), null, [], now)).toBe('目前模型：`claude-fable-5-2`（23:08 啟動時指定的，之後還沒有回話）\n')
  expect(modelStatusLines(o('reply', 'claude-opus-5-5'), 'claude-fable-5-2[1m]', [], now)).toBe(
    '目前模型：`claude-opus-5-5`（最近一則回話用的，23:08）\n⚠️ 設定檔記的是 `claude-fable-5-2[1m]`，跟實際在跑的不一樣；下次重開會用設定檔的。\n')
  expect(modelStatusLines(o('reply'), 'claude-fable-5-2[1m]', [], now)).not.toContain('設定檔')
  // Joey TG 9078 (12-07): /model is the main's alone; open sub-agents are not listed
  expect(modelStatusLines(o('reply'), null, ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5-5'], now)).toBe('目前模型：`claude-fable-5-2`（最近一則回話用的，23:08）\n')
  expect(whenTaipei(Date.UTC(2026, 10, 28, 14, 21, 45), now)).toBe('11-28 22:21')
  expect(whenTaipei(Date.UTC(2026, 11, 1, 16, 5, 0), Date.UTC(2026, 11, 1, 16, 6, 0))).toBe('00:05')
})

test('Joey TG 9078: a switch receipt is about the main only, whatever models its open sub-agents run', async () => {
  const f = setup()
  ;(f.ctl as any).io.children = () => ['claude-opus-5-5', 'claude-opus-5-5']
  f.ctx.send = () => f.record('Fable 5.2')
  expect(await f.ctl.command('/model claude-fable-5-2', async () => {})).toBe('✅ 主對話已切換為 claude-fable-5-2')
  expect(f.ctl.status()).toMatchObject({ observed: { id: 'claude-fable-5-2' }, desired: 'claude-fable-5-2', children: ['claude-opus-5-5', 'claude-opus-5-5'] })
  ;(f.ctl as any).io.children = () => ['claude-fable-5-2']   // all on the new model: nothing to add
  f.ctx.send = () => f.record('Fable 5.2', new Date(Date.now() + 50))
  expect(await f.ctl.command('/model claude-fable-5-2', async () => {})).toBe('✅ 主對話已切換為 claude-fable-5-2')
  ;(f.ctl as any).io.children = () => { throw Error('unreadable') }
  expect(f.ctl.status().children).toEqual([])
})

// ---- /clear is typed once (12-01 23:10: it worked, was reported failed, and was typed again) ----
test('the registration is between two sessions right after /clear: it is waited out, one /clear, ✅', async () => {
  const f = setup(undefined, undefined, 2000, 3)
  f.ctx.send = () => {
    f.ctx.unidentified = true                           // the old session is gone, the new one not registered yet
    setTimeout(() => { clearInto(f); f.ctx.unidentified = false }, 150)
  }
  const notices: string[] = []
  expect(await f.ctl.command('/clear', async text => { notices.push(text) })).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter'])
  expect(notices).toEqual([])
})

test('a /clear whose proof was missed is not typed again once the TUI is on another session', async () => {
  const f = setup(undefined, undefined, 2000, 3)
  f.ctx.send = () => {                                  // the session changed; its transcript has no /clear output to read
    f.ctx.sessionId = 'cleared'
    writeFileSync(join(f.path, '..', 'cleared.jsonl'), '')
  }
  const notices: string[] = []
  expect(await f.ctl.command('/clear', async text => { notices.push(text) })).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter'])
  expect(notices).toEqual([])
})

test('a /clear that really did nothing is still tried again', async () => {
  const f = setup(undefined, undefined, 2000, 2)
  let typed = 0
  f.ctx.send = () => { if (++typed === 2) clearInto(f) }
  const notices: string[] = []
  expect(await f.ctl.command('/clear', async text => { notices.push(text) })).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', '/clear', 'Enter'])
  expect(notices.length).toBe(1)
})

test('what the main was last seen on survives a daemon restart, for the same main process only', async () => {
  const f = setup(), now = Date.now()
  let file: unknown = null
  const io = (ctl: unknown) => (ctl as any).io
  io(f.ctl).load = () => file; io(f.ctl).save = (seen: unknown) => { file = JSON.parse(JSON.stringify(seen)) }
  launch(f, 'claude-opus-5-5', now - 60_000)
  f.ctx.send = () => f.record('Fable 5.2')
  expect(await f.ctl.command('/model claude-fable-5-2', async () => {})).toBe('✅ 主對話已切換為 claude-fable-5-2')
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'command' })
  expect(file).toMatchObject({ pid: 101, started: now - 60_000, model: { id: 'claude-fable-5-2' } })
  clearInto(f)                                          // the new conversation has no answer and no /model record
  // a new daemon: nothing in memory, the same TUI
  const again = (pid: number, started: number) => {
    const t = new MainModelTranscript(join(f.path, '..', '.cc-agent.json'), 'bot', join(f.path, '..', 'cleared.jsonl'), e => { throw e })
    return new MainModelControl({ ...io(f.ctl), main: () => ({ pid, sessionId: 'cleared', transcript: join(f.path, '..', 'cleared.jsonl'), busy: false }),
      launched: () => 'claude-opus-5-5', startedAt: () => started }, t)
  }
  expect(again(101, now - 60_000).observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'command' })
  expect(again(101, now - 1000).observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'launch' })  // the pid was reused by a later process
  expect(again(202, now - 60_000).observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'launch' }) // another process
  io(f.ctl).load = () => { throw Error('unreadable') }
  expect(again(101, now - 60_000).observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'launch' })
})

test('ps is asked once per main process, and the answer is read again only when the transcript changed', () => {
  const f = setup(), now = Date.now()
  let ps = 0
  ;(f.ctl as any).io.launched = () => { ps++; return 'claude-opus-5-5' }
  ;(f.ctl as any).io.startedAt = () => now - 60_000
  answer(f, 'claude-opus-5-5', now - 1000)
  for (let i = 0; i < 5; i++) expect(f.ctl.observed()).toMatchObject({ id: 'claude-opus-5-5', source: 'reply' })
  expect(ps).toBe(1)
  answer(f, 'claude-fable-5-2', now - 500)
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2', source: 'reply' })
  f.ctx.pid = 202
  expect(f.ctl.observed()).toMatchObject({ id: 'claude-fable-5-2' })
  expect(ps).toBe(2)
})
