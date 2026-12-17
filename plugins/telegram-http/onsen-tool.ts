// Onsen (WO-139): the chat_history tool's definition, shared by the main's Telegram server (server.ts) and every lane (lanes.ts LANE_TOOLS).
// OnsenClient in onsen-client.ts uses this definition to validate arguments before looking up history for either caller.

export const HISTORY_ID_HINT = '標籤上的 message_id 用純數字或 tg:N，清單上的 Onsen 編號用 #N'

export const CHAT_HISTORY_TOOL = {
  name: 'chat_history',
  description: `查之前講過什麼：你和 Joey 在這裡的每一則問答（他說的、你回的、分身推的）都在 Onsen。不帶參數是最新 20 則。用 since／until 選時間，from 或 direction 選誰說的，q 搜內容（| 表示任一詞，% 和 _ 按字面比對，空白回 400），id 取某一則全文（${HISTORY_ID_HINT}）。用 ids 或 id_range 選多則，full=true 看全文，export=md 匯出 Markdown。主管或稽核可用 agent 指定多位成員或用 scope=subordinates 查下屬。Codex 或腳本用 \`onsen-history\`，參數同名加 --，加 --json 給程式讀。這裡只有講過的話；你做了什麼（工具呼叫、改了哪些檔、指令的輸出）不在這裡，在 session 紀錄（~/.claude/projects/<工作區>/<session 編號>.jsonl）。先查這裡，查不到才去翻 session 紀錄。不用請 Joey 再貼一次。`,
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '幾則（預設 20，指定 ids 或 id_range 時預設 200，最多 200）' },
      since: { type: 'string', description: '從什麼時候起：ISO 時間，或往回算的相對時間（30m、2h、3d）' },
      until: { type: 'string', description: '到什麼時候：ISO 時間或相對時間' },
      q: { type: 'string', description: '用 | 分隔多個詞，符合任一詞即可，例如 平均價|區間。% 和 _ 按字面比對，空白回 400' },
      id: { type: 'string', description: '3114 或 tg:3114 查指定聊天的 message_id，#47192 查 Onsen 編號（也接受 onsen:N、form-N）' },
      chat: { type: 'string', description: '哪個聊天（標籤上的 chat_id）；不填 = 你和 Joey 的私訊' },
      agent: { type: 'string', description: '要查詢的成員代號，可用逗號分隔，例如 kot,sandwich-duke。每一位都要有權限' },
      scope: { type: 'string', enum: ['subordinates'], description: '主管查直屬成員，稽核查其他成員。與 agent 擇一' },
      from: { type: 'string', description: '誰說的，例如 joey 或 kot（含分身）' },
      direction: { type: 'string', enum: ['in', 'out'], description: '相對於各段對話的成員，in 收到、out 送出' },
      ids: { type: 'string', description: '多則編號以逗號分隔，例如 6402,tg:6420,#209031。id、ids、id_range 擇一' },
      id_range: { type: 'string', description: '同一種編號，含兩端。例如 6398-6476、tg:6398-tg:6476 或 #100-#120' },
      full: { type: 'boolean', description: '清單顯示全文。超過 2 MiB 時會列出省略的則數' },
      export: { type: 'string', enum: ['md'], description: '一份 Markdown，含對話、編號、台北時間、回覆對象首行與全文' },
      before: { type: 'integer', minimum: 1, description: '往前翻，填上一頁最舊一則的 Onsen 數字編號' },
    },
  },
}

const properties = CHAT_HISTORY_TOOL.inputSchema.properties
const historyParams = Object.keys(properties)
export type HistoryArgs = Partial<Record<keyof typeof properties, unknown>>

// Allow a single missing, extra, substituted or transposed letter in a suggestion.
function closeSpelling(name: string, param: string): boolean {
  if (!name || Math.abs(name.length - param.length) > 1) return false
  if (name.length === 1 && param.length === 1) return name === param
  let i = 0
  while (i < name.length && name[i] === param[i]) i++
  if (name.length < param.length) return name.slice(i) === param.slice(i + 1)
  if (name.length > param.length) return name.slice(i + 1) === param.slice(i)
  if (name.slice(i + 1) === param.slice(i + 1)) return true
  return name[i] === param[i + 1] && name[i + 1] === param[i] && name.slice(i + 2) === param.slice(i + 2)
}

function historyParamHint(supplied: string): string {
  const name = supplied.toLowerCase()
  if (name === 'query' || name === 'text') return '搜內容用 q'
  if (name === 'chat_id') return '指定聊天用 chat'
  const close = historyParams.filter(param => closeSpelling(name, param))
  return close.length === 1 ? `你可能要用 ${close[0]}` : '沒有明確相近的參數'
}

