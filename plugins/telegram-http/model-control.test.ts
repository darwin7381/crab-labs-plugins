import { WaitButtonUnavailable, type ControlWait } from './control-wait.ts'
import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MainModelControl, modelScreen } from './model-control.ts'
import { Registry } from './onsen-status.ts'
import { MainModelTranscript } from './model-transcript.ts'
import { MainPaneBinding, stripAnsi, type Snap } from './pane-look.ts'

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'test-fixtures/wo168', name), 'utf8')
const snap = (ansi: string): Snap => ({ cmd: '2.1.332', path: '.', inMode: false, paneId: '%7', visible: stripAnsi(ansi), visibleAnsi: ansi, text: stripAnsi(ansi) })
const idle = snap(fixture('cc-02-idle.ansi')), draft = snap(fixture('cc-03-typed.ansi')), limit = snap(fixture('lab-limit-options-menu.txt'))
const confirm = (label: string) => snap(fixture('yes-no-confirm-2.txt').replaceAll('Opus 5', label))

function setup(capture?: (mainSession: string) => Snap | null, scope?: () => () => string, idleMs = 2000) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-model-')), manifest = join(dir, '.cc-agent.json'), path = join(dir, 'main.jsonl')
  writeFileSync(path, '')
  writeFileSync(manifest, JSON.stringify({ model: 'sonnet', model_override: 'previous' }))
  const transcript = new MainModelTranscript(manifest, 'bot', path, e => { throw e })
  const keys: string[] = [], messages: string[] = []
  const ctx = { pid: 101, sessionId: 'main', pane: idle, bound: true, unidentified: false, busy: false, send: (_s: string) => {}, press: (_s: string) => {} }
  const record = (label: string, at = new Date(Date.now() + 1)) => {
    const texts = ['<command-name>/model</command-name>', '<local-command-stdout>Set model to `' + label + '`</local-command-stdout>']
    for (const content of texts) appendFileSync(join(dir, ctx.sessionId + '.jsonl'), JSON.stringify({ sessionId: ctx.sessionId, type: 'user', timestamp: at.toISOString(), message: { content } }) + '\n')
  }
  const ctl = new MainModelControl({ main: () => ctx.unidentified ? 'unidentified' : ctx.bound ? { pid: ctx.pid, sessionId: ctx.sessionId, transcript: join(dir, ctx.sessionId + '.jsonl'), busy: ctx.busy } : null, look: async main => capture ? capture(main.sessionId) : ctx.pane,
    type: async (p, s) => { expect(p).toBe('%7'); keys.push(s, 'Enter'); ctx.send(s) },
    scope, key: async (p, ...k) => { expect(p).toBe('%7'); keys.push(...k); k.forEach(ctx.press) }, idleMs, verifyMs: 600 }, transcript)
  const request = async (target = 'opus') => messages.push(await ctl.request(target))
  const override = () => JSON.parse(readFileSync(manifest, 'utf8')).model_override
  return { ctx, ctl, keys, messages, record, request, override, path }
}

const remembered = (value: string) => '主對話現在沒在跑（正在重開），已記下：開起來就用 ' + value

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
      replies.push(await f.ctl.command('/model ' + value, async text => { replies.push(text) }))
      expect(replies).toEqual([remembered(value)])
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
    f.messages.push(await f.ctl.command('/model haiku', async text => { f.messages.push(text) }))
    expect(f.messages).toEqual([remembered('haiku')])
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('haiku')
  }
})

test('a session changing to an unreadable pane during the first capture cannot save a selection', async () => {
  const f = setup(session => {
    if (session === 'main') { f.ctx.sessionId = 'cleared'; return idle }
    return null
  })
  await f.request()
  expect(f.messages).toEqual(['沒送：找不到唯一的主對話 tmux pane\n請再送一次 `/model opus`'])
  expect(f.override()).toBe('previous')
  expect(f.keys).toEqual([])
})

test('a main starting after the manifest write receives the command through the bound pane', async () => {
  const f = setup()
  f.ctx.bound = false
  f.ctx.send = () => f.record('Opus 5.5')
  const value = 'claude-opus-5-5'
  const result = f.ctl.command('/model ' + value, async text => { f.messages.push(text) })
  await Bun.sleep(10)
  expect(f.override()).toBe(value)
  expect(f.messages).toEqual([])
  // The registry can become visible before the connector can identify its stream.
  f.ctx.unidentified = true
  await Bun.sleep(250)
  f.ctx.unidentified = false
  f.ctx.bound = true
  f.messages.push(await result)
  expect(f.keys).toEqual(['/model ' + value, 'Enter'])
  expect(f.messages).toEqual(['正在換成 ' + value, '✅ 主對話已切換為 ' + value])
  expect(f.override()).toBe(value)
})

