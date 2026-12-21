// fleet-launch.ts (phase 1): the launch today's four launchers build, from one manifest. The fixtures have the shapes of the real manifests
// (2026-12-03): a Mac mini supervisor agent, Sonn's channel bot, a txmonster agent with its copied (stale) manifest, the MBP, chiron on a plugin
// copy, and a manifest with model_override. Every machine here is a temp home; nothing reads or writes the real ~/.claude or /tmp keeper files.
import { test, expect, describe, afterAll } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn, spawnSync } from 'child_process'
import {
  MARKETPLACE_PLUGIN, PIN_NEXT_START, SELF, argvGroups, buildLaunch, chooseSession, compareAll, compareArgv, compareEnv, discoverManifests, ensurePinFile, findClaude, formatCompare, liveManagedEnv, pinFile, prepareWorkspacePin,
  parseClaudeCommand, parseLstart, processStartEpoch, readMachineDefaults, shellLine, shellWords, staleCheck, startAgent, tmuxBinary, trustAction, trustWatch,
  type LaunchPlan,
} from './fleet-launch.ts'

const REPO_LANES = join(import.meta.dir, 'lanes-launch.ts')
const saved = { LANES_DIR: process.env.LANES_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CLAUDE_LAUNCH_DEFAULTS: process.env.CLAUDE_LAUNCH_DEFAULTS }
delete process.env.LANES_DIR; delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CLAUDE_LAUNCH_DEFAULTS
afterAll(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v })

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333', D = '44444444-4444-4444-8444-444444444444'
const TG = 'plugin:telegram-http@crab-labs-plugins', DC = 'plugin:discord-http@crab-labs-plugins', IN = 'plugin:agent-inbox@crab-labs-plugins'
const OTEL = (p: number) => `CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:${p}/v1/logs`
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)))

/** a machine: a home with the marketplace checkout's lanes-launch.ts and, when given, a launch-defaults.conf */
function machine(conf?: string) {
  const home = tmp('fl-home-')
  const market = join(home, MARKETPLACE_PLUGIN)
  mkdirSync(market, { recursive: true }); copyFileSync(REPO_LANES, join(market, 'lanes-launch.ts')); copyFileSync(SELF, join(market, 'fleet-launch.ts'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  if (conf !== undefined) writeFileSync(join(home, '.claude', 'launch-defaults.conf'), conf)
  return { home, market }
}
type AgentOpts = { lanes?: boolean; main?: string; transcripts?: string[]; lanesAgent?: string; dir?: string }
/** an agent workspace under <home>/cc-workspaces with its manifest; .lanes/enabled, main-expected, transcripts, a last main-settings.json when asked */
function agent(home: string, name: string, manifest: (ws: string) => object, o: AgentOpts = {}) {
  const ws = o.dir ?? join(home, 'cc-workspaces', name)
  mkdirSync(join(ws, '.lanes', 'run'), { recursive: true })
  if (o.lanes) writeFileSync(join(ws, '.lanes', 'enabled'), '')
  if (o.main) writeFileSync(join(ws, '.lanes', 'main-expected'), o.main + '\n')
  if (o.lanesAgent) writeFileSync(join(ws, '.lanes', 'main-settings.json'), JSON.stringify({ env: { LANES_AGENT: o.lanesAgent }, hooks: {} }))
  const proj = join(home, '.claude', 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(proj, { recursive: true })
  for (const t of o.transcripts ?? []) writeFileSync(join(proj, `${t}.jsonl`), '{}\n')
  const mf = join(ws, '.cc-agent.json')
  writeFileSync(mf, JSON.stringify(manifest(ws), null, 2))
  return { ws, mf, proj }
}
const envOf = (p: LaunchPlan) => Object.fromEntries(p.env)
const mainArgs = (ws: string) => ['--settings', join(ws, '.lanes', 'main-settings.json')]

test('pin initialization publishes {} privately, tightens the directory and leaves an existing file untouched', () => {
  const { home } = machine()
  const dir = join(home, '.claude', 'fleet-pins'), path = pinFile('claude-a', home)
  mkdirSync(dir); chmodSync(dir, 0o755)
  ensurePinFile(path)
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readFileSync(path, 'utf8')).toBe('{}')
  writeFileSync(path, '{"opaque":"executor fixture"}')
  chmodSync(path, 0o000)
  const before = statSync(path)
  ensurePinFile(path)
  expect(statSync(path)).toMatchObject({ mode: before.mode, mtimeMs: before.mtimeMs, ino: before.ino })
  chmodSync(path, 0o600)
  expect(readFileSync(path, 'utf8')).toBe('{"opaque":"executor fixture"}')
  expect(readdirSync(dir)).toEqual(['claude-a.json'])
  expect(() => pinFile('../another-agent', home)).toThrow()
})

test('concurrent wrapper starts prepare one pin for the explicit manifest, even when its workspace lives elsewhere', async () => {
  const { home } = machine()
  const { mf } = agent(home, 'manifest-dir', () => ({ workspace_dir: tmp('elsewhere-') }))
  const pin = join(home, '.claude', 'fleet-pins', 'manifest-dir.json')
  const commands = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, SELF, 'pin-path', '--manifest', mf], {
    env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe',
  }))
  for (const p of commands) {
    expect(await p.exited).toBe(0)
    expect((await new Response(p.stdout).text()).trim()).toBe(pin)
  }
  expect(readFileSync(pin, 'utf8')).toBe('{}')
  expect(readdirSync(join(home, '.claude', 'fleet-pins'))).toEqual(['manifest-dir.json'])
})

test('the channel wrapper merges expanded settings once and keeps the original when following the fleet', async () => {
  const { home } = machine(), { mf, ws } = agent(home, 'wrapper', () => ({}))
  const pin = pinFile('wrapper', home), base = join(ws, '.lanes', 'main-settings.json')
  writeFileSync(base, JSON.stringify({ env: { KEEP: 'original' }, hooks: {} }))
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, SELF, 'wrapper-command', '--manifest', mf, '--', '/bin/claude', ...args],
      { cwd: ws, env: { PATH: process.env.PATH, HOME: home }, stdout: 'pipe', stderr: 'pipe' })
    const line = await new Response(p.stdout).text()
    expect(await p.exited).toBe(0)
    return shellWords(line)
  }
  const original = ['/bin/claude', '--continue']
  expect(await run('--continue')).toEqual(['env', ...original])
  expect(await run('--settings', base, '--continue')).toEqual(['env', '/bin/claude', '--settings', base, '--continue'])
  expect(await run('--settings=' + base, '--continue')).toEqual(['env', '/bin/claude', '--settings=' + base, '--continue'])
  writeFileSync(pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'wrapper-fixture' } }))
  const dest = join(home, '.claude', 'fleet-pins', 'wrapper.main.json')
  expect(await run('--settings', base, '--continue', '--settings=' + pin)).toEqual(['env', '/bin/claude', '--settings', dest, '--continue'])
  expect(await run('--settings', dest, '--continue')).toEqual(['env', '/bin/claude', '--settings', dest, '--continue'])
  expect(JSON.parse(readFileSync(dest, 'utf8'))).toEqual({ hooks: {}, env: { KEEP: 'original', CLAUDE_CODE_OAUTH_TOKEN: 'wrapper-fixture' } })
})

test('workspace lookup uses manifest names, including variants and the directory fallback; missing or ambiguous owners never borrow a pin', () => {
  const { home } = machine(), ws = tmp('shared-')
  const logs: string[] = []
  const lookup = (hint?: string) => prepareWorkspacePin(ws, hint, home, m => logs.push(m))
  expect(lookup('alias')).toBeUndefined()
  expect(lookup('alias')).toBeUndefined()
  expect(logs).toHaveLength(1)
  expect(existsSync(join(home, '.claude', 'fleet-pins'))).toBe(false)
  writeFileSync(join(ws, '.cc-agent-primary.json'), '{}')
  expect(lookup('alias')).toBe(pinFile(ws.split('/').pop()!, home))
  writeFileSync(join(ws, '.cc-agent-alt.json'), JSON.stringify({ name: 'claude-b' }))
  expect(lookup('b')).toBe(pinFile('claude-b', home))
  expect(lookup('unknown')).toBeUndefined()
  writeFileSync(join(ws, '.cc-agent-other.json'), JSON.stringify({ name: 'channel-bot', launch: { lanes_agent: 'sonn' } }))
  expect(lookup('sonn')).toBe(pinFile('channel-bot', home))
  writeFileSync(join(ws, '.cc-agent-broken.json'), '{')
  expect(lookup('unknown')).toBeUndefined()
  expect(lookup('b')).toBe(pinFile('claude-b', home))
})

