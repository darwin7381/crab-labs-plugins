// A stand-in for `codex app-server` (stdio JSON-RPC) in the tests: fake-codex.ts runs this when its first argument is app-server.
// Each input's text decides what the "model" does:
//   SLEEP:n   a command that takes n seconds (events before and after)
//   HANG      nothing more happens until the turn is interrupted
//   LIMIT     (or <CODEX_HOME>/LIMIT exists) the turn fails with Codex's usage-limit text
//   NOANSWER  the item is not answered with the answer tool
//   otherwise the item is answered (answer tool → the runner's socket) with "answer to: <its first line>"
// A reminder turn (〔runner：…〕) answers each listed #j… with "late answer"; a wake (｜不用回〕) is not answered.
// As Codex 0.177.3: additionalContext is a set (an entry not in the last set is read after the input's own text), a turn may start from it alone,
// a steer without input is refused, thread/inject_items goes into the turn going on or the history; COMPACT is one contextCompaction item.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LOG = process.env.FAKE_CODEX_LOG
const log = (o: Record<string, unknown>): void => { if (LOG) appendFileSync(LOG, JSON.stringify({ ...o, at: Date.now(), pid: process.pid }) + '\n') }
const args = process.argv.slice(3)
const envArg = args.find(a => a.startsWith('mcp_servers.fleet.env=')) ?? ''
const SOCK = /CODEX_RUNNER_ANSWER_SOCK="([^"]+)"/.exec(envArg)?.[1] ?? ''
const home = process.env.CODEX_HOME ?? '/nonexistent'
// Like the resident CLI, keep the login read at startup even if the link's target is replaced.
let account: string | undefined
try { if (!existsSync(join(home, 'NO-ACCOUNT'))) account = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).tokens?.account_id } catch {}
const limited = (t: string): boolean => account === 'limited' || /\bLIMIT\b/.test(t) || existsSync(join(home, 'LIMIT'))
const send = (m: unknown): void => { process.stdout.write(JSON.stringify(m) + '\n') }
const note = (method: string, params: Record<string, unknown>): void => send({ method, params })
log({ ev: 'app-start', args, sock: SOCK })

