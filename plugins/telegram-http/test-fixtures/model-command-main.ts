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
