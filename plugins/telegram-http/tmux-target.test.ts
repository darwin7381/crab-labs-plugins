import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const tmux = Bun.which('tmux')
test.skipIf(!tmux)('an absent exact target cannot read, type in or kill a longer session', () => {
  // Give every subprocess (including the two plugins' own tmux invocations) the private server from startup.
  const dir = mkdtempSync(join(tmpdir(), 'targets-'))
  const wrapper = join(dir, 'tmux')
  const env = { HOME: dir, TMUX_TMPDIR: dir, PATH: dir + ':' + process.env.PATH,
    CHANNEL_BOT_TMUX_SESSION: 'claude-kot', CHANNEL_BOT_WRAPPER_LABEL: '' }
  try {
    writeFileSync(wrapper, `#!/bin/sh\nexec "${tmux}" -L delivery -f /dev/null "$@"\n`, { mode: 0o700 })
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { strict as assert } from 'node:assert'
      import { capturePane } from './startup-picker.ts'
      import { snapPaneLook } from './pane-look.ts'
      import { realTmux } from './duty-officer.ts'
      import { handleControlSlash } from '../discord-http/channel-bot-control.ts'
      const name = 'claude-kot', sibling = 'claude-kot-astra'
      const run = (...args) => Bun.spawnSync(['tmux', ...args])
      assert.equal(Bun.which('tmux'), process.env.TMUX_TMPDIR + '/tmux')
      const restart = () => handleControlSlash('/restart', '', async () => {})
      const create = session => {
        const r = run('new-session', '-d', '-s', session, '-P', '-F', '#{pane_id}', 'exec cat')
        assert.equal(r.exitCode, 0)
        return r.stdout.toString().trim()
      }
      const type = async (target, text) => {
        await realTmux.sendText(target, text)
        for (let i = 0; i < 50 && !(await capturePane(target)).includes(text); i++) await Bun.sleep(10)
        assert.ok((await capturePane(target)).includes(text))
      }
      const id = create(sibling)
      assert.equal(run('has-session', '-t', name).exitCode, 0) // reproduce tmux's prefix match
      await type(id, 'sibling')
      assert.equal(await capturePane(name), '')
      assert.equal(await snapPaneLook(name), null)
      assert.equal(await realTmux.capture(name), null)
      await realTmux.sendText(name, 'misdirected')
      await restart()
      assert.equal((await snapPaneLook(id))?.sessionName, sibling)
      const own = create(name)
      await type(name, 'ours')
      assert.equal((await snapPaneLook(name))?.paneId, own)
      await restart()
      assert.notEqual(run('has-session', '-t', '=' + name).exitCode, 0)
      assert.equal((await capturePane(id)).trim(), 'sibling')
    `], { cwd: import.meta.dir, env })
    if (result.exitCode) throw new Error(result.stderr.toString())
  } finally {
    Bun.spawnSync([wrapper, 'kill-server'], { env })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('both independently installed plugins package the same exact target helper', async () => {
  const { tmuxTarget } = await import('./tmux-target.ts')
  expect(tmuxTarget('%12')).toBe('%12')
  expect(tmuxTarget('claude-kot')).toBe('=claude-kot:')
  expect(tmuxTarget('claude-kot', 'session')).toBe('=claude-kot')
  const source = (plugin: string) => readFileSync(join(import.meta.dir, '..', plugin, 'tmux-target.ts'), 'utf8')
  expect(source('telegram-http')).toBe(source('discord-http'))
})
