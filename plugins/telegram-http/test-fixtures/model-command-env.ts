import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Exercise the normal /restart subprocess path against this fixture's manifest and wrapper.
export function modelCommandEnv(root: string, workspace: string): Record<string, string> {
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, '.cc-agent.json'), JSON.stringify({ model: 'sonnet', tmux_session: 'model-main' }))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\n[ "$*" = "kill-session -t =model-main" ] || exit 1\ncat "$AGENT_WORKSPACE_DIR/.cc-agent.json" >> "$AGENT_WORKSPACE_DIR/restarts"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\n[ "$*" = "--user is-active model-test.service" ] || exit 1\necho active\n', { mode: 0o755 })
  return { PATH: bin + ':' + process.env.PATH, CHANNEL_BOT_TMUX_SESSION: 'model-main',
    CHANNEL_BOT_WRAPPER_LABEL: 'model-test.service', CHANNEL_BOT_SERVICE_MANAGER: 'systemd-user' }
}
