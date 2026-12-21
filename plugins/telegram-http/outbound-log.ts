import { AsyncLocalStorage } from 'node:async_hooks'
import type { HttpFetch, HttpLog } from './service-http.ts'

const chats = new AsyncLocalStorage<unknown>()
export function inChat<T>(chat: unknown, action: () => T): T { return chats.run(chat, action) }

function clean(value: unknown): string {
  return String(value).replace(/https?:\/\/[^\s)]+/gi, '<url>')
    .replace(/(?:bot)?\d+:[\w-]{6,}|\bmesh_[\w.-]+|\bBearer\s+[^\s,)]+/gi, '<redacted>')
    .replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim()
}

/** Fetch and grammY wrap the useful errno (e.g. ENETUNREACH) inside a generic error. */
export function sendError(error: unknown): string {
  const parts: string[] = []
  for (let e: any = error, i = 0; e != null && i < 5; e = e.cause ?? e.error, i++) {
    const message = clean(e.message ?? e)
    if (message && !parts.includes(message)) parts.push(message)
    if (typeof e.code === 'string' && !message.includes(e.code)) parts.push(clean(e.code))
  }
  return parts.join(' / ').slice(0, 400)
}

export function warnSend(log: HttpLog, tool: string, chat: unknown, error: unknown, path?: string): void {
  log('warn', `tool=${tool} chat=${clean(chat ?? chats.getStore() ?? '-').slice(0, 160)}${path ? ' path=' + clean(path.split('?')[0]) : ''} error=${sendError(error)}`)
}

export function unchangedTelegramEdit(method: string, code?: number, description?: string): boolean {
  return (method === 'editMessageText' || method === 'editMessageReplyMarkup') && code === 400 && /message is not modified/i.test(description ?? '')
}

// Only a Bot API refusal of the rendering makes a plain write safe.
export function richFormatRejected(code: number, description: string): boolean {
  return code === 400 && /rich[ _-]?(?:message|text)|markdown|parse entities|unsupported (?:start |end )?tag/i.test(description)
}

/** A redirect, a lost receipt or an unstructured HTTP error cannot establish
 * whether a Telegram write succeeded. Only accept an explicit API answer. */
export async function telegramResponse(method: string, r: Response) {
  const data = await responseJson(r)
  if (r.ok && data?.ok === true) {
    if (['sendRichMessage', 'sendMessage', 'sendPhoto', 'sendDocument'].includes(method)
      && !Number.isSafeInteger(data.result?.message_id)) throw Error('Missing Telegram message_id')
    return data
  }
  if (data?.ok === false && Number.isInteger(data.error_code) && data.error_code >= 400 && data.error_code < 600
    && (r.ok || r.status === data.error_code) && typeof data.description === 'string') return data
  throw Error(`HTTP ${r.status} without a valid Telegram receipt`)
}

function destination(record: any): unknown {
  return record?.chat ?? record?.chat_id ?? record?.client?.chat ?? record?.to
    ?? (record?.conversation_id != null ? 'conversation:' + record.conversation_id : undefined)
}

export function warnWrite(log: HttpLog, method: string, path: string, fields: any, error: unknown, service = 'onsen'): void {
  const batch = Array.isArray(fields?.items) ? [...new Set(fields.items.map(destination).filter(x => x != null))].join(',') : ''
  warnSend(log, service + '.' + method, chats.getStore() ?? (batch || destination(fields)), error, path)
}

/** A missing/invalid JSON document has always been returned as null. Losing the
 * socket while reading the document is a transport failure, including after HTTP 200. */
export async function responseJson(r: Response): Promise<any> {
  try { return await r.json() } catch (e) { if (e instanceof SyntaxError) return null; throw e }
}

/** Warn on each failed write. A caller can handle a completed HTTP refusal itself.
 * Transport and body-read errors always reach the write warning. */
export async function serviceJson(send: HttpFetch, log: HttpLog, url: string, init: RequestInit, fields?: unknown, service = 'onsen',
  handledHttpError?: (answer: { status: number; json: any }) => boolean): Promise<{ status: number; json: any }> {
  const method = init.method ?? 'GET'
  const write = method !== 'GET'
  const path = new URL(url).pathname
  try {
    const r = await send(url, init)
    const json = await responseJson(r)
    const answer = { status: r.status, json }
    if (write && !r.ok && !handledHttpError?.(answer)) {
      const code = json?.error?.code
      // Older delivery endpoints describe an already settled report in detail instead of error.code.
      const detail = json?.detail ?? json?.error?.message
      const settledDelivery = /\/messages\/\d+\/delivery$/.test(path) && (code === 'already_sent'
        || (typeof detail === 'string' && /already (?:delivered|sent)|not written for delivery/i.test(detail)))
      const routine = service === 'onsen' && r.status === 409 && (code === 'not_current_connector' || code === 'not_take_member'
        || code === 'already_delivered' || settledDelivery)
      if (!routine) warnWrite(log, method, path, fields, `HTTP ${r.status}${typeof code === 'string' ? ' ' + code : ''}`, service)
    }
    return answer
  } catch (e) {
    if (write) warnWrite(log, method, path, fields, e, service)
    throw e
  }
}
