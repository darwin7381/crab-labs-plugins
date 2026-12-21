"""Only signals children launched in this process tree. No installed CLI or server."""
import ctypes, fcntl, json, os, signal, subprocess, sys, time, runpy
from pathlib import Path
T=Path.cwd()
assert T==Path(os.environ['TMPDIR']) and T.name.startswith('rel-')
assert ctypes.CDLL(None).prctl(36,1,0,0,0)==0
sys.path.insert(0,str(T/'accounts/tests'))
from fleet import auth, ALICE, BOB
plugin=T/'plugins/telegram-http'
driver=plugin/'local-driver.ts'
base=(Path(__file__).parents[1]/'review3/driver.ts').read_text()
driver.write_text(base.replace('import {mkdirSync, writeFileSync}', 'import {mkdirSync,writeFileSync,existsSync}').replace(
    'const r:any=new CodexRunner(cfg)',"""
const paused=process.env.TEST_STAGE==='paused'
if(paused) cfg.take=true
const r:any=new CodexRunner(cfg)
let marker:any
if(paused){ r.take.checking=false;r.peek.reset=()=>{} }
""").replace('  if(process.env.TEST_STAGE',"""
  if(paused){
    if(p.endsWith('/report'))marker={kind:b.outcome,note:b.note,claim_id:'lease'}
    if(p.includes('/items?'))return {status:200,json:{items:[],changed_after:'ok'}}
    if(m==='GET' && p==='/v1/items/21'){
      if(r.state.jobs[0].pid){
        writeFileSync(join(root,'waiting'),'')
        while(!existsSync(join(root,'reply')))await Bun.sleep(10)
      }
      const now=Date.now(),until=now+850
      writeFileSync(join(root,'expiry'),String(until))
      return {status:200,json:{as_of:new Date(now).toISOString(),data:{id:'21',member:'review',state:'claimed',events:marker?[marker]:[],
        claim:{id:'lease',connector:r.take.connector,expires_at:new Date(until).toISOString()}}}}
    }
  }
  if(process.env.TEST_STAGE""").replace("  r.save()", """
  if(paused) {
    r.state.jobs[0].item_id='21'
    r.state.items={'21':{claim:'lease',job:'j1',kind:'call',version:1,taken_at:new Date().toISOString()}}
  }
  r.save()"""))
program="""#!/usr/bin/python3
import json,os,time,sys
from pathlib import Path
if os.getenv('TEST_STAGE')=='closed': os.closerange(3,2048)
if os.getenv('TEST_STAGE')=='late':
    import signal
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
d=Path(__file__).parent
with (d/'ran').open('a') as f: print(time.time_ns()//1000000,file=f)
for e in [dict(type='thread.started',thread_id='thread'),dict(type='turn.started'),
          dict(type='item.completed',item=dict(type='command_execution',status='completed'))]:
    print(json.dumps(e),flush=True)
(d/'cli').write_text(str(os.getpid()))
for i in range(750):
    if (d/'finish').exists():break
    time.sleep(.01)
(d/'ended').touch()
Path(sys.argv[sys.argv.index('-o')+1]).write_text('done')
print(json.dumps(dict(type='item.completed',item=dict(type='agent_message',text='done'))))
print(json.dumps(dict(type='turn.completed')))
"""
def wait(check):
    for _ in range(400):
        if check(): return
        time.sleep(.01)
    raise AssertionError('child barrier timeout')
def status(pid):
    return Path(f'/proc/{pid}/stat').read_text().rsplit(') ',1)[1].split()
def busy(path):
    with path.open('a') as fd:
        try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return True
        return False
