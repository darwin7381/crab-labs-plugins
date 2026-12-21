"""One attempt, one process group. The CLI cannot run before the durable grant."""
import fcntl
import json
import os
from pathlib import Path
import signal
import select
import subprocess
import sys
import time


def reap_detached():
    # Only Linux can give us these children via PR_SET_CHILD_SUBREAPER.
    # A matching folder or command line alone would also find unrelated jobs.
    if os.getenv('CODEX_WAKE_DIR') or not hasattr(os, 'pidfd_open'):
        return
    me = os.getpid()
    children = Path(f'/proc/self/task/{me}/children').read_text().split()
    for value in children:
        pid = int(value)
        try:
            fd = os.pidfd_open(pid)
            try:
                def owned():
                    fields = Path(f'/proc/{pid}/stat').read_text().rsplit(') ', 1)[1].split()
                    return int(fields[1]) == me and int(fields[2]) == pid and fields[0] != 'Z'
                if owned() and Path(f'/proc/{pid}/cwd').samefile('.'):
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
                    print('reaped', pid, flush=True)
                    time.sleep(.05)
                    if owned():
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    os.waitpid(pid, 0)
            finally:
                os.close(fd)
        except OSError:
            pass


def job_lock(path):
    fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    return fd


def watch_group(request):
    """Hold both locks independently of the CLI, including wrappers that close fds.

    The watcher is a member of this newly created group. Its own membership
    pins the group id until the last signal. EOF without a positive handoff
    means the gate died. No process enumeration or PID guessing is needed.
    """
    read, write = os.pipe()
    pid = os.fork()
    if pid:
        os.close(read)
        return pid, write
    os.close(write)
    try:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        for fd in (0, 1, 2):
            os.close(fd)
        # The normal timeout belongs to the runner. Also bound an orphan
        # if both the runner and its original supervisor stop responding.
        if select.select([read], [], [], request['limit'] + request['grace'] + 1)[0]:
            if os.read(read, 1) == b'1':
                os._exit(0)
            time.sleep(min(0.5, request['limit']/2))
        os.killpg(os.getpgrp(), signal.SIGTERM)
        time.sleep(min(request['grace'], 1))
        os.killpg(os.getpgrp(), signal.SIGKILL)
    finally:
        os._exit(125)


def main():
    pid = os.getpid()
    if pid != os.getpgrp():
        return 125
    # The CLI inherits both file descriptions. Loss of either parent
    # cannot grant a second attempt or exclusive use of this login.
    lock = job_lock(os.environ.pop('RUNNER_JOBS_LOCK'))
    attempt_path = os.environ.pop('RUNNER_ATTEMPT_LOCK')
    attempt_lock = job_lock(attempt_path)
    if sys.platform == 'linux':
        # Reap orphaned children of the CLI, including in minimal containers.
        import ctypes
        ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
    print(json.dumps(dict(clock=time.monotonic(), pid=pid, group=os.getpgrp(), attempt=sys.argv[1])), flush=True)
    grant = sys.stdin.buffer.readline()
    if not grant:
        return 125
    request = json.loads(grant)
    if request['attempt'] != sys.argv[1]:
        return 125
    os.umask(0o077)
    # Keep the verified leader alive while its group handles TERM. The
    # runner can verify it again before escalating a timeout to KILL.
    signal.signal(signal.SIGTERM, lambda *_: None)
    with open(request['output'], 'xb') as output:
        watcher, done = watch_group(request)
        if time.monotonic() >= request['deadline']:
            os.write(done, b'1')
            os.waitpid(watcher, 0)
            return 125
        child = subprocess.Popen(request['argv'], stdin=subprocess.DEVNULL, stdout=output,
                                 pass_fds=(lock, attempt_lock))
        status = child.wait()
        os.write(done, b'1')
        os.close(done)
        os.waitpid(watcher, 0)
        os.fsync(output.fileno())
        with open(attempt_path + '.exit', 'x') as record:
            json.dump({'attempt': sys.argv[1], 'status': status}, record)
            record.flush()
            os.fsync(record.fileno())
    if os.getpgrp() == pid:
        os.killpg(pid, signal.SIGTERM)
    if sys.platform == 'linux':
        reap_detached()
        end = time.monotonic() + .15
        while time.monotonic() < end:
            try:
                if not os.waitpid(-pid, os.WNOHANG)[0]:
                    time.sleep(.005)
            except ChildProcessError:
                break
    return status if status >= 0 else 128 - status


def probe(argv):
    """Enforce scratch-only writes before executing even a wrapper script."""
    import shutil
    binary = shutil.which(argv[0])
    if not binary:
        return 125
    scratch = os.path.realpath('.')
    os.environ.update(TMPDIR=scratch, TMP=scratch, TEMP=scratch)
    if sys.platform == 'darwin':
        policy = ('(version 1)(allow default)(deny file-write*)(allow file-write* (subpath '
                  + json.dumps(scratch) + '))(deny process-fork)')
        os.execv('/usr/bin/sandbox-exec', ['sandbox-exec', '-p', policy, *argv])
    if sys.platform != 'linux':
        return 125
    import ctypes as c
    lib = c.CDLL(None, use_errno=True)
    # Landlock ABI 3 covers truncate, rename, creation and ordinary writes.
    if lib.syscall(444, 0, 0, 1) < 3:
        return 125
    write = (1 << 1) | sum(1 << i for i in range(4, 15))
    rules = c.c_uint64(write | 1)
    fd = lib.syscall(444, c.byref(rules), c.sizeof(rules), 0)
    if fd < 0:
        return 125

    def allow(path, rights):
        import struct
        target = os.open(path, os.O_PATH)
        try:
            rule = struct.pack('=Qi', rights, target)
            if lib.syscall(445, fd, 1, rule, 0):
                raise OSError()
        finally:
            os.close(target)

    allow(scratch, write)
    allow(binary, 1)
    # Script interpreters and the native loader are checked separately.
    with open(binary, 'rb') as f:
        first = f.readline(256)
    if first.startswith(b'#!'):
        words = first[2:].decode().strip().split()
        allow(words[0], 1)
        if os.path.basename(words[0]) == 'env':
            allow(shutil.which(words[1]), 1)
    for loader in ('/lib64/ld-linux-x86-64.so.2', '/lib/ld-linux-aarch64.so.1'):
        if os.path.isfile(loader):
            allow(loader, 1)
    if lib.prctl(38, 1, 0, 0, 0) or lib.syscall(446, fd, 0):
        return 125
    os.close(fd)
    os.execvp(binary, argv)


if __name__ == '__main__':
    try:
        if sys.argv[1] == '--probe':
            fd = job_lock(sys.argv[2])
            os.set_inheritable(fd, True)
            sys.exit(probe(sys.argv[3:]))
        sys.exit(main())
    except Exception:
        # Never copy CLI arguments, stderr, or environment to the journal.
        sys.exit(125)
