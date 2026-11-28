// /model false-✅ regression (research btcc 9070, 2026-11-12). The fixtures are real
// 80x24 tmux captures from research's sandbox on Claude Code 2.1.281.
import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setLineAfterEcho, transcriptConfirmsSwitch } from './channel-bot-control'

const frame = (n: string) => readFileSync(join(import.meta.dir, 'test-fixtures', 'model-switch', n), 'utf8')
const full = '/model claude-haiku-4-5-20251001'

test('screen: a redraw that brings back an OLD Set line is not our confirmation', () => {
  expect((frame('stale-reveal.txt').match(/Set (model|effort)[^\n]*/g) ?? []).length).toBe(1) // the old count rule fired here
  expect(setLineAfterEcho(frame('stale-reveal.txt'), full)).toBeNull()
})

test('screen: picker open, command not executed yet', () => {
  expect(setLineAfterEcho(frame('picker-open.txt'), full)).toBeNull()
})

test('screen: the Set line under our own echo confirms', () => {
  expect(setLineAfterEcho(frame('switched.txt'), full)).toBe('Set model to Haiku 4.5 and saved as your default for new sessions')
})

const at = (iso: string) => Date.parse(iso)
const cmdRec = (ts: string, cmd: string, args: string) => ({
  type: 'user', timestamp: ts,
  message: { role: 'user', content: `<command-name>${cmd}</command-name>\n            <command-message>${cmd.slice(1)}</command-message>\n            <command-args>${args}</command-args>` },
})
const outRec = (ts: string, out: string) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: `<local-command-stdout>${out}</local-command-stdout>` } })

test('transcript: the executed command plus its Set output confirms', () => {
  const recs = [cmdRec('2026-11-12T05:02:13.049Z', '/model', 'claude-fable-5-2'), outRec('2026-11-12T05:02:13.049Z', 'Set model to `Fable 5.2` and saved as your default for new sessions')]
  expect(transcriptConfirmsSwitch(recs, '/model', 'claude-fable-5-2', at('2026-11-12T05:02:12.000Z')))
    .toBe('Set model to Fable 5.2 and saved as your default for new sessions')
})

test('transcript: an identical OLDER switch does not count', () => {
  const recs = [cmdRec('2026-11-12T04:00:00.000Z', '/model', 'claude-fable-5-2'), outRec('2026-11-12T04:00:00.000Z', 'Set model to `Fable 5.2`')]
  expect(transcriptConfirmsSwitch(recs, '/model', 'claude-fable-5-2', at('2026-11-12T05:00:00.000Z'))).toBeNull()
})

test('transcript: typed but not executed yet (picker open) → no confirmation', () => {
  expect(transcriptConfirmsSwitch([], '/model', 'claude-fable-5-2', 0)).toBeNull()
  const queued = [{ type: 'user', timestamp: '2026-11-12T05:02:13.049Z', message: { role: 'user', content: '/model claude-fable-5-2' } }]
  expect(transcriptConfirmsSwitch(queued, '/model', 'claude-fable-5-2', 0)).toBeNull()
})

test('transcript: ran but did not switch → no confirmation', () => {
  const recs = [cmdRec('2026-11-12T05:02:13.049Z', '/model', 'claude-fable-5-2'), outRec('2026-11-12T05:02:13.049Z', 'Kept model as Opus 5.5')]
  expect(transcriptConfirmsSwitch(recs, '/model', 'claude-fable-5-2', 0)).toBeNull()
})

test('transcript: a different value does not confirm this one', () => {
  const recs = [cmdRec('2026-11-12T05:02:13.049Z', '/model', 'opus'), outRec('2026-11-12T05:02:13.049Z', 'Set model to Opus 5.5')]
  expect(transcriptConfirmsSwitch(recs, '/model', 'claude-fable-5-2', 0)).toBeNull()
})

test('transcript: /effort works the same way', () => {
  const recs = [cmdRec('2026-11-12T05:02:13.049Z', '/effort', 'high'), outRec('2026-11-12T05:02:13.049Z', 'Set effort level to high')]
  expect(transcriptConfirmsSwitch(recs, '/effort', 'high', 0)).toBe('Set effort level to high')
})

