// WO-168 stage two, the duty officer on its own pane (Chiron 05:24:56Z; item 6 after his 05:54Z call):
//   it reads state, menu kind, options and freshness from the status record of the look it acts on (no capture of its own on that pane), and keeps
//   its rulings: /model, /resume and trust-folder menus judged and handled as before (ticket criterion 6)
//   program rules, as code, not for the model:
//     usage_limit_options  Esc like modal-guard on the own pane only. Chiron's v3 (11-27) left this to the lanes main-wall probe.
//     switch_confirm       still up after the stall (no program took it): Esc (No, go back)
//     refusal_fallback     modal-guard's rule moved in: 120 s from first seen, then Esc and its notice; once per 5 min; the 3rd in 30 min: no Esc, no
//                          notice, the alert; left to modal-guard while its script is installed (one of them, never both)
//   before any key: the officer's tail hash AND the record's screen hash must still be the screen it decided on
// The record is screen-status.ts's real composition (no judge: the program's facts; or a verdict handed in); the screens are real (test-fixtures/wo168).
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DutyOfficer, REFUSAL, REFUSAL_NOTICE, isRateLimitMenu, optionButtons, stateOfRecord, usageLimitScreen,
  type Decision, type MenuActions, type ModelResult, type OfficerDeps, type PaneInfo, type Tmux } from './duty-officer.ts'
import { composeRecord, regionParts, screenFacts, screenHash, type ScreenVerdict } from './screen-status.ts'
import { stripAnsi, type PaneLook } from './pane-look.ts'
import type { StatusView } from './onsen-status.ts'

const FX = join(import.meta.dir, 'test-fixtures', 'wo168')
const fx = (f: string): string => readFileSync(join(FX, f), 'utf8')
// the screens with their escapes (the dim suggestion in the idle box is not typed text); a plain fixture has none
const IDLE = fx('cc-02-idle.ansi').replace(/\n$/, ''), TYPED = fx('cc-03-typed.ansi').replace(/\n$/, '')
const T0 = Date.parse('2026-11-26T06:30:00Z')
const decision = (over: Partial<Decision> = {}): Decision => ({
  what: '模型選單', why_now: '有人開了 /model', if_nobody_answers: '一直停著', covered_by: '結果要等於登記的那一個', action: 'do', choose: 'Esc', reason: '維持登記的模型',
  to_joey: '', unsure: [], options: [{ on_screen: 'Esc to cancel', means: '關掉', button: 'Esc', keys: ['Esc'] }], ...over })

