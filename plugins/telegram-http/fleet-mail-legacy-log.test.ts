import { describe, expect, test, spyOn } from 'bun:test'
import { callInboxTool, sendToAgent } from './fleet-mail.ts'

// WO-99 (12-13): an old shape still taken writes one a2a-legacy line; the v3 shapes and legacy off write none
const deps: any = { call: async () => 'sent', callTool: async () => 'ok' }
describe('a2a-legacy log', () => {
  test('send_to_agent without line (legacy on): one line naming the shape and the recipient, not the text', async () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await sendToAgent({ to: 'chiron', text: 'secret body' }, deps, true)
      const lines = spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('a2a-legacy'))
      expect(lines.length).toBe(1)
      expect(lines[0]).toContain('shape="send_to_agent without line"')
      expect(lines[0]).toContain('to=chiron')
      expect(lines[0]).not.toContain('secret body')
    } finally { spy.mockRestore() }
  })
  test('legacy off, or a v3 shape: no line', async () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await sendToAgent({ to: 'chiron', text: 'x' }, deps, false)
      await sendToAgent({ line: 'mail', to: 'chiron', title: 't', ask: 'a', text: 'x' }, deps, true).catch(() => {})
      await callInboxTool('call', { to: 'chiron', text: 'x' }, deps, false)
      expect(spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('a2a-legacy')).length).toBe(0)
    } finally { spy.mockRestore() }
  })
  test('an old tool name (legacy on): one line', async () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await callInboxTool('send_mail', { to: 'hephaestus', title: 't', body: 'b' }, deps, true).catch(() => {})
      const lines = spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('a2a-legacy'))
      expect(lines.length).toBe(1)
      expect(lines[0]).toContain('shape="old tool send_mail"')
    } finally { spy.mockRestore() }
  })
})
