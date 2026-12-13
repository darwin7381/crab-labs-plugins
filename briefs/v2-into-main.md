# v2-into-main: bring Chiron's v2 ("take") into crab-labs-plugins main 1.59.52

Branch `codex/v2-into-main` from `main` @ 657b03b (1.59.52, live on all three machines since 2026-12-13). Merge `origin/codex/v2-merge-1545` @ **7905b66** into it. That branch is v2-rel-m1538 plus main 1.59.41–1.59.45 plus K4's fixes; you did it in Call 12200, and its brief is in `git show 31d557b:briefs/`. **No version bump** (the release that carries this is 1.59.53, together with another branch). **No deploy: push the branch only. Hard stop: push by 2026-12-14 08:00Z.**

## Why

- Chiron is the only member running "take" (領) on the live Onsen: `take_selected: true`, `take_ready: true`. He runs it from a private copy at 1.59.40 + v2. That copy misses every main release since, and the fleet's release waves skip it by design.
- On 12-14 the Mac mini ran out of memory. A memory fix is coming in 1.59.53, and Chiron decided (mail #208518) that v2 goes into main so the fix and every later release reach him and lab-relay as well.
- Contract 47: a member whose daemon does not take on the live Onsen falls back to pull. So switching him back to plain 1.59.52 would be a combination outside the design.

## The merge

`git merge 7905b66` on top of 657b03b conflicts in 15 files:

- `channel-bot-control.ts`, `fleet-mail.ts`
- `lanes-digest.ts`, `lanes-main.ts`, `lanes.ts`
- `model-control.ts`
- `onsen-claims.ts`, `onsen-client.ts`, `onsen-inbox.ts`, `onsen-items.ts`, `onsen-receive.ts`
- `onsen-reply-ref-daemon.test.ts`, `onsen-take.test.ts`
- `server.ts`
- `tools/canaries.txt`

main gained a lot since the merge base 91ecd03:

- 1.59.46-p1 and 1.59.47 (WO-227: six lane items and the blocked-reason sentence)
- 1.59.48–1.59.52: watch, the children view, `agent-watch`, verdict, `work`, context, compactions, `model_refused`
- the `message` tool
- the no-quota-text rules (`QUOTA_TEXT_AGENTS`)

Resolve every conflict so both sides' behaviour survives, and say in the hand-back what you chose for each hunk that was not mechanical.

## What must hold

1. **Members on pull behave exactly as on 1.59.52.** That is everyone except Chiron and lab-relay. v2 decides with `takeModeActive(itemReceiver.mode)`, where mode is per-member data on Onsen.
   - Show it with tests: 1.59.52's whole suite passes on the merge, with no test weakened.
   - Add a test that runs a pull member's inbound mail, call, Joey message, `/clear` and `/model` through both 657b03b and the merge, and compares what reaches the main and the wire.
2. **v2's take semantics hold.**
   - `takingItems()` and `canReceive` work as before.
   - The lead takes first, then the rider.
   - Claims stay bound to the local session.
   - 1.59.45's "the usage wall does not hold the program's items" is also true on the take path.
   - v2's own tests (`onsen-take*.test.ts` and the rest of v2's) pass.
3. **B2 stays fixed.** `lanes-open-work-stop.test.ts` "idle ticks deliver each due (id, next_check) once … across a daemon crash" passes 10 runs in a row on the merge.
4. **Canaries.** `tools/canaries.txt` has 0 missing (the pre-push canary hook).
5. **Do not touch how lanes read their history files.** That is `readJsonl` and its callers in `lanes.ts`, `state.json` handling, and journal writes. Another branch (`codex/mem-history`, from 657b03b) is rewriting exactly that for the memory fix, and Sonn integrates the two afterwards. Where v2 adds a new whole-file read of `ledger.jsonl`, `lanes.jsonl` or `routing.jsonl`, list it in the hand-back; do not fix it here.

## Tests

The full suite: `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<empty file> bun test --no-env-file`. Give the numbers. For every failure, say whether it also fails alone on 657b03b and alone on 7905b66.

## Hand-back

- The branch pushed.
- For each conflicted file, what you kept.
- The pull-member comparison test and its result.
- B2's 10 runs.
- Canaries.
- Full-suite numbers.
- v2's whole-file history reads, listed.
- Last commit: `git rm briefs/v2-into-main.md`.
