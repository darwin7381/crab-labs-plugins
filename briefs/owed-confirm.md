# owed-confirm: the main's end-of-turn check uses the lanes' judgment of "nothing is owed"

Branch `codex/owed-confirm` from `codex/wo227` (1.59.47). Paths under `plugins/telegram-http/`. No version bump (it will be merged into 1.59.48); add a CHANGELOG section headed `Unreleased — owed-confirm`.

**Hard stop: push by 16:05Z today (2026-12-11).** Suite green at every commit.

## Why

Nestor (the trading desk's supervisor), his requirements page item 51 and today's mesh 37327, on Joey's order to me (Joey TG sonn:9327): the main's end-of-turn check (the Stop hook's owed-reply check) counts a peer's pure confirmation and pure hand-in as "you owe them a reply".

- 12-11 13:56–14:36Z: at least five (he now says eight) Stops of nestor's main were blocked with 「回 sandwich-master／回 sandwich-duke」. The messages: sandwich-master 37038, 37107, 37143 (each only confirms a time nestor set), sandwich-duke 37157, 37173 (hand-ins, no question to him).
- In the same period the lanes judged 37083, 37109, 37148 「純確認、不用回」 and had no such problem.
- Cost: each time he could only end the turn by sending one more call, which spends a turn of a member who was mid-release on a real-money line.
- Same family, his items 29 and 41: the check asks for a reply to a message the sender marked `no_reply` or wrote 「不用回」 in; and the router's automatic 「主線會在 HH:MM 前回你」 for a pure hand-in becomes a commitment the check then enforces.

## What to build

1. Find the lanes' judgment (how a lane decides a peer message is a pure confirmation / pure hand-in that needs no reply) and the main's Stop check (`lanes-owed-reply.test.ts` shows where). Make the main's check ask the same predicate, in one place, so the two cannot differ again.
2. A peer message marked `no_reply`, or one that is a reply to the main's own message that asked for no answer, is never owed.
3. A commitment the router made automatically (「主線會在 … 前回你」) for a message the predicate calls a pure hand-in / pure confirmation is not enforced by the Stop check. (If the router can know at that moment, it should not make that promise at all: do that only if it is a small change; otherwise leave the router and fix the check.)
4. Nothing changes for Joey's messages: a message from Joey is owed exactly as today. Nothing changes for a peer message that asks a question, asks for a decision, or sets a deadline for the main.
5. When the check does block, its text names the message id and says in one phrase why it is owed (asked a question / asked for a decision / has a deadline), so a wrong block can be reported with its reason.

## Tests

- The five shapes above (confirmation of a time; a hand-in with no question) pass the Stop; the same messages with a question mark addressed to the main, or 「請你定」, are still owed.
- `no_reply` and 「不用回這一則」 are not owed.
- An automatic router promise for a pure hand-in does not block; a promise the main itself made (the `commitment` tool) still does.
- Joey's message with no reply still blocks, unchanged.
- The lane and the main give the same answer on a table of 12 messages (one test, both paths).
- Full suite from `plugins/telegram-http`: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`. Report the numbers; name any failure that also fails on `codex/wo227`.

## Hand-back

The branch pushed; where the lane's judgment and the main's check were and what is shared now; the suite's numbers; any of the cases above that the code already handled differently than described. Last commit: `git rm briefs/owed-confirm.md`.
