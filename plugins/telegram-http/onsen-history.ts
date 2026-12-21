// Read-only, direct Onsen client for Codex jobs. No daemon, local history, or per-target credentials.
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { apiHttp } from './api-http.ts'
import { readCredentialFile } from './mesh-identity.ts'
import { fetchHistory, formatFull, historyListText, historyRequest, onsenBase, type HistoryReply } from './onsen-client.ts'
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
  const configured = env.AGENT_WORKSPACE_DIR?.trim()
  if (configured && explicit) {
    const canonical = (path: string) => {
      const abs = resolve(cwd, path)
      try { return realpathSync(abs) } catch { return abs }
    }
    if (canonical(explicit) !== canonical(join(configured, '.agent-inbox-state', 'mesh-credential')))
      throw new Error('AGENT_WORKSPACE_DIR 與 ONSEN_CREDENTIAL_FILE 指向不同憑證，已取消查詢。')
  }
  if (explicit) return explicit
  let workspace = configured || (env.TELEGRAM_STATE_DIR && dirname(env.TELEGRAM_STATE_DIR))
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
  let file: string | undefined
  try { file = credentialPath(process.env, process.cwd()) }
  catch (e) { console.error((e as Error).message); return 1 }
  const credential = file && readCredentialFile(file)
  if (!credential) { console.error('找不到有效的成員憑證，請確認工作區或 ONSEN_CREDENTIAL_FILE。'); return 1 }
  try {
    const signal = AbortSignal.timeout(15_000)
    const get = async (path: string): Promise<HistoryReply> => {
      const r = await apiHttp.fetch(onsenBase(process.env) + path, {
        headers: { Authorization: 'Bearer ' + credential, 'X-Onsen-Via': 'tool' }, redirect: 'error', signal,
      })
      if (r.ok && r.headers.get('content-type')?.startsWith('text/markdown'))
        return { status: r.status, markdown: await r.text(), json: null }
      return { status: r.status, json: await r.json().catch(() => null) }
    }
    const me = await get('/me')
    const member = me.json?.name
    if (me.status !== 200 || typeof member !== 'string' || !/^[a-z0-9._-]+$/i.test(member)) {
      console.error(`Onsen HTTP ${me.status}，無法確認執行查詢的成員。`)
      return 1
    }
    console.error(`Onsen 查詢身分：${member}`)
    const configured = process.env.AGENT_WORKSPACE_DIR?.trim()
    const expected = [process.env.LANES_AGENT, process.env.AGENT_INBOX_SELF,
      configured && /^claude-(.+)$/.exec(basename(configured))?.[1]]
    if (expected.some(name => name?.trim() && name.trim().toLowerCase() !== member.toLowerCase())) {
      console.error('執行身分與指定的成員或工作區不符，已取消查詢。')
      return 1
    }
    const response = await fetchHistory(request, get, me)
    if (typeof response === 'string') { console.error(response); return 1 }
    if (response.status !== 200) {
      const reason = response.status === 403 ? ' 沒有權限讀取所選的對話。'
        : response.status === 409 ? ' 請用 --chat 指定 Telegram 數字編號。' : ''
      console.error(`Onsen HTTP ${response.status}${reason}`)
      return 1
    }
    if (args.export) {
      const markdown = response.markdown
      if (markdown == null) throw new Error()
      if (json) console.log(JSON.stringify({ markdown }))
      else process.stdout.write(markdown)
    } else {
      const data = response.json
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