test('transcript: /effort auto ("Effort level set to auto") confirms; /model never takes that line', () => {
  const recs = [cmdRec('2026-11-12T16:26:14.921Z', '/effort', 'auto'), outRec('2026-11-12T16:26:14.921Z', 'Effort level set to auto')]
  expect(transcriptConfirmsSwitch(recs, '/effort', 'auto', 0)).toBe('Effort level set to auto')
  const odd = [cmdRec('2026-11-12T16:26:14.921Z', '/model', 'auto'), outRec('2026-11-12T16:26:14.921Z', 'Effort level set to auto')]
  expect(transcriptConfirmsSwitch(odd, '/model', 'auto', 0)).toBeNull()
})

test('a later main model or the output of a different local command cannot confirm this switch', () => {
  const t = '2026-11-12T05:02:13Z', target = 'claude-opus-5-5'
  const cmd = cmdRec(t, '/model', target), set = outRec(t, 'Set model to `Opus 5.5`')
  expect(transcriptConfirmsSwitch([cmd, cmdRec(t, '/effort', 'high'), set], '/model', target, 0)).toBeNull()
  expect(transcriptConfirmsSwitch([cmd, set, {type:'api-request', timestamp:t, params:{model:'claude-fable-5-2'}}], '/model', target, 0)).toBeNull()
})

test('the model picker reads the selected roamer transcript even when another session in its directory is newer', async () => {
  const { forwardSharedTuiSlash } = await import('./channel-bot-control')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'roam-model-')), path = join(dir, 'selected.jsonl')
  const row = (sessionId: string, model: string) => JSON.stringify({type:'assistant',sessionId, timestamp:new Date().toISOString(),message:{model}}) + '\n'
  writeFileSync(path, row('selected','claude-fable-5-2'))
  writeFileSync(join(dir,'other.jsonl'),row('other','claude-opus-5-5'))
  const replies: string[] = [], reply = async (s: string) => { replies.push(s) }
  const main = {sessionId:'selected',pid:1,transcript:path}
  await forwardSharedTuiSlash('/model', 'personal', reply, dir, undefined, main)
  expect(replies[0]).toContain('目前模型：`claude-fable-5-2`')
  writeFileSync(path, row('other','claude-opus-5-5'))
  await forwardSharedTuiSlash('/model', 'personal', reply, dir, undefined, {...main, transcript:join(dir,'absent.jsonl')})
  expect(replies[1]).toContain('無法判定')
})

test('a later API snapshot confirms its matching command without accepting a different explicitly requested snapshot', () => {
  const ts = '2026-11-28T09:00:00.000Z', base = 'claude-opus-5-5'
  const out = outRec(ts, 'Set model to `Opus 5.5`')
  const later = {type:'assistant', timestamp:ts, message:{model:base+'-20261101'}}
  expect(transcriptConfirmsSwitch([cmdRec(ts,'/model',base),out,later],'/model',base,0)).toBe('Set model to Opus 5.5')
  const pinned = base+'-20261012'
  expect(transcriptConfirmsSwitch([cmdRec(ts,'/model',pinned),out,later],'/model',pinned,0)).toBeNull()
})

test('an explicit restart preserves the session when its configured supervisor cannot start', async () => {
  const {chmodSync, mkdtempSync, readFileSync, writeFileSync} = await import('node:fs')
  const {tmpdir} = await import('node:os')
  const bin = mkdtempSync(join(tmpdir(), 'model-supervisor-')), trace = join(bin, 'calls')
  writeFileSync(trace, '')
  for (const name of ['tmux', 'launchctl', 'systemctl']) {
    const path = join(bin, name)
    writeFileSync(path, '#!/bin/sh\necho "'+name+' $*" >> "$TEST_TRACE"\nexit 1\n')
    chmodSync(path, 0o700)
  }
  for (const manager of ['launchd', 'systemd-user']) {
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e',
      "import {handleControlSlash} from './channel-bot-control'; await handleControlSlash('/restart', '1', async msg => console.log(msg))"], {
      cwd:import.meta.dir, env:{...process.env, PATH:bin+':'+process.env.PATH, TEST_TRACE:trace,
        CHANNEL_BOT_TMUX_SESSION:'fixture', CHANNEL_BOT_WRAPPER_LABEL:'fixture-wrapper', CHANNEL_BOT_SERVICE_MANAGER:manager},
      stdout:'pipe', stderr:'pipe',
    })
    expect(await child.exited).toBe(0)
    expect(await new Response(child.stdout).text()).toContain('已保留 tmux session')
  }
  const calls = readFileSync(trace, 'utf8')
  expect(calls).toContain('launchctl kickstart'); expect(calls).toContain('systemctl --user start')
  expect(calls).not.toContain('kill-session')
})
