// run-log-dir.ts — 1.59.36 (Chiron #202729 / #202733; Joey TG sonn:8882, 2026-12-03): where the daemon's screen and Jev logs are written.
//
// Until 1.59.35 they were <workspace>/.lanes/run/{jev-calls,screen-verdicts,screen-exceptions,triage-shadow}.jsonl and screen-questions-<sha>.json:
// inside the agent's own Claude Code workspace. Claude Code lists every file a Bash command's run changed under the cwd (a tool result's
// bashEditDiff) and prints the new lines in the conversation, so the screen reader's own log (「esc to interrupt」, 「verdict: working」) appeared on
// the screen it reads. Elsa (12-02 08:16Z–21:15Z) was judged busy from that text for ten hours and held three of Joey's messages. An ignore rule does
// not stop the listing (Chiron tried .git/info/exclude, 21:18Z); a directory outside the workspace does.
//
// The machine config (~/.config/crab-labs-plugins/env) sets LANES_LOG_ROOT; server.ts then moves this daemon's logs to <LANES_LOG_ROOT>/<agent>/
// at start and leaves a one-line pointer (<lanes dir>/run/log-dir) for the main's hooks, which write jev-calls.jsonl too. Unset (tests, a machine
// without it): <lanes dir>/run as before.
import { join } from 'node:path'

const moved = new Map<string, string>()

/** this daemon's lanes dir writes its screen and Jev logs to `dir` from now on */
export function moveRunLogs(lanesDir: string, dir: string): void { if (lanesDir && dir) moved.set(lanesDir, dir) }

/** the directory the screen and Jev logs of `lanesDir` go to: the moved one, else <lanesDir>/run */
export function runLogDir(lanesDir: string): string { return moved.get(lanesDir) ?? join(lanesDir, 'run') }

/** the pointer file the main's hooks read (main-answered-gate.py, main-summary-gate.py) */
export const LOG_DIR_POINTER = 'log-dir'

/** the moved directory for an agent: <root>/<agent> (an agent name with a path separator or dots only is not used) */
export function agentLogDir(root: string, agent: string): string | null {
  const a = String(agent ?? '').trim()
  if (!root || !a || /[\/\\]/.test(a) || /^\.+$/.test(a)) return null
  return join(root, a)
}
