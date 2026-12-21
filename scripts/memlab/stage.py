"""Build one disposable installation. No shelling out to git, bun install or a live service."""
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import sys

SWITCHES = ('system-alert', 'screen-status', 'duty-officer', 'startup-picker',
            'observation', 'lanes', 'onsen-thread-handshake', 'wake-decide', 'onsen-record', 'control')
UUID = r'[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
# Positive list. Never copy arbitrary hidden files, sockets, logs, run configs, PID/lock files or auth state.
DATA = {
    '.telegram-state': r'(?:mail-events|watch-(?:cursor|session-start|keep)|main-shell-restart)\.json',
    '.telegram-state/lanes': r'state\.(?:jsonl|db(?:-wal|-shm|\.migrated)?)',
    '.telegram-state/lanes/archive': r'transitions-\d{4}-\d{2}\.jsonl\.gz',
    '.telegram-state/onsen': r'(?:spool(?:\.1)?|rejected)\.jsonl|(?:cursor|lines|scheduled-results|status-since|inbound-store|open-permission-actions)\.json',
    '.telegram-state/onsen/item-ids': r'[a-f0-9]{64}',
    '.telegram-state/inbox/pending': r'\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-\d+\.json',
    '.lanes': r'(?:state|router)\.json|focus\.md|main-expected|lanes-archive\.jsonl|(?:ledger|lanes|routing)(?:\.(?:\d+\.)?\d{8})?\.jsonl',
    '.lanes/run': r'quota\.json',
    '.lanes/run/steer': r'[a-zA-Z0-9_.-]+\.(?:in|out)\.jsonl',
}


def directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f'expected a real directory, no links: {path}')
    return path


def copy_file(source, dest):
    if not stat.S_ISREG(source.lstat().st_mode):
        raise ValueError(f'expected a regular file, no links: {source}')
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, dest)


def stage_data(source, workspace, projects, version):
    directory(source)
    for required in ('.telegram-state', '.lanes'):
        directory(source / required)
    for rel, pattern in DATA.items():
        src = source
        for part in Path(rel).parts:
            src = src / part
            if not os.path.lexists(src):
                break
            directory(src)
        else:
            for path in src.iterdir():
                if re.fullmatch(pattern, path.name):
                    copy_file(path, workspace / rel / path.name)
    state = workspace / '.telegram-state/lanes'
    legacy, db = (state / 'state.jsonl').is_file(), (state / 'state.db').is_file()
    if legacy == db or (db and version == '1.59.61'):
        raise ValueError('provide .telegram-state/lanes/state.jsonl OR a 1.59.62 state.db for 1.59.62')
    (workspace / '.lanes').mkdir(parents=True, exist_ok=True)
    expected = workspace / '.lanes/main-expected'
    transcripts = [p for p in source.iterdir() if re.fullmatch(f'({UUID}|transcript|main)\\.jsonl', p.name)]
    if len(transcripts) != 1:
        raise ValueError('place exactly one <session-uuid>.jsonl or transcript.jsonl in the data root')
    transcript = transcripts[0]
    sid = transcript.stem
    if not re.fullmatch(UUID, sid):
        sid = expected.read_text().strip() if expected.exists() else '00000000-0000-4000-8000-000000000001'
    if not re.fullmatch(UUID, sid):
        raise ValueError('invalid .lanes/main-expected, use <session-uuid>.jsonl')
    expected.write_text(sid + '\n')
    target = projects / (sid + '.jsonl')
    copy_file(transcript, target)
    return target


def copy_plugin(source, dest):
    directory(source)
    for p in source.iterdir():
        if p.name in ('package.json', 'CHANGELOG.md', 'lanes-router.fleet.json', 'lanes-schema.sql') or (
                re.fullmatch(r'[a-zA-Z0-9-]+\.ts', p.name) and not p.name.startswith('test-')):
            copy_file(p, dest / p.name)
    version = json.loads((dest / 'package.json').read_text())['version']
    if version not in ('1.59.61', '1.59.62') or not (dest / 'server.ts').exists():
        raise ValueError('expected plugins/telegram-http 1.59.61 or 1.59.62')
    modules = directory(source / 'node_modules')

    # Keep the copy writable by the owner even if the plugin came from a read-only cache.
    for parent, folders, files in os.walk(modules):
        folders[:] = [n for n in folders if not n.startswith('.') and not (Path(parent) / n).is_symlink()]
        for name in files:
            path = Path(parent) / name
            if name.startswith('.') or path.is_symlink() or name.endswith(('.pem', '.key', '.p12')):
                continue
            copy_file(path, dest / 'node_modules' / path.relative_to(modules))
    for name in ('@modelcontextprotocol/sdk', 'undici', 'zod'):
        if not (dest / 'node_modules' / name / 'package.json').exists():
            raise ValueError(f'missing local dependency {name}, provide a plugin with regular node_modules')
    return version


