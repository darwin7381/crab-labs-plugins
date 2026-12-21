"""Actual SIGKILL on disposable Bun or Python children. No service or real CLI."""
import ctypes, fcntl, json, os, shutil, signal, subprocess, sys, time
from pathlib import Path
T = Path.cwd()
assert T == Path(os.environ['TMPDIR']) and T.name.startswith('rel-')
sys.path.insert(0,str(T/'accounts/tests'))
from fleet import auth, ALICE, BOB
# Reap any child orphaned by a deliberate kill in this process only.
assert ctypes.CDLL(None).prctl(36,1,0,0,0)==0
plugin=T/'plugins/telegram-http'
driver=plugin/'driver.ts'
shutil.copyfile(Path(__file__).with_name('driver.ts'),driver)
program='''#!/usr/bin/python3
import os,sys,json,time
from pathlib import Path
d=Path(__file__).parent
args=sys.argv[1:]
if args==['app-server']:
    email='bob@example.test' if Path(os.environ['CODEX_HOME']).name=='bob@example.test' else 'alice@example.test'
    for line in sys.stdin:
        msg=json.loads(line)
        if 'id' in msg:
            print(json.dumps({'id':msg['id'],'result':{'account':{'email':email},'rateLimits':{'primary':{'usedPercent':1}}}}),flush=True)
    sys.exit(0)
def emit(**e): print(json.dumps(e),flush=True)
emit(type='thread.started',thread_id='thread')
emit(type='turn.started')
again='resume' in args
with (d/'ran').open('a') as f: print('continue' if again else 'first',file=f)
if not again:
    emit(type='item.completed',item={'type':'command_execution','status':'completed'})
    if os.getenv('TEST_STAGE')=='gate': emit(type='error',code=429,message='refused')
    (d/'cli').write_text(str(os.getpid()))
    for _ in range(600):
        if (d/'finish').exists(): break
        time.sleep(.01)
    (d/'old-ended').touch()
    if os.getenv('TEST_STAGE')=='gate': sys.exit(1)
elif not (d/'old-ended').exists():
    (d/'overlap').touch()
Path(args[args.index('-o')+1]).write_text('done')
emit(type='item.completed',item={'type':'agent_message','text':'done'})
emit(type='turn.completed')
'''
def wait_for(check):
    for i in range(450):
        if check(): return
        time.sleep(.01)
    raise AssertionError('local barrier timeout')
def busy(path):
    with path.open('a') as f:
        try: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: return True
        return False
def run_case(stage):
    home=T/('crash-'+stage)
    root=home/'root'
    journal=root/'.runner/state.json'
    own=root/'.codex-home'
    own.mkdir(parents=True,mode=0o700)
    (own/'config.toml').write_text('model="test"')
    for leaf in ['auth.json','auth.lock']:
        (own/leaf).write_bytes(auth(ALICE) if leaf.endswith('json') else b'')
        (own/leaf).chmod(0o600)
    slot=home/'.codex-accounts'/BOB
    slot.mkdir(parents=True)
    (slot/'auth.json').write_bytes(auth(BOB))
    (slot/'auth.json').chmod(0o600)
    (slot/'auth.lock').touch(mode=0o600)
    cli=home/'fake'
    cli.write_text(program);cli.chmod(0o700)
    env=dict(os.environ,HOME=str(home),CODEX_RUNNER_AGENT='review',CODEX_BIN=str(cli),
       CODEX_RUNNER_ROOT=str(root),CODEX_RUNNER_TMUX_ROOT=str(home/'tmux'),
       CODEX_RUNNER_SWAP_TOOL=str(T/'accounts/tools/codex-swap.py') if stage=='gate' else '',
       ONSEN_BASE='http://fixture.invalid',TEST_STAGE=stage)
    procs=[]
    def start():
        proc=subprocess.Popen(['bun',str(driver)],env=env,cwd=plugin)
        procs.append(proc)
        return proc
    def job(): return json.loads(journal.read_text())['jobs'][0]
    try:
        first=start()
        wait_for(lambda:(home/('waiting' if stage=='before' else 'cli')).exists())
        gate=job()['pid']
        assert int(Path(f'/proc/{gate}/stat').read_text().rsplit(') ',1)[1].split()[1])==first.pid
        assert busy(own/'.jobs.lock')
        if stage=='gate':
            child=int((home/'cli').read_text())
            assert int(Path(f'/proc/{child}/stat').read_text().rsplit(') ',1)[1].split()[1])==gate
            os.kill(gate,signal.SIGKILL)
            time.sleep(.35)
            assert busy(own/'.jobs.lock'), 'C3 CLI lost the lock with its supervisor'
            assert not (home/'old-ended').exists() and Path(f'/proc/{child}').exists()
            assert not (own/'swap-log.jsonl').exists()
            assert not (home/'overlap').exists()
            assert job()['state'] in ('running','held')
            (home/'finish').touch()
            assert first.wait(timeout=4)==0 and job()['state']=='held'
            assert (home/'ran').read_text().splitlines()==['first']
            print('C3 CLI retained its lock, partial stream held after exit')
        else:
            first.kill()
            assert first.wait(timeout=3)==-9
            assert not busy(root/'.runner/.runner.lock') and not busy(own/'.runner-owner.lock')
            if stage=='before':
                wait_for(lambda:not busy(own/'.jobs.lock'))
                assert start().wait(timeout=4)==0 and job()['state']=='held'
                assert not (home/'ran').exists()
                print('C1 runner killed before grant: gate released locks, zero launches, held')
            else:
                assert busy(own/'.jobs.lock')
                second=start()
                wait_for(lambda:busy(root/'.runner/.runner.lock'))
                time.sleep(.12)
                (home/'finish').touch()
                assert second.wait(timeout=4)==0 and job()['state']=='done'
                assert (home/'ran').read_text().splitlines()==['first']
                print('C2 runner killed after grant: adopted, one launch, done')
    finally:
        (home/'finish').touch()
        for p in procs:
            if p.poll() is None:
                try: p.wait(timeout=2)
                except subprocess.TimeoutExpired: p.kill();p.wait()
        for i in range(800):
            try:
                if os.waitpid(-1,os.WNOHANG)[0]==0: time.sleep(.01)
            except ChildProcessError: break
        else: raise AssertionError('child not reaped')
for case in ['before','after','gate']: run_case(case)
