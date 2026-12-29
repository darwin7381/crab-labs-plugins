// The receipt/redelivery tests need a live main that acknowledges a switch and
// then refuses to type into an existing draft. All delivery still goes through the daemon.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Registry } from '../onsen-status.ts'
import { MainPaneBinding, stripAnsi } from '../pane-look.ts'

const visibleAnsi = readFileSync(join(import.meta.dir, 'wo168/cc-03-typed.ansi'), 'utf8')
const visible = stripAnsi(visibleAnsi)
Registry.prototype.lookupModelMain = expected => ({ sessionId: expected ?? 'main', pid: process.pid, status: 'idle' })
MainPaneBinding.prototype.look = async () => ({ cmd: '2.1.332', paneId: '%7', path: '.', inMode: false, visible, visibleAnsi, text: visible })

// Hold the pane in compaction until interrupted. The real take pump, timer,
// command handler, pane parser and result reader run in this child.
if (process.env.C1_COMPACT === '1') {
  const { appendFileSync } = await import('node:fs')
  const root = process.env.AGENT_WORKSPACE_DIR!
  let sessionId = 'main', running = false
  const idle = readFileSync(join(import.meta.dir, 'wo168/cc-02-idle.ansi'), 'utf8')
  const busy = ['Compacting conversation…', '─'.repeat(70), '❯ ', '─'.repeat(70), 'esc to interrupt'].join('\n')
  Registry.prototype.lookupModelMain = () => ({ sessionId, pid:process.pid, status:'idle' })
  MainPaneBinding.prototype.look = async () => {
    const visibleAnsi = running ? busy : idle, visible = stripAnsi(visibleAnsi)
    return { cmd:'2.1.332', paneId:'%7', path:root, inMode:false, visible, visibleAnsi, text:visible }
  }
  MainPaneBinding.prototype.sendKeys = async (_id,...keys) => {
    appendFileSync(join(root, 'pane-hits'), keys.join(' ') + '\n')
    if (keys[0] === '/compact') running = true
    if (keys[0] === 'Escape') running = false
    if (keys[0] === '/clear') sessionId = 'fresh'
  }
}
