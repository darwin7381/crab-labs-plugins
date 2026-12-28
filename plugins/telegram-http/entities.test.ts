import { describe, expect, test } from 'bun:test'
import { expandHiddenEntities, clearCommand, commandBySyntax } from './entities.ts'

describe('expandHiddenEntities', () => {
  test('no entities → unchanged', () => {
    expect(expandHiddenEntities('hello world')).toBe('hello world')
    expect(expandHiddenEntities('hello world', [])).toBe('hello world')
  })

  test('single text_link expands inline', () => {
    expect(
      expandHiddenEntities('see the doc here', [
        { type: 'text_link', offset: 8, length: 8, url: 'https://docs.example.com/note' },
      ]),
    ).toBe('see the [doc here](https://docs.example.com/note)')
  })

  test('multiple links — the Joey document-list case', () => {
    // "PROPOSAL_給Joey.md\nRUNBOOK.md" with each filename carrying a hidden URL
    const text = 'PROPOSAL_給Joey.md\nRUNBOOK.md'
    const out = expandHiddenEntities(text, [
      { type: 'text_link', offset: 0, length: 17, url: 'https://docs.example.com/p1' },
      { type: 'text_link', offset: 18, length: 10, url: 'https://docs.example.com/p2' },
    ])
    expect(out).toBe(
      '[PROPOSAL_給Joey.md](https://docs.example.com/p1)\n[RUNBOOK.md](https://docs.example.com/p2)',
    )
  })

  test('adjacent links, no separator', () => {
    expect(
      expandHiddenEntities('ab', [
        { type: 'text_link', offset: 0, length: 1, url: 'https://a.example' },
        { type: 'text_link', offset: 1, length: 1, url: 'https://b.example' },
      ]),
    ).toBe('[a](https://a.example)[b](https://b.example)')
  })

  test('emoji (astral, 2 UTF-16 units each) before the link — offsets stay correct', () => {
    // '🚀🚀 doc' → 🚀=2 units, so 'doc' starts at UTF-16 offset 5
    expect(
      expandHiddenEntities('🚀🚀 doc', [{ type: 'text_link', offset: 5, length: 3, url: 'https://e.example' }]),
    ).toBe('🚀🚀 [doc](https://e.example)')
  })

  test('url-type entity (visible URL) untouched', () => {
    const text = 'go to https://example.com now'
    expect(expandHiddenEntities(text, [{ type: 'url', offset: 6, length: 19 }])).toBe(text)
  })

  test('bold/mention/other formatting entities untouched', () => {
    const text = 'hello @someone bold'
    expect(
      expandHiddenEntities(text, [
        { type: 'mention', offset: 6, length: 8 },
        { type: 'bold', offset: 15, length: 4 },
      ]),
    ).toBe(text)
  })

  test('text_mention (hidden user id) expands', () => {
    expect(
      expandHiddenEntities('ask Joey', [{ type: 'text_mention', offset: 4, length: 4, user: { id: 123456789 } }]),
    ).toBe('ask [Joey](tg://user?id=123456789)')
  })

  test('label identical to url stays plain', () => {
    const text = 'https://example.com'
    expect(
      expandHiddenEntities(text, [{ type: 'text_link', offset: 0, length: 19, url: 'https://example.com' }]),
    ).toBe(text)
  })

  test('overlapping entities — first wins, no crash', () => {
    expect(
      expandHiddenEntities('abcdef', [
        { type: 'text_link', offset: 0, length: 4, url: 'https://x.example' },
        { type: 'text_link', offset: 2, length: 4, url: 'https://y.example' },
      ]),
    ).toBe('[abcd](https://x.example)ef')
  })

  test('malformed out-of-range offsets are skipped', () => {
    expect(
      expandHiddenEntities('short', [{ type: 'text_link', offset: 3, length: 99, url: 'https://x.example' }]),
    ).toBe('short')
  })

  test('CJK text with link (BMP chars, 1 unit each)', () => {
    expect(
      expandHiddenEntities('看這份文件謝謝', [{ type: 'text_link', offset: 1, length: 4, url: 'https://d.example' }]),
    ).toBe('看[這份文件](https://d.example)謝謝')
  })

  test('unsorted entity array is handled', () => {
    expect(
      expandHiddenEntities('a b c', [
        { type: 'text_link', offset: 4, length: 1, url: 'https://c.example' },
        { type: 'text_link', offset: 0, length: 1, url: 'https://a.example' },
      ]),
    ).toBe('[a](https://a.example) b [c](https://c.example)')
  })
})

// 12-29 (Joey TG 11156): 「/clear 之類的明明有幾個是強制最高等級指令…」 cleared Sonn's main and the sentence never reached it
test('/clear takes no words: a sentence that starts with it is the person\'s message', () => {
  for (const t of ['/clear', ' /clear \n', '/CLEAR', '/clear@Sonn_Claude_bot']) expect(clearCommand(t)).toBe(true)
  for (const t of ['/clear 之類的明明有幾個是強制最高等級指令\n\n你之前是怎麼拆功能的', '/clear\n另外一件事', '/clear now', '/clearall', '/model claude-fable-5-2', 'clear', ''])
    expect(clearCommand(t)).toBe(false)
})


test('a command is the whole text, or a command with an argument that parses; a sentence that starts with one is a message', () => {
  const yes = ['/clear', '/status', '/restart', '/kill_stuck', '/sigint', '/compact', '/model', '/model claude-fable-5-2', '/model opus', '/model sonnet[1m]',
    '/MODEL@Sonn_Claude_bot claude-opus-5-6', '/effort high', '/effort auto', '/resume', '/resume 2', '/resume 875f76b9-c2db-447f-9ba7-860f78f30e8e',
    '/main', '/main renew', '/input /clear', '/input 任何字\n第二行', '/lanes list', '/lanes close 3', '/roam mini', '/nosuch x']
  const no = ['/clear 之類的明明有幾個是強制最高等級指令', '/restart 這個功能又壞了', '/status 是什麼意思？', '/stop 不要再做了', '/compact 重點放在帳務',
    '/model 也是', '/model 換成 opus 好嗎', '/model opus please', '/effort 高', '/effort high 一點', '/resume 剛剛那一段', '/main 是誰', 'model opus', '']
  for (const t of yes) expect([t, commandBySyntax(t)]).toEqual([t, true])
  for (const t of no) expect([t, commandBySyntax(t)]).toEqual([t, false])
})

// the release check of 1.59.72 (Sonn, 12-29): every command of the fleet's menu is still a command; these four are messages
test('1.59.72: the fleet\'s commands stay commands; a path and three sentences are messages', () => {
  const commands = ['/model opus', '/model', '/effort high', '/effort', '/input 一段字', '/resume 3', '/resume', '/resume_list', '/resume_previous', '/sessions',
    '/main renew', '/lanes', '/status', '/stop', '/sigint', '/cancel', '/restart', '/kill_stuck', '/compact', '/clear', '/clear@Sonn_Claude_bot', '/start', '/help']
  const messages = ['/clear 之類的明明有幾個是強制最高等級指令\n\n你之前是怎麼拆功能的', '/stop 一下那個', '/Users/btai/x 這個檔案', '/restart 之後記得…']
  for (const t of commands) expect([t, commandBySyntax(t)]).toEqual([t, true])
  for (const t of messages) expect([t, commandBySyntax(t)]).toEqual([t, false])
  expect(clearCommand('/clear@Sonn_Claude_bot')).toBe(true)
})
