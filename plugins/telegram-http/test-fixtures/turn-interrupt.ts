import { appendFileSync } from 'node:fs'

/** The two main-transcript marker shapes observed on Claude Code 2.1.322 and 2.1.332. */
export function interruptRow(sessionId: string, promptId: string, tool = false) {
  return { sessionId, promptId, type: 'user', isSidechain: false, interruptedMessageId: 'msg_interrupted',
    ...(tool ? {} : { rowSource: 'harness' }), message: { role: 'user', content: [
      { type: 'text', text: tool ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]' },
    ] } }
}
export function appendRow(path: string, row: unknown): void { appendFileSync(path, JSON.stringify(row) + '\n') }

// The duration has no promptId. Its parent links it to the Stop summary.
export function finishedTurn(sessionId: string, promptId: string) {
  return [
    { sessionId, promptId, type: 'assistant', uuid: 'reply', message: { stop_reason: 'end_turn' } },
    { sessionId, type: 'system', subtype: 'stop_hook_summary', uuid: 'summary', parentUuid: 'reply', hookErrors: [] as string[] },
    { sessionId, type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid: 'summary' },
    { type: 'file-history-snapshot' },
  ] as const
}
