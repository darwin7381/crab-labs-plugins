// Read-only, direct Onsen client for Codex jobs. No daemon, local history, or per-target credentials.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readCredentialFile } from './mesh-identity.ts'
import { formatFull, historyListText, historyRequest, onsenBase } from './onsen-client.ts'
import { CHAT_HISTORY_TOOL, historyParamError, type HistoryArgs } from './onsen-tool.ts'

const properties = CHAT_HISTORY_TOOL.inputSchema.properties
const help = [
  'onsen-history [--q 詞] [--from 成員] [--full] [--json]',
  "  onsen-history --agent kot,sandwich-duke --q '平均價|區間' --since 2h",
  '  onsen-history --id_range 6398-6476 --export md',
  "  onsen-history --ids '6402,tg:6420,#209031' --full --json",
  '',
  ...Object.entries(properties).map(([key, field]) => `  --${key.padEnd(10)} ${field.description}`),
  '  --json       印出 JSON，搭配 --export md 時文件放在 markdown 欄位',
].join('\n')

function parse(argv: string[]) {
  const args: HistoryArgs = Object.create(null)
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    if (flag === '--json') { json = true; continue }
    const match = /^--([a-z_-]+)(?:=(.*))?$/s.exec(flag)
    if (!match) throw new Error('請用 --參數 值，詳見 --help。')
    const key = match[1]!.replace('-', '_') as keyof HistoryArgs
    if (!Object.hasOwn(properties, key)) throw new Error(historyParamError({ [key]: true }))
    if (key in args) throw new Error(`--${key} 請只提供一次。`)
    let value = match[2]
    if (key === 'full') {
      if (value === undefined && /^(true|false)$/.test(argv[i + 1] ?? '')) value = argv[++i]
      args.full = value === 'false' ? false : value === undefined || value === 'true' ? true : value
    } else {
      if (value === undefined && !argv[i + 1]?.startsWith('--')) value = argv[++i]
      if (!value) throw new Error(`--${key} 需要一個值。`)
      args[key] = value
    }
  }
  const error = historyParamError(args)
  if (error) throw new Error(error)
  return { args, json, request: historyRequest(args) }
}

export function credentialPath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const explicit = env.ONSEN_CREDENTIAL_FILE?.trim()
  if (explicit) return explicit
  let workspace = env.AGENT_WORKSPACE_DIR || (env.TELEGRAM_STATE_DIR && dirname(env.TELEGRAM_STATE_DIR))
  if (!workspace) {
    // A job may start in a repository below the workspace root.
    workspace = cwd
    while (!existsSync(join(workspace, '.agent-inbox-state'))) {
      if (dirname(workspace) === workspace) return
      workspace = dirname(workspace)
    }
  }
  return join(workspace, '.agent-inbox-state', 'mesh-credential')
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) { console.log(help); return 0 }
  let parsed: ReturnType<typeof parse>
  try { parsed = parse(argv) }
  catch (e) { console.error(e instanceof Error ? e.message : '參數錯誤'); return 2 }
  const { request, args, json } = parsed
  const file = credentialPath(process.env, process.cwd())
  const credential = file && readCredentialFile(file)
  if (!credential) { console.error('找不到有效的成員憑證，請確認工作區或 ONSEN_CREDENTIAL_FILE。'); return 1 }
  try {
    const response = await fetch(onsenBase(process.env) + request.path, {
      headers: { Authorization: 'Bearer ' + credential, 'X-Onsen-Via': 'tool' },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      console.error(`Onsen HTTP ${response.status}` + (response.status === 403 ? ' 沒有權限讀取所選的對話。' : ''))
      return 1
    }
    if (args.export) {
      if (!response.headers.get('content-type')?.startsWith('text/markdown')) throw new Error()
      const markdown = await response.text()
      if (json) console.log(JSON.stringify({ markdown }))
      else process.stdout.write(markdown)
    } else {
      const data: any = await response.json()
      if (request.detail ? data?.id == null : !Array.isArray(data?.messages)) throw new Error()
      if (json) console.log(JSON.stringify(data))
      else console.log(request.detail ? formatFull(data) : historyListText(data, args))
    }
    return 0
  } catch {
    console.error('無法從 Onsen 取得查詢結果。')
    return 1
  }
}
