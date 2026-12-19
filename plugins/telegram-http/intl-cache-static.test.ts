import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Strip types and comments, and normalize whitespace (including calls split over several lines).
// Keep unused expressions: constructing a formatter leaks even if it is never used.
const transpiler = new Bun.Transpiler({ loader: 'ts', minifySyntax: false, treeShaking: false })

function uncachedCalls(file: string, source: string): string[] {
  if (!/DateTimeFormat|toLocale(?:Date|Time)?String/.test(source)) return []
  let js = transpiler.transformSync(source)
    .replace(/\["(DateTimeFormat|toLocale(?:Date|Time)?String)"\]/g, '.$1')
    .replace(/^(?:export )?const [\w$]+ = (?:new )?Intl\.DateTimeFormat\b/gm, '')

  // Exempt only the cached construction at each site, never the whole file.
  if (file === 'telegram-http/intl-cache.ts')
    js = js.replace(/format = new Intl\.DateTimeFormat\(locale, options\);\s*formats\.set\(key, format\)/, '')
  if (file === 'telegram-http/fleet-launch.ts')
    js = js.replace(/tz = Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone;\s*psTimeZones\.set\(key, tz\)/, '')
  if (file === 'telegram-http/lanes-digest.ts')
    js = js.replace('localFormat ??= new Intl.DateTimeFormat', '')
  if (file === 'telegram-http/watch-view.ts')
    js = js.replace(/\b(?:r\.tokens\.(?:in|out)|w\.context_tokens)\.toLocaleString\("en-US"\)/g, '') // numbers

  // Bun prints `new Intl.DateTimeFormat()` without parentheses. Intl is callable without new, too.
  return js.split('\n').filter(line => /\bnew (?:Intl\.)?DateTimeFormat\b|\bDateTimeFormat(?:\?\.)?\(|\.toLocale(?:Time|Date)?String(?:\?\.)?\((?!\))/.test(line))
    .map(line => file + ' — ' + line.trim())
}

test('the formatter check covers callbacks, implicit constructors, templates and all three locale methods', () => {
  const check = (source: string) => uncachedCalls('other/subdir/example.ts', source)
  for (const source of [
    'const clock = () => new Intl.DateTimeFormat("en-GB")',
    'function clock() { const f = new Intl.DateTimeFormat(); return f }',
    'function zone() { return Intl.DateTimeFormat().resolvedOptions().timeZone }',
    'const label = (d: Date) => `time ${d.toLocaleTimeString("en-GB")}`',
    'dates.map(d => d.toLocaleDateString(\n /* locale */ "zh-TW"))',
    'function show(d: Date) { return d.toLocaleString(undefined, { timeZone: "UTC" }) }',
  ]) expect(check(source), source).toHaveLength(1)
  expect(check('const clock = new Intl.DateTimeFormat("en-GB"); const show = (d: Date) => clock.format(d)')).toEqual([])
  expect(check('const show = (d: Date) => d.toLocaleString(/* defaults */)')).toEqual([])
})

test('plugin code reuses date formatters (see docs/intl-cache.md)', () => {
  const cwd = join(import.meta.dir, '..')
  const hits: string[] = []
  for (const file of new Bun.Glob('**/*.ts').scanSync({ cwd, dot: true })) {
    if (/(^|\/)(node_modules|test-fixtures|__tests__|tests?)\/|\.(test|spec)\.ts$|\/test-preload\.ts$/.test(file)) continue
    hits.push(...uncachedCalls(file, readFileSync(join(cwd, file), 'utf8')))
  }
  expect(hits).toEqual([])
})
