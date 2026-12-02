// 1.59.36 (Chiron #202729 / #202733; Joey TG sonn:8882, 2026-12-03): Elsa was held as busy for ten hours from its own log text on the screen.
//   1  「esc to interrupt」 counts only in the footer under the input box (above it is conversation text)
//   2  Claude Code's session file outranks the screen for busy: idle without a break for SCREEN_REGISTRY_GRACE_MS (60 s) and a working verdict no longer
//      holds the main busy; not when statusOf's idle is its own reading of a file that said busy (registry_stale) or a dialog
//   3  the screen and Jev logs go to the moved directory (run-log-dir.ts) when the daemon moved them; the main's hooks follow <run dir>/log-dir
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeRecord, regions, screenActivity, type RecordFacts, type ScreenVerdict } from './screen-status.ts'
import { contradiction } from './screen-judge-jev.ts'
import type { StatusView } from './onsen-status.ts'
import { jevLog } from './lanes-triage.ts'
import { agentLogDir, moveRunLogs, runLogDir } from './run-log-dir.ts'

const RULE = '─'.repeat(80)
/** Elsa's screen at 17:32:52Z (screen-verdicts.jsonl, hash b47113b8268549cc): a Bash result's file diff of the reader's own log, then an idle box */
const ELSA = [
  '          +luate(() =>\\n     [...document.querySelectorAll(\'input\')].filt',
  '          + i.getAttribute(\'aria-la…\\n✢ Actualizing… (8m 47s · ↓ 18.6k to',
  '          +kens · thought for 1s)","input_box":"❯","below_input_box":"  O',
  '          +pus 5.5 · 7d 55%\\n  ⏵⏵ bypass permissions on (shift+tab to cyc',
  '          +le) · esc to interrupt"},"counted_by_program":{"running_agents',
  '          +after_it":false,"tool_running_line":false,"esc_to_interrupt":t',
  '          +rue},"verdict":{"state":"working","menu":"none","p":1,"by":"je',
  '          +v"}}',
  '                                                             ◉ xhigh · /effort',
  RULE, '❯ ', RULE,
  '  Opus 5.5 · 7d 1%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')
