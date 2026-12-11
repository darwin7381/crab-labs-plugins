/** 002l (D1, D7): the tokens of one API call that count against a budget: uncached input + cache creation + output. Never the cache reads. */
export function freshTokens(u: any): number { return (Number(u?.input_tokens) || 0) + (Number(u?.cache_creation_input_tokens) || 0) + (Number(u?.output_tokens) || 0) }
// 002m (L6CEH1): a stream-json `assistant` event carries the usage snapshot of its message's START (output_tokens: a few), and the run's final numbers
// are in the transcript (each message's record) and in the `result` event. The budget counted those snapshots: tokens_out 27 against 16,597 in the
// transcript (H2 r2), so a thread was stopped late by its whole output share. Usage per message is now the larger of what the stream said and what the
// transcript says, read when the next call starts (the previous one has completed by then) and at the end of the run.
export type CallUsage = { in: number; out: number; fresh: number }
export function callUsage(u: any): CallUsage {
  return { in: (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0), out: u?.output_tokens ?? 0, fresh: freshTokens(u) }
}
export function maxUsage(a: CallUsage | undefined, b: CallUsage): CallUsage {
  return a ? { in: Math.max(a.in, b.in), out: Math.max(a.out, b.out), fresh: Math.max(a.fresh, b.fresh) } : b
}