test('compare reports a missing pin separately, preserving real settings, binary and model differences', () => {
  const a = ['claude', '--settings', '/h/.claude/fleet-pins/a.json', '--model', 'm']
  expect(compareArgv(a, ['claude', '--model', 'm']).verdict).toBe(PIN_NEXT_START)
  for (const live of [['claude', '--model', 'x'], ['other', '--model', 'm'], ['claude', '--settings', '/h/.claude/fleet-pins/b.json', '--model', 'm']]) {
    expect(compareArgv(a, live).verdict).toBe('differs')
  }
  expect(formatCompare([{ name: 'a', status: PIN_NEXT_START, notes: [], pid: 1 }])).toContain('pin at next start 1')
})

test('a keeper can supply the same pin; a conflicting setting leaves its resume request and running pane intact', async () => {
  const { home } = machine()
  const next = join(home, 'next-args'), pin = pinFile('owner', home)
  const { mf } = agent(home, 'owner', () => ({
    tmux_session: 'pane', claude_command: `claude --settings=${pin}`,
    launch: { lanes: false, extra_args: ['--settings', pin], next_args_file: next },
  }))
  ensurePinFile(pin)
  writeFileSync(pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-owner' } }))
  writeFileSync(next, `--settings ${pin} --resume ${A}`)
  const plan = await buildLaunch(mf, { home, dry: true })
  expect(plan.argv.filter(w => w === '--settings')).toHaveLength(1)
  expect(plan.argv.slice(-4)).toEqual(['--settings', pin.replace(/\.json$/, '.main.json'), '--resume', A])
  const tm = fakeTmux()
  writeFileSync(next, `--resume ${A} --settings custom.json`)
  process.env.FAKE_TMUX_HAS = '1'
  try {
    await expect(startAgent(mf, { home, tmux: tm.bin, replace: true })).rejects.toThrow('conflicts with the manifest account pin')
    expect(tm.calls().map(c => c[0])).toEqual(['has-session', 'list-panes'])
    expect(readFileSync(next, 'utf8')).toBe(`--resume ${A} --settings custom.json`)
  } finally { delete process.env.FAKE_TMUX_HAS }
})
const count = (xs: string[], x: string) => xs.filter(y => y === x).length
/** every file under a directory: name → content + mtime */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); const s = statSync(p); if (s.isDirectory()) walk(p); else out[p] = `${s.mtimeMs}:${readFileSync(p, 'utf8')}` } }
  walk(dir)
  return out
}

