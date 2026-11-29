import { appendFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const OPEN_WORK_REMINDER = '這一則要你做的事，收下時就開成 Task；收工時程式會照這份清單檢查。'

type TaskState = { id: string | number; status: string; blocked_on: unknown; next_check: unknown }
type OpenTask = { state: TaskState; subject: string }

/** A Stop uses one complete list. A bad member invalidates the read even if other files were actionable. */
function readOpenTasks(list: string, now: number): OpenTask[] {
  if (!list || list === '.' || list === '..' || /[/\\\0]/.test(list)) throw Error('invalid task list ID')
  const dir = join(homedir(), '.claude', 'tasks', list)
  if (!lstatSync(dir).isDirectory()) throw Error('invalid task list directory')
  const open: OpenTask[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json')) continue
    if (!entry.isFile()) throw Error(`invalid task file ${entry.name}`)
    const task = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'))
    if ((typeof task?.id !== 'string' && typeof task?.id !== 'number') || typeof task.subject !== 'string' || typeof task.status !== 'string') {
      throw Error(`invalid Task in ${entry.name}`)
    }
    if (task.metadata != null && (typeof task.metadata !== 'object' || Array.isArray(task.metadata))) {
      throw Error(`invalid Task metadata in ${entry.name}`)
    }
    if (task.status !== 'pending' && task.status !== 'in_progress') continue
    const { blocked_on = null, next_check = null } = task.metadata ?? {}
    const due = typeof next_check === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/i.test(next_check) && Date.parse(next_check) < now
    if (blocked_on != null && !due) continue
    open.push({ state: { id: task.id, status: task.status, blocked_on, next_check }, subject: task.subject })
  }
  return open.sort((a, b) => String(a.state.id).localeCompare(String(b.state.id), 'en', { numeric: true }))
}

/** One instance per opted-in main daemon. Only the hook's final Stop confirms that the other gates let a retry through. */
export class OpenWorkStop {
  private last?: { session: string; list: string; tasks: TaskState[] }
  private release?: { session: string; prompt: string; open: TaskState['id'][] }

  constructor(private agent: string, private stateDir: string, private backgroundRunning: (session: string) => boolean,
    private warn: (message: string) => void) {}

  check(session: string, list: string, prompt: string, active: boolean): string | undefined {
    this.release = undefined
    let open: OpenTask[]
    try { open = readOpenTasks(list, Date.now()) } catch (e) {
      // No list yet (four of the seven mains had none on 11-29): nothing to check, and no warn on every Stop.
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return
      this.warn(`open-work-stop: cannot read Tasks for ${JSON.stringify(list)}: ${e instanceof SyntaxError ? 'invalid JSON' : e}`)
      return
    }
    if (!open.length || this.backgroundRunning(session)) return
    const snapshot = { session, list, tasks: open.map(t => t.state) }
    if (active && isDeepStrictEqual(this.last, snapshot)) {
      this.release = { session, prompt, open: open.map(t => t.state.id) }
      return
    }
    this.last = snapshot
    const names = open.map(t => `#${t.state.id} ${Array.from(t.subject.replace(/\s+/g, ' ').trim()).slice(0, 60).join('')}`)
    return `你手上還有 ${open.length} 件現在就能做：${names.join('、')}。接著做下一件。真的在等別人或外部事件的（等 Joey、等資料累積、等開盤），在那一件的 metadata 寫 blocked_on（who／since／action_to_unblock）和 next_check（什麼時候再看，ISO 時間），收工檢查就放行。自己選擇晚點再做的不算在等。`
  }

  stopped(session: string, prompt: string): void {
    if (!this.release || this.release.session !== session || this.release.prompt !== prompt) return
    const row = { at: new Date().toISOString(), agent: this.agent, open: this.release.open, session }
    this.release = undefined
    try { appendFileSync(join(this.stateDir, 'open-work-stops.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 }) }
    catch (e) { this.warn(`open-work-stop: cannot append open-work-stops.jsonl: ${e}`) }
  }
}
