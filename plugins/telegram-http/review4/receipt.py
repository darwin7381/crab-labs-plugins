"""Independent relay schedules. The sink and Claude probe are always local doubles."""
import fcntl, os, json, sys, time, subprocess, runpy
from pathlib import Path
from unittest.mock import patch
T=Path.cwd()
assert T==Path(os.environ['TMPDIR']) and T.name.startswith('rel-')
sys.path.insert(0,str(T/'jcs/tools/harness/tests'))
from test_usage_wall_round3 import Case, ack, START

# Y03 prolonged absence: heartbeat refreshed, history stale, successful release can never advance the cursor.
c=Case('late-receipt')
old=c.row('z')
c.put(dict(old,runner_events=[old]))
c.tick(lambda *_:ack())
c.t+=1
alarm=c.row('z',restarted_at=c.g['iso'](c.t),probe_blind=True)
c.t+=1
clear=c.row('z',in_wall=False)
c.t+=1
last=c.row('z',episode='e2',in_wall=False)
sent=[]
for i in range(10):
    c.t+=300
    c.put(dict(c.row('z',episode='e2',in_wall=False),runner_events=[old,alarm,clear,last]))
    c.tick(lambda row,_:sent.append(row) or ack())
mark=c.mark('z')
assert len(sent)==10 and all(not r['in_wall'] and r['episode']=='e2' for r in sent)
assert mark['ok'] and not mark['active'] and mark['cursor']==last['updated_at']
assert len(list(c.dir.glob('.alert-*')))==2
# Exercise the actual downgrade command with a clean, stopped Codex journal.
root=c.d/'root'
(root/'.runner').mkdir(parents=True)
j=dict(v=1,jobs=[],seq=0,sessions={},episode=dict(id='e2',events=[old,alarm,clear,last],confirmed_at=last['updated_at']))
def guard():
    (root/'.runner/state.json').write_text(json.dumps(j))
    return subprocess.run(['bun','codex-runner.ts','--check-downgrade'],
        cwd=T/'plugins/telegram-http/codex-runner',timeout=5,capture_output=True,
        env=dict(os.environ,CODEX_RUNNER_ENGINE='codex',CODEX_RUNNER_AGENT='z',CODEX_RUNNER_ROOT=str(root)))
sys.path.insert(0,str(T/'accounts/tests'))
from fleet import ALICE, auth
d=root/'.codex-home'
d.mkdir(mode=0o700)
for name in ['auth.json','auth.lock']:
    (d/name).write_bytes(auth(ALICE) if name.endswith('json') else b'')
    (d/name).chmod(0o600)
out=guard()
assert out.returncode==0, out.stderr
mark['episode']='e1'
c.g['save'](c.dir/'.runner-z.json.pushed',mark)
assert guard().returncode==2
print('Y03 ten accepted inactive snapshots, two local alerts, downgrade allowed only on matching receipt')
