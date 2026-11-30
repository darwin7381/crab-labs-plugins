import { WaitButtonUnavailable, type ControlWait } from './control-wait.ts'
import { expect, setSystemTime, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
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
  const keys: string[] = [], messages: string[] = [], restarts: Array<string | undefined> = []
  const ctx = { pid: 101, sessionId: 'main', pane: idle, bound: true, unidentified: false, busy: false, send: (_s: string) => {}, press: (_s: string) => {} }
  const record = (label: string, at = new Date(Date.now() + 1)) => {
    const texts = ['<command-name>/model</command-name>', '<local-command-stdout>Set model to `' + label + '`</local-command-stdout>']
    for (const content of texts) appendFileSync(join(dir, ctx.sessionId + '.jsonl'), JSON.stringify({ sessionId: ctx.sessionId, type: 'user', timestamp: at.toISOString(), message: { content } }) + '\n')
  }
  const ctl = new MainModelControl({ main: () => ctx.unidentified ? 'unidentified' : ctx.bound ? { pid: ctx.pid, sessionId: ctx.sessionId, transcript: join(dir, ctx.sessionId + '.jsonl'), busy: ctx.busy } : null, look: async main => capture ? capture(main.sessionId) : ctx.pane,
    type: async (p, s) => { expect(p).toBe('%7'); keys.push(s, 'Enter'); ctx.send(s) },
    restart: async () => { restarts.push(override()) },
    scope, key: async (p, ...k) => { expect(p).toBe('%7'); keys.push(...k); k.forEach(ctx.press) }, idleMs, verifyMs: 600 }, transcript)
  const request = async (target = 'opus') => messages.push(await ctl.request(target))
  const override = () => JSON.parse(readFileSync(manifest, 'utf8')).model_override
  return { ctx, ctl, keys, messages, restarts, record, request, override, path }
}

const remembered = (value: string) => '主對話正在重開，已記下：開起來就用 ' + value

const saved = (value: string) => '已記下：' + value + '。它還在跑這個回合，沒替它重開。'
const resultText = (result: Awaited<ReturnType<MainModelControl['command']>>) => typeof result === 'string' ? result : result.text

const restarted = (value: string) => '直接換沒成功，已強制重開：開起來就用 ' + value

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
      expect(replies).toEqual([remembered(value)])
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
    expect(f.messages).toEqual([remembered('haiku')])
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('haiku')
  }
})

test('a session changing to an unreadable pane during the first capture restarts with the saved selection', async () => {
  const f = setup(session => {
    if (session === 'main') { f.ctx.sessionId = 'cleared'; return idle }
    return null
  })
  await f.request()
  expect(f.messages).toEqual([restarted('opus')])
  expect(f.restarts).toEqual(['opus'])
  expect(f.override()).toBe('opus')
  expect(f.keys).toEqual([])
})

test('an absent main gets one receipt with the model already saved before the next event-loop turn', async () => {
  const f = setup()
  f.ctx.bound = false
  const value = 'claude-opus-5-5'
  const reply = f.ctl.command('/model ' + value, async text => { f.messages.push(text) }).then(text => {
    f.messages.push(resultText(text))
    return f.override()
  })
  // A main registering immediately after the first lookup must not receive a follow-up command.
  f.ctx.bound = true
  const nextTurn = new Promise<null>(resolve => setImmediate(() => resolve(null)))
  expect(await Promise.race([reply, nextTurn])).toBe(value)
  expect(f.messages).toEqual([remembered(value)])
  expect(f.keys).toEqual([])
})

