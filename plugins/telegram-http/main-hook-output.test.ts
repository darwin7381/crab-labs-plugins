import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('a cut emoji in the daemon answer does not cost the whole hook output', () => {
  const hook = join(import.meta.dir, 'lanes-hooks', 'main-hook.py')
  const code = [
    'import importlib.util, sys',
    'spec = importlib.util.spec_from_file_location("main_hook", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'm.out({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "先暫停訂單" + chr(0xd83d)}})',
  ].join('\n')
  const r = Bun.spawnSync(['python3', '-I', '-c', code, hook])
  expect(r.stderr.toString()).toBe('')
  expect(r.exitCode).toBe(0)
  expect(JSON.parse(r.stdout.toString()).hookSpecificOutput.additionalContext).toBe('先暫停訂單?')
})
