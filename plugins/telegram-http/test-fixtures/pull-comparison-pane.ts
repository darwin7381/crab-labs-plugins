// The real command dispatcher calls this in place of the test member's interactive TUI.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const { MainModelControl } = await import(join(process.env.COMPARISON_PLUGIN!, 'model-control.ts'))
MainModelControl.prototype.command = async (command: string) => {
  appendFileSync(process.env.COMPARISON_PANE!, command + '\n')
  return '✅ ' + command
}
