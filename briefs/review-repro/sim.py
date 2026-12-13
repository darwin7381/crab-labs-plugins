import json, sys, os, time
from datetime import datetime, timezone
f = os.path.expanduser(sys.argv[1])
st = json.load(open(f, encoding='utf-8'))
now = time.time()*1000; cutoff = now - 7*86400000
def ms(s):
    try: return datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()*1000
    except Exception: return float('nan')
lanes = st.get('lanes') or {}; threads = st.get('threads') or {}
cold, shared = [], set()
for l in lanes.values():
    if l.get('status') in ('closed','idle') and ms(l.get('last','')) < cutoff and (l.get('runs',0) > 0 or l.get('closed_at')) and not (l.get('topic_close') == 'pending' and not l.get('topic_done')):
        cold.append(l)
    else: shared.add(l.get('thread'))
coldids = {l['id'] for l in cold}
arch_threads = 0
for l in cold:
    t = threads.get(l['thread'])
    if not t or t.get('lane') != l['id'] or t['id'] in shared or not (ms(t.get('last','')) < cutoff): continue
    arch_threads += 1   # upper bound (ignores sent/title checks)
remaining_keyed_to_cold = sum(1 for t in threads.values() if t.get('key_kind') and not t.get('alias_of') and t.get('lane') in coldids)
print(os.path.basename(os.path.dirname(os.path.dirname(f))), 'lanes', len(lanes), 'cold', len(cold), 'threads', len(threads), 'threads archivable<=', arch_threads,
      'keyed threads owned by cold lanes', remaining_keyed_to_cold, '=> live keyed threads with archived owner >=', remaining_keyed_to_cold - arch_threads)
