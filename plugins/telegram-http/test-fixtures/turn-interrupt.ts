import { appendFileSync } from 'node:fs'

/** The two main-transcript marker shapes observed on Claude Code 2.1.322 and 2.1.332. */
export function interruptRow(sessionId: string, promptId: string, tool = false) {
  return { sessionId, promptId, type: 'user', isSidechain: false, interruptedMessageId: 'msg_interrupted',
    ...(tool ? {} : { rowSource: 'harness' }), message: { role: 'user', content: [
      { type: 'text', text: tool ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]' },
    ] } }
}
export function appendRow(path: string, row: unknown): void { appendFileSync(path, JSON.stringify(row) + '\n') }
