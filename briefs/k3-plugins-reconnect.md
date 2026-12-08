# Codex 件 k3-plugins-reconnect：Sonn 的積壓（Joey TG 9144「你還有什麼積壓沒完成的問題一併叫codex去完成和進化」）

這幾項是 Sonn 的子 agent 逐項對過現在的程式碼、確認**還沒做**的（2026-12-08，原始清單 Sonn 那邊 `knowledge/backlog-triage-20261208.md`）。每項寫了檔案位置、要的行為（引文是原始需求）、怎麼測。行號是 12-08 的，以實際程式為準。

## 共同規則
- 只改每項列到的檔和測試；看到別的問題寫進交回，不要順手改。
- 同一時間另有幾件在改同一個 repo（帳號分配 agent-pin 系列）：P2 在改 `fleet-launch.ts`、`lanes.ts` 起 claude 的地方；你只動 `server.ts` 跟 daemon 重連相關的部分和它的測試。
- 小步 commit；不推 main、不出版、不部署、不碰任何正式服務或機器。
- 全套測試要跑、給數字（crab-labs-plugins：`plugins/telegram-http` 下 `TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<空檔> bun test`；bt-control-center：各測試檔開頭的跑法，PG 用 `CODEX_RUNNER_DEV_PG`）。
- 交回：commit 清單、每項做了什麼、測試數字（新測試在舊程式上要先失敗再在新程式上通過，請寫出來）、沒跑成的和原因、要 Sonn 決定的問題（分開列）。最後一個 commit `git rm -r briefs`。

## 這一件的項目
### A7. E2E-1 只重開 daemon、TUI 不會自己連回：把 v2 的修法搬到 main（中；也可以等 B2 一起進來）
- 檔：v2 `server.ts:6084` 附近（`MCP_STARTUP_RECONNECT_MS`：daemon 起來後主線 60 秒沒接通知串流，就請 wrapper 重開 TUI）；main `server.ts`。
- 要的（onsen-linux-e2e.md:37）：「只重啟 daemon 後受測 TUI 不自己連回（active_sessions 停 0……重開 TUI 才回）」；記憶 project_new_restart_queue_blackhole：「daemon restart orphans TUIs fleet-wide silently」。
- 要守的界線（wo213.md 16:54Z，Chiron 的 lab）：沒有 keeper 的成員（lab-relay 當時沒有 wrapper）被觸發時，TUI 被殺了沒人拉 → 要先確認有 keeper（supervisor、claude-agent@、channel-bot wrapper）才動，沒有就只寫一列 `[warn]`。
- 測試：搬 v2 `onsen-take-daemon.test.ts:219/300/315` 那幾個情境到 main（重開請求、沒 wrapper 時不殺）。
