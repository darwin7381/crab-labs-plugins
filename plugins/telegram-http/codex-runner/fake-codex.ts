#!/usr/bin/env bun
// A stand-in for `codex exec` in codex-runner.test.ts (no model call). It reads the argv the runner builds, records it (FAKE_CODEX_LOG, one JSON line
// per start and per end), prints --json events like codex 0.169 (thread.started with the session id, turn.started, item.completed, turn.completed /
// turn.failed), writes the last message to -o, and does what the prompt asks:
//   IMG:<name>   write a small PNG named <name> in the folder        BIG:<name>   write a file of FAKE_CODEX_BIG bytes
//   MANY:<n>     write n small files                                SLEEP:<s>    take s seconds
//   FAIL         40 lines of stderr, turn.failed, exit 3            HANG         never end (SIGTERM ends it)
//   HANGHARD     never end, SIGTERM ignored (only SIGKILL ends it)  NOLAST       no -o file
//   KID          leave a `sleep 30` behind in its process group and end (its pid in the log)
//   NOTES:<n>    n commentary messages (phase commentary) 0.4 s apart, before the rest
//   TMUX:<a,b,…> run `tmux a b …` through PATH (the runner's shim; logged)   TMUXSOCK:<name>  leave a unix socket <TMUX_TMPDIR>/tmux-<uid>/<name>
//   NOREPLY      the last message starts with the line 不回信…          NOREPLYBOLD  …with **不回信**：… (WO-240, a mail run)
//   LIMIT        an error event and turn.failed with Codex's usage-limit text (try again at Dec 27th, 2099 8:41 AM), exit 1
//   LIMIT_ONCE   the same refusal on a new session only, so the retry can complete
//   WAKERUN:<s>  `codex-wake run --label bg -- "sleep <s>; echo done > <folder>/bg.out"` through PATH (CODEX_RUNNER_WAKE=1; logged)
// FAKE_CODEX_LIVE: a folder holding one file per running fake (the test counts them).
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { appendFileSync, existsSync, fstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
if (argv.includes('--ephemeral')) {
  appendFileSync(process.env.FAKE_CODEX_LOG!, JSON.stringify({ ev: 'probe', argv }) + '\n')
  if (argv.includes('fake-slow')) await Bun.sleep(400)
  if (argv.includes('fake-incomplete')) process.exit(0)
  if (argv.includes('fake-walled') && !existsSync(join(process.env.CODEX_HOME!, 'restored'))) {
    console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached' } }))
    process.exit(1)
  }
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }))
  console.log(JSON.stringify({ type: 'turn.completed' }))
  process.exit(0)
}
let dir = '', out = '', resume: string | null = null, text = ''
const images: string[] = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!
  if (a === '--') { text = argv.slice(i + 1).join(' '); break }
  if (a === '-C') dir = argv[++i]!
  else if (a === '-o') out = argv[++i]!
  else if (a === '-i') images.push(argv[++i]!)
  else if (a === '-s') i++
  else if (a === 'resume') resume = argv[++i]!
}
const log = (o: Record<string, unknown>): void => { if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(o) + '\n') }
let stdinNull = false
try { stdinNull = fstatSync(0).rdev === statSync('/dev/null').rdev } catch {}
const live = process.env.FAKE_CODEX_LIVE
let liveNow = 0
if (live) { mkdirSync(live, { recursive: true }); writeFileSync(join(live, String(process.pid)), ''); liveNow = readdirSync(live).length }
const session = resume ?? `sess-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
log({ ev: 'start', pid: process.pid, cwd: process.cwd(), argv, dir, out, resume, images, text, stdin_null: stdinNull, live: liveNow, at: Date.now(),
  codex_home: process.env.CODEX_HOME ?? null, home: process.env.HOME ?? null,
  runner_env: Object.keys(process.env).filter(k => /^(CODEX_RUNNER_|ONSEN_)/.test(k) && k !== 'CODEX_RUNNER_TMUX_LABEL'),
  tmux_tmpdir: process.env.TMUX_TMPDIR ?? null, tmpdir: process.env.TMPDIR ?? null, tmux: process.env.TMUX ?? null, tmux_pane: process.env.TMUX_PANE ?? null,
  tmux_label: process.env.CODEX_RUNNER_TMUX_LABEL ?? null, path0: (process.env.PATH ?? '').split(':')[0] })
const done = (code: number): never => {
  if (live) rmSync(join(live, String(process.pid)), { force: true })
  log({ ev: 'end', pid: process.pid, code, at: Date.now() })
  process.exit(code)
}
if (text.includes('STARTUP_REFUSAL')) {
  console.error('ERROR: HTTP 429 Too Many Requests. PRIVATE_DETAIL. Retry in 2 minutes')
  done(1)
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: session }))
console.log(JSON.stringify({ type: 'turn.started' }))
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex')

async function main(): Promise<void> {
  if (/\bHANGHARD\b/.test(text)) { process.on('SIGTERM', () => {}); await new Promise(() => setInterval(() => {}, 1000)) }
  if (/\bHANG\b/.test(text)) { process.on('SIGTERM', () => done(143)); await new Promise(() => setInterval(() => {}, 1000)) }
  // STRAY: a process in its own group whose command line names this folder (Call 1197's probe): the runner's group kill misses it
  if (/\bSTRAY\b/.test(text)) {
    writeFileSync(join(dir, 'stray.js'), 'setInterval(() => {}, 1000)\n')
    const k = spawn(process.execPath, [join(dir, 'stray.js')], { stdio: 'ignore', detached: true }); k.unref(); log({ ev: 'stray', pid: process.pid, stray: k.pid })
  }
  if (text.includes('DELAY_WALL') && !resume) {
    await Bun.sleep(text.includes('LATE') ? 1100 : 350)
    console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'refused' } }))
    done(0)
  }
  if (/\bLIMIT\b/.test(text) || (!resume && /\bLIMIT_ONCE\b/.test(text))) {
    const m = "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2099 8:41 AM."
    console.log(JSON.stringify({ type: 'error', message: m })); console.log(JSON.stringify({ type: 'turn.failed', error: { message: m } }))
    done(1)
  }
  { const wr = /WAKERUN:(\d+(?:\.\d+)?)/.exec(text)
    if (wr) { const r = spawnSync('codex-wake', ['run', '--label', 'bg', '--', `sleep ${wr[1]}; echo done > ${dir}/bg.out`], { encoding: 'utf8' }); log({ ev: 'wakerun', status: r.status, out: r.stdout, err: r.stderr }) } }
  if (/\bKID\b/.test(text)) { const k = spawn('sleep', ['30'], { stdio: 'ignore' }); k.unref(); log({ ev: 'kid', pid: process.pid, kid: k.pid }) }
  if (resume && process.env.FAKE_CODEX_RESUME_SLEEP) await new Promise(r => setTimeout(r, Number(process.env.FAKE_CODEX_RESUME_SLEEP) * 1000))
  // CALLOUT:<id>:<to>  a command whose output is Onsen's /send answer for a Call <id> to <to> (Codex calling a peer from inside its run)
  for (const m of text.matchAll(/CALLOUT:(\w+):([\w-]+)/g))
    console.log(JSON.stringify({ type: 'item.completed', item: { id: `cmd_${m[1]}`, type: 'command_execution', command: 'bun -e send', exit_code: 0,
      aggregated_output: `200 ${JSON.stringify({ results: [{ to: m[2], seq: 1, duplicate: false, call_id: m[1], pulling: true }] })}` } }))
  // NOTES:<n>  n commentary messages (agent_message phase commentary), 0.4 s apart, before anything else
  const notes = /NOTES:(\d+)/.exec(text)
  if (notes) for (let i = 1; i <= Number(notes[1]); i++) {
    console.log(JSON.stringify({ type: 'item.completed', item: { id: `note_${i}`, type: 'agent_message', phase: 'commentary', text: `step ${i} done` } }))
    await new Promise(r => setTimeout(r, 400))
  }
  const sl = /SLEEP:(\d+(?:\.\d+)?)/.exec(text)
  if (sl) await new Promise(r => setTimeout(r, Number(sl[1]) * 1000))
  if (/\bFAIL\b/.test(text)) {
    for (let i = 1; i <= 40; i++) console.error(`boom line ${i}`)
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'the model said no' } }))
    done(3)
  }
  for (const m of text.matchAll(/IMG:([\w.-]+)/g)) writeFileSync(join(dir, m[1]!), PNG)
  for (const m of text.matchAll(/BIG:([\w.-]+)/g)) writeFileSync(join(dir, m[1]!), Buffer.alloc(Number(process.env.FAKE_CODEX_BIG ?? 2048), 7))
  // COMMIT:<file>  write <file> in ./repo and commit it there (a #dev item's clone)
  for (const m of text.matchAll(/COMMIT:([\w.-]+)/g)) {
    const repo = join(dir, 'repo')
    writeFileSync(join(repo, m[1]!), `made by fake codex ${m[1]}\n`)
    spawnSync('git', ['add', m[1]!], { cwd: repo })
    spawnSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-q', '-m', `add ${m[1]}`], { cwd: repo })
  }
  for (const m of text.matchAll(/TMUX:([\w,./-]+)/g)) {
    const r = spawnSync('tmux', m[1]!.split(','), { encoding: 'utf8', env: process.env })
    log({ ev: 'tmux', args: m[1]!.split(','), status: r.status, error: r.error ? String(r.error) : null })
  }
  for (const m of text.matchAll(/TMUXSOCK:([\w.-]+)/g)) {
    const d = join(process.env.TMUX_TMPDIR ?? '/nonexistent', `tmux-${process.getuid?.() ?? 0}`)
    mkdirSync(d, { recursive: true, mode: 0o700 })
    const path = join(d, m[1]!)
    await new Promise<void>(res => createServer().listen(path, () => res()))
    log({ ev: 'tmuxsock', path })
  }
  const many = /MANY:(\d+)/.exec(text)
  if (many) for (let i = 1; i <= Number(many[1]); i++) writeFileSync(join(dir, `f${String(i).padStart(2, '0')}.txt`), `file ${i}`)
  // NOREPLY / NOREPLYBOLD (WO-240): the last message's first line declines a mail's reply (plain, or in markdown bold)
  const lead = /\bNOREPLYBOLD\b/.test(text) ? '**不回信**：這封是通知\n' : /\bNOREPLY\b/.test(text) ? '不回信（這封不用回）\n' : ''
  const answer = `${lead}answer to: ${text.split('\n')[0]} | session=${session} | resumed=${resume ? 'yes' : 'no'} | images=${images.length}`
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer } }))
  if (!/\bNOLAST\b/.test(text) && out) writeFileSync(out, (process.env.FAKE_CODEX_ANSWER ?? '') + answer)
  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }))
  done(0)
}
void main()
