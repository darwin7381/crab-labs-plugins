import { randomUUID } from 'node:crypto'
import { appendRow } from './turn-interrupt.ts'

/** Supply a real main assistant block before simulating its PostToolUse hook. */
export function mainToolUse(transcript_path: string) {
  const tool_use_id = 'toolu_' + randomUUID()
  appendRow(transcript_path, { type: 'assistant', isSidechain: false,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id }] } })
  return { transcript_path, tool_use_id }
}

export function mainHookFields(event: string, transcript: string) {
  if (event === 'PostToolUse') return mainToolUse(transcript)
  if (event === 'SessionStart' || event === 'UserPromptSubmit') return { transcript_path: transcript }
  return {}
}
