// The real connector and owner reply, with a local Onsen stand-in and a scripted
// pane. Each phase changes only when tmux receives the expected keys.
import { version as writerVersion } from './package.json'
import { expect, test } from 'bun:test'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort, startTgDaemon, until } from './test-fixtures/tg-daemon'
import { startOnsenStandin } from './test-fixtures/onsen-standin'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock'

const fable = 'claude-fable-5-2', opus = 'claude-opus-5-5'
const sid = '10000000-0000-4000-8000-000000000001'
function scriptedPane(root: string): void {
  const write = (name: string, text: string) => writeFileSync(join(root, name), text)
  const rule = '─'.repeat(72)
  for (const [file, label] of [['old', 'Fable 5.2'], ['new', 'Opus 5.5']]) {
    write(file, [rule, '❯', rule, `  ${label} · 7d 68%`].join('\n'))
  }
  write('draft', [rule, '❯ new-typing', rule, '  Fable 5.2 · 7d 68%'].join('\n'))
  write('activity', '')
  const options = ['Stop and wait for limit to reset', 'Wait here, then continue automatically at Dec 4 at 5pm', 'Switch to usage credits']
  for (const cursor of [1, 2]) {
    write('limit' + cursor, ["  You've hit your Fable limit · resets Dec 4 at 5pm", '  What do you want to do?',
      ...options.map((label, i) => `  ${i + 1 === cursor ? '❯' : ' '} ${i + 1}. ${label}`), '  Enter to confirm · Esc to cancel'].join('\n'))
  }
  write('limit-unknown', readFileSync(join(root, 'limit1'), 'utf8').replace(options[0], 'Look at plan details'))
  write('limit-stuck', readFileSync(join(root, 'limit1'), 'utf8'))
  write('confirm', ['  This conversation is cached for the current model. Switching to Opus 5.5',
    '  means the full history gets re-read.', '  ❯ 1. Yes, switch to Opus 5.5', '    2. No, go back', '  Enter to confirm · Esc to cancel'].join('\n'))
  write('phase', 'limit2'); write('keys', '')
  mkdirSync(join(root, 'bin'))
  write('bin/tmux', `#!/bin/sh
phase=$(cat "$TEST_PANE/phase")
case " $* " in
  *" show-options "*) echo after-send-keys;;
  *" if-shell "*) case "$5" in *",$(cat "$TEST_PANE/mark")}"*) :;; *) echo expired; exit 0;; esac
    echo Enter >> "$TEST_PANE/keys"; echo new > "$TEST_PANE/phase"; : > "$TEST_PANE/mark";;
  *" list-clients "*) cat "$TEST_PANE/activity";;
  *" list-panes "*) printf 'test-main\\t%%91\\t%s\\n' "$TEST_PID";;
  *" display-message "*" capture-pane "*) case " $* " in *" -t %91 "*) :;; *) cat "$TEST_PANE/new"; exit 0;; esac
    printf '2.1.332\\t0\\t/test\\t24\\t%%91\\t%s\\ttest-main\\t%s\\n' "$TEST_PID" "$(cat "$TEST_PANE/mark" 2>/dev/null)"; cat "$TEST_PANE/$phase"; printf '\\n';;
  *" capture-pane "*) cat "$TEST_PANE/$phase";;
  *" send-keys "*) [ "$3" = "%91" ] || exit 23; shift 3
    if [ "$3" = ";" ]; then echo "$1 $2" >> "$TEST_PANE/keys"; echo "$9" > "$TEST_PANE/mark"; set -- "$1" "$2"; else echo "$*" >> "$TEST_PANE/keys"; fi
    case "$phase:$*" in
      'limit2:Up') echo limit1 > "$TEST_PANE/phase";;
      'limit1:Enter') if [ -f "$TEST_PANE/hold-draft" ]; then echo draft; else echo old; fi > "$TEST_PANE/phase";;
      'old:/model claude-opus-5-5 Enter') echo confirm > "$TEST_PANE/phase";;
      'confirm:Enter') echo new > "$TEST_PANE/phase";;
    esac;;
esac`)
  chmodSync(join(root, 'bin', 'tmux'), 0o700)
}

