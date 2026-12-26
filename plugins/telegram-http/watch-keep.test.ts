import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KeptWatches, type WatchNotice } from './watch-keep.ts'
import { Watch } from './watch-tool.ts'
import { watchAgentRows } from './onsen-agent-rows.ts'
import { memberView, rowLine } from './watch-view.ts'
import { until } from './test-fixtures/tg-daemon.ts'

const running: KeptWatches[] = []
const dirs: string[] = []
afterEach(() => {
  for (const w of running.splice(0)) w.shutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kept-watches-')), file = join(dir, 'watch-keep.json')
  dirs.push(dir)
  const notices: WatchNotice[] = []
  let ready = true
  const make = (agent = 'self') => {
    const watch = new Watch({ agent, localStatus: () => ({ state: 'idle' }), kept: () => kept.rows(), children: () => null, transcript: () => null })
    const kept: KeptWatches = new KeptWatches({ dir, workspace: dir, watch, warn: () => {},
      async deliver(n) { if (!ready) return false; notices.push(n); return true } })
    running.push(kept)
    return kept
  }
  return { dir, file, make, kept: make(), notices, ready: (v: boolean) => { ready = v } }
}

test('list and local mine detail show each restart policy without sharing command or stop id', async () => {
  const { kept } = setup()
  const watch = new Watch({ agent: 'self', localStatus: () => ({}), kept: () => kept.rows(), children: () => null, transcript: () => null })
  kept.call({ name: 'once', command: 'sleep 60' })
  kept.call({ name: 'again', command: 'sleep 60', rerun_on_restart: true })
  expect(kept.call({ action: 'list' })).toMatchObject([
    { name: 'once', rerun_on_restart: false }, { name: 'again', rerun_on_restart: true },
  ])
  const { text, json } = await watch.reply({ mine: true, detail: true })
  expect(json.mine).toMatchObject([{ title: 'once', rerun_on_restart: false }, { title: 'again', rerun_on_restart: true }])
  expect(text).toMatch(/once.*rerun_on_restart=false/)
  expect(text).toMatch(/again.*rerun_on_restart=true/)
  expect(JSON.stringify(json)).not.toContain('sleep 60')
  expect(JSON.stringify(json)).not.toContain(kept.list()[0]!.id)
})

test('exit reports the last twelve lines, both streams and the exit code, without handing down service settings', async () => {
  const { kept, dir, notices, file } = setup()
  const command = 'pwd > location; seq 1 25; echo "${CRAB_LABS_PLUGINS_ENV:-unset}" >&2; exit 7'
  const job = kept.call({ name: '驗收', command })
  if (Array.isArray(job)) throw Error('expected one job')
  expect(JSON.stringify(kept.list())).not.toContain('location')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(await until(() => notices.length === 1, 3_000)).toBe(true)
  expect(realpathSync(readFileSync(join(dir, 'location'), 'utf8').trim())).toBe(realpathSync(dir))
  expect(notices[0].id).toBe(job.id)
  expect(notices[0].text).toContain('exit code 7')
  expect(notices[0].text.split('\n').slice(-12)).toEqual([...Array.from({ length: 11 }, (_, i) => String(i + 15)), 'unset'])
  expect(kept.list()).toHaveLength(0)
  expect(readFileSync(file, 'utf8')).not.toContain('location')
})

test('match across chunks, timeout and explicit stop each close a process group and finish once', async () => {
  const { kept, notices, dir } = setup()
  kept.call({ name: '成交', command: 'printf "價"; sleep 0.1; echo "格已更新"; sleep 2; touch stray', match: '價格' })
  kept.call({ name: '到期', command: "trap 'exit 17' TERM; echo waiting; sleep 2; touch late", timeout: '1s' })
  kept.call({ name: '取消', command: 'touch started; sleep 2; touch cancelled' })
  const id = kept.list()[2]!.id
  expect(await until(() => existsSync(join(dir, 'started')), 1000)).toBe(true)
  kept.call({ action: 'stop', id })
  expect(() => kept.call({ action: 'stop', id })).toThrow()
  expect(await until(() => notices.length === 3, 2000)).toBe(true)
  const text = notices.map(n => n.text).join('\n')
  expect(text).toContain('「成交」matched')
  expect(text).toContain('價格已更新')
  expect(text).toContain('「到期」timeout (exit code 17)')
  expect(text).toContain('waiting')
  expect(text).toContain('「取消」stopped')
  await Bun.sleep(1400)
  for (const file of ['stray', 'late', 'cancelled']) expect(existsSync(join(dir, file))).toBe(false)
  expect(notices).toHaveLength(3)
})

test('commands that can detach require an explicit opt-in', () => {
  const { kept } = setup()
  for (const command of ['true; setsid true', '/usr/bin/nohup true', 'true & disown'])
    expect(() => kept.call({ name: '脫離', command })).toThrow(/allow_detach/)
  expect(kept.list()).toHaveLength(0)
  expect(() => kept.call({ name: '允許', command: 'echo nohup', allow_detach: true })).not.toThrow()
})

test('stop gives a pipeline time to handle TERM before killing the group', async () => {
  const { kept, dir } = setup()
  const command = `(trap 'sleep 0.2; touch cleaned; exit 0' TERM; touch ready; while :; do sleep 1; done) | cat`
  kept.call({ name: '善後', command })
  expect(await until(() => existsSync(join(dir, 'ready')), 2000)).toBe(true)
  kept.call({ action: 'stop', id: kept.list()[0]!.id })
  expect(await until(() => existsSync(join(dir, 'cleaned')), 2000)).toBe(true)
})

test('stop force-kills a command that ignores TERM after the grace period', async () => {
  const { kept, dir, notices } = setup()
  kept.call({ name: '不回應', command: `trap '' TERM; echo $$ > pid; exec sleep 15` })
  expect(await until(() => existsSync(join(dir, 'pid')), 2000)).toBe(true)
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  kept.call({ action: 'stop', id: kept.list()[0]!.id })
  await Bun.sleep(400)
  expect(alive()).toBe(true)
  expect(notices).toHaveLength(0)
  expect(await until(() => !alive(), 6500)).toBe(true)
  expect(await until(() => notices.length === 1, 1000)).toBe(true)
  expect(notices[0].text).toContain('stopped (exit code 137)')
}, 10_000)

test('stop reports a TERM handler exit and revokes restart before signaling an opted-in command', async () => {
  const { kept, dir, notices, make, file } = setup()
  const command = `trap 'echo cleanup; sleep 0.2; exit 7' TERM; echo start >> runs; while :; do sleep 0.1; done`
  const start = () => kept.call({ name: '取消重跑', command, rerun_on_restart: true })
  start()
  expect(await until(() => existsSync(join(dir, 'runs')))).toBe(true)
  kept.call({ action: 'stop', id: kept.list()[0]!.id })
  expect(await until(() => notices.length === 1)).toBe(true)
  expect(notices[0].text).toContain('stopped (exit code 7)')
  expect(notices[0].text).toContain('cleanup')
  start()
  expect(await until(() => readFileSync(join(dir, 'runs'), 'utf8') === 'start\nstart\n')).toBe(true)
  kept.call({ action: 'stop', id: kept.list()[0]!.id })
  kept.shutdown()
  const next = make()
  next.resume()
  expect(next.list()).toHaveLength(0)
  expect(JSON.parse(readFileSync(file, 'utf8')).running).toHaveLength(0)
  expect(await until(() => notices.length === 2)).toBe(true)
  expect(notices[1].text).toContain('interrupted')
  expect(readFileSync(join(dir, 'runs'), 'utf8')).toBe('start\nstart\n')
})

test('watch_keep public shell rows share only a label, age and state, including after a match', async () => {
  const { kept, notices, dir } = setup()
  kept.call({ name: '到站', command: 'while ! test -e go; do sleep 0.1; done; echo private; sleep 2', match: 'private' })
  const [job] = kept.list()
  const rows = (shell = true) => watchAgentRows([], { member: 'member', detail: true, job: true, shell, kept: kept.rows() },
    0, [], [], Date.now(), msg => { throw Error(msg) })
  expect(rows(false)).toHaveLength(0)
  expect(rows()).toEqual([{ id: expect.stringMatching(/^keep-/), kind: 'shell', description: '到站', state: 'running',
    started_at: job.started_at, last_activity_at: null }])
  expect(JSON.stringify(rows())).not.toContain(job.id)
  const now = Date.parse(job.started_at) + 3_600_000
  const member = () => memberView({ agent: 'member', background: { agent_details: rows().map(r => ({ ...r,
    what: 'private', result: 'private', last_tool: { name: 'private' } })) } }, now, false)
  expect(rowLine(member().rows[0], now)).toBe('到站　執行中　1 小時前開始')
  expect(JSON.stringify(member())).not.toContain('private')
  writeFileSync(join(dir, 'go'), '')
  expect(await until(() => notices.length === 1)).toBe(true)
  expect(notices[0].text).toContain('private')
  expect(rows()[0].state).toBe('finished')
  expect(JSON.stringify(rows())).not.toContain('private')
})

test('native waits use the watch evaluator, validate scope and honor the per-agent and lifetime limits', async () => {
  const { kept, notices } = setup()
  const wait = { who: 'self', until: 'idle' }, name = '等候'
  for (const bad of [{}, { command: ' ' }, { command: 'true', wait }, { wait, match: 'x' }, { wait: { until: 'done' } },
    { wait: { ...wait, until: 'bogus' } }, { wait, timeout: '0' }, { wait, timeout: '604801s' }])
    expect(() => kept.call({ name, ...bad })).toThrow()
  kept.call({ name, wait })
  expect(await until(() => notices.length === 1)).toBe(true)
  expect(notices[0].text).toContain('matched (exit code 0)')
  expect(notices[0].text).toContain('idle　self')
  const slow = { name, wait: { who: 'self', until: 'changed' } }
  for (let i = 0; i < 19; i++) kept.call(slow)
  kept.call({ ...slow, timeout: '7d' })
  const list = kept.list(), lifetime = (i: number) => Date.parse(list[i].expires_at) - Date.parse(list[i].started_at)
  expect(lifetime(0)).toBe(86400_000)
  expect(lifetime(19)).toBe(7 * 86400_000)
  expect(() => kept.call(slow)).toThrow(/20/)
  kept.call({ action: 'stop', id: list[0].id })
  kept.call(slow)
  expect(kept.list()).toHaveLength(20)
})

test('watch_keep wait preserves the agent-watch timeout snapshot and exit code', async () => {
  const { kept, notices } = setup()
  kept.call({ name: '等變化', wait: { who: 'self', until: 'changed' }, timeout: '1s' })
  expect(await until(() => notices.length === 1, 2000)).toBe(true)
  expect(notices[0].text).toContain('timeout (exit code 2)')
  expect(notices[0].text).toContain('self')
})

test('legacy watches are interrupted once, with a private pending summary surviving another restart', async () => {
  const { kept, make, notices, file, ready, dir } = setup()
  ready(false)
  kept.call({ name: '單次', command: 'echo once >> runs; echo last-line; touch ready; sleep 60' })
  expect(await until(() => existsSync(join(dir, 'ready')))).toBe(true)
  const tailFile = join(dir, 'watch-keep-' + kept.list()[0]!.id + '.tail')
  expect(await until(() => existsSync(tailFile), 2000)).toBe(true)
  expect(statSync(tailFile).mode & 0o777).toBe(0o600)
  kept.shutdown()
  const next = make()
  next.resume(); next.resume()
  expect(next.list()).toEqual([])
  expect(existsSync(tailFile)).toBe(false)
  expect(next.rows()[0]).toMatchObject({ description: '單次', state: 'stopped' })
  expect(JSON.stringify(next.rows())).not.toContain('last-line')
  expect(JSON.parse(readFileSync(file, 'utf8')).pending).toHaveLength(1)
  next.shutdown()
  ready(true)
  const again = make()
  again.resume(); again.resume()
  expect(await until(() => notices.length === 1)).toBe(true)
  expect(notices[0].text).toContain('「單次」interrupted')
  expect(notices[0].text).toContain('last-line')
  expect(readFileSync(join(dir, 'runs'), 'utf8')).toBe('once\n')
})

test('recovery isolates broken rows, clamps clock steps and reports the rejected entries once', async () => {
  const { kept, make, notices, file, ready, dir } = setup()
  kept.shutdown()
  const rejected = join(dir, 'watch-keep.rejected.json')
  writeFileSync(rejected, '[]', { mode: 0o644 })
  const now = Date.now()
  const good = { id: crypto.randomUUID(), name: '繼續', started: now + 5_000, deadline: now + 60_000,
    command: 'touch resumed; sleep 60', rerun_on_restart: true }
  const invalid = { ...good, id: crypto.randomUUID(), name: '不明條件', command: 'touch forbidden', wait: { who: 'self', until: 'idle' } }
  const old = { id: crypto.randomUUID(), text: 'existing result' }
  writeFileSync(file, JSON.stringify({ agent: 'self', running: [invalid, null, good,
    { ...good, id: crypto.randomUUID(), name: '過長', deadline: now + 9 * 86400_000 }, { ...good, command: 'touch duplicate' }],
    pending: [{ id: 'bad', text: 'bad-pending' }, old] }))
  ready(false)
  const next = make()
  next.resume(); next.resume()
  expect(await until(() => existsSync(join(dir, 'resumed')))).toBe(true)
  expect(existsSync(join(dir, 'forbidden'))).toBe(false)
  expect(existsSync(join(dir, 'duplicate'))).toBe(false)
  expect(next.list()).toHaveLength(1)
  expect(Date.parse(next.list()[0]!.started_at)).toBeLessThanOrEqual(Date.now())
  expect(Date.parse(next.list()[0]!.expires_at)).toBe(good.deadline)
  expect(statSync(rejected).mode & 0o777).toBe(0o600)
  const bad = JSON.parse(readFileSync(rejected, 'utf8'))
  expect(bad).toHaveLength(5)
  expect(JSON.stringify(bad)).toContain('forbidden')
  expect(JSON.stringify(bad)).toContain('bad-pending')
  expect(bad.map((r: any) => r.value)).not.toContainEqual(good)
  expect(readFileSync(file, 'utf8')).not.toContain('forbidden')
  expect(readFileSync(file, 'utf8')).not.toContain('bad-pending')
  next.call({ action: 'stop', id: good.id })
  expect(await until(() => JSON.parse(readFileSync(file, 'utf8')).running.length === 0)).toBe(true)
  next.shutdown()
  ready(true)
  const again = make()
  again.resume(); again.resume()
  expect(await until(() => notices.length >= 3)).toBe(true)
  expect(notices[0]).toEqual(old)
  const warnings = notices.filter(n => n.text.includes('watch-keep.rejected.json'))
  expect(warnings).toHaveLength(1)
  expect(warnings[0].text).toContain(invalid.id)
  expect(warnings[0].text).toContain('command 或 wait')
  expect(warnings[0].text).toContain('pending[0]')
  expect(warnings[0].text).toContain('過長')
  expect(warnings[0].text).toContain('重複')
  expect(warnings[0].text).not.toContain('forbidden')
  expect(JSON.parse(readFileSync(rejected, 'utf8'))).toEqual(bad)
})

test('malformed JSON is preserved privately and does not disable new watches', async () => {
  const { kept, make, file, dir, notices } = setup()
  kept.shutdown()
  writeFileSync(file, '{"agent":"self","running":[{"command":"private-broken')
  const next = make()
  next.resume()
  expect(readFileSync(join(dir, 'watch-keep.rejected.json'), 'utf8')).toContain('private-broken')
  expect(notices[0].text).toContain('JSON')
  expect(notices[0].text).not.toContain('private-broken')
  next.call({ name: '修復', command: 'echo ok' })
  expect(await until(() => notices.length === 2)).toBe(true)
  next.shutdown()
  make().resume()
  expect(notices).toHaveLength(2)
})

test('a pending notice survives downtime, expired entries never launch, and another agent cannot adopt the file', async () => {
  const { kept, make, notices, file, ready, dir } = setup()
  ready(false)
  kept.call({ name: '完成', command: 'echo private' })
  expect(await until(() => kept.list().length === 0)).toBe(true)
  kept.shutdown()
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.running.push({ id: crypto.randomUUID(), name: '超時', command: 'touch expired', started: 1000, deadline: 3000 })
  writeFileSync(file, JSON.stringify(state))
  expect(() => make('other')).toThrow()
  ready(true)
  const next = make()
  next.resume(); next.resume()
  expect(await until(() => notices.length === 2)).toBe(true)
  expect(notices[0].text).toContain('private')
  expect(notices[1].text).toContain('timeout')
  expect(existsSync(join(dir, 'expired'))).toBe(false)
  next.shutdown()
  make().resume()
  expect(notices).toHaveLength(2)
})

test('replacing a killed guard preserves the original command and the last exit releases the guard', async () => {
  const { kept, dir, notices } = setup()
  const guard = () => kept['commands']['guard']
  expect(guard()).toBeUndefined()
  kept.call({ name: 'replace', command: 'echo $$ >> runs; while ! test -e done; do sleep 0.1; done; kill -INT $$' })
  expect(await until(() => existsSync(join(dir, 'runs')))).toBe(true)
  const old = guard()!
  old.kill('SIGKILL')
  expect(await until(() => !!guard()?.pid && guard()?.pid !== old.pid)).toBe(true)
  writeFileSync(join(dir, 'done'), '')
  expect(await until(() => !guard() && notices.length === 1)).toBe(true)
  expect(readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n')).toHaveLength(1)
  expect(notices[0].text).toContain('exit code 130')
})

test('natural exit cleans the last stage even after its shell and the first stage have exited', async () => {
  const { kept, dir, notices } = setup()
  const command = `true | (trap '' TERM; echo $$ > born; exec sleep 20) >/dev/null 2>&1 &
    while ! test -e born; do sleep 0.05; done; echo $! > last; exit 7`
  kept.call({ name: 'pipeline', command })
  expect(await until(() => existsSync(join(dir, 'last')))).toBe(true)
  const pid = Number(readFileSync(join(dir, 'last'), 'utf8'))
  const gone = () => { try { process.kill(pid, 0); return false } catch { return true } }
  await Bun.sleep(300)
  expect(gone()).toBe(false)
  expect(await until(gone, 6500)).toBe(true)
  expect(await until(() => notices.length === 1)).toBe(true)
  expect(notices[0].text).toContain('exit code 7')
}, 10_000)

test('20 consecutive starts do not reuse a retiring guard and run directly under the daemon', async () => {
  const { kept, notices } = setup()
  for (let i = 0; i < 20; i++) {
    kept.call({ name: 'short', command: 'if read x; then exit 1; fi; echo "$PPID"' })
    expect(await until(() => notices.length > i, 1500)).toBe(true)
    expect(notices[i].text.endsWith('\n' + process.pid)).toBe(true)
  }
}, 10_000)
