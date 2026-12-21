"""Run the staged Bun process with OS-enforced isolation. Never consult a daemon PID file."""
from contextlib import contextmanager
import json
import os
import select
import signal
import subprocess
import sys

MAC = sys.platform == 'darwin'

# sandbox-exec replaces itself with Bun. Only the loopback listener is needed.
# Block outbound sockets (including Unix sockets), other executable paths and
# access to paths embedded in old state outside the disposable copy.
PROFILE = """(version 1)
(allow default)
(deny network-outbound)
(deny signal)
(allow signal (target self))
(deny file-read* file-write*)
(allow file-read* (literal (param "BUN")) (subpath "/System/Library") (subpath "/usr/lib")
  (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/share") (subpath "/private/var/db/timezone") (literal "/private/etc/localtime")
  (literal "/bin/bash") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* (subpath (param "ROOT")) (literal "/dev/null"))
(deny process-exec)
(allow process-exec (literal (param "BUN")) (literal "/bin/bash") (subpath (param "STUBS")))
"""


def command(root, bun, info_fd):
    app = root / 'plugin'
    args = ['--no-env-file', '--no-install', '--preload', app / 'offline.ts', app / 'server.ts']
    if MAC:
        return ['/usr/bin/sandbox-exec', '-D', f'BUN={bun}', '-D', f'ROOT={root}',
                '-D', f'STUBS={root / "bin"}', '-p', PROFILE, bun, *args]
    if sys.platform != 'linux':
        raise ValueError('macOS or Linux required')
    # --as-pid-1 makes child-pid from the private pipe the actual Bun, not an init or wrapper.
    return ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--as-pid-1', '--info-fd', str(info_fd),
            '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
            '--proc', '/proc', '--dev', '/dev', '--ro-bind', '/bin/sh', '/bin/sh',
            '--bind', root, root, '--ro-bind', bun, '/bun', '--chdir', root / 'workspace', '/bun', *args]


def child_pid(pipe, proc):
    if not select.select([pipe], [], [], 10)[0]:
        raise RuntimeError('bubblewrap startup timed out')
    data = os.read(pipe, 4096)
    if not data:
        raise RuntimeError('bubblewrap could not isolate the daemon. Check user namespaces')
    pid = json.loads(data)['child-pid']
    if os.getpgid(pid) != proc.pid:
        raise RuntimeError('unexpected bubblewrap child group')
    return pid


@contextmanager
def daemon(root, bun, env):
    with (root / 'stderr').open('wb') as log:
        rx, tx = os.pipe()
        try:
            proc = subprocess.Popen(command(root, bun, tx), cwd=root / 'workspace', env=env,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log,
                                    start_new_session=True, pass_fds=() if MAC else (tx,))
        except BaseException:
            os.close(rx)
            raise
        finally:
            os.close(tx)
        fd = None
        try:
            pid = proc.pid if MAC else child_pid(rx, proc)
            if not MAC:
                fd = os.pidfd_open(pid)
            yield proc, pid
        finally:
            os.close(rx)
            # The unreaped leader owns this new group. Never signal an ID from staged data.
            if proc.poll() is None:
                try:
                    if MAC:
                        os.killpg(proc.pid, signal.SIGTERM)
                    elif fd is not None:
                        signal.pidfd_send_signal(fd, signal.SIGTERM)
                    proc.wait(timeout=5 if MAC or fd is not None else 0)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    if proc.poll() is None:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    proc.wait()
            if fd is not None:
                os.close(fd)
