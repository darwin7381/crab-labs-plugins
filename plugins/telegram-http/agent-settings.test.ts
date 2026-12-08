// The Claude binary only sees a private HOME, a trusted fixture workspace, and a loopback API.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareArgv, ensurePinFile, helperSettings, launchSettings, pinFile } from './fleet-launch.ts'

const cli = Bun.which('claude')
const marker = (file: string) => [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo ran >> ' + JSON.stringify(file) }] }]

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'account-settings-'))
  const ws = join(home, 'project'), config = join(home, '.claude'), source = join(ws, 'main-settings.json')
  mkdirSync(ws)
  const pin = pinFile('agent', home)
  ensurePinFile(pin)
  writeFileSync(join(config, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [ws]: { hasTrustDialogAccepted: true } } }))
  const token = 'local-fixture-' + crypto.randomUUID()
  const base = { env: { KEEP: 'original', CLAUDE_CODE_OAUTH_TOKEN: 'base-fixture' }, permissions: { deny: ['Read(/never)'] }, hooks: { SessionStart: marker(join(ws, 'from-base')) } }
  const account = { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, hooks: { SessionStart: marker(join(ws, 'from-account')) } }
  writeFileSync(source, JSON.stringify(base), { mode: 0o600 })
  const run = async (args: string[], url = 'http://127.0.0.1:1') => {
    const output = join(home, 'cli-output')
    const proc = Bun.spawn([cli!, ...args], { cwd: ws, stdin: 'ignore', stdout: Bun.file(output), stderr: 'ignore', env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: url,
      DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
    } })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15000)
    try { const code = await proc.exited; return { code, text: readFileSync(output, 'utf8') } }
    finally { clearTimeout(timer) }
  }
  return { ws, home, source, pin, token, base, account, run, clean: () => rmSync(home, { recursive: true, force: true }) }
}

test('empty, pinned, rotation, unpin, dry and compare preserve the original settings', () => {
  const f = fixture()
  try {
    const dest = join(f.home, '.claude', 'fleet-pins', 'agent.main.json')
    expect(launchSettings(f.pin, 'main', f.source)).toBe(f.source)
    expect(helperSettings(f.pin, 'main', f.ws)).toBeUndefined()
    expect(existsSync(dest)).toBe(false)
    writeFileSync(f.pin, JSON.stringify(f.account))
    expect(launchSettings(f.pin, 'main', f.source, true)).toBe(dest)
    expect(existsSync(dest)).toBe(false)
    expect(launchSettings(f.pin, 'main', f.source)).toBe(dest)
    const read = () => JSON.parse(readFileSync(dest, 'utf8'))
    expect(read()).toEqual({ ...f.base, env: { ...f.base.env, ...f.account.env }, hooks: { SessionStart: [...f.base.hooks.SessionStart, ...f.account.hooks.SessionStart] } })
    expect(statSync(dest).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(f.source, 'utf8'))).toEqual(f.base)
    const before = statSync(dest).ino
    writeFileSync(f.pin, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'second-fixture' } }))
    launchSettings(f.pin, 'main', f.source)
    expect(statSync(dest).ino).not.toBe(before)
    expect(read().env.CLAUDE_CODE_OAUTH_TOKEN).toBe('second-fixture')
    const argv = (file: string) => ['claude', '--settings', file, '--model', 'example']
    const paths = { original: f.source, merged: dest }
    for (const [a, b] of [[f.source, dest], [dest, f.source]]) {
      expect(compareArgv(argv(a), argv(b), paths).verdict).toMatch(/^same/)
      expect(compareArgv(argv(a), [...argv(b), '--verbose'], paths).verdict).toBe('differs')
    }
    expect(compareArgv(argv(dest), argv(dest.replace('agent.main', 'other.main')), paths).verdict).toBe('differs')
    writeFileSync(f.pin, '{}')
    expect(launchSettings(f.pin, 'main', f.source)).toBe(f.source)
    expect(readdirSync(f.ws)).toEqual(['main-settings.json'])
    writeFileSync(f.pin, 'malformed-private-data')
    expect(() => launchSettings(f.pin, 'main', f.source)).toThrow('cannot read a valid Claude settings object')
  } finally { f.clean() }
})

test('a pinned probe and a main helper share complete role settings and keep empty-pin argv bare', () => {
  const f = fixture()
  try {
    for (const kind of ['main', 'lane'] as const) {
      const original = join(f.ws, kind + '-settings.json')
      writeFileSync(original, JSON.stringify({ ...f.base, roleFixture: kind }))
      writeFileSync(f.pin, '{}')
      expect(helperSettings(f.pin, kind, f.ws)).toBeUndefined()
      writeFileSync(f.pin, JSON.stringify(f.account))
      const helper = helperSettings(f.pin, kind, f.ws)!
      expect(helper).toBe(launchSettings(f.pin, kind, original))
      const snapshot = JSON.parse(readFileSync(helper, 'utf8'))
      expect(snapshot.roleFixture).toBe(kind)
      expect(snapshot.env.KEEP).toBe('original')
      expect(snapshot.hooks.SessionStart).toHaveLength(2)
    }
  } finally { f.clean() }
})

test.skipIf(!cli)('real Claude runs both SessionStart groups from one settings file and selects its OAuth token', async () => {
  const f = fixture()
  try {
    writeFileSync(f.pin, JSON.stringify(f.account))
    const merged = launchSettings(f.pin, 'main', f.source)!
    expect(JSON.parse(readFileSync(merged, 'utf8')).env.CLAUDE_CODE_OAUTH_TOKEN === f.token).toBe(true)
    expect(JSON.parse((await f.run(['auth', 'status', '--json'])).text).loggedIn).toBe(false)
    const args = ['--setting-sources', 'project,local', '--settings', merged]
    expect((await f.run([...args, '--init-only'])).code).toBe(0)
    for (const mark of ['from-base', 'from-account']) expect(readFileSync(join(f.ws, mark), 'utf8').trim()).toBe('ran')
    expect(JSON.parse((await f.run([...args, 'auth', 'status', '--json'])).text)).toMatchObject({ loggedIn: true, authMethod: 'oauth_token' })
  } finally { f.clean() }
}, 60000)

function canListen() {
  try { const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }); s.stop(true); return true }
  catch { return false }
}

test.skipIf(!cli || !canListen())('real Claude sends the pinned bearer to loopback after both SessionStart hooks', async () => {
  const f = fixture()
  let matched = false
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (new URL(req.url).pathname === '/v1/messages') matched ||= req.headers.get('authorization') === 'Bearer ' + f.token
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture complete' } }, { status: 400 })
  } })
  try {
    writeFileSync(f.pin, JSON.stringify(f.account))
    const path = launchSettings(f.pin, 'lane', f.source)!
    await f.run(['--settings', path, '--setting-sources', 'project,local', '--disable-slash-commands', '-p', 'fixture'], api.url.origin)
    expect(matched).toBe(true)
    for (const mark of ['from-base', 'from-account']) expect(readFileSync(join(f.ws, mark), 'utf8').trim()).toBe('ran')
  } finally { api.stop(true); f.clean() }
}, 20000)
