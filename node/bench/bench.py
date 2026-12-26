#!/usr/bin/env python3
"""Load the node the way N Claude Code sessions would, and measure it.

usage: bench.py <node binary> <agents> <watches> <hook events per second> [seconds]

Each simulated agent keeps an MCP event stream open and walks through turns
(UserPromptSubmit, tool events, Stop). Messages are injected at random agents.
At the end every injected message must have reached its agent exactly once,
also across a SIGKILL and restart of the node in the middle.
"""
import http.client, json, os, random, signal, sqlite3, subprocess, sys, tempfile, threading, time

BIN, N, W, RATE = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])
SECS = int(sys.argv[5]) if len(sys.argv) > 5 else 40
PORT = 18000 + random.randrange(900)
tmp = tempfile.mkdtemp(prefix="rel-node-", dir="/tmp")
names = [f"agent-{i}" for i in range(N)]
conf = os.path.join(tmp, "node.toml")
open(conf, "w").write(f'listen = "127.0.0.1:{PORT}"\nstate_dir = "{tmp}/state"\ntest_inject = true\n' +
                      "".join(f'[[agent]]\nname = "{n}"\n' for n in names))

def start():
    p = subprocess.Popen([BIN, conf], stdout=open(os.path.join(tmp, "node.log"), "a"), stderr=subprocess.STDOUT)
    for _ in range(200):
        try:
            c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=2); c.request("GET", "/healthz"); c.getresponse().read(); return p
        except OSError:
            time.sleep(0.02)
    raise SystemExit("node did not start")

local = threading.local()
def call(method, path, body=None, headers=None):
    for attempt in range(60):          # Claude Code's hooks do not retry; the bench does, to count what a restart costs
        try:
            c = getattr(local, "c", None) or http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
            local.c = c
            c.request(method, path, json.dumps(body) if body is not None else None, {"Content-Type": "application/json", **(headers or {})})
            r = c.getresponse(); data = r.read()
            try:
                parsed = json.loads(data) if data else None
            except ValueError:
                # Said in full: a body that is not one JSON value is the server's fault, and must be seen to be fixed.
                print(f"NOT JSON from {method} {path} (status {r.status}): {data[:600]!r}", flush=True)
                raise
            return r.status, parsed, r.getheader("mcp-session-id"), attempt
        except (OSError, http.client.HTTPException):
            local.c = None; time.sleep(0.05)
    raise SystemExit("node unreachable")

pushed, answered, lock = {}, {}, threading.Lock()   # key -> times seen by each path
pending = {n: [] for n in names}                    # ids pushed on the stream, waiting for the agent's next prompt
stop = threading.Event()

def stream(name, session):
    while not stop.is_set():
        try:
            c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=None)
            c.request("GET", f"/a/{name}/mcp", headers={"Accept": "text/event-stream", "mcp-session-id": session})
            r = c.getresponse()
            for line in r:
                if line.startswith(b"data:"):
                    try:
                        msg = json.loads(line[5:])
                    except ValueError:
                        print(f"NOT JSON on an event stream: {line[:600]!r}", flush=True)
                        raise
                    if msg.get("method") == "notifications/claude/channel":
                        key = msg["params"]["meta"]["did"]
                        with lock:
                            pushed[key] = pushed.get(key, 0) + 1; pending[name].append(key)
        except (OSError, http.client.HTTPException):
            time.sleep(0.05)

node = start()
sessions = {}
for n in names:
    _, _, sid, _ = call("POST", f"/a/{n}/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "bench", "version": "1"}}})
    sessions[n] = sid
    threading.Thread(target=stream, args=(n, sid), daemon=True).start()
    call("POST", f"/a/{n}/hook", {"hook_event_name": "SessionStart", "session_id": "s-" + n})
for i in range(W):
    st, r, _, _ = call("POST", f"/a/{names[i % N]}/mcp", {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "watch_keep", "arguments": {"name": f"w{i}", "command": "while :; do sleep 30; done", "timeout": "1h"}}}, {"mcp-session-id": sessions[names[i % N]]})
    assert st == 200 and not r["result"].get("isError"), r

lat, retries, events = [], 0, 0
def seen(answer):
    text = json.dumps(answer or {}, ensure_ascii=False)
    for part in text.split('did=\\"')[1:]:
        key = part.split('\\"')[0]
        with lock: answered[key] = answered.get(key, 0) + 1

def drive():
    global retries, events
    step = {n: 0 for n in names}; i = 0; t0 = time.time()
    while not stop.is_set():
        n = names[i % N]; i += 1; s = step[n]
        if s == 0:
            with lock: ids, pending[n] = pending[n], []
            ev = {"hook_event_name": "UserPromptSubmit", "session_id": "s-" + n, "prompt": "".join(f'<channel source="onsen" did="{k}">x</channel>' for k in ids) or "typed by a person"}
        elif s in (1, 3): ev = {"hook_event_name": "PreToolUse", "session_id": "s-" + n, "tool_use_id": f"t{i}", "tool_name": "Bash", "tool_input": {"command": "x" * 200}}
        elif s in (2, 4): ev = {"hook_event_name": "PostToolUse", "session_id": "s-" + n, "tool_use_id": f"t{i}", "tool_name": "Bash", "tool_response": "y" * 4000}
        else: ev = {"hook_event_name": "Stop", "session_id": "s-" + n}
        a = time.perf_counter(); st, r, _, tries = call("POST", f"/a/{n}/hook", ev); lat.append(time.perf_counter() - a)
        retries += tries; events += 1; seen(r)
        blocked = s == 5 and (r or {}).get("decision") == "block"
        step[n] = 5 if blocked else (s + 1) % 6        # a blocked Stop is followed by another Stop
        time.sleep(max(0, t0 + events / RATE - time.time()))

