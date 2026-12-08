import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function probe(explicit = false) {
  const dir = mkdtempSync(join(tmpdir(), 'preload-')), home = join(dir, 'home')
  const longTmp = join(dir, 'var', 'folders', 'x'.repeat(80), 'T')
  const machine = join(home, '.config', 'crab-labs-plugins')
  mkdirSync(machine, { recursive: true })
  mkdirSync(longTmp, { recursive: true })
  writeFileSync(join(machine, 'env'), 'PRELOAD_SOURCE=machine\n')
  const config = join(dir, 'provided-config')
  writeFileSync(config, 'PRELOAD_SOURCE=provided\n')
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: longTmp }
  delete env.CRAB_LABS_PLUGINS_ENV
  delete env.PRELOAD_SOURCE
  if (explicit) env.CRAB_LABS_PLUGINS_ENV = config

  // Use a fresh test runner, then load the daemon's config entry point in its child.
  const child = `import { FLEET_CONFIG_PATH as path } from ${JSON.stringify(join(import.meta.dir, 'fleet-config.ts'))}
    console.log(JSON.stringify({ path, tmp: process.env.TMPDIR, source: process.env.PRELOAD_SOURCE,
      configText: await Bun.file(path).text() }))`
  writeFileSync(join(dir, 'bunfig.toml'), '[test]\npreload = [' + JSON.stringify(join(import.meta.dir, 'test-preload.ts')) + ']\n')
  writeFileSync(join(dir, 'probe.test.ts'), `import { test, expect } from 'bun:test'
    test('inherited config', () => {
      const proc = Bun.spawnSync([process.execPath, '--no-env-file', '-e', ${JSON.stringify(child)}], { env: { ...process.env } })
      expect(proc.exitCode).toBe(0)
      require('node:fs').writeFileSync('result.json', proc.stdout)
    })`)
  const run = Bun.spawnSync([process.execPath, 'test', '--no-env-file', 'probe.test.ts'], { cwd: dir, env })
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  return { ...JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')), config }
}

test('the preload gives a daemon an empty run-local config even when the machine has settings', () => {
  const p = probe()
  expect(p.path).toStartWith(p.tmp + '/')
  expect(p.configText).toBe('')
  expect(p.source).toBeUndefined()
})

test('a long parent TMPDIR leaves room for a tmux socket and an explicit config reaches the daemon', () => {
  const p = probe(true)
  expect(p.path).toBe(p.config)
  expect(p.source).toBe('provided')
  expect(Buffer.byteLength(join(p.tmp, 'onsen-screen-menu-XXXXXX', 'tmux', 'tmux-1000', 'default'))).toBeLessThan(104)
})