test('two live candidates or an unreadable registered pane keep the retry and the manifest', async () => {
  const registry = new Registry({ dir: '', workspace: '/workspace', transcripts: () => null, connected: () => true, alive: () => true })
  registry.files = () => ({ entries: [101, 102].map(pid => ({ pid, sessionId: String(pid), kind: 'interactive', cwd: '/workspace', status: 'idle' })), bad: [], unsettled: new Set() })
  for (const peers of [new Set([101, 102]), new Set<number>()]) {
    const main = registry.lookupModelMain(null, peers)
    expect(main).toBe('unidentified')
    const f = setup(() => null)
    for (const unidentified of [main === 'unidentified', false]) {
      f.ctx.unidentified = unidentified
      const replies: string[] = []
      replies.push(await f.ctl.command('/model opus', async text => { replies.push(text) }))
      expect(replies).toEqual(['沒送：找不到唯一的主對話 tmux pane\n請再送一次 `/model opus`'])
      expect(f.override()).toBe('previous')
      expect(f.keys).toEqual([])
    }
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

test('after one busy notice a draft, a menu or a lost main ends the request without typing', async () => {
  for (const next of [draft, snap(fixture('cc-05-model.ansi')), null]) {
    const f = setup(); f.ctx.busy = true
    const done = f.ctl.command('/model opus', async (msg, wait) => {
      expect(msg).toBe('正在換成 opus，正在等這個回合結束'); expect(wait).toBeDefined()
    }).then(msg => f.messages.push(msg))
    await Bun.sleep(50)
    if (next) f.ctx.pane = next
    else f.ctx.bound = false
    f.ctx.busy = false
    await done
    expect(f.keys).toEqual([])
    expect(f.messages).toEqual([expect.stringContaining(next ? '沒送' : '沒換成')])
    expect(f.override()).toBe('previous')
  }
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
    expect(g.messages).toEqual([expect.stringContaining('沒換成')])
  }
})

test('an older matching record and a fresh screen echo cannot confirm or resend a timed out request', async () => {
  const f = setup(); f.record('Opus 5.5', new Date(Date.now() - 20)); await f.ctl.poll()
  f.ctx.send = () => { f.ctx.pane = snap('❯ /model opus\n  Set model to Opus 5.5\n' + idle.visibleAnsi); f.record('Haiku 5.5') }
  await f.request()
  expect(f.messages).toEqual([expect.stringContaining('沒換成')])
  expect(f.keys).toEqual(['/model opus', 'Enter'])
  expect(f.override()).toBe('claude-haiku-5-5')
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
  expect(f.messages).toEqual([expect.stringContaining('沒換成')])
  expect(f.override()).toBe('previous')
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
  expect(f.messages.at(-1)).toContain('Help')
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
    expect(g.messages.at(-1)).toContain('沒換成')
  }
})

test('a queued /clear while busy follows the new transcript and sends once when idle', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = () => f.record('Fable 5.2')
  const done = f.request('claude-fable-5-2')
  await Bun.sleep(50)
  f.ctx.sessionId = 'cleared'
  await Bun.sleep(450)
  expect(f.keys).toEqual([])
  f.ctx.busy = false
  await done
  expect(f.keys).toEqual(['/model claude-fable-5-2', 'Enter'])
  expect(f.messages).toEqual(['✅ 主對話已切換為 claude-fable-5-2'])
  expect(f.override()).toBe('claude-fable-5-2')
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
  expect(f.messages[0]).toContain('輸入框已有文字')
})

for (const change of ['pid', 'pane'] as const) {
  test(`a different ${change} during the wait stops the request before typing`, async () => {
    const f = setup()
    f.ctx.busy = true
    const done = f.request()
    await Bun.sleep(50)
    if (change === 'pid') f.ctx.pid++
    else f.ctx.pane = { ...idle, paneId: '%8' }
    f.ctx.busy = false
    await done
    expect(f.messages[0]).toContain(change === 'pid' ? '沒換成：主對話已重開' : '沒換成：主對話換成另一個 tmux pane')
    expect(f.messages[0]).toEndWith('請再送一次 `/model opus`')
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('previous')
  })
}

