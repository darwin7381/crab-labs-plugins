import { expect, test } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureCommandLink } from './watch-install.ts'

test('the command link is made, kept when right, replaced when it points at another checkout, and a real file is left alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'watch-install-'))
  const a = join(root, 'checkout-a', 'agent-watch'), b = join(root, 'checkout-b', 'agent-watch'), link = join(root, 'home', '.local', 'bin', 'agent-watch')
  for (const f of [a, b]) { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, '#!/bin/sh\n') }
  expect(ensureCommandLink(a, link)).toBe('linked')          // the directory did not exist either
  expect(readlinkSync(link)).toBe(a)
  expect(ensureCommandLink(a, link)).toBe('ok')
  expect(ensureCommandLink(b, link, false)).toBe('kept')       // a lab checkout does not take the fleet's link
  expect(readlinkSync(link)).toBe(a)
  expect(ensureCommandLink(b, link)).toBe('relinked')
  expect(readlinkSync(link)).toBe(b)
  const own = join(root, 'home', '.local', 'bin', 'mine')
  writeFileSync(own, 'someone installed this by hand')
  expect(ensureCommandLink(a, own)).toBe('kept')
  expect(lstatSync(own).isSymbolicLink()).toBe(false)
  expect(ensureCommandLink(a, join(root, 'checkout-a', 'agent-watch', 'under-a-file', 'x'))).toBe('failed')   // cannot be made: no throw
})
