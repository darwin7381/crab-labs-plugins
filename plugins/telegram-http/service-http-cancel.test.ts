import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OnsenClient } from './onsen-client.ts'

// Run in children so a late uncaught ERR_INVALID_STATE fails the test even
// when telegramFile itself has already returned the correct refusal.
for (const via of ['default', 'bridge']) for (const status of [404, 200]) {
  test(`${via} safely stops a ${status === 404 ? '404' : 'too large'} attachment with queued data`, () => {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { createServer } from 'node:net'
      import { telegramFile } from './onsen-files.ts'
      import { serviceFetch } from './service-http.ts'
      let closed = false
      const server = createServer(socket => {
        socket.on('close', () => { closed = true })
        socket.on('error', () => {}).once('data', () => {
          socket.write('HTTP/1.1 ${status} status\\r\\nContent-Length: ${status === 404 ? 1024 : 27000000}\\r\\nConnection: close\\r\\n\\r\\n' + 'x'.repeat(1024))
          setTimeout(() => { if (!socket.destroyed) socket.end() }, 80)
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const result = await telegramFile({
        fetch: ${via === 'bridge' ? 'serviceFetch()' : 'undefined'},
        fileId: '1', getFile: async () => ({ file_path: 'path' }),
        fileUrl: () => 'http://127.0.0.1:' + server.address().port, timeoutMs: 1000,
      })
      if (!result.why?.includes('${status === 404 ? 'HTTP 404' : '25 MB'}')) process.exitCode = 3
      server.close()
      await Bun.sleep(200)
      if (!closed) process.exitCode = 4
    `], { cwd: import.meta.dir, stderr: 'pipe', timeout: 4000 })
    expect(child.stderr.toString()).not.toContain('ERR_INVALID_STATE')
    expect(child.exitCode).toBe(0)
  })
}

for (const method of ['POST', 'PUT'] as const) test(`Onsen ${method} observes caller cancellation during the request`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onsen-cancel-'))
  const ac = new AbortController()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
    ac.abort(new Error('stop write'))
    await Bun.sleep(200)
    return Response.json({ ok: true })
  } })
  try {
    const client = new OnsenClient({ base: 'http://127.0.0.1:' + server.port, credential: () => crypto.randomUUID(),
      dir, log: () => {}, agent: 'lab', record: false })
    await expect(client.request(method, '/late', {}, 1500, undefined, ac.signal)).rejects.toThrow('stop write')
  } finally { await server.stop(true); rmSync(dir, { recursive: true, force: true }) }
})
