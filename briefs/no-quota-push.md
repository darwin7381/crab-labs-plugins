# no-quota-push: nothing about the usage limit is put in front of an agent that did not ask

Branch `codex/no-quota-push` from `codex/wo227` @ 6512ba6 (1.59.47, not released yet: this change must be in 1.59.47 before it ships). Paths under `plugins/telegram-http/`. Keep the version 1.59.47; add to its CHANGELOG entry. **Hard stop: push by 17:05Z today (2026-12-11).** Suite green at every commit.

## The rule (Joey TG sonn:9354, 2026-12-11 16:22Z, verbatim)

> 不可以主動推額度相關的東西給agent
> 除非我特別給權限的，他們最多只能被動看

And TG sonn:9337: 「額度受限的情況很多是我的配置和決策，不該用額度受限一直吵主管 這是原則」. To Nestor the same night: 「我說過額度問題不歸你們管／你們不要再拿這個當藉口降低表現和效率了／目前只有我說了才準」.

What it is for: agents were reading limit times off these lines and re-planning around them (a supervisor told members 「Opus 5.5 撞到週上限（12-16 11:00 台北才重置）…改用別的模型重派」; another wrote 「Fable 額度到 12-17 04:00 台北，側池精算改用 Opus 寫」). Which model and account an agent runs on, and what happens at a limit, is Joey's decision alone.

So: a program never tells an agent (its main, its lanes, a peer, a sender) that something is limited by usage / quota / an account, nor when a limit resets. It may say the plain delivery fact (the other side is not taking messages now; your message is queued). Anything sent to Joey himself stays exactly as it is. What an agent can look up by asking (a status record, `ledger_query`, `chat_history`, a page) stays as it is.

## The four live paths and one unreleased, with the new text

A full read of the connector found these (file:line on main 999554d; the lines moved a little on this branch):

| # | Where | Today | New |
|---|---|---|---|
| A1 | `onsen-inbox.ts` `recipientNote()` (≈377–390), appended to the `send_to_agent` / lane `reply_agent` result (`server.ts` ≈2619–2622) and to the mail result (`fleet-mail.ts` ≈380–381) | `${x} 現在撞到用量上限，約 ${HH:MM} 恢復。你的訊息排著，它恢復後才會看到。` | `${x} 現在沒有在收訊息。你的訊息排著，它能收了才會看到。` No reason, no time. Only the walled branch changes; the other states of `recipientNote` stay |
| A2 | `lanes.ts` `mainNowLine()` / `mainNowWords()` (≈4666–4691), put into every lane run's prompt by `runContextLines()` | `主線：撞上限，${HH:MM} 前收不到東西。` / `主線：撞上限，解除前收不到東西。` / `主線：暫時不能用模型（自 ${HH:MM} 起）` | `主線：現在收不到東西。` for all three (the since-time of the third may stay: `主線：現在收不到東西（自 ${HH:MM} 起）`; it is when it began, not when a limit resets) |
| A3 | `lanes-main.ts` `cutText()` (≈400–405), used at the offer and in `renderPulled` | `〔這一則你做到一半被打斷了（用量上限）：先看已經做了什麼，接著做沒做完的；…〕` | the same sentence without `（用量上限）` (and without the equivalent words for the other account kinds: billing, auth) |
| A4 | `lanes-main.ts` resume offer in `pump()` (≈652–658) | `上一回合 ${HH:MM}（台北）被打斷（用量上限），接著做沒做完的；沒有要接的就直接結束這一回合。` | the same without `（用量上限）` |
| B1 | this branch only: `lanes.ts` `interimText()`, sent to a peer by `interimToPeer()` | `這件事已經交給 ${agent} 的主線。主線目前受用量或帳號限制，恢復後才能處理。` | `這件事已經交給 ${agent} 的主線。主線現在收不到東西，能收了才會處理。` And this branch's CHANGELOG sentence 「主線遇到用量牆時會告知同事目前受阻」 → 「主線收不到東西時，車道告訴同事這件事排著（不講原因和時間）」 |

Check for others while you are there: any text built from `walled`, `until`, `usage`, `limit`, `quota`, `rate_limit`, `billing`, `額度`, `上限`, `受限`, `撞` that reaches an agent's session, a lane's prompt, a tool result or another agent. Not in scope (they go to Joey only, or are looked up on request): `usage-wall.ts` enter / clear texts, `tellJoey` / `pushJoey` / `wallNotice` lines, the `/lanes` reply, the pin and status line (`onsen-visible.ts`), the bridge's line under a person's message, ledger rows, the status record. A lane's own run caps (`車道上限`, token budget of a run, hop limits) are not account quota: leave them.

## The permission

Machine config `QUOTA_TEXT_AGENTS`: a comma list of agent names (or `*`); default empty. An agent on it keeps today's texts (reason and time) in A1 (as the sender), A2–A4 (as the agent itself) and B1 (as the receiving peer). One helper, one place; read at use so a config change needs no restart, the way other machine config lines are re-read.

## Tests

- Each of the five: the new text for an agent not on the list, today's text for one on it.
- One guard test that renders all five for a walled main / walled recipient with the list empty and asserts none contains `用量`, `額度`, `上限`, `受限`, `撞`, `limit`, `quota`, nor a reset time.
- The Joey-facing texts unchanged (assert two of them byte for byte).
- Update the existing tests that asserted the old strings; list each file you changed.
- Full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<an empty file> bun test`; numbers, and any failure that also fails on `codex/wo227`.

## Hand-back

The branch pushed; the five texts as built; any further path you found and what you did with it; the tests changed; the suite's numbers. Last commit: `git rm briefs/no-quota-push.md`.
