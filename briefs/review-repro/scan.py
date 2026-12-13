import json, sys, glob, os, collections
LANE_COLS = ['id','kind','n','thread','status','last','runs','tokens_in','topic','title','anchor','closed_at','topic_done','created']
TH_COLS = ['id','lane','peer','state','stopped','stopped_at','last','key_kind','alias_of']
files = glob.glob(os.path.expanduser('~/cc-workspaces/*/.lanes/state.json')) + [os.path.expanduser('~/.claude/workspace-telegram/.lanes/state.json')]
bad = collections.Counter(); types = collections.Counter(); tot = collections.Counter()
for f in files:
    try: st = json.load(open(f, encoding='utf-8'))
    except Exception as e: print('unreadable', f, e); continue
    for l in (st.get('lanes') or {}).values():
        tot['lane'] += 1
        for c in LANE_COLS:
            v = l.get(c)
            if c == 'closed_at' and v is None: v = (l.get('rotated') or {}).get('at')
            if isinstance(v, (dict, list)): bad[('lane', c, type(v).__name__, os.path.basename(os.path.dirname(os.path.dirname(f))))] += 1
            types[('lane', c, type(v).__name__)] += 1
    for t in (st.get('threads') or {}).values():
        tot['thread'] += 1
        for c in TH_COLS:
            v = t.get(c)
            if isinstance(v, (dict, list)): bad[('thread', c, type(v).__name__, os.path.basename(os.path.dirname(os.path.dirname(f))))] += 1
            types[('thread', c, type(v).__name__)] += 1
    for k in ('outbound','inbound','thread_sent'):
        tot[k] += len(st.get(k) or {})
print(dict(tot)); print('BAD', dict(bad))
for k, n in sorted(types.items()): print(k, n)
