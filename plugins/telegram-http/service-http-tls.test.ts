import { expect, test } from 'bun:test'
import { agentOptions } from './service-http.ts'

test('pools never race address families and pin the TLS server name to the host (Epeius #209020)', () => {
  expect(agentOptions('https://api.telegram.org')).toMatchObject({
    keepAliveTimeout: 60_000, autoSelectFamily: false, connect: { autoSelectFamily: false, servername: 'api.telegram.org' },
  })
  expect(agentOptions('https://core.kbro.ai:443').connect).toEqual({ autoSelectFamily: false, servername: 'core.kbro.ai' })
  expect(agentOptions('http://127.0.0.1:17631').connect).toEqual({ autoSelectFamily: false })
})