/** a fake tmux: logs each call as JSON; has-session from FAKE_TMUX_HAS, list-panes prints FAKE_TMUX_PANE_CMD (-a: FAKE_TMUX_PANES), capture-pane prints FAKE_TMUX_CAPTURE's file */
function fakeTmux() {
  const d = tmp('fl-tmux-'), bin = join(d, 'tmux'), log = join(d, 'calls.jsonl')
  writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n')
if (a[0] === 'has-session') process.exit(process.env.FAKE_TMUX_HAS === '1' ? 0 : 1)
if (a[0] === 'list-panes') process.stdout.write(a[1] === '-a' ? (process.env.FAKE_TMUX_PANES || '') : (process.env.FAKE_TMUX_PANE_CMD || 'zsh') + '\\n')
if (a[0] === 'capture-pane') { try { process.stdout.write(fs.readFileSync(process.env.FAKE_TMUX_CAPTURE, 'utf8')) } catch {} }
`)
  chmodSync(bin, 0o755)
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]) : []) }
}

// the Mac mini supervisor's manifest shape (athena, 2026-12-03): env prefix, `$(bun …/lanes-launch.ts …)` before --dangerously-skip-permissions, `$(fleet)`
const supervisorManifest = (home: string, name: string, tg: number, inbox: number) => (ws: string) => ({
  name: `claude-${name}`, enabled: true, tmux_session: `claude-${name}`, workspace_dir: ws,
  claude_command: `AGENT_INBOX_PORT=${inbox} ${OTEL(tg)} claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode $(${home}/.bun/bin/bun ${home}/${MARKETPLACE_PLUGIN}/lanes-launch.ts --workspace ${ws} --agent ${name}) --dangerously-skip-permissions $(fleet)`,
  channels: { telegram: { http_port: tg, state_dir: `${ws}/.telegram-state` } },
  check_interval_secs: 30, max_failures: 3, startup_wait_secs: 25, cooldown_after_max_failures_secs: 3600, model: 'claude-opus-5-5',
})

describe('command: the launch built from today\'s manifests', () => {
  test('Mac mini supervisor agent: same flags as the live TUI, one --model, lanes args, env from the manifest; AGENT_INBOX_HTTP_PORT is not exported', async () => {
    const { home } = machine('# Mac mini: no machine-wide additions yet\n')
    const { ws, mf, proj } = agent(home, 'claude-athena', supervisorManifest(home, 'athena', 17643, 17664), { lanes: true, main: A, transcripts: [A] })
    const p = await buildLaunch(mf, { home, env: {} })
    expect(p.argv).toEqual(['claude', '--channels', TG, '--channels', IN, '--disallowedTools', 'AskUserQuestion', 'ExitPlanMode', '--dangerously-skip-permissions',
      '--model', 'claude-opus-5-5', ...mainArgs(ws), '--resume', A])
    expect(p.env.map(([k]) => k)).toEqual(['TELEGRAM_HTTP_PORT', 'AGENT_INBOX_PORT', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'])
    expect(envOf(p)).toMatchObject({ TELEGRAM_HTTP_PORT: '17643', AGENT_INBOX_PORT: '17664', DISABLE_AUTOUPDATER: '1', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:17643/v1/logs' })
    expect(envOf(p).AGENT_INBOX_HTTP_PORT).toBeUndefined()
    expect(p.session).toMatchObject({ source: 'lanes', session_id: A, resume: true, fallback: false })
    expect(p.plugin_dir_source).toBe('the lanes-launch path in claude_command')
    // lanes-launch ran for real (command without --dry): its two files, with the agent's name for the hooks
    expect(JSON.parse(readFileSync(join(ws, '.lanes', 'main-settings.json'), 'utf8')).env).toEqual({ LANES_AGENT: 'athena' })
    expect(readFileSync(join(ws, '.lanes', 'main-expected'), 'utf8').trim()).toBe(A)
    expect(existsSync(proj)).toBe(true)
    // the live supervisor argv puts the lanes args before --dangerously-skip-permissions and --model last: same options, another order
    const live = `claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode --settings ${ws}/.lanes/main-settings.json --resume ${A} --dangerously-skip-permissions --model claude-opus-5-5`.split(' ')
    expect(['same', 'same (order)']).toContain(compareArgv(p.argv, live, p.accountSettings).verdict)
  })

  test('supervisor manifest without .lanes/enabled: lanes-launch still runs (it is in claude_command; the supervisor never gated it)', async () => {
    const { home } = machine()
    const { mf } = agent(home, 'claude-lynceus', supervisorManifest(home, 'lynceus', 17719, 17720), { main: A, transcripts: [A] })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.session.lanes).toMatchObject({ on: true, agent: 'lynceus' })
    expect(p.session.lanes.why_on).toContain('claude_command runs lanes-launch')
    expect(p.session.args.slice(-2)).toEqual(['--resume', A])
  })

  test("Sonn's channel bot: claude_command's own --model is replaced (one --model), three channels and ports, lanes agent from the last main-settings.json", async () => {
    const { home } = machine('')
    const keep = tmp('fl-keep-')
    const { ws, mf } = agent(home, 'workspace-telegram', ws => ({
      name: 'channel-bot', enabled: false, managed_by: 'channel-bot-wrapper', tmux_session: 'Agent-Son-Claude-Telegram-Channel', workspace_dir: ws,
      claude_command: `claude --channels ${TG} --channels ${DC} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode --model claude-opus-5-5 --dangerously-skip-permissions $(fleet)`,
      channels: { telegram: { http_port: 17631 }, discord: { http_port: 17641 }, agent_inbox: { http_port: 17654 } },
      model: 'claude-opus-5-5', model_override: 'claude-fable-5-2',
      launch: { next_args_file: join(keep, 'channel-bot-next-args'), fresh_marker: join(keep, 'channel-bot-fresh') },
    }), { lanes: true, main: A, transcripts: [A, B], lanesAgent: 'sonn', dir: join(home, '.claude', 'workspace-telegram') })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(count(p.argv, '--model')).toBe(1)
    expect(p.argv).toEqual(['claude', '--channels', TG, '--channels', DC, '--channels', IN, '--disallowedTools', 'AskUserQuestion', 'ExitPlanMode',
      '--dangerously-skip-permissions', '--model', 'claude-fable-5-2', ...mainArgs(ws), '--resume', A])
    expect(p.model_source).toBe('manifest model_override')
    expect(envOf(p)).toMatchObject({ TELEGRAM_HTTP_PORT: '17631', DISCORD_HTTP_PORT: '17641', AGENT_INBOX_PORT: '17654', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:17631/v1/logs' })
    expect(p.session.lanes.agent).toBe('sonn')
    // the next-args file: `--resume <id>` is the session (lanes-launch --session); command never takes the keeper's file, start does
    writeFileSync(join(keep, 'channel-bot-next-args'), `--resume ${B}\n`)
    const q = await buildLaunch(mf, { home, env: {} })
    expect(q.session.args.slice(-2)).toEqual(['--resume', B])
    expect(q.session.next_args).toMatchObject({ consumed: false, text: `--resume ${B}` })
    expect(existsSync(join(keep, 'channel-bot-next-args'))).toBe(true)
    expect(readFileSync(join(ws, '.lanes', 'main-expected'), 'utf8').trim()).toBe(B)     // lanes-launch's own write (kept)
  })

  test("a channel bot manifest without launch fields keeps the wrapper's file names; another agent gets /tmp/<name>-next-args", async () => {
    const { home } = machine()
    const cb = agent(home, 'cb', ws => ({ name: 'channel-bot', managed_by: 'channel-bot-wrapper', tmux_session: 'cb', workspace_dir: ws, channels: { telegram: { http_port: 17631 } } }))
    const p = await buildLaunch(cb.mf, { home, env: {}, dry: true })
    expect(p.files).toMatchObject({ next_args: '/tmp/channel-bot-next-args', fresh_marker: '/tmp/channel-bot-fresh', state: join(cb.ws, '.fleet-launch', 'state.json') })
    const tx = agent(home, 'claude-builder', ws => ({ name: 'claude-builder', tmux_session: 'claude-builder', workspace_dir: ws, channels: { telegram: { http_port: 17634 } } }))
    expect((await buildLaunch(tx.mf, { home, env: {}, dry: true })).files).toMatchObject({ next_args: '/tmp/builder-next-args' })
    expect((await buildLaunch(tx.mf, { home, env: {}, dry: true })).files.fresh_marker).toBeUndefined()
  })

  test('txmonster agent with its copied manifest (/Users/btai paths, enabled:false): workspace and lanes-launch from this machine; the argv is the wrapper\'s token for token', async () => {
    const { home } = machine()   // txmonster has no launch-defaults.conf
    const gone = '/nonexistent-fleet-launch-test'
    const { ws, mf } = agent(home, 'claude-calliope', () => ({
      name: 'claude-calliope', enabled: false, tmux_session: 'claude-calliope', workspace_dir: `${gone}/cc-workspaces/claude-calliope`,
      claude_command: `AGENT_INBOX_PORT=17670 ${OTEL(17649)} claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode $(${gone}/.bun/bin/bun ${gone}/${MARKETPLACE_PLUGIN}/lanes-launch.ts --workspace ${gone}/cc-workspaces/claude-calliope --agent calliope) --dangerously-skip-permissions $(fleet)`,
      channels: { telegram: { http_port: 17649, state_dir: `${gone}/cc-workspaces/claude-calliope/.telegram-state` } },   // no agent_inbox (as on txmonster)
      model: 'claude-opus-5-5',
    }), { lanes: true, main: C, transcripts: [C] })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.workspace).toBe(ws)
    expect(p.plugin_dir).toBe(join(home, MARKETPLACE_PLUGIN))
    expect(p.session.lanes.agent).toBe('calliope')
    expect(envOf(p)).toMatchObject({ TELEGRAM_HTTP_PORT: '17649', AGENT_INBOX_PORT: '17670' })
    expect(p.notes.join('\n')).toMatch(/workspace_dir .* is not on this machine/)
    expect(p.notes.join('\n')).toMatch(/lanes-launch .* is not on this machine/)
    expect(p.notes.join('\n')).toMatch(/agent_inbox port 17670 from claude_command/)
    // txmonster wrapper L56: … --dangerously-skip-permissions --model $MODEL $CONT $NEXT
    const live = `claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode --dangerously-skip-permissions --model claude-opus-5-5 --settings ${ws}/.lanes/main-settings.json --resume ${C}`.split(' ')
    expect(['same', 'same (order)']).toContain(compareArgv(p.argv, live, p.accountSettings).verdict)
  })

  test('a manifest with structured fields only (the corrected txmonster shape, no claude_command): channels from .channels, the defaults for the rest', async () => {
    const { home } = machine()
    const { ws, mf } = agent(home, 'claude-monster-steropes', ws => ({
      name: 'claude-monster-steropes', tmux_session: 'claude-monster-steropes', workspace_dir: ws, managed_by: 'systemd:claude-monster-steropes.service',
      channels: { telegram: { http_port: 17697 }, agent_inbox: { http_port: 17698 } }, model: 'claude-opus-5-5',
    }), { lanes: true, main: D, transcripts: [D] })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.argv).toEqual(['claude', '--channels', TG, '--channels', IN, '--disallowedTools', 'AskUserQuestion', 'ExitPlanMode', '--dangerously-skip-permissions',
      '--model', 'claude-opus-5-5', ...mainArgs(ws), '--resume', D])
    expect(p.session.lanes.agent).toBe('monster-steropes')
    expect(p.notes).toEqual([])
  })

  test('MBP: its absolute claude, `$(…/fleet)` → the conf adds agent-inbox, telemetry added; no AGENT_INBOX_PORT (it lives in settings.json there)', async () => {
    const { home } = machine('# machine-level claude launch ARGS\n# lines: channel plugin:x@y | arg --flag value\nchannel plugin:agent-inbox@crab-labs-plugins\n')
    const { ws, mf } = agent(home, 'crab_labs', ws => ({
      name: 'daddy-claude', enabled: true, tmux_session: 'daddy-claude', workspace_dir: ws,
      claude_command: `/Users/JL/.local/bin/claude --channels ${TG} --channels ${DC} --disallowedTools AskUserQuestion ExitPlanMode --dangerously-skip-permissions $(/Users/JL/.local/bin/fleet)`,
      channels: { telegram: { http_port: 17631 }, discord: { http_port: 17641 } }, model: 'claude-opus-5-5',
    }), { lanes: true, main: A, transcripts: [A], lanesAgent: 'mbp', dir: join(home, 'Development', 'crab_labs') })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.argv).toEqual(['/Users/JL/.local/bin/claude', '--channels', TG, '--channels', DC, '--channels', IN, '--disallowedTools', 'AskUserQuestion', 'ExitPlanMode',
      '--dangerously-skip-permissions', '--model', 'claude-opus-5-5', ...mainArgs(ws), '--resume', A])
    expect(Object.keys(envOf(p))).toEqual(['TELEGRAM_HTTP_PORT', 'DISCORD_HTTP_PORT', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'])
    expect(p.session.lanes.agent).toBe('mbp')
    const live = `/Users/JL/.local/bin/claude --channels ${TG} --channels ${DC} --disallowedTools AskUserQuestion ExitPlanMode --dangerously-skip-permissions --channels ${IN} --model claude-opus-5-5 --settings ${ws}/.lanes/main-settings.json --resume ${A}`.split(' ')
    expect(['same', 'same (order)']).toContain(compareArgv(p.argv, live, p.accountSettings).verdict)
  })

  test('chiron on a plugin copy: lanes-launch is the copy\'s (through its `current` symlink, as `bun <path>` resolves it); launch.plugin_dir wins over claude_command', async () => {
    const { home } = machine()
    const copy = join(home, 'plugin-copies', 'v2rel', 'db9a39f', 'plugins', 'telegram-http')
    mkdirSync(copy, { recursive: true }); copyFileSync(REPO_LANES, join(copy, 'lanes-launch.ts')); copyFileSync(SELF, join(copy, 'fleet-launch.ts'))
    symlinkSync(join(home, 'plugin-copies', 'v2rel', 'db9a39f'), join(home, 'plugin-copies', 'v2rel', 'current'))
    const viaCurrent = join(home, 'plugin-copies', 'v2rel', 'current', 'plugins', 'telegram-http')
    const { ws, mf } = agent(home, 'claude-chiron', ws => ({
      ...supervisorManifest(home, 'chiron', 17679, 17680)(ws),
      claude_command: `AGENT_INBOX_PORT=17680 ${OTEL(17679)} claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode $(${home}/.bun/bin/bun ${viaCurrent}/lanes-launch.ts --workspace ${ws} --agent chiron) --dangerously-skip-permissions $(fleet)`,
      model: 'claude-fable-5-2', model_override: 'claude-opus-5-5',
    }), { lanes: true, main: A, transcripts: [A], lanesAgent: 'chiron' })
    const dry = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(dry.plugin_dir).toBe(viaCurrent)
    expect(dry.session.lanes.settings_would_change).toBe(true)   // the last main-settings.json has no hooks of the copy yet
    const p = await buildLaunch(mf, { home, env: {} })
    const hook = JSON.parse(readFileSync(join(ws, '.lanes', 'main-settings.json'), 'utf8')).hooks.Stop[0].hooks[0].command as string
    expect(hook).toContain(join(copy, 'lanes-hooks', 'main-hook.py'))
    expect(p.argv.slice(-4)).toEqual([...mainArgs(ws), '--resume', A])
    expect((await buildLaunch(mf, { home, env: {}, dry: true })).session.lanes.settings_would_change).toBe(false)
    // a structured plugin_dir beats the path in claude_command
    const m = JSON.parse(readFileSync(mf, 'utf8')); m.launch = { plugin_dir: join(home, MARKETPLACE_PLUGIN) }; writeFileSync(mf, JSON.stringify(m))
    const q = await buildLaunch(mf, { home, env: {}, dry: true })
    expect([q.plugin_dir, q.plugin_dir_source]).toEqual([join(home, MARKETPLACE_PLUGIN), 'manifest launch.plugin_dir'])
  })

  test('model: model_override → model → claude_command --model → the conf --model; exactly one --model; a bad value is skipped with a note; re-read at every call', async () => {
    const { home } = machine('arg --model claude-haiku-5-5\n')
    const base = (ws: string) => ({ name: 'claude-pheme', tmux_session: 'claude-pheme', workspace_dir: ws, channels: { telegram: { http_port: 17648 } },
      claude_command: `claude --channels ${TG} --model claude-sonnet-4-5 --dangerously-skip-permissions $(fleet)` })
    const { mf } = agent(home, 'claude-pheme', ws => ({ ...base(ws), model: 'claude-opus-5-5', model_override: 'claude-sonnet-5-5' }))
    const model = async () => { const p = await buildLaunch(mf, { home, env: {}, dry: true }); expect(count(p.argv, '--model')).toBe(1); return [p.argv[p.argv.indexOf('--model') + 1], p.model_source, p.notes] as const }
    expect((await model()).slice(0, 2)).toEqual(['claude-sonnet-5-5', 'manifest model_override'])
    const edit = (f: (m: Record<string, unknown>) => void) => { const m = JSON.parse(readFileSync(mf, 'utf8')); f(m); writeFileSync(mf, JSON.stringify(m)) }
    edit(m => { m.model_override = 'opus; touch /tmp/x' })
    const [v, src, notes] = await model()
    expect([v, src]).toEqual(['claude-opus-5-5', 'manifest model'])
    expect(notes.join('\n')).toContain('is not a model id')
    edit(m => { delete m.model_override; delete m.model })
    expect((await model()).slice(0, 2)).toEqual(['claude-sonnet-4-5', 'claude_command --model'])
    edit(m => { m.claude_command = `claude --channels ${TG} --dangerously-skip-permissions $(fleet)` })
    expect((await model()).slice(0, 2)).toEqual(['claude-haiku-5-5', 'launch-defaults.conf --model'])
    edit(m => { m.model_override = 'claude-opus-5-5[1m]' })
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.model).toBe('claude-opus-5-5[1m]')
    expect(shellLine(p)).toContain("--model 'claude-opus-5-5[1m]'")
  })

  test('--dry writes nothing: no main-settings.json, main-expected untouched, the lanes fresh marker stays; the generated hook plugin and pin are prepared on a non-dry launch', async () => {
    const { home } = machine()
    const { ws, mf } = agent(home, 'claude-kot', supervisorManifest(home, 'kot', 17715, 17716), { lanes: true, main: A, transcripts: [A] })
    writeFileSync(join(ws, '.lanes', 'run', 'fresh'), '')
    utimesSync(join(ws, '.lanes', 'main-expected'), new Date(2026, 0, 1), new Date(2026, 0, 1))
    const before = snapshot(ws)
    const p = await buildLaunch(mf, { home, env: {}, dry: true, newId: () => B })
    expect(p.session).toMatchObject({ source: 'lanes', session_id: B, resume: false })   // lanes-launch's own fresh marker, honoured …
    expect(p.argv.slice(-2)).toEqual(['--session-id', B])
    expect(existsSync(join(home, '.claude', 'fleet-pins'))).toBe(false)
    expect(snapshot(ws)).toEqual(before)                                                  // … on a copy
    const q = await buildLaunch(mf, { home, env: {}, newId: () => C })
    expect(q.session.session_id).toBe(C)
    const after = snapshot(ws)
    const changed = Object.keys({ ...before, ...after }).filter(k => before[k] !== after[k]).map(k => k.slice(ws.length + 1)).sort()
    expect(changed).toEqual([join('.lanes', 'main-expected'), join('.lanes', 'main-settings.json'), join('.lanes', 'run', 'fresh')])
    expect(existsSync(join(ws, '.lanes', 'run', 'fresh'))).toBe(false)
  })

  test('machine extras: the fleet script\'s format (comments, channel, arg), CLAUDE_LAUNCH_DEFAULTS=0, launch.machine_defaults=false; a plugin is listed once', async () => {
    const conf = `# comment\nchannel ${IN}   # trailing\n\n  arg --verbose\narg --model claude-haiku-5-5\narg --channels plugin:x@y\nnonsense line\n`
    const { home } = machine(conf)
    expect(readMachineDefaults(home, {})).toMatchObject({ used: true, channels: [IN, 'plugin:x@y'], args: ['--verbose'], model: 'claude-haiku-5-5' })
    expect(readMachineDefaults(home, { CLAUDE_LAUNCH_DEFAULTS: '0' })).toMatchObject({ used: false, channels: [], args: [] })
    expect(readMachineDefaults(tmp('fl-empty-'), {})).toMatchObject({ used: false, why: 'no launch-defaults.conf' })
    const { mf } = agent(home, 'claude-x', supervisorManifest(home, 'x', 17000, 17001))
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.argv.slice(0, 7)).toEqual(['claude', '--channels', TG, '--channels', IN, '--channels', 'plugin:x@y'])
    expect(p.argv.indexOf('--verbose')).toBeLessThan(p.argv.indexOf('--model'))
    expect(p.argv[p.argv.indexOf('--model') + 1]).toBe('claude-opus-5-5')   // the manifest's model beats the conf's
    const m = JSON.parse(readFileSync(mf, 'utf8')); m.launch = { machine_defaults: false }; writeFileSync(mf, JSON.stringify(m))
    const q = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(q.argv).not.toContain('--verbose'); expect(q.argv).not.toContain('plugin:x@y')
  })

  test('launch block: claude_bin, extra_args, env, telemetry off, disallowed_tools, skip_permissions', async () => {
    const { home } = machine()
    const { mf } = agent(home, 'claude-y', ws => ({ name: 'claude-y', tmux_session: 'claude-y', workspace_dir: ws, channels: { telegram: { http_port: 17100 } }, model: 'claude-opus-5-5',
      launch: { claude_bin: '/opt/claude', extra_args: ['--verbose'], env: { FOO: 'bar' }, telemetry: false, disallowed_tools: ['AskUserQuestion'], skip_permissions: false, lanes: false } }))
    const p = await buildLaunch(mf, { home, env: {}, dry: true })
    expect(p.argv).toEqual(['/opt/claude', '--channels', TG, '--disallowedTools', 'AskUserQuestion', '--verbose', '--model', 'claude-opus-5-5'])
    expect(p.env).toEqual([['TELEGRAM_HTTP_PORT', '17100'], ['DISABLE_AUTOUPDATER', '1'], ['FOO', 'bar']])
    expect(p.session).toMatchObject({ source: 'new' })
  })

  test('a manifest without tmux_session (a launchd bridge) is refused', async () => {
    const { home } = machine()
    const { mf } = agent(home, 'scout', () => ({ name: 'scout-codex', enabled: true, managed_by: 'launchd:com.btai.codex-tg-bridge.scout', launchd_jobs: ['x'] }))
    await expect(buildLaunch(mf, { home, env: {} })).rejects.toThrow(/no tmux_session \(managed_by launchd/)
  })
})

