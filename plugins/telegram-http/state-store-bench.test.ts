import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function bench(date?: string, missing = false) {
  const root = mkdtempSync(join(tmpdir(), 'bench-test-'))
  const source = join(root, 'private-source.jsonl')
  try {
    if (!missing) writeFileSync(source, JSON.stringify({ ts: new Date().toISOString(), rec: 'event', id: 'private-id', state: 'closed' }) + '\n')
    const p = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'test-fixtures/state-store-bench.ts'),
      source, root, ...(date === undefined ? [] : [date])])
    expect(readdirSync(root)).toEqual(missing ? [] : ['private-source.jsonl'])
    const out = p.stdout.toString(), err = p.stderr.toString()
    expect(out + err).not.toContain('private-id')
    return { code: p.exitCode, out, err }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

for (const date of [undefined, '2099-06-01']) test('state bench runs both hot paths as of ' + (date ?? 'now'), () => {
  const { code, out, err } = bench(date)
  expect(code, err).toBe(0)
  expect(out).toMatch(date ? /archived:\s*1/ : /hotFinished:\s*1/)
  expect(out).toContain('batchTick')
  expect(out).toContain('Journal.write')
})

test('state bench reports the failing phase and cause without echoing input', () => {
  const invalid = bench('invalid-date')
  expect(invalid.code).toBe(1)
  expect(invalid.err).toMatch(/arguments.*invalid date/i)
  const missing = bench(undefined, true)
  expect(missing.code).toBe(1)
  expect(missing.err).toMatch(/copy.*ENOENT/)
  expect(missing.err).not.toContain('private-source')
})