def instrument(plugin, off, version):
    """Narrow edits in the scratch copy only. Refuse an unexpected source layout."""
    def replace(file, before, after):
        path = plugin / file
        text = path.read_text()
        if text.count(before) != 1:
            raise ValueError(f'unrecognized {file} in {version}: {before!r}')
        path.write_text(text.replace(before, after))

    # The npm undici transport does not pass through global fetch. Keep its imports
    # and pool construction but route every dispatch to the in-process response.
    replace('service-http.ts', 'return Object.assign(send, { retire:', 'return Object.assign(globalThis.fetch, { retire:')
    # Avoid parsing a second copy of the spool inside the measured daemon.
    replace('outbound-log.ts', 'const r = await send(url, init)',
            'init.memlabCount = fields?.items?.length; const r = await send(url, init)')
    replace('screen-status.ts', 'this.stats.looks++',
            "if (!this.stats.looks) globalThis.memlabMark('screen.sample'); this.stats.looks++")
    replace('server.ts', 'credential: () => credentialFor(ONSEN_BASE, () => readCredentialFile(telegramMeshFile))',
            "credential: () => 'offline'")
    http = 'const httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {'
    replace('server.ts', http, http + '\n  req.destroy(); return // no local clients in the lab')
    replace('lanes.ts', 'let PROC: ProcFacts = procFactsFor()', "let PROC: ProcFacts = procFactsFor('offline')")
    replace('lanes.ts', "reapOrphan(Number(r.pid), String(r.run ?? ''))", "globalThis.memlabMark('orphan.skipped')")
    # Retain the registered generation without a real TUI. Bind all its reads to the supplied file.
    replace('lanes.ts', '\n    pidAlive,\n', '\n    pidAlive: () => true,\n')
    replace('lanes-main.ts', '\n      cur = g.id\n', '\n      globalThis.memlabBind(g)\n      cur = g.id\n')
    replace('lanes-main.ts', "return cur ? J().get('main', cur) ?? null : null",
            "const row = cur ? J().get('main', cur) : null; if (row) row.transcript_path = process.env.MEMLAB_TRANSCRIPT; return row ?? null")
    for file, name, call in [('background-agents.ts', 'background', 'this.current.read(fd, st.size, st.mtimeMs)'),
                             ('watch-verdict.ts', 'watch.history', 'transcriptHistory(path)')]:
        replace(file, call, f"globalThis.memlabFirst('{name}', () => {call})")

    for name, line in [('duty-officer', 'dutyOfficer = new DutyOfficer({'),
                       ('startup-picker', 'startStartupPickerWatchdog({')]:
        if name in off:
            replace('server.ts', 'if (isControlEnabled() || isRoamerEnabled()) {\n  ' + line, 'if (false) {\n  ' + line)
    if 'screen-status' in off:
        replace('server.ts', 'if (ownPane) {', 'if (false) {')
    if 'onsen-thread-handshake' in off:
        gate = 'if (!threadSink || !S) return Promise.resolve()'
        replace('lanes.ts', gate, gate + "\n  globalThis.memlabMark('handshake.disabled'); return Promise.resolve()")
        replace('server.ts', 'the start handshake runs once the spool is sent', 'handshake disabled by memlab')
    else:
        replace('lanes.ts', 'await threadHandshake()',
                "{ globalThis.memlabMark('handshake.begin'); await threadHandshake(); globalThis.memlabMark('handshake.end') }")

    for name, code in [('journal', 'journal.load(!!itemReceiver, LANES_DIR, stateWarning)'),
                       ('history', 'prepareLaneHistory(LANES_DIR' + (', journal.path' if version == '1.59.62' else '') + ')'),
                       ('state', 'loadState()'), ('main', 'main.initMain()'), ('restore', 'restoreRuns()')]:
        # Exclude declarations and calls outside the startup path.
        call = '    ' + (f'try {{ {code} }}' if name == 'history' else code)
        marked = f"globalThis.memlabMark('{name}.begin'); {code}; globalThis.memlabMark('{name}.end')"
        replace('lanes.ts', call, call.replace(code, marked))
    for name, code in [('onsen', 'const onsen: Onsen.OnsenClient | null ='), ('lanes', '  Lanes.lanesInit({'),
                       ('status', 'function startOnsenStatus(onsen: Onsen.OnsenClient): void {')]:
        marker = f"globalThis.memlabMark('{name}.begin')"
        replace('server.ts', code, code + '\n' + marker if name == 'status' else marker + '\n' + code)
    replace('server.ts', 'let takeKeepwarm: LocalKeepwarm | undefined',
            "globalThis.memlabMark('onsen.end')\nlet takeKeepwarm: LocalKeepwarm | undefined")