describe('session choice', () => {
  const base = (home: string, ws: string, keep: string, o: Partial<Parameters<typeof chooseSession>[0]> = {}) => ({
    workspace: ws, home, env: {}, lanesOn: true, lanesWhy: '.lanes/enabled', pluginDir: join(home, MARKETPLACE_PLUGIN), lanesAgent: 'x',
    nextArgsFile: join(keep, 'x-next-args'), freshMarker: join(keep, 'x-fresh'), dry: false, consume: true, ...o,
  })

  test('next-args `--resume <id>` → lanes --session <id>; the rest of the file stays; consumed (renamed .used.<ts>) only when start takes it', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const { ws } = agent(home, 'a', () => ({}), { lanes: true, main: A, transcripts: [A, B] })
    writeFileSync(join(keep, 'x-next-args'), `--resume ${B}\n--verbose\n`)
    const s = await chooseSession(base(home, ws, keep, { now: () => 1796000000000 }))
    expect(s).toMatchObject({ source: 'lanes', session_id: B, resume: true, extra: ['--verbose'] })
    expect(existsSync(join(keep, 'x-next-args'))).toBe(false)
    expect(existsSync(join(keep, 'x-next-args.used.1796000000'))).toBe(true)
    expect(readFileSync(join(ws, '.lanes', 'main-expected'), 'utf8').trim()).toBe(B)
  })

  test('the fresh marker → lanes --fresh (a new id), consumed; the marker is ignored when a next-args file is there', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const { ws } = agent(home, 'a', () => ({}), { lanes: true, main: A, transcripts: [A] })
    writeFileSync(join(keep, 'x-fresh'), '')
    const s = await chooseSession(base(home, ws, keep, { newId: () => C }))
    expect(s).toMatchObject({ source: 'lanes', session_id: C, resume: false, fresh_marker: { consumed: true } })
    expect(s.args.slice(2)).toEqual(['--session-id', C])
    writeFileSync(join(keep, 'x-fresh'), ''); writeFileSync(join(keep, 'x-next-args'), `--resume ${A}`)
    expect((await chooseSession(base(home, ws, keep, { newId: () => D }))).session_id).toBe(A)
    expect(existsSync(join(keep, 'x-fresh'))).toBe(true)
  })

  test('lanes-launch fails: the registered main is resumed with the last main-settings.json, the reason recorded; never a silent new conversation', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const broken = tmp('fl-broken-'); writeFileSync(join(broken, 'lanes-launch.ts'), "export function launchMain() { throw new Error('boom') }\n")
    const { ws } = agent(home, 'a', () => ({}), { lanes: true, main: A, transcripts: [A], lanesAgent: 'a' })
    const s = await chooseSession(base(home, ws, keep, { pluginDir: broken }))
    expect(s).toMatchObject({ source: 'lanes-fallback', fallback: true, session_id: A, resume: true, args: ['--settings', join(ws, '.lanes', 'main-settings.json'), '--resume', A] })
    expect(s.why).toContain('lanes-launch failed (boom)')
    expect(s.warnings).toContain('lanes-launch failed: boom')
    expect(s.lanes.error).toBe('boom')
    // main-expected without a transcript yet: started under that id (lanes-launch's own rule)
    writeFileSync(join(ws, '.lanes', 'main-expected'), B)
    expect((await chooseSession(base(home, ws, keep, { pluginDir: broken }))).args.slice(2)).toEqual(['--session-id', B])
    // the id named in next-args beats main-expected
    writeFileSync(join(keep, 'x-next-args'), `--resume ${A}`)
    expect((await chooseSession(base(home, ws, keep, { pluginDir: broken }))).args.slice(2)).toEqual(['--resume', A])
  })

  test('lanes-launch missing: --continue when only transcripts exist; a new conversation only when there is none, with a warning', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const { ws, proj } = agent(home, 'a', () => ({}), { lanes: true, transcripts: [C] })
    const s = await chooseSession(base(home, ws, keep, { pluginDir: tmp('fl-nolanes-') }))
    expect(s).toMatchObject({ source: 'lanes-fallback', fallback: true, args: ['--continue'] })
    expect(s.lanes.error).toMatch(/no lanes-launch\.ts in/)
    spawnSync('rm', ['-f', join(proj, `${C}.jsonl`)])
    const t = await chooseSession(base(home, ws, keep, { pluginDir: tmp('fl-nolanes-') }))
    expect(t).toMatchObject({ source: 'lanes-fallback', fallback: true, args: [] })
    expect(t.warnings.join('\n')).toContain('a new conversation')
  })

  test('lanes off: main-expected with a transcript → --resume; a transcript → --continue; none → new; next-args and the fresh marker as the wrappers do', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const { ws, proj } = agent(home, 'a', () => ({}), { main: A, transcripts: [A, B] })
    const off = (o: Partial<Parameters<typeof chooseSession>[0]> = {}) => chooseSession(base(home, ws, keep, { lanesOn: false, lanesWhy: 'no .lanes/enabled', ...o }))
    expect(await off()).toMatchObject({ source: 'main-expected', args: ['--resume', A] })
    spawnSync('rm', ['-f', join(ws, '.lanes', 'main-expected')])
    expect(await off()).toMatchObject({ source: 'continue', args: ['--continue'] })
    writeFileSync(join(keep, 'x-next-args'), `--resume ${B} --verbose`)
    expect(await off()).toMatchObject({ source: 'next-args', args: ['--resume', B], extra: ['--verbose'] })
    writeFileSync(join(keep, 'x-next-args'), '--continue')
    expect(await off()).toMatchObject({ source: 'next-args', args: [], extra: ['--continue'] })
    writeFileSync(join(keep, 'x-fresh'), '')
    expect(await off()).toMatchObject({ source: 'fresh-marker', args: [] })
    for (const f of readdirSync(proj)) spawnSync('rm', ['-f', join(proj, f)])
    expect(await off()).toMatchObject({ source: 'new', args: [] })
  })

  test('an empty next-args file is ignored (taken away, with a warning), not a fresh start; session flags in it are dropped when lanes choose', async () => {
    const { home } = machine(); const keep = tmp('fl-keep-')
    const { ws } = agent(home, 'a', () => ({}), { lanes: true, main: A, transcripts: [A] })
    writeFileSync(join(keep, 'x-next-args'), '  \n')
    const s = await chooseSession(base(home, ws, keep))
    expect(s).toMatchObject({ source: 'lanes', session_id: A })
    expect(s.warnings.join()).toContain('is empty')
    writeFileSync(join(keep, 'x-next-args'), '--continue --verbose')
    const t = await chooseSession(base(home, ws, keep))
    expect(t.extra).toEqual(['--verbose'])
    expect(t.warnings.join()).toContain('dropped --continue')
  })
})

