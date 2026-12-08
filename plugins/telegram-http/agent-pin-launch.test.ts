// Record the argv at the two launchers that run outside the lane loop. No Claude or tmux process is needed.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askModelCli } from './duty-officer.ts'
import { shellWords } from './fleet-launch.ts'

test('duty-officer uses its owning workspace even when judging another pane from an empty scratch directory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'officer-pin-')), ws = join(home, 'workspace')
  const fake = join(home, 'fake-claude'), captured = join(home, 'argv.json')
  mkdirSync(ws)
  writeFileSync(fake, `#!${process.execPath}
import {writeFileSync} from 'node:fs'
writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))
console.log(JSON.stringify({ structured_output: { action: 'none' } }))
`, { mode: 0o700 })
  const saved = { HOME: process.env.HOME, DUTY_OFFICER_CLAUDE: process.env.DUTY_OFFICER_CLAUDE }
  try {
    process.env.HOME = home
    process.env.DUTY_OFFICER_CLAUDE = fake
    const run = async (model: string) => {
      expect((await askModelCli({ agent: 'observed-pane' }, 'fixture', 5000, model, ws)).fail).toBeNull()
      const { argv, cwd } = JSON.parse(readFileSync(captured, 'utf8'))
      expect(cwd).not.toBe(ws)
      return argv as string[]
    }
    expect(await run('first')).not.toContain('--settings')
    writeFileSync(join(ws, '.cc-agent.json'), JSON.stringify({ name: 'claude-owner' }))
    const pin = join(home, '.claude', 'fleet-pins', 'claude-owner.json')
    expect(await run('first')).not.toContain('--settings')
    writeFileSync(pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-owner' } }))
    for (const model of ['first', 'fallback']) {
      const argv = await run(model)
      expect(argv[argv.indexOf('--settings') + 1]).toBe(pin.slice(0, -5) + '.main.json')
      expect(argv[argv.indexOf('--model') + 1]).toBe(model)
    }

  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('roamer resolves the target manifest for new and resumed panes and quotes the settings path', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roamer pin-')), ws = join(home, 'work')
  mkdirSync(ws)
  const saved = { HOME: process.env.HOME, TELEGRAM_HTTP_PORT: process.env.TELEGRAM_HTTP_PORT, ROAMER_REGISTRY_FILE: process.env.ROAMER_REGISTRY_FILE }
  try {
    process.env.HOME = home
    process.env.TELEGRAM_HTTP_PORT = '1234'
    process.env.ROAMER_REGISTRY_FILE = join(home, 'empty-registry')
    const { buildChannelClaudeLaunch } = await import('./roamer-control.ts?account-pin') as typeof import('./roamer-control.ts')
    const argv = () => shellWords(buildChannelClaudeLaunch(ws, 'fixture', [], 'target-tmux')!.cmd)
    expect(argv()).not.toContain('--settings')
    writeFileSync(join(ws, '.cc-agent.json'), JSON.stringify({ name: 'other' }))
    writeFileSync(join(ws, '.cc-agent-target.json'), JSON.stringify({ name: "target's agent", tmux_session: 'target-tmux' }))
    expect(argv()).not.toContain('--settings')
    const pin = join(home, '.claude', 'fleet-pins', "target's agent.json")
    expect(readFileSync(pin, 'utf8')).toBe('{}')
    writeFileSync(pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-owner' } }))
    const args = argv()
    expect(args[args.indexOf('--settings') + 1]).toBe(pin.slice(0, -5) + '.main.json')
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('agent inventory allows only the canonical settings path before its read-only subcommand', async () => {
  const home = mkdtempSync(join(tmpdir(), 'list-pin-')), ws = join(home, 'owner')
  mkdirSync(ws)
  const saved = process.env.HOME
  try {
    process.env.HOME = home
    const { agentListArgs, isReadOnlyListing } = await import('./session-finder.ts')
    expect(agentListArgs(ws)).toEqual(['agents', '--json'])
    writeFileSync(join(ws, '.cc-agent.json'), '{}')
    expect(agentListArgs(ws)).toEqual(['agents', '--json'])
    const pin = join(home, '.claude', 'fleet-pins', 'owner.json')
    writeFileSync(pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-owner' } }))
    const args = agentListArgs(ws)
    expect(args).toEqual(['--settings', join(home, '.claude', 'fleet-pins', 'owner.main.json'), 'agents', '--json'])
    expect(isReadOnlyListing(['claude', ...args])).toBe(true)
    expect(isReadOnlyListing(['claude', '--settings', '/elsewhere.json', 'agents', '--json'])).toBe(false)
    expect(isReadOnlyListing(['claude', ...args, '-p'])).toBe(false)
  } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved }
})
