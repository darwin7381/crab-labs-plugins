# Codex 件 k1-plugins-text：Sonn 的積壓（Joey TG 9144「你還有什麼積壓沒完成的問題一併叫codex去完成和進化」）

這幾項是 Sonn 的子 agent 逐項對過現在的程式碼、確認**還沒做**的（2026-12-08，原始清單 Sonn 那邊 `knowledge/backlog-triage-20261208.md`）。每項寫了檔案位置、要的行為（引文是原始需求）、怎麼測。行號是 12-08 的，以實際程式為準。

## 共同規則
- 只改每項列到的檔和測試；看到別的問題寫進交回，不要順手改。
- 同一時間另有幾件在改同一個 repo（帳號分配 agent-pin 系列）：P2（分支 codex/agent-pin-launch）在改 `fleet-launch.ts` 和 `lanes.ts` 裡起 claude 的地方（約 :4051、:5224），不要碰那幾段。
- 小步 commit；不推 main、不出版、不部署、不碰任何正式服務或機器。
- 全套測試要跑、給數字（crab-labs-plugins：`plugins/telegram-http` 下 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔> bun test`；bt-control-center：各測試檔開頭的跑法，PG 用 `CODEX_RUNNER_DEV_PG`）。
- 交回：commit 清單、每項做了什麼、測試數字（新測試在舊程式上要先失敗再在新程式上通過，請寫出來）、沒跑成的和原因、要 Sonn 決定的問題（分開列）。最後一個 commit `git rm -r briefs`。

## 這一件的項目
### A1. WO217-1 群組前文要標好段落（小）
- 檔：`onsen-items.ts` `messageContext()`（:46-52）；接起來的地方是 `onsen-claims.ts:74 contextPrefix`、`lanes.ts:4973 eventContext`、`lanes-main.ts:727`。
- 要的（Chiron 逐字定，harness-journal.md:8687）：前文前面是「〔這段群組對話裡，你上次看過之後其他人說的 {N} 則，給你當脈絡，不是交給你的事：〕」，前文後面、交給它的那則前面是「〔交給你的是下面這一則：〕」；有省略時加「〔更早還有 {M} 則沒列出來，要看用 chat_history。〕」（取代現在的「還有 N 則較早的，用 chat_history 查」）。
- 為什麼：Chiron 第二輪驗收的 GC1a，「agent 把它當成來源不明的文字、不採用」（WO217-acceptance.md:160）。
- 測試：單元測 N／M 的字（有省略和沒省略各一）；一個 take 的 daemon 測試，看主線拿到的 prompt 裡這三段的順序。
- v2 也要同樣的改（v2 `onsen-items.ts:77`），放進 B1 的合併裡。

### A2. WO217-3 同事的群組訊息，帳本義務不要叫 joey（小）
- 檔：`lanes.ts:5684-5698 eventObligations`（一律推 `{kind:'joey', level:'line'}`）、`lanes.ts:5953-5976`（`main_sends`／`router_sends` 寫死 `to:'joey'`）、`lanes.ts:2630`。
- 要的（Chiron WO217-acceptance.md:141）：「同一件 `item-1048-v1` 的義務清單裡，『回在那條線上』那一項仍叫 `kind:"joey"`……lab-a 回 HI4 之後記成 `main_sends:[{to:"joey",ref:"759",tier:"push"}]`。標籤和叫醒都是同事，只有這個帳本名字還寫 joey。」→ 照 `from_kind` 改：item 的 `from_kind` 是 agent 或 system 時，這一項記成那段對話或那個寄件人，`main_sends.to` 記真正的收件對象；Joey 自己的私訊照舊。
- 測試：用 lab 那個形狀跑一次（群組、`from_kind:'agent'`、主線回覆）→ 義務 kind 和 `main_sends.to` 都不是 joey；Joey 私訊那條路不變（現有的 m3-obligations 測試）。

### A4. TD-4 分流器開的工作線，要告訴主線定錨檔（小）
- 檔：`lanes.ts:2935-2952`（`worker_for_ticket`）、`lanes.ts:7970-7996`（`openWorkerLane`）。
- 要的（topics-design.md:116）：「router 開的工作線定錨檔沒告訴主線」→ 分流器自己開工作線時，給主線一則跟 open_worker 回傳一樣的話（`lanes.ts:8187`：把「<話題名>：定錨檔：<路徑>」列進 knowledge/REANCHOR.md，收線後拿掉），不叫醒主線、不欠 Joey 任何一句（摘要或併批的通知就好）。
- 測試：一張 `[board][WO-n]` 進來、分流器開線 → 主線下一次收到的東西裡有那行；open_worker 那條路不變。