describe('parsing', () => {
  test('shellWords: quotes, escapes, a balanced $( … ) stays one word', () => {
    expect(shellWords(`a 'b c' "d \\"e\\"" f\\ g $(x $(y) z) h`)).toEqual(['a', 'b c', 'd "e"', 'f g', '$(x $(y) z)', 'h'])
    expect(() => shellWords("a 'b")).toThrow(/unbalanced/)
  })

  test('parseClaudeCommand: env, binary, lanes-launch (before or after --dangerously-skip-permissions), $(fleet), session flags dropped', () => {
    const ws = '/Users/btai/cc-workspaces/claude-lynceus'
    const p = parseClaudeCommand(`AGENT_INBOX_PORT=17720 ${OTEL(17719)} claude --channels ${TG} --channels ${IN} --disallowedTools AskUserQuestion ExitPlanMode --dangerously-skip-permissions $(/Users/btai/.bun/bin/bun /x/lanes-launch.ts --workspace ${ws} --agent lynceus) $(fleet) --continue --resume ${A} --verbose $(date)`)
    expect(p.env.map(([k]) => k)).toEqual(['AGENT_INBOX_PORT', 'CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'])
    expect(p).toMatchObject({ bin: 'claude', channels: [TG, IN], disallowed: ['AskUserQuestion', 'ExitPlanMode'], skipPermissions: true, fleet: true,
      lanes: { script: '/x/lanes-launch.ts', workspace: ws, agent: 'lynceus' }, extra: ['--verbose'], dropped: ['--continue', '--resume', A, '$(date)'] })
    expect(parseClaudeCommand(`/Users/JL/.local/bin/claude --model=claude-opus-5-5 $(/Users/JL/.local/bin/fleet)`)).toMatchObject({ bin: '/Users/JL/.local/bin/claude', model: 'claude-opus-5-5', fleet: true })
  })
})

