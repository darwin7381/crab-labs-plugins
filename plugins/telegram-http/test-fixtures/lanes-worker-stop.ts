// Exercise an actual spawned worker. Keep RLIMIT_FSIZE inside this disposable
// process and only lower it after the worker and its SID file exist.
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [root, mode] = process.argv.slice(2)
process.env.GENESIS_LANES = '1'
process.env.LANES_FLOOD_CONTROL = '0'
process.env.LANES_DIR = root
process.env.LANES_ROUTER = join(import.meta.dir,'lab-router.json')
const L = await import('../lanes.ts')
const worker = join(root, 'worker.sh')
writeFileSync(worker, '#!/bin/sh\nexec sleep 10\n', {mode:0o700})
L.__setClaudeBin(worker)
L.__setLaneMaxRun(mode === 'stop' ? 5000 : 200)
let alerts = 0
L.lanesInit({role:'tg',agent:'test',workspaceDir:root,transcriptDir:root,httpPort:0,
  log(){},authOk:()=>false,stateAlert:()=>alerts++})
const d = await L.routeEvent({id:'mesh-test',source:'mesh',from:'scheduler',verified:true,
  text:'[scheduled][slow-check][run:601][P3][routine] slow-check',meta:{},notif:{method:'',params:{}}})
assert(d.lane,d.rule)
const id = d.lane!, lane = L.__lanesState().lanes[id], run = L.__runTok(id)!
const sid = join(root,'run','sid',lane.session_id+'.pid'), cfg = join(root,'run',run.runId+'.mcp.json')
const pid = Number(readFileSync(sid,'utf8'))
const alive = () => { try { process.kill(pid,0); return true } catch { return false } }
assert(pid > 0 && alive() && existsSync(cfg))
let kills = 0
const kill = ChildProcess.prototype.kill
ChildProcess.prototype.kill = function(signal) {
  if (this.pid === pid && signal === 'SIGKILL' && ++kills === 1 && mode === 'deadline') return false
  return kill.call(this,signal)
}
try {
  const j = L.__journal()
  if (mode === 'disk') {
    process.on('SIGXFSZ',()=>{})
    const limit = (soft:string) => {
      const r = Bun.spawnSync(['python3','-c',
        'import os,resource; p=os.getppid(); f=resource.RLIMIT_FSIZE; hard=resource.prlimit(p,f)[1]; resource.prlimit(p,f,('+soft+',hard))'])
      assert(r.success,r.stderr.toString())
    }
    limit('0')
    try { assert.throws(()=>j.write('msg','disk-full','queued'),/disk I\/O error/) }
    finally { limit('hard') }
    assert(j.failed && !L.LANES_ON && alerts === 1)
    await Bun.sleep(250) // fatal shutdown must work without an explicit stop
    assert(!alive() && !L.runningLanes().length)
  }
  let drained = false
  const stop = L.stopLanes().then(()=>{drained = true})
  await Promise.race([stop,new Promise(r=>setTimeout(r,1000).unref())])
  const afterStop = {alive:alive(), running:L.runningLanes().length, drained}
  const result = {afterStop, alive:alive(), running:L.runningLanes().length, busy:L.laneBusy(id),
    sid:existsSync(sid), config:existsSync(cfg), registered:!!L.__runToken(run), kills, alerts}
  console.log(JSON.stringify(result))
} finally {
  if (alive()) process.kill(pid,'SIGKILL')
}
