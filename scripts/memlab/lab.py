"""Orchestrate the experiment outside of Bun so a stalled event loop cannot delay samples."""
from contextlib import nullcontext
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import textwrap
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from footprint import FIELDS, parse
from sandbox import MAC, daemon
from stage import SWITCHES, prepare

interrupted = False


def interrupt(*_):
    global interrupted
    interrupted = True


def iso(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def sample(pid, rss, out, index):
    if rss:
        # Keep one open handle to our child even if the numeric PID later becomes reusable.
        rss.seek(0)
        match = re.search(r'^VmRSS:\s+(\d+) kB', rss.read(), re.M)
        return {'RSS': int(match[1]) / 1024} if match else {}
    result = subprocess.run(['/usr/bin/footprint', '-p', str(pid)], timeout=20, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, env={'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'})
    (out / f'footprint-{index:03d}.txt').write_bytes(result.stdout)
    return parse(result.stdout.decode(errors='replace')) if result.returncode == 0 else {}


def ready(proc, pid, root, start):
    # The preload must be in our exec'd process. Do not wait for MCP or lane readiness.
    while not interrupted and proc.poll() is None and time.monotonic() - start < 10:
        with (root / 'stderr').open('rb') as f:
            marker = re.search(rb'^MEMLAB ready (\d+) ([\w.+-]+)$', f.read(65536), re.M)
            if marker:
                return marker[2].decode() if int(marker[1]) == (pid if MAC else 1) else None
        time.sleep(.01)


def header(f):
    print('elapsed_s', 'utc', 'type', 'event', *(name + '_MiB' for name in FIELDS), sep='\t', file=f)


def write_row(f, origin, row):
    stamp, kind, name, values = row
    print(f'{stamp-origin:.3f}', iso(stamp), kind, name,
          *(f'{values[k]:.3f}' if k in values else '' for k in FIELDS), sep='\t', file=f, flush=True)


def monitor(proc, pid, out, start, origin, duration, interval, rows):
    due = 0
    handle = nullcontext() if MAC else open(f'/proc/{pid}/status')
    with handle as rss, (out / 'timeline.tsv').open('w') as f:
        header(f)
        while not interrupted and proc.poll() is None:
            delay = start + due - time.monotonic()
            if delay > 0:
                time.sleep(min(.2, delay))
                continue
            stamp = time.time()
            try:
                values = sample(pid, rss, out, len(rows))
            except (OSError, subprocess.TimeoutExpired):
                values = {}
            rows.append((stamp, 'sample', 'footprint' if MAC else 'rss', values))
            write_row(f, origin, rows[-1])
            if due == duration:
                return True
            due = min(duration, max(due + interval, int((time.monotonic() - start) / interval) * interval))
    return False


# Keep the daemon's startup/lifecycle messages, not free-form chat text or paths from imported records.
PHASES = {
    r'boot: ': 'boot', r'onsen: agent=': 'onsen', r'system-alert forwarder ON': 'system-alert',
    r'system-alert: watching ': 'transcript', r'duty-officer ON': 'duty-officer',
    r'startup-picker interceptor ON': 'startup-picker', r'connector mode \(': 'connector',
    r'lanes: imported \d+ transitions': 'import', r'lanes: rebuilding projections': 'rebuild',
    r'lanes: \d+ lane run\(s\) restored': 'restored', r'lanes: ON ': 'lanes',
    r'lanes: threads of ': 'threads', r'lanes: thread handshake: Onsen \d+ row': 'handshake',
    r'lanes: thread handshake failed|lanes: thread handshake: Onsen did not': 'handshake.failed',
    r'screen-status: (?:ON|off) for ': 'screen-status', r'onsen: step 3 on': 'status',
    r'onsen: observation on for ': 'observation', r'MCP HTTP daemon listening': 'mcp',
    r'heartbeat uptime=': 'heartbeat', r'shutting down ': 'shutdown',
    r'lanes: spawn ': 'lane.spawn', r'lanes: exit ': 'lane.exit',
    r'login-expired pane watchdog ON': 'login-watchdog', r'connector: \d+ command': 'commands',
    r'lanes disabled|post-rebuild startup failed|unhandled rejection|uncaught exception': 'failed',
}


def read_log(path, out, rows):
    stats = []
    in_stats = False
    launched = False
    with path.open(errors='replace') as src, (out / 'daemon.log').open('w') as log:
        for line in src:
            if line.startswith('MEMLAB ready '):
                launched = True
            if not launched and line.startswith(('sandbox-exec:', 'bwrap:')):
                log.write(line)
                continue
            if line == 'MEMLAB mimalloc\n':
                in_stats = True
                continue
            if line == 'MEMLAB end\n':
                in_stats = False
                continue
            if in_stats:
                stats.append(line)
                continue
            marker = re.fullmatch(r'MEMLAB (\d+) ([\w.-]+) (\d+) (\d+)\n?', line)
            if marker:
                at, name, commit, peak = marker.groups()
                rows.append((int(at) / 1000, 'mark', name, dict(mi_commit=int(commit) / 2**20,
                                                              mi_peak_commit=int(peak) / 2**20)))
                continue
            match = re.match(r'^(\S+Z) \[(info|warn|error)\] pid=\d+ (.*)', line)
            if not match:
                continue
            at, level, message = match.groups()
            phase = next((tag for pattern, tag in PHASES.items() if re.match(pattern, message)), None)
            if phase:
                stamp = datetime.fromisoformat(at.replace('Z', '+00:00')).timestamp()
                rows.append((stamp, 'log', phase, {}))
            if not phase or phase in ('failed', 'lane.spawn', 'lane.exit', 'handshake.failed'):
                # Unknown messages can contain arbitrary agent output.
                message = (phase or 'other') + ' [omitted]'
            elif phase == 'boot':
                message = re.sub(r'TOKEN=\S+ ', '', message)
            log.write(f'{at} [{level}] {message}\n')
    stats = ''.join(stats).strip()
    (out / 'mimalloc.log').write_text(stats + '\n')
    return stats


def check_events(events, off, duration):
    required = {'boot', 'connector', 'mcp', 'exit'}
    if 'lanes' not in off:
        required.update(('lanes', 'journal.end', 'restore.end'))
    if 'system-alert' not in off:
        required.add('system-alert')
        if duration > 20:
            required.add('transcript')
    if 'control' not in off:
        required.update({'duty-officer', 'startup-picker'} - off)
    if 'onsen-record' not in off:
        required.add('status')
        if not off.intersection(('screen-status', 'control')):
            required.add('screen-status')
            if duration >= 6:
                required.add('screen.sample')
        if 'observation' not in off:
            required.add('observation.put')
        if not off.intersection(('lanes', 'wake-decide', 'onsen-thread-handshake')):
            required.add('handshake')
    issues = []
    disabled = {
        'control': {'screen-status', 'screen.sample', 'startup-picker', 'duty-officer'},
        'system-alert': {'system-alert', 'transcript'}, 'screen-status': {'screen-status', 'screen.sample'},
        'observation': {'observation', 'observation.put'}, 'lanes': {'lanes', 'journal.begin', 'restore.begin', 'handshake.begin'},
        'onsen-record': {'status', 'observation.put', 'handshake.begin'},
        'onsen-thread-handshake': {'handshake.begin'}, 'wake-decide': {'handshake.begin'},
    }
    unexpected = events & set().union(*(disabled.get(s, {s}) for s in off))
    if unexpected:
        issues.append('disabled feature ran: ' + ', '.join(sorted(unexpected)))
    if required - events:
        issues.append('missing: ' + ', '.join(sorted(required - events)))
    if events.intersection(('failed', 'handshake.failed')):
        issues.append('daemon reported a startup or runtime failure')
    return issues


def input_sizes(env):
    state = Path(env['TELEGRAM_STATE_DIR'])
    files = {'transcript': Path(env['MEMLAB_TRANSCRIPT']), 'state.json': Path(env['LANES_DIR']) / 'state.json',
             'state.jsonl': state / 'lanes/state.jsonl', 'state.db': state / 'lanes/state.db',
             'spool': state / 'onsen/spool.jsonl'}
    return '  '.join(f'{name}={path.stat().st_size}' for name, path in files.items() if path.exists())


def report(out, origin, rows, run, status, completed, stats):
    rows.sort(key=lambda row: row[0])
    samples = [row for row in rows if row[1] == 'sample']
    with (out / 'timeline.tsv').open('w') as f:
        header(f)
        for row in rows:
            write_row(f, origin, row)

    issues = check_events({row[2] for row in rows}, run['off'], run['duration'])
    if not run['runtime']:
        issues.append('Bun preload not confirmed, check daemon.log, sandbox support, Bun and local dependencies')
    if not completed or status != 0:
        issues.append(f'incomplete run, exit={status}')
    main = 'total' if MAC else 'RSS'
    if not samples or any(main not in r[3] for r in samples):
        issues.append('measurement failed, check raw footprint reports on macOS')
    if MAC and any(all(key not in row[3] for row in samples) for key in FIELDS[1:4]):
        issues.append('missing footprint category, check raw reports')
    lines = [f'{"INCOMPLETE" if issues else "OK"}  telegram-http {run["version"]}  Bun {run["runtime"]}  {sys.platform}  pid={run["pid"]}  mcp={run["port"]}',
             f'disabled={",".join(sorted(run["off"])) or "-"}  duration={run["duration"]}s  interval={run["interval"]}s  samples={len(samples)}',
             f'input bytes  {run["sizes"]}',
             *issues]
    for key in FIELDS:
        points = [(t-origin, values[key]) for t, _, _, values in rows if key in values]
        if not points:
            if MAC and key in FIELDS[1:4]:
                lines.append(f'{key} missing, inspect footprint-*.txt')
            continue
        peak_t, peak = max(points, key=lambda p: p[1])
        line = f'{key} MiB  first={points[0][1]:.2f}  peak={peak:.2f} at {peak_t:.3f}s  last={points[-1][1]:.2f}'
        if len(points) > 1:
            delta, a, b = max((v-u, a, b) for (a, u), (b, v) in zip(points, points[1:]))
            if delta > 0:
                line += f'  largest rise=+{delta:.2f} ({a:.3f}–{b:.3f}s)'
        lines.append(line)
    recurring = ('heartbeat', 'observation.put', 'orphan.skipped', 'lane.spawn', 'lane.exit', 'blocked.request')
    lines.append('  '.join(f'{name}={sum(row[2] == name for row in rows)}' for name in recurring))
    timeline = '  '.join(f'{name}@{t-origin:.3f}s' for t, kind, name, _ in rows
                         if kind != 'sample' and name not in recurring)
    lines.extend(textwrap.wrap(timeline, width=98, break_on_hyphens=False))
    if not stats:
        lines.append('No native mimalloc dump. See mi_commit and mi_peak_commit from bun:jsc.')
    summary = '\n'.join(lines)
    (out / 'summary.txt').write_text(summary + '\n')
    print(summary, flush=True)
    if stats:
        print(stats)
    return 1 if issues else 0


def main():
    bun, source, plugin = map(Path, sys.argv[1:4])
    off = set(sys.argv[4:])
    if off - set(SWITCHES):
        raise ValueError('valid switches: ' + ', '.join(SWITCHES))
    if not bun.is_file() or not os.access(bun, os.X_OK):
        raise ValueError('Bun required on PATH or at ~/.bun/bin/bun')
    duration, interval = (int(os.environ[k]) for k in ('MEMLAB_DURATION_S', 'MEMLAB_INTERVAL_S'))
    if min(duration, interval) < 1:
        raise ValueError('duration and interval must be positive integer seconds')
    if MAC and not os.access('/usr/bin/footprint', os.X_OK):
        raise ValueError('/usr/bin/footprint required')
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, interrupt)
    root = Path(subprocess.check_output(['mktemp', '-d', '/tmp/rel-XXXX'], text=True).strip()).resolve()
    try:
        version, env = prepare(root, source, plugin, off)
        if interrupted:
            return 130
        parent = Path(os.environ['MEMLAB_OUT']).resolve()
        if any(parent.is_relative_to(path.resolve()) for path in (source, plugin)):
            raise ValueError('keep MEMLAB_OUT outside the input folders')
        out = parent / (datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%SZ-') + version + '-' + root.name[-4:])
        out.mkdir(parents=True, mode=0o700)
        print(f'Results: {out}', flush=True)
        rows = []
        run = dict(version=version, off=off, duration=duration, interval=interval,
                   sizes=input_sizes(env), port=env['TELEGRAM_HTTP_PORT'])
        origin, start = time.time(), time.monotonic()
        with daemon(root, bun.resolve(), env) as (proc, pid):
            runtime = ready(proc, pid, root, start)
            run.update(runtime=runtime, pid=pid)
            completed = runtime and monitor(proc, pid, out, start, origin, duration, interval, rows)
        stats = read_log(root / 'stderr', out, rows)
        result = report(out, origin, rows, run, proc.returncode, completed, stats)
        return 130 if interrupted else result
    finally:
        subprocess.run(['rm', '-r', root], check=True)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as err:
        sys.exit(f'memlab: {err}')