test('two live candidates or an unreadable registered pane restart once with the saved model', async () => {
  const registry = new Registry({ dir: '', workspace: '/workspace', transcripts: () => null, connected: () => true, alive: () => true })
  registry.files = () => ({ entries: [101, 102].map(pid => ({ pid, sessionId: String(pid), kind: 'interactive', cwd: '/workspace', status: 'idle' })), bad: [], unsettled: new Set() })
  for (const peers of [new Set([101, 102]), new Set<number>()]) {
    const main = registry.lookupModelMain(null, peers)
    expect(main).toBe('unidentified')
    for (const unidentified of [main === 'unidentified', false]) {
      const f = setup(() => null)
      f.ctx.unidentified = unidentified
      const replies: string[] = []
      replies.push(resultText(await f.ctl.command('/model opus', async text => { replies.push(text) })))
      expect(replies).toEqual([restarted('opus')])
      expect(f.restarts).toEqual(['opus'])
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
  expect(f.restarts).toEqual(['haiku'])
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
    control.configureMainModel(() => null, new MainPaneBinding('picker-test'), path, e => { throw e }, async () => { restarts++; return 'test restart' })
    const buttons: string[] = []
    await control.handleControlSlash('/model', '', async (_text, options) => {
      for (const row of options?.keyboard ?? []) buttons.push(...row.map(button => button.callback_data))
    })
    expect(buttons.length).toBeGreaterThanOrEqual(2)
    expect(await control.handleCallbackData(buttons[1]!, '', async text => { f.messages.push(text) })).toBe(true)
    expect(f.messages).toEqual([expect.stringMatching(/^沒換成：設定檔寫不進去（.*ENOENT.*），也沒辦法直接換：主對話已離線$/)])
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

test('after one busy notice a draft, a menu or a lost main ends the request without typing', async () => {
  for (const next of [draft, snap(fixture('cc-05-model.ansi')), null]) {
    const f = setup(); f.ctx.busy = true
    const done = f.ctl.command('/model opus', async (msg, wait) => {
      expect(msg).toBe('正在換成 opus，正在等這個回合結束'); expect(wait).toBeDefined()
    }).then(msg => f.messages.push(resultText(msg)))
    await Bun.sleep(50)
    if (next) f.ctx.pane = next
    else f.ctx.bound = false
    f.ctx.busy = false
    await done
    expect(f.keys).toEqual([])
    expect(f.messages).toEqual([next ? saved('opus') : remembered('opus')])
    expect(f.restarts).toEqual([])
    expect(f.override()).toBe('opus')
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
  expect(f.messages.at(-1)).toBe(restarted('opus'))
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
    expect(g.messages.at(-1)).toBe(restarted('opus'))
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
  expect(f.messages[0]).toBe(restarted('opus'))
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
    expect(f.messages).toEqual([saved('opus')])
    expect(f.restarts).toEqual([])
    expect(f.keys).toEqual([])
    expect(f.override()).toBe('opus')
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
    expect(f.messages[0]).toBe(newProof ? '✅ 主對話已切換為 claude-opus-5-5' : restarted('opus'))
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
    expect(f.messages[0]).toBe(restarted('opus'))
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
  expect(f.messages).toEqual([restarted('opus')])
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
  }
  const result = await f.ctl.command('/model ' + target, async (_text, wait) => { wait!.press() })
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

test('busy timeout leaves the saved override, a send-now action and no restart', async () => {
  const f = setup(undefined, undefined, 20)
  f.ctx.busy = true
  const result = await f.ctl.command('/model opus', async (notice, wait) => {
    expect(wait).toBeDefined()
    expect(notice).toBe('正在換成 opus，正在等這個回合結束')
    expect(f.override()).toBe('opus')
  })
  expect(result).toMatchObject({ text: saved('opus'), applyNow: expect.any(Function) })
  f.ctx.busy = false
  await Bun.sleep(230)
  expect(f.keys).toEqual([])
  expect(f.restarts).toEqual([])
  expect(f.override()).toBe('opus')
})

test('a verification timeout while busy retains proof of an owned queue for the late button', async () => {
  const f = setup(undefined, undefined, 300)
  f.ctx.send = cmd => { f.ctx.busy = true; enqueue(f, cmd) }
  f.ctx.press = k => { if (k === 'C-s') f.record('Opus 5.5') }
  const result = await f.ctl.command('/model opus', async () => {})
  expect(resultText(result)).toBe(saved('opus'))
  if (typeof result === 'string') throw Error('missing action after verification timeout')
  expect(await result.applyNow()).toBe('✅ 主對話已切換為 claude-opus-5-5')
  expect(f.keys).toEqual(['/model opus', 'Enter', 'C-x', 'C-s'])
  expect(f.restarts).toEqual([])
})

test('a saved choice cannot type into a replacement main or restart it', async () => {
  const f = setup(undefined, undefined, 10)
  f.ctx.busy = true
  const result = await f.ctl.command('/model opus', async () => {})
  if (typeof result === 'string') throw Error('missing saved choice')
  f.ctx.pid++
  f.ctx.busy = false
  expect(await result.applyNow()).toContain('無法確認原本的主對話')
  expect(f.restarts).toEqual([])
  expect(f.keys).toEqual([])
})

test('the connector delivers a fresh sender button at timeout and a later press flushes only its command', async () => {
  const f = setup()
  const { configureMainModel, forwardSharedTuiSlash } = await import('./channel-bot-control.ts?busy-timeout') as typeof import('./channel-bot-control.ts')
  const tmux = process.env.CHANNEL_BOT_TMUX_SESSION ?? ''
  const binding = new MainPaneBinding(tmux)
  binding.look = async () => f.ctx.pane
  binding.sendKeys = async (_pane, ...keys) => {
    f.keys.push(...keys)
    if (keys[0] === 'C-x') f.record('Opus 5.5')
    else enqueue(f, keys[0]!)
  }
  configureMainModel(() => ({ pid: 101, sessionId: 'main', transcript: f.path, busy: true }), binding,
    join(f.path, '..', '.cc-agent.json'), e => { throw e }, async () => { f.restarts.push(f.override()); return '' })
  const offered = Promise.withResolvers<ControlWait>(), done = Promise.withResolvers<string>()
  let original: ControlWait | undefined
  const turn = new AsyncLocalStorage<string>()
  try {
    await turn.run('original command', () => forwardSharedTuiSlash('/model opus', tmux, async (text, opts) => {
      if (!opts?.wait) {
        expect(turn.getStore()).toBe('original command')
        done.resolve(text)
        return
      }
      expect(opts.keyboard).toEqual([[{ text: '⚡ 立即執行', callback_data: 'control-now' }]])
      if (text === saved('opus')) offered.resolve(opts.wait)
      else {
        original = opts.wait
        setSystemTime(new Date(Date.now() + 601_000))
      }
    }))
    const button = await offered.promise
    expect(f.override()).toBe('opus')
    expect(original!.press()).toBe(false)
    expect(f.keys).toEqual([])
    expect(button.press()).toBe(true)
    expect(button.press()).toBe(false)
    expect(await done.promise).toBe('✅ 主對話已切換為 claude-opus-5-5')
    expect(f.keys).toEqual(['/model opus', 'Enter', 'C-x', 'C-s'])
    expect(f.restarts).toEqual([])
  } finally { setSystemTime() }
})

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
        f.ctx.pane = idle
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
    expect(f.override()).toBe(fable)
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
  expect(f.messages[0]).toBe(restarted(fable))
  expect(f.restarts).toEqual([fable])
  expect(f.override()).toBe(fable)
})

for (const change of ['wrong model', 'session', 'pid', 'pane'] as const) {
  test('a pressed /model preserves the running turn after ' + change, async () => {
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
    expect(resultText(result)).toBe(saved(fable))
    expect(f.restarts).toEqual([])
    expect(f.keys).toEqual(['/model ' + fable, 'Enter'])
    expect(f.override()).toBe(fable)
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

test('a changed model queue preserves the turn and the other message', async () => {
  const f = setup()
  f.ctx.busy = true
  f.ctx.send = cmd => {
    enqueue(f, '/compact')
    enqueue(f, cmd)
  }
  const result = await f.ctl.command('/model ' + fable, async (_msg, wait) => { wait!.press() })
  expect(f.keys).toEqual(['/model ' + fable, 'Enter'])
  expect(resultText(result)).toBe(saved(fable))
  expect(f.restarts).toEqual([])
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
      expect(resultText(result)).toBe(saved('opus'))
      expect(f.restarts).toEqual([])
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

test('restart preserves a scope warning and only an invalid argument needs a retry', async () => {
  const f = setup(undefined, () => () => '。無法還原整機的模型預設。')
  f.ctx.send = () => { throw Error('tmux failed') }
  await f.request('claude-fable-5-2')
  expect(f.messages[0]).toBe(restarted(fable) + '。無法還原整機的模型預設。')
  f.ctx.unidentified = true // an unresolved target is still a failed switch
  await f.request('opus')
  expect(f.messages[1]).toBe(restarted('opus'))
  await f.request('bad value')
  expect(f.restarts).toEqual([fable, 'opus'])
  expect(f.override()).toBe('opus')
  expect(f.messages[2]).toBe('沒送：模型代號無效\n請再送一次 `/model <value>`')
})

test('a connector request refused by an in-flight switch names the command to retry', async () => {
  const control = await import('./channel-bot-control.ts?model-clear') as typeof import('./channel-bot-control.ts')
  const f = setup()
  const binding = new MainPaneBinding('')
  binding.look = async () => idle
  binding.sendKeys = async () => f.record('Opus 5.5')
  control.configureMainModel(() => ({ sessionId: 'main', pid: 101, transcript: f.path }), binding, join(f.path, '..', '.cc-agent.json'), e => { throw e })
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