function rig(o: { screen?: string; verdict?: (t: string) => ScreenVerdict | null; model?: () => ModelResult; config?: Record<string, unknown>; modalGuard?: boolean
  onKey?: (k: string, p: { screen: string }) => void; prog?: StatusView; owner?: boolean; noRecord?: boolean; roamer?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'do168-home-')), dir = join(home, 'do'), rules = mkdtempSync(join(tmpdir(), 'do168-rules-'))
  mkdirSync(dir, { recursive: true })
  if (o.modalGuard) { mkdirSync(join(home, '.claude', 'scripts'), { recursive: true }); writeFileSync(join(home, '.claude', 'scripts', 'ratelimit-modal-guard.sh'), '#!/bin/sh\n') }
  writeFileSync(join(rules, 'aide_prompt.md'), 'SYSTEM'); writeFileSync(join(rules, 'rulings.md'), 'RULINGS')
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: ['claude-x'], ...(o.config ?? {}) }))
  const pane = { screen: o.screen ?? IDLE }
  const keys: string[] = [], typed: string[] = [], sent: Array<{ text: string; buttons: any }> = [], mails: string[] = [], acts: string[] = [], alerts: any[] = []
  let calls = 0, captures = 0, looks = 0, clock = T0, seq = 0
  const prog = o.prog ?? { state: 'idle', detail: { queued_joey: 0 }, last_activity_at: null } as StatusView
  const tmux: Tmux = { capture: async () => { captures++; return pane.screen }, clientActivity: async () => null,
    info: async (): Promise<PaneInfo> => ({ cmd: '2.1.322', inMode: false, path: '/nowhere' }),
    sendKey: async (_t, k) => { keys.push(k); o.onKey?.(k, pane) }, sendText: async (_t, text) => { typed.push(text) }, cancelMode: async () => {} }
  const ownPane = {
    tmux: 'claude-x',
    look: async (): Promise<PaneLook> => { looks++; const v = stripAnsi(pane.screen); return { at: clock, seq: ++seq, cmd: '2.1.322', inMode: false, path: '/nowhere', visible: v, visibleAnsi: pane.screen, text: v } },
    recordOf: (l: PaneLook) => {
      if (o.noRecord) return null
      const parts = regionParts(l.visible), hash = screenHash(parts)
      return { view: composeRecord(o.verdict?.(l.visible) ?? null, parts.st, prog, { alive: true }, { hash, seen_at: l.at, facts: screenFacts(l.visible, l.visibleAnsi, parts.st) }).view, hash }
    },
  }
  const actions: MenuActions = { pane: (_t, b) => ({ session_id: 'main', menu_kind: (b?._menu_kind as string) ?? null }), assignees: c => c.map(() => 'joey'),
    open: (f, _k, made) => { acts.push(`open:${f.menu_kind}:${f.options.map(x => x.label).join('|')}`); setTimeout(() => made('a1', 1), 0) },
    pressed: (f, id) => { acts.push(`pressed:${f.menu_kind}:${id}:${f.assignees.join(',')}`) }, answered: (_r, id) => { acts.push(`answered:${id}`) },
    applied: () => { acts.push('applied') }, cancel: (_r, why) => { acts.push(`cancel:${why}`) } }
  const deps: OfficerDeps = { listTargets: async () => [{ label: 'claude-x', tmux: 'claude-x', projectsDir: null }], tmux, ownPane: o.roamer ? undefined : ownPane, actions,
    model: async () => { calls++; return o.model ? o.model() : { decision: decision(), meta: {}, fail: null } },
    send: async (_c, text, buttons) => { sent.push({ text, buttons }); return [{ chat: '1828173984', msg: 100 + sent.length }] }, edit: async () => {},
    mail: async (title) => { mails.push(title); return '#1' }, recipients: () => ['1828173984'], log: () => {}, now: () => clock, sleep: async ms => { clock += ms },
    alert: async a => { alerts.push(a); return 'HTTP 200' }, ...(o.owner ? { owner: () => 'the lanes main-wall probe' } : {}) }
  const off = new DutyOfficer(deps, { dir, rulesDirs: [rules], home, host: 'mini', limits: { claimFreshMs: 30_000 } })
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 0)) }
  const advance = async (ms: number) => { clock += ms; await off.tick(); await settle() }
  const log = () => { try { return readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch { return [] as any[] } }
  return { off, tmux, pane, keys, typed, sent, mails, acts, alerts, advance, settle, log, home, calls: () => calls, captures: () => captures, looks: () => looks, clock: () => clock }
}

describe('the record\'s state as the officer\'s', () => {
  test('stateOfRecord: a menu (waiting, or kept while walled or starting) is OTHER with its kind and options; busy/stuck WORKING; idle/walled IDLE; starting/offline STARTING', () => {
    expect(stateOfRecord({ state: 'waiting', detail: { waitingFor: 'model_picker', waiting_text: 'Select model', menu_options: [{ n: 1, text: 'a', cursor: true }] } }))
      .toEqual({ state: 'OTHER', menu: { kind: 'model_picker', options: [{ n: 1, text: 'a', cursor: true }], question: 'Select model' } })
    expect(stateOfRecord({ state: 'waiting', detail: { waitingFor: 'permission prompt' } }).menu!.kind).toBe('permission')   // statusOf's registry words
    expect(stateOfRecord({ state: 'walled', detail: { waitingFor: 'usage_limit_options' } }).state).toBe('OTHER')
    expect(stateOfRecord({ state: 'walled', detail: {} }).state).toBe('IDLE')
    expect(stateOfRecord({ state: 'busy' }).state).toBe('WORKING'); expect(stateOfRecord({ state: 'stuck' }).state).toBe('WORKING')
    expect(stateOfRecord({ state: 'idle' }).state).toBe('IDLE')
    expect(stateOfRecord({ state: 'starting' }).state).toBe('STARTING'); expect(stateOfRecord({ state: 'offline' }).state).toBe('STARTING')
  })
  test('optionButtons: a numbered menu\'s keys move from the cursor; an unnumbered list gets no keys (as numberedMenu)', () => {
    expect(optionButtons([{ n: 1, text: 'Stop', cursor: true }, { n: 2, text: 'Wait', cursor: false }])).toEqual([{ button: '1. Stop', keys: ['Enter'] }, { button: '2. Wait', keys: ['Down', 'Enter'] }])
    expect(optionButtons([{ n: null, text: 'No, exit', cursor: true }, { n: null, text: 'Yes', cursor: false }]).map(b => b.keys)).toEqual([null, null])
  })
})

