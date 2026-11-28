import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MainPaneBinding, modelPressAvailable, sendSwitchCommand, pressModelConfirmation } from './pane-look'
import { Registry } from './onsen-status'

const installed = !!Bun.which('tmux')
test.skipIf(!installed)('the registered pane survives split and window focus changes, and rejects another server or a recreated session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'))
  const socket = join(dir, 'a'), otherSocket = join(dir, 'b')
  const tmux = (s: string, ...args: string[]) => execFileSync('tmux', ['-S',s,'-f','/dev/null',...args], { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trimEnd()
  const name = 'model-main'
  const create = (s: string, label: string) => tmux(s, 'new-session','-d','-s',name,'-P','-F','#{pane_id} #{pane_pid}', 'printf "%s\\n" "'+label+'"; exec sleep 120')
  try {
    const [id, pid] = create(socket, 'Fable 5.2').split(' ')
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
  expect(reg.modelMain(null)).toBeNull()
  expect(reg.modelMain('main')?.pid).toBe(12)
  expect(reg.modelMain('newer')?.pid).toBe(13)
  expect(reg.modelMain('gone')).toBeNull()
})

test('a partial live registry record blocks control across status reads until the candidate is identified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'))
  const reg = new Registry({dir, workspace:dir, tmux:'test', transcripts:() => null, connected:() => false, alive:() => true})
  const original = {pid:101, sessionId:'original', cwd:dir, kind:'interactive', status:'idle'}
  const sibling = {...original, pid:102, sessionId:'sibling'}
  const hook = {sessionId:'sibling', pid:102, transcript:join(dir, 'sibling.jsonl')}
  const path = join(dir, '101.json')
  try {
    writeFileSync(join(dir, '102.json'), JSON.stringify(sibling))
    const partial = Object.keys(original).map(key => JSON.stringify(Object.fromEntries(Object.entries(original).filter(([k]) => k !== key))))
    for (const data of [...partial, '{', JSON.stringify({...original, pid:103}), JSON.stringify({...original, status:'unknown'})]) {
      writeFileSync(path, data)
      reg.files()
      expect(reg.modelMain(null)).toBeNull()
      expect(reg.modelMain('sibling', hook)).toBeNull()
    }
    writeFileSync(path, JSON.stringify(original))
    expect(reg.modelMain(null)).toBeNull()
    expect(reg.modelMain('original')?.pid).toBe(101)
    expect(reg.modelMain('sibling', hook)).toEqual(hook)
    rmSync(path)
    expect(reg.modelMain(null)?.pid).toBe(102)
  } finally { rmSync(dir, {recursive:true, force:true}) }
})

test.skipIf(!installed)('tmux consumes confirmation authority on external keys, pastes and its first answer', async () => {
  const dir = mkdtempSync(join(tmpdir(),'p-')), socket = join(dir,'c')
  const tm = (...keys: string[]) => execFileSync('tmux',['-S',socket,...keys],{encoding:'utf8'}).trim()
  const id = tm('new-session','-d','-s','guard','-P','-F','#{pane_id}','cat')
  try {
    for (const input of ['send-keys','paste-buffer','own confirmation']) {
      expect(await modelPressAvailable(id,socket)).toBe(true)
      const {press} = await sendSwitchCommand(id,'/model opus',true,socket)
      expect(tm('display-message','-p','-t',id,'#{@crab_model_press}')).toBe(press)
      if (input === 'send-keys') tm('send-keys','-t',id,'Down')
      else if (input === 'paste-buffer') { tm('set-buffer','-b','draft','draft'); tm('paste-buffer','-b','draft','-t',id) }
      else await pressModelConfirmation(id,'Enter',press,Date.now(),socket)
      const before = tm('capture-pane','-p','-t',id)
      await expect(pressModelConfirmation(id,'Enter',press,Date.now(),socket)).rejects.toThrow('已失效')
      await expect(pressModelConfirmation(id,'Escape',press,Date.now(),socket)).rejects.toThrow('已失效')
      expect(tm('capture-pane','-p','-t',id)).toBe(before)
    }
    tm('set-hook','-p','-t',id,'after-send-keys[9]','display-message -p existing')
    expect(await modelPressAvailable(id,socket)).toBe(false)
  } finally { tm('kill-server'); rmSync(dir,{recursive:true,force:true}) }
})
