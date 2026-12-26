"""Block on daemon EOF. Hold the restart lock until the old groups are gone."""
import fcntl
import os
import select
import signal
import sys
import time


def live(fd):
    # Only the command group inherits writers. Buffered output alone is not
    # evidence of a live writer. EAGAIN on an empty FIFO is.
    try:
        while os.read(fd, 65536):
            pass
    except BlockingIOError:
        return True
    return False


def send(fd, pgid, sig):
    # Join first, then check the original FIFO. Membership pins the PGID
    # across that check and kill(0) never looks up a numeric target.
    try:
        os.setpgid(0, pgid)
    except OSError:
        return False
    try:
        if live(fd):
            os.kill(0, sig)
            return True
    finally:
        os.setpgid(0, 0)


os.setpgid(0, 0)
lock = os.open('.watch-keep.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(lock, fcntl.LOCK_EX)
os.write(1, b'1')
sys.stdin.buffer.read()
signal.signal(signal.SIGTERM, signal.SIG_IGN)
groups = {}
for path in os.listdir():
    if not path.startswith(sys.argv[1] + '-'):
        continue
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        os.unlink(path)
    except FileNotFoundError:
        continue
    pid = path.rsplit('.', 1)[-1]
    if pid.isdecimal() and int(pid) > 1 and send(fd, int(pid), signal.SIGTERM):
        groups[fd] = int(pid)

end = time.monotonic() + 5
pending = [fd for fd in groups if live(fd)]
while pending and time.monotonic() < end:
    select.select(pending, [], [], max(0, end - time.monotonic()))
    pending = [fd for fd in pending if live(fd)]
killed = []
for fd in pending:
    # SIGKILL includes its sender. Only after a crash with TERM survivors
    # do we need a temporary sender, reaped before handling the next group.
    if not os.fork():
        send(fd, groups[fd], signal.SIGKILL)
        os._exit(0)
    _, status = os.wait()
    if os.WIFSIGNALED(status):
        killed.append(fd)
for fd in killed:
    while live(fd):
        select.select([fd], [], [])
