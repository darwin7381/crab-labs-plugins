import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileId } from './background-agent-history.ts'
import { clipped } from './children-transcript.ts'
import type { Child } from './children-view.ts'
import { redact } from './duty-officer.ts'
import { isObservationTime } from './onsen-agent-rows.ts'
import { pidAlive } from './onsen-status.ts'

// the plugin keeps up to 50 jobs, each with its whole request (seen: 19 jobs = 94 KB on a trading desk workspace)
const MAX_JSON = 2 * 1024 * 1024

function smallJson(path: string): any {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || !st.size || st.size > MAX_JSON) return null
    const bytes = Buffer.allocUnsafe(st.size)
    if (readSync(fd, bytes, 0, bytes.length, 0) === bytes.length) return JSON.parse(bytes.toString('utf8'))
  } catch { /* absent, replaced or still being written */ }
  finally { if (fd !== undefined) closeSync(fd) }
  return null
}

function directory(path: string): boolean {
  try { return lstatSync(path).isDirectory() } catch { return false }
}

function logActivity(path: string): string | null {
  try { const st = lstatSync(path); return st.isFile() ? st.mtime.toISOString() : null } catch { return null }
}

const firstLine = (v: unknown): string | null => typeof v === 'string' ? v.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? null : null
/** what was asked: the first line of the request's prompt. `summary` starts as the same text and is rewritten with the outcome when the job ends
 *  (codex-companion's state on a Mac mini, 2026-12-12: request {cwd, model, effort, prompt, write, resumeLast, jobId}) */
const asked = (job: any): string | null => firstLine(job?.request?.prompt)

/** the outcome of a finished job: `summary` once it no longer repeats the request, else the first line of jobs/<id>.json's result.rawOutput
 *  (the real file: result {rawOutput, reasoningSummary, status, threadId, touchedFiles}); the older guesses stay as fallbacks */
function resultSummary(job: any, request: string | null): string | null {
  const summary = typeof job?.summary === 'string' ? job.summary.trim() : ''
  const outcome = summary && !(request && request.startsWith(summary.slice(0, 40))) ? summary : null
  return clipped(redact(outcome ?? firstLine(job?.result?.rawOutput) ?? job?.resultSummary ?? job?.result?.summary ?? (typeof job?.result === 'string' ? job.result : null)), 300)
}

function workspaceState(stateRoot: string, root: string): string | null {
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 16)
  const dir = join(stateRoot, basename(root) + '-' + hash)
  if (directory(dir)) return dir
  // A sanitized display name can differ from the basename. Match the workspace digest
  // in directory entries before opening any state, including on machines with namesakes.
  try {
    const match = readdirSync(stateRoot, { withFileTypes: true }).find(e => e.isDirectory() && e.name.endsWith('-' + hash))
    return match ? join(stateRoot, match.name) : null
  } catch { return null }
}

export function readCodexJobs(stateRoot: string, workspace: string, laneBySession: ReadonlyMap<string, string>, cutoff: number): Child[] {
  if (!isAbsolute(workspace)) return []
  const root = resolve(workspace)
  const dir = workspaceState(stateRoot, root)
  if (!dir) return []
  const state = smallJson(join(dir, 'state.json'))
  if (!Array.isArray(state?.jobs)) return []
  const jobsDir = join(dir, 'jobs'), hasFiles = directory(jobsDir)
  const children: Child[] = []
  for (const job of state.jobs) {
    if (job?.workspaceRoot !== root || !fileId(job.id)) continue
    const updated = isObservationTime(job.updatedAt) ? job.updatedAt : null
    const running = job.status === 'running' && Number.isSafeInteger(job.pid) && job.pid > 0 && pidAlive(job.pid)
    if (!running && (!updated || Date.parse(updated) < cutoff)) continue
    const state = running ? 'running' : job.status === 'completed' ? 'finished' : 'ended'
    // The plugin writes jobs/<id>.log. Reconstruct it under the verified directory so a
    // stale logFile from a moved workspace cannot redirect the heartbeat to another job.
    const log = hasFiles ? logActivity(join(jobsDir, job.id + '.log')) : null
    const label = clipped(redact(job.kindLabel), 40) ?? 'job'
    const request = asked(job)
    // the title is the request for the whole life of the job: `summary` alone turned into the outcome at the end, and the row changed its name
    const summary = clipped(redact(request ?? job.summary), 60)
    let result = state === 'finished' ? resultSummary(job, request) : null
    if (state === 'finished' && !result && hasFiles) {
      const detail = smallJson(join(jobsDir, job.id + '.json'))
      if (detail && (detail.workspaceRoot == null || detail.workspaceRoot === root) && (detail.id == null || detail.id === job.id)) {
        result = resultSummary(detail, request)
      }
    }
    children.push({ id: job.id, kind: 'job', parent: laneBySession.get(job.sessionId) ?? 'main', depth: 1,
      title: summary ? 'Codex ' + label + '：' + summary : 'Codex ' + label, title_source: 'description', agent_type: 'codex',
      model: null, tokens: null, state, started_at: isObservationTime(job.startedAt) ? job.startedAt : null,
      last_activity_at: log ?? updated, ended_at: running ? null : updated,
      doing: running && updated ? { kind: 'tool', tool: 'codex', what: clipped(redact(job.phase), 120), since: updated } : null,
      last_text: result })
  }
  return children
}