for (const lanes of ['0', '1']) {
  test(`GENESIS_LANES=${lanes}: the owner stops the limit on sight; Telegram /model saves the override, confirms the pane and notifies the owner`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-model-'))
    scriptedPane(root)
    writeFileSync(join(root, 'phase'), 'new')
    const dir = join(root, 'projects'), reg = join(root, 'sessions')
    mkdirSync(dir); mkdirSync(reg)
    const ws = join(root, 'ws'), manifest = join(ws, '.cc-agent.json')
    mkdirSync(ws)
    const transcript = join(dir, sid + '.jsonl')
    writeFileSync(transcript, JSON.stringify({type:'assistant', sessionId:sid, timestamp:new Date(Date.now()-1000).toISOString(), message:{model:opus}})+'\n')
    writeFileSync(join(reg, process.pid + '.json'), JSON.stringify({pid:process.pid, sessionId:sid, cwd:ws, kind:'interactive', status:'idle',
      procStart:'fixture', tmux:'test-main:@1.%91'}))
    writeFileSync(manifest, JSON.stringify({ tmux_session: 'test-main', model: fable, other: 81 }))
    const identity = 'mesh_' + 'local-fixture'.repeat(2)
    writeFileSync(join(root, 'standin-id'), identity)
    const onsen = startOnsenStandin({ [identity]: 'adam' }, await freePort()), bot = startBotApiMock()
    onsen.st.bridge.adam = { on: true, delayMs: 10, next: 3000 }
    const d = await startTgDaemon(bot, root, 1828, { PATH: join(root, 'bin') + ':' + process.env.PATH, TEST_PANE: root,
      GENESIS_LANES: lanes, ONSEN_SESSIONS_DIR: reg, CHANNEL_BOT_PROJECTS_DIR: dir, TEST_PID: String(process.pid), ONSEN_PEER_LOOKUP: '0', ONSEN_CLAUDE_BIN: '/no-claude', ONSEN_BASE: `http://127.0.0.1:${onsen.port}/api/onsen`,
      ONSEN_CREDENTIAL_FILE: join(root, 'standin-id'), ONSEN_OWNER: 'joey', CHANNEL_BOT_TMUX_SESSION: 'test-main',
      ONSEN_ACTIONS: lanes === '1' ? '*' : '0', STARTUP_PICKER_POLL_MS: '400' })
    try {
      const keys = () => readFileSync(join(root, 'keys'), 'utf8').trim().split('\n')
      const notices = () => onsen.connector.filter(x => x.kind === 'message' && x.body.sender === 'system:model-switch')
      expect(await until(() => notices().length === 1, 8000)).toBe(true)
      await Bun.sleep(3200)
      expect(readFileSync(join(root, 'keys'), 'utf8')).toBe('')
      expect(notices().map(n => n.body.body)).toEqual([expect.stringContaining(`adam 主對話目前是 ${opus}，登記 ${fable}`)])
      expect(JSON.parse(readFileSync(manifest, 'utf8'))).not.toHaveProperty('model_override')
      appendFileSync(transcript, JSON.stringify({type:'assistant', sessionId:sid, timestamp:new Date().toISOString(), message:{model:fable}})+'\n')
      writeFileSync(join(root, 'phase'), 'limit2')
      expect(await until(() => readFileSync(join(root, 'phase'), 'utf8').trim() === 'old', 4500)).toBe(true)
      expect(keys()).toEqual(['Up', 'Enter'])
      const factPath = join(d.home, '.claude/usage-wall/test-main.model.json')
      expect(existsSync(factPath)).toBe(false)
      await Bun.sleep(1200) // let the limit driver observe that the first menu closed
      writeFileSync(join(root, 'keys'), ''); writeFileSync(join(root, 'phase'), 'limit2')
      writeFileSync(join(root, 'hold-draft'), '1')
      const requestedAt = Date.now()
      const res = await fetch(`http://127.0.0.1:${d.port}/onsen/person`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'person_message', seq: 2, dedupe: 'm:2', payload: { message_id: '6002', conversation_id: onsen.conv('1828'),
          from: 'joey', via: 'telegram', text: '/model ' + opus, kind: 'command', sent_at: new Date().toISOString(), attachments: [],
          client: { name: 'telegram', chat: '1828', msg_id: '2', user: 'joey', user_id: '1828' } } }) })
      expect(res.status).toBe(200)
      expect(JSON.parse(readFileSync(manifest, 'utf8'))).toMatchObject({ model: fable, other: 81 })
      expect(JSON.parse(readFileSync(manifest, 'utf8'))).not.toHaveProperty('model_override')
      const results = () => notices().filter(x => x.body.body.startsWith('✅'))
      expect(await until(() => readFileSync(join(root, 'phase'), 'utf8').trim() === 'draft', 8000)).toBe(true)
      await Bun.sleep(2100)
      expect(keys()).toEqual(['Up', 'Enter'])
      writeFileSync(join(root, 'activity'), String(Math.floor(Date.now()/1000)-115))
      writeFileSync(join(root, 'phase'), 'old')
      await Bun.sleep(2200)
      expect(keys()).toEqual(['Up', 'Enter'])
      writeFileSync(join(root, 'activity'), String(Math.floor(Date.now()/1000)-121))
      expect(await until(() => readFileSync(join(root, 'phase'), 'utf8').trim() === 'new', 12000)).toBe(true)
      await Bun.sleep(1200)
      expect(notices().filter(x => x.body.body.includes('正在等')).length).toBe(1)
      expect(results()).toHaveLength(0); expect(existsSync(factPath)).toBe(false)
      const applied = new Date().toISOString()
      appendFileSync(transcript, [
        {type:'user', message:{content:'<command-name>/model</command-name><command-args>'+opus+'</command-args>'}},
        {type:'user', message:{content:'<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>'}},
      ].map(r => JSON.stringify({...r,sessionId:sid,timestamp:applied})).join('\n')+'\n')
      expect(await until(() => results().length > 0, 12000)).toBe(true)
      const fact = JSON.parse(readFileSync(factPath, 'utf8'))
      const confirmedAt = Date.parse(fact.at)
      expect(fact).toEqual({ model: opus, source: 'tg-model', at: new Date(confirmedAt).toISOString() })
      expect(JSON.parse(readFileSync(manifest, 'utf8')).model_override).toBe(opus)
      expect(fact.at).toBe(applied)
      expect(confirmedAt).toBeGreaterThanOrEqual(requestedAt)
      expect(confirmedAt).toBeLessThanOrEqual(Date.now())
      await Bun.sleep(1100)
      expect(results().map(x => [x.body.to, x.body.body])).toEqual([['joey', expect.stringContaining('✅ adam 現在是 ' + opus)]])
      expect(keys()).toEqual(['Up', 'Enter', '/model ' + opus + ' Enter', 'Enter'])
      expect(JSON.parse(readFileSync(factPath, 'utf8'))).toEqual(fact)
      expect(bot.calls).toEqual([]); expect(onsen.actions.size).toBe(0)
      // Connectors surface unhandled limits as Actions in both delivery modes.
      for (const [i, phase] of ['limit-unknown', 'limit-stuck'].entries()) {
        writeFileSync(join(root, 'keys'), ''); writeFileSync(join(root, 'phase'), phase)
        expect(await until(() => onsen.actions.size === i + 1, 9000)).toBe(true)
        await Bun.sleep(1300)
        expect(readFileSync(join(root, 'keys'), 'utf8').trim()).toBe(i === 0 ? '' : 'Enter')
        expect(onsen.actions.size).toBe(i + 1)
      }
    } finally { await d.stop(); bot.stop(); onsen.stop() }
  }, 55000)
}