let thread = `th-${process.pid}`
let n = 0, threads = 0
type Turn = { id: string; queue: string[]; interrupted: boolean; done: boolean; wrapUp?: boolean }
let active: Turn | null = null
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function reply(to: string, text: string): Promise<void> {
  if (!SOCK) return
  try {
    const r = await fetch('http://runner/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, text }), unix: SOCK } as any)
    log({ ev: 'reply', to, status: r.status, reply: await r.text() })
  } catch (e) { log({ ev: 'reply-error', to, error: String(e) }) }
}
async function answer(to: string, text: string): Promise<void> {
  if (!SOCK) return
  try {
    const r = await fetch('http://runner/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, text }), unix: SOCK } as any)
    log({ ev: 'answer', to, status: r.status, reply: await r.text() })
  } catch (e) { log({ ev: 'answer-error', to, error: String(e) }) }
}
async function run(t: Turn): Promise<void> {
  note('turn/started', { threadId: thread, turn: { id: t.id, status: 'inProgress' } })
  const tags: string[] = []
  while (t.queue.length && !t.interrupted) if (await step(t, t.queue.shift()!, tags) === 'over') return
  t.done = true
  if (active === t) active = null
  if (t.interrupted) { log({ ev: 'interrupted', turn: t.id }); note('turn/completed', { threadId: thread, turn: { id: t.id, status: 'interrupted', error: null } }); return }
  note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'agentMessage', id: `a${++n}`, text: `turn done: ${tags.join(' ')}` } })
  note('turn/completed', { threadId: thread, turn: { id: t.id, status: 'completed', error: null } })
}
/** one input; what was steered in meanwhile is handled between the parts of a long command (as the model sees a steer after its tool call) */
async function step(t: Turn, text: string, tags: string[]): Promise<'ok' | 'over'> {
  {
    note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'userMessage', id: `u${++n}`, content: [{ type: 'text', text }] } })
    if (/^〔runner：你的工具或人格檔更新了/.test(text)) { t.wrapUp = true; log({ ev: 'rollover', turn: t.id }); return 'ok' }   // the member ends this turn soon
    if (/TELLJOEY/.test(text)) await reply('joey', '背景工作做完了')
    const nudge = /^〔runner：#(j\d+)（[^\n]*還沒回他/.exec(text)
    if (nudge) { await reply(`#${nudge[1]}`, '看到提醒了，馬上處理'); return 'ok' }   // the first-reply reminder: the member writes a reply itself
    if (/^〔runner：對話剛被壓縮/.test(text)) return 'ok'
    if (/^〔runner：/.test(text)) {                               // a reminder: each listed one answered late (NEVER: not even then)
      for (const m of text.matchAll(/^- #(j\d+)/gm)) if (!/NEVER/.test(text)) { await answer(`#${m[1]}`, `late answer ${m[1]}`); tags.push(m[1]!) }
      note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'agentMessage', id: `a${++n}`, text: 'reminder handled' } })
      return 'ok'
    }
    if (limited(text)) {
      const m = "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2099 8:41 AM."
      note('error', { threadId: thread, turnId: t.id, error: { message: m }, willRetry: false })
      t.done = true; active = null
      note('turn/completed', { threadId: thread, turn: { id: t.id, status: 'failed', error: { message: m } } })
      return 'over'
    }
    { const t0 = /〔#(j\d+)/.exec(text)?.[1]; if (t0 && /REPLYFIRST/.test(text)) await reply(`#${t0}`, `先回一句：${text.split('\n').slice(1).find(l => l.trim()) ?? ''}`) }
    if (/\bCOMPACT\b/.test(text)) { note('item/started', { threadId: thread, turnId: t.id, item: { type: 'contextCompaction', id: `k${++n}` } }); note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'contextCompaction', id: `k${n}` } }) }
    const s = /SLEEP:(\d+(?:\.\d+)?)/.exec(text)
    if (s) {
      note('item/started', { threadId: thread, turnId: t.id, item: { type: 'commandExecution', id: `c${++n}`, command: `sleep ${s[1]}`, status: 'inProgress' } })
      const end = Date.now() + Number(s[1]) * 1000
      while (Date.now() < end && !t.interrupted && !t.wrapUp) {
        await sleep(50)
        while (t.queue.length && !t.interrupted) if (await step(t, t.queue.shift()!, tags) === 'over') return 'over'
      }
      note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'commandExecution', id: `c${n}`, command: `sleep ${s[1]}`, status: 'completed', exitCode: 0, aggregatedOutput: '' } })
    }
    if (/\bHANG\b/.test(text)) while (!t.interrupted) await sleep(50)
    if (t.interrupted) return 'ok'
    const tag = /〔#(j\d+)/.exec(text)?.[1]
    if (tag) {
      tags.push(tag)
      const first = text.split('\n').slice(1).find(l => l.trim()) ?? ''
      if (!/｜不用回〕/.test(text) && !/NOANSWER/.test(text)) await answer(`#${tag}`, `answer to: ${first}`)
    }
    note('item/started', { threadId: thread, turnId: t.id, item: { type: 'agentMessage', id: `a${++n}`, text: '' } })
    note('item/completed', { threadId: thread, turnId: t.id, item: { type: 'agentMessage', id: `a${n}`, text: `handled ${tag ?? '?'}` } })
    await sleep(30)
  }
  return 'ok'
}
let ctx: Record<string, string> = {}
/** the input's own text, then what the context set brings that it did not have (no set sent: the one there stays) */
const textOf = (p: any): string => {
  const next = p.additionalContext as Record<string, { value: string }> | undefined
  const fresh = Object.entries(next ?? {}).filter(([k, v]) => ctx[k] !== v.value).map(([, v]) => v.value)
  if (next) { ctx = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.value])); log({ ev: 'context', keys: Object.keys(next) }) }
  return [...(p.input ?? []).filter((i: any) => i.type === 'text').map((i: any) => i.text), ...fresh].join('\n')
}