injected = []
def inject():
    k = 0
    while not stop.is_set():
        k += 1; key = f"m-{k}"; n = random.choice(names)
        st, r, _, _ = call("POST", f"/a/{n}/inject", {"key": key, "body": "停單🔴" * random.choice([1, 50, 900]), "meta": {"user": "nestor", "chat_id": "1"}})
        if st == 200 and r["accepted"]: injected.append(key)
        time.sleep(random.uniform(0.05, 0.4))

def usage(pid):
    """CPU seconds so far, RSS MB, PSS MB, threads."""
    if os.path.exists(f"/proc/{pid}/stat"):
        f = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
        roll = dict(l.split(":") for l in open(f"/proc/{pid}/smaps_rollup") if ":" in l and "kB" in l)
        return (int(f[11]) + int(f[12])) / os.sysconf("SC_CLK_TCK"), int(roll["Rss"].split()[0]) / 1024, int(roll["Pss"].split()[0]) / 1024, int(f[17])
    rss, cpu = subprocess.run(["ps", "-o", "rss=,time=", "-p", str(pid)], capture_output=True, text=True).stdout.split()
    m, sec = cpu.split(":")           # macOS: minutes:seconds.hundredths
    threads = len(subprocess.run(["ps", "-M", "-p", str(pid)], capture_output=True, text=True).stdout.splitlines()) - 1
    return int(m) * 60 + float(sec), int(rss) / 1024, float("nan"), threads

threads = [threading.Thread(target=drive, daemon=True), threading.Thread(target=inject, daemon=True)]
for t in threads: t.start()
time.sleep(8)
cpu0, _, _, _ = usage(node.pid); t0 = time.time(); e0 = events
time.sleep(SECS / 2)
cpu1, rss, pss, nthreads = usage(node.pid); dt = time.time() - t0; rate = (events - e0) / dt
kids = len(subprocess.run(["pgrep", "-P", str(node.pid)], capture_output=True, text=True).stdout.split())
print(f"{N} agents, {W} watches, {rate:.0f} hook events/s: RSS {rss:.1f} MB, PSS {pss:.1f} MB, CPU {100 * (cpu1 - cpu0) / dt:.2f}% of one core, {nthreads} threads, {kids} child processes (one sh per watch)")
node.send_signal(signal.SIGHUP); time.sleep(1.5)        # hand-over: the same pid goes on as a new process image
c = http.client.HTTPConnection("127.0.0.1", PORT); c.request("GET", "/healthz"); h = json.loads(c.getresponse().read())
print(f"SIGHUP hand-over: pid alive {node.poll() is None}, uptime {h['uptime_seconds']} s, watches {h['watches_running']}, hooks retried so far {retries}")
node.send_signal(signal.SIGKILL); node.wait(); gap = time.time(); node = start()
print(f"SIGKILL, back after {1000 * (time.time() - gap):.0f} ms; watches adopted: {json.loads(http.client.HTTPConnection('127.0.0.1', PORT).request('GET', '/healthz') or 'null') if False else ''}", end="")
c = http.client.HTTPConnection("127.0.0.1", PORT); c.request("GET", "/healthz"); h = json.loads(c.getresponse().read()); print(h["watches_running"])
time.sleep(SECS / 2)
stop.set(); time.sleep(1)
# drain: finish every turn so that everything queued is delivered and done
for _ in range(4):
    for n in names:
        with lock: ids, pending[n] = pending[n], []
        _, r, _, _ = call("POST", f"/a/{n}/hook", {"hook_event_name": "UserPromptSubmit", "session_id": "s-" + n, "prompt": "".join(f'did="{k}"' for k in ids) or "x"}); seen(r)
        for name in ("PostToolUse", "Stop", "Stop"):
            _, r, _, _ = call("POST", f"/a/{n}/hook", {"hook_event_name": name, "session_id": "s-" + n}); seen(r)
    time.sleep(0.5)
db = sqlite3.connect(f"file:{tmp}/state/node.db?mode=ro", uri=True)
states = dict(db.execute("SELECT state, count(*) FROM item WHERE kind != 'watch_keep' GROUP BY state"))
got = {k: pushed.get(k, 0) + answered.get(k, 0) for k in injected}
lat.sort()
print(f"hook round trip: median {1000 * lat[len(lat) // 2]:.2f} ms, 99% {1000 * lat[int(len(lat) * 0.99)]:.2f} ms over {len(lat)} events; {retries} retried around the kill")
print(f"messages: {len(injected)} injected; reached the agent once {sum(v == 1 for v in got.values())}, never {sum(v == 0 for v in got.values())}, more than once {sum(v > 1 for v in got.values())}; database {states}")
for line in open(os.path.join(tmp, "node.log")):
    if "ERROR" in line or "panicked" in line: print("LOG", line.strip()[:200])
node.terminate(); node.wait()
subprocess.run(["pkill", "-f", f"ONSEN_WATCH_EXIT"], capture_output=True)
left = len(subprocess.run("pgrep -f 'while :; do sleep 30; done'", shell=True, capture_output=True, text=True).stdout.split())
print("watch commands still running after the node stopped (they outlive it by design):", left)
subprocess.run("pkill -f 'while :; do sleep 30; done'", shell=True); subprocess.run(["rm", "-rf", tmp])