describe('the own pane through the record', () => {
  test('an idle screen whose footer is pushed off the last 12 lines (a false stall before): IDLE by the record, no model call; no capture of its own', async () => {
    const r = rig({ screen: IDLE + '\n' + Array.from({ length: 14 }, (_, i) => `  ◼ task ${i}`).join('\n') })
    await r.advance(0); await r.advance(9000); await r.advance(9000)
    expect(r.calls()).toBe(0); expect(r.sent).toEqual([]); expect(r.keys).toEqual([])
    expect(r.captures()).toBe(0)                                                        // every look is the record's capture (ownPane.look)
    expect(r.looks()).toBeGreaterThan(0)
  })
  test('criterion 6: the /model picker is judged as before (the model, its rulings); the bundle\'s screen is the look\'s; Esc pressed on the same screen', async () => {
    const r = rig({ screen: fx('cc-05-model.plain'), verdict: t => /Select model/.test(t) ? { state: 'waiting_for_human', menu: 'model_picker', p: 0.98, by: 'jev' } : null, onKey: (k, p) => { if (k === 'Escape') p.screen = IDLE } })
    await r.advance(0); await r.advance(9000)
    expect(r.calls()).toBe(1); expect(r.keys).toEqual(['Escape']); expect(r.captures()).toBe(0)
    expect(r.log().find(e => e.event === 'pressed')).toMatchObject({ resolved: true, after_state: 'IDLE' })
    expect(r.acts).toEqual(['pressed:model_picker:1:duty-officer'])                     // its Action carries the record's kind
  })
  test('criterion 6: the trust prompt and the resume list go to the model as before; a failed model gives Joey the raw screen (no buttons for an unnumbered list, as before)', async () => {
    for (const s of ['cc-01-start.plain', 'lab-resume-picker.txt']) {
      const r = rig({ screen: fx(s), model: () => ({ decision: null, meta: {}, fail: 'timeout 60s' }) })
      await r.advance(0); await r.advance(9000)
      expect(r.calls()).toBe(1); expect(r.keys).toEqual([])
      expect(r.sent.length).toBe(1); expect(r.sent[0]!.text).toContain('判斷不了（timeout 60s）')
    }
  })
  test('freshness: the record\'s screen changed between the decision and the key (the tail the same): nothing pressed', async () => {
    let flip = false
    const r = rig({ screen: fx('cc-05-model.plain'), verdict: t => /Select model/.test(t) ? { state: 'waiting_for_human', menu: 'model_picker', p: 0.98, by: 'jev' } : null,
      model: () => { flip = true; return { decision: decision(), meta: {}, fail: null } } })
    const base = fx('cc-05-model.plain')
    r.pane.screen = base
    // the model's answer comes back; before the key the screen above the last 12 lines changed (the tail hash cannot see it, the record's hash does)
    const lookBefore = (r.off as any).d.ownPane.look
    ;(r.off as any).d.ownPane.look = async () => { const l = await lookBefore(); if (flip) { const v = 'Switch model?\n' + base; return { ...l, visible: v, text: v } } return l }
    await r.advance(0); await r.advance(9000)
    expect(r.calls()).toBe(1); expect(r.keys).toEqual([])
    expect(r.log().some(e => e.event === 'aborted' && e.why === 'screen changed before pressing')).toBe(true)
  })
})