test('the second verification expires offline and a restarted daemon follows the same failure receipt', async () => {
  const root = mkdtempSync(join(tmpdir(),'model-outbox-')), ws = join(root,'ws'), state = join(ws,'.telegram-state')
  scriptedPane(root)
  mkdirSync(state,{recursive:true})
  const since = Date.now()-60000, typed = since+20000, id = 'unconfirmed-twice'
  writeFileSync(join(ws,'.cc-agent.json'),JSON.stringify({tmux_session:'test-main',model:fable,model_override:opus,model_decided_at:new Date(since).toISOString()}))
  const checkpoint = join(state,'model-reconcile.json')
  writeFileSync(checkpoint,JSON.stringify({tmux:'test-main',job:{id,writerVersion,source:'telegram',target:opus,previous:fable,since,
    attempts:2,typed,waitAck:true,submittedPane:'%91'},notices:[]}))
  const read = () => JSON.parse(readFileSync(checkpoint,'utf8'))
  const identity = 'mesh_'+'outbox-fixture'.repeat(2)
  writeFileSync(join(root,'standin-id'),identity)
  const onsen = startOnsenStandin({[identity]:'adam'},await freePort()), bot = startBotApiMock()
  onsen.st.bridge.adam = {on:false,delayMs:10,next:3000}
  const start = () => startTgDaemon(bot,root,1828,{PATH:join(root,'bin')+':'+process.env.PATH,TEST_PANE:root,TEST_PID:String(process.pid),
    GENESIS_LANES:'0',CHANNEL_BOT_TMUX_SESSION:'test-main',ONSEN_SESSIONS_DIR:join(root,'missing-registry'),ONSEN_OWNER:'joey',
    ONSEN_BASE:`http://127.0.0.1:${onsen.port}/api/onsen`,ONSEN_CREDENTIAL_FILE:join(root,'standin-id'),ONSEN_BRIDGE_WAIT_MS:'40'})
  let daemon = await start()
  try {
    expect(await until(()=>read().notices[0]?.receipt?.held,8000)).toBe(true)
    const saved = read()
    expect(saved.job).toMatchObject({id,attempts:2,halted:true})
    expect(saved.notices).toHaveLength(1)
    expect(saved.notices[0]).toMatchObject({key:id+':failure',text:expect.stringContaining('/restart')})
    const original = saved.notices[0].receipt.onsenId
    await daemon.stop()
    onsen.bridgeOn('adam')
    daemon = await start()
    expect(await until(()=>read().notices.length===0,22000)).toBe(true)
    const failures = onsen.connector.filter(m=>m.kind==='message' && m.body.sender==='system:model-switch')
    expect(failures).toHaveLength(1)
    expect(String(failures[0].id)).toBe(original)
    expect(failures[0].body.to).toBe('joey')
    expect(read().job.halted).toBe(true)
    expect(readFileSync(join(root,'keys'),'utf8')).toBe('')
    expect(bot.calls).toHaveLength(0)
  } finally { await daemon.stop(); onsen.stop(); bot.stop() }
}, 40000)
