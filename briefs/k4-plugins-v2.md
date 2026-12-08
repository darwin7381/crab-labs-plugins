# Codex 件 k4-plugins-v2：Sonn 的積壓（Joey TG 9144「你還有什麼積壓沒完成的問題一併叫codex去完成和進化」）

這幾項是 Sonn 的子 agent 逐項對過現在的程式碼、確認**還沒做**的（2026-12-08，原始清單 Sonn 那邊 `knowledge/backlog-triage-20261208.md`）。每項寫了檔案位置、要的行為（引文是原始需求）、怎麼測。行號是 12-08 的，以實際程式為準。

## 共同規則
- 只改每項列到的檔和測試；看到別的問題寫進交回，不要順手改。
- 同一時間另有幾件在改同一個 repo（帳號分配 agent-pin 系列）：這件在 v2 分支上做，不影響 main 上的其他件。A1、A2（另一件在 main 上做）合進 main 之後，Sonn 會再請你把它們帶進 v2，這次先不用。
- 小步 commit；不推 main、不出版、不部署、不碰任何正式服務或機器。
- 全套測試要跑、給數字（crab-labs-plugins：`plugins/telegram-http` 下 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔> bun test`；bt-control-center：各測試檔開頭的跑法，PG 用 `CODEX_RUNNER_DEV_PG`）。
- 交回：commit 清單、每項做了什麼、測試數字（新測試在舊程式上要先失敗再在新程式上通過，請寫出來）、沒跑成的和原因、要 Sonn 決定的問題（分開列）。最後一個 commit `git rm -r briefs`。

## 這一件的項目
### B1. V2-1 v2-rel-m1538 合 main 1.59.41–1.59.45（中）
- 分支：從 `origin/v2-rel-m1538` `83f67d9` 開，合 `origin/main` `91ecd03`（fac97e5、fed8471、2ff683b、662ca70、77e799f、fec5b8f、a03a268、91ecd03）；A1、A2 合進 main 後也一起帶上。
- 預期會撞的檔：`lanes-main.ts`（1.59.45 的 `wallAllows`、每個新項目都 `pump('person')`；v2 有 take／claims 的分支）、`channel-bot-control.ts`／`model-control.ts`（1.59.42 /clear 再按 Esc、1.59.44 /model 的字）、`lanes.ts`（1.59.43 被擋的 reply_agent 記帳、第二次 handoff_main 是更正）、`onsen-client.ts`（1.59.42 重新開始線只擋 hook 的讀）、canaries。
- 要守住的：v2 的走領語意（`takingItems()`／`canReceive`、lead 先領才領 rider、claims 照本機 session 綁）、1.59.45「用量上限不再扣程式的項目」也要在 take 路徑成立。
- 測試：全套（`TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔>`），附上每個失敗跟 main／83f67d9 單獨跑的對照；canaries 0 缺。
- 只推分支。副本、換 current、重開兩支 daemon 是 Sonn 做（照 `wo213/take-cutover.md`）。

### B2. V2-2 open-work-stop 在 daemon 重開後多送一列 wake（小）
- 測試：`lanes-open-work-stop.test.ts`「idle ticks deliver each due (id, next_check) once … across a daemon crash」，在 v2 上跑 3 次壞 2 次；症狀是「daemon 重開後第 4 列 /wake/batch 帶的是第 3 個提醒的 id」（v2rel-m1538.md 子 agent 10:0x）。main 和 db9a39f 單獨跑都過 → 是合併時弄出來的。懷疑 spool 的 wake 列在重開後重送，還沒查。
- 完成：那個測試連跑 10 次都過；找到原因再修（不是放寬斷言）。
