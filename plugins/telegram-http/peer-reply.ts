/** The sender's reason to expect an answer. An unrecognised request keeps the existing reply obligation. */
export type PeerReply = 'none' | 'question' | 'decision' | 'deadline' | 'request'

export const replyReason: Record<Exclude<PeerReply, 'none'>, string> = {
  question: '同事提問', decision: '請你做決定', deadline: '同事指定期限', request: '同事交辦待回覆',
}

/** A receipt can precede the actual answer. Match the whole message so a price,
 * time or result after the acknowledgement still settles the request. */
export function shortAcknowledgement(text: string): boolean {
  // NFKC folds ～ to ~, a symbol outside the punctuation category.
  const words = text.normalize('NFKC').replace(/[\s~\p{P}\uFE0F\p{Emoji_Modifier}]/gu, '')
  if (!words || [...words].length > 12) return false
  const receipt = words.replace(/我?(?:(?:晚點|稍後)(?:再?(?:給你|回你|回覆你?))?|稍等|開工|處理中|看一下)$/u, '')
  return !receipt || /^(?:已?收到了?|收訖|好[的喔哦啊呀]?|了解了?|瞭解了?|知道了|明白了?|謝謝你?|多謝|感謝你?|ok(?:ay)?|ack(?:nowledged)?|gotit|noted|onit|willdo|roger|thanks|thankyou|thx|[👍👌🙏🫡✅])+$/iu.test(receipt)
}

/** Look for an instruction about this message, outside quoted material. */
function ownWords(text: string): string {
  return text.replace(/^[\t ]*>[^\n]*|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s，。！？]+/gm, ' ')
}

export function asksForNoReply(text: string): boolean {
  const waiver = /(?:^|[，,（(])\s*(?:(?:這一?則|這封信?)\s*)?(?:(?:不用|不必|無需|毋須)(?:再)?回(?:覆|復|信|答)?(?:我|這一?則|這封信?)?|no reply (?:is )?(?:needed|required)|no_reply)\s*[）)]?$/i
  return ownWords(text).split(/[。！!.；;\n]/).some(sentence => !/(?:如果|除非|若是?|\bif\b)/i.test(sentence) && waiver.test(sentence.trim()))
}

// An answer can contain a time or a result and still ask for action in its last sentence.
// Only a positive confirmation or delivery can waive the default. Missing punctuation alone cannot.
// Strip explicit placeholders, quoted material and URLs. An otherwise bare
// question mark still asks for a response, including choices without a verb.
function question(words: string): boolean {
  const text = words.replace(/[（(]\s*[?？]\s*[)）]|(?:欄位?|\bfield)\s*(?:是|is|=|：|:)\s+[?？](?=[。\s]|$)/g, ' ')
  return /[?？]|(?:嗎|呢)(?:[。！!\s]|$)|是否|能否|可否|能不能|可不可以|要不要|需不需要|行不行|你怎麼看|哪一個|何時能|(?:^|[。！!,，.\n])\s*(?:can|could|would|will|should|do|did|have|are) (?:i|we|you|they)\b/i.test(text)
}
const DECISION = /(?:請|麻煩|等|需要|要|由|交給)(?:你|您|主線)?(?:來|幫忙)?(?:定(?!時)|決定|決策|拍板|裁決|選擇|核准|批准|審批|簽核|同意)|(?:待|等你|請你)(?:核准|批准|審批|簽核|拍板|決定)|(?:你|主線)(?:來定|來決定|拍板)|\b(?:please (?:approve|decide)|your (?:approval|decision)|you (?:to )?(?:approve|decide)|approval (?:needed|required)|decide (?:on|whether))\b/i
const REQUEST = /(?:(?<!申|你|您)請(?!求)|麻煩|勞煩|拜託|幫我|替我|給我|回我|回覆我|交給我|務必|(?:你|主線)(?:要|得|必須|需要)|需要你|等你|等主線|\b(?:please|you (?:must|need to)|(?:can|could|would) you|let me know|send me)\b)/i
const DUE = /(?:期限|時限|截止|到期|之前|以前|點前|時前|明早前|明天前|今晚前|[\d:]+\s*[Zz]?\s*前|\b(?:by|before|deadline)\b)/i
// A bare instruction after a cutoff is addressed to the reader. The sender's own ETA is a confirmation.
function assignsDeadline(clause: string): boolean {
  if (!DUE.test(clause)) return false
  if (REQUEST.test(clause) || /^(?:期限|時限|截止|deadline)\s*[：:]/i.test(clause.trim())) return true
  return /前\s*(?:回覆|答覆|回報|交付|交件|確認|決定|拍板)/.test(clause) && !/(?:我們?|我方|我這邊)/.test(clause)
}
const CONFIRMATION = /(?:^|[，,：:\s])(?:已?收到|收訖|已?確認|(?:時間|時段)(?:確認|沒問題)|(?:[0-2]?\d:[0-5]\dZ?\s*)?(?:沒問題|照原定時間)|好(?:的|(?=$|[，,。！!\s]))|照你(?:說|定|排)的|依你(?:定|排)的)|\b(?:confirmed|acknowledged|got it|sounds good|works for me|ok(?:ay)?)\b/i
const HAND_IN = /(?:(?:^|[\s，,。；;：:【])(?:交件|交卷|交付)(?=$|[\s，,。；;：:】])|已(?:經)?(?:交付|交回|繳交|提交|上傳|送達|完成|附上)|(?:報告|結果|成品|清單|附件)(?:如下|在此|已交)|附上(?:了|報告|結果|清單|附件)|(?:報告|結果|交件|檔案)(?:已送出|已附|已放在)|\b(?:handed in|submitted|attached (?:is|the)|report attached)\b)/i

/** A decision closes its mail unless its author explicitly asks for something else. */
export function asksForResponse(text: string): boolean {
  const words = ownWords(text).replace(/請查收(?=[。，,！!\s]|$)/g, '')
  return !asksForNoReply(text) && (question(words) || DECISION.test(words) || REQUEST.test(words) || assignsDeadline(words))
}

export function peerReply(text: string, facts: { answer?: boolean; noReply?: boolean; deadline?: string; ask?: string } = {}): PeerReply {
  if (facts.noReply) return 'none'
  const ask = facts.ask?.trim()
  const informationalAsk = ask && (asksForNoReply(ask) || /^(?:無需動作|不用動作|僅供參考|供參考)(?:[。，,]|$)/.test(ask))
  const words = ownWords([informationalAsk ? undefined : ask, text].filter(Boolean).join('\n'))
    .replace(/請查收(?=[。，,！!\s]|$)/g, '')
  if (DECISION.test(words)) return 'decision'
  if (question(words)) return 'question'
  if (asksForNoReply(text)) return 'none'
  if (facts.deadline || words.split(/[。；;！!，,\n]/).some(assignsDeadline)) return 'deadline'
  if (REQUEST.test(words) || (ask && !informationalAsk)) return 'request'
  if (facts.answer || CONFIRMATION.test(words) || HAND_IN.test(words)) return 'none'
  return 'request'
}