describe('text typed and left in the input box (rulings §2: a /clear with its completion list open)', () => {
  test('the record says idle (the box is there); the officer reads that screen as it always did, so the model and its ruling still see it', async () => {
    const typed = ['────────────────────────────────────────', '❯\u00a0/clear', '────────────────────────────────────────',
      '  ❯ /clear                          Start a new session with empty context;', '                                    previous session stays on disk (resumable…',
      '    /compact                        Clear conversation history but keep a summary', '    /config                         Open config panel',
      '    /context                        Visualize current context usage', '    /cost                           Show the total cost and duration',
      '    /doctor                         Diagnose and verify your installation', '    /exit                           Exit the REPL',
      '    /export                         Export the conversation', '    /help                           Show help'].join('\n')
    const r = rig({ screen: typed, onKey: (k, p) => { if (k === 'Enter') p.screen = IDLE },
      model: () => ({ decision: decision({ what: '打好的 /clear', choose: '送出', options: [{ on_screen: '❯ /clear', means: '送出', button: '送出', keys: ['Enter'] }] }), meta: {}, fail: null }) })
    await r.advance(0); await r.advance(9000)
    expect(r.calls()).toBe(1); expect(r.keys).toEqual(['Enter'])
    expect(r.log().find(e => e.event === 'pressed')).toMatchObject({ resolved: true })
  })
})

const NOTICE_SCREEN = ['     ◼ 主力那台換 CPX62：腳本＋排練交了（Nestor #200689）', '     … +4 tasks (1 in progress, 1 open, 2 done)', '─'.repeat(80), '❯ ', '─'.repeat(80),
  '  ⚠ Usage limit reached · limit resets Dec 3 at 11pm', '    Continuing automatically at Dec 3 at 11pm · Esc to cancel · /usage-credits', '    to continue now',
  '  Fable 5.2 · 7d 12%', '  ⏵⏵ bypass permissions on · 3 shells · esc to interrupt · ctrl+t to hide tas…'].join('\n')
