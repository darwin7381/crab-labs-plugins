"""Own one watch's process group until the command exits or the daemon pipe closes."""
import json
import os
import select
import signal
import subprocess
import sys
import time


def stop_group(child):
    # A pipeline can outlive the shell. Check the group even after reaping
    # the leader so every stage gets the same chance to clean up.
    try:
        os.killpg(child.pid, signal.SIGTERM)
        end = time.monotonic() + 5
        while time.monotonic() < end:
            child.poll()
            os.killpg(child.pid, 0)
            time.sleep(0.05)
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def run():
    # Only the daemon holds the write end. EOF also covers SIGKILL of the
    # daemon, before its replacement can read the registry and relaunch.
    command, deadline = json.loads(sys.stdin.buffer.readline())
    if time.time() >= deadline:
        return 124
    # Sleep until the child ends or the daemon goes. A timed poll in each of 150
    # wrappers kept paging them back in on a swapping Mac.
    ended, wake = os.pipe()
    os.set_blocking(wake, False)
    signal.set_wakeup_fd(wake, warn_on_full_buffer=False)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    child = subprocess.Popen(['/bin/sh', '-c', command], start_new_session=True,
                             stdin=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        while child.poll() is None:
            left = deadline - time.time()
            if left <= 0:
                break
            ready = select.select([sys.stdin, ended], [], [], left)[0]
            if sys.stdin in ready:
                break
            if ended in ready:
                os.read(ended, 4096)
    finally:
        stop_group(child)
    code = child.wait()
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    sys.exit(run())
