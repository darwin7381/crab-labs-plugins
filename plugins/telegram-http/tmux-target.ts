// Each plugin installs independently. Keep the Telegram and Discord copies identical.
export function tmuxTarget(name: string, kind: 'pane' | 'session' = 'pane'): string {
  if (/^%\d+$/.test(name)) return name
  return kind === 'session' ? '=' + name : '=' + name + ':'
}
