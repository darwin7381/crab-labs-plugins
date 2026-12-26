// pane-look.ts — WO-168 stage two (Chiron's ticket; Joey TG chiron:2515 「不要補丁式」, 2520): the ONE capture of this daemon's own pane. Every reader in
// the daemon that judges the main's state takes its screen from here (the status record's screen layer, the duty officer, the busy checks before a
// Telegram command), so the pane is read in one place, by one tmux run, and every look also feeds the record:
//
//   one tmux client run   display-message (foreground command, copy mode, path, pane height) ; capture-pane -p -e -S -<scrollback>
//                         -e keeps the escapes: dim text in the input box is Claude Code's suggestion, not typed (detail.input_typed). The plain text
//                         (escapes stripped) of the last pane_height rows is what `capture-pane -p` gives: what the record reads. The scrollback (60
//                         rows, the duty officer's model bundle, `capture -S -60` until now) comes in the same run
//   single flight         readers that ask at the same moment share one run; fresh(maxAgeMs) gives the last look when it is recent enough
//   listeners             every look is handed to the status record (screen-status.ts ScreenStatus.sample), whoever asked for it
//
// Roamer panes are not read here (Chiron 05:24:56Z: the record is not extended to them; their readers stay as they are).
import { tmuxTarget } from './tmux-target.ts'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { procFactsFor } from './lanes-proc.ts'

export type PaneLook = {
  /** when the capture was started (ms) */
  at: number
  /** this reader's look number (a listener sees each look once) */
  seq: number
  /** pane_current_command, pane_in_mode, pane_current_path */
  cmd: string; inMode: boolean; path: string
  paneId?: string; panePid?: number; sessionName?: string; width?: number; synchronized?: boolean
  /** the visible rows, escapes stripped: `capture-pane -p` */
  visible: string
  /** the visible rows as captured, with escapes */
  visibleAnsi: string
  /** the scrollback rows taken and the visible rows, escapes stripped: `capture-pane -p -S -<n>` */
  text: string
}
export type Snap = Omit<PaneLook, 'at' | 'seq'>

// what tmux -e emits: SGR and other CSI sequences, OSC 8 hyperlinks (ended by BEL or ST), charset switches
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const CSI = /\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/g
const ESC2 = /\x1b[()*+][0-9A-Za-z]|\x1b[=>78]/g
export function stripAnsi(s: string): string { return String(s ?? '').replace(OSC, '').replace(CSI, '').replace(ESC2, '') }

/** the capture's text split at its last `height` rows: the scrollback above, the visible rows below. capture-pane prints every visible row (trailing
 *  empty rows too), so the visible part is the last `height` lines of its output */
export function splitVisible(out: string, height: number): { scrollback: string; visible: string } {
  const rows = out.replace(/\n$/, '').split('\n')
  const h = Number.isFinite(height) && height > 0 ? Math.min(height, rows.length) : rows.length
  return { scrollback: rows.slice(0, rows.length - h).join('\n'), visible: rows.slice(rows.length - h).join('\n') }
}

/** one look at `tmux` in ONE tmux client run; null when the pane cannot be read. `-u`: a launchd daemon has no UTF-8 locale (the duty officer's note).
 *  `socket` (tests): the private tmux server's socket (`-S`); the daemon itself uses the default resolution. Killed (SIGKILL) at timeoutMs */