test('verification after /clear reads only the new session and never sends /model again', async () => {
  for (const newProof of [true, false]) {
    const f = setup()
    f.ctx.send = () => {
      f.record('Opus 5.5')
      f.ctx.sessionId = 'cleared'
      if (newProof) f.record('Opus 5.5')
    }
    await f.request()
    expect(f.messages[0]).toContain(newProof ? '✅ 主對話已切換為 claude-opus-5-5' : '沒換成')
    expect(f.keys).toEqual(['/model opus', 'Enter'])
    expect(f.override()).toBe(newProof ? 'claude-opus-5-5' : 'previous')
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
    expect(f.messages[0]).toContain('沒換成')
    expect(f.keys).toEqual(['/model opus', 'Enter'])
    expect(f.override()).toBe('previous')
  }
})

test('synchronized input refuses before the receipt or before a later confirmation', async () => {
  const f = setup()
  f.ctx.pane = { ...idle, synchronized: true }
  await f.request()
  expect(await f.ctl.dismissLimit()).toBe('synchronized')
  expect(f.keys).toEqual([])
  expect(f.messages).toEqual(['這一格開著同步輸入，沒送\n請再送一次 `/model opus`'])
  const g = setup()
  g.ctx.send = () => { g.ctx.pane = { ...confirm('Opus 5.5'), synchronized: true } }
  await g.request()
  expect(g.messages).toEqual(['這一格開著同步輸入，沒送\n請再送一次 `/model opus`'])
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

test('forcing a waiting model types once and sends the native chord only after its queue appears', async () => {
  const f = setup(), notices: string[] = []
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  f.ctx.press = k => { if (k === 'C-s') f.record('Fable 5.2') }
  let button: ControlWait | undefined
  const result = await f.ctl.command('/model claude-fable-5-2', async (text, wait) => {
    notices.push(text); button = wait
    expect(f.keys).toEqual([])
    expect(wait!.press()).toBe(true)
    expect(wait!.press()).toBe(false)
  })
  expect(notices).toEqual(['正在換成 claude-fable-5-2，正在等這個回合結束'])
  expect(result).toBe('✅ 主對話已切換為 claude-fable-5-2')
  expect(f.keys).toEqual(['/model claude-fable-5-2', 'Enter', 'C-x', 'C-s'])
  expect(button!.press()).toBe(false)
})

test('2.1.332 can show a mid-turn model toast without a queue or transcript receipt', async () => {
  const f = setup(), target = 'claude-fable-5-2'
  f.ctx.busy = true
  f.ctx.send = () => { f.ctx.pane = confirm('Fable 5.2') }
  const toast = 'Set model to Fable 5.2 and saved as your default for new sessions'
  f.ctx.press = () => {
    f.ctx.pane = snap([toast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n'))
    appendFileSync(f.path, JSON.stringify({ type: 'assistant', sessionId: 'main', timestamp: new Date().toISOString(),
      message: { model: target, content: [] } }) + '\n')
  }
  const result = await f.ctl.command('/model ' + target, async (_text, wait) => { wait!.press() })
  expect(result).toContain('沒換成')
  expect(result).toContain(toast)
  expect(f.keys).toEqual(['/model ' + target, 'Enter', 'Enter'])
  expect(f.override()).toBe('previous')
})

const fable = 'claude-fable-5-2'
const modelToast = 'Set model to Fable 5.2 and saved as your default for new sessions'

function modelExchange(path: string, model: string, ref: string, at: number, sid = 'main') {
  const append = (r: object) => appendFileSync(path, JSON.stringify({ sessionId: sid, ...r }) + '\n')
  append({ type: 'api-request', querySource: 'repl_main_thread', id: ref, params: { model }, timestamp: new Date(at).toISOString() })
  return () => append({ type: 'assistant', requestRef: ref, message: { role: 'assistant', model },
    timestamp: new Date(Math.max(at, Date.now())).toISOString() })
}

test('the mid-tool button waits for the next main request and its own assistant, and restores the machine default', async () => {
  const f = setup()
  const dir = mkdtempSync(join(tmpdir(), 'send-now-settings-')), settings = join(dir, 'settings.json')
  writeFileSync(settings, JSON.stringify({ model: 'opus', theme: 'dark' }))
  const config = process.env.CLAUDE_CONFIG_DIR, scope = process.env.CHANNEL_BOT_MODEL_SCOPE
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CHANNEL_BOT_MODEL_SCOPE = 'session'
  try {
    const { configureMainModel, forwardSharedTuiSlash } = await import('./channel-bot-control.ts?send-now-default') as typeof import('./channel-bot-control.ts')
    const binding = new MainPaneBinding('')
    const keys: string[] = []
    binding.look = async () => f.ctx.pane
    const confirmed = Promise.withResolvers<void>()
    binding.sendKeys = async (_id, ...k) => {
      keys.push(...k)
      if (k[0] === '/model ' + fable) f.ctx.pane = confirm('Fable 5.2')
      else {
        writeFileSync(settings, JSON.stringify({ model: fable, theme: 'light' }))
        f.ctx.pane = snap([modelToast, '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n'))
        confirmed.resolve()
      }
    }
    const model = configureMainModel(() => ({ pid: 101, paneId: '%7', sessionId: 'main', transcript: f.path, busy: true }),
      binding, join(f.path, '..', '.cc-agent.json'), e => { throw e })
    const staleReply = modelExchange(f.path, fable, 'in-flight', Date.now() - 1000)
    const result = Promise.withResolvers<string>()
    const replies: string[] = []
    await forwardSharedTuiSlash('/model ' + fable, process.env.CHANNEL_BOT_TMUX_SESSION ?? '', async (text, opts) => {
      replies.push(text)
      if (!opts?.wait) { result.resolve(text); return }
      expect(opts.keyboard).toEqual([[{ text: '⚡ 立即執行', callback_data: 'control-now' }]])
      expect(opts.wait.press()).toBe(true)
    })
    await confirmed.promise
    staleReply()
    const reply = modelExchange(f.path, fable, 'after-button', Date.now() + 1)
    await Bun.sleep(240)
    expect(replies).toEqual(['正在換成 ' + fable + '，正在等這個回合結束'])
    expect(f.override()).toBe('previous')
    reply()
    expect(await result.promise).toBe('✅ 主對話已切換為 ' + fable)
    expect(keys).toEqual(['/model ' + fable, 'Enter', 'Enter'])
    expect(f.override()).toBe(fable)
    expect((await model.current())?.id).toBe(fable)
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ model: 'opus', theme: 'light' })
  } finally {
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = config
    if (scope === undefined) delete process.env.CHANNEL_BOT_MODEL_SCOPE
    else process.env.CHANNEL_BOT_MODEL_SCOPE = scope
  }
})

test('when the tool ends naturally the native receipt confirms the switch and retires the button', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = () => f.record('Fable 5.2')
  let button: ControlWait | undefined
  const result = await f.ctl.command('/model ' + fable, async (_text, wait) => { button = wait; f.ctx.busy = false })
  expect(result).toBe('✅ 主對話已切換為 ' + fable)
  expect(f.keys).toEqual(['/model ' + fable, 'Enter'])
  expect(button!.press()).toBe(false)
})

test('a matching exchange without a press cannot verify an ordinary /model request', async () => {
  const f = setup()
  f.ctx.send = () => modelExchange(f.path, fable, 'without-press', Date.now() + 1)()
  await f.request(fable)
  expect(f.messages[0]).toStartWith('沒換成')
  expect(f.messages[0]).toEndWith('請再送一次 `/model ' + fable + '`')
  expect(f.override()).toBe('previous')
})

for (const change of ['wrong model', 'session', 'pid', 'pane'] as const) {
  test('a pressed /model requires a resend after ' + change, async () => {
    const f = setup()
    f.ctx.busy = true
    f.ctx.send = () => {
      if (change === 'session') f.ctx.sessionId = 'cleared'
      if (change === 'pid') f.ctx.pid++
      if (change === 'pane') f.ctx.pane = { ...idle, paneId: '%9' }
      const path = join(f.path, '..', f.ctx.sessionId + '.jsonl'), at = Date.now() + 1
      modelExchange(path, change === 'wrong model' ? 'claude-opus-5-5' : fable, 'first', at, f.ctx.sessionId)()
      modelExchange(path, fable, 'later', at + 2, f.ctx.sessionId)()
    }
    const result = await f.ctl.command('/model ' + fable, async (_msg, wait) => { wait!.press() })
    expect(result).toStartWith('沒換成')
    expect(result).toEndWith('請再送一次 `/model ' + fable + '`')
    expect(f.keys).toEqual(['/model ' + fable, 'Enter'])
    expect(f.override()).toBe('previous')
  })
}

test('an already queued clear sends only the chord and needs the new main transcript’s native output', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => enqueue(f, cmd)
  f.ctx.press = k => {
    if (k !== 'C-s') return
    f.ctx.sessionId = 'cleared'
    const cleared = join(f.path, '..', 'cleared.jsonl')
    const at = new Date().toISOString()
    const rows = [
      { type: 'user', uuid: 'cmd', message: { content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' } },
      { type: 'system', subtype: 'local_command', level: 'info', parentUuid: 'cmd', content: '<local-command-stdout></local-command-stdout>' },
    ]
    writeFileSync(cleared, rows.map(r => JSON.stringify({ ...r, timestamp: at, sessionId: 'cleared' })).join('\n') + '\n')
    f.ctx.pane = idle
  }
  const result = await f.ctl.command('/clear', async (text, wait) => {
    expect(text).toBe('/clear 已排隊，正在等這個回合結束')
    expect(f.keys).toEqual(['/clear', 'Enter'])
    wait!.press()
  })
  expect(result).toBe('✅ 主對話已清除')
  expect(f.keys).toEqual(['/clear', 'Enter', 'C-x', 'C-s'])
})

test('a changed pane, draft or a different queue cannot be forced by a late click', async () => {
  for (const next of [draft, queued('/compact'), { ...idle, synchronized: true }, { ...idle, paneId: '%8' }]) {
    const f = setup(); f.ctx.busy = true
    f.ctx.send = cmd => enqueue(f, cmd)
    const result = await f.ctl.command('/clear', async (_msg, wait) => { f.ctx.pane = next; wait!.press() })
    expect(f.keys).toEqual(['/clear', 'Enter'])
    expect(result).not.toContain('✅')
  }
})

test('a second queued message or a re-queued copy invalidates the chord even if the label still matches', async () => {
  for (const replaced of [false, true]) {
    const f = setup()
    f.ctx.busy = true
    f.ctx.send = cmd => enqueue(f, cmd)
    const result = await f.ctl.command('/clear', async (_text, wait) => {
      if (replaced) appendFileSync(f.path, JSON.stringify({ type: 'queue-operation', sessionId: 'main', operation: 'dequeue' }) + '\n')
      enqueue(f, replaced ? '/clear' : '/compact')
      f.ctx.pane = queued('/clear')
      wait!.press()
    })
    expect(f.keys).toEqual(['/clear', 'Enter'])
    expect(result).toContain('沒清掉')
  }
})

test('a refused wait button ends an untyped switch and an already queued clear still reports its outcome', async () => {
  for (const command of ['/model opus', '/clear']) {
    const f = setup(), messages: string[] = []
    f.ctx.busy = true
    f.ctx.send = cmd => enqueue(f, cmd)
    const result = await f.ctl.command(command, async (text, wait) => {
      if (wait) throw new WaitButtonUnavailable()
      messages.push(text)
      f.ctx.pane = idle
    })
    if (command === '/clear') {
      expect(f.keys).toEqual(['/clear', 'Enter'])
      expect(messages).toEqual(['無法送出「⚡ 立即執行」按鈕。Claude Code 處理後會回報結果。'])
      expect(result).toContain('沒清掉')
    } else {
      expect(f.keys).toEqual([])
      expect(result).toBe('沒送：無法送出「⚡ 立即執行」按鈕\n請再送一次 `/model opus`')
    }
  }
})

test('normal turn completion retires the button and types each deferred control once', async () => {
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
    expect(button!.press()).toBe(false)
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

test('failed switches end with the retry command even after a scope warning', async () => {
  const f = setup(undefined, () => () => '。無法還原整機的模型預設。')
  f.ctx.send = () => { throw Error('tmux failed') }
  await f.request('claude-fable-5-2')
  expect(f.messages[0]).toBe('沒送：tmux failed。無法還原整機的模型預設。\n請再送一次 `/model claude-fable-5-2`')
  f.ctx.unidentified = true // an unresolved target is still a failed switch
  await f.request('opus')
  expect(f.messages[1]).toEndWith('請再送一次 `/model opus`')
  await f.request('bad value')
  expect(f.messages[2]).toBe('沒送：模型代號無效\n請再送一次 `/model <value>`')
})

test('a connector request refused by an in-flight switch names the command to retry', async () => {
  const control = await import('./channel-bot-control.ts?model-clear') as typeof import('./channel-bot-control.ts')
  const f = setup()
  const binding = new MainPaneBinding('')
  binding.look = async () => draft
  control.configureMainModel(() => ({ sessionId: 'main', pid: 101, transcript: f.path }), binding, '', e => { throw e })
  const replies: string[] = []
  const finished = Promise.withResolvers<void>()
  await control.handleControlSlash('/model opus', '', async message => {
    if (message.startsWith('正在換成')) {
      await control.handleControlSlash('/model haiku', '', async reply => { replies.push(reply) })
    } else {
      finished.resolve()
    }
  })
  await finished.promise
  expect(replies.at(-1)).toBe('沒送：已有切換進行中（/model opus）\n請再送一次 `/model haiku`')
})
