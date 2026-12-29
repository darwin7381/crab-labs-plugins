import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripAnsi, type MainPaneBinding } from './pane-look.ts'

const pane = 'forced-' + process.pid
const old = process.env.CHANNEL_BOT_TMUX_SESSION
process.env.CHANNEL_BOT_TMUX_SESSION = pane
const control = await import('./channel-bot-control.ts?forced-tier')
if (old === undefined) delete process.env.CHANNEL_BOT_TMUX_SESSION
else process.env.CHANNEL_BOT_TMUX_SESSION = old

for (const prior of ['/compact', '/model opus', '/model claude-sonnet-5-6']) test('/clear overtakes unfinished ' + prior, async () => {
  const root = mkdtempSync(join(tmpdir(), 'force-'))
  const transcript = join(root, 'main.jsonl'), manifest = join(root, 'manifest.json')
  writeFileSync(transcript, '')
  writeFileSync(manifest, '{"model":"sonnet"}')
  const started = Promise.withResolvers<void>()
  const logs: string[] = [], hits: string[] = []
  const fixture = (name: string) => readFileSync(join(import.meta.dir,'test-fixtures/wo168', name),'utf8')
  const idle = fixture('cc-02-idle.ansi'), confirm = fixture('yes-no-confirm-2.txt')
  let visibleAnsi = idle, sessionId = 'main'
  const fake = {
    async look() {
      const snapshot = visibleAnsi
      const visible = stripAnsi(snapshot)
      return {cmd:'2.1.332',path:root,inMode:false,paneId:'%7',visible,visibleAnsi:snapshot,text:visible}
    },
    async sendKeys(id:string, ...keys:string[]) {
      expect(id).toBe('%7')
      hits.push(...keys)
      if (keys[0] === prior) {
        if (prior === '/model opus') visibleAnsi=confirm
        started.resolve()
      } else if (keys[0] === 'Escape') visibleAnsi=idle
      else if (keys[0] === '/clear') sessionId = 'fresh'
    },
  }
  const ctl = control.configureMainModel(() => ({pid:101,sessionId,transcript}),fake as unknown as MainPaneBinding,manifest,e=>{throw e},async()=>{throw Error('stale restart')})
  if (prior.endsWith('5-6')) {
    const look = ctl.preempt.bind(ctl)
    ctl.preempt = async () => {
      await look()
      visibleAnsi = confirm.replaceAll('Opus 5','Sonnet 5.6')
    }
  }
  Object.assign((ctl as any).io, {verifyMs:750,tries:1,scope:undefined})
  const send = (cmd:string) => control.forwardSharedTuiSlash(cmd,pane,async s=>{logs.push(s)})
  try {
    const pending = send(prior)
    await started.promise
    await send('/clear')
    expect(logs).toContain('✅ 主對話已清除')
    await pending
    await Bun.sleep(225)
    expect(hits).toEqual([prior,'Enter',...(prior.startsWith('/model') ? ['Escape'] : []),'/clear','Enter'])
  } finally { rmSync(root,{recursive:true,force:true}) }
})

for (const screen of ['cc-05-model.ansi', 'lab-mcp.ansi','lab-resume-picker.txt','yes-no-confirm-2.txt','agents','stubborn','draft','synchronized']) {
  test('/clear after a returned command on ' + screen, async () => {
    const root = mkdtempSync(join(tmpdir(), 'released-'))
    const transcript = join(root,'main.jsonl'), manifest = join(root,'manifest.json')
    writeFileSync(transcript, '')
    writeFileSync(manifest, '{}')
    const hits: string[] = [], logs: string[] = []
    const fixture = (name: string) => readFileSync(join(import.meta.dir,'test-fixtures/wo168',name),'utf8')
    const idle = fixture('cc-02-idle.ansi')
    const menu = fixture('lab-model-menu-stale-waiting-line.txt')
    let sessionId='main', visibleAnsi = screen === 'draft' ? '───────────────────\n❯ still typing\n───────────────────'
      : screen === 'agents' ? menu.replace('Select model','Agents')
      : screen === 'stubborn' || screen === 'synchronized' ? menu : fixture(screen)
    const fake = {
      async look() {
        const visible=stripAnsi(visibleAnsi)
        return {cmd:'2.1.332',path:root,inMode:false,synchronized:screen==='synchronized',paneId:'%7',visible,visibleAnsi,text:visible}
      },
      async sendKeys(_:string,...keys:string[]) {
        hits.push(...keys)
        if (keys[0]==='Escape' && screen!=='stubborn') visibleAnsi=idle
        if (keys[0]==='/clear') sessionId='fresh'
      },
    }
    const ctl=control.configureMainModel(()=>({pid:101,sessionId,transcript}),fake as unknown as MainPaneBinding,manifest,e=>{throw e},async()=>{throw Error('stale restart')})
    Object.assign((ctl as any).io,{verifyMs:750,tries:1,scope:undefined})
    try {
      await control.forwardSharedTuiSlash('/clear',pane,async s=>{ logs.push(s) })
      if (screen==='stubborn') {
        expect(hits).toEqual(['Escape'])
        expect(logs.at(-1)).toContain('沒送：畫面上是')
      } else if (screen==='draft'||screen==='synchronized') expect(hits).toEqual([])
      else {
        expect(hits).toEqual(['Escape','/clear','Enter'])
        expect(logs).toContain('✅ 主對話已清除')
      }
    } finally { rmSync(root,{recursive:true,force:true}) }
  })
}
