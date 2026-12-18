"""Compare the two CLI phases with one stopped import. Never print journal data."""
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from collections import deque
from contextlib import closing, contextmanager
from itertools import zip_longest
from pathlib import Path
from tempfile import TemporaryDirectory

PLUGIN = Path(__file__).resolve().parents[1]
TAIL = 10_000


@contextmanager
def reader(path):
    # A reader may need to initialize WAL shared memory on macOS.
    with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True)) as db:
        db.execute('PRAGMA query_only=ON')
        yield db


def bun(*args):
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'TMPDIR', 'LANES_TEST_PERSIST_WAL') if k in os.environ}
    env['CRAB_LABS_PLUGINS_ENV'] = '/dev/null'
    return subprocess.Popen(['bun', '--no-env-file', '--no-install', *args],
                            cwd=PLUGIN, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def finish(proc, phase, start):
    if proc.wait():
        raise RuntimeError(f'{phase} failed')
    print(phase, round((time.monotonic() - start) * 1000), 'ms', flush=True)


def stage(source, db, delay):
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
        while not any(p.stat().st_size > 1024 * 1024 for p in db.parent.glob('state.db.import-*-wal')):
            if proc.poll() is not None:
                raise RuntimeError('bulk import ended before first append')
            time.sleep(.01)
        with source.open('ab', buffering=0) as stream:
            while tail:
                if proc.poll() is not None:
                    raise RuntimeError('bulk import finished early, lower the append interval')
                batch = b''.join(tail.popleft() for _ in range(50))
                if stream.write(batch) != len(batch):
                    raise RuntimeError('short append')
                time.sleep(delay)
            os.fsync(stream.fileno())
        finish(proc, 'import', start)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
    if db.exists():
        raise RuntimeError('premature publication')
    with reader(db.with_suffix('.db.pending')) as pending:
        mark, = pending.execute('SELECT identity FROM migration').fetchone()
        if int(mark.split(':')[2]) != prefix:
            raise RuntimeError('wrong pending offset')
        print('staged', pending.execute('SELECT count(*) FROM transitions').fetchone()[0])


def compare(a, b):
    tables = "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    names = list(a.execute(tables))
    if names != list(b.execute(tables)):
        raise RuntimeError('table list mismatch')
    total = differences = 0
    for name, in names:
        info = a.execute(f'PRAGMA table_info("{name}")')
        keys = [c[1] for c in sorted(info, key=lambda c: c[5]) if c[5]]
        order = ','.join(keys) or 'rowid'
        sql = f'SELECT * FROM "{name}" ORDER BY {order}'
        count = bad = 0
        for left, right in zip_longest(a.execute(sql), b.execute(sql)):
            count += 1
            bad += left != right
        total += count
        differences += bad
        print(name, count, bad)
    print('total', total, 'differences', differences)
    if differences:
        raise RuntimeError('comparison failed')


def check(original, root, delay):
    source, db, ref = root/'state.jsonl', root/'state.db', root/'reference.db'
    shutil.copyfile(original, source)
    stage(source, db, delay)
    start = time.monotonic()
    finish(bun('lanes-store.ts', 'catch-up', source, db), 'catch-up', start)
    if any(root.glob('state.db.pending*')):
        raise RuntimeError('pending files remain')
    # Reuse the private inode, path and mtime so migration also compares exactly.
    (root/'state.jsonl.imported').rename(source)
    start = time.monotonic()
    script = "import {importState} from './lanes-store.ts';importState(process.argv[1],process.argv[2])"
    finish(bun('-e', script, source, ref), 'offline', start)
    with reader(db) as a, reader(ref) as b:
        compare(a, b)


if __name__ == '__main__':
    if len(sys.argv) not in (3, 4):
        sys.exit('usage: python3 state-store-live-check.py <jsonl> <scratch dir> [interval ms]')
    with TemporaryDirectory(dir=Path(sys.argv[2]).resolve()) as scratch:
        check(sys.argv[1], Path(scratch), float(sys.argv[3]) / 1000 if len(sys.argv) == 4 else .125)
