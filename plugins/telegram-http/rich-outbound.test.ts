import { expect, test } from 'bun:test'
import { RoamerTelegram } from './roamer-telegram.ts'
import type { HttpFetch } from './service-http.ts'
import { editText, sendTextParts } from './telegram-bridge/tg-format.ts'
import { Tg } from './telegram-bridge/tg.ts'

const plutus = '錢包 $132.57 → $176.60（**+$44.03**），離 $1000 …'
const escaped = '錢包 \\$132.57 → \\$176.60（**+\\$44.03**），離 \\$1000 …'

// Capture the serialized Bot API requests, including the plain retry on a rendering error.
async function requests(text: string, rejectRich = false) {
  const calls: [string, string | undefined, string | undefined][] = []
  const transport: HttpFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    calls.push([String(url).split('/').pop()!, body.rich_message?.markdown, body.text])
    if (rejectRich && body.rich_message) return Response.json({ ok: false, error_code: 400, description: 'unsupported rich text' }, { status: 400 })
    return Response.json({ ok: true, result: { message_id: 123 } })
  }
  const options = { fetch: transport, apiRoot: 'http://127.0.0.1', log: () => {} }
  const bridge = new Tg('1:fixture', options)
  const roamer = new RoamerTelegram({ ...options, token: '1:fixture' })
  const chunks = [text]
  await sendTextParts(bridge, '1', { rich: chunks, plain: chunks }, { useRich: true })
  await editText(bridge, '1', 123, { rich: text, plain: text }, true)
  await roamer.sendParts('1', { rich: chunks, plain: chunks }, { what: 'lane line', useRich: true, quiet: {}, topicF: {} })
  await roamer.editMessage('1', 123, text, { rich: true })
  return calls
}

test('Plutus (TG 9707): bridge and roamer send and edit literal dollar amounts with the arrow and bold intact', async () => {
  const calls = await requests(plutus)
  expect(calls).toEqual([
    ['sendRichMessage', escaped, undefined], ['editMessageText', escaped, undefined],
    ['sendRichMessage', escaped, undefined], ['editMessageText', escaped, undefined],
  ])
  expect(calls[0]![1]!.replaceAll('\\$', '$')).toBe(plutus)
})

test('a rendering error retries the original plain text on both transports', async () => {
  const calls = await requests(plutus, true)
  const pair = [
    ['sendRichMessage', escaped, undefined], ['sendMessage', undefined, plutus],
    ['editMessageText', escaped, undefined], ['editMessageText', undefined, plutus],
  ]
  expect(calls).toEqual([...pair, ...pair])
})

test('dollars in inline code and fenced code stay literal, including longer delimiters and CRLF', async () => {
  const code = [
    '`$HOME` and ``a ` $b``', '```sh', 'echo "$USER" `date`', '```',
    '  ~~~~', '~~~', '$x + $$', '  ~~~~', '```$inline```',
  ].join('\r\n')
  const calls = await requests('$1 ' + code + ' $2')
  for (const [, markdown] of calls) expect(markdown).toBe('\\$1 ' + code + ' \\$2')
})

test('an unmatched backtick does not hide math delimiters, and existing escapes survive', async () => {
  const calls = await requests('` $$x$$ \\$1 \\\\$2')
  for (const [, markdown] of calls) expect(markdown).toBe('` \\$\\$x\\$\\$ \\$1 \\\\\\$2')
})

test('code spans can cross lines, and an open fence protects the rest of the message', async () => {
  const code = '`one\n$two`\n\n```bash\n$HOME\n\n$PATH\n'
  for (const [, markdown] of await requests('$1 ' + code)) expect(markdown).toBe('\\$1 ' + code)
})

test('Markdown with no dollars is byte-identical', async () => {
  const text = '  〔sonn\\_lab·工作線#1〕\r\n\r\n**完成** → `ok`  \n'
  for (const [, markdown] of await requests(text)) expect(markdown).toBe(text)
})

test.each(['    ```', '      ~~~~'])('nested list fence %s spans blank lines and stops before prose', async fence => {
  const block = ['- outer', '  - inner', fence + 'sh', '      echo $HOME', '', '      echo $PATH', fence].join('\n')
  for (const [, markdown] of await requests(block + '\n$3')) expect(markdown).toBe(block + '\n\\$3')
})
