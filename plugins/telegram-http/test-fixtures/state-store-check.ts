// Compare a legacy checkout and the current store in a private scratch directory.
// Print only counts, ordinals and timings, even when a record differs.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { Journal } from '../lanes-state.ts'
import { exportState, importState } from '../lanes-store.ts'
import { stateChanges } from '../lanes-retention.ts'
import { fileLines } from '../journal-files.ts'

const [checkout, source, scratch, asOf] = process.argv.slice(2)
if (!checkout || !source || !scratch || (asOf && !Number.isFinite(Date.parse(asOf))))
  throw Error('usage: bun state-store-check.ts <old plugin dir> <jsonl> <scratch dir> [expire as of ISO date]')
const root = mkdtempSync(join(resolve(scratch), 'compare-'))
const input = join(root, 'state.jsonl'), db = join(root, 'state.db')
let differences = 0
function compare(a: Journal, b: Journal) {
  const check = (category: string, index: number, ok: boolean) => {
    if (!ok) { differences++; console.log('difference', category, index) }
  }
  check('lastMain', 0, equal(a.lastMain, b.lastMain))
  check('messages', 0, a.messageCount === b.messageCount && a.lastMessage === b.lastMessage)
  for (const rec of ['msg','event','run','main'] as const) {
    const actual = b.scan(rec)
    let old = 0, current = 0
    for (const row of a.scan(rec)) {
      const hit = actual.next()
      if (!hit.done) current++
      check(rec, ++old, equal(row, hit.value))
    }
    for (const _ of actual) check(rec, ++current, false)
    const left = a.pending(rec), right = b.pending(rec)
    for (let i = 0; i < Math.max(left.length,right.length); i++)
      check(rec+' active', i+1, equal(left[i],right[i]))
    console.log(rec, old, current, left.length, right.length)
  }
  const history = stateChanges(db)
  let total = 0, wakes = 0
  for (const {text} of fileLines(input+'.imported',true)) {
    if (!text) continue
    const line = JSON.parse(text)
    if (line.rec === 'wake') wakes++
    check('transition', ++total, equal(line,history.next().value))
  }
  for (const _ of history) check('extra transition', ++total,false)
  console.log({total,wakes,differences})
}

let phase = 'loading the legacy checkout'
try {
  const { Journal: Legacy } = await import(resolve(checkout,'lanes-state.ts'))
  phase = 'copying the journal'
  copyFileSync(source,input)
  phase = 'import'
  importState(input,db,console.warn,asOf ? Date.parse(asOf) : Date.now())
  phase = 'export'
  const exported = join(root,'rollback.jsonl')
  console.log('exported',exportState(db,exported))
  phase = 'loading the journals'
  const a: Journal = new Legacy(exported), b = new Journal(db,Date.now,true)
  try {
    console.log('loaded',a.load(),b.load())
    phase = 'comparing rows and transitions'
    compare(a,b)
  } finally { a.close(); b.close() }
  if (differences) process.exitCode = 1
} catch (error) {
  // A JSON parser error can quote the input. Keep the stack and SQLite
  // diagnostics without dumping an error object or private journal text.
  const detail = error instanceof Error ? error.stack ?? String(error) : String(error)
  const code = (error as NodeJS.ErrnoException)?.code
  console.error('state comparison failed during '+phase+(code ? ' ('+code+')' : ''))
  console.error(error instanceof SyntaxError ? detail.replace(/^[^\n]*/, 'SyntaxError (input omitted)') : detail)
  process.exitCode = 1
} finally { rmSync(root,{recursive:true,force:true}) }