def prepare(root, source, plugin, off):
    agent = os.environ['MEMLAB_AGENT']
    if not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', agent):
        raise ValueError('invalid MEMLAB_AGENT')
    home, workspace, app, bin_dir = (root / name for name in ('home', 'workspace', 'plugin', 'bin'))
    projects = home / '.claude/projects' / re.sub('[^a-zA-Z0-9]', '-', str(workspace))
    for d in (home / '.claude/duty-officer', bin_dir):
        d.mkdir(parents=True)
    version = copy_plugin(plugin, app)
    instrument(app, off, version)
    copy_file(Path(__file__).with_name('offline.ts'), app / 'offline.ts')
    transcript = stage_data(source, workspace, projects, version)
    (workspace / '.telegram-state/access.json').write_text(json.dumps({
        'dmPolicy': 'allowlist', 'allowFrom': ['123456'], 'groups': {}, 'pending': {},
    }))
    router = workspace / '.lanes/router.json'
    if not router.exists():
        copy_file(app / 'lanes-router.fleet.json', router)
    (home / '.claude/duty-officer/config.json').write_text(json.dumps({
        'enabled': [] if 'duty-officer' in off else '*', 'dry_keys': True,
    }))
    # PATH contains only these two stubs. No tmux socket, git or model CLI.
    for name, body in {
        'tmux': """case " $* " in
  *" capture-pane "*) printf 'claude\\t0\\t%s\\t24\\t%%1\\t1\\tmemlab\\t80\\t0\\n❯ \\n' "$AGENT_WORKSPACE_DIR" ;;
  *) exit 1 ;;
esac""",
        'claude': """echo '{"type":"result","subtype":"success","is_error":false,"result":"offline"}'""",
    }.items():
        script = bin_dir / name
        shell = '/bin/bash' if sys.platform == 'darwin' else '/bin/sh'
        script.write_text('#!' + shell + '\n' + body + '\n')
        script.chmod(0o700)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    base = 'http://127.0.0.1:1'
    env = dict(HOME=home, TMPDIR=root, PATH=bin_dir, LANG='en_US.UTF-8', TMUX_TMPDIR=root,
               MIMALLOC_SHOW_STATS='1', BUN_INSTALL_CACHE_DIR=root / 'cache', ONSEN_OWNER='offline',
               TELEGRAM_HTTP_HOST='127.0.0.1', TELEGRAM_HTTP_PORT=str(port), MCP_REQUIRE_TOKEN='1',
               TELEGRAM_STATE_DIR=workspace / '.telegram-state', AGENT_WORKSPACE_DIR=workspace,
               MCP_TOKEN_DIR=root / 'mcp', CRAB_LABS_PLUGINS_ENV=root / 'no-config',
               CHANNEL_BOT_PROJECTS_DIR=projects, CHANNEL_BOT_RESUME_CHAIN_FILE=root / 'resume.json',
               MEMLAB_TRANSCRIPT=transcript, SYSTEM_ALERT_PROJECTS_DIR=projects,
               LANES_DIR=workspace / '.lanes', LANES_AGENT=agent, AGENT_INBOX_SELF=agent,
               LANES_CLAUDE_BIN=bin_dir / 'claude', DUTY_OFFICER_CLAUDE=bin_dir / 'claude',
               ONSEN_REGISTRY_CLI='0', ONSEN_PEER_LOOKUP='0', ONSEN_TAKE='0', ROAMER_MODE='0',
               TELEGRAM_API_ROOT=base, ONSEN_BASE=base, BTCC_API_BASE=base, FLEET_CORE_BASE=base,
               TYPESAFE_BASE_URL=base, TYPESAFE_KEY_FILE=root / 'no-key', SCREEN_JUDGE='program',
               SYSTEM_ALERT_FORWARD='0' if 'system-alert' in off else '1',
               GENESIS_LANES='0' if 'lanes' in off else '1', ONSEN_RECORD='0' if 'onsen-record' in off else '1',
               LANES_WAKE_DECIDE='0' if 'wake-decide' in off else '*',
               JEV_SCREEN='0' if 'screen-status' in off else '*',
               ONSEN_OBSERVATION='0' if 'observation' in off else '*')
    if 'control' not in off:
        env['CHANNEL_BOT_TMUX_SESSION'] = 'memlab'
    return version, {k: str(v) for k, v in env.items()}