describe('compare', () => {
  test('argvGroups / compareArgv: same, same (order), --resume vs --session-id of one id, session only, differs (with the binary)', () => {
    expect(argvGroups(['claude', '--disallowedTools', 'A', 'B', '--model=x', '-c'])).toEqual(['--disallowedTools A B', '--model x', '-c'])
    const n = ['claude', '--channels', TG, '--dangerously-skip-permissions', '--model', 'm', '--settings', 's', '--resume', A]
    expect(compareArgv(n, n).verdict).toBe('same')
    expect(compareArgv(n, ['claude', '--settings', 's', '--resume', A, '--channels', TG, '--dangerously-skip-permissions', '--model', 'm']).verdict).toBe('same (order)')
    const sid = compareArgv(n, ['claude', '--channels', TG, '--dangerously-skip-permissions', '--model', 'm', '--settings', 's', '--session-id', A])
    expect(sid.verdict).toBe('same (order)'); expect(sid.notes[0]).toContain(`same session ${A}`)
    expect(compareArgv(n, [...n.slice(0, -1), B])).toMatchObject({ verdict: 'session only', only_new: [`--resume ${A}`], only_live: [`--resume ${B}`] })
    expect(compareArgv(n, ['/x/claude', ...n.slice(1, -4), '--resume', A])).toMatchObject({ verdict: 'differs', only_new: ['(binary) claude', '--settings s'], only_live: ['(binary) /x/claude'] })
  })

  test('compareEnv: only the managed keys; + only new, - only live, a changed value', () => {
    const r = compareEnv([['TELEGRAM_HTTP_PORT', '1'], ['DISABLE_AUTOUPDATER', '1'], ['FOO', 'x']], { TELEGRAM_HTTP_PORT: '2', AGENT_INBOX_HTTP_PORT: '3' })
    expect(r).toEqual({ same: false, diffs: ['TELEGRAM_HTTP_PORT: 2 → 1', '-AGENT_INBOX_HTTP_PORT=3', '+DISABLE_AUTOUPDATER=1'] })
  })

  test('findClaude: the pane shell\'s claude child (macOS) or the pane process itself (Linux); not lanes-launch\'s bun', () => {
    const t = new Map([
      [10, { pid: 10, ppid: 1, args: '-zsh' }], [11, { pid: 11, ppid: 10, args: '/Users/btai/.bun/bin/bun /x/lanes-launch.ts --workspace /w' }],
      [12, { pid: 12, ppid: 10, args: 'claude --channels x' }], [20, { pid: 20, ppid: 1, args: '/home/u/.local/bin/claude --channels y' }],
    ])
    expect(findClaude(10, t)?.pid).toBe(12)
    expect(findClaude(20, t)?.pid).toBe(20)
    expect(findClaude(11, t)).toBeUndefined()
  })

  test('discoverManifests: the supervisor roots, extra-manifest-paths.txt, pane directories; .bak copies and duplicates left out', () => {
    const home = tmp('fl-disc-')
    const mk = (p: string) => { mkdirSync(join(home, p, '..'), { recursive: true }); writeFileSync(join(home, p), '{}'); return join(home, p) }
    const want = [mk('cc-workspaces/claude-a/.cc-agent.json'), mk('cc-workspaces/claude-b/.cc-agent-lab.json'), mk('.claude/workspace-telegram/.cc-agent.json'),
      mk('codex-tg-bridge/.cc-agent-scout.json'), mk('elsewhere/x/.cc-agent.json'), mk('Development/crab_labs/.cc-agent.json')]
    mk('cc-workspaces/claude-a/.cc-agent.json.bak.20261201'); mk('cc-workspaces/claude-a/deeper/.cc-agent.json')
    mkdirSync(join(home, '.claude', 'agent-supervisor'), { recursive: true })
    writeFileSync(join(home, '.claude', 'agent-supervisor', 'extra-manifest-paths.txt'), `# comment\n${join(home, 'elsewhere', 'x')}\n${want[2]}\n`)
    const got = discoverManifests(home, [want[0]], [join(home, 'Development', 'crab_labs')])
    expect(got.sort()).toEqual(want.map(p => realpathSync(p)).sort())
  })

  test('compareAll end to end: a pane (printable -F separator) whose process is "claude"; the row has the live argv, the managed env, its start; a pane without a manifest is listed', async () => {
    const { home } = machine()
    const { ws } = agent(home, 'claude-e2e', ws => ({ name: 'claude-e2e', tmux_session: 'claude-e2e', workspace_dir: ws, channels: { telegram: { http_port: 17999 } }, model: 'claude-opus-5-5', launch: { lanes: false } }))
    const bin = join(tmp('fl-claude-'), 'claude'); symlinkSync(process.execPath, bin)   // argv[0] "…/claude", and readable env (not an Apple binary)
    const child = spawn(bin, ['-e', 'setTimeout(() => {}, 30000)'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TELEGRAM_HTTP_PORT: '17999', AGENT_INBOX_HTTP_PORT: '1' }, stdio: 'ignore' })
    const orphan = spawn(bin, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    const shell = spawn('sleep', ['30'], { stdio: 'ignore' })
    const tm = fakeTmux()
    process.env.FAKE_TMUX_PANES = `claude-e2e|fl|${child.pid}|fl|claude|fl|${ws}\nstray|fl|${orphan.pid}|fl|claude|fl|/\nshell|fl|${shell.pid}|fl|zsh|fl|/\n`
    try {
      await new Promise(r => setTimeout(r, 300))
      const rows = await compareAll({ home, tmux: tm.bin })
      const r = rows.find(x => x.name === 'claude-e2e')!
      expect(r).toMatchObject({ status: 'differs', pid: child.pid, tmux_session: 'claude-e2e' })
      expect(r.live_argv![0]).toBe(bin)
      expect(r.only_new).toContain(`--model claude-opus-5-5`)
      expect(r.env).toEqual({ same: false, diffs: ['-AGENT_INBOX_HTTP_PORT=1', '+DISABLE_AUTOUPDATER=1', '+CLAUDE_CODE_ENABLE_TELEMETRY=1', '+OTEL_METRICS_EXPORTER=none',
        '+OTEL_LOGS_EXPORTER=otlp', '+OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json', '+OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:17999/v1/logs'] })
      expect(existsSync(join(home, '.claude', 'fleet-pins'))).toBe(false)
      expect(r.started).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}$/)
      expect(rows.find(x => x.name === 'stray')).toMatchObject({ status: 'no manifest', pid: orphan.pid })
      expect(rows.find(x => x.name === 'shell')).toBeUndefined()
      expect((await compareAll({ home, tmux: tm.bin, only: true, manifests: [] }))).toEqual([])
    } finally { child.kill(); orphan.kill(); shell.kill(); delete process.env.FAKE_TMUX_PANES }
  })

  test('tmux missing is an error, not "no agents"; tmuxBinary looks past a PATH without it', async () => {
    await expect(compareAll({ home: tmp('fl-home-'), tmux: '/nonexistent/tmux' })).rejects.toThrow(/list-panes failed/)
    const d = tmp('fl-bin-'); writeFileSync(join(d, 'tmux'), '')
    expect(tmuxBinary({ PATH: `/nonexistent:${d}` })).toBe(join(d, 'tmux'))
    expect(tmuxBinary({ FLEET_LAUNCH_TMUX: '/x/tmux', PATH: d })).toBe('/x/tmux')
    expect(tmuxBinary({ PATH: '/nonexistent' })).toMatch(/(^|\/)tmux$/)
  })

  test('liveManagedEnv: reads the managed keys of a live process and nothing else', async () => {
    // bun, not /bin/sleep: macOS `ps -E` shows no env for Apple's own binaries
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { env: { ...process.env, TELEGRAM_HTTP_PORT: '12345', OTEL_LOGS_EXPORTER: 'otlp', FLEET_TEST_SECRET_TOKEN: 'never-read' }, stdio: 'ignore' })
    try {
      await new Promise(r => setTimeout(r, 300))
      const e = liveManagedEnv(child.pid!)
      expect(e).toBeDefined()
      expect(e).toMatchObject({ TELEGRAM_HTTP_PORT: '12345', OTEL_LOGS_EXPORTER: 'otlp' })
      expect(Object.keys(e!).every(k => !k.includes('SECRET'))).toBe(true)
    } finally { child.kill() }
  })
})

