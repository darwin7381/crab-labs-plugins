"""Compare the two CLI phases with one stopped import. Never print journal data."""
import argparse
import math
import os
import shutil
import subprocess
import sys
import time
from collections import deque
from pathlib import Path
from tempfile import TemporaryDirectory

PLUGIN = Path(__file__).resolve().parents[1]
TAIL = 10_000
BATCH = 50


def bun(*args, report=False):
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'TMPDIR', 'LANES_TEST_PERSIST_WAL') if k in os.environ}
    env['CRAB_LABS_PLUGINS_ENV'] = '/dev/null'
    return subprocess.Popen(['bun', '--no-env-file', '--no-install', *args],
                            cwd=PLUGIN, env=env, stdout=None if report else subprocess.DEVNULL,
                            stderr=None if report else subprocess.DEVNULL)


def verify(phase, db, arg):
    if bun('test-fixtures/state-store-live-verify.ts', phase, db, str(arg), report=True).wait():
        raise RuntimeError(f'{phase} verification failed')


def finish(proc, phase, start):
    if proc.wait():
        raise RuntimeError(f'{phase} failed')
    print(phase, round((time.monotonic() - start) * 1000), 'ms', flush=True)


def first_batch(db):
    for wal in db.parent.glob(db.name + '.import-*-wal'):
        try:
            if wal.stat().st_size > 1024 * 1024:
                return True
        except FileNotFoundError:
            pass  # The importer finished between glob and stat.
    return False


def stage(source, db, interval_ms):
    with source.open('rb') as stream:
        tail = deque(stream, maxlen=TAIL)
    prefix = source.stat().st_size - sum(map(len, tail))
    if not prefix:
        raise ValueError('need more than 10,000 lines')
    with source.open('r+b') as stream:
        stream.truncate(prefix)
    start = time.monotonic()
    proc = bun('lanes-store.ts', 'import', source, db)
    try:
        # The first batch has entered the WAL, so the importer already pinned EOF.
        while not first_batch(db):
            if proc.poll() is not None:
                if proc.returncode:
                    raise RuntimeError('import failed before first append')
                raise RuntimeError('bulk import ended before the first batch was observed, use a larger source')
            time.sleep(.01)
        with source.open('ab', buffering=0) as stream:
            while tail:
                if proc.poll() is not None:
                    if proc.returncode:
                        raise RuntimeError('import failed during appends')
                    # Discount the last sleep (the importer may have already
                    # exited), then leave half the time for IO and run-to-run variation.
                    written = TAIL - len(tail)
                    suggested = int(interval_ms * (max(0, written - BATCH) / TAIL) / 2)
                    hint = f'retry with --interval-ms {suggested}' if interval_ms else 'use a larger source'
                    raise RuntimeError(f'bulk import finished early ({written}/{TAIL} appended), {hint}')
                batch = b''.join(tail.popleft() for _ in range(BATCH))
                if stream.write(batch) != len(batch):
                    raise RuntimeError('short append')
                if tail and interval_ms:
                    time.sleep(interval_ms / 1000)
            os.fsync(stream.fileno())
        finish(proc, 'import', start)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
    if db.exists():
        raise RuntimeError('premature publication')
    verify('pending', db.with_name(db.name + '.pending'), prefix)


def check(original, root, interval_ms):
    source, db, ref = root/'state.jsonl', root/'state.db', root/'reference'/'state.db'
    shutil.copyfile(original, source)
    stage(source, db, interval_ms)
    start = time.monotonic()
    finish(bun('lanes-store.ts', 'catch-up', source, db), 'catch-up', start)
    if any(root.glob('state.db.pending*')):
        raise RuntimeError('pending files remain')
    # Reuse the private inode, path and mtime so migration also compares exactly.
    (root/'state.jsonl.imported').rename(source)
    start = time.monotonic()
    script = "import {importState} from './lanes-store.ts';importState(process.argv[1],process.argv[2])"
    finish(bun('-e', script, source, ref), 'offline', start)
    verify('compare', db, ref)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('jsonl', type=Path)
    parser.add_argument('scratch', type=Path)
    timing = parser.add_mutually_exclusive_group()
    timing.add_argument('interval', nargs='?', type=float, help='legacy positional interval in ms')
    timing.add_argument('--interval-ms', type=float, default=25,
                        help=f'milliseconds between appends of {BATCH} rows (default 25, 0 for no pause)')
    args = parser.parse_args()
    interval = args.interval if args.interval is not None else args.interval_ms
    if not math.isfinite(interval) or interval < 0:
        parser.error('append interval must be a finite non-negative number')
    with TemporaryDirectory(dir=args.scratch.resolve()) as scratch:
        try:
            check(args.jsonl, Path(scratch), interval)
        except RuntimeError as error:
            sys.exit(str(error))
