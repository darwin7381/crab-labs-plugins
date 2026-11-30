// The test's MCP client stands in for the TUI. Give its real socket a Claude process identity on either platform.
import { __setProcFacts } from '../lanes.ts'
import { unknownFacts } from '../lanes-proc.ts'

const pid = Number(process.env.TEST_MAIN_PID)
__setProcFacts({ ...unknownFacts(), peerPid: () => pid, argv: p => p === pid ? ['claude'] : null })