describe('stale', () => {
  test.each(['set', 'cleared'])('the ps fallback parses the same instant across runtime zone changes with TZ %s', state => {
    const bin = tmp('fl-ps-')
    writeFileSync(join(bin, 'ps'), `#!/bin/sh
case "$TZ" in
  Asia/Taipei) echo 'Thu Dec  3 09:31:47 2026' ;;
  UTC) echo 'Thu Dec  3 01:31:47 2026' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
    const { PATH, TZ } = process.env
    const originalZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    try {
      process.env.PATH = bin
      for (const zone of ['UTC', 'Asia/Taipei', 'UTC']) {
        process.env.TZ = zone
        if (state === 'cleared') {
          // Assignment preserves the active zone. Bun 1.4+ stringifies undefined,
          // while deleting TZ resets the zone or removes the setter on Bun 1.3.
          process.env.TZ = undefined
          expect([undefined, 'undefined']).toContain(process.env.TZ)
          expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone)
        }
        expect(processStartEpoch(123, 'darwin')).toBe(Date.parse('2026-12-03T01:31:47Z') / 1000)
      }
    } finally {
      if (PATH === undefined) delete process.env.PATH; else process.env.PATH = PATH
      process.env.TZ = originalZone
      process.env.TZ = TZ
      if (TZ === undefined && process.env.TZ === 'undefined') delete process.env.TZ
    }
  })

  test('parseLstart: the C-locale ps format, local time', () => {
    expect(parseLstart('Thu Dec  3 01:31:47 2026')).toBe(Math.floor(new Date(2026, 11, 3, 1, 31, 47).getTime() / 1000))
    expect(parseLstart('四 12月  3 01:31:06 2026')).toBeUndefined()
  })

  test('staleCheck: 1 when a file changed after the start, 0 when every file is older (same second counts as older), 2 when it cannot tell', () => {
    const d = tmp('fl-stale-'), a = join(d, 'supervisor.sh'), b = join(d, 'fleet-launch.ts')
    writeFileSync(a, ''); writeFileSync(b, '')
    const start = 1796000000
    utimesSync(a, start - 60, start - 60); utimesSync(b, start, start)
    expect(staleCheck(1, [a, b], start)).toMatchObject({ code: 0, line: expect.stringMatching(/^ok: pid 1 started .* after every listed file \(2\)$/) })
    utimesSync(b, start + 1, start + 1)
    const r = staleCheck(1, [a, b], start)
    expect(r.code).toBe(1)
    expect(r.line).toMatch(/^stale: pid 1 started .*, before .*fleet-launch\.ts changed /)
    expect(r.line.split('\n')).toHaveLength(1)
    expect(staleCheck(1, [join(d, 'nope')], start).code).toBe(2)
    expect(staleCheck(1, [], start).code).toBe(2)
  })

  test('a real process: its start time, and the CLI exit codes (comma list of scripts)', async () => {
    const before = Math.floor(Date.now() / 1000)
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      await new Promise(r => setTimeout(r, 150))
      const st = processStartEpoch(child.pid!)
      expect(st).toBeGreaterThanOrEqual(before - 1)
      expect(st).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1)
      const d = tmp('fl-stale-'), old = join(d, 'old.sh'), fresh = join(d, 'new.sh')
      writeFileSync(old, ''); writeFileSync(fresh, ''); utimesSync(old, before - 3600, before - 3600); utimesSync(fresh, before + 3600, before + 3600)
      const cli = (scripts: string) => spawnSync(process.execPath, [SELF, 'stale', '--keeper-pid', String(child.pid), '--script', scripts], { encoding: 'utf8' })
      const ok = cli(old)
      expect([ok.status, ok.stdout.trim().split('\n').length]).toEqual([0, 1])
      const stale = cli(`${old},${fresh}`)
      expect(stale.status).toBe(1)
      expect(stale.stdout).toMatch(/^stale: pid \d+ started .*new\.sh changed .*\n$/)
    } finally { child.kill() }
    await new Promise(r => setTimeout(r, 100))
    expect(spawnSync(process.execPath, [SELF, 'stale', '--keeper-pid', String(child.pid), '--script', SELF], { encoding: 'utf8' }).status).toBe(2)
  })
})

describe('trust prompt', () => {
  test('trustAction: the digit on the Yes line (either layout), Enter only with the highlight on Yes, else arrow; nothing without the dialog', () => {
    expect(trustAction('Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit')).toEqual({ kind: 'digit', digit: '1' })
    expect(trustAction('Do you trust the files in this folder?\n❯ 1. No, exit Claude Code\n  2. Yes, I trust this folder')).toEqual({ kind: 'digit', digit: '2' })
    expect(trustAction('❯ Yes, I trust this folder\n  No, exit')).toEqual({ kind: 'enter' })
    expect(trustAction('  Yes, I trust this folder\n❯ No, exit')).toEqual({ kind: 'arrow' })
    expect(trustAction('Welcome to Claude Code')).toEqual({ kind: 'none' })
  })

  test('trustWatch: presses the digit, then Enter only if the dialog is still there; arrows down until the highlight is on Yes', async () => {
    const noSleep = async () => {}
    const keys: string[] = []
    let screens = ['booting', '❯ 1. No, exit Claude Code\n  2. Yes, I trust this folder', 'Yes, I trust this folder (still)']
    const io = { capture: () => screens.shift() ?? 'ready', keys: (...k: string[]) => { keys.push(...k) } }
    expect(await trustWatch(io, 1000, noSleep, 1)).toEqual({ seen: true, action: 'pressed 2' })
    expect(keys).toEqual(['2', 'Enter'])
    const keys2: string[] = []
    let highlight = 0
    const io2 = { capture: () => (highlight >= 2 ? '  No\n❯ Yes, I trust this folder' : '  Yes, I trust this folder\n❯ No'), keys: (...k: string[]) => { keys2.push(...k); if (k[0] === 'Down') highlight++ } }
    expect(await trustWatch(io2, 1000, noSleep, 1)).toMatchObject({ seen: true, action: 'arrow' })
    expect(keys2).toEqual(['Down', 'Down', 'Enter'])
    expect(await trustWatch({ capture: () => undefined, keys: () => {} }, 1000, noSleep, 1)).toEqual({ seen: false, gone: true })
  })
})

describe('shell line', () => {
  test('quoting: the shell runs exactly env + argv; a quote, $( ), backticks, globs and ~ in a value stay data (bash, and zsh when present)', () => {
    const d = tmp("fl-line it's-")
    const values = ["it's", '$(touch PWNED)', '`touch PWNED2`', 'a b', '[1m]', '*', '~', 'x"y', '']
    const foo = "x'y $(touch PWNED3)"
    const argv = ['sh', '-c', 'printf "%s\\n" "$@" "$FOO"', 'sh', ...values]
    const line = shellLine({ workspace: d, env: [['FOO', foo]], argv })
    expect(shellWords(line)).toEqual(['cd', d, '&&', `FOO=${foo}`, ...argv])
    for (const sh of ['bash', '/bin/zsh'].filter(s => s === 'bash' || existsSync(s))) {
      const r = spawnSync(sh, ['-c', line], { encoding: 'utf8' })
      expect(r.stdout.split('\n').slice(0, -1)).toEqual([...values, foo])
      expect(readdirSync(d)).toEqual([])
    }
  })
})

describe('start', () => {
  const quiet = { sleep: async () => {}, log: () => {} }

  test('Linux: waits for /healthz, then a command session given as argv (`bash -lc <line>`); next-args taken; state file written; a quote in next-args cannot break it', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('{"ok":true}') })
    try {
      const { home } = machine(); const keep = tmp('fl-keep-'); const tm = fakeTmux()
      const { ws, mf } = agent(home, 'claude-builder', ws => ({ name: 'claude-builder', tmux_session: 'claude-builder', workspace_dir: ws, model: 'claude-opus-5-5',
        channels: { telegram: { http_port: server.port }, agent_inbox: { http_port: 17655 } }, launch: { next_args_file: join(keep, 'builder-next-args') } }), { lanes: true, main: A, transcripts: [A, B] })
      writeFileSync(join(keep, 'builder-next-args'), `--resume ${B} --append-system-prompt "it's fine"`)
      process.env.FAKE_TMUX_HAS = '0'
      const r = await startAgent(mf, { ...quiet, home, env: {}, platform: 'linux', tmux: tm.bin, healthzWaitSecs: 5, trustForMs: 0 })
      expect(r.ok).toBe(true)
      expect(r.healthz).toMatchObject({ ok: true })
      const ns = tm.calls().find(c => c[0] === 'new-session')!
      expect(ns.slice(0, 11)).toEqual(['new-session', '-d', '-s', 'claude-builder', '-x', '200', '-y', '50', '-c', ws, 'bash'])
      expect(ns[11]).toBe('-lc')
      const words = shellWords(ns[12])
      expect(words.slice(0, 3)).toEqual(['cd', ws, '&&'])
      const argv = words.slice(3).filter(w => !/^[A-Z_]+=/.test(w))
      expect(argv).toEqual(r.plan!.argv)
      expect(argv.slice(-6)).toEqual([...mainArgs(ws), '--resume', B, '--append-system-prompt', "it's fine"])
      expect(readdirSync(keep).filter(f => f.startsWith('builder-next-args.used.'))).toHaveLength(1)
      const st = JSON.parse(readFileSync(join(ws, '.fleet-launch', 'state.json'), 'utf8'))
      expect(st).toMatchObject({ version: 1, name: 'claude-builder', tmux_session: 'claude-builder', argv: r.plan!.argv, model: 'claude-opus-5-5',
        session: { source: 'lanes', session_id: B, resume: true, fallback: false }, healthz: { ok: true }, env: { TELEGRAM_HTTP_PORT: String(server.port), AGENT_INBOX_PORT: '17655' } })
      expect(typeof st.started_epoch).toBe('number')
    } finally { server.stop(true) }
  })

  test('macOS: a live session is left alone without --replace; with it: pane snapshot, kill, interactive pane, the line typed, Enter, the trust dialog answered by digit', async () => {
    const { home } = machine(); const tm = fakeTmux(); const shots = tmp('fl-shots-')
    const { ws, mf } = agent(home, 'claude-athena', supervisorManifest(home, 'athena', 1, 17664), { lanes: true, main: A, transcripts: [A] })
    const cap = join(tmp('fl-cap-'), 'pane'); writeFileSync(cap, 'Do you trust the files in this folder?\n❯ 1. No, exit Claude Code\n  2. Yes, I trust this folder\n')
    process.env.FAKE_TMUX_HAS = '1'; process.env.FAKE_TMUX_PANE_CMD = '2.1.332'; process.env.FAKE_TMUX_CAPTURE = cap
    try {
      const refused = await startAgent(mf, { ...quiet, home, env: {}, platform: 'darwin', tmux: tm.bin, healthzWaitSecs: 0, trustForMs: 0 })
      expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining('pass --replace') })
      expect(tm.calls().map(c => c[0])).toEqual(['has-session', 'list-panes'])
      const r = await startAgent(mf, { ...quiet, home, env: {}, platform: 'darwin', tmux: tm.bin, healthzWaitSecs: 0, replace: true, snapshotDir: shots, trustForMs: 1000, trustEveryMs: 1 })
      expect(r.ok).toBe(true)
      expect(readdirSync(shots)).toHaveLength(1)
      const calls = tm.calls().slice(2)
      const line = shellLine(r.plan!)
      expect(calls.filter(c => c[0] !== 'capture-pane')).toEqual([
        ['has-session', '-t', '=claude-athena'], ['list-panes', '-t', '=claude-athena:', '-F', '#{pane_current_command}'],
        ['kill-session', '-t', '=claude-athena'], ['new-session', '-d', '-s', 'claude-athena', '-c', ws],
        ['send-keys', '-t', '=claude-athena:', '-l', line], ['send-keys', '-t', '=claude-athena:', 'Enter'],
        ['send-keys', '-t', '=claude-athena:', '2'], ['send-keys', '-t', '=claude-athena:', 'Enter'],
      ])
      expect(r.healthz).toMatchObject({ ok: false })    // nothing on port 1: started anyway, recorded
      expect(JSON.parse(readFileSync(join(ws, '.fleet-launch', 'state.json'), 'utf8')).trust).toEqual({ seen: true, action: 'pressed 2' })
    } finally { delete process.env.FAKE_TMUX_HAS; delete process.env.FAKE_TMUX_PANE_CMD; delete process.env.FAKE_TMUX_CAPTURE }
  })
})