export function snapPaneLook(tmux: string, o: { scrollback?: number; timeoutMs?: number; socket?: string } = {}): Promise<Snap | null> {
  const scrollback = o.scrollback ?? 60, timeoutMs = o.timeoutMs ?? 3000
  const pre = o.socket ? ['-S', o.socket] : []
  const target = tmuxTarget(tmux)
  const argv = [...pre, '-u', 'display-message', '-p', '-t', target, '#{pane_current_command}\t#{pane_in_mode}\t#{pane_current_path}\t#{pane_height}\t#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_width}\t#{synchronize-panes}', ';',
    'capture-pane', '-p', '-e', ...(scrollback > 0 ? ['-S', `-${scrollback}`] : []), '-t', target]
  return new Promise(resolve => {
    let out = '', done = false
    let p: ReturnType<typeof spawn>
    try { p = spawn('tmux', argv, { stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return resolve(null) }
    const end = (v: Snap | null) => { if (!done) { done = true; clearTimeout(t); resolve(v) } }
    const t = setTimeout(() => { try { p.kill('SIGKILL') } catch {}; end(null) }, timeoutMs)
    p.stdout?.on('data', (b: Buffer) => { out += b.toString('utf8') })
    p.on('error', () => end(null))
    p.on('close', code => {
      if (code !== 0) return end(null)
      const i = out.indexOf('\n')
      if (i < 0) return end(null)
      const head = out.slice(0, i).split('\t')
      if (head.length < 4) return end(null)
      const h = parseInt(head[3]!, 10)
      const ansi = splitVisible(out.slice(i + 1), h)
      end({ cmd: head[0]!.trim(), inMode: head[1] === '1', path: head[2] ?? '',
        ...(head[4] ? { paneId: head[4], panePid: Number(head[5]), sessionName: head[6], width: Number(head[7]), synchronized: head[8] === '1' } : {}), visibleAnsi: ansi.visible, visible: stripAnsi(ansi.visible),
        text: stripAnsi(ansi.scrollback ? `${ansi.scrollback}\n${ansi.visible}` : ansi.visible) })
    })
  })
}

export type ModelMain = { sessionId: string; pid: number; transcript: string; paneId?: string; busy?: boolean }
const execTmux = promisify(execFile)

export const SYNC_INPUT = '這一格開著同步輸入，沒送'

/** Bind the registered Claude PID to the pane process (possibly its parent shell).
 * Pane numbers are local to a tmux server. Recheck the session and PID on each capture. */
export class MainPaneBinding {
  private pin: { mainPid: number; sid: string; id: string; pid: number } | null = null
  private readonly processes = procFactsFor()
  constructor(private tmux: string, private socket?: string) {}

  async sendKeys(pane: string, ...keys: string[]): Promise<void> {
    // The format and send run in the target tmux server. A change after capture must also block a confirmation or cursor key.
    const target = tmuxTarget(pane)
    const quoted = [target, ...keys].map(arg => "'" + arg.replaceAll("'", "'\\''") + "'")
    const args = this.socket ? ['-S', this.socket] : []
    const { stdout } = await execTmux('tmux', [...args, 'if-shell', '-F', '-t', target, '#{==:#{synchronize-panes},0}',
      'send-keys -t ' + quoted.join(' '), 'display-message -p synchronize-panes'], { timeout: 3000 })
    if (stdout.trim() === 'synchronize-panes') throw new Error(SYNC_INPUT)
  }

  async look(main: ModelMain): Promise<Snap | null> {
    if (!this.tmux) return null
    let pin = this.pin
    if (!pin || pin.sid !== main.sessionId || pin.mainPid !== main.pid || (main.paneId && main.paneId !== pin.id)) {
      pin = this.pin = null
      let listing: string
      try {
        const args = this.socket ? ['-S', this.socket] : []
        const result = await execTmux('tmux', [...args, '-u', 'list-panes', '-s', '-t', tmuxTarget(this.tmux), '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}'], {timeout:3000})
        listing = result.stdout
      } catch { return null }
      const panes = new Map<number, string>()
      for (const line of listing.trimEnd().split('\n')) {
        const [name, id, pid] = line.split('\t')
        if (name === this.tmux && /^%\d+$/.test(id) && /^\d+$/.test(pid) && (!main.paneId || main.paneId === id)) panes.set(Number(pid), id)
      }
      if (!panes.size) return null
      let pid: number | null = main.pid
      for (let depth = 0; pid && pid > 1 && depth < 24; depth++) {
        const id = panes.get(pid)
        if (id) { pin = { mainPid: main.pid, sid: main.sessionId, id, pid }; break }
        pid = this.processes.parentPid(pid)
      }
      if (!pin || pin.sid !== main.sessionId || pin.mainPid !== main.pid || !panes.has(pin.pid)) return null
      this.pin = pin
    }
    // Keep recent scrollback in text so an old receipt scrolling off the visible pane
    // can still be distinguished from a second identical receipt.
    const snap = await snapPaneLook(pin.id, { socket: this.socket })
    if (snap?.paneId !== pin.id || snap.panePid !== pin.pid || snap.sessionName !== this.tmux) {
      this.pin = null
      return null
    }
    return snap
  }
}

/** the daemon's own pane, read in one place. look(): a capture now (callers at the same moment share it); fresh(maxAgeMs): the last look when it is at
 *  most that old, else a capture now; every look goes to the listeners */
export class PaneReader {
  private lastLook: PaneLook | null = null
  private inflight: { at: number; p: Promise<PaneLook | null> } | null = null
  private seq = 0
  private readonly listeners: Array<(l: PaneLook | null) => void> = []
  constructor(readonly tmux: string, private readonly snap: () => Promise<Snap | null>, private readonly now: () => number = Date.now) {}
  onLook(fn: (l: PaneLook | null) => void): void { this.listeners.push(fn) }
  last(): PaneLook | null { return this.lastLook }
  look(): Promise<PaneLook | null> {
    if (this.inflight) return this.inflight.p
    const at = this.now()
    const p = (async () => {
      let s: Snap | null = null
      try { s = await this.snap() } catch { s = null }
      const l = s ? { ...s, at, seq: ++this.seq } : null
      if (l) this.lastLook = l
      for (const fn of this.listeners) { try { fn(l) } catch {} }
      return l
    })()
    this.inflight = { at, p }
    void p.finally(() => { if (this.inflight?.p === p) this.inflight = null })
    return p
  }
  /** the last look if it was taken at most maxAgeMs ago; a capture already on its way that started within that window; else a capture now */
  async fresh(maxAgeMs: number): Promise<PaneLook | null> {
    const now = this.now()
    if (this.lastLook && now - this.lastLook.at <= maxAgeMs) return this.lastLook
    if (this.inflight && now - this.inflight.at <= Math.max(maxAgeMs, 0)) return this.inflight.p
    if (this.inflight) await this.inflight.p.catch(() => null)
    return this.look()
  }
}
