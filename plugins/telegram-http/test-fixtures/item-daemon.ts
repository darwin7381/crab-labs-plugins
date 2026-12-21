// Child of the C1 HTTP tests. Both identities live entirely in memory.
import './fixture-guard.mjs'
import { appendFileSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { mock, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import * as identity from '../mesh-identity.ts'
import * as mcpAuth from '../mcp-auth.ts'

import { procFactsFor } from '../lanes-proc.ts'
import { __setProcFacts } from '../lanes.ts'

// The test process is the MCP client in place of a Claude TUI.
const proc = procFactsFor()
__setProcFacts({ ...proc, peerPid: () => process.ppid, argv: pid => pid === process.ppid ? ['claude'] : proc.argv(pid) })

const mesh = { ...identity, readOwnCredential: () => 'test-member', readCredentialFile: () => 'test-member',
  ...(process.env.MAIL_ONSEN === '1' && { cachedCredentialFile: () => () => 'test-member' }) }
const auth = { ...mcpAuth, ensureToken: () => 'test-loopback' }
mock.module('../mesh-identity.ts', () => mesh)
mock.module('../mcp-auth.ts', () => auth)
// The scripted lane talks to the daemon with its in-memory run token. It never consumes an MCP config.
const write = fs.writeFileSync
const writeFileSync: typeof write = (path, data, options) =>
  write(path, /\.mcp\.json\.\d+\.tmp$/.test(String(path)) ? '{}' : data, options)
const fixtureFs = { ...fs, writeFileSync }
mock.module('fs', () => fixtureFs)
if (process.env.C1_COMMAND_FAILURE === '1') {
  const lanes = await import('../lanes.ts')
  spyOn(lanes, 'lanesCommand').mockImplementation(async () => { throw new Error('fixture command failed') })
}
if (process.env.ROAMER_MODE === '1') {
  const lanes = await import('../lanes.ts')
  spyOn(lanes, 'claudePidOf').mockImplementation(req => Number(req.headers['x-test-claude-pid']) || null)
}
if (process.env.C6_SHORT_BUSY === '1') {
  const { RoamerItems } = await import('../roamer-items.ts')
  const tick = RoamerItems.prototype.tick
  const paused = join(process.env.AGENT_WORKSPACE_DIR!, 'pause-transcript-poll')
  spyOn(RoamerItems.prototype, 'tick').mockImplementation(function () {
    if (!existsSync(paused)) tick.call(this)
  })
}
if (process.env.C6_CHOICE_FAILURE === '1') {
  const controls = await import('../channel-bot-control.ts')
  spyOn(controls, 'handleCallbackData').mockImplementation(async () => { throw new Error('fixture choice failed') })
}
if (process.env.C6_ROAMER_MENU === '1') {
  const finder = await import('../session-finder.ts')
  const dir = process.env.AGENT_WORKSPACE_DIR!
  const roamer = await import('../roamer-control.ts')
  roamer.startTakeoverWait('lab-tmux')
  const listing = join(dir, 'lab-target')
  spyOn(finder, 'claudeAgents').mockImplementation(async () => existsSync(listing) ? [JSON.parse(readFileSync(listing, 'utf8'))] : [])
  spyOn(finder, 'findTmuxForPid').mockResolvedValue('lab-tmux')
}
if (process.env.C6_FAST_PROBE === '1') {
  const { TakeMode } = await import('../onsen-take.ts')
  const pause = TakeMode.prototype.pause
  spyOn(TakeMode.prototype, 'pause').mockImplementation(function (reason, ms, level) {
    return pause.call(this, reason, (reason.startsWith('mode probe:') || reason.startsWith('could not start ')) ? 1500 : ms, level)
  })
}
if (process.env.RESTART_CAPTURE) {
  const control = await import('../channel-bot-control.ts')
  const lanes = await import('../lanes.ts')
  spyOn(lanes, 'claudePidOf').mockImplementation(req => Number(req.headers['x-test-claude-pid'] ?? process.ppid) || null)
  spyOn(control, 'restartClaudeTUI').mockImplementation(async (_source, pid, deliberate) => {
    appendFileSync(process.env.RESTART_CAPTURE!, JSON.stringify({ pid, deliberate }) + '\n')
    return 'wrapper requested'
  })
}
if (process.env.C1_MODEL_MAIN === '1') await import('./model-command-main.ts')
function requireLoopback(input: string | URL | Request): void {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname !== '127.0.0.1') throw new Error('test daemon requires a loopback destination')
}
const transport = globalThis.fetch
globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  requireLoopback(input)
  return transport(input, init)
}, transport)
const http = await import('../service-http.ts')
const makeFetch = http.serviceFetch
mock.module('../service-http.ts', () => ({ ...http, serviceFetch(log: Parameters<typeof makeFetch>[0]) {
  const send = makeFetch(log)
  return (input: string | URL, init?: RequestInit) => { requireLoopback(input); return send(input, init) }
} }))
