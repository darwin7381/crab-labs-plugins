import { expect, test } from 'bun:test'
import { serviceFetch } from './service-http.ts'

test('three consecutive transport failures retire only that origin; an accepted write finishes once', async () => {
  const resets: string[] = []
  const send = serviceFetch((_level, line) => resets.push(line))
  let accepted = 0, oldPort = 0, newPort = 0
  const held = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>()
  const drain = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req, srv) {
    switch (new URL(req.url).pathname) {
      case '/hold':
        accepted++
        oldPort = srv.requestIP(req)!.port
        held.resolve()
        return finish.promise
      case '/stall': return drain.promise.then(() => new Response(null))
      case '/limited': return new Response(null, { status: 429 })
      default: newPort = srv.requestIP(req)!.port; return new Response('back')
    }
  } })
  const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('other') })
  const url = 'http://127.0.0.1:' + server.port
  const stall = () => send(url + '/stall', { method: 'POST', signal: AbortSignal.timeout(50) })
  try {
    const pending = send(url + '/hold', { method: 'POST', body: 'one' }).then(r => r.text())
    await held.promise
    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    expect((await send(url + '/limited')).status).toBe(429)
    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    const ac = new AbortController()
    const cancelled = send(url + '/stall', { signal: ac.signal })
    setTimeout(() => ac.abort(), 10)
    await expect(cancelled).rejects.toThrow()
    expect(resets).toEqual([])
    expect(await (await send('http://127.0.0.1:' + other.port)).text()).toBe('other')
    await expect(stall()).rejects.toThrow()
    expect(resets).toHaveLength(1)
    expect(resets[0]).toContain('failures=3 error=TimeoutError')

    for (let i = 0; i < 2; i++) await expect(stall()).rejects.toThrow()
    finish.resolve(new Response('accepted'))
    expect(await pending).toBe('accepted')
    expect(accepted).toBe(1)
    await expect(stall()).rejects.toThrow() // the old response cannot clear this pool's count
    expect(resets).toHaveLength(2)
    expect(await (await send(url)).text()).toBe('back')
    expect(newPort).not.toBe(oldPort)
  } finally {
    drain.resolve()
    finish.resolve(new Response('closing'))
    await Promise.all([server.stop(true), other.stop(true)])
  }
})
