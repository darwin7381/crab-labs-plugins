"""Only the fixture and test inputs are adapted. Never patch main's implementation."""
from pathlib import Path
import os, subprocess as sp, sys, runpy, json
root = Path.cwd()
assert root == Path(os.environ['TMPDIR']) and root.name.startswith('rel-')
here = Path(__file__).parent
p = root / 'plugins/telegram-http'
review = Path(sys.argv[1])
fixture = (here.parent / 'runner-review-fixture.ts').read_text()
fixture = '\n'.join(x for x in fixture.splitlines() if 'runner-wall.ts' not in x and 'group-probe.ts' not in x)
fixture = fixture.replace('...newEpisode(cfg.agent,iso())', "id:'test'").replace('loginIdentity(cfg)', 'null')
(p / 'runner-review-fixture.ts').write_text(fixture)
src = (review / 'runner.test.ts').read_text()
def section(a,b):
    start = src.index(a)
    return src[start:src.index(b,start)]
# Identical work, with assertions for old APIs and observations on main.
tests = section('import {test','import {effectiveModel') + section('const patchCLI','const storeFor') + section('const fakeRow','for(const engine')
tests += section("test('X03", "test('X06").replace('GreaterThanOrEqual(2)', 'GreaterThanOrEqual(1)').replace('expect(r.save()).toBe(true)', 'r.save()').replace('expect(r.storageFailed).toBe(true)', '')
tests = tests.replace("attached only to A", "attached to A and B").replace("[['B-only.txt'],[]]", "[['B-only.txt'],['B-only.txt']]").replace("['/v1/calls/1/state']", "['/v1/calls/1/state','/v1/calls/2/state']")
tests += section("test('X13", "test('X14").replace('const got=agyEvents(nd(', "const file=join(f.home,'agy');writeFileSync(file,nd(").replace('expect([got.answer', 'const got=readAgyEvents(file);expect([got.answer')
tests += section('for(const mode', "test('X18").replace("expect(events.get('50')[0].kind).toBe('background')","expect(events.get('50')[0].kind).toBe('not_taken')").replace("expect(g.calls.some(([m,p])=>m==='GET' && p==='/v1/items/49')).toBe(true)", '')
tests += section("test('X22", "test('X23")
tests += section("test('X27", "test('X28").replace('if(ok && r.items', 'if(r.items')
tests += section("test('X29", "test('X30")
(p / 'baseline.test.ts').write_text(tests + (here/'prior.ts').read_text())
sp.run(['bun','test','--timeout','15000','./baseline.test.ts'],cwd=p,check=True)

# Use the actual pre-branch setup and installation clauses with the review's stubs.
deploy = (review / 'deploy.py').read_text()
schedule=(root/'tools/harness/install.sh').read_text().split('# usage-wall keeper (WO-120):',1)[1].split('\n',1)[1]
subprocess = sp
exec(deploy[deploy.index('def sched('):deploy.index('linux=home/')])
assert sched(root/'linux','Linux',True) == 0
assert 'enable --now usage-wall-keeper.timer' in (root/'linux/ops').read_text()
assert sched(root/'mac','Darwin') == sched(root/'mac','Darwin') == 0
assert (root/'mac/ops').read_text().count('bootstrap') == 1
print('Z02 Linux keeper enabled despite relay failure injection. Darwin unchanged keeper is not reloaded.')
for command in ['sync-runner','auto-runner','restore-runner']:
    res=sp.run([sys.executable,'tools/codex-swap.py',command,str(root/'home'),'review'],capture_output=True)
    assert res.returncode == 1 and 'usage:' in json.loads(res.stdout)['error']
print('Z05–07 Z11 X07–09 X23 X31 helper rejected all three runner commands')
os.environ['USAGE_WALL_DIR']=str(root/'wall')
g=runpy.run_path('tools/harness/usage_wall.py')
d=Path(g['DIR'])/'runners'
d.mkdir(parents=True,exist_ok=True)
start = int(g['now_s']())
def snapshot(name, delta, **overrides):
    return dict(dict(agent=name, tmux='runner-'+name, writer='codex-runner', engine='codex',
                     episode='e1', in_wall=True, updated_at=g['iso'](start+delta)), **overrides)
def tick(row):
    (d/(row['tmux']+'.json')).write_text(json.dumps(row))
    assert not list(g['state_files']())
    sp.run([sys.executable,'tools/harness/usage_wall.py','--relay-runners'],input=b'{}',check=True)
    assert not list(d.glob('.*.pushed'))

tick(snapshot('a',0))
(d/'runner-a.json').unlink()
for n in range(1,13):
    tick(snapshot('b',n*60))
print('Y01 A removed then 12 B heartbeats, no runner reader or marks')
old=snapshot('z',0)
alarm=snapshot('z',1,restarted_at=g['iso'](start+1),probe_blind=True)
clear=snapshot('z',2,in_wall=False)
latest=snapshot('z',3,episode='e2',in_wall=False)
for n in range(2):
    tick(dict(latest,runner_events=[alarm,clear,latest]))
print('Y02 two E2 clears with E1 history, no scheduler updates')
tick(dict(old,runner_events=[old]))
for n in range(1,11):
    tick(dict(latest,updated_at=g['iso'](start+n*300),runner_events=[old,alarm,clear,latest]))
print('Y03 ten 300 s heartbeat updates after a stale E1 alarm, no cursor or relay')

# Pre-branch personal switch operated in place. These two links are the
# topology created by the archived runner's --setup (checked above).
import base64
profiles=runpy.run_path('tools/codex-swap.py')['Profiles']()
profiles.live.parent.mkdir(mode=0o700,exist_ok=True)
profiles.store.mkdir(mode=0o700,exist_ok=True)
def synthetic(email, revision):
    payload=base64.urlsafe_b64encode(json.dumps(dict(email=email)).encode()).decode().rstrip('=')
    return json.dumps(dict(tokens=dict(id_token='mock.'+payload+'.mock',access_token=revision,refresh_token=revision))).encode()
a,b='alpha@example.test','bravo@example.test'
profiles.live.write_bytes(synthetic(a,'v1'))
one,two=(root/name for name in ('first-copy','second-copy'))
for f in (one,two): f.symlink_to(profiles.live)
profiles.save(b,synthetic(b,'v1'))
# A directory prevents writing machine metadata. No metadata is needed to
# propagate an in-place switch to the original symlinks.
(profiles.store/'.machine.json').mkdir()
assert profiles.switch(b)['ok']
assert all(profiles.email_of(f.read_bytes())==b for f in (one,two))
assert one.samefile(two)
one.write_bytes(synthetic(b,'v2'))
assert two.read_bytes()==synthetic(b,'v2')
print('Z06 Z07 Z11 real legacy switch with blocked metadata, both linked runners changed. Simulated v2 visible from both.')
