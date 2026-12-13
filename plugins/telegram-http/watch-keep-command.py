"""Own one watch's process group until the command exits or the daemon pipe closes."""
import json
import os
import select
import signal
import subprocess
import sys
import time


def run():
    # Only the daemon holds the write end. EOF also covers SIGKILL of the
    # daemon, before its replacement can read the registry and relaunch.
    command, deadline = json.loads(sys.stdin.buffer.readline())
    if time.time() >= deadline:
        return 124
    child = subprocess.Popen(['/bin/sh', '-c', command], start_new_session=True,
                             stdin=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        while child.poll() is None:
            left = deadline - time.time()
            if left <= 0 or select.select([sys.stdin], [], [], min(left, 0.25))[0]:
                break
    finally:
        # Also close any pipeline stages left behind by a shell that exited.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    code = child.wait()
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    sys.exit(run())
