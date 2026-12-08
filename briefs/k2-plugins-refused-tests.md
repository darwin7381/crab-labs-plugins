# Codex 件 k2-plugins-refused-tests：Sonn 的積壓（Joey TG 9144「你還有什麼積壓沒完成的問題一併叫codex去完成和進化」）

這幾項是 Sonn 的子 agent 逐項對過現在的程式碼、確認**還沒做**的（2026-12-08，原始清單 Sonn 那邊 `knowledge/backlog-triage-20261208.md`）。每項寫了檔案位置、要的行為（引文是原始需求）、怎麼測。行號是 12-08 的，以實際程式為準。

## 共同規則
- 只改每項列到的檔和測試；看到別的問題寫進交回，不要順手改。
- 同一時間另有幾件在改同一個 repo（帳號分配 agent-pin 系列）：P2（分支 codex/agent-pin-launch）在改 `fleet-launch.ts` 和 `lanes.ts` 起 claude 的地方；另一件在改 `lanes.ts` 的 eventObligations／worker_for_ticket／onsen-items。不要碰那幾段。
- 小步 commit；不推 main、不出版、不部署、不碰任何正式服務或機器。
- 全套測試要跑、給數字（crab-labs-plugins：`plugins/telegram-http` 下 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔> bun test`；bt-control-center：各測試檔開頭的跑法，PG 用 `CODEX_RUNNER_DEV_PG`）。
- 交回：commit 清單、每項做了什麼、測試數字（新測試在舊程式上要先失敗再在新程式上通過，請寫出來）、沒跑成的和原因、要 Sonn 決定的問題（分開列）。最後一個 commit `git rm -r briefs`。

## 這一件的項目
### A3. CC-REFUSED（小）
- 檔：`model-control.ts`（重試和 `retryable()` :178-190；打字後驗證的迴圈約 :532-620）、`model-transcript.ts`（讀 transcript 的 `local-command-stdout`）、`channel-bot-control.ts:323`（`SWITCH_VERIFY_MS`）。
- 要的（model-truth.md 12-02 04:55「停著的 ①」）：「CC-REFUSED：讀 `model not changed`，照實報原因、不重打不重開」。現在的行為（ctl-census-20261202.md:164）：「Neither 14c66e0 nor effdb46 reads `model not changed`; the attempt ends …, is typed again up to 3 times, and an idle main then takes the … restart with the saved model.」
- 真實樣本：MBP transcript `ea8f3c6d-….jsonl` 11-30 20:27:09.662Z，`<local-command-stdout>API error: 429 This request would exceed your account's rate limit. Please try again later · model not changed</local-command-stdout>`。
- 測試：假 transcript 寫這一行 → 回一次（說 Claude Code 因為額度拒絕換模型）、0 次重打、0 次重開、manifest 的 `model_override` 不被當成已經換成。同時看 census 的另一種壞法：前一次 45 秒驗證窗還開著，第二個 /model 被擋（MBP 兩次）。先看現在的程式還會不會這樣，會的話一起修。

### A5. LG-2＋LG-3 測試衛生（小）
- 檔：`test-preload.ts`、`lanes-append.test.ts`（或另開一個檔）。
- 要的：(1) preload 沒帶 `CRAB_LABS_PLUGINS_ENV` 時，自己指向 run 暫存夾裡一個空檔，機器的 `~/.config/crab-labs-plugins/env` 就漏不進測試起的 daemon（lanes-golive.md:413「機器設定檔會漏進測試起的 daemon……測試夾具該自己隔離（待補）」）；(2) tmux 測試的 socket 路徑不受 macOS 104 字限制（RUN_TMP 放在短的根，例如 `/tmp/tgh-run-*`，或只有 socket 用短路徑），這樣光跑 `bun test` 就乾淨；(3) 補 `appendableLines()`（`lanes.ts:7913`）的測試：有宣告時卡上列出檔名，沒宣告時那段不出現。
- 測試：在 TMPDIR 是 `/var/folders/…`、`~/.config/crab-labs-plugins/env` 有內容的機器上，不帶任何 env 跑全套，結果要跟帶 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔>` 一樣。