describe('usage limits (Chiron #200727, 11-27 13:08Z; Joey TG chiron:2918; Action 393)', () => {
  // Claude Code 2.1.355, 2026-12-24, with the original indent and lowercase footer.
  const options = [
    '  What do you want to do?',
    '  ❯ 1. Stop and wait for limit to reset',
    '    2. Wait here, then continue automatically at Dec 29 at 6am',
    '    3. Switch to usage credits',
  ]
  const menu = (footer = '  enter to confirm · esc to cancel') => [...options, footer].join('\n')
  const permission = ['─'.repeat(80), ' Bash command', '   ls', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'].join('\n')
  const otherDialogs = [permission, fx('cc-01-start.plain'), fx('yes-no-confirm-2.txt')]
  const silent = (r: ReturnType<typeof rig>, keys: string[] = []) => {
    expect(r.keys).toEqual(keys)
    expect({ calls: r.calls(), sent: r.sent, typed: r.typed, acts: r.acts, mails: r.mails, alerts: r.alerts })
      .toEqual({ calls: 0, sent: [], typed: [], acts: [], mails: [], alerts: [] })
  }
  for (const footer of ['  enter to confirm · esc to cancel', '  Enter to confirm · Esc to cancel']) {
    test('recognizes the usage-limit menu without a verdict: ' + footer.trim(), () => {
      const lines = [...options, footer]
      expect({ isRateLimitMenu: isRateLimitMenu(lines), usageLimitScreen: usageLimitScreen(lines) })
        .toEqual({ isRateLimitMenu: true, usageLimitScreen: true })
    })
    test('Esc only, after seeing the same menu for at least 2 s: ' + footer.trim(), async () => {
      const r = rig({ screen: menu(footer), onKey: (_, p) => { p.screen = IDLE } })
      await r.advance(0); silent(r)
      await r.advance(1999); silent(r)
      await r.advance(1); silent(r, ['Escape'])
      expect(r.log().filter(e => e.event === 'pressed')).toMatchObject([{ rule: 'usage_limit_options', keys: ['Esc'], after_state: 'IDLE' }])
      expect(r.log().some(e => e.event === 'not_mine')).toBe(false)
    })
  }
  test('a usage_limit_options verdict without a matching footer cannot trigger Esc', async () => {
    expect(isRateLimitMenu(options)).toBe(false)
    expect(usageLimitScreen(options)).toBe(false)
    const r = rig({ screen: options.join('\n'), verdict: () => ({ state: 'waiting_for_human', menu: 'usage_limit_options', p: 1, by: 'jev' }) })
    await r.advance(0); await r.advance(9000); silent(r)
    expect(r.log().find(e => e.event === 'not_mine')).toMatchObject({ menu: 'usage_limit_options' })
  })
  test('unchanged menu: one Esc, no 15 s retry or repeat even after an hour', async () => {
    const r = rig({ screen: fx('lab-limit-options-menu.txt') })
    await r.advance(0); await r.advance(3000)
    silent(r, ['Escape'])
    for (const ms of [3000, 12_000, 30_000, 60_000, 3_600_000]) await r.advance(ms)
    silent(r, ['Escape'])
    expect(r.log().filter(e => e.event === 'pressed')).toHaveLength(1)
  })
  test('a different menu starts its own 2 s, but the pane keeps the 30 s gap even across an idle screen', async () => {
    const r = rig({ screen: menu(), onKey: (_, p) => { p.screen = IDLE } })
    await r.advance(0)
    r.pane.screen = fx('lab-limit-options-menu.txt')
    await r.advance(3000); silent(r)
    await r.advance(2000); silent(r, ['Escape'])
    const first = T0 + 5000
    await r.advance(0)
    r.pane.screen = menu()
    await r.advance(3000); await r.advance(first + 29_999 - r.clock()); silent(r, ['Escape'])
    await r.advance(1); silent(r, ['Escape', 'Escape'])
    expect(r.log().filter(e => e.event === 'pressed').map(e => Date.parse(e.pressed_at))).toEqual([first, first + 30_000])
  })
  test('a person at the terminal aborts the press, the same menu gets Esc after 120 s of inactivity', async () => {
    const r = rig({ screen: menu() })
    r.tmux.clientActivity = async () => T0
    await r.advance(0); await r.advance(3000); await r.advance(116_999); silent(r)
    expect(r.log().find(e => e.event === 'aborted')).toMatchObject({ why: 'a person started typing before pressing' })
    await r.advance(1); silent(r, ['Escape'])
  })
  test('abort if a notice, another dialog or a draft replaces the menu before the final look', async () => {
    for (const screen of [NOTICE_SCREEN, ...otherDialogs, TYPED]) {
      const r = rig({ screen: menu() })
      r.tmux.clientActivity = async () => { r.pane.screen = screen; return null }
      await r.advance(0); await r.advance(3000); silent(r)
      expect(r.log().find(e => e.event === 'aborted')).toMatchObject({ rule: 'usage_limit_options', why: 'screen changed before pressing' })
    }
  })
  test('abort on a change above the last 12 rows that only the record hash sees', async () => {
    const r = rig({ screen: fx('lab-limit-options-menu.txt') })
    r.tmux.clientActivity = async () => { r.pane.screen = r.pane.screen.replace(/^.+/, 'Changed above tail'); return null }
    await r.advance(0); await r.advance(3000); silent(r)
    expect(r.log().find(e => e.event === 'aborted')).toMatchObject({ why: 'screen changed before pressing' })
  })
  test('Jev names the menu while walled and the lanes owner hook is present: still just Esc', async () => {
    const r = rig({ owner: true, screen: fx('lab-limit-options-menu.txt'), verdict: () => ({ state: 'waiting_for_human', menu: 'usage_limit_options', p: 1, by: 'jev' }),
      prog: { state: 'idle', detail: { queued_joey: 0, walled: { until: '2026-12-01T06:00:00Z', kind: 'weekly' } }, last_activity_at: null } })
    await r.advance(0); await r.advance(9000); silent(r, ['Escape'])
  })
  test('a reply or tool output quotes the entire menu above a live input box', async () => {
    for (const source of ['● Example', '  ⎿  Tool output']) {
      const screen = [source, menu(), '─'.repeat(80), '❯ ', '─'.repeat(80), '  ? for shortcuts'].join('\n')
      // Even a mistaken verdict on the tool output must leave the input box alone.
      const r = rig({ screen, verdict: () => source.startsWith('●') ? null : { state: 'waiting_for_human', menu: 'usage_limit_options', p: 1, by: 'jev' } })
      await r.advance(0); await r.advance(9000); silent(r)
    }
  })
  test('permission, trust folder and model switch dialogs get no early Esc (switch_confirm keeps its own 8 s rule)', async () => {
    for (const screen of otherDialogs) {
      const r = rig({ screen })
      await r.advance(0); await r.advance(3000); await r.advance(4999); silent(r)
    }
  })
  test('a roamer and an own pane with no record stay hands-off even with matching text', async () => {
    for (const o of [{ roamer: true }, { noRecord: true }]) {
      const r = rig({ ...o, screen: menu() })
      await r.advance(0); await r.advance(3000); await r.advance(60_000); silent(r)
      expect(r.log().filter(e => e.event === 'not_mine')).toMatchObject([{ why: 'usage_limit', menu: null }])
    }
  })
  test('the record becomes available on an unchanged pane: wait for two matching looks', async () => {
    const opts = { noRecord: true, screen: menu() }
    const r = rig(opts)
    await r.advance(0); await r.advance(3000); silent(r)
    opts.noRecord = false
    await r.advance(3000); silent(r)
    await r.advance(2000); silent(r, ['Escape'])
  })
  test('dry_keys simulates the press', async () => {
    const dry = rig({ screen: menu(), config: { dry_keys: true } })
    await dry.advance(0); await dry.advance(3000); silent(dry)
    expect(dry.log().find(e => e.event === 'pressed')).toMatchObject({ keys: ['Esc'], dry_keys: true })
  })
  test('the disabled officer never attempts a press', async () => {
    const off = rig({ screen: menu(), config: { enabled: [] } })
    await off.advance(0); await off.advance(9000); silent(off)
    expect(off.looks()).toBe(0)
  })
  test('the line left under the prompt (sandwich-master 13:00:34Z), even if a judge calls it a menu: not the officer\'s', async () => {
    const r = rig({ screen: NOTICE_SCREEN, verdict: () => ({ state: 'waiting_for_human', menu: 'other', p: 0.9, by: 'jev' }) })
    await r.advance(0); await r.advance(9000); await r.advance(60_000)
    expect(r.calls()).toBe(0); expect(r.keys).toEqual([]); expect(r.sent).toEqual([]); expect(r.acts).toEqual([])
    // the record does not take the judge's menu there (screen-status: usage_notice), so the officer sees no menu at all
    expect(r.log().filter(e => e.event === 'seen_other' || e.event === 'stalled')).toEqual([])
  })
  test('a re-arm on a usage-limit screen puts nothing to Joey', async () => {
    const r = rig({ screen: fx('lab-limit-options-menu.txt') })
    await r.advance(0)
    expect(await r.off.rearm('claude-x')).toEqual({ result: 'not_mine', options: [] })
    expect(r.sent).toEqual([]); expect(r.acts).toEqual([]); expect(r.keys).toEqual([])
  })
})

describe('program rule: switch_confirm (Chiron\'s rulings 4)', () => {
  test('a /model confirm still up after the stall (no program is taking it): Esc, model unchanged; recorded as the officer\'s press', async () => {
    const r = rig({ screen: fx('yes-no-confirm-2.txt'), onKey: (k, p) => { if (k === 'Escape') p.screen = IDLE } })
    await r.advance(0); await r.advance(4000)
    expect(r.keys).toEqual([])                                                          // the switch command presses Yes within a second or two: not the officer's yet
    await r.advance(5000)
    expect(r.calls()).toBe(0); expect(r.keys).toEqual(['Escape']); expect(r.sent).toEqual([])
    expect(r.log().find(e => e.event === 'pressed')).toMatchObject({ rule: 'switch_confirm', keys: ['Esc'] })
    expect(r.acts).toEqual(['pressed:switch_confirm:1:duty-officer'])
  })
})

describe('program rule: the refusal-fallback picker (Chiron\'s rulings 3; modal-guard\'s numbers)', () => {
  const refusal = (o: { modalGuard?: boolean; config?: Record<string, unknown> } = {}) => rig({ screen: fx('refusal-fallback-2.txt'), config: o.config, modalGuard: o.modalGuard,
    onKey: (k, p) => { if (k === 'Escape') p.screen = IDLE } })
  test('Esc only after 120 s from first seen; then its notice typed into the input box and sent; never Switch, never Edit and retry; no model', async () => {
    const r = refusal({ config: { refusal_fallback: 'officer' } })
    await r.advance(0)
    await r.advance(60_000); expect(r.keys).toEqual([])
    await r.advance(59_000); expect(r.keys).toEqual([])
    await r.advance(3000)
    expect(r.keys).toEqual(['Escape', 'Enter'])                                         // Esc; the notice is typed, then Enter
    expect(r.typed).toEqual([REFUSAL_NOTICE])
    expect(r.calls()).toBe(0); expect(r.sent).toEqual([])
    expect(r.acts).toEqual(['pressed:refusal_fallback:1:duty-officer'])
    expect(r.log().map(e => e.event)).toContain('refusal_notice')
  })
  test('one Esc per 5 min on the pane; the 3rd picker within 30 min: no Esc, no notice, the alert (session.flagged); gone, the count starts anew', async () => {
    const r = refusal({ config: { refusal_fallback: 'officer' } })
    const back = async () => { r.pane.screen = fx('refusal-fallback-2.txt'); await r.advance(1000) }
    await r.advance(0); await r.advance(121_000)
    expect(r.keys.filter(k => k === 'Escape').length).toBe(1)
    await r.advance(3000); await back()                                                // the picker again 2 min later
    await r.advance(121_000)
    expect(r.keys.filter(k => k === 'Escape').length).toBe(1)                          // within 5 min of the last Esc
    await r.advance(REFUSAL.debounceMs)
    expect(r.keys.filter(k => k === 'Escape').length).toBe(2)
    await r.advance(3000); await back(); await r.advance(REFUSAL.debounceMs + 1000)
    expect(r.keys.filter(k => k === 'Escape').length).toBe(2)                          // the 3rd in 30 min: no Esc
    expect(r.typed.length).toBe(2)
    expect(r.alerts).toEqual([expect.objectContaining({ chart: 'session.flagged', severity: 'critical', node: 'agent:x', value: '3 refusal pickers in 30 min' })])
    await r.advance(REFUSAL.debounceMs)
    expect(r.keys.filter(k => k === 'Escape').length).toBe(2)                          // hands off until the picker is gone
    r.pane.screen = IDLE; await r.advance(3000)
    expect(r.log().map(e => e.event)).toContain('refusal_reset')
  })
  test('the notice is never typed into a menu or over typed text', async () => {
    const r = rig({ screen: fx('refusal-fallback-3.txt'), config: { refusal_fallback: 'officer' }, onKey: (k, p) => { if (k === 'Escape') p.screen = TYPED } })
    await r.advance(0); await r.advance(121_000)
    expect(r.keys).toEqual(['Escape']); expect(r.typed).toEqual([])
    expect(r.log().find(e => e.event === 'refusal_notice_skipped')).toBeTruthy()
  })
  test('while modal-guard is installed on this machine it keeps the picker (one of them, never both); nothing pressed, no model', async () => {
    const r = refusal({ modalGuard: true })
    await r.advance(0); await r.advance(200_000)
    expect(r.keys).toEqual([]); expect(r.calls()).toBe(0); expect(r.sent).toEqual([])
    expect(r.log().filter(e => e.event === 'left_to_modal_guard').length).toBe(1)
  })
  test('layout 1 (Switch automatically / Stay on): the same rule', async () => {
    const r = rig({ screen: fx('refusal-fallback-1.txt'), config: { refusal_fallback: 'officer' }, onKey: (k, p) => { if (k === 'Escape') p.screen = IDLE } })
    await r.advance(0); await r.advance(121_000)
    expect(r.keys).toEqual(['Escape', 'Enter']); expect(r.typed).toEqual([REFUSAL_NOTICE])
  })
})