def run(stage):
    home=T/('process-'+stage)
    root=home/'root'
    state=root/'.runner/state.json'
    own=root/'.codex-home'
    def install(d,name):
        d.mkdir(parents=True,mode=0o700)
        (d/'auth.json').write_bytes(auth(name))
        (d/'auth.json').chmod(0o600)
        (d/'auth.lock').touch(mode=0o600)
    install(own,ALICE)
    install(home/'.codex-accounts'/BOB,BOB)
    install(home/'.codex',ALICE)
    (own/'config.toml').write_text('model="model"')
    cli=home/'fixture'
    cli.write_text(program);cli.chmod(0o700)
    env=dict(os.environ,HOME=str(home),CODEX_BIN=str(cli),TEST_STAGE=stage,
        CODEX_RUNNER_ROOT=str(root),CODEX_RUNNER_AGENT='review',CODEX_RUNNER_SWAP_TOOL='',
        CODEX_RUNNER_TIMEOUT_S='1' if stage in ('orphan','late') else '30',
        CODEX_RUNNER_KILL_GRACE_S='1' if stage=='late' else '0.1',
        CODEX_RUNNER_TMUX_ROOT=str(home/'tmux'),ONSEN_BASE='http://fixture.invalid')
    def job():return json.loads(state.read_text())['jobs'][0]
    def follow():
        tool=T/'accounts/tools/codex-swap.py'
        res=subprocess.run([sys.executable,'-I','-B',str(tool),'sync-runner',str(own),'review'],env=env,capture_output=True,timeout=3,check=True)
        return json.loads(res.stdout)['status']
    def assign():
        res=subprocess.run([sys.executable,'-B','-c',
          "import runpy,sys;assert runpy.run_path(sys.argv[1])['Profiles']().switch(sys.argv[2])['ok']",
          str(T/'accounts/tools/codex-swap.py'),BOB],env=env,capture_output=True,timeout=3)
        assert res.returncode==0
    p=subprocess.Popen(['bun',str(driver)],cwd=plugin,env=env)
    stopped=False
    try:
        wait(lambda:(home/('waiting' if stage=='paused' else 'cli')).is_file())
        gate=job()['pid']
        assert int(status(gate)[1])==p.pid and busy(own/'.jobs.lock')
        if stage=='paused':
            os.kill(gate,signal.SIGSTOP)
            stopped=True
            wait(lambda:status(gate)[0]=='T')
            (home/'reply').touch()
            wait(lambda:job()['state']=='running')
            time.sleep(.12)
            assert not (home/'ran').exists()
            p.kill()
            assert p.wait(timeout=2)==-9
            expiry=int((home/'expiry').read_text())
            wait(lambda:time.time()*1000>expiry+100)
            assert int(status(gate)[1])==os.getpid() and status(gate)[0]=='T'
            (home/'finish').touch()
            os.kill(gate,signal.SIGCONT)
            stopped=False
            wait(lambda:not busy(own/'.jobs.lock'))
            assert not (home/'ran').exists()
            print('C4 expired buffered grant, zero launches')
        else:
            child=int((home/'cli').read_text())
            assert int(status(child)[1])==gate
            assert follow()=='current'
            assign()
            assert follow()=='busy'
            os.kill(gate,signal.SIGKILL)
            wait(lambda:int(status(child)[1])==os.getpid())
            assert busy(own/'.jobs.lock') and follow()=='busy'
            assert p.wait(timeout=5)==0 and job()['state']=='held', (stage,job()['state'])
            if stage=='late': assert job()['timed_out']
            assert not (home/'ended').exists()
            assert not Path(f'/proc/{child}').exists() or status(child)[0] in ('X','Z')
            assert follow()=='switched'
            print('C6' if stage=='closed' else 'C5', stage, 'gate lost, CLI stopped, held before machine follow')
    finally:
        (home/'reply').touch()
        (home/'finish').touch()
        if stopped:
            try:
                if int(status(gate)[1]) in (p.pid,os.getpid()): os.kill(gate,signal.SIGCONT)
            except FileNotFoundError:pass
        if p.poll() is None:
            try:p.wait(timeout=2)
            except subprocess.TimeoutExpired:p.kill();p.wait(timeout=2)
        for _ in range(850):
            try:
                if os.waitpid(-1,os.WNOHANG)[0]==0:time.sleep(.01)
            except ChildProcessError:break
        else:raise AssertionError('child not reaped')
for stage in ['paused','orphan','closed','late']:run(stage)
