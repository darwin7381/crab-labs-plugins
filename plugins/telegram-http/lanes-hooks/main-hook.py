#!/usr/bin/env python3
"""The main's one hook (lanes M1 + M2; docs/state-journal.md).

Register it for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, StopFailure, SessionEnd and PreCompact (matcher "" each). It posts
every event to the tg daemon's /lanes/main-event (TELEGRAM_HTTP_PORT, the loopback MCP token) and prints what the daemon answers:
  SessionStart  the registration: the main-only rules, or "you are not the main"
  PreToolUse    on the reply tool (…__reply): the summary gate (main-summary-gate.py reason(p, turn)) over the `turn` the daemon answers;
                its deny reason refuses the reply. On send_to_agent: 002w, its C16 claims check (main-summary-gate.py claims(p, turn), the one
                the reply gets) refuses a send that says the main did what its own tool results say it did not; else (002v) when the daemon
                answers mark_no_reply (the turn took in the last message of a conversation the thread gate stopped, and this send goes to that
                peer), the send runs with no_reply set (updatedInput)
  PreToolUse    (every tool, WO-148 lab) tool_brief: the one input field that says what the call is about (brief()), for a long turn's 「在處理」;
                the daemon masks secret-looking values before it shows or sends it. tool_input stays as it was (a btcc-receipt Bash, send_to_agent's line)
  PostToolUse   every tool's input (each string cut to 3000 chars) and result (text, cut to 20000 chars; tool_error) go to the daemon, which
                keeps this turn's calls. It can pull queued items into additionalContext after matching tool_use_id in the main transcript.
  Stop          items still queued are pulled (decision block); else, once per turn, a turn that still owes what it works on (the daemon's M3
                check, 002w: a Joey line, a peer's answer, a receipt of an event of this turn, or of the work a turn that took in nothing carries
                on, handed to the main or open on what it owns) is held (decision block, naming each event); else
                the model aids run (an undecided Joey memory proposal over the daemon's
                `proposals` / `turn` / `curator`, the answered check over the items M1 bound to this turn, which also asks whether the
                turn's last words (the payload's last_assistant_message, after the turn's last output) reached anyone; 002v: a turn that took in
                nothing is asked over the `context` the daemon hands: the work it carries on); when nothing holds the turn, the
                daemon is told the turn really ended
The daemon decides everything and hands the aids the turn (items, calls, start times); this script and its aids read no transcript.
A hook event that carries `agent_id` fired inside a subagent (Claude Code runs the session's tool hooks for a subagent's calls too): it is not
the main's turn. It is posted as `sub: true`, nothing is printed, and the daemon only keeps an open turn alive by it (002r).
CLAUDE_PID (set by Claude Code) names the process.
"""
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DID = re.compile(r'\bdid="([^"]+)"')
TASK_NOTICE = re.compile(r'<task-notification\b[^>]*>.*?</task-notification>', re.DOTALL)


def token(port):
    d = os.environ.get('MCP_TOKEN_DIR') or os.path.expanduser('~/.claude/agent-inbox/mcp-tokens')
    try:
        return open(os.path.join(d, str(port))).read().strip()
    except Exception:
        return ''


def post(body, timeout, path='/lanes/main-event'):
    port = os.environ.get('TELEGRAM_HTTP_PORT')
    if not port:
        return {}
    if path == '/lanes/main-event':
        body['hook_version'] = '1.59.72'
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=json.dumps(body, ensure_ascii=False).encode('utf-8'), method='POST',
                                 headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {token(port)}'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b'{}')
    except Exception:
        return {}


def aid(name, fn, *args):
    """A model aid that sits beside this file (main-summary-gate.py, main-memory-gate.py, main-answered-gate.py). A missing or broken one holds nothing."""
    try:
        spec = importlib.util.spec_from_file_location(name.replace('-', '_').replace('.py', ''), os.path.join(HERE, name))
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        return getattr(m, fn)(*args)
    except Exception:
        return None


def trim_input(i):
    """The tool's input with each string value cut to 3000 chars."""
    if not isinstance(i, dict):
        return {}
    return {k: (v[:3000] if isinstance(v, str) else v) for k, v in i.items()}


