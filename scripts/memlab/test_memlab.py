"""Local parser and staging regressions. Uses only synthetic reports and files."""
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch

from footprint import parse
from lab import ready, sample
from stage import stage_data


class Footprint(unittest.TestCase):
    def test_categories_after_columns(self):
        result = parse("""
Footprint: 2,710 MB (dirty + compressed)
Footprint peak: 5 GB
  Dirty   Clean  Reclaimable  Wired  Regions  Category
  1,904 MB  33 KB    0 B       0 B      13   IOAccelerator
   669 MB    4 MB    0 B       0 B       4   WebKit Malloc
    57 MB   10 KB    0 B       0 B       5   MALLOC_SMALL
     5 GB    0 B     0 B       0 B       1   TOTAL
""")
        self.assertEqual(result, dict(total=2710, IOAccelerator=1904, WebKit_Malloc=669, Malloc_Small=57))

    def test_categories_first_and_units(self):
        result = parse("""
   TOTAL  6.2G
   Physical footprint:  1.5 GiB
   IOAccelerator: 64M
   WebKit Malloc (reserved)     1 GB
   WebKit Malloc   512 KiB   10 MB
   Malloc Small metadata   55M
   Malloc Small    1,048,576 bytes
""")
        self.assertEqual(result, dict(total=1536, IOAccelerator=64, WebKit_Malloc=.5, Malloc_Small=1))

    def test_absence_is_not_zero(self):
        self.assertEqual(parse('footprint: permission denied'), {})
        self.assertEqual(parse('Footprint peak: 930 MB\n0 B  4 KB  3 WebKit Malloc\n  128 MB  0 B  3 TOTAL'),
                         dict(total=128, WebKit_Malloc=0))


class Scratch(unittest.TestCase):
    def setUp(self):
        self.root = Path(subprocess.check_output(['mktemp', '-d', '/tmp/rel-XXXX'], text=True).strip())
        self.addCleanup(subprocess.run, ['rm', '-r', self.root], check=True)


class DarwinCollector(Scratch):
    @patch('lab.MAC', True)
    def test_readiness_checks_the_launcher_pid(self):
        proc = Mock()
        proc.poll.side_effect = [None, 1]
        (self.root / 'stderr').write_text('MEMLAB ready 42 1.3.11\n')
        with patch('lab.time.monotonic', return_value=0):
            self.assertIsNone(ready(proc, 123, self.root, 0))
            proc.poll.side_effect = [None]
            self.assertEqual(ready(proc, 42, self.root, 0), '1.3.11')

    @patch('lab.subprocess.run')
    def test_single_process_command_and_raw_copy(self, run):
        raw = b'Footprint: 128M\n32M    1 IOAccelerator\n'
        run.return_value = subprocess.CompletedProcess([], 0, stdout=raw)
        self.assertEqual(sample(42, None, self.root, 3), {'total': 128, 'IOAccelerator': 32})
        self.assertEqual(run.call_args.args[0], ['/usr/bin/footprint', '-p', '42'])
        self.assertEqual((self.root / 'footprint-003.txt').read_bytes(), raw)
        run.return_value = subprocess.CompletedProcess([], 1, stdout=raw)
        self.assertEqual(sample(42, None, self.root, 4), {})


class Copy(Scratch):
    def setUp(self):
        super().setUp()
        root = self.root
        self.src, self.dst, self.projects = root / 'data', root / 'workspace', root / 'projects'
        self.tg = self.src / '.telegram-state'
        (self.tg / 'lanes').mkdir(parents=True)
        (self.src / '.lanes').mkdir()
        (self.tg / 'lanes/state.jsonl').write_text('{}\n')
        (self.src / 'transcript.jsonl').write_text('{}\n')

    def stage(self):
        return stage_data(self.src, self.dst, self.projects, '1.59.62')

    def test_positive_list_and_independent_copy(self):
        for name in ('.env', 'bot.lock', 'bot.pid', 'mesh-credential', 'tokens.json', 'mcp-sessions.json'):
            os.mkfifo(self.tg / name)
        target = self.stage()
        self.assertEqual([p.name for p in (self.dst / '.telegram-state').iterdir()], ['lanes'])
        self.assertEqual(target.stem, (self.dst / '.lanes/main-expected').read_text().strip())
        target.write_text('different')
        self.assertEqual((self.src / 'transcript.jsonl').read_text(), '{}\n')

    def test_link_in_data(self):
        (self.tg / 'onsen').symlink_to(self.src)
        with self.assertRaises(ValueError):
            self.stage()

    def test_link_in_intermediate_directory(self):
        (self.tg / 'inbox').symlink_to(self.src)
        with self.assertRaises(ValueError):
            self.stage()

    def test_link_in_transcript(self):
        transcript = self.src / 'transcript.jsonl'
        transcript.unlink()
        transcript.symlink_to(self.tg / 'lanes/state.jsonl')
        with self.assertRaises(ValueError):
            self.stage()

    def test_ambiguous_snapshot(self):
        (self.tg / 'lanes/state.db').write_bytes(b'')
        with self.assertRaises(ValueError):
            self.stage()


if __name__ == '__main__':
    unittest.main()