/** a real working screen (sonn, 12-02 22:01Z): the spinner, its todo list, the footer with esc */
const WORKING = [
  '● Bash(tail -30 knowledge/model-truth.md)',
  '  ⎿  $ tail -30 knowledge/model-truth.md',
  '· Wandering… (2m 21s · ↓ 10.3k tokens)',
  '  ⎿  ◻ Fix screen-read busy misjudgment',
  '     ◻ Swap Chiron + lab-relay plugin copies',
  RULE, '❯ ', RULE,
  '  Opus 5.5 · 7d 75%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ctrl+t t…',
].join('\n')
/** the same turn with the spinner scrolled off: only the footer says it runs */
const FOOTER_ONLY = ['● Bash(sleep 30)', '  ⎿  Running…', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'].join('\n')

describe('1 esc to interrupt: the footer only', () => {
  test('Elsa\'s screen: the log text above the box is not activity; the working verdict Jev gave is a contradiction', () => {
    const st = regions(ELSA)
    expect(st.has_input_box).toBe(true)
    expect(st.found_by_program.esc_to_interrupt).toBe(false)
    expect(st.found_by_program.live_activity_line).toBeNull()
    expect(screenActivity(st).busy).toBe(false)
    expect(contradiction({ state: 'working' }, st, null)).not.toBeNull()
  })
  test('a real working screen still reads busy (the footer, and the spinner above its todo list)', () => {
    const st = regions(WORKING)
    expect(st.found_by_program.esc_to_interrupt).toBe(true)
    expect(st.found_by_program.live_activity_line).toContain('Wandering…')
    expect(screenActivity(st).busy).toBe(true)
    expect(contradiction({ state: 'working' }, st, null)).toBeNull()
    expect(screenActivity(regions(FOOTER_ONLY)).busy).toBe(true)
  })
  test('no input box (a menu, a screen bottom): as before, the text it has', () => {
    expect(regions('Do you want to proceed?\n❯ 1. Yes\n  2. No\n· esc to interrupt').found_by_program.esc_to_interrupt).toBe(true)
  })
})

const V = (state: ScreenVerdict['state'], by: ScreenVerdict['by'] = 'jev'): ScreenVerdict => ({ state, menu: 'none', p: 0.91, by })
const prog = (state: StatusView['state'], detail: Record<string, unknown> = {}): StatusView => ({ state, detail: { queued_joey: 3, ...detail }, last_activity_at: '2026-12-02T17:32:51.000Z' })
const NOW = Date.parse('2026-12-02T18:00:00Z')
/** a since memory whose 'registry_file_idle' began `ago` ms before NOW (any other key: now) */
const facts = (ago: number | null): RecordFacts => ({ now: NOW, ...(ago == null ? {} : { since: (k: string, v: string) => k === 'registry_file_idle' && v === 'idle' ? NOW - ago : NOW }) })

describe('2 Claude Code\'s session file outranks the screen for busy', () => {
  const st = regions(WORKING)   // a screen that does show work: only the registry can overrule it
  test('idle in the file for 61 s, the screen says working: idle, the overruling recorded', () => {
    const { view } = composeRecord(V('working'), st, prog('idle'), facts(61_000))
    expect(view.state).toBe('idle')
    expect(view.detail).toMatchObject({ judged_by: 'program', screen_overruled: { said: 'working', by: 'jev', registry_idle_s: 61 }, queued_joey: 3 })
  })
  test('the program\'s own working verdict and a compacting one are overruled the same way', () => {
    expect(composeRecord(V('working', 'program'), st, prog('idle'), facts(90_000)).view.state).toBe('idle')
    expect(composeRecord(V('compacting'), st, prog('idle'), facts(90_000)).view.state).toBe('idle')
  })
  test('idle in the file for 10 s: the screen still holds it busy (a turn\'s start reaches the file within ~0.5 s; this is the margin)', () => {
    expect(composeRecord(V('working'), st, prog('idle'), facts(10_000)).view.state).toBe('busy')
  })
  test('statusOf\'s idle from a file that said busy (registry_stale: a Stop another hook pushed back) is not the file\'s idle: busy stays', () => {
    expect(composeRecord(V('working'), st, prog('idle', { registry_stale: 'busy' }), facts(3_600_000)).view.state).toBe('busy')
    expect(composeRecord(V('working'), st, prog('idle', { dialog_open: true }), facts(3_600_000)).view.state).toBe('busy')
  })
  test('the file busy: busy; no since memory (a caller without one): as before', () => {
    expect(composeRecord(V('working'), st, prog('busy'), facts(3_600_000)).view.state).toBe('busy')
    expect(composeRecord(V('working'), st, prog('idle'), facts(null)).view.state).toBe('busy')
  })
  test('SCREEN_REGISTRY_GRACE_MS moves the margin', () => {
    const was = process.env.SCREEN_REGISTRY_GRACE_MS
    process.env.SCREEN_REGISTRY_GRACE_MS = '5000'
    try { expect(composeRecord(V('working'), st, prog('idle'), facts(6_000)).view.state).toBe('idle') }
    finally { if (was === undefined) delete process.env.SCREEN_REGISTRY_GRACE_MS; else process.env.SCREEN_REGISTRY_GRACE_MS = was }
  })
})

describe('3 the logs leave the workspace', () => {
  test('default: <lanes dir>/run; moved: the named directory (jevLog)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'rld-ws-')), out = mkdtempSync(join(tmpdir(), 'rld-out-'))
    const lanesDir = join(ws, '.lanes')
    expect(runLogDir(lanesDir)).toBe(join(lanesDir, 'run'))
    moveRunLogs(lanesDir, out)
    expect(runLogDir(lanesDir)).toBe(out)
    jevLog(lanesDir, { site: 'test-1596', question: 'q', ms: 1 })
    expect(readFileSync(join(out, 'jev-calls.jsonl'), 'utf8')).toContain('"site":"test-1596"')
    expect(existsSync(join(lanesDir, 'run', 'jev-calls.jsonl'))).toBe(false)
  })
  test('agentLogDir: <root>/<agent>; no name, a separator, dots: none', () => {
    expect(agentLogDir('/r', 'elsa')).toBe(join('/r', 'elsa'))
    for (const a of ['', 'a/b', '..', 'a\\b']) expect(agentLogDir('/r', a)).toBeNull()
    expect(agentLogDir('', 'elsa')).toBeNull()
  })
  test('the main\'s hooks follow <run dir>/log-dir (and the run dir without it)', () => {
    const run = mkdtempSync(join(tmpdir(), 'rld-run-')), out = mkdtempSync(join(tmpdir(), 'rld-hook-'))
    for (const hook of ['main-answered-gate.py', 'main-summary-gate.py']) {
      const code = `import importlib.util,sys\nspec=importlib.util.spec_from_file_location('h', sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nprint(m.log_dir_for(sys.argv[2]))`
      const before = spawnSync('python3', ['-c', code, join(import.meta.dir, 'lanes-hooks', hook), run], { encoding: 'utf8' })
      expect(before.stdout.trim()).toBe(run)
      writeFileSync(join(run, 'log-dir'), out + '\n')
      const after = spawnSync('python3', ['-c', code, join(import.meta.dir, 'lanes-hooks', hook), run], { encoding: 'utf8' })
      expect(after.stdout.trim()).toBe(out)
      writeFileSync(join(run, 'log-dir'), join(out, 'missing') + '\n')
      const gone = spawnSync('python3', ['-c', code, join(import.meta.dir, 'lanes-hooks', hook), run], { encoding: 'utf8' })
      expect(gone.stdout.trim()).toBe(run)
      mkdirSync(run, { recursive: true })
    }
  })
})
