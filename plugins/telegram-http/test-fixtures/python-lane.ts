import { afterAll } from 'bun:test'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Long-running stand-ins spawned *by lanes.ts* in the test process. The usual
// per-lane "go" file can disappear with the test's workspace before a waiting
// script observes it. Keep a separate lifetime marker, shared by all runs of
// this script, and wait for the lane owner to reap them before removing state.
export function pythonLaneHeader(lanes: Pick<typeof import('../lanes.ts'), 'runningLanes'>) {
  const live = mkdtempSync(join(tmpdir(), 'lane-live-'))
  afterAll(async () => {
    rmdirSync(live)
    const deadline = performance.now() + 3000
    while (lanes.runningLanes().length) {
      if (performance.now() > deadline) throw Error('fixture lanes still running after teardown')
      await Bun.sleep(20)
    }
  })
  return `#!/usr/bin/env python3
import os, resource, signal, sys, time
os.setsid()
_fixture_start = time.monotonic()
def _check_fixture(*_):
    reason = None
    if os.getppid() != ${process.pid} or not os.path.isdir(${JSON.stringify(live)}):
        reason = 'test ended'
    elif time.monotonic() - _fixture_start >= 120:
        reason = 'lifetime limit 120 s'
    elif resource.getrusage(resource.RUSAGE_SELF).ru_maxrss >= (512 << (20 if sys.platform == 'darwin' else 10)):
        reason = 'RSS limit 512 MiB'
    if reason:
        try:
            os.write(2, ('lane fixture exiting: ' + reason + '\\n').encode())
        finally:
            os.killpg(os.getpid(), signal.SIGKILL)
_check_fixture()
signal.signal(signal.SIGALRM, _check_fixture)
signal.setitimer(signal.ITIMER_REAL, 0.2, 0.2)`
}