const rollout = (id: string): string => join(process.env.CODEX_HOME ?? '/tmp', `rollout-${id}.jsonl`)
let buf = ''
process.stdin.on('data', d => {
  buf += d.toString()
  let i: number
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (m.id === undefined) continue
    const p = m.params ?? {}
    const ok = (result: unknown): void => send({ id: m.id, result })
    const bad = (message: string): void => send({ id: m.id, error: { code: -32600, message } })
    switch (m.method) {
      case 'initialize': ok({ userAgent: 'fake-app-server' }); break
      case 'thread/start': if (threads++) thread = `th-${process.pid}-${threads}`; log({ ev: 'thread', method: m.method, cwd: p.cwd, sandbox: p.sandbox, approval: p.approvalPolicy }); ok({ thread: { id: thread } }); break
      case 'thread/resume':
        log({ ev: 'thread', method: m.method, id: p.threadId })
        if (String(p.threadId).startsWith('gone')) { bad(`no rollout found for thread id ${p.threadId}`); break }
        threads++; thread = p.threadId; ok({ thread: { id: thread } }); break
      case 'thread/compact/start': {                             // its own turn, one contextCompaction item, a line in the rollout
        const id = `turn-${++n}`
        log({ ev: 'compact', id: p.threadId })
        ok({})
        if (existsSync(join(process.env.CODEX_HOME ?? '/nonexistent', 'NOCOMPACT'))) { note('turn/started', { threadId: p.threadId, turn: { id } }); note('turn/completed', { threadId: p.threadId, turn: { id, status: 'failed', error: { message: 'no' } } }); break }
        const u = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
        const history = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'permissions' }] }, u('# AGENTS.md instructions for /x'), u('〔#j1｜背景工作叫醒 w-1「舊的」｜01:00Z｜不用回〕\n尾巴'),
          u('〔#j2｜joey 的訊息（對話 7001）｜01:00Z｜先用 reply〕\n他說的'), u('〔#j3｜scheduler 的排程 Call 5｜01:00Z｜x〕\n排程'), u('〔#j4｜nestor 的呼叫 Call 6｜01:00Z｜x〕\n放行'), { type: 'compaction', encrypted_content: 'SUMMARY' }]
        appendFileSync(rollout(p.threadId), JSON.stringify({ timestamp: 't', ordinal: 1, type: 'compacted', payload: { replacement_history: history } }) + '\n' + JSON.stringify({ timestamp: 't', type: 'event_msg', payload: {} }) + '\n')
        note('turn/started', { threadId: p.threadId, turn: { id } })
        setTimeout(() => { note('item/completed', { threadId: p.threadId, turnId: id, item: { type: 'contextCompaction', id: `k${++n}` } }); note('turn/completed', { threadId: p.threadId, turn: { id, status: 'completed', error: null } }) }, 100)
        break
      }
      case 'thread/read': appendFileSync(rollout(p.threadId), ''); ok({ thread: { id: p.threadId, path: rollout(p.threadId) } }); break
      case 'turn/start': {
        const users = (p.input ?? []).filter((i: any) => i.type === 'text').map((i: any) => i.text).join('\n')
        if (active && !active.done && !p.input?.length) { bad('input must not be empty'); break }
        const text = textOf(p)
        if (active && !active.done) { active.queue.push(text); log({ ev: 'steer', via: 'start', text, turn: active.id }); ok({ turn: { id: active.id, status: 'inProgress' } }); break }
        const t: Turn = { id: `turn-${++n}`, queue: [text], interrupted: false, done: false }
        active = t
        log({ ev: 'turn-start', text, user: users, turn: t.id, thread: p.threadId })
        ok({ turn: { id: t.id, status: 'inProgress' } })
        void run(t)
        break
      }
      case 'turn/steer': {
        if (!active || active.done) { bad('no active turn to steer'); break }
        if (p.expectedTurnId !== active.id) { bad(`expected active turn id \`${p.expectedTurnId}\` but found \`${active.id}\``); break }
        if (!p.input?.length) { bad('input must not be empty'); break }
        const text = textOf(p)
        active.queue.push(text)
        log({ ev: 'steer', text, user: (p.input ?? []).filter((i: any) => i.type === 'text').map((i: any) => i.text).join('\n'), turn: active.id })
        ok({ turnId: active.id })
        break
      }
      case 'thread/inject_items': {
        const items = (p.items ?? []).map((i: any) => i.item ?? i)
        const text = items.map((i: any) => i.output ?? (i.content ?? []).map((c: any) => c.text).join('\n')).join('\n')
        const into = active && !active.done && !existsSync(join(process.env.CODEX_HOME ?? '/nonexistent', 'FINISHING')) ? active : null
        if (into) into.queue.push(text)                          // FINISHING: the turn is ending: Codex records it in the history and says ok all the same
        log({ ev: 'inject', text, roles: items.map((i: any) => i.role ?? i.type), turn: into?.id ?? null, thread: p.threadId })
        ok({})
        break
      }
      case 'turn/interrupt':
        log({ ev: 'interrupt', turn: p.turnId })
        if (active && active.id === p.turnId) active.interrupted = true
        ok({})
        break
      case 'account/read': log({ ev: 'account', loaded: !!account }); ok({ account: account ? { type: 'chatgpt' } : null }); break
      case 'account/rateLimits/read': {
        const lim = limited('')
        log({ ev: 'quota', limited: lim })
        const answer = () => ok({ ordinaryUsageAllowed: !lim, rateLimits: { primary: { usedPercent: lim ? 100 : 10 } } })
        const ready = (): void => { if (existsSync(join(home, 'HOLD-QUOTA'))) setTimeout(ready, 10); else answer() }
        ready()
        break
      }
      default: bad(`fake-app-server: ${m.method} not known`)
    }
  }
})
process.stdin.on('end', () => process.exit(0))
