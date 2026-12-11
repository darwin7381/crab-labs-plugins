import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MainPaneBinding } from './pane-look'
import { Registry, Streams } from './onsen-status'

const installed = !!Bun.which('tmux')
test.skipIf(!installed)('the registered pane survives split and window focus changes, and rejects another server or a recreated session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'))
  const socket = join(dir, 'a'), otherSocket = join(dir, 'b')
  const tmux = (s: string, ...args: string[]) => execFileSync('tmux', ['-S',s,'-f','/dev/null',...args], { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trimEnd()
  const name = 'model-main'
  const create = (s: string, label: string) => tmux(s, 'new-session','-d','-s',name,'-P','-F','#{pane_id} #{pane_pid}', 'printf "%s\\n" "'+label+'"; exec sleep 120')
  try {
    const [id, pid] = create(socket, 'Fable 5.2').split(' ')
    // the pane's command prints its label after tmux returns: on a loaded machine a look taken at once saw an empty pane
    for (let i = 0; i < 100 && !tmux(socket, 'capture-pane', '-p', '-t', id!).includes('Fable 5.2'); i++) await new Promise(r => setTimeout(r, 30))
    const main = { sessionId:'main', pid:Number(pid), transcript:join(dir,'main.jsonl') }
    const binding = new MainPaneBinding(name, socket)
    const read = () => binding.look(main)
    const other = tmux(socket, 'split-window','-t',id,'-P','-F','#{pane_id}','printf "Opus 5.5\\n"; exec sleep 120')
    tmux(socket, 'select-pane','-t',other)
    expect(tmux(socket,'display-message','-p','-t',name,'#{pane_id}')).toBe(other)
    let look = await read()
    expect(look?.paneId).toBe(id); expect(look?.visible).toContain('Fable 5.2')
    tmux(socket, 'new-window','-t',name,'printf "Opus 5.5\\n"; exec sleep 120')
    expect(tmux(socket,'display-message','-p','-t',name,'#{pane_id}')).not.toBe(id)
    look = await read()
    expect(look?.visible).toContain('Fable 5.2'); expect(look?.visible).not.toContain('Opus')
    expect(await binding.look({...main,paneId:other})).toBeNull()
    expect(create(otherSocket, 'Opus 5.5').split(' ')[0]).toBe(id)
    expect(await new MainPaneBinding(name, otherSocket).look(main)).toBeNull()
    tmux(socket,'new-session','-d','-s','keep-server','exec sleep 120')
    tmux(socket,'kill-session','-t','='+name); create(socket,'Opus 5.5')
    expect(await read()).toBeNull()
  } finally {
    for (const s of [socket,otherSocket]) try { tmux(s,'kill-server') } catch {}
    rmSync(dir,{recursive:true,force:true})
  }
})

test('a newer interactive sibling in the same workspace cannot replace the known main', () => {
  const reg = new Registry({dir:'',workspace:'/workspace',tmux:'test',transcripts:() => null,connected:() => false,alive:() => true})
  const entry = (sessionId: string, pid: number, tmux = 'test') => ({sessionId,pid,cwd:'/workspace',kind:'interactive',status:'idle',tmux})
  reg.files = () => ({ entries:[entry('main',12),entry('newer',13),entry('other',14,'another')], bad:[], unsettled:new Set() })
  const peers = new Set([12,13])
  expect(reg.modelMain(null, peers)).toBeNull()
  expect(reg.modelMain('main', peers)?.pid).toBe(12)
  expect(reg.modelMain('newer', peers)?.pid).toBe(13)
  expect(reg.modelMain('gone', peers)).toBeNull()
  expect(reg.modelMain(null, new Set())).toBeNull()
  expect(reg.modelMain(null, new Set([12]))?.pid).toBe(12)
  expect(reg.modelMain('main', new Set([13]))).toBeNull()

})

test('a partial live registry record blocks control across status reads until the candidate is identified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'))
  const reg = new Registry({dir, workspace:dir, tmux:'test', transcripts:() => null, connected:() => false, alive:() => true})
  const original = {pid:101, sessionId:'original', cwd:dir, kind:'interactive', status:'idle'}
  const sibling = {...original, pid:102, sessionId:'sibling'}
  const hook = {sessionId:'sibling', pid:102, transcript:join(dir, 'sibling.jsonl')}
  const path = join(dir, '101.json')
  const peers = new Set([101,102])
  try {
    writeFileSync(join(dir, '102.json'), JSON.stringify(sibling))
    const partial = Object.keys(original).map(key => JSON.stringify(Object.fromEntries(Object.entries(original).filter(([k]) => k !== key))))
    for (const data of [...partial, '{', JSON.stringify({...original, cwd:'   '}), JSON.stringify({...original, pid:103}), JSON.stringify({...original, status:'unknown'})]) {
      writeFileSync(path, data)
      reg.files()
      expect(reg.modelMain(null, peers)).toBeNull()
      expect(reg.modelMain('sibling', peers, hook)).toBeNull()
    }
    writeFileSync(path, JSON.stringify(original))
    expect(reg.modelMain(null, peers)).toBeNull()
    expect(reg.modelMain('original', peers, { ...hook, sessionId: 'original' })).toBeNull()
    expect(reg.modelMain('original', peers)?.pid).toBe(101)
    expect(reg.modelMain('sibling', peers, hook)).toMatchObject(hook)
    rmSync(path)
    expect(reg.modelMain(null, new Set([101]))).toBeNull()
    expect(reg.modelMain(null, new Set([102]))?.pid).toBe(102)
  } finally { rmSync(dir, {recursive:true, force:true}) }
})

test('a closed, unknown or unready notification stream cannot vouch for a model pane', () => {
  const open = new Map([['s1',true], ['s2',false]])
  const streams = new Streams({open: () => open})
  const live = (id: string) => open.get(id) === true
  expect(streams.modelPeers(live).size).toBe(0)
  streams.note('s1', 10)
  expect([...streams.modelPeers(live)]).toEqual([10])
  expect(streams.modelPeers(() => false).size).toBe(0)
  open.set('s2',true)
  expect(streams.modelPeers(live).size).toBe(0)
  streams.note('s2',11)
  expect([...streams.modelPeers(live)]).toEqual([10,11])
  open.set('s1',false)
  expect([...streams.modelPeers(live)]).toEqual([11])
})

test.skipIf(!installed)('the target window checks synchronize-panes in tmux for every command and confirmation key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's-')), socket = join(dir, 's')
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' })
  try {
    tmux('new-session', '-ds', 'model', 'exec cat')
    tmux('split-window', '-t', 'model:', 'exec cat')
    tmux('new-window', '-t', 'model:', 'exec cat')
    const binding = new MainPaneBinding('model', socket)
    tmux('set-window-option', '-t', '%0', 'synchronize-panes', 'on')
    for (const keys of [['/model opus', 'Enter'], ['Down'], ['Enter']]) {
      await expect(binding.sendKeys('%0', ...keys)).rejects.toThrow('這一格開著同步輸入，沒送')
    }
    expect(tmux('capture-pane', '-pt', '%0').trim()).toBe('')
    expect(tmux('capture-pane', '-pt', '%1').trim()).toBe('')
    tmux('set-window-option', '-t', '%0', 'synchronize-panes', 'off')
    await binding.sendKeys('%0', '/model opus[1m]', 'Enter')
    expect(tmux('capture-pane', '-pt', '%0')).toContain('/model opus[1m]')
    expect(tmux('capture-pane', '-pt', '%1').trim()).toBe('')
  } finally {
    try { tmux('kill-server') } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})
