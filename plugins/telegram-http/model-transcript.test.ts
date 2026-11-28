import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MainModelTranscript, afterMark, matchesModel, selection, transcriptMark } from './model-transcript'

const command = '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>'
const output = (label: string) => '<local-command-stdout>Set model to `' + label + '` and saved as your default for new sessions</local-command-stdout>'
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'model-')), path = join(dir, 'main.jsonl'), manifest = join(dir, '.cc-agent.json')
  writeFileSync(manifest, JSON.stringify({ model: 'opus', model_override: 'existing[1m]', other: 3 }))
  writeFileSync(path, '')
  const file = () => JSON.parse(readFileSync(manifest, 'utf8'))
  const row = (content: string, more = {}) => JSON.stringify({ type: 'user', sessionId: 'main', message: { role: 'user', content }, timestamp: new Date().toISOString(), ...more }) + '\n'
  const start = (initial: string | null = path) => new MainModelTranscript(manifest, 'bot', initial, e => { throw e })
  const set = (label: string) => appendFileSync(path, row(command) + row(output(label)))
  return { path, manifest, file, row, start, set }
}

test('boot reads the last selection for display, leaving both a live mismatch and an existing override alone', () => {
  const f = fixture()
  f.set('Haiku 5.5')
  const t = f.start(), before = readFileSync(f.manifest, 'utf8')
  expect(t.read(f.path)).toBeNull()
  expect(t.read(f.path, true)?.id).toBe('claude-haiku-5-5')
  expect(readFileSync(f.manifest, 'utf8')).toBe(before)
  f.set('Sonnet 5.5 (1M context)')
  expect(t.read(f.path)?.id).toBe('claude-sonnet-5-5[1m]')
  expect(f.file()).toEqual({ model: 'opus', model_override: 'claude-sonnet-5-5[1m]', other: 3 })
  f.set('Opus 5.5 (1M context)'); t.read(f.path)
  expect(f.file().model_override).toBe('claude-opus-5-5[1m]')
  f.set('Opus 5.5'); t.read(f.path)
  expect(f.file()).toEqual({ model: 'opus', other: 3 })
})

test('only a main /model success counts, in append order, across partial JSONL writes', () => {
  const f = fixture(), t = f.start()
  const append = (s: string) => appendFileSync(f.path, s)
  for (const meta of [{ isSidechain: true }, { sessionId: 'sibling' }, { isApiErrorMessage: true }, { querySource: 'compact' }]) {
    append(f.row(command, meta) + f.row(output('Opus 5.5'), meta))
  }
  append(f.row(command) + f.row('<local-command-stdout>Kept model as Opus</local-command-stdout>'))
  append(f.row(command.replace('/model', '/effort')) + f.row(output('Opus 5.5')))
  append(f.row('', { type: 'assistant', message: { model: 'claude-opus-5-5' } }))
  expect(t.read(f.path)).toBeNull()
  expect(f.file().model_override).toBe('existing[1m]')
  const mark = transcriptMark(f.path)
  const earlier = new Date().toISOString()
  Bun.sleepSync(2)
  f.set('Fable 5.2')
  append(f.row(command, { timestamp: earlier }))
  const last = f.row(output('Opus in plan mode, else Sonnet'), { timestamp: earlier })
  append(last.slice(0, -4))
  expect(afterMark(t.read(f.path)!, mark)).toBe(true)
  expect(f.file().model_override).toBe('claude-fable-5-2')
  append(last.slice(-4))
  expect(t.read(f.path)?.id).toBe('opusplan')
  expect(f.file().model_override).toBe('opusplan')
  f.set('Haiku 5.5')
  append(f.row(command) + f.row(output('Sonnet 5.5'), { timestamp: '2020-01-01' }))
  expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
  expect(f.file().model_override).toBe('claude-haiku-5-5')
})

test('a late main ignores pre-boot history, and a submission cannot be confirmed by a replaced file', () => {
  const f = fixture()
  appendFileSync(f.path, f.row(command) + f.row(output('Sonnet 5.5'), { timestamp: '2020-01-01' }))
  const t = f.start(null), mark = transcriptMark(f.path)
  expect(afterMark(t.read(f.path)!, mark)).toBe(false)
  expect(f.file().model_override).toBe('existing[1m]')
  Bun.sleepSync(3)
  renameSync(f.path, f.path + '.old'); f.set('Haiku 5.5')
  expect(afterMark(t.read(f.path)!, mark)).toBe(false)
  expect(f.file().model_override).toBe('claude-haiku-5-5')
})

test('the reported window, snapshot and default marker distinguish selections', () => {
  expect(matchesModel('default', selection('Opus 5.5 (default)')!)).toBe(true)
  expect(matchesModel('default', selection('Opus 5.5')!)).toBe(false)
  expect(matchesModel('opus[1m]', selection('Opus 5.5')!)).toBe(false)
  expect(matchesModel('opus[1m]', selection('claude-opus-5-5[1m]')!)).toBe(true)
  expect(matchesModel('claude-haiku-4-5-20251001', selection('Haiku 4.5')!)).toBe(false)
})

test('session-only and saved picker choices can also set an effort level', () => {
  const f = fixture(), t = f.start()
  for (const [label, suffix] of [['Fable 5.2', ' for this session only with `high` effort'],
    ['Opus 5.5', ' and saved as your default for new sessions with `xhigh` effort']]) {
    appendFileSync(f.path, f.row(command) + f.row('<local-command-stdout>Set model to `' + label + '`' + suffix + '</local-command-stdout>'))
    expect(t.read(f.path)?.id).toBe(selection(label!)?.id)
    expect(f.file().model_override).toBe(label === 'Opus 5.5' ? undefined : 'claude-fable-5-2')
  }
})

test('rollout in the middle of an output row never replays it, even after a menu reads history', () => {
  const f = fixture(), line = f.row(output('Haiku 5.5'))
  appendFileSync(f.path, f.row(command) + line.slice(0, -5))
  const t = f.start()
  appendFileSync(f.path, line.slice(-5))
  expect(t.read(f.path, true)?.id).toBe('claude-haiku-5-5')
  appendFileSync(f.path, f.row('normal input'))
  t.read(f.path)
  expect(f.file().model_override).toBe('existing[1m]')
  f.set('Opus 5.5'); t.read(f.path)
  expect(f.file().model_override).toBeUndefined()
})

test('a missing main JSONL restored with pre-launch records is display-only', () => {
  const f = fixture(); unlinkSync(f.path)
  const t = f.start()
  writeFileSync(f.path, f.row(command) + f.row(output('Haiku 5.5'), { timestamp: '2020-01-01' }))
  expect(t.read(f.path)?.id).toBe('claude-haiku-5-5')
  expect(f.file().model_override).toBe('existing[1m]')
})