export function historyParamError(args: HistoryArgs): string | undefined {
  const unknown = Object.keys(args).filter(name => !historyParams.includes(name))
  if (unknown.length) {
    const issues = unknown.map(name => `${JSON.stringify(name)} 不是參數，${historyParamHint(name)}`)
    return `${issues.join('，')}（本次未查詢，chat_history 可用參數為 ${historyParams.join('、')}）。`
  }
  if (args.q != null && !String(args.q).split('|').some(term => term.trim())) return 'q 請提供搜尋文字，不能留空。'
  if (args.scope != null && args.agent != null) return 'scope 和 agent 請擇一。'
  if ([args.id, args.ids, args.id_range].filter(v => v != null).length > 1) return 'id、ids、id_range 請擇一。'
  for (const k of ['direction', 'scope', 'export'] as const) {
    if (args[k] != null && !properties[k].enum.includes(String(args[k]))) return `${k} 只接受 ${properties[k].enum.join(' 或 ')}。`
  }
  if (args.full != null && typeof args.full !== 'boolean') return 'full 請填 true 或 false。'
  for (const k of ['id', 'ids', 'id_range', 'from', 'agent'] as const) {
    if (args[k] != null && !String(args[k]).trim()) return `${k} 不能留空。`
  }
  for (const k of ['limit', 'before'] as const) {
    const n = Number(args[k])
    if (args[k] != null && (!Number.isSafeInteger(n) || n < 1 || k === 'limit' && n > 200)) return `${k} ${properties[k].description}。`
  }
}

// WO-153 (Chiron): close a page form the agent sent (Onsen POST /forms/close, the daemon's own mesh credential). The main's server (server.ts) and every lane
// (lanes.ts, through LanesDeps.formClose) list it only when Onsen recording is on for the agent. The description is one constant: Chiron owns its wording.
export const FORM_CLOSE_DESC = "關掉你發給 Joey 的一張表單：他用別的方式回了，或這件事不用他定了。關了它就不再列在他的『等你決定』；他之後點舊連結會看到『這一題已經關了』。給 `id`，或給 `url`（關那一頁最新、還開著的那一筆）；`reason` 寫一句為什麼關。只關得了自己發的。"   // Chiron's wording (WO-153 10:16Z)
export const FORM_CLOSE_TOOL = {
  name: 'form_close',
  description: FORM_CLOSE_DESC,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'number', description: 'the form id (Onsen)' },
      url: { type: 'string', description: 'the page url as you sent it' },
      reason: { type: 'string', description: 'why it is closed (optional)' },
    },
  },
}
type FormCloseRequest = (method: 'POST', path: string, body: unknown, timeoutMs?: number) => Promise<{ status: number; json: any } | null>
/** form_close: one of id / url (reason optional) → POST /forms/close → Onsen's answer as text. Never throws: a refusal or a failure is the text (isError). */
export async function formClose(request: FormCloseRequest | null, a: Record<string, unknown>, timeoutMs = 10_000): Promise<{ text: string; isError: boolean }> {
  const id = a?.id == null || a.id === '' ? null : Number(a.id)
  const url = typeof a?.url === 'string' && a.url.trim() ? a.url.trim() : null
  const reason = typeof a?.reason === 'string' && a.reason.trim() ? a.reason.trim().slice(0, 500) : null
  if (id != null && !(Number.isInteger(id) && id > 0)) return { text: 'form_close: id must be a positive integer (the form id).', isError: true }
  if (id == null && !url) return { text: 'form_close: give the form id or the page url.', isError: true }
  if (!request) return { text: 'form_close: this daemon is not connected to Onsen.', isError: true }
  const body = { ...(id != null ? { id } : {}), ...(url ? { url } : {}), ...(reason ? { reason } : {}) }
  let r: { status: number; json: any } | null
  try { r = await request('POST', '/forms/close', body, timeoutMs) } catch (e) {
    return { text: `form_close: Onsen did not answer (${String(e instanceof Error ? e.message : e).slice(0, 160)}); nothing was closed.`, isError: true }
  }
  if (!r) return { text: 'form_close: no mesh credential for Onsen; nothing was closed.', isError: true }
  const ans = JSON.stringify(r.json ?? {})
  if (r.status >= 200 && r.status < 300) return { text: ans, isError: false }
  if (r.status === 404) return { text: `form_close: no such open form (404) ${ans}`, isError: true }
  if (r.status === 403) return { text: `form_close: not your form (403) ${ans}`, isError: true }
  return { text: `form_close: Onsen answered HTTP ${r.status} ${ans}`, isError: true }
}