# WO-148 lab: the input field a tool's call is about, in the order lanes.ts toolWhat reads them (the daemon masks the value there)
BRIEF_KEYS = ('command', 'file_path', 'notebook_path', 'path', 'url', 'pattern', 'query', 'description', 'title', 'to', 'text', 'prompt')


def brief(i):
    """The first non-empty string field of BRIEF_KEYS, cut to 300 chars, as {key: value}; {} when there is none."""
    if not isinstance(i, dict):
        return {}
    for k in BRIEF_KEYS:
        v = i.get(k)
        if isinstance(v, str) and v.strip():
            return {k: v[:300]}
    return {}


def response_text(r):
    """The tool's result as text, cut to 20000 chars: a str as is, a dict with a 'content' list = the text of its parts, else its JSON."""
    if isinstance(r, str):
        t = r
    elif isinstance(r, dict) and isinstance(r.get('content'), list):
        t = ''.join(str(x.get('text', '')) for x in r['content'] if isinstance(x, dict))
    else:
        try:
            t = json.dumps(r, ensure_ascii=False)
        except Exception:
            t = str(r)
    return t[:20000]


def out(o):
    # A UTF-16 slice in the daemon can leave half an emoji. Print it as '?' instead of losing the whole answer.
    print(json.dumps(o, ensure_ascii=False).encode('utf-8', 'replace').decode('utf-8'))


