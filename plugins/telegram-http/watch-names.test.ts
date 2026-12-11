import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { orgNames } from './watch-names.ts'

test('the organisation chart gives each mesh id the names people use; an unreadable chart gives none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-')), f = join(dir, 'ORG-CHART.md')
  writeFileSync(f, ['| **三明治大師**（mesh id `sandwich-master`） | 鏈上純套利 |', '| **Solana 大師**（mesh id `solana-master`） | x |',
    '| **Nestor**（mesh id `nestor`） | 交易台主管 |', '| **plutus** | 專用 trader |', '| **nestor**（mesh id `nestor`） | same as id: skipped |'].join('\n'))
  const names = orgNames(f)
  expect(names.get('sandwich-master')).toEqual(['三明治大師'])
  expect(names.get('solana-master')).toEqual(['Solana 大師'])
  expect(names.get('nestor')).toEqual(['Nestor'])
  expect(names.has('plutus')).toBe(false)
  expect(orgNames(join(dir, 'missing.md')).size).toBe(0)
})
