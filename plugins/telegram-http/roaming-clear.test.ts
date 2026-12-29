import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forwardSharedTuiSlash } from './channel-bot-control.ts'

for (const [cmd, pane, escape] of [
  ['/clear', '❯ \n', false],
  ['/compact', '✻ Reading… (esc to interrupt)\n❯ ', false],
  ['/clear', '✻ Reading… (esc to interrupt)\n❯ ', true],
  ['/clear', '❯ \nPress up to edit queued messages', true],
] as const) test('roaming ' + cmd + ' on ' + pane.trim().replace(/\n/g, ' '), async () => {
  const root = mkdtempSync(join(tmpdir(), 'roaming-'))
  const saved = { PATH: process.env.PATH, PANE: process.env.PANE, KEYS: process.env.KEYS }
  try {
    writeFileSync(join(root, 'tmux'), `#!/bin/sh
case "$1" in
  capture-pane) printf '%s\\n' "$PANE" ;;
  send-keys) printf '%s\\n' "$*" >> "$KEYS" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
    const keys = join(root, 'keys')
    Object.assign(process.env, { PATH: root, PANE: pane, KEYS: keys })
    const replies: string[] = []
    expect(await forwardSharedTuiSlash(cmd, 'roaming', async text => { replies.push(text) })).toBe(true)
    expect(replies).toEqual(['✅ 已送 `' + cmd + '` 到 roaming'])
    expect(readFileSync(keys, 'utf8').trim().split('\n')).toEqual([
      'send-keys -t roaming C-u', 'send-keys -t roaming ' + cmd + ' Enter',
      ...(escape ? ['send-keys -t roaming Escape'] : []),
    ])
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(root, { recursive: true, force: true })
  }
})
