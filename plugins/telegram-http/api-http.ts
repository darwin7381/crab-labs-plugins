import { serviceFetch, type HttpFetch } from './service-http.ts'

// Share one set of per-origin pools for callers without their own pool lifecycle.
export const apiHttp: { fetch: HttpFetch } = { fetch: serviceFetch() }

// For small API replies whose status is enough, drain without buffering. On
// Bun 1.4.2 cancelling Readable.toWeb while data is queued can throw ERR_INVALID_STATE.
export async function discardReply(response: Response): Promise<void> {
  await response.body?.pipeTo(new WritableStream())
}