def main():
    standalone = '--watch-restart' in sys.argv
    if standalone and (not os.environ.get('TELEGRAM_HTTP_PORT') or os.environ.get('LANE_ID') or os.environ.get('GENESIS_LANES') == '1'):
        return
    try:
        p = json.load(sys.stdin)
    except Exception:
        return
    ev = p.get('hook_event_name') or ''
    # The daemon already has the watch spec. Never use the command as a
    # description of the main's work in another lane's context.
    if str(p.get('tool_name') or '').split('__')[-1] == 'watch_keep':
        # Claude's own subagents can share the main's MCP connection.
        if ev == 'PreToolUse' and p.get('agent_id'):
            out({'hookSpecificOutput': {'hookEventName': ev, 'permissionDecision': 'deny',
                 'permissionDecisionReason': 'watch_keep 只限主線使用。'}})
            return
        p['tool_input'] = {}
        p['tool_response'] = None
    pid = os.environ.get('CLAUDE_PID') or ''
    if standalone:
        if ev in ('SessionStart', 'UserPromptSubmit', 'PostToolUse') and pid.isdigit() and not p.get('agent_id'):
            r = post({'event': ev, 'source': p.get('source'), 'session_id': p.get('session_id'), 'pid': int(pid)}, 2, '/watch/main-restart')
            if r.get('additionalContext'):
                out({'hookSpecificOutput': {'hookEventName': ev, 'additionalContext': r['additionalContext']}})
        return
    body = {'event': ev, 'session_id': p.get('session_id'), 'pid': int(pid) if pid.isdigit() else None}
    if ev in ('PostToolUse', 'UserPromptSubmit', 'Stop'):
        body.update(has_agent_id='agent_id' in p, has_agent_type='agent_type' in p)
    if ev == 'PostToolUse':
        body['tool_use_id'] = p.get('tool_use_id')
    if p.get('agent_id'):                    # 002r (H05): a subagent's (or teammate's) tool call, not the main's turn: the daemon only notes the process works
        post({**body, 'sub': True}, 5)
        if ev == 'PreToolUse' and str(p.get('tool_name') or '').endswith('__reply'):
            # 002w (G, gap 19): the Telegram reply tool is the main's: a subagent of the main reports to the main, which answers Joey
            out({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny',
                 'permissionDecisionReason': 'refused: the reply tool belongs to the main session; a subagent returns its result to the main, and the main answers Joey.'}})
        return
    body.update(prompt_id=p.get('prompt_id'), transcript_path=p.get('transcript_path'), source=p.get('source'),
                tool_name=p.get('tool_name'), error=p.get('error'), task_list_id=os.environ.get('CLAUDE_CODE_TASK_LIST_ID', ''))
    if ev == 'SessionStart' and not p.get('source'):
        # telegram-http 1.59.40 (Chiron #203028): a SessionStart with no source and no transcript_path reaches the daemon mid-turn (sandwich-master
        # 12-02 01:16:43Z, 12-03 07:35:13Z). Say what it carried and who ran this hook, so its sender can be found (the daemon logs it)
        try:
            ppid = os.getppid()
            parent = subprocess.run(['ps', '-o', 'pid=,ppid=,command=', '-p', str(ppid)], capture_output=True, text=True, timeout=2).stdout.strip()[:300]
        except Exception:
            parent = ''
        body['diag'] = {'keys': sorted(p.keys()), 'claude_pid': pid, 'hook_parent': parent, 'entrypoint': os.environ.get('CLAUDE_CODE_ENTRYPOINT', ''),
                        'lane_id': os.environ.get('LANE_ID', ''), 'other': {k: str(v)[:120] for k, v in p.items() if k not in ('session_id', 'hook_event_name', 'cwd')}}
    if ev == 'UserPromptSubmit':
        prompt = str(p.get('prompt') or '').lstrip()
        body['dids'] = DID.findall(prompt)
        notice = TASK_NOTICE.search(prompt)
        if notice:
            if notice.start() == 0:
                body['source'] = 'task-notification'
            body['channel_dids'] = DID.findall(TASK_NOTICE.sub('', prompt))
    if ev == 'PreToolUse' and p.get('tool_name') == 'Bash':   # the tool's own bound (M2's stuck rule): a Bash runs at most its timeout
        ti = p.get('tool_input') if isinstance(p.get('tool_input'), dict) else {}
        if not ti.get('run_in_background'):
            try:
                body['tool_timeout_ms'] = int(ti.get('timeout') or os.environ.get('BASH_DEFAULT_TIMEOUT_MS') or 120000)
            except (TypeError, ValueError):
                body['tool_timeout_ms'] = 120000
        if 'btcc-receipt' in str(ti.get('command') or ''):   # 002w (D): the daemon may refuse a second completion of a scheduler run
            body['tool_input'] = {'command': str(ti.get('command'))[:3000]}
    if ev == 'PreToolUse':                               # WO-148 lab: what the open tool is about (the daemon's 「在處理」 of a long turn); tool_input is unchanged
        ti = p.get('tool_input') or {}
        if isinstance(ti, dict):
            for key in ('command', 'file_path', 'notebook_path', 'path', 'url', 'pattern', 'query', 'target', 'to', 'id', 'task_id', 'skill'):
                value = ti.get(key)
                if isinstance(value, str) and value:
                    body['watch_hash'] = hashlib.sha256(value.encode()).hexdigest()
                    break
            # A truncated command is not enough to classify a wait. Its digest can join the full local transcript row.
            if p.get('tool_name') == 'Bash' and isinstance(ti.get('command'), str) and len(ti['command']) > 300:
                body['watch_command_clipped'] = True
        b = brief(ti)
        if b:
            body['tool_brief'] = b
    if ev == 'PreToolUse' and str(p.get('tool_name') or '').endswith('__send_to_agent'):   # 002v: the router may mark it (a stopped conversation)
        ti = p.get('tool_input') if isinstance(p.get('tool_input'), dict) else {}
        # lanes-golive (A5): the WO-99 line decides what ends a conversation (mail: no_reply; call: reply_to; feed has no `to`)
        body['tool_input'] = {'line': ti.get('line'), 'to': ti.get('to'), 'reply_to': ti.get('reply_to'), 'no_reply': ti.get('no_reply')}
    if ev == 'PostToolUse':                              # every tool: the daemon keeps this turn's calls (reply / send_to_agent keep their to, reply_to, text keys)
        body['tool_input'] = trim_input(p.get('tool_input'))
        tr = p.get('tool_response')
        body['tool_response'] = response_text(tr)
        body['tool_error'] = bool(tr.get('is_error')) if isinstance(tr, dict) else False
        if p.get('tool_name') == 'Bash':
            result = tr if isinstance(tr, dict) else {}
            code = result.get('exit_code', result.get('exitCode', p.get('exit_code')))
            if type(code) is int:
                body['tool_exit_code'] = code
            if result.get('interrupted') or result.get('timed_out'):
                body['tool_error'] = True
            if 'btcc-receipt' in str(body['tool_input'].get('command', '')) and ('stdout' in result or 'stderr' in result):
                # Keep a refusal on stderr even when the hook also supplies display content or very long stdout.
                streams = (result.get('stderr'), result.get('stdout'))
                body['tool_response'] = '\n'.join(s for s in streams if isinstance(s, str) and s.strip())[:20000]
    if ev == 'StopFailure':
        body['reason'] = str(p.get('last_assistant_message') or '')[:300]
    if ev == 'SessionEnd':                               # 002v: why it ended (clear: the process goes on with a new session)
        body['reason'] = str(p.get('reason') or '')
    if ev == 'Stop':
        body['phase'] = 'check'
        body['stop_hook_active'] = p.get('stop_hook_active') is True
    r = post(body, 1.2 if ev == 'SessionEnd' else 10)
    if ev == 'SessionStart' and r.get('additionalContext'):
        out({'hookSpecificOutput': {'hookEventName': 'SessionStart', 'additionalContext': r['additionalContext']}})
    elif ev == 'UserPromptSubmit' and r.get('additionalContext'):   # lanes-golive: the main-only rules of a resumed session (its SessionStart context is lost)
        out({'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': r['additionalContext']}})
    elif ev == 'PostToolUse' and r.get('additionalContext'):
        out({'hookSpecificOutput': {'hookEventName': 'PostToolUse', 'additionalContext': r['additionalContext']}})
    elif ev == 'PreToolUse' and r.get('deny'):               # 002w (D): the daemon refuses this call (a scheduler run is completed once)
        out({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': str(r['deny'])}})
    elif ev == 'PreToolUse' and str(p.get('tool_name') or '').endswith('__send_to_agent'):
        # 002w (F, gap 18): the C16 claims check judges what the main tells a peer as it judges what it tells Joey (the daemon hands the turn for both)
        deny = aid('main-summary-gate.py', 'claims', p, r['turn']) if isinstance(r.get('turn'), dict) else None
        if deny:
            out({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': deny}})
        elif r.get('mark_no_reply') and isinstance(p.get('tool_input'), dict):
            # 002v: updatedInput replaces the whole input (hooks reference, PreToolUse decision control): the main's own input, ended.
            # Only mail / legacy sends use no_reply. A call quotes exactly what the caller supplied.
            ti = p['tool_input']
            if ti.get('line') not in ('feed', 'call'):
                out({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'updatedInput': {**ti, 'no_reply': True}}})
    elif ev == 'PreToolUse' and str(p.get('tool_name') or '').endswith('__reply') and isinstance(r.get('turn'), dict):
        deny = aid('main-summary-gate.py', 'reason', p, r['turn'])
        if deny:
            out({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': deny}})
    elif ev == 'Stop':
        held = r.get('block') or aid('main-memory-gate.py', 'reason', p, r.get('turn') or {}, r.get('proposals') or [], bool(r.get('curator')))
        args = (p, r.get('items') or [], r.get('outputs') or [], r.get('turn') or {})
        if r.get('item_stop') == 'check' and (not held or r.get('block')):
            owed = aid('main-answered-gate.py', 'take_owed', *args)
            if owed:
                accepted = post({**body, 'phase': 'owed', 'owed_mids': owed['mids']}, 10).get('accepted')
                if accepted or r.get('block'):
                    held = '\n'.join(filter(None, [held, owed['reason']]))
        elif not held and not r.get('item_stop'):
            held = aid('main-answered-gate.py', 'reason', *args, r.get('context'))
        if held:
            # Older daemons run the Stop check again for every phase except final.
            post({'event': 'StopHeld', 'prompt_id': body['prompt_id'], 'session_id': body['session_id'], 'pid': body['pid']}, 1.2)
            out({'decision': 'block', 'reason': held})
            return
        body['phase'] = 'final'
        post(body, 10)
        aid('memory-commit-hook.py', 'commit', p, None)   # 002w (G, gap 21): what the turn changed in memory by any tool (Bash, NotebookEdit) is committed


if __name__ == '__main__':
    main()
